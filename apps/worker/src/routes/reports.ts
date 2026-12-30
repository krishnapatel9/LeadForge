/**
 * Performance numbers. Everything is a cohort of the leads sourced in the last `days` days,
 * so KPIs and funnel describe the same leads; deltas compare with the period before.
 */
import type { Client } from "@neondatabase/serverless";
import { Hono } from "hono";
import { anyUser } from "../auth.ts";
import { LATEST_SCORE, one, rows } from "../db.ts";
import type { AppEnv } from "../env.ts";
import { HttpError } from "../errors.ts";

async function cohort(db: Client, orgId: string, start: Date, end: Date) {
  const where = "l.org_id = $1 and l.created_at >= $2 and l.created_at < $3";
  const l = await one(db,
    `select count(l.id)::int as sourced, count(latest_score.lead_id)::int as scored,
       avg(latest_score.total_score) as avg_score,
       (count(*) filter (where l.stage in ('replied','booked','won')))::int as replies,
       (count(*) filter (where l.stage in ('booked','won')))::int as booked
     from leads l left join ${LATEST_SCORE} on latest_score.lead_id = l.id where ${where}`, [orgId, start, end]);
  const m = await one(db,
    `select (count(distinct m.lead_id) filter (where m.status = 'sent'))::int as approved_leads,
       (count(*) filter (where m.status = 'sent'))::int as sent,
       (count(*) filter (where m.status = 'rejected'))::int as rejected
     from outreach_messages m join leads l on l.id = m.lead_id where ${where}`, [orgId, start, end]);
  const decided = m.sent + m.rejected;
  return {
    sourced: l.sourced as number, scored: l.scored as number,
    avg_score: l.avg_score === null ? null : Math.round(Number(l.avg_score)),
    approval_rate: decided ? m.sent / decided : null,
    sent: m.sent as number, approved_leads: m.approved_leads as number,
    replies: l.replies as number, booked: l.booked as number,
  };
}

const pct = (now: number | null, before: number | null) => (now === null || !before ? null : (now - before) / before);
const diff = (now: number | null, before: number | null) => (now === null || before === null ? null : now - before);

function daysParam(value: string | undefined): number {
  const days = Number(value ?? 30);
  if (!Number.isInteger(days) || days < 1 || days > 365) throw new HttpError(422, "days must be between 1 and 365");
  return days;
}
const ago = (from: Date, days: number) => new Date(from.getTime() - days * 86_400_000);

/** Quotes a CSV field, and defuses values a spreadsheet would run as a formula. */
export function csvCell(value: unknown): string {
  let s = value === null || value === undefined ? "" : value instanceof Date ? value.toISOString() : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const app = new Hono<AppEnv>();

app.get("/summary", anyUser, async (c) => {
  const days = daysParam(c.req.query("days"));
  const end = new Date(), start = ago(end, days);
  const cur = await cohort(c.var.db, c.var.principal.orgId!, start, end);
  const prev = await cohort(c.var.db, c.var.principal.orgId!, ago(start, days), start);

  const kpi = (key: keyof typeof cur, label: string, format: string, delta_format: string) => ({
    key, label, value: cur[key], format,
    delta: (delta_format === "pct" ? pct : diff)(cur[key], prev[key]), delta_format,
  });
  return c.json({
    days, start, end,
    kpis: [
      kpi("sourced", "Leads sourced", "int", "pct"),
      kpi("avg_score", "Average score", "score", "pts"),
      kpi("approval_rate", "Approved by you", "pct", "pct_pts"),
      kpi("sent", "Emails sent", "int", "pct"),
      kpi("replies", "Replies", "int", "pct"),
      kpi("booked", "Meetings booked", "int", "pct"),
    ],
    funnel: [
      { stage: "Leads ingested", count: cur.sourced },
      { stage: "Researched and scored", count: cur.scored },
      { stage: "Outreach approved", count: cur.approved_leads },
      { stage: "Prospect replied", count: cur.replies },
      { stage: "Meeting booked", count: cur.booked },
    ],
    meeting_rate: cur.sourced ? cur.booked / cur.sourced : null,
  });
});

app.get("/export.csv", anyUser, async (c) => {
  const start = ago(new Date(), daysParam(c.req.query("days")));
  const data = await rows(c.var.db,
    `select l.full_name, l.title, l.email, co.name as company, co.domain, l.stage, latest_score.tier,
       latest_score.total_score, l.do_not_contact, l.created_at as added, s.sent_at
     from leads l join companies co on co.id = l.company_id
     left join ${LATEST_SCORE} on latest_score.lead_id = l.id
     left join (select lead_id, max(sent_at) as sent_at from outreach_messages where status='sent' group by lead_id) s
       on s.lead_id = l.id
     where l.org_id = $1 and l.created_at >= $2 order by l.created_at desc`, [c.var.principal.orgId, start]);

  const header = ["full_name", "title", "email", "company", "domain", "stage", "tier", "total_score",
    "do_not_contact", "added", "sent_at"];
  const csv = [header, ...data.map((r) => header.map((h) => r[h]))].map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
  const stamp = new Date().toISOString().slice(0, 10).replace(/-/g, "");
  return c.body(csv, 200, {
    "content-type": "text/csv; charset=utf-8",
    "content-disposition": `attachment; filename="leadforge_pipeline_${stamp}.csv"`,
  });
});

export default app;
