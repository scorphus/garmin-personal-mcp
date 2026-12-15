import { createHash, timingSafeEqual } from "node:crypto";
import {
  createServer as createHttpServer,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from "node:http";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { GarminApiClient } from "./api-client";
import { loadConfig } from "./config";
import { log } from "./log";
import { registerRemoteTools } from "./remote-tools";
import { createServer } from "./server";
import { GarminTools } from "./tools";

const digest = (s: string) => createHash("sha256").update(s).digest();

/** The token from `Authorization: Bearer <token>` or from the path `/mcp/<token>`. */
function givenTokens(req: IncomingMessage, path: string): string[] {
  const tokens: string[] = [];
  const bearer = /^Bearer (.+)$/i.exec(req.headers.authorization ?? "");
  if (bearer?.[1]) tokens.push(bearer[1]);
  if (path.startsWith("/mcp/")) {
    try {
      tokens.push(decodeURIComponent(path.slice("/mcp/".length)));
    } catch {
      // not a valid escape: it cannot be the token
    }
  }
  return tokens;
}

/** The request for the MCP handler, at a URL without the token. */
async function webRequest(req: IncomingMessage): Promise<Request> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (value !== undefined) headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  const body = chunks.length > 0 ? Buffer.concat(chunks) : undefined;
  return new Request("http://localhost/mcp", { method: req.method, headers, body });
}

export function main(env: NodeJS.ProcessEnv): Server {
  const token = env.MCP_API_TOKEN ?? "";
  if (token.length < 32) throw new Error("MCP_API_TOKEN must have 32 characters or more");
  // equal-length digests: timingSafeEqual needs equal lengths, and the length of the token stays hidden
  const expected = digest(token);
  const authorized = (req: IncomingMessage, path: string) =>
    givenTokens(req, path).some((t) => timingSafeEqual(digest(t), expected));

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
    const path = (req.url ?? "/").split("?")[0];
    if (req.method === "GET" && path === "/health") {
      res.writeHead(200).end("ok");
      return;
    }
    if (path !== "/mcp" && !path.startsWith("/mcp/")) {
      res.writeHead(404).end();
      return;
    }
    if (!authorized(req, path)) {
      res.writeHead(401).end();
      return;
    }
    serve(req, res).catch((e: unknown) => {
      log("WARN", `MCP request failed: ${e instanceof Error ? e.message : String(e)}`);
      res.destroy();
    });
  });
  const serve = async (req: IncomingMessage, res: ServerResponse) => {
    const answer = await mcp.fetch(await webRequest(req));
    res.writeHead(answer.status, Object.fromEntries(answer.headers));
    if (answer.body) for await (const chunk of answer.body) res.write(chunk);
    res.end();
  };
  return http.listen(Number(env.PORT ?? 3000));
}
