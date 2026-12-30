import { Hono } from "hono";
import { currentModel, probe } from "../ai.ts";
import { anyUser } from "../auth.ts";
import { one } from "../db.ts";
import { emailConfigured } from "../email.ts";
import type { AppEnv } from "../env.ts";

const app = new Hono<AppEnv>();
// state: ok | not_configured | error
const svc = (name: string, description: string, status: string, detail: string) => ({ name, description, status, detail });

app.get("/system-health", anyUser, async (c) => {
  const env = c.env;
  // Reaching this handler already needed a database round trip (sign-in check)
  const services = [svc("PostgreSQL", "Stores every lead and draft", "ok", "Connected")];

  const desc = `Writes research summaries and drafts · ${currentModel(env)}`;
  let gemini = "configured";
  if (!env.GEMINI_API_KEY) {
    gemini = "missing_key";
    services.push(svc("Google Gemini", desc, "not_configured", "GEMINI_API_KEY not set"));
  } else if (c.req.query("probe") === "gemini") {
    try {
      await probe(env);
      services.push(svc("Google Gemini", desc, "ok", "Model responded"));
    } catch (err) {
      gemini = "error";
      services.push(svc("Google Gemini", desc, "error", (err as Error).message.slice(0, 200)));
    }
  } else {
    services.push(svc("Google Gemini", desc, "ok", "Key set"));
  }

  const mail = emailConfigured(env);
  services.push(svc("Email (Resend)", "Sends approved outreach", mail ? "ok" : "not_configured",
    mail ? "API key set" : "Not set: approved emails are logged, not sent"));
  services.push(svc("Apollo", "Finds target companies and verified contacts",
    env.APOLLO_API_KEY ? "ok" : "not_configured", env.APOLLO_API_KEY ? "Key set" : "APOLLO_API_KEY not set"));
  services.push(svc("Clay", "Adds headcount, tech stack and company news",
    env.CLAY_API_KEY ? "ok" : "not_configured", env.CLAY_API_KEY ? "Key set" : "CLAY_API_KEY not set"));

  const errors = await one(c.var.db, "select count(*)::int as n from pipeline_errors where not resolved").catch(() => undefined);
  const base = (env.PUBLIC_API_URL || new URL(c.req.url).origin).replace(/\/+$/, "");
  return c.json({
    ok: gemini === "configured",
    database: "connected",
    gemini_api: gemini,
    smtp: mail ? "configured" : "not_configured",
    unresolved_pipeline_errors: errors?.n ?? 0,
    services,
    public_api_url: base,
    webhooks: [
      { title: "Lead ingestion (Apollo, Clay or n8n)", method: "POST", url: `${base}/leads/ingest`, auth: "X-API-Key header" },
      { title: "Unsubscribe (email provider)", method: "POST", url: `${base}/webhooks/unsubscribe`, auth: "X-API-Key header" },
    ],
  });
});

export default app;
