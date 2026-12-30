import { Hono } from "hono";
import { anyUser } from "../auth.ts";
import { hashPassword, MIN_PASSWORD_LENGTH, signToken, verifyPassword } from "../crypto.ts";
import { one } from "../db.ts";
import type { AppEnv, Env } from "../env.ts";
import { HttpError } from "../errors.ts";
import { normalizeEmail } from "../normalize.ts";
import { jsonBody, str } from "../validate.ts";

// 5 failed logins per email+IP per 15 minutes. In memory, so per Worker isolate:
// a speed bump, not a hard limit (add a Cloudflare rate-limiting rule for that).
const failures = new Map<string, number[]>();
const WINDOW = 15 * 60 * 1000;

/** Creates the first admin from BOOTSTRAP_ADMIN_* if that account doesn't exist. Never changes one. */
async function bootstrapAdmin(env: Env, db: any, email: string) {
  const admin = normalizeEmail(env.BOOTSTRAP_ADMIN_EMAIL ?? "");
  const password = env.BOOTSTRAP_ADMIN_PASSWORD ?? "";
  if (email !== admin || !admin.includes("@") || password.length < MIN_PASSWORD_LENGTH) return;
  if (await one(db, "select 1 from users where lower(email) = $1", [admin])) return;
  const org = (await one(db, "select id from organizations limit 1"))
    ?? (await one(db, "insert into organizations (name) values ('Default Agency') returning id"));
  await db.query(
    "insert into users (org_id, email, name, role, password_hash) values ($1,$2,'Admin','admin',$3) on conflict do nothing",
    [org.id, admin, await hashPassword(password)]);
}

const app = new Hono<AppEnv>();
const userOut = (u: any) => ({ id: u.id, email: u.email, name: u.name, role: u.role });

app.post("/login", async (c) => {
  const body = await jsonBody(c);
  const email = normalizeEmail(str(body, "email", 320));
  const password = str(body, "password", 1000);
  const key = `${c.req.header("cf-connecting-ip") ?? "unknown"}|${email}`;
  const recent = (failures.get(key) ?? []).filter((t) => t > Date.now() - WINDOW);
  if (recent.length >= 5) throw new HttpError(429, "Too many failed sign-in attempts. Try again in 15 minutes.");

  await bootstrapAdmin(c.env, c.var.db, email);
  const user = await one(c.var.db, "select * from users where lower(email) = $1", [email]);
  const ok = (await verifyPassword(password, user?.password_hash)) && user.is_active;
  if (!ok) {
    failures.set(key, [...recent, Date.now()]);
    throw new HttpError(401, "Invalid email or password");
  }
  failures.delete(key);
  await c.var.db.query("update users set last_login_at = now() where id = $1", [user.id]);

  const expiresIn = Number(c.env.JWT_EXPIRE_MINUTES || 480) * 60;
  const token = await signToken({ sub: user.id, role: user.role, org: user.org_id }, c.env.JWT_SECRET, expiresIn);
  return c.json({ access_token: token, token_type: "bearer", expires_in: expiresIn, user: userOut(user) });
});

app.get("/me", async (c, next) => {
  if (!c.req.header("authorization") && c.req.header("x-api-key")) throw new HttpError(400, "Service keys have no user profile");
  await next();
}, anyUser, async (c) => {
  const user = await one(c.var.db, "select * from users where id = $1", [c.var.principal.userId]);
  return c.json(userOut(user));
});

export default app;
