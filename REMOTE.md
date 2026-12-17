# Remote server on Render

This fork can run the server over Streamable HTTP on Render, so that a claude.ai custom connector
can call it. `dist/http.js` serves the same tools and prompts as `dist/index.js`, plus
`getActivityFitFile`, which returns the original .FIT file of an activity as base64.

## Endpoints

- `GET /health` answers 200 without a token. Render's health check uses it.
- `/mcp` serves MCP. Each request must carry `Authorization: Bearer <token>`, where the token is
  an access token from the sign-in below or `MCP_API_TOKEN` itself, for clients that can set a
  header. Without it, or with a wrong one, the answer is 401 with a `WWW-Authenticate` header that
  points to the resource metadata.
- `/.well-known/oauth-protected-resource/mcp` and `/.well-known/oauth-authorization-server`
  describe the sign-in, as the MCP authorization specification asks.
- `POST /register` registers a client (OAuth dynamic client registration). Only `https` redirect
  URIs, and `http` ones on `localhost` or `127.0.0.1`, are accepted.
- `GET /authorize` shows the sign-in page, with one password field. The password is
  `MCP_API_TOKEN`. `POST /authorize` checks it and sends the browser back to the client with a
  code.
- `POST /token` changes a code (PKCE S256 required) or a refresh token into a new access token
  and refresh token.
- `GET /dashboard` serves the saved dashboard page, `garmin-dashboard.html` in the data folder, and
  `GET /year-card` the newest year card, `garmin-year-<year>.html`. Without a page the answer is 404.
  Both pages carry a `Content-Security-Policy` header that starts with `sandbox allow-scripts`, so
  a page runs with an origin of its own and cannot reach the sign-in page or its cookie. The page
  cannot use `localStorage` there: a language, theme, card style or layout chosen in it lasts for
  that visit only.
  A browser without the page cookie gets a sign-in page with one password field, `MCP_API_TOKEN`.
  The right password sets the cookie `garmin_view` (30 days, `HttpOnly; Secure; SameSite=Lax`),
  which opens these two pages only, never `/mcp` or `/refresh`. `Authorization: Bearer
  <MCP_API_TOKEN>` also opens them.
- `POST /refresh` updates the saved dashboard page with new Garmin data, as the `refresh` command
  does, then saves the data folder (see Saved data). It takes the same `Authorization` header as
  `/mcp`. The answer is JSON: `pages` (each updated page with its `sync`: Garmin calls, new
  activities and what failed), `failed` (pages not updated, with the error) and `partial` (pages
  updated with gaps). It is 500 when a page could not be updated, for example when no page exists.

The sign-in stores nothing. Client ids, codes and tokens carry their own data and are signed with
a key made from `MCP_API_TOKEN`, so a new `MCP_API_TOKEN` signs out every client. Lifetimes: a
sign-in page 10 minutes, a code 5 minutes, an access token 30 days, a refresh token 90 days. A
code and a refresh token can be used again until they expire, because the server keeps no list
of used ones.

The public address of the server, used in the sign-in data, is `RENDER_EXTERNAL_URL`, which
Render sets. Without it, the address is `http://localhost:<PORT>`.

The server does not start when `MCP_API_TOKEN` is missing or has fewer than 32 characters.

## Deploy

1. In the Render dashboard, choose New > Blueprint and pick this repository. Render reads
   `render.yaml` and makes one free web service.
2. When Render asks for `GARMIN_PERSONAL_API_KEY`, paste your Garmin personal API key. Render makes
   `MCP_API_TOKEN` itself.
3. Wait for the first deploy to finish.

Both secrets are in the service's Environment page. Change the Garmin key there when it expires.
To make a new `MCP_API_TOKEN`, edit its value there, then sign in again from the connector.

The server asks Garmin for an access token once, keeps it in `garmin-token.bin` in the data folder,
encrypted with AES-256-GCM under a key made from `MCP_API_TOKEN`, and gives it to every tool call
until 5 minutes before it expires (24 hours at most) or until Garmin refuses it.

`GARMIN_DATA_DIR` is `/tmp/garmin-data`. The disk of a free instance is erased at each restart and
deploy. Without `DATABASE_URL`, the dashboard page, the caches and the .FIT files are lost then.

## Saved data

With `DATABASE_URL`, the server keeps the files of the data folder in a Postgres table,
`garmin_files`, which it makes at the first start:

- At start, it writes every saved file back into the data folder. `/health` answers at once;
  `/mcp`, `/dashboard`, `/year-card` and `/refresh` wait until the files are back. When the
  database cannot be read, they answer 503 and the next request tries again.
- 2 seconds after the last MCP request, after each `/refresh`, and when Render stops the
  instance (SIGTERM), it saves the new and changed files and removes the rows of deleted files.
  Each save reads and hashes every file of the folder.
- It does not save temporary files (`.tmp`) or files over 10 MB. It does not restore a row whose
  path is absolute or holds `..`: the log names it.
- Each row carries a check that only a server with the same `MCP_API_TOKEN` can make. It does not
  restore a row whose check fails, the log names it, and the next save replaces or removes it. A
  new `MCP_API_TOKEN` makes every row fail the check, so the saved data is dropped and fetched
  again from Garmin.
- It checks the certificate and the host name of the database (`ssl: "verify-full"`), whatever
  `sslmode` the connection string carries. A database without TLS, or with a certificate that
  Node.js does not trust, is refused.

