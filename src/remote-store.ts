import { createHmac, timingSafeEqual } from "node:crypto";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import nodePath, { dirname, join } from "node:path";
import postgres from "postgres";
import { log } from "./log";

export interface Store {
  all(): Promise<{ path: string; content: Buffer; sha256: string }[]>;
  put(path: string, content: Buffer, sha256: string): Promise<void>;
  remove(path: string): Promise<void>;
}

const MAX_BYTES = 10 * 1024 * 1024;
const DEBOUNCE_MS = 2000;

/** The value of the `sha256` column: only a server with `secret` can make it for this path and content. */
export function signFile(secret: string, path: string, content: Buffer): string {
  const key = createHmac("sha256", secret).update("garmin-personal-mcp stored file").digest();
  return createHmac("sha256", key)
    .update(`${Buffer.byteLength(path)}:${path}`)
    .update(content)
    .digest("hex");
}

type PathApi = Pick<typeof nodePath, "isAbsolute" | "join" | "relative" | "sep">;

/** The stored path of `file` in `dir`: the table's key, with `/` on every system. */
export function storedPath(dir: string, file: string, p: PathApi = nodePath): string {
  return p.relative(dir, file).split(p.sep).join("/");
}

/** The file in `dir` for a stored path, or undefined when the path is not a file in `dir`. */
export function localPath(dir: string, path: string, p: PathApi = nodePath): string | undefined {
  const parts = path.split("/");
  if (p.isAbsolute(path) || path.includes("\\") || parts.some((s) => s === "" || s === ".."))
    return undefined;
  return p.join(dir, ...parts);
}

const message = (e: unknown) => (e instanceof Error ? e.message : String(e));

export function pgStore(url: string): Store {
  if (!URL.canParse(url)) throw new Error("DATABASE_URL is not a valid URL");
  const sql = postgres(url, { max: 1, ssl: "verify-full", onnotice: () => {} });
  const password = decodeURIComponent(new URL(url).password);
  const run = async <T>(query: () => Promise<T>): Promise<T> => {
    try {
      return await query();
    } catch (e) {
      let text = message(e).replaceAll(url, "<DATABASE_URL>");
      if (password) text = text.replaceAll(password, "<password>");
      // oxlint-disable-next-line preserve-caught-error -- the cause can hold the connection string
      throw new Error(`database: ${text}`);
    }
  };
  return {
    all: () =>
      run(async () => {
        await sql`create table if not exists garmin_files (
          path text primary key,
          content bytea not null,
          sha256 text not null,
          updated_at timestamptz not null default now()
        )`;
        return sql<
          { path: string; content: Buffer; sha256: string }[]
        >`select path, content, sha256 from garmin_files`;
      }),
    put: (path, content, sha) =>
      run(async () => {
        await sql`insert into garmin_files (path, content, sha256) values (${path}, ${content}, ${sha})
          on conflict (path) do update set content = excluded.content, sha256 = excluded.sha256, updated_at = now()`;
      }),
    remove: (path) =>
      run(async () => {
        await sql`delete from garmin_files where path = ${path}`;
      }),
  };
}

/** Keeps the files of `dir` in `store`: `hydrate` restores them, `flush` and `later` save the changes. */
export function persist(store: Store, dir: string, secret: string) {
  const known = new Map<string, string>();
  let restored = false;
  let queue = Promise.resolve();
  let timer: NodeJS.Timeout | undefined;

  const save = async () => {
    if (!restored) return;
    const seen = new Set<string>();
    const entries = await readdir(dir, { recursive: true, withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isFile() || entry.name.endsWith(".tmp")) continue;
      const file = join(entry.parentPath, entry.name);
      const path = storedPath(dir, file);
      seen.add(path);
      if ((await stat(file)).size > MAX_BYTES) {
        log("WARN", `not saved, over 10 MB: ${path}`);
        continue;
      }
      const content = await readFile(file);
      const sha = signFile(secret, path, content);
      if (known.get(path) === sha) continue;
      await store.put(path, content, sha);
      known.set(path, sha);
    }
    for (const path of known.keys()) {
      if (seen.has(path)) continue;
      await store.remove(path);
      known.delete(path);
    }
  };

  const flush = () => {
    clearTimeout(timer);
    queue = queue
      .then(save)
      .catch((e: unknown) => log("WARN", `could not save the data folder: ${message(e)}`));
    return queue;
  };

  return {
    async hydrate(): Promise<void> {
      await mkdir(dir, { recursive: true });
      for (const { path, content, sha256 } of await store.all()) {
        const file = localPath(dir, path);
        if (!file) {
          log("WARN", `skipped a stored file outside the data folder: ${JSON.stringify(path)}`);
          continue;
        }
        const sha = signFile(secret, path, content);
        const stored = Buffer.from(sha256);
        if (stored.length !== sha.length || !timingSafeEqual(stored, Buffer.from(sha))) {
          log(
            "WARN",
            `skipped a stored file that this server did not write: ${JSON.stringify(path)}`,
          );
          known.set(path, "");
          continue;
        }
        await mkdir(dirname(file), { recursive: true });
        await writeFile(file, content, { mode: 0o600 });
        known.set(path, sha);
      }
      restored = true;
    },
    flush,
    later(): void {
      clearTimeout(timer);
      timer = setTimeout(flush, DEBOUNCE_MS);
    },
  };
}
