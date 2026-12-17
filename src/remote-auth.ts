import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import {
  type AuthInfo,
  getOAuthProtectedResourceMetadataUrl,
  OAuthError,
  OAuthErrorCode,
  oauthMetadataResponse,
  requireBearerAuth,
} from "@modelcontextprotocol/server";
import { log } from "./log";

type Kind = "client" | "request" | "code" | "access" | "refresh" | "view";
type Claims = Record<string, unknown>;

const DAY = 86400;
const TTL: Record<Kind, number> = {
  client: 3650 * DAY,
  request: 600,
  // shortcut: a code works more than once during its 5 minutes, store used codes if the server gets more than one user
  code: 300,
  access: 30 * DAY,
  refresh: 90 * DAY,
  view: 30 * DAY,
};

const VIEW_COOKIE = "garmin_view";

const PAGE_ERRORS = {
  invalid:
    "This sign-in link is not valid or has expired. Start the sign-in again from your assistant.",
  password: "The password is not correct.",
};

const sha256 = (s: string) => createHash("sha256").update(s).digest();
const now = () => Math.floor(Date.now() / 1000);
const isRecord = (v: unknown): v is Claims => typeof v === "object" && v !== null;
const escape = (s: string) =>
  s
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");

function isRedirectUri(v: unknown): boolean {
  if (typeof v !== "string" || !URL.canParse(v)) return false;
  const { protocol, hostname } = new URL(v);
  return (
    protocol === "https:" || (protocol === "http:" && ["localhost", "127.0.0.1"].includes(hostname))
  );
}

interface Form {
  action: string;
  intro: string;
  request?: string;
}

const signInForm = (request: string, redirectUri: string): Form => ({
  action: "/authorize",
  intro: `Enter MCP_API_TOKEN to let <strong>${escape(new URL(redirectUri).host)}</strong> read your Garmin data through this server.`,
  request,
});

const viewForm = (action: string): Form => ({
  action,
  intro: "Enter MCP_API_TOKEN to open this page.",
});

