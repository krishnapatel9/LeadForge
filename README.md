# LeadForge

AI-powered lead generation and outreach for a digital marketing agency: ingest a lead, research it,
score it, draft an email, approve it, send it. Planning documents are in `docs/` (they describe the
original FastAPI + Postgres design).

**Live demo:** https://leadforge-dashboard.krishna-patel092004.workers.dev

| | |
|---|---|
| Dashboard | https://leadforge-dashboard.krishna-patel092004.workers.dev |
| API health | https://leadforge-api.krishna-patel092004.workers.dev/health |

The data is synthetic (`.example` addresses only) and no email is sent. Demo login: `demo@demo.com` / `E4s8XqiZuvwJbk9N7OC2` (can run research, scoring and drafting; cannot approve emails).

| Part | Tech |
|---|---|
| API (`apps/worker`) | Cloudflare Workers, TypeScript, Hono |
| Database | Cloudflare D1 (SQLite), schema in `apps/worker/migrations` |
| Dashboard (`apps/dashboard`) | Next.js 14, static export on Cloudflare |
| AI | Google Gemini |
| Email | Resend (optional; without it, approved emails are only logged) |
| Automation | Apollo / Clay / n8n push to `POST /leads/ingest` with the service key |

## Lead pipeline

One state machine (`apps/worker/src/state.ts`). A step runs only from the stages listed; anything else
returns `409`, and an opted-out lead returns `400`.

| Step | Allowed from | Leaves the lead in |
|---|---|---|
| Research (`POST /leads/{id}/research`) | new, enriched, researched, scored | researched |
| Score (`POST /leads/{id}/score`) | researched, scored | scored |
| Draft (`POST /leads/{id}/draft-outreach`) | scored, outreach_drafted | outreach_drafted |
| Approve (`POST /leads/{id}/outreach/approve`) | outreach_drafted | outreach_sent |
| Reject (`POST /leads/{id}/outreach/reject`) | outreach_drafted | scored |

If research flags `insufficient_signal`, drafting is refused (`422`). AI or email failures return `502`
and are listed on the Integrations page. If a send is interrupted, the email is never re-sent
automatically; after 5 minutes it can be rejected.

## Run locally

```powershell
cd apps/worker
npm install
Copy-Item .dev.vars.example .dev.vars   # then fill in JWT_SECRET and GEMINI_API_KEY
npm run migrate -- --local
npm run create-user -- you@example.com admin --local
npm run seed -- --local                 # optional demo data
npm run dev                             # http://localhost:8787
```

In a second terminal:

```powershell
cd apps/dashboard
npm install
$env:NEXT_PUBLIC_API_BASE = "http://localhost:8787"
npm run dev -- -p 3001
```

Tests (they use wrangler's local D1, no setup): `npm test` in `apps/worker`.

## Access

Every API route except `/health`, `/auth/login` and the signed unsubscribe link needs a signed-in user
or the service key. There are no default accounts.

| Role | Can do |
|---|---|
| `admin` | Everything |
| `ae` | View leads, run research/score/draft, **approve or reject outreach** |
| `ops` | View leads, ingest, run the pipeline, manage campaigns. Cannot approve |
| Service key (`X-API-Key`) | Ingest, research, score, draft. Cannot approve or read the dashboard API |

Passwords are hashed with PBKDF2; tokens last 8 hours and the user is re-read on every request.
Every outreach email carries a postal address, a signed one-click unsubscribe link and
`List-Unsubscribe` headers; unsubscribing cancels any pending draft.

## Limits

| Limit | Value | Where |
|---|---|---|
| Requests per IP | 120 a minute | `wrangler.toml` |
| Sign-ins per IP | 10 a minute | `wrangler.toml` |
| AI calls per account | 6 a minute | `wrangler.toml` |
| AI calls, non-admin account | 40 a day | `AI_DAILY_LIMIT` |
| Changes, non-admin account | 200 a day | `WRITE_DAILY_LIMIT` |

A shared account shares its allowance. Over a limit, the API answers `429`.

## Deploying

See [DEPLOY.md](DEPLOY.md).
