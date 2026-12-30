/** LeadForge API on Cloudflare Workers. Database: Cloudflare D1. */
import { Hono } from "hono";
import { cors } from "hono/cors";
import type { AppEnv } from "./env.ts";
import { HttpError } from "./errors.ts";
import { clientIp, perMinute } from "./limits.ts";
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

app.use("*", async (c, next) => {
  if (!c.env.JWT_SECRET) {
    throw new HttpError(503, "The API is missing JWT_SECRET. Set it with `wrangler secret put`.");
  }
  c.set("db", c.env.DB);
  await next();
});

// Per-IP limits, before any database work. Sign-in gets a much tighter one.
app.use("*", async (c, next) => {
  await perMinute(c.env.API_LIMITER, clientIp(c));
  if (c.req.method === "POST" && c.req.path.replace(/\/+$/, "") === "/auth/login") {
    await perMinute(c.env.LOGIN_LIMITER, clientIp(c));
  }
  await next();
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
    if (err.status === 429) c.header("Retry-After", "60");
    return c.json({ detail: err.message }, err.status, err.status === 401 ? { "WWW-Authenticate": "Bearer" } : undefined);
  }
  console.error(err);
  return c.json({ detail: "Internal Server Error" }, 500);
});

export default app;
