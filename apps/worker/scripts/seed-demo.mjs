// Fills the database with a clearly synthetic demo pipeline (all on .example domains).
//   npm run seed            adds it once
//   npm run seed -- --reset recreates it      --remove deletes it      --local uses the dev database
import { readFileSync } from "node:fs";
import { score } from "../src/scoring.ts";
import { execute, query, sql } from "./d1.mjs";

const { campaigns, leads } = JSON.parse(readFileSync(new URL("./demo-data.json", import.meta.url), "utf8"));
const STAGES = ["new", "researched", "scored", "outreach_drafted", "outreach_sent", "replied", "booked", "unsubscribed"];
const reset = process.argv.includes("--reset"), remove = process.argv.includes("--remove");

const DEMO_COMPANY = "domain like '%.example'";
const DEMO_LEADS = `select id from leads where company_id in (select id from companies where ${DEMO_COMPANY})`;
const removal = [
  ...["activity_log", "outreach_messages", "lead_scores", "research_briefs", "enrichment_data", "follow_ups"]
    .map((t) => `delete from ${t} where lead_id in (${DEMO_LEADS})`),
  `delete from leads where company_id in (select id from companies where ${DEMO_COMPANY})`,
  `delete from companies where ${DEMO_COMPANY}`,
  "update leads set campaign_id = null where campaign_id in (select id from campaigns where name like 'Demo: %')",
  "delete from campaigns where name like 'Demo: %'",
];

const org = query("select id from organizations limit 1")[0];
if (!org) throw new Error("No organization in this database. Run `npm run migrate` first.");
const existing = query(`select count(*) as n from companies where ${DEMO_COMPANY}`)[0].n;

if (remove) {
  execute(removal);
  console.log(`Removed demo data (${existing} companies).`);
  process.exit(0);
}
if (existing && !reset) {
  console.log(`Demo data is already here (${existing} demo companies). Use --reset to recreate it.`);
  process.exit(0);
}

const statements = reset ? [...removal] : [];
const insert = (table, row) =>
  statements.push(`insert into ${table} (${Object.keys(row).join(",")}) values (${Object.values(row).map(sql).join(",")})`);
const now = Date.now();
const DAY = 86_400_000, HOUR = 3_600_000, MINUTE = 60_000;
const iso = (ms) => new Date(ms).toISOString();

const campaignIds = {};
for (const [key, c] of Object.entries(campaigns)) {
  campaignIds[key] = crypto.randomUUID();
  insert("campaigns", { id: campaignIds[key], org_id: org.id, name: c.name, icp_filter: c.icp, active: c.active, created_at: iso(now - 28 * DAY) });
}

for (const spec of leads) {
  const created = now - spec.days * DAY - 3 * HOUR;
  const co = spec.company, ld = spec.lead, stage = spec.stage;
  const local = ld.name.split(" ")[0].toLowerCase();
  const companyId = crypto.randomUUID(), leadId = crypto.randomUUID();
  const email = `${local}@${co.domain}`;
  const linkedin = ld.linkedin ? `https://www.linkedin.com/in/${local}-demo` : null;
  insert("companies", { id: companyId, org_id: org.id, domain: co.domain, name: co.name, industry: co.industry,
    employee_count: co.employees, revenue_band: co.revenue, funding_stage: co.funding, tech_stack: co.tech,
    created_at: iso(created), enriched_at: iso(created) });
  insert("leads", { id: leadId, org_id: org.id, company_id: companyId, campaign_id: campaignIds[spec.campaign],
    full_name: ld.name, title: ld.title, email, linkedin_url: linkedin, email_verified: ld.verified, stage,
    do_not_contact: stage === "unsubscribed", created_at: iso(created), updated_at: iso(created) });
  insert("enrichment_data", { lead_id: leadId, hiring_signals: spec.hiring, news_triggers: spec.news, enriched_at: iso(created) });

  const log = (actor, action, detail, at) =>
    insert("activity_log", { lead_id: leadId, actor, action, detail, created_at: iso(at) });
  log("system", "lead_ingested", { email, company_domain: co.domain, demo: true }, created);

  const reached = STAGES.indexOf(stage);
  let t = created + 2 * HOUR;
  if (reached >= STAGES.indexOf("researched") && spec.research) {
    const [summary, angles] = spec.research;
    insert("research_briefs", { lead_id: leadId, summary, personalization_angles: angles,
      model_used: "demo (hand-written)", prompt_version: "research_brief_v1", created_at: iso(t) });
    log("system", "lead_researched", { prompt_version: "research_brief_v1" }, t);
  }
  if (reached >= STAGES.indexOf("scored")) {
    const s = score({ industry: co.industry, employee_count: co.employees, funding_stage: co.funding,
      hiring_signals: spec.hiring, news_triggers: spec.news, email_verified: ld.verified, linkedin_url: linkedin });
    t += 5 * MINUTE;
    insert("lead_scores", { lead_id: leadId, ...s, created_at: iso(t) });
    log("system", "lead_scored", { total_score: s.total_score, tier: s.tier }, t);
  }
  if (spec.rejected) {
    const [subject, body] = spec.rejected;
    t += 5 * MINUTE;
    insert("outreach_messages", { lead_id: leadId, subject, body, status: "rejected", prompt_version: "outreach_draft_v1", created_at: iso(t) });
    log("demo@leadforge.example", "outreach_rejected", { reason: "too generic" }, t);
  }
  if (spec.draft && reached >= STAGES.indexOf("outreach_drafted")) {
    const [subject, body] = spec.draft;
    t += 5 * MINUTE;
    const sentAt = spec.sent_days ? now - spec.sent_days * DAY : null;
    insert("outreach_messages", { lead_id: leadId, subject, body, status: sentAt ? "sent" : "draft",
      sent_at: sentAt ? iso(sentAt) : null, replied_at: spec.replied_days ? iso(now - spec.replied_days * DAY) : null,
      prompt_version: "outreach_draft_v1", created_at: iso(t) });
    log("system", "outreach_drafted", { subject }, t);
    if (sentAt) log("demo@leadforge.example", "outreach_sent", { transport: "demo" }, sentAt);
    if (stage === "unsubscribed") log("System Webhook", "opt_out", { source: "unsubscribe_email_link" }, sentAt + DAY);
  }
}

execute(statements);
console.log(`Added ${leads.length} demo leads in ${Object.keys(campaigns).length} campaigns.`);
