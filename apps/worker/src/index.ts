/** LeadForge API on Cloudflare Workers. Database: Neon over WebSocket. */
import { Hono } from "hono";
import { cors } from "hono/cors";
import { connect } from "./db.ts";
import type { AppEnv } from "./env.ts";
import { HttpError } from "./errors.ts";
import auth from "./routes/auth.ts";
import campaigns from "./routes/campaigns.ts";
import health from "./routes/health.ts";
import leads from "./routes/leads.ts";
import { decisions, drafts } from "./routes/outreach.ts";
import pipeline from "./routes/pipeline.ts";
import reports from "./routes/reports.ts";
import webhooks from "./routes/webhooks.ts";

const app = new Hono<AppEnv>({ strict: false });

// Only the configured dashboard origins may call the API from a browser.
app.use("*", cors({
  origin: (origin, c) => {
    const allowed = String(c.env.CORS_ORIGINS ?? "").split(",").map((o) => o.trim().replace(/\/+$/, ""));
    return allowed.includes(origin) ? origin : null;
  },
  credentials: true,
  allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE"],
  allowHeaders: ["Authorization", "Content-Type", "X-API-Key"],
}));

app.get("/health", (c) => c.json({ status: "ok" }));

// One database connection per request
app.use("*", async (c, next) => {
  if (!c.env.DATABASE_URL || !c.env.JWT_SECRET) {
    throw new HttpError(503, "The API is missing DATABASE_URL or JWT_SECRET. Set them with `wrangler secret put`.");
  }
  const db = await connect(c.env.DATABASE_URL);
  c.set("db", db);
  try {
    await next();
  } finally {
    c.executionCtx.waitUntil(db.end());
  }
});

app.route("/auth", auth);
app.route("/leads", leads);
app.route("/leads", pipeline);
app.route("/leads", decisions);
app.route("/outreach", drafts);
app.route("/webhooks", webhooks);
app.route("/campaigns", campaigns);
app.route("/reports", reports);
app.route("/", health);

// Same error shape as before: {"detail": "..."}
app.notFound((c) => c.json({ detail: "Not Found" }, 404));
app.onError((err, c) => {
  if (err instanceof HttpError) {
    return c.json({ detail: err.message }, err.status, err.status === 401 ? { "WWW-Authenticate": "Bearer" } : undefined);
  }
  console.error(err);
  return c.json({ detail: "Internal Server Error" }, 500);
});

export default app;
