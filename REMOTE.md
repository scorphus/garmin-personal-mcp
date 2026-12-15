# Remote server on Render

This fork can run the server over Streamable HTTP on Render, so that a claude.ai custom connector
can call it. `dist/http.js` serves the same tools and prompts as `dist/index.js`, plus
`getActivityFitFile`, which returns the original .FIT file of an activity as base64.

## Endpoints

- `GET /health` answers 200 without a token. Render's health check uses it.
- `/mcp` serves MCP. Each request must carry `MCP_API_TOKEN`, either as the header
  `Authorization: Bearer <MCP_API_TOKEN>` or in the path, as `/mcp/<MCP_API_TOKEN>`. Without it,
  or with a wrong one, the answer is 401.

The server does not start when `MCP_API_TOKEN` is missing or has fewer than 32 characters.

## Deploy

1. In the Render dashboard, choose New > Blueprint and pick this repository. Render reads
   `render.yaml` and makes one free web service.
2. When Render asks for `GARMIN_PERSONAL_API_KEY`, paste your Garmin personal API key. Render makes
   `MCP_API_TOKEN` itself.
3. Wait for the first deploy to finish.

Both secrets are in the service's Environment page. Change the Garmin key there when it expires.
To make a new `MCP_API_TOKEN`, edit its value there, then update the connector URL.

`GARMIN_DATA_DIR` is `/tmp/garmin-data`. The disk of a free instance is erased at each restart and
deploy, so the server downloads a .FIT file again when it needs it.

## Connect Claude

In claude.ai, open Settings > Connectors > Add custom connector, and paste this URL:

```text
https://<service>.onrender.com/mcp/<MCP_API_TOKEN>
```

`<service>` is the name of the service in its onrender.com address. Copy `MCP_API_TOKEN` from the
Environment page and paste it as it is. The URL holds the secret: do not share it.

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
`src/remote-tools.ts`, `tsdown.http.config.ts`, `render.yaml`, this file and their tests. So the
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
