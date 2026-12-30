export interface Env {
  DB: D1Database;
  API_LIMITER?: RateLimit;
  LOGIN_LIMITER?: RateLimit;
  AI_LIMITER?: RateLimit;
  LOGIN_PER_MINUTE?: string;
  AI_PER_MINUTE?: string;
  AI_DAILY_LIMIT?: string;
  WRITE_DAILY_LIMIT?: string;
  JWT_SECRET: string;
  JWT_EXPIRE_MINUTES?: string;
  GEMINI_API_KEY?: string;
  LEADFORGE_MODEL?: string;
  SERVICE_API_KEY?: string;
  APOLLO_API_KEY?: string;
  CLAY_API_KEY?: string;
  CORS_ORIGINS?: string;
  PUBLIC_API_URL?: string;
  AGENCY_POSTAL_ADDRESS?: string;
  BOOTSTRAP_ADMIN_EMAIL?: string;
  BOOTSTRAP_ADMIN_PASSWORD?: string;
  RESEND_API_KEY?: string;
  EMAIL_FROM?: string;
}

export interface Principal {
  kind: "user" | "service";
  role: string;
  userId: string | null;
  email: string | null;
  orgId: string | null;
}

export type AppEnv = {
  Bindings: Env;
  Variables: { db: D1Database; principal: Principal };
};
