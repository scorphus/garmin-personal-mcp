# Remote server on Render

These steps run the server on Render, so your assistant can reach it over the internet.

## Setup

1. **Deploy on Render.** In the Render dashboard, choose New > Blueprint and pick your fork. Paste
   your Garmin personal API key as `GARMIN_PERSONAL_API_KEY`. Render makes `MCP_API_TOKEN` itself.
   Both values are on the service's Environment page.
2. **Connect Claude.** In claude.ai, open Settings > Connectors > Add custom connector. Use the URL
   `https://<service>.onrender.com/mcp`. Set "Sign-in method" to "API key" and paste
   `MCP_API_TOKEN`. Leave "Send as" on `Authorization: Bearer`. Claude warns "This server uses
   OAuth, so it may not accept an API key"; click "Add anyway", because the server accepts it.
   The other way: leave the sign-in method on OAuth and paste `MCP_API_TOKEN` on the sign-in page
   that opens.
3. **When tool results say `Token request failed: HTTP 500`.** Garmin refuses token requests from
   some cloud addresses, Render's among them:
   https://forums.garmin.com/developer/connect-iq/i/bug-reports/personal-api-token-endpoint-returns-500-for-valid-keys-from-aws-eu-west-1-since-2026-12-04
   The relay in `relay/` sends the requests through Cloudflare instead. You need a free Cloudflare
   account. In `relay/`, run `npx wrangler deploy`. Then, in Render, set `GARMIN_BASE_URL` to
   `https://garmin-relay.<subdomain>.workers.dev`, with no slash at the end. Your Garmin key passes
   through the relay, so only use a relay in your own Cloudflare account.
4. **Keep the data across restarts.** Make a free project at https://neon.tech, in the same region
   as the Render service. In its Connect dialog, switch off "Connection pooling", copy the
   connection string and set it as `DATABASE_URL` in Render. Without it, the dashboard page, the
   caches and the .FIT files are lost at each restart.
5. **Dashboard in the browser.** Ask your assistant once to write the Garmin dashboard. Then open
   `https://<service>.onrender.com/dashboard` and paste `MCP_API_TOKEN`. The browser stays signed
   in for 30 days.
6. **Refresh every night.** On GitHub, open Settings > Secrets and variables > Actions and add two
   repository secrets: `MCP_URL` (`https://<service>.onrender.com`) and `MCP_API_TOKEN`. On a fork,
   open the Actions tab and enable workflows. The workflow "Refresh dashboard" then runs every day
   at 21:30 UTC. To run it now, open Actions > Refresh dashboard > Run workflow.

GitHub stops scheduled workflows after 60 days without activity in the repository. The refresh
removes the coach notes from the dashboard. They come back when your assistant writes the dashboard
again.

## Good to know

- A free Render instance stops after about 15 minutes without requests. The first request after
  that can take up to a minute and may fail once: ask again.
- A new `MCP_API_TOKEN` signs every client out. It also drops the saved data, which is then
  fetched again from Garmin.
- The server asks Garmin for an access token once and reuses it until it expires.
- `scheduleDashboardRefresh` does nothing useful on Render. The workflow above does that job.

## Get upstream's changes

Merge `upstream/main` into `main` by hand:

```bash
git remote add upstream https://github.com/indaco/garmin-personal-mcp.git
git fetch upstream
git switch main
git merge upstream/main
```

A conflict can only be in `package.json` and `pnpm-lock.yaml`. Keep the `postgres` line, then run
`pnpm install`. Run `pnpm test` after the merge.

## Local test

```bash
pnpm build && pnpm exec tsdown -c tsdown.http.config.ts
MCP_API_TOKEN=<32 or more characters> GARMIN_PERSONAL_API_KEY=<key> PORT=8787 node dist/http.js
```
