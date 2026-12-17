import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import { type AddressInfo, connect as connectSocket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardWriter, type WriteResult } from "../src/dashboard-page";
import { log } from "../src/log";
import { main } from "../src/remote-http";
import type { Store } from "../src/remote-store";
import { fakeStore, SECRET } from "./fake-store";
import { fitFile } from "./fit-file";

vi.mock("../src/log", () => ({ log: vi.fn() }));

const TOKEN = SECRET;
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
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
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

const CALLBACK = "https://claude.ai/api/mcp/auth_callback";
const VERIFIER = "v".repeat(50);
const CHALLENGE = createHash("sha256").update(VERIFIER).digest("base64url");

async function register(redirect_uris: unknown = [CALLBACK]) {
  const r = await fetch(`${base}/register`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ redirect_uris, client_name: "test" }),
  });
  return { status: r.status, body: (await r.json()) as Record<string, unknown> };
}

function authorizeUrl(clientId: string, params: Record<string, string> = {}) {
  return `${base}/authorize?${new URLSearchParams({
    response_type: "code",
    client_id: clientId,
    redirect_uri: CALLBACK,
    code_challenge: CHALLENGE,
    code_challenge_method: "S256",
    state: "xyz",
    ...params,
  })}`;
}

/** The hidden request field of the sign-in page. */
async function signInRequest(clientId: string) {
  const html = await (await fetch(authorizeUrl(clientId))).text();
  return /name="request" value="([^"]+)"/.exec(html)?.[1] ?? "";
}

function post(path: string, fields: Record<string, string>) {
  return fetch(`${base}${path}`, {
    method: "POST",
    body: new URLSearchParams(fields),
    redirect: "manual",
  });
}

/** Register, sign in with the password and return the client id and the code. */
async function signIn() {
  const clientId = String((await register()).body.client_id);
  const r = await post("/authorize", { request: await signInRequest(clientId), password: TOKEN });
  const code = new URL(r.headers.get("location") ?? "").searchParams.get("code") ?? "";
  return { clientId, code };
}

