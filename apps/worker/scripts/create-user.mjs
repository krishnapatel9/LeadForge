// Creates a dashboard user or resets their password.
//   npm run create-user -- you@agency.com admin        (add --local for the dev database)
// Prompts for the password (or reads LEADFORGE_PASSWORD).
import { createInterface } from "node:readline/promises";
import { hashPassword, MIN_PASSWORD_LENGTH } from "../src/crypto.ts";
import { execute, query, sql } from "./d1.mjs";

const [email, role = "admin"] = process.argv.slice(2).filter((a) => !a.startsWith("--"));
if (!email?.includes("@") || !["admin", "ae", "ops"].includes(role)) throw new Error("Usage: create-user <email> [admin|ae|ops]");

let password = process.env.LEADFORGE_PASSWORD;
if (!password) {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  password = await rl.question(`Password (at least ${MIN_PASSWORD_LENGTH} characters, shown as you type): `);
  rl.close();
}
if (password.length < MIN_PASSWORD_LENGTH) throw new Error(`Password must be at least ${MIN_PASSWORD_LENGTH} characters.`);

const address = email.trim().toLowerCase();
const hash = await hashPassword(password);
const existed = query(`select 1 as x from users where lower(email) = ${sql(address)}`).length > 0;
execute([existed
  ? `update users set password_hash = ${sql(hash)}, role = ${sql(role)}, is_active = 1 where lower(email) = ${sql(address)}`
  : `insert into users (org_id, email, role, password_hash) select id, ${sql(address)}, ${sql(role)}, ${sql(hash)} from organizations limit 1`]);
console.log(`${existed ? "Password reset for" : "Created"} ${address} (${role}).`);
