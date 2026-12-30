import { Hono } from "hono";
import { anyUser, approver } from "../auth.ts";
import { LATEST_SCORE, now, one, rows, run, stmt } from "../db.ts";
import { sendEmail, unsubscribeUrl, withFooter } from "../email.ts";
import type { AppEnv } from "../env.ts";
import { HttpError } from "../errors.ts";
import { jsonBody, optStr } from "../validate.ts";
import { activity, failStep, loadLead, stillAllowed } from "./pipeline.ts";

export const decisions = new Hono<AppEnv>();
export const drafts = new Hono<AppEnv>();

// A send that never reported back can be discarded (never re-sent) after this long
const STUCK_AFTER = 5 * 60 * 1000;
const NO_DRAFT = "No draft outreach message found for this lead.";

const pendingMessage = (db: D1Database, leadId: string) =>
  one(db,
    `select * from outreach_messages where lead_id = ?1 and status in ('approved','draft')
     order by status, created_at desc, rowid desc limit 1`, [leadId]);

const sendingNow = "An email to this lead is being sent, or an earlier send didn't finish. " +
  "Check your email provider; after 5 minutes you can reject it.";

decisions.post("/:id/outreach/approve", approver, async (c) => {
  const { db, principal } = c.var;
  const id = c.req.param("id");
  // Edits from the dashboard. Omitted fields keep the draft text; blank is refused.
  const body = await jsonBody(c, true);
  const subject = optStr(body, "subject", 300);
  const text = optStr(body, "body", 10000);
  if ((subject !== null && !subject.trim()) || (text !== null && !text.trim())) throw new HttpError(422, "must not be empty");

  const lead = await loadLead(db, id, principal, "approve");
  const msg = await pendingMessage(db, id);
  if (!msg) throw new HttpError(404, NO_DRAFT);
  if (msg.status === "approved") throw new HttpError(409, sendingNow);
  const finalSubject = subject?.trim() ?? msg.subject;
  const finalBody = text ?? msg.body;
  const url = await unsubscribeUrl(c.env, new URL(c.req.url).origin, lead.email);

  // Claim the draft in one statement, so of two simultaneous approvals only one sends
  const claimed = await run(db,
    `update outreach_messages set status = 'approved', claimed_at = ?3 where id = ?2 and status = 'draft'
     and not exists (select 1 from outreach_messages where lead_id = ?1 and status = 'approved')
     and ${stillAllowed("approve")}`, [id, msg.id, now()]);
  if (!claimed) throw new HttpError(409, "This draft was just changed by another request. Reload and try again.");

  let transport: string;
  try {
    transport = await sendEmail(c.env, lead.email, finalSubject, withFooter(c.env, finalBody, url), url);
  } catch (err) {
    // Back to a draft so it can be retried, unless the lead opted out meanwhile
    await run(db,
      `update outreach_messages set claimed_at = null, status =
         case when (select do_not_contact from leads where id = ?1) = 1 then 'rejected' else 'draft' end
       where id = ?2 and status = 'approved'`, [id, msg.id]);
    throw await failStep(db, "send", id, err, "Email could not be sent; the draft was kept");
  }

  // The email has left, so record that whatever happened to the lead meanwhile. Only an
  // untouched lead moves on: an opt-out received during the send stays an opt-out.
  const sentAt = now();
  await db.batch([
    stmt(db, "update outreach_messages set subject=?2, body=?3, status='sent', sent_at=?4, approved_by=?5 where id=?1",
      [msg.id, finalSubject, finalBody, sentAt, principal.userId]),
    activity(db, "1", id, principal.email!, "outreach_sent", { message_id: msg.id, transport }),
    stmt(db, `update leads set stage = 'outreach_sent', updated_at = ?2 where id = ?1 and ${stillAllowed("approve")}`, [id, sentAt]),
  ]);
  return c.json({ status: "sent", message_id: msg.id, transport });
});

decisions.post("/:id/outreach/reject", approver, async (c) => {
  const { db, principal } = c.var;
  const id = c.req.param("id");
  await loadLead(db, id, principal, "reject");
  const msg = await pendingMessage(db, id);
  if (!msg) throw new HttpError(404, NO_DRAFT);
  if (msg.status === "approved" && Date.parse(msg.claimed_at) > Date.now() - STUCK_AFTER) {
    throw new HttpError(409, sendingNow);
  }

  // Only if the message is still as we read it: it may have been claimed for sending since
  const [rejected] = await db.batch([
    stmt(db, `update outreach_messages set status = 'rejected' where id = ?2 and status = ?3 and ${stillAllowed("reject")}`,
      [id, msg.id, msg.status]),
    // changes() is the row count of the statement just before
    activity(db, "changes() = 1", id, principal.email!, "outreach_rejected", { message_id: msg.id }),
    stmt(db, "update leads set stage = 'scored', updated_at = ?2 where id = ?1 and changes() = 1", [id, now()]),
  ]);
  if (!rejected.meta.changes) throw new HttpError(409, "This draft was just changed by another request. Reload and try again.");
  return c.json({ status: "rejected", message_id: msg.id });
});

/** Every pending draft in the caller's organisation, for the Approvals queue. */
drafts.get("/drafts", anyUser, async (c) =>
  c.json(await rows(c.var.db,
    `select l.id as lead_id, m.id as message_id, l.full_name, l.title, l.email, co.name as company_name,
       latest_score.tier, latest_score.total_score, m.subject, m.body, m.created_at
     from leads l
     join companies co on co.id = l.company_id
     join outreach_messages m on m.lead_id = l.id
     left join ${LATEST_SCORE} on latest_score.lead_id = l.id
     where l.org_id = ?1 and l.stage = 'outreach_drafted' and l.do_not_contact = 0 and m.status = 'draft'
     order by latest_score.total_score desc nulls last, m.created_at`, [c.var.principal.orgId])));
