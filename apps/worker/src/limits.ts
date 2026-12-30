/**
 * Two kinds of limit:
 * - per minute, per IP or caller, with Cloudflare's rate limiting bindings (wrangler.toml).
 *   Fast and free, but approximate: counted separately in each Cloudflare location.
 * - per day, per caller, counted in D1. Exact. Protects the Gemini quota and the data
 *   from whoever signs in with a shared account. Admins have no daily limit.
 */
import type { Context } from "hono";
import { one } from "./db.ts";
import type { AppEnv, Principal } from "./env.ts";
import { HttpError } from "./errors.ts";

export async function perMinute(limiter: RateLimit | undefined, key: string): Promise<void> {
  if (limiter && !(await limiter.limit({ key })).success) {
    throw new HttpError(429, "Too many requests. Wait a minute, then try again.");
  }
}

export const clientIp = (c: Context<AppEnv>) => c.req.header("cf-connecting-ip") ?? "unknown";
const callerKey = (p: Principal) => p.userId ?? "service";

/** Counts one use and refuses once today's (UTC) allowance is spent. */
async function perDay(db: D1Database, key: string, limit: number, message: string): Promise<void> {
  const row = await one(db,
    `insert into usage_counters (key, day, count) values (?1, ?2, 1)
     on conflict (key, day) do update set count = count + 1 returning count`,
    [key, new Date().toISOString().slice(0, 10)]);
  if (row!.count > limit) throw new HttpError(429, message);
}

/** Call right before asking Gemini. */
export async function chargeAi(c: Context<AppEnv>): Promise<void> {
  const p = c.var.principal;
  await perMinute(c.env.AI_LIMITER, callerKey(p));
  if (p.role === "admin") return;
  await perDay(c.var.db, `ai:${callerKey(p)}`, Number(c.env.AI_DAILY_LIMIT || 40),
    "This account has used today's AI allowance. It resets at midnight UTC.");
}

/** Call for every signed-in request that can change data. */
export async function chargeWrite(c: Context<AppEnv>, p: Principal): Promise<void> {
  if (p.role === "admin") return;
  await perDay(c.var.db, `write:${callerKey(p)}`, Number(c.env.WRITE_DAILY_LIMIT || 200),
    "This account has made too many changes today. It resets at midnight UTC.");
}