function exchange(clientId: string, code: string, verifier = VERIFIER) {
  return post("/token", {
    grant_type: "authorization_code",
    client_id: clientId,
    code,
    redirect_uri: CALLBACK,
    code_verifier: verifier,
  });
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
  ])(
    "answers 401 on %s with headers %j, pointing to the resource metadata",
    async (path, headers) => {
      const r = await fetch(`${base}${path}`, { method: "POST", headers, body: "{}" });
      expect(r.status).toBe(401);
      expect(r.headers.get("www-authenticate")).toContain(
        `resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"`,
      );
    },
  );

  it.each(["/other", `/mcp/${TOKEN}`])("answers 404 on %s", async (path) => {
    expect((await fetch(`${base}${path}`, { method: "POST", body: "{}" })).status).toBe(404);
  });

  it("serves the upstream tools with MCP_API_TOKEN in the Authorization header", async () => {
    const client = await connect("/mcp", { Authorization: `Bearer ${TOKEN}` });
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

  it("signs the owner in and serves MCP with the access token", async () => {
    const { status, body } = await register();
    expect(status).toBe(201);
    expect(body).toMatchObject({ redirect_uris: [CALLBACK], token_endpoint_auth_method: "none" });
    const clientId = String(body.client_id);

    const pageAnswer = await fetch(authorizeUrl(clientId));
    expect(pageAnswer.status).toBe(200);
    expect(pageAnswer.headers.get("content-type")).toBe("text/html; charset=utf-8");
    const html = await pageAnswer.text();
    expect(html).toContain('type="password"');
    expect(html).toContain("<strong>claude.ai</strong>");
    const request = /name="request" value="([^"]+)"/.exec(html)?.[1] ?? "";

    const back = await post("/authorize", { request, password: TOKEN });
    expect(back.status).toBe(302);
    const location = new URL(back.headers.get("location") ?? "");
    expect(`${location.origin}${location.pathname}`).toBe(CALLBACK);
    expect(location.searchParams.get("state")).toBe("xyz");
    expect(location.searchParams.get("iss")).toBe(base);

    const r = await exchange(clientId, location.searchParams.get("code") ?? "");
    expect(r.status).toBe(200);
    const tokens = (await r.json()) as Record<string, unknown>;
    expect(tokens).toMatchObject({ token_type: "Bearer", expires_in: 30 * 86400 });

    const client = await connect("/mcp", {
      Authorization: `Bearer ${String(tokens.access_token)}`,
    });
    expect((await client.listTools()).tools.map((t) => t.name)).toContain("listActivities");
    await client.close();
  });

  it("gives new tokens for a refresh token", async () => {
    const { clientId, code } = await signIn();
    const first = (await (await exchange(clientId, code)).json()) as Record<string, string>;
    const r = await post("/token", {
      grant_type: "refresh_token",
      client_id: clientId,
      refresh_token: first.refresh_token,
    });
    expect(r.status).toBe(200);
    const tokens = (await r.json()) as Record<string, string>;
    const mcp = await fetch(`${base}/mcp`, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${tokens.access_token}`,
        "Content-Type": "application/json",
        Accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
    });
    expect(mcp.status).toBe(200);
  });

  it("shows the page again on a wrong password, without a redirect", async () => {
    const clientId = String((await register()).body.client_id);
    const request = await signInRequest(clientId);
    const r = await post("/authorize", { request, password: "b".repeat(40) });
    expect(r.status).toBe(401);
    const html = await r.text();
    expect(html).toContain("The password is not correct.");
    expect(html).toContain(`value="${request}"`);
  });

  it("refuses a code with a wrong PKCE verifier", async () => {
    const { clientId, code } = await signIn();
    const r = await exchange(clientId, code, "w".repeat(50));
    expect(r.status).toBe(400);
    expect(await r.json()).toEqual({ error: "invalid_grant" });
  });

  it("refuses a code for another client or redirect URI", async () => {
    const { clientId, code } = await signIn();
    const other = String((await register()).body.client_id);
    expect((await exchange(other, code)).status).toBe(400);
    const r = await post("/token", {
      grant_type: "authorization_code",
      client_id: clientId,
      code,
      redirect_uri: "https://claude.ai/other",
      code_verifier: VERIFIER,
    });
    expect(r.status).toBe(400);
  });

  it.each([
    [[]],
    [["http://evil.test/cb"]],
    [["not a url"]],
    [[CALLBACK, 7]],
    ["https://claude.ai/cb"],
  ])("refuses to register the redirect URIs %j", async (uris) => {
    expect((await register(uris)).status).toBe(400);
  });

  it("refuses a registration that is not JSON", async () => {
    const r = await fetch(`${base}/register`, { method: "POST", body: "{" });
    expect(r.status).toBe(400);
  });

  it.each([
    ["an unregistered redirect URI", { redirect_uri: "https://evil.test/cb" }],
    ["no PKCE", { code_challenge: "" }],
    ["plain PKCE", { code_challenge_method: "plain" }],
    ["another response type", { response_type: "token" }],
  ])("answers the sign-in page with 400 and no redirect for %s", async (_, params) => {
    const clientId = String((await register()).body.client_id);
    const r = await fetch(authorizeUrl(clientId, params), { redirect: "manual" });
    expect(r.status).toBe(400);
    expect(r.headers.get("location")).toBeNull();
    const html = await r.text();
    expect(html).toContain("This sign-in link is not valid or has expired.");
    expect(html).not.toContain('type="password"');
  });

  it("answers 400 to a sign-in page with an unknown client", async () => {
    expect((await fetch(authorizeUrl("forged.client"))).status).toBe(400);
  });

  it("answers 400 to a sign-in without a valid request", async () => {
    expect((await post("/authorize", { password: TOKEN })).status).toBe(400);
    expect((await post("/authorize", { request: "x.y", password: TOKEN })).status).toBe(400);
    const r = await fetch(`${base}/authorize`, { method: "POST", body: "x", redirect: "manual" });
    expect(r.status).toBe(400);
  });

  it("refuses a forged access token", async () => {
    const { clientId, code } = await signIn();
    const { access_token } = (await (await exchange(clientId, code)).json()) as Record<
      string,
      string
    >;
    const [body, sig] = access_token.split(".");
    const claims = JSON.parse(Buffer.from(body, "base64url").toString());
    const changed = Buffer.from(JSON.stringify({ ...claims, exp: claims.exp + 1 })).toString(
      "base64url",
    );
    for (const forged of [
      `${changed}.${sig}`,
      `${body}.${sig.slice(1)}`,
      `${body}.${sig[0] === "A" ? "B" : "A"}${sig.slice(1)}`,
    ]) {
      const r = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${forged}` },
        body: "{}",
      });
      expect(r.status).toBe(401);
    }
  });

  it("refuses a token of the wrong kind", async () => {
    const { clientId, code } = await signIn();
    const tokens = (await (await exchange(clientId, code)).json()) as Record<string, string>;
    for (const wrong of [tokens.refresh_token, code, clientId]) {
      const r = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${wrong}` },
        body: "{}",
      });
      expect(r.status).toBe(401);
    }
    for (const wrong of [tokens.access_token, code]) {
      const r = await post("/token", {
        grant_type: "refresh_token",
        client_id: clientId,
        refresh_token: wrong,
      });
      expect(r.status).toBe(400);
    }
    expect((await exchange(clientId, tokens.refresh_token)).status).toBe(400);
    expect((await exchange(clientId, clientId)).status).toBe(400);
  });

  it("refuses an unknown grant type", async () => {
    const r = await post("/token", { grant_type: "client_credentials" });
    expect(await r.json()).toEqual({ error: "unsupported_grant_type" });
    expect((await fetch(`${base}/token`, { method: "POST", body: "x" })).status).toBe(400);
  });

  describe("with a fake clock", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["Date"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("refuses an expired code, sign-in request and access token", async () => {
      const clientId = String((await register()).body.client_id);
      const request = await signInRequest(clientId);
      const { code } = await signIn();
      const { access_token } = (await (await exchange(clientId, code)).json()) as Record<
        string,
        string
      >;
      const { code: oldCode, clientId: oldClient } = await signIn();

      vi.advanceTimersByTime(601_000);
      expect((await post("/authorize", { request, password: TOKEN })).status).toBe(400);
      expect((await exchange(oldClient, oldCode)).status).toBe(400);

      vi.advanceTimersByTime(30 * 86400_000);
      const r = await fetch(`${base}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${access_token}` },
        body: "{}",
      });
      expect(r.status).toBe(401);
    });
  });

  it("closes the connection of a request body over 1 MB", async () => {
    await expect(
      fetch(`${base}/token`, { method: "POST", body: "x".repeat(1_000_001) }),
    ).rejects.toThrow();
    expect((await fetch(`${base}/health`)).status).toBe(200);
  });

  it("serves the protected resource metadata", async () => {
    const r = await fetch(`${base}/.well-known/oauth-protected-resource/mcp`);
    expect(await r.json()).toMatchObject({
      resource: `${base}/mcp`,
      authorization_servers: [base],
    });
  });

  it("serves the authorization server metadata", async () => {
    const r = await fetch(`${base}/.well-known/oauth-authorization-server`);
    expect(await r.json()).toEqual({
      issuer: base,
      authorization_endpoint: `${base}/authorize`,
      token_endpoint: `${base}/token`,
      registration_endpoint: `${base}/register`,
      response_types_supported: ["code"],
      grant_types_supported: ["authorization_code", "refresh_token"],
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
    });
  });

  it("takes the issuer from RENDER_EXTERNAL_URL", async () => {
    const other = main({
      MCP_API_TOKEN: TOKEN,
      PORT: "0",
      RENDER_EXTERNAL_URL: "https://x.onrender.com",
    });
    await once(other, "listening");
    const port = (other.address() as AddressInfo).port;
    const r = await fetch(`http://localhost:${port}/.well-known/oauth-protected-resource/mcp`);
    other.close();
    expect(await r.json()).toMatchObject({
      resource: "https://x.onrender.com/mcp",
      authorization_servers: ["https://x.onrender.com"],
    });
  });

  it("answers /health without a token", async () => {
    const r = await fetch(`${base}/health`);
    expect(r.status).toBe(200);
  });
});

