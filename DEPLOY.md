# Deploying LeadForge (all on Cloudflare, free plan)

| Part | Where |
|---|---|
| Dashboard | Worker `leadforge-dashboard` (static files) |
| API | Worker `leadforge-api` |
| Database | D1 database `leadforge` |

Sign in once with `npx wrangler login`, using the account in the two `wrangler.toml` files.

## API and database (from `apps/worker`)

```powershell
npm install
npm run migrate -- --remote
npm run deploy
npx wrangler secret put JWT_SECRET
npx wrangler secret put GEMINI_API_KEY
```

`JWT_SECRET` is any long random string. A new account also needs a D1 database first
(`npx wrangler d1 create leadforge`, then put its id in `wrangler.toml`).

Create your sign-in (it prompts for the password), and optionally add demo data:

```powershell
npm run create-user -- you@example.com admin
npm run seed
```

Optional secrets: `SERVICE_API_KEY` (automation), `RESEND_API_KEY` and `EMAIL_FROM` (real email).
Non-secret settings are in `wrangler.toml`; set your real postal address there before sending.

## Dashboard (from `apps/dashboard`)

```powershell
npm install
npm run deploy
```

The addresses are in `.env.production`. If they change, update `CORS_ORIGINS` in
`apps/worker/wrangler.toml` too and deploy both.

## Notes

* **Free-plan CPU limit** is 10 ms per request. Waiting on Gemini or D1 doesn't count; password
  hashing at sign-in is the heaviest step. Error 1102 means a request went over.
* Rate limits are set in `wrangler.toml` (see the README). The per-minute ones are approximate,
  counted per Cloudflare location; the daily ones are exact.
* D1 keeps restorable history: `npx wrangler d1 time-travel info leadforge`.
* The old Render service, Vercel project, Neon database and `leadforge-keepalive` Worker are unused
  and can be deleted.
