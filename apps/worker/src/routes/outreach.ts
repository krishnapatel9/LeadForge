import { Hono } from "hono";
import { anyUser, approver } from "../auth.ts";
import { LATEST_SCORE, logActivity, one, rows, tx } from "../db.ts";
import { sendEmail, unsubscribeUrl, withFooter } from "../email.ts";
import type { AppEnv } from "../env.ts";
import { HttpError } from "../errors.ts";
import { jsonBody, optStr } from "../validate.ts";
import { advance, failStep, loadLead } from "./pipeline.ts";

export const decisions = new Hono<AppEnv>();
export const drafts = new Hono<AppEnv>();

// Locked, so two approvals at once can't both send it
const latestDraft = async (db: AppEnv["Variables"]["db"], leadId: string) => {
  const msg = await one(db,
    `select * from outreach_messages where lead_id = $1 and status = 'draft'
     order by created_at desc limit 1 for update`, [leadId]);
  if (!msg) throw new HttpError(404, "No draft outreach message found for this lead.");
  return msg;
};

decisions.post("/:id/outreach/approve", approver, async (c) => {
  const { db, principal } = c.var;
  const id = c.req.param("id");
  // Edits from the dashboard. Omitted fields keep the draft text; blank is refused.
  const body = await jsonBody(c, true);
  const subject = optStr(body, "subject", 300);
  const text = optStr(body, "body", 10000);
  if ((subject !== null && !subject.trim()) || (text !== null && !text.trim())) throw new HttpError(422, "must not be empty");

  let sendFailure: unknown;
  try {
    return c.json(await tx(db, async () => {
      const lead = await loadLead(db, id, principal, "approve", true);
      const msg = await latestDraft(db, id);
      const finalSubject = subject?.trim() ?? msg.subject;
      const finalBody = text ?? msg.body;
      const url = await unsubscribeUrl(c.env, new URL(c.req.url).origin, lead.email);
      let transport: string;
      try {
        transport = await sendEmail(c.env, lead.email, finalSubject, withFooter(c.env, finalBody, url), url);
      } catch (err) {
        sendFailure = err;
        throw err; // rolls back: the draft stays a draft so it can be retried
      }
      await db.query(
        "update outreach_messages set subject=$2, body=$3, status='sent', sent_at=now(), approved_by=$4 where id=$1",
        [msg.id, finalSubject, finalBody, principal.userId]);
      await advance(db, id, "approve");
      await logActivity(db, id, principal.email!, "outreach_sent", { message_id: msg.id, transport });
      return { status: "sent", message_id: msg.id, transport };
    }));
  } catch (err) {
    if (sendFailure) throw await failStep(db, "send", id, sendFailure, "Email could not be sent; the draft was kept");
    throw err;
  }
});

decisions.post("/:id/outreach/reject", approver, async (c) => {
  const { db, principal } = c.var;
  const id = c.req.param("id");
  return c.json(await tx(db, async () => {
    await loadLead(db, id, principal, "reject", true);
    const msg = await latestDraft(db, id);
    await db.query("update outreach_messages set status = 'rejected' where id = $1", [msg.id]);
    await advance(db, id, "reject"); // back to "scored", so it can be re-drafted
    await logActivity(db, id, principal.email!, "outreach_rejected", { message_id: msg.id });
    return { status: "rejected", message_id: msg.id };
  }));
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
     where l.org_id = $1 and l.stage = 'outreach_drafted' and not l.do_not_contact and m.status = 'draft'
     order by latest_score.total_score desc nulls last, m.created_at`, [c.var.principal.orgId])));
