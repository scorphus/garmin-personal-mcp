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

The server stores nothing. Client ids, codes and tokens carry their own data and are signed with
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

`GARMIN_DATA_DIR` is `/tmp/garmin-data`. The disk of a free instance is erased at each restart and
deploy, so the server downloads a .FIT file again when it needs it.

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

## Local test

```bash
pnpm build && pnpm exec tsdown -c tsdown.http.config.ts
MCP_API_TOKEN=<32 or more characters> GARMIN_PERSONAL_API_KEY=<key> PORT=8787 node dist/http.js
```

## Tools that do not apply on Render

The dashboard and year card tools write HTML files to the data folder, and
`scheduleDashboardRefresh` sets up launchd, cron or the Windows Task Scheduler on the machine that
runs the server. On Render these files are temporary and no scheduler runs. The tools stay in the
list, but their results are of no use on Render.

## Sync with upstream

The remote server is in files that upstream does not have: `src/http.ts`, `src/remote-http.ts`,
`src/remote-auth.ts`, `src/remote-tools.ts`, `tsdown.http.config.ts`, `render.yaml`, this file and their tests. So the
Sync fork button on GitHub brings upstream's commits without conflicts in these files. To do the
same from a clone:

```bash
git remote add upstream https://github.com/indaco/garmin-personal-mcp.git
git fetch upstream
git switch main
git merge upstream/main
```

Run `pnpm test` after a sync: the tests of the remote server start upstream's `createServer` and
call its .FIT download, so they fail when upstream changes either one.
