import { Client } from "@neondatabase/serverless";

/** Neon's connection string in any spelling (the Python API accepted "+asyncpg" too). */
export function normalizeDatabaseUrl(url: string): string {
  return url.trim().replace(/^postgres(ql)?(\+\w+)?:\/\//, "postgresql://").replace(/([?&])ssl=/, "$1sslmode=");
}

/** One WebSocket connection per request: Workers can't share sockets between requests. */
export async function connect(url: string): Promise<Client> {
  const client = new Client(normalizeDatabaseUrl(url));
  await client.connect();
  return client;
}

export async function rows<T = any>(db: Client, text: string, params: unknown[] = []): Promise<T[]> {
  return (await db.query(text, params)).rows as T[];
}

export async function one<T = any>(db: Client, text: string, params: unknown[] = []): Promise<T | undefined> {
  return (await rows<T>(db, text, params))[0];
}

/** Runs `fn` in a transaction; any throw rolls everything back. */
export async function tx<T>(db: Client, fn: () => Promise<T>): Promise<T> {
  await db.query("BEGIN");
  try {
    const result = await fn();
    await db.query("COMMIT");
    return result;
  } catch (err) {
    await db.query("ROLLBACK").catch(() => {});
    throw err;
  }
}

export async function logActivity(
  db: Client, leadId: string, actor: string, action: string, detail: unknown = {},
): Promise<void> {
  await db.query("insert into activity_log (lead_id, actor, action, detail) values ($1,$2,$3,$4)",
    [leadId, actor, action, JSON.stringify(detail)]);
}

export const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** Latest score per lead, joined instead of queried once per lead. */
export const LATEST_SCORE = `(select distinct on (lead_id) lead_id, tier, total_score
  from lead_scores order by lead_id, created_at desc) latest_score`;
