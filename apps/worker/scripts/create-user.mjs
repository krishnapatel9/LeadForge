// Creates a dashboard user or resets their password.
//   DATABASE_URL=... npm run create-user -- you@agency.com admin
// Prompts for the password (or reads LEADFORGE_PASSWORD).
import { Client } from "@neondatabase/serverless";
import { createInterface } from "node:readline/promises";
import { hashPassword, MIN_PASSWORD_LENGTH } from "../src/crypto.ts";

const [email, role = "admin"] = process.argv.slice(2);
if (!email?.includes("@") || !["admin", "ae", "ops"].includes(role)) throw new Error("Usage: create-user <email> [admin|ae|ops]");
if (!process.env.DATABASE_URL) throw new Error("Set DATABASE_URL to the Neon connection string.");

let password = process.env.LEADFORGE_PASSWORD;
if (!password) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  password = await rl.question(`Password (at least ${MIN_PASSWORD_LENGTH} characters, shown as you type): `);
  rl.close();
}
if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);

const db = new Client(process.env.DATABASE_URL.replace(/\+\w+:\/\//, "://"));
await db.connect();
try {
  const hash = await hashPassword(password);
  const address = email.trim().toLowerCase();
  const updated = await db.query("update users set password_hash=$2, role=$3, is_active=true where lower(email)=$1", [address, hash, role]);
  if (!updated.rowCount) {
    await db.query("insert into users (org_id, email, role, password_hash) select id, $1, $2, $3 from organizations limit 1", [address, role, hash]);
  }
  console.log(`${updated.rowCount ? "Password reset for" : "Created"} ${address} (${role}).`);
} finally {
  await db.end();
}
