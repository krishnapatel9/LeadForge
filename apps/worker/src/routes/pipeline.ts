/**
 * Research, score and draft. The slow AI call happens first; the writes then run as one
 * atomic batch in which every statement re-checks that the step is still allowed.
 */
import { Hono } from "hono";
import { callStructured, currentModel } from "../ai.ts";
import { ensureSameOrg, pipelineCaller } from "../auth.ts";
import { isUuid, now, one, run, sqlList, stmt } from "../db.ts";
import type { AppEnv, Principal } from "../env.ts";
import { HttpError } from "../errors.ts";
import { chargeAi } from "../limits.ts";
import { outreach_draft_v1, research_brief_v1 } from "../prompts.ts";
import { score } from "../scoring.ts";
import { type Action, RESULT_STAGE, requireTransition, TRANSITIONS } from "../state.ts";

const AGENCY_CONTEXT =
  "We are a digital marketing agency specializing in paid acquisition and content strategy for growth-stage B2B SaaS and DTC brands.";

export async function loadLead(db: D1Database, id: string, principal: Principal, action: Action) {
  const lead = isUuid(id) ? await one(db, "select * from leads where id = ?1", [id]) : undefined;
  if (!lead) throw new HttpError(404, `Lead with id ${id} not found`);
  ensureSameOrg(principal, lead.org_id);
  requireTransition(lead, action);
  return lead;
}

/** SQL condition, for a lead id in ?1, that `action` is still allowed. */
export const stillAllowed = (action: Action, extra = "") =>
  `exists (select 1 from leads where id = ?1 and do_not_contact = 0 and stage in (${sqlList(TRANSITIONS[action])}))${extra}`;

/**
 * Runs `writes` (each guarded with `guard`) then moves the lead on, atomically. The stage
 * update goes last so every statement sees the same stage. Throws the right error if the
 * lead changed while we were working.
 */
export async function commitStep(
  db: D1Database, id: string, principal: Principal, action: Action, guard: string, writes: D1PreparedStatement[],
) {
  const results = await db.batch([
    ...writes,
    stmt(db, `update leads set stage = ?2, updated_at = ?3 where id = ?1 and ${guard}`, [id, RESULT_STAGE[action], now()]),
  ]);
  if (!results[results.length - 1].meta.changes) {
    await loadLead(db, id, principal, action);
    throw new HttpError(409, "This lead is being changed by another request. Try again.");
  }
}

export const activity = (db: D1Database, guard: string, id: string, actor: string, action: string, detail: unknown) =>
  stmt(db, `insert into activity_log (lead_id, actor, action, detail) select ?1, ?2, ?3, ?4 where ${guard}`,
    [id, actor, action, JSON.stringify(detail)]);

/** Records the failure in pipeline_errors (shown on Integrations) and returns a 502. */
export async function failStep(db: D1Database, stage: string, leadId: string, err: unknown, detail: string) {
  const e = err as Error;
  const raw = `${e?.message ?? e}${e?.cause ? ` | cause: ${e.cause}` : ""}`;
  console.error(`${stage} failed for lead ${leadId}: ${raw}`);
  await run(db, "insert into pipeline_errors (stage, payload, error_message) values (?1,?2,?3)",
    [stage, JSON.stringify({ lead_id: leadId }), raw.slice(0, 2000)]).catch(() => {});
  return new HttpError(502, `${detail}: ${e?.message ?? e}`);
}

const join = (v: unknown) => (Array.isArray(v) ? v.join(", ") || "none" : v ? String(v) : "none");

const app = new Hono<AppEnv>();

