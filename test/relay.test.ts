import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import relay from "../relay/worker.js";

const fetchMock = vi.fn<typeof fetch>();

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function sent(): { url: string; init: RequestInit } {
  const [url, init] = fetchMock.mock.calls[0]!;
  return { url: String(url), init: init! };
}

describe("relay", () => {
  it("forwards the token request with its method, path, query, body and headers", async () => {
    fetchMock.mockResolvedValue(new Response("{}"));
    await relay.fetch(
      new Request(
        "https://garmin-relay.test.workers.dev/personalapitoken-service/personal-api/personal-api-key/token?a=1&b=2",
        {
          method: "POST",
          headers: {
            Authorization: "ApiKey synthetic-key",
            Accept: "*/*",
            Host: "garmin-relay.test.workers.dev",
            "CF-Connecting-IP": "203.0.113.7",
            "CF-IPCountry": "DE",
            "X-Forwarded-For": "203.0.113.7",
            "X-Forwarded-Proto": "https",
            "X-Real-IP": "203.0.113.7",
          },
          body: "synthetic body",
        },
      ),
    );
    const { url, init } = sent();
    expect(url).toBe(
      "https://personal.connectapi.garmin.com/personalapitoken-service/personal-api/personal-api-key/token?a=1&b=2",
    );
    expect(init.method).toBe("POST");
    expect(await new Response(init.body).text()).toBe("synthetic body");
    expect([...new Headers(init.headers).entries()]).toEqual([
      ["accept", "*/*"],
      ["authorization", "ApiKey synthetic-key"],
    ]);
  });

  it("forwards a data request with the bearer token and no body", async () => {
    fetchMock.mockResolvedValue(new Response("{}"));
    await relay.fetch(
      new Request("https://garmin-relay.test.workers.dev/hrv-service/hrv/2026-10-25", {
        headers: { Authorization: "Bearer synthetic-token", Accept: "application/json" },
      }),
    );
    const { url, init } = sent();
    expect(url).toBe("https://personal.connectapi.garmin.com/hrv-service/hrv/2026-10-25");
    expect(init.method).toBe("GET");
    expect(init.body).toBeNull();
    expect(new Headers(init.headers).get("authorization")).toBe("Bearer synthetic-token");
    expect(new Headers(init.headers).get("accept")).toBe("application/json");
  });

  it.each([
    ["https://garmin-relay.test.workers.dev//evil.example/x", "//evil.example/x"],
    ["https://garmin-relay.test.workers.dev/@evil.example/x", "/@evil.example/x"],
  ])("keeps %s on the Garmin host", async (address, path) => {
    fetchMock.mockResolvedValue(new Response("{}"));
    await relay.fetch(new Request(address));
    const url = new URL(sent().url);
    expect(url.origin).toBe("https://personal.connectapi.garmin.com");
    expect(url.pathname).toBe(path);
  });

  it.each([
    [200, '{"access_token":"t"}', "application/json"],
    [500, null, null],
  ])("returns Garmin's %i answer unchanged", async (status, body, contentType) => {
    fetchMock.mockResolvedValue(
      new Response(body, { status, headers: contentType ? { "Content-Type": contentType } : {} }),
    );
    const resp = await relay.fetch(new Request("https://garmin-relay.test.workers.dev/x"));
    expect(resp.status).toBe(status);
    expect(await resp.text()).toBe(body ?? "");
    expect(resp.headers.get("content-type")).toBe(contentType);
  });
});
