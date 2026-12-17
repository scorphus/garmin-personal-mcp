import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { readdir, readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { GarminApiClient } from "./api-client";
import { loadConfig } from "./config";
import { pageTarget, type WriteResult } from "./dashboard-page";
import { log } from "./log";
import { createAuth } from "./remote-auth";
import { persist, pgStore, type Store } from "./remote-store";
import { keepGarminToken } from "./remote-token";
import { registerRemoteTools } from "./remote-tools";
import { refreshPages } from "./schedule";
import { createParts, createServer } from "./server";
import { GarminTools } from "./tools";

const MAX_BODY = 1_000_000;

async function webRequest(req: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY) throw new Error("request body too large");
    chunks.push(chunk as Buffer);
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
  return new Request(new URL(req.url ?? "/", "http://localhost"), {
    method: req.method,
    headers,
    body,
  });
}

const NO_STORE = { "Cache-Control": "no-store" };

// the page's own <meta> policy plus a sandbox: a page planted in the database gets an origin of its own
const PAGE_POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline' 'unsafe-eval'",
  "style-src 'unsafe-inline'",
  "img-src data:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
];
const CARD_POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  "img-src data: blob:",
  "media-src blob:",
  "connect-src 'none'",
  "form-action 'none'",
  "base-uri 'none'",
];
const DASHBOARD_CSP = ["sandbox allow-scripts", ...PAGE_POLICY].join("; ");
const YEAR_CARD_CSP = [
  "sandbox allow-scripts allow-downloads allow-popups allow-popups-to-escape-sandbox",
  ...CARD_POLICY,
].join("; ");

async function servePage(file: string | undefined, csp: string, ask: string): Promise<Response> {
  const html = file === undefined ? undefined : await readFile(file).catch(() => undefined);
  if (html === undefined) {
    return new Response(`No page yet. Ask your assistant to ${ask}.`, {
      status: 404,
      headers: NO_STORE,
    });
  }
  return new Response(html, {
    headers: {
      ...NO_STORE,
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": csp,
    },
  });
}

async function newestYearCard(dir: string): Promise<string | undefined> {
  const newest = (await readdir(dir))
    .filter((f) => /^garmin-year-\d{4}\.html$/.test(f))
    .toSorted()
    .at(-1);
  return newest && join(dir, newest);
}

export function main(
  env: NodeJS.ProcessEnv,
  store: Store | undefined = env.DATABASE_URL ? pgStore(env.DATABASE_URL) : undefined,
): Server {
  const token = env.MCP_API_TOKEN ?? "";
  if (token.length < 32) throw new Error("MCP_API_TOKEN must have 32 characters or more");

  const config = loadConfig({
    ...env,
    GARMIN_DATA_DIR: env.GARMIN_DATA_DIR || "/tmp/garmin-data",
  });
  const restoreFetch = keepGarminToken(
    token,
    config.baseUrl,
    join(config.dataDir, "garmin-token.bin"),
  );
  const fit = new GarminTools(new GarminApiClient(config), config.dataDir);
  const mcp = createMcpHandler(() => {
    const server = createServer(config);
    registerRemoteTools(server, fit);
    return server;
  });

  const sync = store && persist(store, config.dataDir, token);
  let restoring: Promise<void> | undefined;
  const restored = async (): Promise<boolean> => {
    if (!sync) return true;
    restoring ??= sync.hydrate().catch((e: unknown) => {
      restoring = undefined;
      throw e;
    });
    return restoring.then(
      () => true,
      (e: unknown) => {
        log(
          "WARN",
          `could not restore the data folder: ${e instanceof Error ? e.message : String(e)}`,
        );
        return false;
      },
    );
  };
  void restored();

  const refresh = async () => {
    const { writer } = createParts(config);
    const reports: WriteResult[] = [];
    const { failed, partial } = await refreshPages(
      {
        async write(options) {
          const report = await writer.write(options);
          reports.push(report);
          return report;
        },
      },
      [""],
    );
    await sync?.flush();
    return Response.json(
      { pages: reports.map((r) => ({ path: r.path, sync: r.digest.sync })), failed, partial },
      { status: failed.length > 0 ? 500 : 200, headers: NO_STORE },
    );
  };

  const http = createHttpServer((req, res) => {
    respond(req, res).catch((e: unknown) => {
      log("WARN", `request failed: ${e instanceof Error ? e.message : String(e)}`);
      res.destroy();
    });
  });
  http.on("close", restoreFetch);
  const auth = createAuth(
    token,
    () => env.RENDER_EXTERNAL_URL || `http://localhost:${(http.address() as AddressInfo).port}`,
  );
  const pages: Partial<Record<string, () => Promise<Response>>> = {
    "/dashboard": async () =>
      servePage(pageTarget(config.dataDir, undefined), DASHBOARD_CSP, "write the dashboard"),
    "/year-card": async () =>
      servePage(await newestYearCard(config.dataDir), YEAR_CARD_CSP, "show the year card"),
  };
  const handle = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname;
    const route = `${request.method} ${path}`;
    if (route === "GET /health") return new Response("ok");
    const page = ["GET", "POST"].includes(request.method) ? pages[path] : undefined;
    const gated = path === "/mcp" || route === "POST /refresh";
    if (!gated && !page) return (await auth.handle(request)) ?? new Response(null, { status: 404 });
    const refused = gated ? await auth.gate(request) : undefined;
    if (refused) return refused;
    if (!(await restored())) {
      return new Response("The saved data could not be read. Try again in a minute.", {
        status: 503,
        headers: NO_STORE,
      });
    }
    if (page) return auth.view(request, page);
    return path === "/mcp" ? mcp.fetch(request) : refresh();
  };
  const respond = async (req: IncomingMessage, res: ServerResponse) => {
    const request = await webRequest(req);
    const answer = await handle(request);
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    if (answer.body) for await (const chunk of answer.body) res.write(chunk);
    res.end();
    if (request.url.endsWith("/mcp") && answer.status < 400) sync?.later();
  };
  if (sync) {
    const stop = () => {
      void sync.flush().then(() => process.exit(0));
    };
    process.once("SIGTERM", stop);
    http.on("close", () => process.off("SIGTERM", stop));
  }
  return http.listen(Number(env.PORT ?? 3000));
}
