// End to end through the real routes and SQL, against an in-process Postgres (PGlite).
import { PGlite } from "@electric-sql/pglite";
import { pgcrypto } from "@electric-sql/pglite/contrib/pgcrypto";
// @ts-ignore node types are only for tests
import { readdirSync, readFileSync } from "node:fs";
import { beforeAll, describe, expect, it, vi } from "vitest";
import { normalizeDomain } from "../src/normalize.ts";
import { pickModel, thinkingConfig } from "../src/ai.ts";
import { score } from "../src/scoring.ts";
import { verifyToken, signToken } from "../src/crypto.ts";

const pg = new PGlite({ extensions: { pgcrypto } });
vi.mock("../src/db.ts", async (original) => ({
  ...(await original<object>()),
  connect: async () => ({ query: (t: string, p?: unknown[]) => pg.query(t, p as any[]), end: async () => {} }),
}));
const { default: app } = await import("../src/index.ts");

const env = {
  DATABASE_URL: "test", JWT_SECRET: "test-secret", GEMINI_API_KEY: "k", SERVICE_API_KEY: "svc",
  CORS_ORIGINS: "https://dash.example/", BOOTSTRAP_ADMIN_EMAIL: "admin@x.example",
  BOOTSTRAP_ADMIN_PASSWORD: "a-long-password-1",
};
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;
let token = "";

async function api(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
  const res = await app.request(`https://api.example${path}`, {
    method,
    headers: { "content-type": "application/json", ...(token && { authorization: `Bearer ${token}` }), ...headers },
    body: body === undefined ? undefined : JSON.stringify(body),
  }, env, ctx);
  const text = await res.text();
  const json = res.headers.get("content-type")?.includes("json") ? JSON.parse(text) : text;
  return { status: res.status, headers: res.headers, body: json as any };
}

beforeAll(async () => {
  const dir = new URL("../../api/db/migrations/", (import.meta as any).url);
  for (const file of readdirSync(dir).sort()) await pg.exec(readFileSync(new URL(file, dir), "utf8"));
  // Gemini stub
  vi.stubGlobal("fetch", async (url: string, init: any) => {
    const system = JSON.parse(init.body).systemInstruction.parts[0].text;
    const answer = system.includes("research analyst")
      ? { summary: "Needs pipeline.", personalization_angles: ["hiring"], insufficient_signal: false }
      : { subject: "Hi", body: "Hello there" };
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }] });
  });
});

describe("pure rules", () => {
  it("normalises domains and scores", () => {
    expect(normalizeDomain("https://www.Acme.com/about")).toBe("acme.com");
    expect(score({ industry: "SaaS", employee_count: 50, funding_stage: "Seed", hiring_signals: ["growth lead"],
      news_triggers: ["x"], email_verified: true, linkedin_url: "u" })).toMatchObject({ total_score: 81, tier: "hot" });
  });
  it("picks thinking settings and models", () => {
    expect(thinkingConfig("gemini-2.5-flash")).toEqual({ thinkingBudget: 0 });
    expect(thinkingConfig("gemini-3.5-flash")).toEqual({ thinkingLevel: "low" });
    const m = (name: string) => ({ name, supportedGenerationMethods: ["generateContent"] });
    expect(pickModel([m("models/gemini-2.5-flash"), m("models/gemini-3.5-flash-lite"), m("models/gemini-3.5-flash"),
      m("models/gemini-4-flash-preview")])).toBe("gemini-3.5-flash");
  });
  it("rejects tampered tokens", async () => {
    const t = await signToken({ sub: "a" }, "s", 60);
    expect(await verifyToken(t, "s")).toBeTruthy();
    expect(await verifyToken(t, "other")).toBeNull();
    expect(await verifyToken(await signToken({ sub: "a" }, "s", -1), "s")).toBeNull();
  });
});

describe("API", () => {
  let leadId = "";
  let campaignId = "";

  it("answers health, CORS and refuses anonymous callers", async () => {
    const res = await api("GET", "/leads", undefined, { origin: "https://dash.example" });
    expect(res.status).toBe(401);
    expect(res.headers.get("access-control-allow-origin")).toBe("https://dash.example");
    expect((await api("GET", "/health")).body).toEqual({ status: "ok" });
  });

  it("signs in the bootstrap admin", async () => {
    expect((await api("POST", "/auth/login", { email: "admin@x.example", password: "wrong" })).status).toBe(401);
    const res = await api("POST", "/auth/login", { email: "Admin@x.example", password: env.BOOTSTRAP_ADMIN_PASSWORD });
    expect(res.status).toBe(200);
    token = res.body.access_token;
    expect((await api("GET", "/auth/me")).body.role).toBe("admin");
  });

  it("creates a campaign and ingests a lead once", async () => {
    const campaign = await api("POST", "/campaigns", { name: " Q1 ", industry: "SaaS" });
    expect(campaign.status).toBe(201);
    campaignId = campaign.body.id;
    const lead = { company_name: "Acme", domain: "https://www.acme.example", industry: "SaaS", employee_count: 50,
      funding_stage: "Seed", hiring_signals: ["growth"], full_name: "Jane", title: "CMO", email: "Jane@Acme.example",
      email_verified: true, campaign_id: campaignId };
    const first = await api("POST", "/leads/ingest", lead);
    expect(first.status).toBe(201);
    leadId = first.body.lead_id;
    expect((await api("POST", "/leads/ingest", lead)).body.reason).toBe("recent_duplicate");
  });

  it("runs research, score, draft, approve", async () => {
    expect((await api("POST", `/leads/${leadId}/score`)).status).toBe(409);
    expect((await api("POST", `/leads/${leadId}/research`)).body.summary).toBe("Needs pipeline.");
    expect((await api("POST", `/leads/${leadId}/score`)).body.total_score).toBeGreaterThan(0);
    expect((await api("POST", `/leads/${leadId}/draft-outreach`)).body.subject).toBe("Hi");
    expect((await api("GET", "/outreach/drafts")).body).toHaveLength(1);
    expect((await api("POST", `/leads/${leadId}/outreach/approve`, { subject: " " })).status).toBe(422);
    expect((await api("POST", `/leads/${leadId}/outreach/approve`, { subject: "Edited" })).body.transport).toBe("mock");
    const detail = (await api("GET", `/leads/${leadId}`)).body;
    expect(detail.lead.stage).toBe("outreach_sent");
    expect(detail.outreach[0].subject).toBe("Edited");
  });

  it("lists, reports and exports", async () => {
    expect((await api("GET", "/leads?stage=outreach_sent")).body).toHaveLength(1);
    expect((await api("GET", "/campaigns")).body[0]).toMatchObject({ leads_sourced: 1, emails_sent: 1, conversion_rate: 0 });
    expect((await api("PATCH", `/campaigns/${campaignId}`, { active: false, industry: "" })).body)
      .toMatchObject({ active: false, industry: null });
    const summary = (await api("GET", "/reports/summary")).body;
    expect(summary.kpis[0]).toMatchObject({ key: "sourced", value: 1 });
    expect((await api("GET", "/reports/export.csv")).body).toContain("jane@acme.example");
    expect((await api("GET", "/system-health")).body.ok).toBe(true);
  });

  it("only unsubscribes with a valid token", async () => {
    token = "";
    expect((await api("GET", "/webhooks/unsubscribe?email=jane@acme.example&token=bad")).status).toBe(403);
    const res = await api("POST", "/webhooks/unsubscribe", { email: "jane@acme.example" }, { "x-api-key": "svc" });
    expect(res.body).toMatchObject({ matches: 1, updated: 1 });
  });
});
