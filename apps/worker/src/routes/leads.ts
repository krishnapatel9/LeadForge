import { Hono } from "hono";
import { anyUser, ensureSameOrg, ingestCaller } from "../auth.ts";
import { isUuid, LATEST_SCORE, now, one, rows, sqlList, stmt } from "../db.ts";
import type { AppEnv } from "../env.ts";
import { HttpError } from "../errors.ts";
import { normalizeDomain, normalizeEmail } from "../normalize.ts";
import { allowedActions } from "../state.ts";
import { jsonBody, optStr, str, strList } from "../validate.ts";

// Stages a stale re-ingest may send back to "new". Contacted leads keep theirs.
const RESEARCHABLE = ["new", "enriched", "researched", "scored", "outreach_drafted"];
const STALE_AFTER = 90 * 24 * 60 * 60 * 1000;
const isStale = (at: string) => Date.parse(at) < Date.now() - STALE_AFTER;

const app = new Hono<AppEnv>();

export function parseLead(body: Record<string, unknown>) {
  const email = normalizeEmail(str(body, "email", 320));
  if (!/^[^@\s]+@[^@\s]+$/.test(email)) throw new HttpError(422, "email must be a valid address");
  const domain = normalizeDomain(str(body, "domain", 300));
  if (!domain.includes(".")) throw new HttpError(422, "domain must be a valid hostname, e.g. acme.com");
  const count = body.employee_count ?? null;
  if (count !== null && !Number.isInteger(count)) throw new HttpError(422, "employee_count must be a whole number");
  const campaign = optStr(body, "campaign_id");
  if (campaign && !isUuid(campaign)) throw new HttpError(422, "campaign_id must be a UUID");
  return {
    email, domain,
    company_name: str(body, "company_name"),
    full_name: str(body, "full_name"),
    title: str(body, "title"),
    industry: optStr(body, "industry"),
    employee_count: count as number | null,
    revenue_band: optStr(body, "revenue_band"),
    funding_stage: optStr(body, "funding_stage"),
    linkedin_url: optStr(body, "linkedin_url"),
    email_verified: body.email_verified === true,
    tech_stack: strList(body, "tech_stack"),
    hiring_signals: strList(body, "hiring_signals"),
    news_triggers: strList(body, "news_triggers"),
    campaign_id: campaign,
  };
}

async function findLead(db: D1Database, email: string) {
  return one(db,
    `select l.*, e.enriched_at as refreshed_at from leads l
     left join enrichment_data e on e.lead_id = l.id where lower(l.email) = ?1`, [email]);
}