Render's free Postgres expires after 30 days, so use Neon, whose free plan does not expire:

1. Make a project at https://neon.tech and copy its connection string, which ends in
   `?sslmode=require`.
2. In the Render dashboard, open the service's Environment page and paste it as the value of
   `DATABASE_URL`. Render restarts the service.

## Dashboard in the browser

Bookmark this address on your computer and your phone:

```text
https://<service>.onrender.com/dashboard
```

The first time, the page asks for `MCP_API_TOKEN`; the browser then keeps the cookie for 30 days.
The page holds its data and code, so it needs nothing else from the server.

To get a fresh page in the morning, ask your assistant to update the dashboard: `writeDashboard`
fetches the new night from Garmin and writes the page, and the bookmark shows it.

## Refresh every night

`.github/workflows/refresh-dashboard.yml` calls `POST /refresh` every day at 21:30 UTC: 22:30 in
Berlin in winter, 23:30 in summer. It waits for a sleeping instance to start and tries again 3
times. To set it up:

1. In the repository on GitHub, open Settings > Secrets and variables > Actions and add two
   repository secrets: `MCP_URL`, the address of the service with no slash at the end
   (`https://<service>.onrender.com`), and `MCP_API_TOKEN`.
2. GitHub turns off scheduled workflows on a fork. Open the Actions tab and enable workflows.
3. To run it now, open Actions > Refresh dashboard > Run workflow.

GitHub turns off a scheduled workflow when the repository has had no activity for 60 days. The
Actions tab then shows a button to turn it on again.

The page must exist first: ask your assistant for the training dashboard once.

## Connect Claude

In claude.ai, open Settings > Connectors > Add custom connector, and paste this URL:

```text
https://<service>.onrender.com/mcp
```

`<service>` is the name of the service in its onrender.com address. Leave the OAuth client fields
empty: Claude registers itself. Then click Connect. A sign-in page opens; paste `MCP_API_TOKEN`
from the Environment page and click Sign in. The page names the site it sends you back to,
`claude.ai`: do not sign in when it names another one.

## Cold start

A free instance stops after about 15 minutes without requests. The next request starts it again,
which takes a few seconds, and sometimes up to a minute. Nothing calls `/health` on a schedule,
on purpose: a free instance must be allowed to stop.

## Garmin answers 500 to the token request

Every tool result reads `Token request failed: HTTP 500`, with an empty body, while the same key
gets a token from a home address. Garmin's token service refuses requests from some cloud
addresses, Render's among them:
https://forums.garmin.com/developer/connect-iq/i/bug-reports/personal-api-token-endpoint-returns-500-for-valid-keys-from-aws-eu-west-1-since-2026-12-04

The relay in `relay/` is a Cloudflare Worker that sends each request on to
`https://personal.connectapi.garmin.com` and returns Garmin's answer unchanged, so Garmin sees a
Cloudflare address instead of Render's. Your Garmin key and the access token pass through it, so
use only a Worker in your own Cloudflare account. The Worker logs nothing.

1. Make a free account at https://dash.cloudflare.com/sign-up.
2. In the `relay/` folder of a clone, run `npx wrangler deploy`. The first time you use Wrangler,
   it opens the browser to log in to Cloudflare. When your account has no `workers.dev` subdomain
   yet, Wrangler asks you to set one up.
3. The address of the Worker is `https://garmin-relay.<subdomain>.workers.dev`.
4. In the Render dashboard, open the service's Environment page, add `GARMIN_BASE_URL` with that
   address as its value, with no slash at the end, and save. Render restarts the service.

Without `GARMIN_BASE_URL`, the server calls Garmin directly.

## Local test

```bash
pnpm build && pnpm exec tsdown -c tsdown.http.config.ts
MCP_API_TOKEN=<32 or more characters> GARMIN_PERSONAL_API_KEY=<key> PORT=8787 node dist/http.js
```

## A tool that does not apply on Render

`scheduleDashboardRefresh` sets up launchd, cron or the Windows Task Scheduler on the machine that
runs the server. No scheduler runs on Render: the workflow above does that work. The tool stays in
the list, but its result is of no use on Render.

## Sync with upstream

The remote server is in files that upstream does not have: `src/http.ts`, `src/remote-http.ts`,
`src/remote-auth.ts`, `src/remote-store.ts`, `src/remote-token.ts`, `src/remote-tools.ts`,
`tsdown.http.config.ts`, `render.yaml`, `.github/workflows/refresh-dashboard.yml`, `relay/`, this
file and their tests (`test/http.test.ts`, `test/remote-*.test.ts`, `test/relay.test.ts`,
`test/fake-store.ts` and `test/e2e/remote-pages.e2e.ts`). It also adds
one line to `package.json`, the Postgres client `postgres`, so a sync that changes the dependencies
can conflict there and in `pnpm-lock.yaml`: keep both sides, then run `pnpm install`. Otherwise the
Sync fork button on GitHub brings upstream's commits without conflicts in these files. To do the
same from a clone:

```bash
git remote add upstream https://github.com/indaco/garmin-personal-mcp.git
git fetch upstream
git switch main
git merge upstream/main
```

Run `pnpm test` after a sync: the tests of the remote server start upstream's `createServer`,
call its .FIT download and its `refreshPages`, so they fail when upstream changes one of them.
