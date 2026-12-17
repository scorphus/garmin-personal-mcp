import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import * as fsp from "node:fs/promises";
import { tmpdir } from "node:os";
import { posix } from "node:path";
import { spawn } from "node:child_process";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DashboardWriter } from "../src/dashboard-page";
import { AutoRefresh, run } from "../src/schedule";

/**
 * The Windows rules of the server, on every system: `node:path` is the one of Windows, and no command
 * starts. The tests with `runIf(win32)` in the other files run the same code on a real Windows.
 */
vi.mock("node:path", async (original) => {
  const real = await original<typeof import("node:path")>();
  return { ...real.win32, default: real.win32 };
});
vi.mock("node:fs/promises", async (original) => {
  const real = await original<typeof import("node:fs/promises")>();
  return { ...real, stat: vi.fn(real.stat), readFile: vi.fn(real.readFile) };
});
vi.mock("node:fs", async (original) => {
  const real = await original<typeof import("node:fs")>();
  return { ...real, existsSync: vi.fn(real.existsSync), statSync: vi.fn(real.statSync) };
});
vi.mock("node:child_process", () => ({ spawn: vi.fn() }));
vi.mock("../src/log", () => ({ log: vi.fn(), LOG_DIR: "C:\\logs" }));

const fs = await import("node:fs");
const SHARE = "\\\\server\\share\\a.html";
const DATA = "C:\\data";
const REFUSED = `The dashboard cannot be on another computer: ${SHARE}. Use a path in the data folder or on a drive letter`;

/** Every path that the code looked at or opened. */
const opened = () =>
  [fsp.stat, fsp.readFile, fs.existsSync, fs.statSync].flatMap((f) =>
    vi.mocked(f).mock.calls.map(([path]) => String(path)),
  );

let dir: string;
let keyFile: string;
beforeEach(() => {
  dir = mkdtempSync(posix.join(tmpdir().replaceAll("\\", "/"), "windows-"));
  keyFile = posix.join(dir, "api-key");
  writeFileSync(keyFile, "key");
  vi.clearAllMocks();
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

// Windows signs in to the other computer when a file there is opened, so a look at it is too late
describe("a dashboard path on another computer", () => {
  const getData = vi.fn(async () => "{}");
  const writer = new DashboardWriter(getData, DATA, async () => "");

  it.each<[string, (path: string) => Promise<unknown>]>([
    ["a write", (path) => writer.write({ path })],
    ["a scheduled refresh", (path) => writer.write({ path, onlyExisting: true })],
    [
      "a whole page",
      (path) => writer.pageFile({ path, page: "/* garmin-data:start */null/* garmin-data:end */" }),
    ],
    ["the question about the place", (path) => writer.newOutside(path)],
    ["a preview", (path) => writer.preview({ path })],
    ["the chat view", (path) => writer.view({ path })],
    ["an edit", (path) => writer.edit({ path })],
    ["the check of an edit", (path) => writer.removals({ path })],
    ["a read of the settings", (path) => writer.settings(path)],
  ])("%s refuses it, and opens nothing", async (_name, call) => {
    await expect(call(SHARE)).rejects.toThrow(REFUSED);
    await expect(call("//server/share/a.html")).rejects.toThrow(REFUSED);
    expect(opened()).toEqual([]);
    expect(getData).not.toHaveBeenCalled();
  });

  const auto = () =>
    new AutoRefresh(
      { baseUrl: "http://127.0.0.1:1", apiKeyFile: keyFile, dataDir: DATA },
      "win32",
      "C:\\home",
      vi.fn(async () => ({ code: 1, stdout: "", stderr: "" })),
    );

  it("a new schedule refuses it, and opens nothing but the key file", async () => {
    await expect(auto().set({ path: SHARE })).rejects.toThrow(REFUSED);
    expect(opened().filter((path) => path.includes("server"))).toEqual([]);
  });

  it("a schedule that has it already can still be read, so the user can turn it off", async () => {
    const state = { cron: "0 7 * * *", pages: [SHARE, "coach.html"] };
    vi.mocked(fsp.readFile).mockImplementation(async (path) => {
      if (String(path) === `${DATA}\\auto-refresh.json`) return JSON.stringify(state);
      throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    });
    expect(await auto().status()).toMatchObject({
      scheduled: true,
      pages: [SHARE, `${DATA}\\coach.html`],
    });
  });
});

describe("run", () => {
  it.each([
    ["icacls", "D:\\Win\\System32\\icacls.exe"],
    ["schtasks", "D:\\Win\\System32\\schtasks.exe"],
    ["C:\\tools\\node.exe", "C:\\tools\\node.exe"],
  ])("starts %s as %s on Windows", async (cmd, full) => {
    vi.stubGlobal("process", Object.create(process, { platform: { value: "win32" } }));
    vi.stubEnv("SystemRoot", "D:\\Win");
    vi.mocked(spawn).mockImplementation(() => {
      throw new Error("not started");
    });
    await expect(run(cmd, ["/x"])).rejects.toThrow("not started");
    expect(spawn).toHaveBeenCalledWith(full, ["/x"], { stdio: "pipe" });
  });
});