/** Starts a new instance once the old one has put fetch back. */
async function restart(store?: Store, secret = TOKEN) {
  const closed = once(server, "close");
  server.close();
  server.closeAllConnections();
  await closed;
  server = main(
    { MCP_API_TOKEN: secret, PORT: "0", GARMIN_DATA_DIR: dataDir, GARMIN_BASE_URL: GARMIN },
    store,
  );
  await once(server, "listening");
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
}

const PAGE = "<!doctype html><title>Dashboard</title>";

/** The page writer writes a page into the data folder, as a refresh with Garmin data would. */
function fakeWrite(html = PAGE) {
  return vi.spyOn(DashboardWriter.prototype, "write").mockImplementation(async () => {
    const path = join(dataDir, "garmin-dashboard.html");
    await writeFile(path, html);
    return {
      path,
      page: "updated",
      digest: { sync: { garminCalls: 4, newActivities: 1 } },
    } as unknown as WriteResult;
  });
}

const bearer = { Authorization: `Bearer ${TOKEN}` };

/** Sign in on the page of `path` and return the cookie it sets. */
async function viewCookie(path = "/dashboard") {
  const r = await post(path, { password: TOKEN });
  return (r.headers.get("set-cookie") ?? "").split(";")[0];
}

const csp = async (path: string) =>
  (await fetch(`${base}${path}`, { headers: bearer })).headers.get("content-security-policy");

