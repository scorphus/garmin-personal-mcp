import { once } from "node:events";
import { mkdtemp, rm } from "node:fs/promises";
import type { Server } from "node:http";
import { type AddressInfo, connect as connectSocket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { main } from "../src/remote-http";
import { fitFile } from "./fit-file";

vi.mock("../src/log", () => ({ log: vi.fn() }));

const TOKEN = "a".repeat(40);
const GARMIN = "https://garmin.test";
const FIT = fitFile();
const realFetch = fetch;

/** Garmin answers the token request and the .FIT download; other URLs go to the test server. */
function fakeGarmin(input: string | URL | Request, init?: RequestInit): Promise<Response> {
  const url = String(input instanceof Request ? input.url : input);
  if (!url.startsWith(GARMIN)) return realFetch(input, init);
  if (url.includes("/personalapitoken-service/")) {
    return Promise.resolve(Response.json({ access_token: "garmin-token", expires_in: 86400 }));
  }
  if (url.includes("/download-service/files/activity/77")) {
    return Promise.resolve(new Response(FIT.slice()));
  }
  return Promise.resolve(new Response("not found", { status: 404 }));
}
let dataDir: string;
let server: Server;
let base: string;

beforeEach(async () => {
  dataDir = await mkdtemp(join(tmpdir(), "remote-http-"));
  server = main({
    MCP_API_TOKEN: TOKEN,
    PORT: "0",
    GARMIN_DATA_DIR: dataDir,
    GARMIN_BASE_URL: GARMIN,
  });
  await once(server, "listening");
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterEach(async () => {
  server.close();
  await rm(dataDir, { recursive: true, force: true });
});

async function connect(path: string, headers: Record<string, string>) {
  const client = new Client({ name: "test", version: "1" });
  await client.connect(
    new StreamableHTTPClientTransport(new URL(`${base}${path}`), { requestInit: { headers } }),
  );
  return client;
}

describe("remote HTTP server", () => {
  it.each([undefined, "", "short"])("refuses to start with MCP_API_TOKEN %j", (token) => {
    expect(() => main({ MCP_API_TOKEN: token, PORT: "0" })).toThrow(
      "MCP_API_TOKEN must have 32 characters or more",
    );
  });

  it.each([
    ["/mcp", {}],
    ["/mcp", { Authorization: `Bearer ${"b".repeat(40)}` }],
    ["/mcp", { Authorization: TOKEN }],
    [`/mcp/${"b".repeat(40)}`, {}],
    ["/mcp/%E0%A4%A", {}],
  ])("answers 401 on %s with headers %j", async (path, headers) => {
    const r = await fetch(`${base}${path}`, { method: "POST", headers, body: "{}" });
    expect(r.status).toBe(401);
  });

  it("answers 404 outside /mcp and /health", async () => {
    expect((await fetch(`${base}/other`)).status).toBe(404);
  });

  it.each([
    ["the Authorization header", "/mcp", { Authorization: `Bearer ${TOKEN}` }],
    ["the path", `/mcp/${TOKEN}`, {}],
  ])("serves the upstream tools with the token in %s", async (_, path, headers) => {
    const client = await connect(path, headers);
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("listActivities");
    expect(names).toContain("downloadActivityFit");
    await client.close();
  });

  it("returns the .FIT file of an activity as base64", async () => {
    vi.stubEnv("GARMIN_PERSONAL_API_KEY", "garmin-key");
    vi.stubGlobal("fetch", vi.fn(fakeGarmin));
    const client = await connect("/mcp", { Authorization: `Bearer ${TOKEN}` });
    const r = await client.callTool({
      name: "getActivityFitFile",
      arguments: { activityId: 77 },
    });
    await client.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();

    const [text, resource] = r.content as [
      { type: "text"; text: string },
      { type: "resource"; resource: { uri: string; mimeType: string; blob: string } },
    ];
    const json = JSON.parse(text.text);
    expect(json).toMatchObject({ activityId: 77, bytes: FIT.length });
    const file = Buffer.from(json.base64, "base64");
    expect(file.subarray(8, 12).toString("latin1")).toBe(".FIT");
    expect(resource).toEqual({
      type: "resource",
      resource: {
        uri: "garmin://activities/77.fit",
        mimeType: "application/vnd.ant.fit",
        blob: json.base64,
      },
    });
  });

  it("keeps serving after a client leaves in the middle of a request", async () => {
    const socket = connectSocket((server.address() as AddressInfo).port, "127.0.0.1");
    await once(socket, "connect");
    socket.write(
      `POST /mcp HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer ${TOKEN}\r\nContent-Length: 100\r\n\r\n{`,
    );
    socket.destroy();
    await once(socket, "close");
    expect((await fetch(`${base}/health`)).status).toBe(200);
  });

  it("answers /health without a token", async () => {
    const r = await fetch(`${base}/health`);
    expect(r.status).toBe(200);
  });
});