app.post("/:id/research", pipelineCaller, async (c) => {
  const { db, principal } = c.var;
  const id = c.req.param("id");
  const lead = await loadLead(db, id, principal, "research");
  const company = await one(db, "select * from companies where id = ?1", [lead.company_id]);
  const extra = await one(db, "select * from enrichment_data where lead_id = ?1", [id]);
  await chargeAi(c);
  try {
    const raw = await callStructured(c.env, research_brief_v1, {
      company_name: company.name,
      domain: company.domain,
      industry: company.industry || "unknown",
      employee_count: company.employee_count || "unknown",
      revenue_band: company.revenue_band || "unknown",
      funding_stage: company.funding_stage || "none reported",
      tech_stack: company.tech_stack?.length ? join(company.tech_stack) : "none detected",
      hiring_signals: join(extra?.hiring_signals),
      news_triggers: join(extra?.news_triggers),
      full_name: lead.full_name,
      title: lead.title || "unknown",
    });
    const angles = raw.personalization_angles;
    if (typeof raw.summary !== "string" || !Array.isArray(angles)) throw new Error("Gemini's answer was missing fields");
    const brief = { summary: raw.summary, personalization_angles: angles.map(String), insufficient_signal: raw.insufficient_signal === true };

    const guard = stillAllowed("research");
    await commitStep(db, id, principal, "research", guard, [
      stmt(db,
        `insert into research_briefs (lead_id, summary, personalization_angles, insufficient_signal, model_used, prompt_version)
         select ?1, ?2, ?3, ?4, ?5, 'research_brief_v1' where ${guard}`,
        [id, brief.summary, JSON.stringify(brief.personalization_angles), Number(brief.insufficient_signal), currentModel(c.env)]),
      activity(db, guard, id, "system", "lead_researched",
        { prompt_version: "research_brief_v1", model_used: currentModel(c.env), insufficient_signal: brief.insufficient_signal }),
    ]);
    return c.json(brief);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw await failStep(db, "research", id, err, "Failed to generate research brief");
  }
});

app.post("/:id/score", pipelineCaller, async (c) => {
  const { db, principal } = c.var;
  const id = c.req.param("id");
  const lead = await loadLead(db, id, principal, "score");
  const company = await one(db, "select * from companies where id = ?1", [lead.company_id]);
  const extra = await one(db, "select * from enrichment_data where lead_id = ?1", [id]);
  const sent = await one(db, "select 1 as x from outreach_messages where lead_id = ?1 and status = 'sent' limit 1", [id]);
  const s = score({
    industry: company.industry, employee_count: company.employee_count, funding_stage: company.funding_stage,
    hiring_signals: extra?.hiring_signals, news_triggers: extra?.news_triggers,
    email_verified: lead.email_verified, linkedin_url: lead.linkedin_url, has_prior_engagement: Boolean(sent),
  });
  const guard = stillAllowed("score");
  await commitStep(db, id, principal, "score", guard, [
    stmt(db,
      `insert into lead_scores (lead_id, fit_score, intent_score, gap_score, contactability_score, engagement_score, total_score, tier)
       select ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 where ${guard}`,
      [id, s.fit_score, s.intent_score, s.gap_score, s.contactability_score, s.engagement_score, s.total_score, s.tier]),
    activity(db, guard, id, "system", "lead_scored", s),
  ]);
  return c.json(s);
});

app.post("/:id/draft-outreach", pipelineCaller, async (c) => {
  const { db, principal } = c.var;
  const id = c.req.param("id");
  const lead = await loadLead(db, id, principal, "draft");
  const company = await one(db, "select * from companies where id = ?1", [lead.company_id]);
  const brief = await one(db, "select * from research_briefs where lead_id = ?1 order by created_at desc, rowid desc limit 1", [id]);
  if (!brief) throw new HttpError(400, "Research brief must be generated before drafting outreach.");
  if (brief.insufficient_signal) {
    throw new HttpError(422, "The research brief flagged insufficient signal for this lead. Review it by hand instead of sending a generic draft.");
  }
  await chargeAi(c);
  try {
    const raw = await callStructured(c.env, outreach_draft_v1, {
      agency_context: AGENCY_CONTEXT,
      full_name: lead.full_name,
      title: lead.title || "unknown",
      company_name: company.name,
      research_summary: brief.summary,
      personalization_angles: (brief.personalization_angles ?? []).join("; "),
    });
    if (typeof raw.subject !== "string" || typeof raw.body !== "string") throw new Error("Gemini's answer was missing fields");
    const draft = { subject: raw.subject, body: raw.body };

    // Never draft over an email that is being sent: that could email the person twice
    const guard = stillAllowed("draft",
      " and not exists (select 1 from outreach_messages where lead_id = ?1 and status = 'approved')");
    await commitStep(db, id, principal, "draft", guard, [
      // Re-drafting replaces the pending draft instead of piling up several
      stmt(db, `update outreach_messages set status = 'rejected' where lead_id = ?1 and status = 'draft' and ${guard}`, [id]),
      stmt(db,
        `insert into outreach_messages (lead_id, subject, body, prompt_version)
         select ?1, ?2, ?3, 'outreach_draft_v1' where ${guard}`, [id, draft.subject, draft.body]),
      activity(db, guard, id, "system", "outreach_drafted", { subject: draft.subject, prompt_version: "outreach_draft_v1" }),
    ]);
    return c.json(draft);
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw await failStep(db, "draft", id, err, "Failed to generate outreach draft");
  }
});

export default app;