describe("saved pages", () => {
  it.each<Record<string, string>>([
    {},
    { Authorization: `Bearer ${"b".repeat(40)}` },
    { Cookie: "garmin_view=x.y" },
  ])("shows the sign-in page on /dashboard with headers %j", async (headers) => {
    await writeFile(join(dataDir, "garmin-dashboard.html"), PAGE);
    const r = await fetch(`${base}/dashboard`, { headers });
    expect(r.status).toBe(401);
    expect(r.headers.get("cache-control")).toBe("no-store");
    const html = await r.text();
    expect(html).toContain('<form method="post" action="/dashboard">');
    expect(html).toContain('type="password"');
    expect(html).not.toContain('name="request"');
    expect(html).not.toContain("Dashboard</title>");
  });

  it("answers 404 before a page exists, and the page after", async () => {
    const before = await fetch(`${base}/dashboard`, { headers: bearer });
    expect(before.status).toBe(404);
    expect(await before.text()).toBe("No page yet. Ask your assistant to write the dashboard.");
    await writeFile(join(dataDir, "garmin-dashboard.html"), PAGE);
    const r = await fetch(`${base}/dashboard`, { headers: bearer });
    expect(r.status).toBe(200);
    expect(r.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(await r.text()).toBe(PAGE);
  });

  it("serves the saved pages in a sandbox, with only what each page needs", async () => {
    await writeFile(join(dataDir, "garmin-dashboard.html"), PAGE);
    await writeFile(join(dataDir, "garmin-year-2026.html"), PAGE);
    expect(await csp("/dashboard")).toBe(
      "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'",
    );
    expect(await csp("/year-card")).toBe(
      "sandbox allow-scripts allow-downloads allow-popups allow-popups-to-escape-sandbox; default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob:; media-src blob:; connect-src 'none'; form-action 'none'; base-uri 'none'",
    );
  });

  it("sets a 30-day cookie on the right password and serves the page with it", async () => {
    await writeFile(join(dataDir, "garmin-dashboard.html"), PAGE);
    const r = await post("/dashboard", { password: TOKEN });
    expect(r.status).toBe(303);
    expect(r.headers.get("location")).toBe("/dashboard");
    const cookie = r.headers.get("set-cookie") ?? "";
    expect(cookie).toMatch(
      /^garmin_view=[\w-]+\.[\w-]+; Max-Age=2592000; Path=\/; HttpOnly; Secure; SameSite=Lax$/,
    );
    expect(cookie).not.toContain(TOKEN);
    const page = await fetch(`${base}/dashboard`, { headers: { Cookie: cookie.split(";")[0] } });
    expect(await page.text()).toBe(PAGE);
  });

  it("shows the page again on a wrong password, without a cookie", async () => {
    const r = await post("/dashboard", { password: "b".repeat(40) });
    expect(r.status).toBe(401);
    expect(r.headers.get("set-cookie")).toBeNull();
    expect(await r.text()).toContain("The password is not correct.");
    const empty = await fetch(`${base}/dashboard`, { method: "POST", body: "x" });
    expect(empty.status).toBe(401);
  });

  it("serves the newest year card", async () => {
    const cookie = await viewCookie("/year-card");
    const get = () => fetch(`${base}/year-card`, { headers: { Cookie: cookie } });
    const before = await get();
    expect(before.status).toBe(404);
    expect(await before.text()).toBe("No page yet. Ask your assistant to show the year card.");
    await writeFile(join(dataDir, "garmin-year-2025.html"), "2025");
    await writeFile(join(dataDir, "garmin-year-2026.html"), "2026");
    await writeFile(join(dataDir, "garmin-year-2026.html.bak"), "old");
    expect(await (await get()).text()).toBe("2026");
  });

  it("does not take the cookie on /mcp or /refresh, nor another token as the cookie", async () => {
    const cookie = await viewCookie();
    const value = cookie.split("=")[1];
    for (const path of ["/mcp", "/refresh"]) {
      const r = await fetch(`${base}${path}`, {
        method: "POST",
        headers: { Cookie: cookie, Authorization: `Bearer ${value}` },
        body: "{}",
      });
      expect(r.status).toBe(401);
    }
    const { clientId, code } = await signIn();
    const { access_token } = (await (await exchange(clientId, code)).json()) as Record<
      string,
      string
    >;
    for (const wrong of [access_token, TOKEN]) {
      const r = await fetch(`${base}/dashboard`, { headers: { Cookie: `garmin_view=${wrong}` } });
      expect(r.status).toBe(401);
    }
    const other = await fetch(`${base}/dashboard`, {
      headers: { Authorization: `Bearer ${access_token}` },
    });
    expect(other.status).toBe(401);
  });

  it("refuses a cookie after 30 days", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const cookie = await viewCookie();
    vi.advanceTimersByTime(30 * 86400_000 + 1000);
    const r = await fetch(`${base}/dashboard`, { headers: { Cookie: `a=b; ${cookie}` } });
    vi.useRealTimers();
    expect(r.status).toBe(401);
  });
});

