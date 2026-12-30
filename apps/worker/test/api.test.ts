// End to end through the real routes and SQL, against wrangler's local D1 (same engine as production).
import { readdirSync, readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { getPlatformProxy } from "wrangler";
import app from "../src/index.ts";
import { normalizeDomain } from "../src/normalize.ts";
import { pickModel, thinkingConfig } from "../src/ai.ts";
import { score } from "../src/scoring.ts";
import { verifyToken, signToken } from "../src/crypto.ts";

const platform = await getPlatformProxy<{ DB: D1Database }>({ persist: false });
const DB = platform.env.DB;
const env: Record<string, any> = {
  DB, JWT_SECRET: "test-secret", GEMINI_API_KEY: "k", SERVICE_API_KEY: "svc",
  CORS_ORIGINS: "https://dash.example/", LOGIN_PER_MINUTE: "1000", AI_PER_MINUTE: "1000", BOOTSTRAP_ADMIN_EMAIL: "admin@x.example",
  BOOTSTRAP_ADMIN_PASSWORD: "a-long-password-1",
};
const ctx = { waitUntil: () => {}, passThroughOnException: () => {} } as any;

// Stubs for Gemini and Resend. Hooks let a test act while a call is in flight.
let sends = 0;
let sendStatus = 200;
let duringSend: null | (() => Promise<unknown>) = null;
let duringAi: null | (() => Promise<unknown>) = null;
const sql = async (q: string, ...p: unknown[]) => (await DB.prepare(q).bind(...p).all()).results as any[];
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
  const dir = new URL("../migrations/", (import.meta as any).url);
  for (const file of readdirSync(dir as any).sort()) {
    const text = readFileSync(new URL(file, dir) as any, "utf8").replace(/--.*$/gm, "");
    for (const statement of text.split(/;\s*$/m).map((x) => x.trim()).filter(Boolean)) await DB.prepare(statement).run();
  }
  vi.stubGlobal("fetch", async (url: string, init: any) => {
    if (String(url).includes("resend.com")) {
      sends++;
      const hook = duringSend; duringSend = null; await hook?.();
      return new Response("{}", { status: sendStatus });
    }
    const hook = duringAi; duringAi = null; await hook?.();
    const system = JSON.parse(init.body).systemInstruction.parts[0].text;
    const answer = system.includes("research analyst")
      ? { summary: "Needs pipeline.", personalization_angles: ["hiring"], insufficient_signal: false }
      : { subject: "Hi", body: "Hello there" };
    return Response.json({ candidates: [{ content: { parts: [{ text: JSON.stringify(answer) }] } }] });
  });
});
afterAll(() => platform.dispose());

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

// Each of these is a way two requests could corrupt data or email someone twice.
describe("concurrency and failure handling", () => {
  let n = 0;
  const newLead = () => ({ company_name: "Race", domain: `race${n}.example`, full_name: "R", title: "CMO",
    email: `r${n}@race${n}.example`, industry: "SaaS" });

  async function drafted() {
    n++;
    const id = (await api("POST", "/leads/ingest", newLead())).body.lead_id;
    for (const step of ["research", "score", "draft-outreach"]) expect((await api("POST", `/leads/${id}/${step}`)).status).toBe(200);
    return id as string;
  }
  const messages = (id: string) => sql("select status from outreach_messages where lead_id = ?1 order by rowid", id);
  const lead = async (id: string) => (await sql("select stage, do_not_contact from leads where id = ?1", id))[0];

  beforeAll(async () => {
    token = (await api("POST", "/auth/login", { email: "admin@x.example", password: env.BOOTSTRAP_ADMIN_PASSWORD })).body.access_token;
    Object.assign(env, { RESEND_API_KEY: "r", EMAIL_FROM: "a@b.example" });
  });

  it("ingests one lead when the same email arrives twice at once", async () => {
    n++;
    const both = await Promise.all([api("POST", "/leads/ingest", newLead()), api("POST", "/leads/ingest", newLead())]);
    expect(both.map((r) => r.body.status).sort()).toEqual(["ingested", "skipped"]);
    expect(both[0].body.lead_id).toBe(both[1].body.lead_id);
    expect(await sql("select 1 from activity_log where lead_id = ?1", both[0].body.lead_id)).toHaveLength(1);
  });

  it("sends once when two approvals arrive together", async () => {
    const id = await drafted();
    sends = 0;
    const both = await Promise.all([api("POST", `/leads/${id}/outreach/approve`), api("POST", `/leads/${id}/outreach/approve`)]);
    expect(sends).toBe(1);
    expect(both.filter((r) => r.status === 200)).toHaveLength(1);
    expect(await messages(id)).toEqual([{ status: "sent" }]);
  });

  it("refuses to redraft, reject or re-approve while sending", async () => {
    const id = await drafted();
    sends = 0;
    const during: number[] = [];
    duringSend = async () => {
      for (const path of ["draft-outreach", "outreach/reject", "outreach/approve"]) during.push((await api("POST", `/leads/${id}/${path}`)).status);
    };
    expect((await api("POST", `/leads/${id}/outreach/approve`)).status).toBe(200);
    expect(during).toEqual([409, 409, 409]);
    expect(sends).toBe(1);
    expect(await messages(id)).toEqual([{ status: "sent" }]);
  });

  it("keeps the draft when sending fails", async () => {
    const id = await drafted();
    sendStatus = 500;
    expect((await api("POST", `/leads/${id}/outreach/approve`, { subject: "Edited" })).status).toBe(502);
    sendStatus = 200;
    expect(await messages(id)).toEqual([{ status: "draft" }]);
    expect((await lead(id)).stage).toBe("outreach_drafted");
  });

  it("does not undo an opt-out that arrives during a send", async () => {
    const id = await drafted();
    const email = (await sql("select email from leads where id = ?1", id))[0].email;
    duringSend = () => api("POST", "/webhooks/unsubscribe", { email }, { "x-api-key": "svc" });
    expect((await api("POST", `/leads/${id}/outreach/approve`)).status).toBe(200);
    expect(await lead(id)).toEqual({ stage: "unsubscribed", do_not_contact: 1 });
  });

  it("saves nothing when the lead opts out while the AI is writing", async () => {
    n++;
    const input = newLead();
    const id = (await api("POST", "/leads/ingest", input)).body.lead_id;
    duringAi = () => api("POST", "/webhooks/unsubscribe", { email: input.email }, { "x-api-key": "svc" });
    expect((await api("POST", `/leads/${id}/research`)).status).toBe(400);
    expect(await sql("select 1 from research_briefs where lead_id = ?1", id)).toHaveLength(0);
    expect((await lead(id)).stage).toBe("unsubscribed");
  });

  it("rejects a draft once, and lets a stuck send be discarded only later", async () => {
    const id = await drafted();
    const both = await Promise.all([api("POST", `/leads/${id}/outreach/reject`), api("POST", `/leads/${id}/outreach/reject`)]);
    expect(both.filter((r) => r.status === 200)).toHaveLength(1);
    expect(await sql("select 1 from activity_log where lead_id = ?1 and action = 'outreach_rejected'", id)).toHaveLength(1);
    expect((await lead(id)).stage).toBe("scored");

    const stuck = await drafted();
    await sql("update outreach_messages set status = 'approved', claimed_at = ?2 where lead_id = ?1", stuck, new Date().toISOString());
    expect((await api("POST", `/leads/${stuck}/outreach/reject`)).status).toBe(409);
    await sql("update outreach_messages set claimed_at = '2000-01-01T00:00:00.000Z' where lead_id = ?1", stuck);
    expect((await api("POST", `/leads/${stuck}/outreach/reject`)).status).toBe(200);
  });
});

