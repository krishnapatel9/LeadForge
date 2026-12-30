/**
 * The one place outreach email leaves the system. With RESEND_API_KEY it sends through
 * Resend's HTTP API; without it the message is logged as a mock send. (Workers has no SMTP
 * library.) Every message carries RFC 8058 one-click unsubscribe headers.
 */
import { unsubscribeToken } from "./crypto.ts";
import type { Env } from "./env.ts";

export const emailConfigured = (env: Env) => Boolean(env.RESEND_API_KEY && env.EMAIL_FROM);

export async function unsubscribeUrl(env: Env, origin: string, email: string): Promise<string> {
  const query = new URLSearchParams({ email, token: await unsubscribeToken(email, env.JWT_SECRET) });
  return `${(env.PUBLIC_API_URL || origin).replace(/\/+$/, "")}/webhooks/unsubscribe?${query}`;
}

/** CAN-SPAM: every commercial email carries an opt-out link and a postal address. */
export function withFooter(env: Env, body: string, url: string): string {
  return `${body.trimEnd()}\n\n--\n${env.AGENCY_POSTAL_ADDRESS ?? ""}\nDon't want these emails? Unsubscribe: ${url}\n`;
}

/** Returns "resend" or "mock". Throws on failure. */
export async function sendEmail(env: Env, to: string, subject: string, body: string, url: string): Promise<string> {
  if (!emailConfigured(env)) {
    console.log(`[MOCK EMAIL] To: ${to} | Subject: ${subject}\n${body}`);
    return "mock";
  }
  const res = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: { authorization: `Bearer ${env.RESEND_API_KEY}`, "content-type": "application/json" },
    body: JSON.stringify({
      from: env.EMAIL_FROM, to: [to], subject, text: body,
      headers: { "List-Unsubscribe": `<${url}>`, "List-Unsubscribe-Post": "List-Unsubscribe=One-Click" },
    }),
    signal: AbortSignal.timeout(30_000),
  });
  if (!res.ok) throw new Error(`Resend ${res.status}: ${(await res.text()).slice(0, 500)}`);
  return "resend";
}
