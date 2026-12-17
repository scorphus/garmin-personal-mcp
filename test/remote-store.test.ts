import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import postgres from "postgres";
import { log } from "../src/log";
import { localPath, persist, pgStore, signFile, storedPath } from "../src/remote-store";
import { fakeStore, SECRET } from "./fake-store";
import { fitFile } from "./fit-file";

vi.mock("../src/log", () => ({ log: vi.fn() }));

const queries: { text: string; values: unknown[] }[] = [];
let answer: (text: string) => unknown = () => [];
vi.mock("postgres", () => ({
  default: vi.fn(() => (strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.join("?").replace(/\s+/g, " ").trim();
    queries.push({ text, values });
    return Promise.resolve().then(() => answer(text));
  }),
}));

let dir: string;

beforeEach(async () => {
  dir = join(await mkdtemp(join(tmpdir(), "remote-store-")), "data");
  vi.mocked(log).mockClear();
});

afterEach(async () => {
  await rm(join(dir, ".."), { recursive: true, force: true });
});

describe("persist", () => {
  it("restores every stored file byte for byte, in subfolders", async () => {
    const fit = Buffer.from(fitFile());
    const store = fakeStore({ "fit/77.fit": fit, "dashboard-cache.json": Buffer.from("{}") });
    await persist(store, dir, SECRET).hydrate();
    expect(await readFile(join(dir, "fit/77.fit"))).toEqual(fit);
    expect(await readFile(join(dir, "dashboard-cache.json"), "utf8")).toBe("{}");
  });

  it.skipIf(process.platform === "win32")("restores a file with mode 600", async () => {
    await persist(fakeStore({ "fit/77.fit": Buffer.from("f") }), dir, SECRET).hydrate();
    expect((await stat(join(dir, "fit/77.fit"))).mode & 0o777).toBe(0o600);
  });

  it.each(["/etc/x", "../x", "fit/../../x", "", "fit/", "a//b", "..\\x", "fit\\..\\..\\x"])(
    "skips a stored path %j that is not a file in the data folder",
    async (path) => {
      const store = fakeStore({ [path]: Buffer.from("x"), "ok.json": Buffer.from("1") });
      await persist(store, dir, SECRET).hydrate();
      expect(await readFile(join(dir, "ok.json"), "utf8")).toBe("1");
      await expect(stat(join(dir, "..", "x"))).rejects.toThrow();
      expect(log).toHaveBeenCalledWith(
        "WARN",
        `skipped a stored file outside the data folder: ${JSON.stringify(path)}`,
      );
    },
  );

  const PAGE = Buffer.from("<!doctype html><title>Planted</title>");
  const OTHER = "garmin-dashboard.html.bak";
  it.each<[string, (path: string) => [Buffer, string]]>([
    [
      "a plain sha256 of the content",
      () => [PAGE, createHash("sha256").update(PAGE).digest("hex")],
    ],
    ["signed with another MCP_API_TOKEN", (p) => [PAGE, signFile("b".repeat(40), p, PAGE)]],
    ["whose content changed after signing", (p) => [PAGE, signFile(SECRET, p, Buffer.from("x"))]],
    ["whose path changed after signing", () => [PAGE, signFile(SECRET, OTHER, PAGE)]],
    ["with a check value that is not hex", () => [PAGE, "é".repeat(64)]],
  ])("skips a row %s, and the next save removes it", async (_, row) => {
    const path = "garmin-dashboard.html";
    const store = fakeStore({ "ok.json": Buffer.from("1") });
    const [content, sha] = row(path);
    store.files.set(path, content);
    store.shas.set(path, sha);
    const sync = persist(store, dir, SECRET);
    await sync.hydrate();
    expect(await readFile(join(dir, "ok.json"), "utf8")).toBe("1");
    await expect(stat(join(dir, path))).rejects.toThrow();
    expect(log).toHaveBeenCalledWith(
      "WARN",
      `skipped a stored file that this server did not write: ${JSON.stringify(path)}`,
    );
    await sync.flush();
    expect(store.remove.mock.calls).toEqual([[path]]);
    expect([...store.files.keys()]).toEqual(["ok.json"]);
  });

  it("replaces a skipped row with the file this server writes at the same path", async () => {
    const store = fakeStore();
    store.files.set("a.json", Buffer.from("planted"));
    store.shas.set("a.json", "0".repeat(64));
    const sync = persist(store, dir, SECRET);
    await sync.hydrate();
    await writeFile(join(dir, "a.json"), "mine");
    await sync.flush();
    expect(store.files.get("a.json")?.toString()).toBe("mine");
    await rm(dir, { recursive: true });
    await persist(store, dir, SECRET).hydrate();
    expect(await readFile(join(dir, "a.json"), "utf8")).toBe("mine");
  });

  it("saves only new and changed files, and removes the rows of deleted files", async () => {
    const store = fakeStore({ "a.json": Buffer.from("a"), "b.json": Buffer.from("b") });
    const sync = persist(store, dir, SECRET);
    await sync.hydrate();
    await sync.flush();
    expect(store.put).not.toHaveBeenCalled();

    await writeFile(join(dir, "a.json"), "a2");
    await mkdir(join(dir, "fit"));
    await writeFile(join(dir, "fit/1.fit"), "f");
    await rm(join(dir, "b.json"));
    await sync.flush();
    expect(store.put.mock.calls.map((c) => c[0]).toSorted()).toEqual(["a.json", "fit/1.fit"]);
    expect(store.remove.mock.calls).toEqual([["b.json"]]);
    expect([...store.files.keys()].toSorted()).toEqual(["a.json", "fit/1.fit"]);
    expect(store.files.get("a.json")?.toString()).toBe("a2");

    await sync.flush();
    expect(store.put).toHaveBeenCalledTimes(2);
  });

  it("skips temporary files and files over 10 MB, and keeps their rows", async () => {
    const store = fakeStore({ "big.json": Buffer.from("old") });
    const sync = persist(store, dir, SECRET);
    await sync.hydrate();
    await writeFile(join(dir, "big.json"), Buffer.alloc(10 * 1024 * 1024 + 1));
    await writeFile(join(dir, "page.html.123.abcd.tmp"), "x");
    await sync.flush();
    expect(store.put).not.toHaveBeenCalled();
    expect(store.remove).not.toHaveBeenCalled();
    expect(log).toHaveBeenCalledWith("WARN", "not saved, over 10 MB: big.json");
  });

  it("saves nothing before the files are restored", async () => {
    const store = fakeStore();
    store.all.mockRejectedValueOnce(new Error("down"));
    const sync = persist(store, dir, SECRET);
    await expect(sync.hydrate()).rejects.toThrow("down");
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "a.json"), "a");
    await sync.flush();
    expect(store.put).not.toHaveBeenCalled();
  });

  it("logs a failed save and saves again on the next flush", async () => {
    const store = fakeStore();
    const sync = persist(store, dir, SECRET);
    await sync.hydrate();
    await writeFile(join(dir, "a.json"), "a");
    store.put.mockRejectedValueOnce(new Error("database: down"));
    await sync.flush();
    expect(log).toHaveBeenCalledWith("WARN", "could not save the data folder: database: down");
    await sync.flush();
    expect(store.files.get("a.json")?.toString()).toBe("a");
  });

  describe("with fake timers", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    it("saves once, 2 seconds after the last of a burst of calls", async () => {
      const store = fakeStore();
      const sync = persist(store, dir, SECRET);
      await sync.hydrate();
      await writeFile(join(dir, "a.json"), "a");
      sync.later();
      await vi.advanceTimersByTimeAsync(1500);
      sync.later();
      await vi.advanceTimersByTimeAsync(1500);
      expect(store.put).not.toHaveBeenCalled();
      sync.later();
      await vi.advanceTimersByTimeAsync(2000);
      await sync.flush();
      expect(store.put).toHaveBeenCalledTimes(1);
    });
  });
});

