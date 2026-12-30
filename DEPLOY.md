# Deploying LeadForge for free

| Part | Where | Cost |
|---|---|---|
| Dashboard (Next.js) | Vercel, project `lead-forge-u97p` | Free |
| API (`apps/worker`, TypeScript + Hono) | Cloudflare Workers | Free |
| Database (Postgres) | Neon | Free, 0.5 GB |

## 1. Database: Neon

Create a project at https://neon.tech and copy the connection string (**Connect**).
An existing LeadForge database works as it is. For a new one, apply the schema:

```powershell
cd apps/worker
npm install
$env:DATABASE_URL = "<Neon connection string>"
npm run migrate
```

## 2. API: Cloudflare Workers

From `apps/worker`:

```powershell
npx wrangler login
npx wrangler deploy
```

Then set the secrets (each command prompts for the value):

```powershell
npx wrangler secret put DATABASE_URL
npx wrangler secret put JWT_SECRET
npx wrangler secret put GEMINI_API_KEY
```

`JWT_SECRET` is any long random string. Optional secrets: `SERVICE_API_KEY` (for
`/leads/ingest` automation), `BOOTSTRAP_ADMIN_EMAIL` and `BOOTSTRAP_ADMIN_PASSWORD`
(creates that admin at first sign-in), `RESEND_API_KEY` and `EMAIL_FROM` (real email;
without them approved emails are only logged, see `npx wrangler tail`).

Non-secret settings (`CORS_ORIGINS`, `LEADFORGE_MODEL`, `AGENCY_POSTAL_ADDRESS`,
`PUBLIC_API_URL`) are in `wrangler.toml`. Put your real postal address there before
sending real email.

Open `https://leadforge-api.<your-subdomain>.workers.dev/health`: `{"status":"ok"}`.

## 3. Passwords

Passwords set by the old Python API (scrypt) don't work on the Worker. Reset yours once:

```powershell
$env:DATABASE_URL = "<Neon connection string>"
npm run create-user -- admin@leadforge.demo admin
Remove-Item Env:DATABASE_URL
```

## 4. Dashboard: Vercel

Set `NEXT_PUBLIC_API_BASE` (type **Config**) to the Worker URL, without a trailing
slash, and redeploy.

## Notes

* **Free-plan CPU limit:** 10 ms per request. Waiting on Gemini or Neon doesn't count;
  password hashing at sign-in is the heaviest step. If sign-in fails with error 1102,
  that limit is the reason.
* The sign-in throttle is per Worker instance. Add a Cloudflare rate-limiting rule for a hard limit.
* Delete the old Cloudflare Worker `leadforge-keepalive` and the Render service; neither is used.
* Local development: copy `.dev.vars.example` to `.dev.vars`, then `npm run dev`.
  Tests: `npm test` (uses an in-process Postgres, no setup).
* `apps/api` is the earlier Python version. It isn't deployed; it still holds the SQL
  migrations and the demo seed script.