app.post("/ingest", ingestCaller, async (c) => {
  const input = parseLead(await jsonBody(c));
  const db = c.var.db;

  // A signed-in user ingests into their own org; the automation key uses the default org.
  const orgId = c.var.principal.orgId ?? (await one(db, "select id from organizations limit 1"))?.id;
  if (!orgId) throw new HttpError(500, "No organization seeded. Ensure database initialization is complete.");

  const lead = await findLead(db, input.email);
  const skipped = (reason: string, id: string) => c.json({ status: "skipped", reason, lead_id: id }, 201);
  // Emails are unique across the database; an opted-out contact is never re-activated.
  if (lead && lead.org_id !== orgId) return skipped("exists_in_other_org", lead.id);
  if (lead?.do_not_contact) return skipped("do_not_contact", lead.id);
  if (lead && !isStale(lead.refreshed_at ?? lead.created_at)) return skipped("recent_duplicate", lead.id);

  if (input.campaign_id && !(await one(db, "select 1 from campaigns where id = ?1 and org_id = ?2", [input.campaign_id, orgId]))) {
    throw new HttpError(422, "campaign_id doesn't match a campaign");
  }

  const firmographics = [input.company_name, input.industry, input.employee_count, input.revenue_band,
    input.funding_stage, JSON.stringify(input.tech_stack)];
  const company = await one(db, "select * from companies where domain = ?1", [input.domain]);
  const leadId: string = lead?.id ?? crypto.randomUUID();
  const at = now();
  const batch: D1PreparedStatement[] = [];

  if (!company) {
    batch.push(stmt(db,
      `insert into companies (org_id, domain, name, industry, employee_count, revenue_band, funding_stage, tech_stack)
       values (?1,?2,?3,?4,?5,?6,?7,?8) on conflict do nothing`, [orgId, input.domain, ...firmographics]));
  } else if (isStale(company.enriched_at) && company.org_id === orgId) {
    batch.push(stmt(db,
      `update companies set name=?2, industry=?3, employee_count=?4, revenue_band=?5, funding_stage=?6,
       tech_stack=?7, enriched_at=?8 where id=?1`, [company.id, ...firmographics, at]));
  }

  const leadWrite = batch.length;
  if (lead) {
    batch.push(stmt(db,
      `update leads set full_name=?2, title=?3, linkedin_url=?4, email_verified=?5,
       stage = case when stage in (${sqlList(RESEARCHABLE)}) then 'new' else stage end, updated_at=?6
       where id=?1 and do_not_contact = 0`,
      [leadId, input.full_name, input.title, input.linkedin_url, Number(input.email_verified), at]));
  } else {
    // Does nothing if another request inserted this email since the check above
    batch.push(stmt(db,
      `insert into leads (id, org_id, company_id, campaign_id, full_name, title, email, linkedin_url, email_verified)
       select ?1, ?2, id, ?3, ?4, ?5, ?6, ?7, ?8 from companies where domain = ?9 on conflict do nothing`,
      [leadId, orgId, input.campaign_id, input.full_name, input.title, input.email, input.linkedin_url,
        Number(input.email_verified), input.domain]));
  }

  // Both follow only if the lead write above took effect
  batch.push(
    stmt(db,
      `insert into enrichment_data (lead_id, hiring_signals, news_triggers, enriched_at)
       select id, ?2, ?3, ?4 from leads where id = ?1 and do_not_contact = 0
       on conflict (lead_id) do update set hiring_signals=?2, news_triggers=?3, enriched_at=?4`,
      [leadId, JSON.stringify(input.hiring_signals), JSON.stringify(input.news_triggers), at]),
    stmt(db,
      `insert into activity_log (lead_id, actor, action, detail)
       select id, 'system', 'lead_ingested', ?2 from leads where id = ?1 and do_not_contact = 0`,
      [leadId, JSON.stringify({ email: input.email, company_domain: input.domain, was_stale: Boolean(lead) })]),
  );

  const results = await db.batch(batch);
  if (!results[leadWrite].meta.changes) {
    const current = await findLead(db, input.email);
    return skipped(current.do_not_contact ? "do_not_contact" : "recent_duplicate", current.id);
  }
  return c.json({ status: "ingested", reason: null, lead_id: leadId }, 201);
});

app.get("/", anyUser, async (c) => {
  const stage = c.req.query("stage") || null;
  return c.json(await rows(c.var.db,
    `select l.id, l.full_name, l.title, l.email, l.stage, l.do_not_contact,
       co.name as company_name, co.domain as company_domain, l.created_at,
       latest_score.tier, latest_score.total_score
     from leads l join companies co on co.id = l.company_id
     left join ${LATEST_SCORE} on latest_score.lead_id = l.id
     where l.org_id = ?1 and (?2 is null or l.stage = ?2)
     order by l.created_at desc`, [c.var.principal.orgId, stage]));
});

app.get("/:id", anyUser, async (c) => {
  const id = c.req.param("id");
  const db = c.var.db;
  const lead = isUuid(id) ? await one(db, "select * from leads where id = ?1", [id]) : undefined;
  if (!lead) throw new HttpError(404, `Lead with id ${id} not found.`);
  ensureSameOrg(c.var.principal, lead.org_id);

  const company = await one(db,
    `select id, domain, name, industry, employee_count, revenue_band, funding_stage, tech_stack, source, created_at
     from companies where id = ?1`, [lead.company_id]);
  const score = await one(db,
    `select fit_score, intent_score, gap_score, contactability_score, engagement_score, total_score, tier
     from lead_scores where lead_id = ?1 order by created_at desc, rowid desc limit 1`, [id]);
  const research = await one(db,
    `select summary, personalization_angles, insufficient_signal from research_briefs
     where lead_id = ?1 order by created_at desc, rowid desc limit 1`, [id]);
  const outreach = await rows(db,
    `select id, sequence_step, subject, body, status, sent_at, opened_at, replied_at, bounced, prompt_version, created_at
     from outreach_messages where lead_id = ?1 order by sequence_step, created_at desc, rowid desc`, [id]);
  const enrichment = await one(db,
    "select hiring_signals, news_triggers, enriched_at from enrichment_data where lead_id = ?1", [id]);

  return c.json({
    lead, company,
    enrichment: enrichment ?? null,
    research: research ?? null,
    score: score ?? null,
    outreach,
    allowed_actions: allowedActions(lead.stage, lead.do_not_contact),
  });
});

export default app;
