/**
 * Two kinds of limit:
 * - Cloudflare's rate limiting bindings (wrangler.toml), per minute. Cheap, stops floods before
 *   any database work, but loose: they are approximate and lag behind bursts.
 * - counts in D1. Exact. Used where a few extra requests matter: sign-ins, AI calls (Gemini
 *   quota) and changes made by non-admin accounts.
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

/** Counts one use in the current window (a UTC day or minute) and refuses once it is spent. */
async function count(db: D1Database, key: string, window: "day" | "minute", limit: number, message: string): Promise<void> {
  // "2026-01-31" or "2026-01-31T12:34"
  const bucket = new Date().toISOString().slice(0, window === "day" ? 10 : 16);
  const row = await one(db,
    `insert into usage_counters (key, day, count) values (?1, ?2, 1)
     on conflict (key, day) do update set count = count + 1 returning count`, [key, bucket]);
  if (row!.count > limit) throw new HttpError(429, message);
}

const WAIT = "Too many requests. Wait a minute, then try again.";

/** Call before checking a password. */
export async function chargeLogin(c: Context<AppEnv>): Promise<void> {
  await perMinute(c.env.LOGIN_LIMITER, clientIp(c));
  await count(c.env.DB, `login:${clientIp(c)}`, "minute", Number(c.env.LOGIN_PER_MINUTE || 10), WAIT);
}

/** Call right before asking Gemini. */
export async function chargeAi(c: Context<AppEnv>): Promise<void> {
  const p = c.var.principal;
  await perMinute(c.env.AI_LIMITER, callerKey(p));
  await count(c.var.db, `ai-minute:${callerKey(p)}`, "minute", Number(c.env.AI_PER_MINUTE || 6), WAIT);
  if (p.role === "admin") return;
  await count(c.var.db, `ai:${callerKey(p)}`, "day", Number(c.env.AI_DAILY_LIMIT || 40),
    "This account has used today's AI allowance. It resets at midnight UTC.");
}

/** Call for every signed-in request that can change data. */
export async function chargeWrite(c: Context<AppEnv>, p: Principal): Promise<void> {
  if (p.role === "admin") return;
  await count(c.var.db, `write:${callerKey(p)}`, "day", Number(c.env.WRITE_DAILY_LIMIT || 200),
    "This account has made too many changes today. It resets at midnight UTC.");
}
