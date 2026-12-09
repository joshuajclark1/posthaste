# Push-to-deploy for the Posthaste Worker

After this is set up, editing `worker.js` in this repo and pushing to `main`
deploys it to Cloudflare automatically. No more copy-paste into the dashboard,
no more tab juggling.

## One-time setup (about 2 minutes, Josh at the keyboard)

1. **Cloudflare API token** — sign in to Cloudflare (Google), go to
   **My Profile → API Tokens → Create Token → Custom token**.
   - Permissions: **Cloudflare Workers: Edit** (and Account: Read is added
     automatically by the template if you start from "Edit Cloudflare
     Workers").
   - Account Resources: **Include → your account**.
   - Create it and copy the token. It is shown once — treat it like a
     password and never paste it into chat.
2. **GitHub secrets** — in this repo, **Settings → Secrets and variables →
   Actions → New repository secret**, add two:
   - `CLOUDFLARE_API_TOKEN` = the token from step 1
   - `CLOUDFLARE_ACCOUNT_ID` = `a94f10556fdf5678ce2f644dae98602e`
     (shown on the Cloudflare dashboard overview page; not a secret, just
     stored here for the workflow)
3. **Commit these files** — `worker.js`, `wrangler.toml`,
   `.github/workflows/deploy.yml`, `pricing.test.mjs`, this file — and push
   to `main`. The first push runs the workflow; check the **Actions** tab
   for a green check. That first run IS the deploy, so verify the live
   Worker afterwards (`/health` and a tools/list check).

## How it works

- Every push to `main` that touches `worker.js`, `wrangler.toml`, or the
  tests runs `node --test pricing.test.mjs` first, then `wrangler deploy`.
- The Worker name in `wrangler.toml` is `posthaste-api`, the same Worker
  already live, so deploys replace it in place.
- The KV binding `ORDERS` (id `4d64335790bd4bdbb30f0b26eb01537e`) is declared
  in `wrangler.toml`, so deploys keep pointing at the same orders store.
- Secrets already set in the Cloudflare dashboard (Stripe keys, Resend key,
  admin key, OpenAI challenge token) are NOT in this repo and are NOT
  touched by `wrangler deploy`.
- `worker.js` here is the single source of truth going forward. The copy at
  `~/workspace/agent-mail/api/worker.js` stays as the local working copy;
  keep the two in sync until the repo copy is confirmed as the deploy
  source.
