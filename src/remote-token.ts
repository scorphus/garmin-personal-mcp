import { createCipheriv, createDecipheriv, createHmac, randomBytes } from "node:crypto";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { dirname } from "node:path";
import { log } from "./log";

interface Kept {
  token: string;
  expiresAt: number;
}

interface Answer {
  status: number;
  headers: Headers;
  text: string;
}

const DAY_S = 86400;
// upstream's client takes an expires_in of 120 seconds or less as 23 hours
const MIN_LEFT_MS = 300_000;

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

/**
 * Answers every Garmin token request of the process with one kept token, saved encrypted in `file`,
 * and asks Garmin only when none is valid. Returns the function that puts the previous fetch back.
 */
export function keepGarminToken(secret: string, baseUrl: string, file: string): () => void {
  const key = createHmac("sha256", secret).update("garmin-personal-mcp garmin token").digest();
  const send = globalThis.fetch;
  let pending: Promise<Answer> | undefined;

  const read = async (): Promise<Kept | undefined> => {
    try {
      const data = await readFile(file);
      const decipher = createDecipheriv("aes-256-gcm", key, data.subarray(0, 12));
      decipher.setAuthTag(data.subarray(12, 28));
      const plain = Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]);
      const { token, expiresAt } = JSON.parse(plain.toString()) as Record<string, unknown>;
      return typeof token === "string" && typeof expiresAt === "number"
        ? { token, expiresAt }
        : undefined;
    } catch {
      return undefined;
    }
  };

  const write = async (kept: Kept) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key, iv);
    const body = Buffer.concat([cipher.update(JSON.stringify(kept)), cipher.final()]);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, Buffer.concat([iv, cipher.getAuthTag(), body]), { mode: 0o600 });
  };

  const ask = async (input: string, init?: RequestInit): Promise<Answer> => {
    const resp = await send(input, init);
    const text = await resp.text();
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      // shortcut: a plain-text token is passed on but not kept, keep it too if Garmin ever sends one
    }
    if (resp.ok && typeof json === "object" && json !== null && "access_token" in json) {
      const given = "expires_in" in json ? Number(json.expires_in) : DAY_S;
      const seconds = Math.min(Number.isFinite(given) ? given : DAY_S, DAY_S);
      await write({
        token: String(json.access_token),
        expiresAt: Date.now() + seconds * 1000,
      }).catch((e: unknown) => log("WARN", `could not keep the Garmin token: ${message(e)}`));
    }
    return { status: resp.status, headers: resp.headers, text };
  };

  const token = async (input: string, init?: RequestInit): Promise<Response> => {
    const kept = await read();
    const left = (kept?.expiresAt ?? 0) - Date.now();
    if (kept && left > MIN_LEFT_MS) {
      return Response.json({ access_token: kept.token, expires_in: Math.floor(left / 1000) });
    }
    pending ??= ask(input, init).finally(() => {
      pending = undefined;
    });
    const { status, headers, text } = await pending;
    return new Response(text, { status, headers });
  };

  const fetchGarmin = async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    if (!url.startsWith(baseUrl)) return send(input, init);
    const auth = new Headers(init?.headers).get("authorization") ?? "";
    if (init?.method === "POST" && auth.startsWith("ApiKey ")) return token(url, init);
    const resp = await send(input, init);
    if (resp.status === 401 && auth === `Bearer ${(await read())?.token}`) {
      await rm(file, { force: true });
      log("INFO", "Garmin refused the kept token: the next call asks for a new one");
    }
    return resp;
  };
  globalThis.fetch = fetchGarmin;
  return () => {
    if (globalThis.fetch === fetchGarmin) globalThis.fetch = send;
  };
}