describe("refresh", () => {
  it.each<Record<string, string>>([{}, { Authorization: `Bearer ${"b".repeat(40)}` }])(
    "answers 401 with headers %j",
    async (headers) => {
      const write = fakeWrite();
      const r = await fetch(`${base}/refresh`, { method: "POST", headers });
      expect(r.status).toBe(401);
      expect(write).not.toHaveBeenCalled();
      write.mockRestore();
    },
  );

  it("updates the saved page once, saves the data folder and answers a summary", async () => {
    const store = fakeStore();
    await restart(store);
    const write = fakeWrite();
    const r = await fetch(`${base}/refresh`, { method: "POST", headers: bearer });
    expect(r.status).toBe(200);
    expect(r.headers.get("cache-control")).toBe("no-store");
    expect(await r.json()).toEqual({
      pages: [
        {
          path: join(dataDir, "garmin-dashboard.html"),
          sync: { garminCalls: 4, newActivities: 1 },
        },
      ],
      failed: [],
      partial: [],
    });
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith({ path: "", onlyExisting: true });
    expect(store.files.get("garmin-dashboard.html")?.toString()).toBe(PAGE);
    write.mockRestore();
  });

  it("answers 500 with the error when the page cannot be updated", async () => {
    const r = await fetch(`${base}/refresh`, { method: "POST", headers: bearer });
    expect(r.status).toBe(500);
    const body = (await r.json()) as { failed: { error: string }[] };
    expect(body.failed[0].error).toMatch(/does not exist/);
  });
});

