import type { Client } from "@neondatabase/serverless";
import { type Context, Hono } from "hono";
import { serviceKeyMatches } from "../auth.ts";
import { safeEqual, unsubscribeToken } from "../crypto.ts";
import { logActivity, rows, tx } from "../db.ts";
import type { AppEnv } from "../env.ts";
import { HttpError } from "../errors.ts";
import { normalizeEmail } from "../normalize.ts";

async function unsubscribe(db: Client, email: string, source: string) {
  return tx(db, async () => {
    const leads = await rows(db, "select id, do_not_contact from leads where lower(email) = $1 for update", [normalizeEmail(email)]);
    let updated = 0;
    for (const lead of leads.filter((l) => !l.do_not_contact)) {
      await db.query("update leads set do_not_contact = true, stage = 'unsubscribed', updated_at = now() where id = $1", [lead.id]);
      // Pending drafts must never be sent after an opt-out
      await db.query("update outreach_messages set status = 'rejected' where lead_id = $1 and status = 'draft'", [lead.id]);
      await logActivity(db, lead.id, "System Webhook", "opt_out", { source });
      updated++;
    }
    return { status: "unsubscribed", matches: leads.length, updated };
  });
}

/** Stops anyone unsubscribing arbitrary addresses. */
async function authorise(c: Context<AppEnv>, email: string, token: string | null, apiKey?: string) {
  if (serviceKeyMatches(c.env, apiKey)) return "email_provider_webhook";
  if (token && safeEqual(await unsubscribeToken(email, c.env.JWT_SECRET), token)) return "unsubscribe_email_link";
  throw new HttpError(403, "Invalid or missing unsubscribe token");
}

const app = new Hono<AppEnv>();

// RFC 8058 one-click (email and token in the query), a JSON body, or a provider webhook with X-API-Key.
app.post("/unsubscribe", async (c) => {
  let email: string | null = c.req.query("email") ?? null;
  let token: string | null = c.req.query("token") ?? null;
  const type = c.req.header("content-type") ?? "";
  if (type.includes("application/json")) {
    const body: any = await c.req.json().catch(() => null);
    if (!body || typeof body.email !== "string") throw new HttpError(422, "Body must be {email, token?}");
    email = body.email;
    token = typeof body.token === "string" ? body.token : token;
  } else if (type.includes("application/x-www-form-urlencoded")) {
    const form = new URLSearchParams(await c.req.text());
    email = form.get("email") ?? email;
    token = form.get("token") ?? token;
  }
  if (!email) throw new HttpError(422, "email is required");
  const source = await authorise(c, email, token, c.req.header("x-api-key"));
  return c.json(await unsubscribe(c.var.db, email, source));
});

const escapeHtml = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);

app.get("/unsubscribe", async (c) => {
  const email = c.req.query("email"), token = c.req.query("token");
  if (!email || !token) throw new HttpError(422, "email and token are required");
  await unsubscribe(c.var.db, email, await authorise(c, email, token));
  return c.html(
    "<!doctype html><meta charset='utf-8'><title>Unsubscribed</title>" +
    "<body style='font-family:system-ui;max-width:32rem;margin:4rem auto;padding:0 1rem'>" +
    `<h1>You're unsubscribed</h1><p>${escapeHtml(normalizeEmail(email))} won't receive any more emails from us.</p></body>`);
});

export default app;
