// Runs SQL against the D1 database through wrangler. --local targets the dev copy.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const wrangler = join(root, "node_modules", "wrangler", "bin", "wrangler.js");
export const target = process.argv.includes("--local") ? "--local" : "--remote";

export const sql = (value) =>
  value === null || value === undefined ? "null"
  : typeof value === "number" ? String(value)
  : typeof value === "boolean" ? (value ? "1" : "0")
  : `'${String(typeof value === "object" ? JSON.stringify(value) : value).replace(/'/g, "''")}'`;

function wranglerRun(args) {
  const res = spawnSync(process.execPath, [wrangler, "d1", "execute", "leadforge", target, "--yes", ...args],
    { cwd: root, encoding: "utf8", env: { ...process.env, WRANGLER_HIDE_BANNER: "true" } });
  if (res.status !== 0) throw new Error(`wrangler failed:\n${res.stdout}\n${res.stderr}`);
  return res.stdout;
}

/** Rows of one SELECT. */
export function query(command) {
  const out = wranglerRun(["--json", "--command", command]);
  return JSON.parse(out.slice(out.indexOf("[")))[0].results;
}

/** Runs a list of statements from a temporary file that is removed afterwards. */
export function execute(statements) {
  const dir = mkdtempSync(join(tmpdir(), "leadforge-"));
  const file = join(dir, "run.sql");
  try {
    writeFileSync(file, statements.map((s) => s + ";").join("\n"), { mode: 0o600 });
    wranglerRun(["--file", file]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
