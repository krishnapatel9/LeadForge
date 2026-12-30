# LeadForge dashboard

Next.js 14, exported as static files and served by Cloudflare (`wrangler.toml`).

- `npm run dev -- -p 3001` for local development (API address: `NEXT_PUBLIC_API_BASE`, default `http://localhost:8000`).
- `npm run deploy` builds and publishes. The live addresses are in `.env.production`.

If a build on OneDrive fails with `EINVAL readlink`, delete `.next` and run it again.