describe("with a store", () => {
  it("restores the data folder before it serves MCP", async () => {
    await restart(fakeStore({ "fit/77.fit": Buffer.from(FIT) }));
    const client = await connect("/mcp", bearer);
    const r = await client.callTool({ name: "getActivityFitFile", arguments: { activityId: 77 } });
    await client.close();
    const json = JSON.parse((r.content as { text: string }[])[0].text);
    expect(Buffer.from(json.base64, "base64")).toEqual(Buffer.from(FIT));
  });

  it("does not serve a dashboard page planted in the store", async () => {
    const store = fakeStore();
    store.files.set("garmin-dashboard.html", Buffer.from(PAGE));
    store.shas.set("garmin-dashboard.html", createHash("sha256").update(PAGE).digest("hex"));
    await restart(store);
    expect((await fetch(`${base}/dashboard`, { headers: bearer })).status).toBe(404);
  });

  it("answers 503 while the store cannot be read, and tries again on the next request", async () => {
    const store = fakeStore({ "a.json": Buffer.from("1") });
    const all = store.all.getMockImplementation();
    store.all.mockRejectedValue(new Error("database: down"));
    await restart(store);
    expect((await fetch(`${base}/health`)).status).toBe(200);
    const r = await fetch(`${base}/dashboard`, { headers: bearer });
    expect(r.status).toBe(503);
    expect(await r.text()).toBe("The saved data could not be read. Try again in a minute.");
    store.all.mockImplementation(all ?? vi.fn());
    expect((await fetch(`${base}/dashboard`, { headers: bearer })).status).toBe(404);
    expect(await readFile(join(dataDir, "a.json"), "utf8")).toBe("1");
  });

  it("saves the page that writeDashboard writes over MCP and serves it on /dashboard", async () => {
    const store = fakeStore();
    await restart(store);
    const write = fakeWrite();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const client = await connect("/mcp", bearer);
    await client.callTool({ name: "writeDashboard", arguments: {} });
    await client.close();
    write.mockRestore();
    expect(await (await fetch(`${base}/dashboard`, { headers: bearer })).text()).toBe(PAGE);
    expect(store.files.size).toBe(0);
    await vi.advanceTimersByTimeAsync(2000);
    vi.useRealTimers();
    await vi.waitFor(() => expect(store.files.get("garmin-dashboard.html")?.toString()).toBe(PAGE));
  });

  it("saves the data folder and stops on SIGTERM", async () => {
    const store = fakeStore();
    await restart(store);
    await fetch(`${base}/dashboard`, { headers: bearer });
    await writeFile(join(dataDir, "a.json"), "1");
    const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
    process.emit("SIGTERM");
    await vi.waitFor(() => expect(exit).toHaveBeenCalledWith(0));
    exit.mockRestore();
    expect(store.files.get("a.json")?.toString()).toBe("1");
  });
});

const KEPT = "garmin-token.bin";

const issue = (token: string) => () => Response.json({ access_token: token, expires_in: 86400 });

async function fit(activityId: number, secret = TOKEN) {
  const client = await connect("/mcp", { Authorization: `Bearer ${secret}` });
  const r = await client.callTool({ name: "downloadActivityFit", arguments: { activityId } });
  await client.close();
  return r;
}

/** Calls a tool and waits for the data folder to be saved in `store`. */
async function fitAndSave(activityId: number, store: ReturnType<typeof fakeStore>) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  await fit(activityId);
  await vi.advanceTimersByTimeAsync(2000);
  vi.useRealTimers();
  await vi.waitFor(() => expect(store.files.has(KEPT)).toBe(true));
}

/** The disk of a free instance is erased at each restart. */
async function eraseDisk() {
  await rm(dataDir, { recursive: true, force: true });
}