describe("storedPath and localPath", () => {
  it.each<[string, typeof posix, string, string]>([
    ["posix", posix, "/data", "/data/fit/1.fit"],
    ["win32", win32, "C:\\data", "C:\\data\\fit\\1.fit"],
  ])("%s: keeps fit/1.fit with / and restores it in the fit folder", (_, p, folder, file) => {
    expect(storedPath(folder, file, p)).toBe("fit/1.fit");
    expect(localPath(folder, "fit/1.fit", p)).toBe(file);
  });

  it.each([
    ["posix", posix],
    ["win32", win32],
  ] as const)("%s: skips a path outside the data folder", (_, p) => {
    for (const path of ["/x", "C:\\x", "\\\\server\\x", "..\\x", "fit\\..\\..\\x", "fit\\1.fit"]) {
      expect(localPath("/data", path, p), path).toBeUndefined();
    }
  });

  it("win32: skips a path with a drive", () => {
    expect(localPath("C:\\data", "C:/x", win32)).toBeUndefined();
  });
});

describe("pgStore", () => {
  const URL = "postgres://owner:s3cret@db.example.test/garmin?sslmode=require";

  beforeEach(() => {
    queries.length = 0;
    answer = () => [];
  });

  it("makes the table, then reads every row", async () => {
    const rows = [{ path: "a.json", content: Buffer.from("a"), sha256: "sha" }];
    answer = (text) => (text.startsWith("select") ? rows : []);
    expect(await pgStore(URL).all()).toEqual(rows);
    expect(queries.map((q) => q.text)).toEqual([
      "create table if not exists garmin_files ( path text primary key, content bytea not null, sha256 text not null, updated_at timestamptz not null default now() )",
      "select path, content, sha256 from garmin_files",
    ]);
  });

  it("writes and deletes rows by path", async () => {
    const store = pgStore(URL);
    await store.put("a.json", Buffer.from("a"), "sha");
    await store.remove("a.json");
    expect(queries).toEqual([
      {
        text: "insert into garmin_files (path, content, sha256) values (?, ?, ?) on conflict (path) do update set content = excluded.content, sha256 = excluded.sha256, updated_at = now()",
        values: ["a.json", Buffer.from("a"), "sha"],
      },
      { text: "delete from garmin_files where path = ?", values: ["a.json"] },
    ]);
  });

  it("keeps the connection string and its password out of an error", async () => {
    answer = () => {
      throw new Error(`connect failed to ${URL} with s3cret`);
    };
    const error = await pgStore(URL)
      .remove("a")
      .catch((e: Error) => e);
    expect(String(error)).toBe("Error: database: connect failed to <DATABASE_URL> with <password>");
  });

  it("opens one connection and keeps the notices of Postgres off stdout", () => {
    pgStore(URL);
    const [url, options] = vi.mocked(postgres).mock.lastCall ?? [];
    expect(url).toBe(URL);
    expect(options?.max).toBe(1);
    const print = vi.spyOn(console, "log");
    (options as { onnotice: (notice: unknown) => void }).onnotice({ message: "skipping" });
    expect(print).not.toHaveBeenCalled();
  });

  it("checks the certificate and the name of the database, whatever sslmode says", async () => {
    pgStore(URL);
    const options = vi.mocked(postgres).mock.lastCall?.[1];
    expect(options?.ssl).toBe("verify-full");
    const real = (await vi.importActual<{ default: typeof postgres }>("postgres")).default;
    const sql = real(URL, options);
    expect(sql.options.ssl).toBe("verify-full");
    await sql.end();
  });

  it("refuses a connection string that is not a URL, without showing it", () => {
    expect(() => pgStore("s3cret")).toThrow(/^DATABASE_URL is not a valid URL$/);
  });

  it("names a database error that is not an Error", async () => {
    answer = () => {
      throw "boom";
    };
    await expect(pgStore("postgres://db.test/x").all()).rejects.toThrow("database: boom");
  });
});
