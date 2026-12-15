import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import type { AddressInfo } from "node:net";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { GarminApiClient } from "./api-client";
import { loadConfig } from "./config";
import { log } from "./log";
import { createAuth } from "./remote-auth";
import { registerRemoteTools } from "./remote-tools";
import { createServer } from "./server";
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

export function main(env: NodeJS.ProcessEnv): Server {
  const token = env.MCP_API_TOKEN ?? "";
  if (token.length < 32) throw new Error("MCP_API_TOKEN must have 32 characters or more");

  const config = loadConfig({
    ...env,
    GARMIN_DATA_DIR: env.GARMIN_DATA_DIR || "/tmp/garmin-data",
  });
  const fit = new GarminTools(new GarminApiClient(config), config.dataDir);
  const mcp = createMcpHandler(() => {
    const server = createServer(config);
    registerRemoteTools(server, fit);
    return server;
  });

  const http = createHttpServer((req, res) => {
    respond(req, res).catch((e: unknown) => {
      log("WARN", `request failed: ${e instanceof Error ? e.message : String(e)}`);
      res.destroy();
    });
  });
  const auth = createAuth(
    token,
    () => env.RENDER_EXTERNAL_URL || `http://localhost:${(http.address() as AddressInfo).port}`,
  );
  const handle = async (request: Request): Promise<Response> => {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/health") return new Response("ok");
    if (path === "/mcp") return (await auth.gate(request)) ?? mcp.fetch(request);
    return (await auth.handle(request)) ?? new Response(null, { status: 404 });
  };
  const respond = async (req: IncomingMessage, res: ServerResponse) => {
    const answer = await handle(await webRequest(req));
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    if (answer.body) for await (const chunk of answer.body) res.write(chunk);
    res.end();
  };
  return http.listen(Number(env.PORT ?? 3000));
}
