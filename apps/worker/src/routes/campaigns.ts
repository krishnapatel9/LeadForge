/** Campaign profiles (the ICP a set of leads is sourced against), with live counts. */
import { Hono } from "hono";
import { anyUser, campaignEditor } from "../auth.ts";
import { isUuid, LATEST_SCORE, one, rows } from "../db.ts";
import type { AppEnv } from "../env.ts";
import { HttpError } from "../errors.ts";
import { jsonBody, optStr, str } from "../validate.ts";

const out = (c: any) => {
  const sent = c.sent ?? 0, replies = c.replies ?? 0;
  return {
    id: c.id,
    name: c.name,
    industry: c.icp_filter?.industry ?? null,
    company_size: c.icp_filter?.company_size ?? null,
    active: c.active,
    leads_sourced: c.sourced ?? 0,
    avg_score: c.avg_score === null || c.avg_score === undefined ? null : Math.round(Number(c.avg_score)),
    emails_sent: sent,
    replies,
    conversion_rate: sent ? replies / sent : null,
  };
};

const app = new Hono<AppEnv>();

// "sent" counts leads actually emailed, from the messages: the stage alone misses
// leads that were emailed and then unsubscribed.
app.get("/", anyUser, async (c) =>
  c.json((await rows(c.var.db,
    `select c.*, s.sourced, s.avg_score, s.sent, s.replies from campaigns c
     left join (
       select l.campaign_id, count(l.id)::int as sourced, avg(latest_score.total_score) as avg_score,
         count(e.lead_id)::int as sent,
         (count(*) filter (where l.stage in ('replied','booked','won')))::int as replies
       from leads l
       left join ${LATEST_SCORE} on latest_score.lead_id = l.id
       left join (select distinct lead_id from outreach_messages where status = 'sent') e on e.lead_id = l.id
       where l.campaign_id is not null group by l.campaign_id
     ) s on s.campaign_id = c.id
     where c.org_id = $1 order by c.created_at desc`, [c.var.principal.orgId])).map(out)));

app.post("/", campaignEditor, async (c) => {
  const body = await jsonBody(c);
  const name = str(body, "name", 200).trim();
  if (!name) throw new HttpError(422, "name must not be empty");
  const icp = Object.fromEntries(
    (["industry", "company_size"] as const).map((k) => [k, optStr(body, k, 100)]).filter(([, v]) => v));
  const row = await one(c.var.db, "insert into campaigns (org_id, name, icp_filter) values ($1,$2,$3) returning *",
    [c.var.principal.orgId, name, JSON.stringify(icp)]);
  return c.json(out(row), 201);
});

app.patch("/:id", campaignEditor, async (c) => {
  const id = c.req.param("id");
  const row = isUuid(id)
    ? await one(c.var.db, "select * from campaigns where id = $1 and org_id = $2", [id, c.var.principal.orgId])
    : undefined;
  if (!row) throw new HttpError(404, "Campaign not found");
  const body = await jsonBody(c);
  const name = optStr(body, "name", 200);
  if (name !== null && !name.trim()) throw new HttpError(422, "name must not be empty");
  const active = typeof body.active === "boolean" ? body.active : row.active;
  const icp = { ...row.icp_filter };
  for (const key of ["industry", "company_size"]) {
    const value = optStr(body, key, 100);
    if (value === null) continue;
    if (value) icp[key] = value;
    else delete icp[key];
  }
  const updated = await one(c.var.db, "update campaigns set name=$2, active=$3, icp_filter=$4 where id=$1 returning *",
    [id, name?.trim() ?? row.name, active, JSON.stringify(icp)]);
  return c.json(out(updated));
});

export default app;
