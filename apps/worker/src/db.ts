/**
 * Cloudflare D1 helpers. D1 has no interactive transactions: multi-statement writes go
 * through `db.batch()`, which is atomic, with the preconditions written into each statement.
 */
const BOOLEANS = new Set(["active", "is_active", "do_not_contact", "email_verified", "bounced", "insufficient_signal", "resolved"]);
const JSON_COLUMNS = new Set(["tech_stack", "raw_enrichment", "hiring_signals", "news_triggers",
  "personalization_angles", "icp_filter", "detail", "payload"]);

/** SQLite stores booleans as 0/1 and JSON as text; give the API the real types. */
function decode(row: any) {
  for (const key in row) {
    if (row[key] === null) continue;
    if (BOOLEANS.has(key)) row[key] = Boolean(row[key]);
    else if (JSON_COLUMNS.has(key)) row[key] = JSON.parse(row[key]);
  }
  return row;
}

export const stmt = (db: D1Database, sql: string, params: unknown[] = []) => db.prepare(sql).bind(...params);

export async function rows<T = any>(db: D1Database, sql: string, params: unknown[] = []): Promise<T[]> {
  return (await stmt(db, sql, params).all()).results.map(decode) as T[];
}

export async function one<T = any>(db: D1Database, sql: string, params: unknown[] = []): Promise<T | undefined> {
  return (await rows<T>(db, sql, params))[0];
}

/** Returns the number of rows changed. */
export async function run(db: D1Database, sql: string, params: unknown[] = []): Promise<number> {
  return (await stmt(db, sql, params).run()).meta.changes;
}

export const now = () => new Date().toISOString();

export const isUuid = (v: string) => /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(v);

/** A constant list for `in (...)`. Only for values defined in this code, never user input. */
export const sqlList = (values: readonly string[]) => values.map((v) => `'${v}'`).join(",");

/** Latest score per lead, joined instead of queried once per lead. */
export const LATEST_SCORE = `(select lead_id, tier, total_score from (
  select lead_id, tier, total_score,
    row_number() over (partition by lead_id order by created_at desc, rowid desc) as rn
  from lead_scores) where rn = 1) latest_score`;
