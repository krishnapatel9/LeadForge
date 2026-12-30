import { type Context, Hono } from "hono";
import { serviceKeyMatches } from "../auth.ts";
import { safeEqual, unsubscribeToken } from "../crypto.ts";
import { now, one, stmt } from "../db.ts";
import type { AppEnv } from "../env.ts";
import { HttpError } from "../errors.ts";
import { normalizeEmail } from "../normalize.ts";

async function unsubscribe(db: D1Database, email: string, source: string) {
  const address = normalizeEmail(email);
  const matches = (await one(db, "select count(*) as n from leads where lower(email) = ?1", [address]))!.n;
  const openLeads = "select id from leads where lower(email) = ?1 and do_not_contact = 0";
  // Atomic; the flag is set last so the first two statements still see who is affected
  const results = await db.batch([
    stmt(db,
      `insert into activity_log (lead_id, actor, action, detail)
       select id, 'System Webhook', 'opt_out', ?2 from leads where lower(email) = ?1 and do_not_contact = 0`,
      [address, JSON.stringify({ source })]),
    // Pending drafts must never be sent after an opt-out
    stmt(db, `update outreach_messages set status = 'rejected' where status = 'draft' and lead_id in (${openLeads})`, [address]),
    stmt(db,
      "update leads set do_not_contact = 1, stage = 'unsubscribed', updated_at = ?2 where lower(email) = ?1 and do_not_contact = 0",
      [address, now()]),
  ]);
  return { status: "unsubscribed", matches, updated: results[2].meta.changes };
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
