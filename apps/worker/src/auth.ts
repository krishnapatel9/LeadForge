/**
 * Two kinds of caller: a signed-in person (`Authorization: Bearer <jwt>`, role admin/ae/ops)
 * and automation such as n8n (`X-API-Key`), allowed only where a route opts in.
 */
import type { MiddlewareHandler } from "hono";
import { safeEqual, verifyToken } from "./crypto.ts";
import { isUuid, one } from "./db.ts";
import type { AppEnv, Env, Principal } from "./env.ts";
import { HttpError } from "./errors.ts";
import { chargeWrite } from "./limits.ts";

export const serviceKeyMatches = (env: Env, provided: string | undefined) =>
  Boolean(env.SERVICE_API_KEY && provided && safeEqual(env.SERVICE_API_KEY, provided));

export function requireRoles(roles: string[], { allowService = false } = {}): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const bearer = /^Bearer (.+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
    const apiKey = c.req.header("x-api-key");
    let principal: Principal;

    if (bearer) {
      const payload = await verifyToken(bearer, c.env.JWT_SECRET);
      if (!payload || !isUuid(String(payload.sub))) throw new HttpError(401, "Invalid or expired token");
      // Re-read the user so a deactivated account or changed role takes effect at once
      const user = await one(c.var.db, "select id, email, role, org_id, is_active from users where id = ?1", [payload.sub]);
      if (!user?.is_active) throw new HttpError(401, "Account not found or disabled");
      principal = { kind: "user", role: user.role, userId: user.id, email: user.email, orgId: user.org_id };
    } else if (apiKey !== undefined) {
      if (!serviceKeyMatches(c.env, apiKey)) throw new HttpError(401, "Invalid API key");
      principal = { kind: "service", role: "service", userId: null, email: null, orgId: null };
    } else {
      throw new HttpError(401, "Not authenticated");
    }

    const ok = principal.kind === "service" ? allowService : roles.includes(principal.role);
    if (!ok) throw new HttpError(403, "Not allowed for your role");
    c.set("principal", principal);
    if (c.req.method !== "GET") await chargeWrite(c, principal);
    await next();
  };
}

export const anyUser = requireRoles(["admin", "ae", "ops"]);
export const pipelineCaller = requireRoles(["admin", "ops", "ae"], { allowService: true });
export const ingestCaller = requireRoles(["admin", "ops"], { allowService: true });
export const approver = requireRoles(["admin", "ae"]);
export const campaignEditor = requireRoles(["admin", "ops"]);

/** Users may only touch their own organisation's leads. Hide others as 404. */
export function ensureSameOrg(principal: Principal, orgId: string): void {
  if (principal.kind === "user" && principal.orgId !== orgId) throw new HttpError(404, "Lead not found");
}