describe("rate limits", () => {
  const limiter = (allow: number) => { let n = 0; return { limit: async () => ({ success: ++n <= allow }) }; };

  it("answers 429 with Retry-After once a per-minute limit is hit", async () => {
    env.LOGIN_LIMITER = limiter(1);
    const login = () => api("POST", "/auth/login", { email: "admin@x.example", password: "wrong" });
    expect((await login()).status).toBe(401);
    const blocked = await login();
    expect(blocked.status).toBe(429);
    expect(blocked.headers.get("retry-after")).toBe("60");
    delete env.LOGIN_LIMITER;
  });

  it("caps a non-admin account per day, but not an admin", async () => {
    const admin = (await api("POST", "/auth/login", { email: "admin@x.example", password: env.BOOTSTRAP_ADMIN_PASSWORD })).body.access_token;
    await sql(`insert into users (org_id, email, role, password_hash)
      select org_id, 'ops@x.example', 'ops', password_hash from users where email = 'admin@x.example'`);
    token = (await api("POST", "/auth/login", { email: "ops@x.example", password: env.BOOTSTRAP_ADMIN_PASSWORD })).body.access_token;
    env.AI_DAILY_LIMIT = "1";
    const ingest = async (n: number) => (await api("POST", "/leads/ingest", { company_name: "L", domain: `limit${n}.example`,
      full_name: "L", title: "CMO", email: `l@limit${n}.example` })).body.lead_id;
    const first = await ingest(1), second = await ingest(2);
    expect((await api("POST", `/leads/${first}/research`)).status).toBe(200);
    expect((await api("POST", `/leads/${second}/research`)).status).toBe(429);
    env.WRITE_DAILY_LIMIT = "1";
    expect((await api("POST", `/leads/${second}/score`)).status).toBe(429);
    expect((await api("GET", "/leads")).status).toBe(200); // reading still works
    token = admin;
    expect((await api("POST", `/leads/${second}/research`)).status).toBe(200);
    delete env.AI_DAILY_LIMIT; delete env.WRITE_DAILY_LIMIT;
  });

  it("counts sign-ins and AI calls exactly", async () => {
    await sql("delete from usage_counters");
    env.LOGIN_PER_MINUTE = "2";
    const login = async () => (await api("POST", "/auth/login", { email: "nobody@x.example", password: "wrong" })).status;
    expect([await login(), await login(), await login()]).toEqual([401, 401, 429]);
    env.LOGIN_PER_MINUTE = "1000";
    env.AI_PER_MINUTE = "1";
    const lead = async (n: number) => (await api("POST", "/leads/ingest", { company_name: "M", domain: `minute${n}.example`,
      full_name: "M", title: "CMO", email: `m@minute${n}.example` })).body.lead_id;
    const first = await lead(1), second = await lead(2);
    expect((await api("POST", `/leads/${first}/research`)).status).toBe(200);
    expect((await api("POST", `/leads/${second}/research`)).status).toBe(429);
    env.AI_PER_MINUTE = "1000";
  });
});
