// Applies apps/api/db/migrations/*.sql that haven't run yet (tracked in schema_migrations,
// the same table the old Python runner used).  DATABASE_URL=... npm run migrate
import { Client } from "@neondatabase/serverless";
import { readdirSync, readFileSync } from "node:fs";

if (!process.env.DATABASE_URL) throw new Error("Set DATABASE_URL to the Neon connection string.");
const dir = new URL("../../api/db/migrations/", import.meta.url);
const db = new Client(process.env.DATABASE_URL.replace(/\+\w+:\/\//, "://"));
await db.connect();
try {
  const exists = async (t) => (await db.query("select to_regclass($1) is not null as ok", [t])).rows[0].ok;
  const tracked = await exists("public.schema_migrations");
  await db.query("create table if not exists schema_migrations (filename text primary key, applied_at timestamptz not null default now())");
  if (!tracked && (await exists("public.organizations"))) {
    await db.query("insert into schema_migrations (filename) values ('0001_init.sql') on conflict do nothing");
  }
  const done = new Set((await db.query("select filename from schema_migrations")).rows.map((r) => r.filename));
  for (const file of readdirSync(dir).filter((f) => f.endsWith(".sql")).sort()) {
    if (done.has(file)) continue;
    console.log(`Applying ${file}`);
    await db.query(readFileSync(new URL(file, dir), "utf8"));
    await db.query("insert into schema_migrations (filename) values ($1) on conflict do nothing", [file]);
  }
  console.log("Database is up to date.");
} finally {
  await db.end();
}