describe("Garmin token", () => {
  let tokens: string[];
  let asked: number;
  let tokenAnswer: () => Response;
  let refused: Set<string>;

  function garmin(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = String(input);
    if (!url.startsWith(GARMIN)) return realFetch(input, init);
    if (url.includes("/personalapitoken-service/")) {
      asked++;
      return Promise.resolve(tokenAnswer());
    }
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    tokens.push(auth);
    if (refused.has(auth)) return Promise.resolve(new Response("", { status: 401 }));
    return Promise.resolve(new Response(FIT.slice()));
  }

  beforeEach(() => {
    tokens = [];
    asked = 0;
    refused = new Set();
    tokenAnswer = issue("garmin-token");
    vi.stubEnv("GARMIN_PERSONAL_API_KEY", "garmin-key");
    vi.stubGlobal("fetch", vi.fn(garmin));
    vi.mocked(log).mockClear();
  });

  afterEach(() => {
    server.close();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("asks Garmin once for two tool calls, and shows the token nowhere", async () => {
    await restart();
    const results = [await fit(1), await fit(2)];
    expect(asked).toBe(1);
    expect(tokens).toEqual(["Bearer garmin-token", "Bearer garmin-token"]);
    await writeFile(join(dataDir, "garmin-dashboard.html"), PAGE);
    const page = await (await fetch(`${base}/dashboard`, { headers: bearer })).text();
    const seen = JSON.stringify([results, page, vi.mocked(log).mock.calls]);
    expect(seen).not.toContain("garmin-token");
  });

  it("reuses the token kept by an earlier instance, without asking Garmin", async () => {
    const store = fakeStore();
    await restart(store);
    await fitAndSave(1, store);
    expect(asked).toBe(1);
    await eraseDisk();
    await restart(store);
    await fit(2);
    expect(asked).toBe(1);
    expect(tokens).toEqual(["Bearer garmin-token", "Bearer garmin-token"]);
  });

  it("keeps the token encrypted with a key from MCP_API_TOKEN", async () => {
    const store = fakeStore();
    await restart(store);
    await fitAndSave(1, store);
    expect(store.files.get(KEPT)?.includes("garmin-token")).toBe(false);
    await eraseDisk();
    await restart(store, "b".repeat(40));
    await fit(2, "b".repeat(40));
    expect(asked).toBe(2);
  });

  it("asks again when the kept token has expired", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    await restart();
    await fit(1);
    vi.advanceTimersByTime(86400_000);
    tokenAnswer = issue("new-token");
    await fit(2);
    vi.useRealTimers();
    expect(asked).toBe(2);
    expect(tokens).toEqual(["Bearer garmin-token", "Bearer new-token"]);
  });

  it("drops the kept token that Garmin refuses, and keeps the new one", async () => {
    await restart();
    await fit(1);
    refused.add("Bearer garmin-token");
    tokenAnswer = issue("new-token");
    await fit(2);
    await fit(3);
    expect(asked).toBe(2);
    expect(tokens).toEqual([
      "Bearer garmin-token",
      "Bearer garmin-token",
      "Bearer new-token",
      "Bearer new-token",
    ]);
  });

  it("keeps a valid token while the token service fails", async () => {
    const store = fakeStore();
    await restart(store);
    await fitAndSave(1, store);
    const kept = store.files.get(KEPT);
    tokenAnswer = () => new Response("", { status: 500 });
    await eraseDisk();
    await restart(store);
    const r = await fit(2);
    expect(r.isError).toBeFalsy();
    expect(asked).toBe(1);
    expect(store.files.get(KEPT)).toEqual(kept);
  });

  it("keeps nothing when the token request fails, and asks again on the next call", async () => {
    await restart();
    tokenAnswer = () => new Response("", { status: 500 });
    expect((await fit(1)).isError).toBe(true);
    tokenAnswer = issue("garmin-token");
    await fit(2);
    await fit(3);
    expect(asked).toBe(2);
  });

  it("still serves the token when it cannot be kept on disk", async () => {
    await restart();
    await mkdir(join(dataDir, KEPT), { recursive: true });
    const r = await fit(1);
    expect(r.isError).toBeFalsy();
    expect(vi.mocked(log).mock.calls).toContainEqual([
      "WARN",
      expect.stringMatching(/^could not keep the Garmin token: /),
    ]);
  });
});