function page(status: number, error?: keyof typeof PAGE_ERRORS, f?: Form) {
  const form = f
    ? `<p>${f.intro}</p>
<form method="post" action="${f.action}">
${f.request ? `<input type="hidden" name="request" value="${escape(f.request)}">\n` : ""}<label for="password">MCP_API_TOKEN</label>
<input id="password" name="password" type="password" autocomplete="current-password" required autofocus>
<button>Sign in</button>
</form>`
    : "";
  const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Sign in</title>
<style>
body { font-family: system-ui, sans-serif; color-scheme: light dark; max-width: 26rem; margin: 4rem auto; padding: 0 1rem; }
input, button { display: block; box-sizing: border-box; width: 100%; padding: 0.6rem; margin: 0.4rem 0 1rem; font: inherit; }
</style>
</head>
<body>
<h1>Garmin personal MCP</h1>
${error ? `<p role="alert">${PAGE_ERRORS[error]}</p>` : ""}
${form}
</body>
</html>`;
  return new Response(html, {
    status,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "no-store",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'",
    },
  });
}

const tokenError = (error: string) =>
  Response.json({ error }, { status: 400, headers: { "Cache-Control": "no-store" } });

/** OAuth sign-in for one owner. `issuer` gives the public base URL of the server. */
export function createAuth(secret: string, issuer: () => string) {
  const key = createHmac("sha256", secret).update("garmin-personal-mcp sign-in").digest();
  const mac = (body: string) => createHmac("sha256", key).update(body).digest("base64url");
  const secretDigest = sha256(secret);
  const isSecret = (s: string) => timingSafeEqual(sha256(s), secretDigest);

  const mint = (typ: Kind, claims: Claims) => {
    const body = Buffer.from(JSON.stringify({ ...claims, typ, exp: now() + TTL[typ] })).toString(
      "base64url",
    );
    return `${body}.${mac(body)}`;
  };
  const open = (typ: Kind, token: string): Claims | undefined => {
    const dot = token.lastIndexOf(".");
    const given = Buffer.from(token.slice(dot + 1));
    const expected = Buffer.from(mac(token.slice(0, dot)));
    if (dot < 0 || given.length !== expected.length || !timingSafeEqual(given, expected)) return;
    const claims: unknown = JSON.parse(Buffer.from(token.slice(0, dot), "base64url").toString());
    if (isRecord(claims) && claims.typ === typ && Number(claims.exp) > now()) return claims;
  };

  const verifier = {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      if (isSecret(token)) {
        return { token, clientId: "owner", scopes: [], expiresAt: Number.MAX_SAFE_INTEGER };
      }
      const claims = open("access", token);
      if (!claims) throw new OAuthError(OAuthErrorCode.InvalidToken, "Invalid or expired token");
      return {
        token,
        clientId: String(claims.client_id),
        scopes: [],
        expiresAt: Number(claims.exp),
      };
    },
  };

  const register = (body: unknown) => {
    const uris = isRecord(body) ? body.redirect_uris : undefined;
    if (!Array.isArray(uris) || uris.length === 0 || !uris.every(isRedirectUri)) {
      return Response.json({ error: "invalid_redirect_uri" }, { status: 400 });
    }
    return Response.json(
      {
        client_id: mint("client", { id: randomUUID(), redirect_uris: uris }),
        client_id_issued_at: now(),
        redirect_uris: uris,
        token_endpoint_auth_method: "none",
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
      },
      { status: 201 },
    );
  };

  const signInPage = (q: URLSearchParams) => {
    const clientId = q.get("client_id") ?? "";
    const redirectUri = q.get("redirect_uri") ?? "";
    const uris = open("client", clientId)?.redirect_uris;
    const challenge = q.get("code_challenge");
    if (
      !Array.isArray(uris) ||
      !uris.includes(redirectUri) ||
      q.get("response_type") !== "code" ||
      !challenge ||
      q.get("code_challenge_method") !== "S256"
    ) {
      return page(400, "invalid");
    }
    const request = mint("request", {
      client_id: clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      state: q.get("state"),
    });
    return page(200, undefined, signInForm(request, redirectUri));
  };

  const signIn = (form: FormData | undefined) => {
    const request = String(form?.get("request") ?? "");
    const pending = open("request", request);
    if (!pending) return page(400, "invalid");
    const redirectUri = String(pending.redirect_uri);
    if (!isSecret(String(form?.get("password") ?? ""))) {
      log("WARN", "sign-in refused: wrong password");
      return page(401, "password", signInForm(request, redirectUri));
    }
    const to = new URL(redirectUri);
    const { client_id, code_challenge, state } = pending;
    to.searchParams.set(
      "code",
      mint("code", { client_id, redirect_uri: redirectUri, code_challenge }),
    );
    if (typeof state === "string") to.searchParams.set("state", state);
    to.searchParams.set("iss", issuer());
    return new Response(null, { status: 302, headers: { Location: to.href } });
  };

  const token = (form: FormData | undefined) => {
    const get = (name: string) => String(form?.get(name) ?? "");
    const clientId = get("client_id");
    let grant: Claims | undefined;
    if (get("grant_type") === "authorization_code") {
      grant = open("code", get("code"));
      const challenge = createHash("sha256").update(get("code_verifier")).digest("base64url");
      if (grant?.redirect_uri !== get("redirect_uri") || grant.code_challenge !== challenge) {
        grant = undefined;
      }
    } else if (get("grant_type") === "refresh_token") {
      grant = open("refresh", get("refresh_token"));
    } else {
      return tokenError("unsupported_grant_type");
    }
    if (grant?.client_id !== clientId) return tokenError("invalid_grant");
    return Response.json(
      {
        access_token: mint("access", { client_id: clientId }),
        token_type: "Bearer",
        expires_in: TTL.access,
        refresh_token: mint("refresh", { client_id: clientId }),
      },
      { headers: { "Cache-Control": "no-store" } },
    );
  };

  return {
    /** A Response to refuse the request to /mcp, or undefined to serve it. */
    async gate(request: Request): Promise<Response | undefined> {
      const resourceMetadataUrl = getOAuthProtectedResourceMetadataUrl(new URL(`${issuer()}/mcp`));
      const auth = await requireBearerAuth({ verifier, resourceMetadataUrl })(request);
      return auth instanceof Response ? auth : undefined;
    },

    /**
     * The answer to a browser that opens a saved page: `serve()` with the view cookie or
     * MCP_API_TOKEN as Bearer token, else the sign-in page, whose right password sets the cookie.
     */
    async view(request: Request, serve: () => Promise<Response>): Promise<Response> {
      const path = new URL(request.url).pathname;
      if (request.method === "POST") {
        const form = await request.formData().catch(() => undefined);
        if (!isSecret(String(form?.get("password") ?? ""))) {
          log("WARN", "page sign-in refused: wrong password");
          return page(401, "password", viewForm(path));
        }
        const cookie = `${VIEW_COOKIE}=${mint("view", {})}; Max-Age=${TTL.view}; Path=/; HttpOnly; Secure; SameSite=Lax`;
        return new Response(null, {
          status: 303,
          headers: { Location: path, "Set-Cookie": cookie },
        });
      }
      const bearer = /^Bearer (.+)$/.exec(request.headers.get("authorization") ?? "")?.[1];
      const cookie = (request.headers.get("cookie") ?? "")
        .split(/;\s*/)
        .find((c) => c.startsWith(`${VIEW_COOKIE}=`))
        ?.slice(VIEW_COOKIE.length + 1);
      if ((bearer && isSecret(bearer)) || (cookie && open("view", cookie))) return serve();
      return page(401, undefined, viewForm(path));
    },

    /** The answer of a sign-in endpoint, or undefined for another path. */
    async handle(request: Request): Promise<Response | undefined> {
      const base = issuer();
      const metadata = oauthMetadataResponse(request, {
        resourceServerUrl: new URL(`${base}/mcp`),
        oauthMetadata: {
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          registration_endpoint: `${base}/register`,
          response_types_supported: ["code"],
          grant_types_supported: ["authorization_code", "refresh_token"],
          code_challenge_methods_supported: ["S256"],
          token_endpoint_auth_methods_supported: ["none"],
          authorization_response_iss_parameter_supported: true,
        },
      });
      if (metadata) return metadata;
      const url = new URL(request.url);
      const route = `${request.method} ${url.pathname}`;
      const form = () => request.formData().catch(() => undefined);
      if (route === "POST /register") return register(await request.json().catch(() => undefined));
      if (route === "GET /authorize") return signInPage(url.searchParams);
      if (route === "POST /authorize") return signIn(await form());
      if (route === "POST /token") return token(await form());
    },
  };
}
