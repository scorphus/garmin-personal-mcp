import { chmod } from "node:fs/promises";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { spawnSync } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { McpServer } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cardFile } from "./card-file";
import type { Config } from "../src/config";
import { DashboardWriter, pageCode, readBlock, writeBlock } from "../src/dashboard-page";
import { preset } from "../src/page/presets";
import { log } from "../src/log";
import {
  AutoRefresh,
  cronLine,
  cronOf,
  cronOwner,
  type Job,
  lastRunTime,
  localTime,
  nextRuns,
  parseCron,
  type Plan,
  plist,
  plistOwner,
  realEntry,
  refreshPages,
  registerSchedule,
  run,
  systemCommand,
  type Run,
  scriptOwner,
  type Status,
  taskCommand,
  taskXml,
  windowsScript,
  withCronLine,
} from "../src/schedule";

import { type Answer, closeAll, connect, type Era } from "./elicitation-client";

// passes through, so one test can make the chmod of the log folder fail
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return { ...actual, chmod: vi.fn(actual.chmod) };
});
vi.mock("../src/log", () => ({ LOG_DIR: ".cache/garmin-personal-mcp", log: vi.fn() }));

const job: Job = {
  program: "/opt/node/bin/npx",
  args: ["-y", "pkg@latest", "refresh", "--auto"],
  env: { GARMIN_DATA_DIR: "/data/it's 100%", PATH: "/opt/node/bin:/usr/bin:/bin" },
  log: "/home/u/.cache/garmin-personal-mcp/refresh.log",
};

/** A task XML with only the command of its action. */
const inTask = (cmd: string) =>
  `<Task><Actions><Exec><Command>${cmd}</Command></Exec></Actions></Task>`;

/** A minimal dashboard page: the data block of the server. */
const PAGE = `<script>/* garmin-data:start */{"weeks":4}/* garmin-data:end */</script>`;

const NPX_ENTRY = "/home/u/.npm/_npx/1a2b/node_modules/pkg/dist/index.js";

/** The older-version script of `c`: in its data folder, with the CRLF lines of a batch file. */
const oldScript = (c: Config) => {
  const file = join(c.dataDir, "auto-refresh.cmd");
  const text = windowsScript({ ...job, env: { ...job.env, GARMIN_DATA_DIR: c.dataDir } });
  writeFileSync(file, text.replaceAll("\r\n", "\n").replaceAll("\n", "\r\n"));
  return file;
};

/** What cron prints for `crontab -l` when the user has no crontab. */
const NO_CRONTAB = { code: 1, stdout: "", stderr: "no crontab for u\n" };

/** A crontab that fails with its message on stdout only. */
const noStderr: Run = async (cmd, args) =>
  cmd === "crontab" && args[0] === "-"
    ? { code: 2, stdout: "crontab: no permission\n", stderr: "" }
    : NO_CRONTAB;

/** A crontab -l that fails for another reason, with its message on stdout only. */
const onStdout: Run = async () => ({ code: 2, stdout: "crontab: spool busy\n", stderr: "" });

/** Wraps a runner so that `schtasks /Create` fails. */
const noCreate =
  (base: Run): Run =>
  async (cmd, args, input) =>
    args[0] === "/Create" ? { code: 1, stdout: "", stderr: "denied" } : base(cmd, args, input);
const failing: Run = async () => ({ code: 5, stdout: "", stderr: "Bootstrap failed: 5" });

describe("cron", () => {
  it("reads lists, ranges and steps; 7 is Sunday", () => {
    expect(parseCron(" 30  6,18 * * 1-5 ")).toEqual({
      text: "30 6,18 * * 1-5",
      times: [6 * 60 + 30, 18 * 60 + 30],
      weekdays: [1, 2, 3, 4, 5],
    });
    expect(parseCron("0 */6 1,15 1-12/3 7")).toMatchObject({
      times: [0, 360, 720, 1080],
      days: [1, 15],
      months: [1, 4, 7, 10],
      weekdays: [0],
    });
    expect(parseCron("0 7 * * *").days).toBeUndefined();
  });

  it("refuses a bad expression, runs less than an hour apart, and a date that never comes", () => {
    for (const bad of [
      "0 7 * *",
      "60 7 * * *",
      "0 7 * * MON",
      "0 7 0 * *",
      "0 5-3 * * *",
      "0 7 * * */0",
    ]) {
      expect(() => parseCron(bad), bad).toThrow(/^Cron/);
    }
    expect(() => parseCron("*/30 * * * *")).toThrow(/1 hour apart/);
    expect(() => parseCron("30 23 * * *, 0 0")).toThrow(/^Cron/);
    // 23:30 and 00:00 are 30 minutes apart across midnight
    expect(() => parseCron("0,30 0,23 * * *")).toThrow(/1 hour apart/);
    expect(() => parseCron("0 * * * *").times).not.toThrow();
    expect(() => parseCron("0 7 31 2 *")).toThrow(/never comes/);
  });

  it("gives the next runs in local time; with day of month and weekday, either one runs", () => {
    const from = new Date(2026, 9, 29, 12, 0); // Thursday
    expect(nextRuns(parseCron("0 7,18 * * *"), from, 3)).toEqual([
      "2026-10-29 18:00",
      "2026-10-30 07:00",
      "2026-10-30 18:00",
    ]);
    expect(nextRuns(parseCron("0 8 1 * 1"), from, 3)).toEqual([
      "2026-11-01 08:00",
      "2026-11-02 08:00",
      "2026-11-09 08:00",
    ]);
    expect(nextRuns(parseCron("0 7 29 2 *"), from, 1)).toEqual(["2028-02-29 07:00"]);
  });

  it("reads the CLI forms, with 07:00 and Monday as defaults", () => {
    expect(cronOf(["daily"])).toBe("0 7 * * *");
    expect(cronOf(["weekdays", "6:30"])).toBe("30 6 * * 1-5");
    expect(cronOf(["weekly"])).toBe("0 7 * * 1");
    expect(cronOf(["Weekly", "Friday", "18:05"])).toBe("5 18 * * 5");
    expect(cronOf(["0 18 * * 1,4"])).toBe("0 18 * * 1,4");
    for (const words of [
      [],
      ["hourly"],
      ["daily", "25:00"],
      ["daily", "7"],
      ["weekly", "someday"],
    ]) {
      expect(() => cronOf(words), words.join(" ")).toThrow(/daily \[HH:MM\]/);
    }
  });

  it("writes launchd times: one dict per time, month and day", () => {
    const daily = plist(job, parseCron("5 7 * * *"));
    expect(daily).toContain(
      "<dict><key>Hour</key><integer>7</integer><key>Minute</key><integer>5</integer></dict>",
    );
    expect(daily).toContain("<string>/opt/node/bin/npx</string>");
    // the job also starts at login, so a time missed while the Mac was off runs then
    expect(daily).toContain("<key>RunAtLoad</key><true/>");
    expect(plist(job, parseCron("0 7 * * 1-5")).match(/<key>Weekday<\/key>/g)).toHaveLength(5);
    expect(plist(job, parseCron("0 8 1 1,7 *"))).toContain(
      "<dict><key>Month</key><integer>7</integer><key>Day</key><integer>1</integer><key>Hour</key><integer>8</integer><key>Minute</key><integer>0</integer></dict>",
    );
    // day of month or weekday: both kinds of dict
    const either = plist(job, parseCron("0 8 1 * 1"));
    expect(either).toContain("<key>Day</key><integer>1</integer>");
    expect(either).toContain("<key>Weekday</key><integer>1</integer>");
  });

  it("writes cron lines with the user's paths quoted and % escaped", () => {
    expect(cronLine(job, parseCron("30 6 * * 1-5"))).toMatch(
      /^30 6 \* \* 1-5 mkdir -p '\/home\/u\/\.cache\/garmin-personal-mcp'; GARMIN_DATA_DIR='\/data\/it'\\''s 100\\%' .*>> '.*refresh\.log' 2>&1 # garmin-personal-mcp refresh$/,
    );
  });

  it("makes the log folder first in a cron line, with a space, a quote and % escaped", () => {
    const odd = { ...job, log: "/home/it's a/100%/.cache/refresh.log" };
    expect(cronLine(odd, parseCron("30 6 * * 1-5"))).toMatch(
      /^30 6 \* \* 1-5 mkdir -p '\/home\/it'\\''s a\/100\\%\/\.cache'; GARMIN_DATA_DIR=/,
    );
  });

  onPosix("runs a cron command when the log folder is gone", () => {
    const root = mkdtempSync(join(tmpdir(), "garmin-cron-"));
    try {
      const logFile = join(root, "it's 100%", "cache", "refresh.log");
      const line = cronLine(
        { program: "/bin/echo", args: ["hello"], env: {}, log: logFile },
        parseCron("30 6 * * 1-5"),
      );
      const command = line
        .split(" ")
        .slice(5)
        .join(" ")
        .replace(/ # garmin-personal-mcp refresh$/, "")
        .replaceAll("\\%", "%");
      const result = spawnSync("sh", ["-c", command]);
      expect(result.status).toBe(0);
      expect(readFileSync(logFile, "utf8")).toBe("hello\n");
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it("writes a Windows script that reads UTF-8 and keeps a percent sign", () => {
    const script = windowsScript({
      program: "C:\\Users\\José\\node\\node.exe",
      args: ["C:\\Users\\José\\100%\\dist\\index.js", "refresh", "--auto"],
      env: { GARMIN_DATA_DIR: "C:\\Users\\José\\garmin 100%", PATH: "C:\\Users\\José\\node" },
      log: "C:\\Users\\José\\.cache\\garmin-personal-mcp\\refresh.log",
    });
    expect(script.split("\r\n")).toEqual([
      "@echo off",
      "chcp 65001 >nul",
      'set "GARMIN_DATA_DIR=C:\\Users\\José\\garmin 100%%"',
      'set "PATH=C:\\Users\\José\\node;%PATH%"',
      'if not exist "C:\\Users\\José\\.cache\\garmin-personal-mcp" mkdir "C:\\Users\\José\\.cache\\garmin-personal-mcp"',
      '"C:\\Users\\José\\node\\node.exe" "C:\\Users\\José\\100%%\\dist\\index.js" "refresh" "--auto" >> "C:\\Users\\José\\.cache\\garmin-personal-mcp\\refresh.log" 2>&1',
      "",
    ]);
  });

  it("escapes each percent sign in a Windows script and keeps carets, ampersands and 東京", () => {
    const script = windowsScript({
      program: "C:\\Program Files\\nodejs\\npx.cmd",
      args: ["-y", "pkg@latest", "refresh", "--auto"],
      env: {
        GARMIN_DATA_DIR: "C:\\Users\\a&b ^c 東京",
        GARMIN_API_KEY_FILE: "C:\\keys\\%USERPROFILE%\\100%%\\key",
        GARMIN_BASE_URL: "https://example.test",
        PATH: "C:\\Program Files\\nodejs 5%",
      },
      log: "C:\\Users\\a&b ^c 東京 1%\\refresh.log",
    });
    expect(script.split("\r\n")).toEqual([
      "@echo off",
      "chcp 65001 >nul",
      'set "GARMIN_DATA_DIR=C:\\Users\\a&b ^c 東京"',
      'set "GARMIN_API_KEY_FILE=C:\\keys\\%%USERPROFILE%%\\100%%%%\\key"',
      'set "GARMIN_BASE_URL=https://example.test"',
      // the % of %PATH% stays single: it must expand
      'set "PATH=C:\\Program Files\\nodejs 5%%;%PATH%"',
      'if not exist "C:\\Users\\a&b ^c 東京 1%%" mkdir "C:\\Users\\a&b ^c 東京 1%%"',
      // npx.cmd without call: it is the last line, so control need not come back
      '"C:\\Program Files\\nodejs\\npx.cmd" "-y" "pkg@latest" "refresh" "--auto" >> "C:\\Users\\a&b ^c 東京 1%%\\refresh.log" 2>&1',
      "",
    ]);
  });

  it("replaces only its own crontab line", () => {
    const mine = "0 7 * * * x # garmin-personal-mcp refresh";
    const other = "15 3 * * * backup.sh";
    expect(withCronLine(`${other}\n${mine}\n`, "1 8 * * * y # garmin-personal-mcp refresh")).toBe(
      `${other}\n1 8 * * * y # garmin-personal-mcp refresh\n`,
    );
    expect(withCronLine(`${other}\n${mine}\n`, undefined)).toBe(`${other}\n`);
  });

  it("keeps a commented-out line of ours, and a line with trailing spaces is ours", () => {
    const mine = "0 7 * * * x # garmin-personal-mcp refresh";
    const commented = `#${mine}`;
    expect(
      withCronLine(
        `${commented}\n  # ${mine}\n${mine}  \n`,
        "1 8 * * * y # garmin-personal-mcp refresh",
      ),
    ).toBe(`${commented}\n  # ${mine}\n1 8 * * * y # garmin-personal-mcp refresh\n`);
  });

  describe("the data folder of an installed job", () => {
    const folder = `/tmp/a&b <c> "d" 'e' 100%`;
    const owned = { ...job, env: { ...job.env, GARMIN_DATA_DIR: folder } };
    const c = parseCron("0 7 * * *");

    it("is read back from the plist, the crontab line and the Windows script", () => {
      expect(plistOwner(plist(owned, c))).toBe(folder);
      expect(cronOwner(`15 3 * * * backup.sh\n${cronLine(owned, c)}\n`)).toBe(folder);
      expect(scriptOwner(windowsScript(owned))).toBe(folder);
    });

    it("reads the script that a task runs", () => {
      expect(taskCommand(inTask(String.raw`C:\Users\a b\data\auto-refresh.cmd`))).toBe(
        String.raw`C:\Users\a b\data\auto-refresh.cmd`,
      );
      expect(taskCommand(inTask(String.raw`C:\a&amp;b\x.cmd`))).toBe(String.raw`C:\a&b\x.cmd`);
      expect(taskCommand(inTask("&lt;&gt;&quot;&apos;"))).toBe(`<>"'`);
      expect(taskCommand(inTask("  \r\n C:\\x.cmd \r\n "))).toBe("C:\\x.cmd");
      expect(taskCommand("<Task></Task>")).toBeUndefined();
      expect(taskCommand(inTask("  "))).toBeUndefined();
      expect(taskCommand(inTask(""))).toBeUndefined();
    });

    it("strips one pair of quotes that the Task Scheduler window added", () => {
      expect(taskCommand(inTask(String.raw`"C:\a b\auto-refresh.cmd"`))).toBe(
        String.raw`C:\a b\auto-refresh.cmd`,
      );
      expect(taskCommand(inTask(String.raw`&quot;C:\a b\auto-refresh.cmd&quot;`))).toBe(
        String.raw`C:\a b\auto-refresh.cmd`,
      );
      expect(taskCommand(inTask(String.raw`""x.cmd""`))).toBe(String.raw`"x.cmd"`);
      // a quote at one end only is part of the name
      expect(taskCommand(inTask(String.raw`"C:\a b\x.cmd`))).toBe(String.raw`"C:\a b\x.cmd`);
      expect(taskCommand(inTask(String.raw`C:\a b\x.cmd"`))).toBe(String.raw`C:\a b\x.cmd"`);
      expect(taskCommand(inTask(`""`))).toBeUndefined();
      expect(taskCommand(inTask(`"`))).toBe(`"`);
    });

    it("reads back the script that taskXml wrote, also with & and < in the path", () => {
      for (const script of [
        String.raw`C:\a&b\<c>\auto-refresh.cmd`,
        String.raw`C:\x&lt;y\auto-refresh.cmd`,
        String.raw`C:\x&amp;y\auto-refresh.cmd`,
      ]) {
        expect(taskCommand(taskXml(script, c))).toBe(script);
      }
    });

    it("is unknown without the key, and for a path that is not absolute", () => {
      const without = { ...job, env: { PATH: "/bin" } };
      expect(plistOwner(plist(without, c))).toBeUndefined();
      expect(cronOwner(cronLine(without, c))).toBeUndefined();
      expect(scriptOwner(windowsScript(without))).toBeUndefined();
      const relative = { ...job, env: { ...job.env, GARMIN_DATA_DIR: "data/garmin" } };
      expect(plistOwner(plist(relative, c))).toBeUndefined();
      expect(cronOwner(cronLine(relative, c))).toBeUndefined();
      expect(scriptOwner(windowsScript(relative))).toBeUndefined();
    });

    it("ignores a commented-out crontab line and a line of another job", () => {
      expect(cronOwner(`#${cronLine(owned, c)}\n`)).toBeUndefined();
      expect(cronOwner(`  # ${cronLine(owned, c)}\n`)).toBeUndefined();
      expect(cronOwner(`0 7 * * * GARMIN_DATA_DIR='/other' x\n`)).toBeUndefined();
      // our active line wins over a commented one before it
      expect(cronOwner(`#${cronLine(job, c)}\n${cronLine(owned, c)}\n`)).toBe(folder);
    });
  });

  it("writes Task Scheduler triggers for each time, and runs a missed time", () => {
    const week = taskXml("C:\\d\\a.cmd", parseCron("0 7,19 * * 1,5"));
    expect(week.match(/<CalendarTrigger>/g)).toHaveLength(2);
    expect(week).toContain("<StartBoundary>2026-01-01T19:00:00</StartBoundary>");
    expect(week).toContain(
      "<ScheduleByWeek><WeeksInterval>1</WeeksInterval><DaysOfWeek><Monday /><Friday /></DaysOfWeek></ScheduleByWeek>",
    );
    expect(week).toContain("<StartWhenAvailable>true</StartWhenAvailable>");
    expect(taskXml("a.cmd", parseCron("0 7 * * *"))).toContain(
      "<ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>",
    );
    expect(taskXml("a.cmd", parseCron("0 7 1,15 3 *"))).toContain(
      "<ScheduleByMonth><DaysOfMonth><Day>1</Day><Day>15</Day></DaysOfMonth><Months><March /></Months></ScheduleByMonth>",
    );
    // months only: every day of those months
    expect(taskXml("a.cmd", parseCron("0 7 * 6 *"))).toContain(
      "<Day>31</Day></DaysOfMonth><Months><June /></Months></ScheduleByMonth>",
    );
    expect(taskXml("a.cmd", parseCron("0 7 * 12 6"))).toContain(
      "<DaysOfWeek><Saturday /></DaysOfWeek><Months><December /></Months></ScheduleByMonthDayOfWeek>",
    );
  });

  it("keeps the values of a step in the day, month and weekday fields", () => {
    const everyOther = parseCron("0 7 */2 * *");
    expect(everyOther.days).toEqual(Array.from({ length: 16 }, (_, i) => 1 + 2 * i));
    expect(everyOther.months).toBeUndefined();
    expect(everyOther.weekdays).toBeUndefined();
    expect(parseCron("0 7 1 */3 *").months).toEqual([1, 4, 7, 10]);
    expect(parseCron("0 7 * * */2").weekdays).toEqual([0, 2, 4, 6]);
    // a step that does not divide the range stops at the last value it reaches
    expect(parseCron("0 7 */7 * *").days).toEqual([1, 8, 15, 22, 29]);
    expect(parseCron("0 7 1 */5 *").months).toEqual([1, 6, 11]);
    expect(parseCron("0 7 * * */4").weekdays).toEqual([0, 4]);
    // the weekday range is 0-7, so */7 is Sunday twice: Sunday only
    expect(parseCron("0 7 * * */7").weekdays).toEqual([0]);
    expect(parseCron("0 7 * * *")).toEqual({ text: "0 7 * * *", times: [420] });
  });

  it("reads a field that covers every value as every", () => {
    for (const every of ["0 7 */1 * *", "0 7 * */1 *", "0 7 * * */1", "0 7 1-31 1-12 0-7"]) {
      expect(parseCron(every), every).toEqual({ text: every, times: [420] });
    }
    // 0-6 and 1-7 are every weekday too, and a range that misses one value is not every
    expect(parseCron("0 7 * * 0-6").weekdays).toBeUndefined();
    expect(parseCron("0 7 * * 1-7").weekdays).toBeUndefined();
    expect(parseCron("0 7 2-31 * *").days).toHaveLength(30);
    expect(parseCron("0 7 * 1-11 *").months).toHaveLength(11);
    expect(parseCron("0 7 * * 1-6").weekdays).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("gives the next runs of a step on the right days only", () => {
    const from = new Date(2026, 9, 29, 12, 0); // Thursday
    // 31 October and 1 November are both odd days
    expect(nextRuns(parseCron("0 7 */2 * *"), from, 3)).toEqual([
      "2026-10-31 07:00",
      "2026-11-01 07:00",
      "2026-11-03 07:00",
    ]);
    expect(nextRuns(parseCron("0 7 1 */3 *"), from, 1)).toEqual(["2027-01-01 07:00"]);
    // months 1, 6 and 11
    expect(nextRuns(parseCron("0 7 1 */5 *"), from, 3)).toEqual([
      "2026-11-01 07:00",
      "2027-01-01 07:00",
      "2027-06-01 07:00",
    ]);
    // Saturday, Sunday, Tuesday
    expect(nextRuns(parseCron("0 7 * * */2"), from, 3)).toEqual([
      "2026-10-31 07:00",
      "2026-11-01 07:00",
      "2026-11-03 07:00",
    ]);
  });

  it("writes a step into the launchd and Task Scheduler triggers", () => {
    expect(plist(job, parseCron("0 7 */2 * *")).match(/<key>Day<\/key>/g)).toHaveLength(16);
    expect(plist(job, parseCron("0 7 * * */2")).match(/<key>Weekday<\/key>/g)).toHaveLength(4);
    expect(plist(job, parseCron("0 7 1 */3 *")).match(/<key>Month<\/key>/g)).toHaveLength(4);
    expect(taskXml("a.cmd", parseCron("0 7 1 */3 *"))).toContain(
      "<Months><January /><April /><July /><October /></Months>",
    );
    expect(taskXml("a.cmd", parseCron("0 7 * * */2"))).toContain(
      "<DaysOfWeek><Sunday /><Tuesday /><Thursday /><Saturday /></DaysOfWeek>",
    );
    expect(taskXml("a.cmd", parseCron("0 7 */2 * *"))).toContain(
      "<DaysOfMonth><Day>1</Day><Day>3</Day>",
    );
    // cron gets the expression as it is
    expect(cronLine(job, parseCron("0 7 */2 * *")).startsWith("0 7 */2 * * ")).toBe(true);
  });

  it("refuses a step in day of month or weekday when both fields are set", () => {
    for (const both of ["0 7 */2 * 1", "0 7 1 * */2", "0 7 */2 * */3"]) {
      expect(() => parseCron(both), both).toThrow(/day of month and a weekday/);
    }
    // without a *, either field runs, as in cron
    expect(parseCron("0 8 1 * 1")).toMatchObject({ days: [1], weekdays: [1] });
    expect(parseCron("0 7 1-31/2 * 1")).toMatchObject({ weekdays: [1] });
  });

  it("reads day of month and weekday as cron does when one of them covers every day", () => {
    const from = new Date(2026, 9, 29, 12, 0); // Thursday
    // with a *, both must match: every day and Monday is Monday
    expect(nextRuns(parseCron("0 7 */1 * 1"), from, 2)).toEqual([
      "2026-11-02 07:00",
      "2026-11-09 07:00",
    ]);
    expect(nextRuns(parseCron("0 7 */2 * 0-6"), from, 2)).toEqual([
      "2026-10-31 07:00",
      "2026-11-01 07:00",
    ]);
    // without a *, either one runs: every day or Monday is every day
    for (const every of ["0 7 1-31 * 1", "0 7 1 * 0-6"]) {
      expect(parseCron(every), every).toEqual({ text: every, times: [420] });
      expect(nextRuns(parseCron(every), from, 2), every).toEqual([
        "2026-10-30 07:00",
        "2026-10-31 07:00",
      ]);
    }
  });
});

const at = (s: string) => new Date(s);

it("lastRunTime gives the last run time at or before now", () => {
  const c = parseCron("0 7,19 * * 1");
  // Monday 2 November 2026
  expect(lastRunTime(c, at("2026-11-02T07:00:00"))).toEqual(at("2026-11-02T07:00:00"));
  expect(lastRunTime(c, at("2026-11-02T18:59:00"))).toEqual(at("2026-11-02T07:00:00"));
  expect(lastRunTime(c, at("2026-11-08T12:00:00"))).toEqual(at("2026-11-02T19:00:00"));
  // a day of the month, a new year, and day or weekday as cron reads both
  expect(lastRunTime(parseCron("0 7 1 * *"), at("2026-11-15T12:00:00"))).toEqual(
    at("2026-11-01T07:00:00"),
  );
  expect(lastRunTime(parseCron("30 6 1 1 *"), at("2026-11-02T07:00:00"))).toEqual(
    at("2026-01-01T06:30:00"),
  );
  expect(lastRunTime(parseCron("0 7 1 1 *"), at("2026-01-01T06:59:00"))).toEqual(
    at("2025-01-01T07:00:00"),
  );
  // parseCron refuses a date that never comes, so a hand-made one shows the 8-year limit
  expect(
    lastRunTime(
      { text: "0 7 30 2 *", times: [420], days: [30], months: [2] },
      at("2026-11-02T07:00:00"),
    ),
  ).toBeUndefined();
  // Tuesday 3 November: the Monday before comes after the 1st of the month
  expect(lastRunTime(parseCron("0 8 1 * 1"), at("2026-11-03T12:00:00"))).toEqual(
    at("2026-11-02T08:00:00"),
  );
});

/** The ISO time n days ago. */
const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000).toISOString();

/** A page with a data block, as the writer makes it. */
const dashboard = (data: object) =>
  `<script>window.GARMIN = /* garmin-data:start */${JSON.stringify(data)}/* garmin-data:end */;</script>`;
const dataOf = (file: string) =>
  JSON.parse(
    /garmin-data:start \*\/(.*?)\/\* garmin-data:end/.exec(readFileSync(file, "utf8"))![1],
  );

// these tests fake launchd or crontab: their paths and process.getuid need a real POSIX system
const nov = (day: number, hour: number, minute = 0) => new Date(2026, 10, day, hour, minute);
const iso = (day: number, hour: number) => nov(day, hour).toISOString();
const ranAt = (day: number, hour: number) => ({ last: { at: iso(day, hour), failed: [] } });

const stateFileOf = (c: Config) => join(c.dataDir, "auto-refresh.json");

const onPosix = it.skipIf(process.platform === "win32");

/** The folder of the refresh log as an older version left it: mode 755, with 644 logs. */
const dir755 = (home: string) => {
  const d = join(home, ".cache/garmin-personal-mcp");
  mkdirSync(d, { recursive: true });
  for (const f of ["refresh.log", "garmin-personal-mcp.log.1"]) {
    writeFileSync(join(d, f), "old\n");
    chmodSync(join(d, f), 0o644);
  }
  chmodSync(d, 0o755);
  return d;
};

describe("AutoRefresh", () => {
  let dir: string;
  let config: Config;
  let calls: { cmd: string; args: string[]; input?: string }[];
  let crontab: string;
  const exec: Run = async (cmd, args, input) => {
    calls.push({ cmd, args, input });
    if (cmd === "crontab" && args[0] === "-l")
      return crontab ? { code: 0, stdout: crontab, stderr: "" } : NO_CRONTAB;
    if (cmd === "crontab") crontab = input ?? "";
    return { code: 0, stdout: "", stderr: "" };
  };
  const auto = (platform: NodeJS.Platform) =>
    new AutoRefresh(config, platform, join(dir, "home"), exec, nodeBin(), NPX_ENTRY);
  /** A Windows job whose `schtasks /Create` fails. */
  const failingAuto = () =>
    new AutoRefresh(config, "win32", join(dir, "home"), noCreate(exec), nodeBin(), NPX_ENTRY);
  /** A node folder that exists, with node and npx in it. */
  const nodeBin = () => {
    const bin = join(dir, "node/bin");
    mkdirSync(bin, { recursive: true });
    for (const f of ["node", "npx", "npx.cmd", "node.exe"]) writeFileSync(join(bin, f), "");
    return bin;
  };
  /** A saved page in a folder that is made read-only by `lock`; `unlock` restores it for the cleanup. */
  const lockedPage = () => {
    const ro = join(dir, "ro");
    mkdirSync(ro);
    const page = join(ro, "locked.html");
    writeFileSync(page, `<script>/* garmin-data:start */{"weeks":4}/* garmin-data:end */</script>`);
    return {
      page,
      lock: () => chmodSync(ro, 0o500),
      unlock: () => chmodSync(ro, 0o700),
    };
  };
  const as = (c: Config, platform: NodeJS.Platform) => {
    return new AutoRefresh(c, platform, home(), exec, nodeBin(), NPX_ENTRY);
  };
  const home = () => join(dir, "home");
  const profileScript = () => join(home(), ".config/garmin-mcp/auto-refresh.cmd");
  /** A runner whose Task Scheduler names `script` for `/Query ... /XML`; any other call goes to `exec`. */
  const taskNames = (script: string, code = 0): Run => {
    return async (cmd, args, input) =>
      cmd === "schtasks" && args[0] === "/Query" && args.includes("/XML")
        ? {
            code,
            stdout: taskXml(script, parseCron("0 7 * * *")),
            stderr: "",
          }
        : exec(cmd, args, input);
  };
  const refusal = (page: string) =>
    `${join(config.dataDir, page)} is not a dashboard page (no garmin-data block): name a page that the training-dashboard prompt made`;
  const folderRefusal = (page: string) =>
    `${join(config.dataDir, page)} is a folder, not a dashboard page: name a page that the training-dashboard prompt made`;
  const withRun = (c: Config, r: Run) =>
    new AutoRefresh(c, "win32", home(), r, nodeBin(), NPX_ENTRY);
  /** The state of an upgraded user: a task, a state file, the script in the data folder, no profile script. */
  const upgraded = async () => {
    await as(config, "win32").set({});
    rmSync(profileScript());
    return oldScript(config);
  };
  const stateOf = () => JSON.parse(readFileSync(join(config.dataDir, "auto-refresh.json"), "utf8"));

  beforeEach(() => {
    vi.useFakeTimers({ now: nov(23, 12), toFake: ["Date"] });
    dir = mkdtempSync(join(tmpdir(), "schedule-"));
    config = {
      baseUrl: "https://example.test",
      apiKeyFile: join(dir, "api-key"),
      dataDir: join(dir, "data"),
    };
    calls = [];
    crontab = "";
    writeFileSync(config.apiKeyFile, "secret-key");
    mkdirSync(config.dataDir);
    writeFileSync(join(config.dataDir, "garmin-dashboard.html"), PAGE);
    writeFileSync(join(config.dataDir, "coach.html"), PAGE);
  });
  afterEach(() => vi.useRealTimers());

  onPosix("is off until the user turns it on", async () => {
    const a = auto("darwin");
    expect(await a.status()).toEqual({ scheduled: false });
    expect(await a.pages()).toEqual([]);
    expect(await a.off()).toEqual({ scheduled: false });
    expect(calls).toEqual([]);
    await a.set({});
    expect(await a.pages()).toEqual([join(config.dataDir, "garmin-dashboard.html")]);
  });

  onPosix("installs one launchd job, and a second page or schedule replaces it", async () => {
    const a = new AutoRefresh(config, "darwin", join(dir, "home"), exec, nodeBin(), NPX_ENTRY);
    const plistFile = join(
      dir,
      "home/Library/LaunchAgents/com.indaco.garmin-personal-mcp.refresh.plist",
    );
    await a.set({ cron: "0 7 * * 1" });
    expect(readFileSync(plistFile, "utf8")).toContain("<key>Weekday</key><integer>1</integer>");
    const s = await a.set({ path: "coach.html", cron: "0 6 * * *" });
    expect(s).toMatchObject({
      scheduled: true,
      cron: "0 6 * * *",
      pages: [join(config.dataDir, "garmin-dashboard.html"), join(config.dataDir, "coach.html")],
      scheduler: "launchd",
      installed: true,
    });
    expect(s.next).toHaveLength(3);
    expect(s.next![0]).toMatch(/^\d{4}-\d\d-\d\d 06:00$/);
    expect(calls.filter((c) => c.args[0] === "bootstrap")).toHaveLength(2);
    expect(readFileSync(plistFile, "utf8")).not.toContain("Weekday");

    // one page off keeps the job; the last page off removes it
    expect((await a.off("coach.html")).pages).toEqual([
      join(config.dataDir, "garmin-dashboard.html"),
    ]);
    expect(await a.off()).toEqual({ scheduled: false });
    expect(existsSync(plistFile)).toBe(false);
    expect(existsSync(join(config.dataDir, "auto-refresh.json"))).toBe(false);
  });

  it("keeps the schedule when only a page is added", async () => {
    const a = auto("linux");
    await a.set({ cron: "45 5 * * 1-5" });
    expect((await a.set({ path: "coach.html" })).cron).toBe("45 5 * * 1-5");
  });

  describe("a page that cannot be written", () => {
    // root ignores the mode of a folder
    const posixUser = it.skipIf(process.platform === "win32" || process.getuid?.() === 0);
    posixUser("does not keep `off` from removing the job and the state file", async () => {
      const { page, lock, unlock } = lockedPage();
      const a = auto("linux");
      await a.set({ path: page });
      lock();
      try {
        expect(await a.off()).toEqual({ scheduled: false });
      } finally {
        unlock();
      }
      expect(crontab).not.toContain("garmin-personal-mcp refresh");
      expect(existsSync(join(config.dataDir, "auto-refresh.json"))).toBe(false);
    });

    posixUser("keeps the schedule of the other page when `off` names it", async () => {
      const { page, lock, unlock } = lockedPage();
      const a = auto("linux");
      await a.set({});
      await a.set({ path: page });
      lock();
      try {
        expect((await a.off(page)).pages).toEqual([join(config.dataDir, "garmin-dashboard.html")]);
      } finally {
        unlock();
      }
      expect(stateOf().pages).toEqual([join(config.dataDir, "garmin-dashboard.html")]);
      expect(crontab).toContain("garmin-personal-mcp refresh");
    });

    posixUser("does not make `set` fail once the job is installed", async () => {
      const { page, lock, unlock } = lockedPage();
      lock();
      try {
        expect(await auto("linux").set({ path: page })).toMatchObject({
          scheduled: true,
          pages: [page],
        });
      } finally {
        unlock();
      }
      expect(crontab).toContain("garmin-personal-mcp refresh");
    });
  });

  it("keeps the other lines of the user's crontab", async () => {
    crontab = "15 3 * * * backup.sh\n";
    const a = new AutoRefresh(config, "linux", join(dir, "home"), exec, nodeBin(), NPX_ENTRY);
    await a.set({});
    expect(crontab).toMatch(
      /^15 3 \* \* \* backup\.sh\n0 7 \* \* \* .*# garmin-personal-mcp refresh\n$/,
    );
    expect((await a.status()).installed).toBe(true);
    await a.off();
    expect(crontab).toBe("15 3 * * * backup.sh\n");
  });

  onPosix(
    "gives the error of crontab when it refuses a long crontab without reading it",
    async () => {
      // the real run, with a crontab that exits before it reads: a user who may not use cron
      const bin = join(dir, "fake-bin");
      mkdirSync(bin);
      writeFileSync(join(dir, "long-crontab"), `# ${"x".repeat(4 * 1024 * 1024)}\n`);
      writeFileSync(
        join(bin, "crontab"),
        `#!/bin/sh\n[ "$1" = "-l" ] && exec cat "${join(dir, "long-crontab")}"\necho "not allowed" >&2\nexit 1\n`,
        { mode: 0o755 },
      );
      vi.stubEnv("PATH", `${bin}:${process.env.PATH}`);
      try {
        const a = new AutoRefresh(config, "linux", join(dir, "home"), run, nodeBin(), NPX_ENTRY);
        await expect(a.set({})).rejects.toThrow("crontab failed (1): not allowed");
      } finally {
        vi.unstubAllEnvs();
      }
    },
  );

  it("says the job cannot start when its node is gone", async () => {
    const bin = nodeBin();
    const a = new AutoRefresh(config, "linux", join(dir, "home"), exec, bin, NPX_ENTRY);
    await a.set({});
    // npx fetches the server: only npx itself must exist
    expect(stateOf().job).toEqual({ program: join(bin, "npx") });
    expect((await a.status()).installed).toBe(true);
    rmSync(join(dir, "node"), { recursive: true });
    expect((await a.status()).installed).toBe(false);
  });

  it("says the job cannot start when its installed server file is gone", async () => {
    const bin = nodeBin();
    const entry = join(dir, "app/dist/index.js");
    mkdirSync(join(dir, "app/dist"), { recursive: true });
    writeFileSync(entry, "");
    const a = new AutoRefresh(config, "linux", join(dir, "home"), exec, bin, entry);
    await a.set({});
    expect(stateOf().job).toEqual({ program: join(bin, "node"), entry });
    expect((await a.status()).installed).toBe(true);
    rmSync(entry);
    expect((await a.status()).installed).toBe(false);
  });

  it("checks only the scheduler for a schedule saved before the job was recorded", async () => {
    writeFileSync(
      join(config.dataDir, "auto-refresh.json"),
      JSON.stringify({ cron: "0 7 * * *", pages: [join(config.dataDir, "garmin-dashboard.html")] }),
    );
    crontab = "0 7 * * * x # garmin-personal-mcp refresh\n";
    expect((await auto("linux").status()).installed).toBe(true);
  });

  onPosix("schedules npx for a server in a pnpm, bun or yarn cache", async () => {
    for (const entry of [
      "/home/u/.cache/pnpm/dlx/9f11d7eae4fe2ed5074378e66f47f8ff/mvt8ezid-23wm/node_modules/pkg/dist/index.js",
      "/tmp/bunx-501-pkg@latest/node_modules/pkg/dist/index.js",
      "/tmp/xfs-1a2b3c4d/dlx-4242/node_modules/pkg/dist/index.js",
      "C:\\Users\\u\\AppData\\Local\\Temp\\bunx-1000-pkg@latest\\node_modules\\pkg\\dist\\index.js",
    ]) {
      crontab = "";
      await new AutoRefresh(config, "linux", join(dir, "home"), exec, nodeBin(), entry).set({});
      expect(crontab, entry).toMatch(/\/npx' '-y' '@indaco\/garmin-personal-mcp@latest'/);
    }
  });

  onPosix("runs a server in a folder that only looks like a cache with its node", async () => {
    for (const entry of [
      "/home/u/dlx-tools/pkg/dist/index.js",
      "/home/u/bunx-cache/pkg/dist/index.js",
      "/home/u/my_npx/pkg/dist/index.js",
      "/home/u/dlxx/pkg/dist/index.js",
    ]) {
      crontab = "";
      await new AutoRefresh(config, "linux", join(dir, "home"), exec, nodeBin(), entry).set({});
      expect(crontab, entry).toContain(
        `'${join(nodeBin(), "node")}' '${entry}' 'refresh' '--auto'`,
      );
    }
  });

  onPosix("asks launchd whether the job is loaded, and needs its plist", async () => {
    let loaded = true;
    const launchd: Run = async (cmd, args) => {
      calls.push({ cmd, args });
      return { code: args[0] === "print" && !loaded ? 113 : 0, stdout: "", stderr: "" };
    };
    const a = new AutoRefresh(config, "darwin", join(dir, "home"), launchd, nodeBin(), NPX_ENTRY);
    await a.set({});
    expect((await a.status()).installed).toBe(true);
    expect(calls.find((c) => c.args[0] === "print")?.args).toEqual([
      "print",
      `gui/${process.getuid!()}/com.indaco.garmin-personal-mcp.refresh`,
    ]);
    loaded = false;
    expect((await a.status()).installed).toBe(false);
    loaded = true;
    rmSync(join(dir, "home/Library/LaunchAgents/com.indaco.garmin-personal-mcp.refresh.plist"));
    expect((await a.status()).installed).toBe(false);
  });

  it("stops and keeps the user's crontab when crontab -l fails for another reason", async () => {
    const seen: string[][] = [];
    const unreadable: Run = async (cmd, args) => {
      seen.push(args);
      return { code: 1, stdout: "", stderr: "crontab: cannot read spool\n" };
    };
    const a = new AutoRefresh(config, "linux", join(dir, "home"), unreadable, nodeBin(), NPX_ENTRY);
    await expect(a.set({})).rejects.toThrow("crontab -l failed (1): crontab: cannot read spool");
    expect(seen.filter((args) => args[0] === "-")).toEqual([]);
    expect(existsSync(join(config.dataDir, "auto-refresh.json"))).toBe(false);
    // a status, and turning off, must not install an empty crontab either
    await expect(a.status()).resolves.toEqual({ scheduled: false });
    expect(seen.filter((args) => args[0] === "-")).toEqual([]);
    // a crontab that prints its error on stdout only
    await expect(
      new AutoRefresh(config, "linux", join(dir, "home"), onStdout, nodeBin(), NPX_ENTRY).set({}),
    ).rejects.toThrow("crontab -l failed (2): crontab: spool busy");
  });

  it("reads the BusyBox message for a missing crontab as an empty crontab", async () => {
    const lines: string[] = [];
    const busybox: Run = async (cmd, args, input) => {
      if (args[0] === "-l") {
        return {
          code: 1,
          stdout: "",
          stderr: "crontab: can't open 'u': No such file or directory\n",
        };
      }
      lines.push(input ?? "");
      return { code: 0, stdout: "", stderr: "" };
    };
    await new AutoRefresh(config, "linux", join(dir, "home"), busybox, nodeBin(), NPX_ENTRY).set(
      {},
    );
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(/^0 7 \* \* \* .*# garmin-personal-mcp refresh\n$/);
  });

  it("names a damaged auto-refresh.json, keeps page writes working, and off removes it", async () => {
    const stateFile = join(config.dataDir, "auto-refresh.json");
    const main = join(config.dataDir, "garmin-dashboard.html");
    const damaged = /auto-refresh\.json is damaged: stop the automatic refresh \(off\)/;
    for (const text of [
      "{ broken",
      '{"cron":"0 7 * * *"}',
      '{"pages":[]}',
      "null",
      '{"cron":"not a cron","pages":[]}',
    ]) {
      writeFileSync(stateFile, text);
      crontab = "15 3 * * * backup.sh\n0 7 * * * x # garmin-personal-mcp refresh\n";
      const a = auto("linux");
      await expect(a.status(), text).rejects.toThrow(damaged);
      await expect(a.set({}), text).rejects.toThrow(damaged);
      await expect(a.plan({}), text).rejects.toThrow(damaged);
      await expect(a.missed(), text).rejects.toThrow(damaged);
      await expect(a.pages(), text).rejects.toThrow(damaged);
      await expect(a.saveRun({ at: new Date().toISOString(), failed: [] }), text).rejects.toThrow(
        damaged,
      );
      vi.mocked(log).mockClear();
      // every page write asks for its due time: the damaged file must not stop it
      await expect(a.due(main), text).resolves.toBeUndefined();
      expect(vi.mocked(log)).toHaveBeenCalledWith("WARN", expect.stringMatching(damaged));
      expect(await a.off(), text).toEqual({ scheduled: false });
      expect(existsSync(stateFile), text).toBe(false);
      expect(crontab, text).toBe("15 3 * * * backup.sh\n");
    }
  });

  it("writes auto-refresh.json through a temp file and leaves none behind", async () => {
    const stateFile = join(config.dataDir, "auto-refresh.json");
    await auto("linux").set({ cron: "0 6 * * *" });
    const before = statSync(stateFile).ino;
    await auto("linux").set({ cron: "0 9 * * *" });
    // a rename puts a new file in place: a reader never sees half of one
    expect(statSync(stateFile).ino).not.toBe(before);
    expect(readdirSync(config.dataDir).filter((f) => f.endsWith(".tmp"))).toEqual([]);
    expect(JSON.parse(readFileSync(stateFile, "utf8"))).toMatchObject({
      cron: "0 9 * * *",
      pages: [join(config.dataDir, "garmin-dashboard.html")],
    });
  });

  onPosix(
    "runs an installed copy with its node, and a copy in the npx cache with npx",
    async () => {
      const installed = "/usr/local/lib/node_modules/pkg/dist/index.js";
      await new AutoRefresh(config, "linux", join(dir, "home"), exec, nodeBin(), installed).set({});
      expect(crontab).toContain(`'${join(nodeBin(), "node")}' '${installed}' 'refresh' '--auto'`);
      await auto("linux").set({});
      expect(crontab).toContain(
        `'${join(nodeBin(), "npx")}' '-y' '@indaco/garmin-personal-mcp@latest' 'refresh' '--auto'`,
      );
    },
  );

  it("runs an installed copy with node.exe on Windows", async () => {
    const installed = "C:\\npm\\node_modules\\pkg\\dist\\index.js";
    const node = join(dir, "José", "node");
    mkdirSync(node, { recursive: true });
    writeFileSync(join(node, "node.exe"), "");
    await new AutoRefresh(config, "win32", join(dir, "home"), exec, node, installed).set({});
    const bytes = readFileSync(join(dir, "home/.config/garmin-mcp/auto-refresh.cmd"));
    const script = bytes.toString("utf8");
    expect(script).toContain(`\r\n"${join(node, "node.exe")}" "${installed}" "refresh" "--auto"`);
    expect(script).not.toContain("call ");
    // UTF-8 bytes, as chcp 65001 reads them: é is C3 A9
    expect(bytes.includes(Buffer.from("José", "utf8"))).toBe(true);
  });

  it("names the output of a command that fails without an error text", async () => {
    await expect(
      new AutoRefresh(config, "linux", join(dir, "home"), noStderr, nodeBin(), NPX_ENTRY).set({}),
    ).rejects.toThrow("crontab failed (2): crontab: no permission");
  });

  it("writes a script and a UTF-16 task file for the Windows task", async () => {
    const a = auto("win32");
    await a.set({ cron: "0 20 * * 5" });
    const jobDir = join(dir, "home/.config/garmin-mcp");
    const script = readFileSync(join(jobDir, "auto-refresh.cmd"), "utf8");
    expect(script).toContain(`set "PATH=${nodeBin()};%PATH%"`);
    expect(script).toContain("npx.cmd");
    // no byte order mark: it would break the @echo off line
    expect(readFileSync(join(jobDir, "auto-refresh.cmd")).subarray(0, 3).toString("hex")).not.toBe(
      "efbbbf",
    );
    const taskFile = join(jobDir, "auto-refresh-task.xml");
    const task = readFileSync(taskFile, "utf16le");
    expect(task.startsWith("\ufeff<?xml")).toBe(true);
    expect(task).toContain("<Friday />");
    expect(task).toContain(`<Command>${join(jobDir, "auto-refresh.cmd")}</Command>`);
    expect(existsSync(join(config.dataDir, "auto-refresh.cmd"))).toBe(false);
    expect(existsSync(join(config.dataDir, "auto-refresh-task.xml"))).toBe(false);
    expect(calls.find((c) => c.args[0] === "/Create")?.args).toEqual([
      "/Create",
      "/F",
      "/TN",
      "garmin-personal-mcp refresh",
      "/XML",
      taskFile,
    ]);
    await a.off();
    expect(existsSync(taskFile)).toBe(false);
    expect(existsSync(join(jobDir, "auto-refresh.cmd"))).toBe(false);
  });

  describe("Windows job files of an earlier version", () => {
    const OLD = ["auto-refresh.cmd", "auto-refresh-task.xml"];
    const oldFiles = () => OLD.map((f) => join(config.dataDir, f));
    beforeEach(() => {
      for (const f of oldFiles()) writeFileSync(f, "old");
    });

    it("removes them after a successful set", async () => {
      await auto("win32").set({});
      for (const f of oldFiles()) expect(existsSync(f)).toBe(false);
    });

    it("keeps them when the task cannot be created and the old job stays", async () => {
      await auto("win32").set({ cron: "0 20 * * 5" });
      for (const f of oldFiles()) writeFileSync(f, "old");
      await expect(failingAuto().set({ cron: "0 6 * * 1" })).rejects.toThrow(/schtasks failed/);
      for (const f of oldFiles()) expect(existsSync(f)).toBe(true);
    });

    it("leaves no file in the profile folder after a failed first install", async () => {
      await expect(failingAuto().set({})).rejects.toThrow(/schtasks failed/);
      for (const f of OLD) expect(existsSync(join(dir, "home/.config/garmin-mcp", f))).toBe(false);
    });

    it("removes them, and the new files, on off", async () => {
      const a = auto("win32");
      await a.set({});
      for (const f of oldFiles()) writeFileSync(f, "old");
      await a.off();
      for (const f of oldFiles()) expect(existsSync(f)).toBe(false);
      for (const f of OLD) expect(existsSync(join(dir, "home/.config/garmin-mcp", f))).toBe(false);
    });
  });

  describe("one job for each computer user, for one data folder", () => {
    let other: Config;
    let aText: string;
    const PLIST = "Library/LaunchAgents/com.indaco.garmin-personal-mcp.refresh.plist";
    beforeEach(() => {
      other = { ...config, dataDir: join(dir, "other") };
      mkdirSync(other.dataDir);
      writeFileSync(join(other.dataDir, "garmin-dashboard.html"), PAGE);
    });
    /** The text of the installed job, "" when there is none. */
    const jobText = (platform: NodeJS.Platform) => {
      if (platform === "linux") return crontab;
      const file = platform === "darwin" ? PLIST : ".config/garmin-mcp/auto-refresh.cmd";
      return existsSync(join(home(), file)) ? readFileSync(join(home(), file), "utf8") : "";
    };
    /** The job of A, then the job of `other`, with the state file of A kept. */
    const takenOver = async (platform: NodeJS.Platform) => {
      await as(config, platform).set({});
      aText = readFileSync(stateFileOf(config), "utf8");
      rmSync(stateFileOf(config));
      await as(other, platform).set({});
      writeFileSync(stateFileOf(config), aText);
    };

    describe("on win32, the job of an older version that has its script in the data folder", () => {
      it("refuses to replace the job that an older version installed for another folder", async () => {
        const old = await upgraded();
        const named = taskNames(old);
        await expect(withRun(other, named).set({})).rejects.toThrow(
          `${config.dataDir}. A computer user has one schedule`,
        );
        await expect(withRun(other, named).plan({})).rejects.toThrow(config.dataDir);
        expect(existsSync(profileScript())).toBe(false);
        expect(existsSync(stateFileOf(other))).toBe(false);
        // a folder with a schedule of its own sees that the job is not its own
        writeFileSync(stateFileOf(other), JSON.stringify({ cron: "0 7 * * *", pages: [] }));
        expect(await withRun(other, named).status()).toMatchObject({
          installed: false,
          otherFolder: config.dataDir,
        });
      });

      it("lets the folder of that job see it as its own", async () => {
        const old = await upgraded();
        const status = await withRun(config, taskNames(old)).status();
        expect(status).toMatchObject({ installed: true });
        expect(status).not.toHaveProperty("otherFolder");
      });

      it("sees a data folder that differs only in letter case as this folder on Windows", async () => {
        await as(config, "win32").set({});
        const same = readFileSync(profileScript(), "utf8").replace(
          config.dataDir,
          config.dataDir.toUpperCase(),
        );
        expect(same).not.toBe(readFileSync(profileScript(), "utf8"));
        writeFileSync(profileScript(), same);
        const status = await as(config, "win32").status();
        expect(status).toMatchObject({ installed: true });
        expect(status).not.toHaveProperty("otherFolder");
      });

      it("lets the profile script win over the task", async () => {
        await as(config, "win32").set({});
        const third = { ...config, dataDir: join(dir, "third") };
        mkdirSync(third.dataDir);
        const named = oldScript(other);
        writeFileSync(stateFileOf(third), JSON.stringify({ cron: "0 7 * * *", pages: [] }));
        expect(await withRun(third, taskNames(named)).status()).toMatchObject({
          installed: false,
          otherFolder: config.dataDir,
        });
      });

      it("takes the job as unknown when the script of the task cannot be read", async () => {
        const old = await upgraded();
        rmSync(old);
        await expect(withRun(other, taskNames(old)).set({})).resolves.toBeDefined();
        expect(readFileSync(profileScript(), "utf8")).toContain(other.dataDir);
      });

      it("takes the job as unknown when the task is missing", async () => {
        const old = await upgraded();
        await expect(withRun(other, taskNames(old, 1)).set({})).resolves.toBeDefined();
        expect(readFileSync(profileScript(), "utf8")).toContain(other.dataDir);
      });

      it("takes the job as unknown when the task names a script without the data folder", async () => {
        const old = await upgraded();
        writeFileSync(old, "@echo off\r\n");
        await expect(withRun(other, taskNames(old)).set({})).resolves.toBeDefined();
      });
    });

    describe.each(["darwin", "linux", "win32"] as const)("on %s", (platform) => {
      const test = platform === "win32" ? it : onPosix;

      test("refuses to replace the job of another data folder that has a schedule", async () => {
        await as(config, platform).set({});
        const before = jobText(platform);
        await expect(as(other, platform).set({})).rejects.toThrow(
          `${config.dataDir}. A computer user has one schedule: run "schedule off" with GARMIN_DATA_DIR set to that folder first`,
        );
        await expect(as(other, platform).plan({})).rejects.toThrow(config.dataDir);
        expect(jobText(platform)).toBe(before);
        expect(existsSync(stateFileOf(other))).toBe(false);
      });

      test("replaces the job of a folder that has no schedule any more", async () => {
        await as(config, platform).set({});
        rmSync(stateFileOf(config));
        await as(other, platform).set({});
        expect(jobText(platform)).toContain(other.dataDir);
        expect(jobText(platform)).not.toContain(config.dataDir);
      });

      test("says that another folder has the job, and does not remove it", async () => {
        await takenOver(platform);
        expect(await as(config, platform).status()).toMatchObject({
          scheduled: true,
          installed: false,
          otherFolder: other.dataDir,
        });
        expect(await as(other, platform).status()).toMatchObject({ installed: true });
        expect(await as(other, platform).status()).not.toHaveProperty("otherFolder");
        expect(await as(config, platform).off()).toEqual({ scheduled: false });
        expect(existsSync(stateFileOf(config))).toBe(false);
        expect(jobText(platform)).toContain(other.dataDir);
      });

      (platform === "win32" ? it.skip : onPosix)(
        "keeps letter case apart in a data folder",
        async () => {
          await as(config, platform).set({});
          const text = jobText(platform);
          if (platform === "linux")
            crontab = text.replace(config.dataDir, config.dataDir.toUpperCase());
          else
            writeFileSync(
              join(home(), PLIST),
              text.replace(config.dataDir, config.dataDir.toUpperCase()),
            );
          expect(jobText(platform)).not.toBe(text);
          expect(await as(config, platform).status()).toMatchObject({
            installed: false,
            otherFolder: config.dataDir.toUpperCase(),
          });
        },
      );

      test("removes the job of this folder when its state file is gone", async () => {
        await as(config, platform).set({});
        rmSync(stateFileOf(config));
        expect(await as(config, platform).off()).toEqual({ scheduled: false });
        expect(jobText(platform)).not.toContain(config.dataDir);
        expect(jobText(platform).trim()).toBe("");
      });

      test("leaves the job of another folder when the state file is gone", async () => {
        await as(config, platform).set({});
        rmSync(stateFileOf(config));
        await as(other, platform).set({});
        expect(await as(config, platform).off()).toEqual({ scheduled: false });
        expect(jobText(platform)).toContain(other.dataDir);
      });

      test("leaves a job of unknown owner when the state file is gone", async () => {
        if (platform === "darwin") {
          mkdirSync(join(home(), "Library/LaunchAgents"), { recursive: true });
          writeFileSync(join(home(), PLIST), "<plist>old</plist>");
        } else if (platform === "linux") {
          crontab = "0 7 * * * x # garmin-personal-mcp refresh\n";
        }
        calls = [];
        expect(await as(config, platform).off()).toEqual({ scheduled: false });
        expect(calls.filter((c) => ["bootout", "-", "/Delete"].includes(c.args[0]))).toEqual([]);
        if (platform === "darwin") expect(existsSync(join(home(), PLIST))).toBe(true);
        if (platform === "linux") expect(crontab).toContain("garmin-personal-mcp refresh");
      });

      test("leaves the job of another folder when the state file is damaged", async () => {
        await takenOver(platform);
        writeFileSync(stateFileOf(config), "{");
        expect(await as(config, platform).off()).toEqual({ scheduled: false });
        expect(existsSync(stateFileOf(config))).toBe(false);
        expect(jobText(platform)).toContain(other.dataDir);
      });

      test("removes its own job when the state file is damaged", async () => {
        await as(config, platform).set({});
        writeFileSync(stateFileOf(config), "{");
        expect(await as(config, platform).off()).toEqual({ scheduled: false });
        expect(jobText(platform).trim()).toBe("");
      });

      test("replaces a job of unknown owner, and shows it as its own", async () => {
        if (platform === "darwin") {
          mkdirSync(join(home(), "Library/LaunchAgents"), { recursive: true });
          writeFileSync(join(home(), PLIST), "<plist>old</plist>");
        } else if (platform === "linux") {
          crontab = "0 7 * * * x # garmin-personal-mcp refresh\n";
        }
        const a = as(config, platform);
        await a.set({});
        expect(jobText(platform)).toContain(config.dataDir);
        expect(await a.status()).toMatchObject({ installed: true });
        expect(await a.status()).not.toHaveProperty("otherFolder");
      });
    });

    // health data in the refresh log must not be readable by other local users
    describe.each(["darwin", "linux", "win32"] as const)(
      "the refresh-log folder on %s",
      (platform) => {
        onPosix("is created with mode 700 by a first install", async () => {
          await as(config, platform).set({});
          expect(statSync(join(home(), ".cache/garmin-personal-mcp")).mode & 0o777).toBe(0o700);
        });
        // an older version left the folder at 755; mode 700 hides refresh.log and the .1 file too
        onPosix(
          platform === "win32"
            ? "leaves an existing folder alone on Windows, and still installs"
            : "makes an existing folder of mode 755 mode 700",
          async () => {
            const d = dir755(home());
            await as(config, platform).set({});
            expect(statSync(d).mode & 0o777).toBe(platform === "win32" ? 0o755 : 0o700);
          },
        );
        onPosix("still installs when the chmod of the folder fails", async () => {
          const d = dir755(home());
          const real = vi.mocked(chmod).getMockImplementation()!;
          // only the folder's chmod fails; the files of the job are written with theirs
          vi.mocked(chmod).mockImplementation(async (p, m) => {
            if (p !== d) return real(p, m);
            throw new Error("EPERM");
          });
          await as(config, platform === "win32" ? "linux" : platform).set({});
          vi.mocked(chmod).mockImplementation(real);
          expect(statSync(d).mode & 0o777).toBe(0o755);
          expect(calls.length).toBeGreaterThan(0);
        });
      },
    );

    it("does not count a commented-out crontab line", async () => {
      const mine = "0 7 * * * x # garmin-personal-mcp refresh";
      crontab = `15 3 * * * backup.sh\n#${mine}\n`;
      const a = as(config, "linux");
      writeFileSync(
        stateFileOf(config),
        JSON.stringify({
          cron: "0 7 * * *",
          pages: [join(config.dataDir, "garmin-dashboard.html")],
        }),
      );
      expect(await a.status()).toMatchObject({ installed: false });
      expect(await a.status()).not.toHaveProperty("otherFolder");
      await a.set({});
      expect(crontab).toMatch(
        /^15 3 \* \* \* backup\.sh\n#0 7 \* \* \* x # garmin-personal-mcp refresh\n0 7 .*# garmin-personal-mcp refresh\n$/,
      );
      expect((await a.status()).installed).toBe(true);
      await a.off();
      expect(crontab).toBe(`15 3 * * * backup.sh\n#${mine}\n`);
    });

    onPosix("shows a folder name with control characters on one line in the refusal", async () => {
      const odd = { ...config, dataDir: join(dir, "a\tb\u2028c") };
      mkdirSync(odd.dataDir);
      writeFileSync(join(odd.dataDir, "garmin-dashboard.html"), PAGE);
      await as(odd, "linux").set({});
      const e = await as(other, "linux")
        .set({})
        .catch((x: Error) => x);
      expect((e as Error).message).toContain("the pages of " + join(dir, "a b c") + ".");
    });

    it("compares folders after resolving them", async () => {
      await as(config, "linux").set({});
      const same = { ...config, dataDir: `${config.dataDir}/../data/` };
      expect(await as(same, "linux").status()).toMatchObject({ installed: true });
    });
  });

  it("refuses a bad cron before it changes anything", async () => {
    await expect(auto("linux").set({ cron: "*/15 * * * *" })).rejects.toThrow(/1 hour apart/);
    expect(calls).toEqual([]);
  });

  onPosix("never puts the API key in the job", async () => {
    process.env.GARMIN_PERSONAL_API_KEY = "env-secret";
    try {
      for (const p of ["darwin", "linux", "win32"] as const) await auto(p).set({});
    } finally {
      delete process.env.GARMIN_PERSONAL_API_KEY;
    }
    const written = [
      crontab,
      readFileSync(
        join(dir, "home/Library/LaunchAgents/com.indaco.garmin-personal-mcp.refresh.plist"),
        "utf8",
      ),
      readFileSync(join(dir, "home/.config/garmin-mcp/auto-refresh.cmd"), "utf8"),
      JSON.stringify(calls),
    ].join("\n");
    expect(written).not.toMatch(/secret/);
  });

  it("refuses without a key file, without the page, or on another system", async () => {
    await expect(auto("darwin").set({ path: "nope.html" })).rejects.toThrow(/does not exist/);
    await expect(auto("freebsd").set({})).rejects.toThrow(/macOS, Linux and Windows/);
    rmSync(config.apiKeyFile);
    await expect(auto("darwin").set({})).rejects.toThrow(/Save the API key/);
    expect(calls).toEqual([]);
  });

  describe("a page that is not a dashboard", () => {
    it.each([
      [
        "a page without the data block",
        (page: string) => writeFileSync(join(config.dataDir, page), "<p>hello</p>"),
      ],
      ["an empty file", (page: string) => writeFileSync(join(config.dataDir, page), "")],
    ])("refuses %s", async (_name, make) => {
      const page = "odd.html";
      make(page);
      await expect(auto("linux").set({ path: page })).rejects.toThrow(refusal(page));
      await expect(auto("linux").plan({ path: page })).rejects.toThrow(refusal(page));
      expect(calls).toEqual([]);
      expect(existsSync(stateFileOf(config))).toBe(false);
    });

    it("says that a folder that has a page name is a folder", async () => {
      const page = "odd.html";
      mkdirSync(join(config.dataDir, page));
      await expect(auto("linux").set({ path: page })).rejects.toThrow(folderRefusal(page));
      await expect(auto("linux").plan({ path: page })).rejects.toThrow(folderRefusal(page));
      expect(calls).toEqual([]);
      expect(existsSync(stateFileOf(config))).toBe(false);
    });

    const asRoot = process.platform === "win32" || process.getuid?.() === 0;
    it.skipIf(asRoot)("names the error code of a page that cannot be read", async () => {
      const file = join(config.dataDir, "locked.html");
      writeFileSync(file, PAGE);
      chmodSync(file, 0o000);
      try {
        const expected = `${file} could not be read as a dashboard page: EACCES`;
        await expect(auto("linux").set({ path: "locked.html" })).rejects.toThrow(expected);
        await expect(auto("linux").plan({ path: "locked.html" })).rejects.toThrow(expected);
        expect(calls).toEqual([]);
      } finally {
        chmodSync(file, 0o600);
      }
    });

    it("refuses before the program check", async () => {
      writeFileSync(join(config.dataDir, "odd.html"), "<p>hello</p>");
      const missing = new AutoRefresh(
        config,
        "linux",
        home(),
        exec,
        join(dir, "no-node"),
        NPX_ENTRY,
      );
      await expect(missing.set({ path: "odd.html" })).rejects.toThrow(/not a dashboard page/);
    });

    it("refuses a year card and says so", async () => {
      writeFileSync(join(config.dataDir, "garmin-year-2025.html"), cardFile());
      await expect(auto("linux").set({ path: "garmin-year-2025.html" })).rejects.toThrow(
        `${join(config.dataDir, "garmin-year-2025.html")} is a year card, not a dashboard page: name a page that the training-dashboard prompt made`,
      );
    });

    it("does not take a folder name for a year card", async () => {
      const folder = join(config.dataDir, "is a year card");
      mkdirSync(folder);
      writeFileSync(join(folder, "odd.html"), "<p>hello</p>");
      await expect(auto("linux").set({ path: "is a year card/odd.html" })).rejects.toThrow(
        `${join(folder, "odd.html")} is not a dashboard page (no garmin-data block): name a page that the training-dashboard prompt made`,
      );
    });

    it("keeps the refusal of a page that does not exist", async () => {
      await expect(auto("linux").set({ path: "nope.html" })).rejects.toThrow(
        `${join(config.dataDir, "nope.html")} does not exist: make it first with the training-dashboard prompt`,
      );
    });

    it("accepts a page with the data block", async () => {
      writeFileSync(join(config.dataDir, "mine.html"), PAGE);
      await expect(auto("linux").set({ path: "mine.html" })).resolves.toMatchObject({
        scheduled: true,
      });
    });
  });

  it("plans a schedule with the checks of set, and writes nothing", async () => {
    const main = join(config.dataDir, "garmin-dashboard.html");
    const coach = join(config.dataDir, "coach.html");
    const planned = await auto("linux").plan({ cron: "0 6 * * *" });
    expect(planned).toEqual({
      cron: "0 6 * * *",
      pages: [main],
      next: [expect.stringMatching(/ 06:00$/), expect.any(String), expect.any(String)],
      changed: true,
    });
    expect(existsSync(join(config.dataDir, "auto-refresh.json"))).toBe(false);
    expect(readFileSync(main, "utf8")).toBe(PAGE);
    // the read of the crontab (owner of the job) is the only call
    expect(calls.filter((c) => c.args[0] !== "-l")).toEqual([]);

    await auto("linux").set({ cron: "0 7 * * 1" });
    const before = {
      state: readFileSync(join(config.dataDir, "auto-refresh.json"), "utf8"),
      crontab,
    };
    calls = [];
    const a = auto("linux");
    expect(await a.plan({})).toMatchObject({ cron: "0 7 * * 1", pages: [main], changed: false });
    expect((await a.plan({ cron: " 0 7  * * 1 " })).changed).toBe(false);
    expect((await a.plan({ path: "garmin-dashboard.html" })).changed).toBe(false);
    expect(await a.plan({ path: "coach.html" })).toMatchObject({
      pages: [main, coach],
      changed: true,
    });
    expect(await a.plan({ cron: "0 8 * * 1" })).toMatchObject({ cron: "0 8 * * 1", changed: true });
    expect(readFileSync(join(config.dataDir, "auto-refresh.json"), "utf8")).toBe(before.state);
    expect(crontab).toBe(before.crontab);
    expect(calls.filter((c) => c.args[0] !== "-l")).toEqual([]);
  });

  it.each<[string, () => void, Parameters<AutoRefresh["plan"]>[0], RegExp]>([
    ["no page", () => {}, { path: "nope.html" }, /nope\.html does not exist/],
    ["no key file", () => rmSync(config.apiKeyFile), {}, /^Save the API key in .*api-key first/],
    ["a bad cron", () => {}, { cron: "*/15 * * * *" }, /1 hour apart/],
  ])("plan refuses %s as set does", async (_name, setup, options, error) => {
    setup();
    await expect(auto("linux").plan(options)).rejects.toThrow(error);
    await expect(auto("linux").set(options)).rejects.toThrow(error);
    expect(calls).toEqual([]);
  });

  const INSTALLED_ENTRY = "/usr/local/lib/node_modules/pkg/dist/index.js";
  const MISSING_PROGRAMS: [NodeJS.Platform, string, string][] = [
    ["linux", NPX_ENTRY, "npx"],
    ["linux", INSTALLED_ENTRY, "node"],
    ["win32", NPX_ENTRY, "npx.cmd"],
    ["win32", INSTALLED_ENTRY, "node.exe"],
  ];

  it.each(MISSING_PROGRAMS)(
    "refuses to plan or set a job on %s when %s has no %s next to node",
    async (platform, entry, file) => {
      const bin = nodeBin();
      rmSync(join(bin, file));
      const a = new AutoRefresh(config, platform, home(), exec, bin, entry);
      const message = `${join(bin, file)} does not exist, so the scheduled job could not start: start the server with a Node.js that comes with npm`;
      await expect(a.set({})).rejects.toThrow(message);
      await expect(a.plan({})).rejects.toThrow(message);
      expect(calls).toEqual([]);
      expect(existsSync(join(config.dataDir, "auto-refresh.json"))).toBe(false);
    },
  );

  onPosix("keeps the schedule it had when the program goes", async () => {
    const bin = nodeBin();
    const a = new AutoRefresh(config, "linux", home(), exec, bin, NPX_ENTRY);
    await a.set({ cron: "0 6 * * 1" });
    const before = readFileSync(join(config.dataDir, "auto-refresh.json"), "utf8");
    const crontabBefore = crontab;
    rmSync(join(bin, "npx"));
    await expect(a.set({ cron: "0 9 * * 2" })).rejects.toThrow(/npx does not exist/);
    expect(readFileSync(join(config.dataDir, "auto-refresh.json"), "utf8")).toBe(before);
    expect(crontab).toBe(crontabBefore);
  });

  it("plan refuses a system without a scheduler", async () => {
    await expect(auto("freebsd").plan({})).rejects.toThrow(/macOS, Linux and Windows/);
  });

  onPosix("reports an error of the scheduler, and keeps the schedule it had", async () => {
    const plistFile = join(
      dir,
      "home/Library/LaunchAgents/com.indaco.garmin-personal-mcp.refresh.plist",
    );
    const broken = new AutoRefresh(config, "darwin", join(dir, "home"), failing, nodeBin());
    await expect(broken.set({})).rejects.toThrow(/launchctl failed \(5\): Bootstrap failed/);
    expect(existsSync(join(config.dataDir, "auto-refresh.json"))).toBe(false);
    // no schedule before: the new plist goes too
    expect(existsSync(plistFile)).toBe(false);
    await auto("darwin").set({ cron: "0 6 * * *" });
    vi.mocked(log).mockClear();
    await expect(broken.set({ cron: "0 9 * * *" })).rejects.toThrow(/launchctl failed/);
    expect((await auto("darwin").status()).cron).toBe("0 6 * * *");
    // launchd booted the old job out: the old plist is back, and a failed reload is logged
    expect(readFileSync(plistFile, "utf8")).toContain("<key>Hour</key><integer>6</integer>");
    expect(readFileSync(plistFile, "utf8")).not.toContain("<integer>9</integer>");
    expect(vi.mocked(log)).toHaveBeenCalledWith(
      "WARN",
      "schedule: the old job could not be restored: launchctl failed (5): Bootstrap failed: 5",
    );
  });

  onPosix("loads the old job again after a failed reinstall on macOS", async () => {
    let bootstraps = 0;
    const flaky: Run = async (cmd, args) => {
      calls.push({ cmd, args });
      const fail = args[0] === "bootstrap" && ++bootstraps === 2;
      return { code: fail ? 5 : 0, stdout: "", stderr: fail ? "Bootstrap failed: 5" : "" };
    };
    const a = new AutoRefresh(config, "darwin", join(dir, "home"), flaky, nodeBin(), NPX_ENTRY);
    await a.set({ cron: "0 6 * * *" });
    vi.mocked(log).mockClear();
    await expect(a.set({ cron: "0 9 * * *" })).rejects.toThrow(/launchctl failed/);
    expect(bootstraps).toBe(3);
    expect(vi.mocked(log)).not.toHaveBeenCalled();
    expect(await a.status()).toMatchObject({ cron: "0 6 * * *", installed: true });
  });

  it("writes the next run into each scheduled page as due, and removes it when stopped", async () => {
    const main = join(config.dataDir, "garmin-dashboard.html");
    const coach = join(config.dataDir, "coach.html");
    writeFileSync(main, dashboard({ weeks: 4 }));
    writeFileSync(coach, dashboard({ weeks: 8 }));
    const a = auto("linux");
    await a.set({ cron: "0 7 * * *" });
    await a.set({ path: "coach.html", cron: "0 18 * * *" });
    const due = await a.due(main);
    expect(new Date(due!).getHours()).toBe(18);
    expect(dataOf(main)).toEqual({ weeks: 4, due });
    expect(dataOf(coach)).toEqual({ weeks: 8, due });
    expect(await a.due(join(config.dataDir, "other.html"))).toBeUndefined();

    await a.off("coach.html");
    expect(dataOf(coach)).toEqual({ weeks: 8 });
    expect(dataOf(main)).toEqual({ weeks: 4, due });
    await a.off();
    expect(dataOf(main)).toEqual({ weeks: 4 });
    expect(await a.due(main)).toBeUndefined();
  });

  it("keeps the last run for the status, and a new schedule keeps it too", async () => {
    const a = auto("linux");
    await a.set({});
    expect(await a.status()).not.toHaveProperty("last");
    const last = {
      at: "2026-11-02T06:00:01.000Z",
      failed: [{ path: join(config.dataDir, "a.html"), error: "HTTP 401" }],
    };
    await a.saveRun(last);
    expect((await a.status()).last).toEqual(last);
    await a.set({ cron: "0 6 * * *" });
    expect((await a.status()).last).toEqual(last);
  });

  it("keeps the last success when a later run fails", async () => {
    const a = auto("linux");
    await a.set({});
    expect(await a.status()).not.toHaveProperty("lastOk");
    const bad = [{ path: "a.html", error: "HTTP 401" }];
    await a.saveRun({ at: "2026-11-01T06:00:00.000Z", failed: bad });
    // no run has succeeded yet
    expect(await a.status()).not.toHaveProperty("lastOk");
    // a run with gaps updated every page
    const gaps = [{ path: "a.html", gaps: "days: 2" }];
    await a.saveRun({ at: "2026-11-02T06:00:00.000Z", failed: [], partial: gaps });
    expect((await a.status()).lastOk).toBe("2026-11-02T06:00:00.000Z");
    await a.saveRun({ at: "2026-11-03T06:00:00.000Z", failed: bad });
    await a.saveRun({ at: "2026-11-04T06:00:00.000Z", failed: bad });
    expect((await a.status()).lastOk).toBe("2026-11-02T06:00:00.000Z");
    await a.set({ cron: "0 6 * * *" });
    expect((await a.status()).lastOk).toBe("2026-11-02T06:00:00.000Z");
    await a.saveRun({ at: "2026-11-05T06:00:00.000Z", failed: [] });
    expect((await a.status()).lastOk).toBe("2026-11-05T06:00:00.000Z");
  });

  it("knows the last success of a file from before it was kept", async () => {
    const page = join(config.dataDir, "garmin-dashboard.html");
    const old = (last: object) =>
      writeFileSync(
        join(config.dataDir, "auto-refresh.json"),
        JSON.stringify({ cron: "0 7 * * *", pages: [page], last }),
      );
    const bad = [{ path: page, error: "HTTP 401" }];
    old({ at: "2026-11-02T06:00:00.000Z", failed: [] });
    expect((await auto("linux").status()).lastOk).toBe("2026-11-02T06:00:00.000Z");
    // the first failed run after the upgrade must not lose it
    await auto("linux").saveRun({ at: "2026-11-03T06:00:00.000Z", failed: bad });
    expect((await auto("linux").status()).lastOk).toBe("2026-11-02T06:00:00.000Z");
    old({ at: "2026-11-02T06:00:00.000Z", failed: bad });
    expect(await auto("linux").status()).not.toHaveProperty("lastOk");
  });

  // the job of an older version keeps the other fields as they are, and changes only the last run
  describe("the last success, with an older version of the job", () => {
    it.each([
      ["before the last run", iso(1, 7)],
      ["after the last run, from a clock that was ahead", iso(20, 7)],
    ])("is a successful last run: lastOk is %s", async (_name, old) => {
      state({ lastOk: old, lastOkRun: old, ...ranAt(3, 7) });
      expect(await lastSuccess()).toBe(iso(3, 7));
      await auto("linux").saveRun({ at: iso(4, 7), failed: refused() });
      expect(await lastSuccess()).toBe(iso(3, 7));
    });

    it.each([
      ["the job failed after it", []],
      ["the job succeeded and then failed", [{ at: iso(3, 7), failed: [] }]],
    ])("is unknown when %s: the file does not tell", async (_name, runs) => {
      await auto("linux").set({});
      await auto("linux").saveRun({ at: iso(2, 7), failed: [] });
      for (const last of [...runs, { at: iso(4, 7), failed: refused() }])
        state({ ...stateOf(), last });
      expect((await auto("linux").status()).last!.at).toBe(iso(4, 7));
      expect(await lastSuccess()).toBeUndefined();
      // and it stays unknown after the next failure of this version, until a success
      await auto("linux").saveRun({ at: iso(5, 7), failed: refused() });
      expect(await lastSuccess()).toBeUndefined();
      await auto("linux").saveRun({ at: iso(6, 7), failed: [] });
      await auto("linux").saveRun({ at: iso(7, 7), failed: refused() });
      expect(await lastSuccess()).toBe(iso(6, 7));
    });

    it.each([
      ["no", {}],
      ["another", { lastOkRun: iso(3, 7) }],
      ["a wrong", { lastOkRun: 5 }],
    ])("is unknown after a failure with %s run beside it", async (_name, o) => {
      state({ lastOk: iso(1, 7), last: { at: iso(4, 7), failed: refused() }, ...o });
      expect(await lastSuccess()).toBeUndefined();
    });

    it("is unknown without a last run that can be read", async () => {
      state({ lastOk: iso(1, 7) });
      expect(await lastSuccess()).toBeUndefined();
      state({ lastOk: iso(1, 7), lastOkRun: iso(4, 7), last: { at: iso(4, 7) } });
      expect(await lastSuccess()).toBeUndefined();
    });
  });

  it("does not show the run that the last success was saved with", async () => {
    await auto("linux").set({});
    await auto("linux").saveRun({ at: iso(2, 7), failed: [] });
    expect(await auto("linux").status()).toMatchObject({ lastOk: iso(2, 7) });
    expect(await auto("linux").status()).not.toHaveProperty("lastOkRun");
    // the file has the same success, and a later failure keeps it
    expect(stateOf()).toMatchObject({ lastOk: iso(2, 7), lastOkRun: iso(2, 7) });
    await auto("linux").saveRun({ at: iso(3, 7), failed: refused() });
    expect(stateOf()).toMatchObject({ lastOk: iso(2, 7), lastOkRun: iso(3, 7) });
  });

  it("does not take a success in the future as the last success: the clock was ahead", async () => {
    const a = auto("linux");
    await a.set({});
    const now = new Date();
    const ahead = new Date(now.getTime() + 1).toISOString();
    await a.saveRun({ at: ahead, failed: [] });
    expect(await lastSuccess()).toBeUndefined();
    await a.saveRun({ at: now.toISOString(), failed: refused() });
    expect(await lastSuccess()).toBeUndefined();
    // it stays away when its time has passed
    vi.setSystemTime(now.getTime() + 60_000);
    expect(await lastSuccess()).toBeUndefined();
    // a time that is now is right, and a failure in the future does not hide it
    const right = new Date().toISOString();
    await a.saveRun({ at: right, failed: [] });
    await a.saveRun({ at: iso(30, 7), failed: refused() });
    expect(await lastSuccess()).toBe(right);
    state({
      lastOk: iso(30, 7),
      lastOkRun: iso(20, 7),
      last: { at: iso(20, 7), failed: refused() },
    });
    expect(await lastSuccess()).toBeUndefined();
  });

  const mainPage = () => join(config.dataDir, "garmin-dashboard.html");
  const refused = () => [{ path: mainPage(), error: "HTTP 401" }];
  const lastSuccess = async () => (await auto("linux").status()).lastOk;
  const state = (o: object) =>
    writeFileSync(
      join(config.dataDir, "auto-refresh.json"),
      JSON.stringify({ cron: "0 7 * * *", pages: [], ...o }),
    );

  it.each([
    ["no last run", undefined],
    ["null", null],
    ["a text", "yesterday"],
    ["no time", { failed: [] }],
    ["a time that is not a date", { at: "yesterday", failed: [] }],
    ["a time that only Date.parse reads", { at: "a 5", failed: [] }],
    ["a number as the time", { at: 5, failed: [] }],
    ["a day without a time", { at: "2026-11-02", failed: [] }],
    ["a day that does not exist", { at: "2026-02-30T06:00:00.000Z", failed: [] }],
    ["an hour that does not exist", { at: "2026-11-02T25:00:00.000Z", failed: [] }],
    ["no list of failed pages", { at: "2026-11-02T06:00:00.000Z" }],
    ["a failed page that is null", { at: "2026-11-02T06:00:00.000Z", failed: [null] }],
    [
      "a failed page without an error",
      { at: "2026-11-02T06:00:00.000Z", failed: [{ path: "a.html" }] },
    ],
    ["a failed page without a path", { at: "2026-11-02T06:00:00.000Z", failed: [{ error: "a" }] }],
    ["gaps that are not a list", { at: "2026-11-02T06:00:00.000Z", failed: [], partial: 5 }],
    ["no list of gaps", { at: "2026-11-02T06:00:00.000Z", failed: [], partial: null }],
    ["gaps that are null", { at: "2026-11-02T06:00:00.000Z", failed: [], partial: [null] }],
    [
      "gaps without a text",
      { at: "2026-11-02T06:00:00.000Z", failed: [], partial: [{ path: "a.html" }] },
    ],
  ])("takes a hand-edited last run as unknown: %s", async (_name, last) => {
    state({ last });
    const status = await auto("linux").status();
    expect(status.scheduled).toBe(true);
    expect(status).not.toHaveProperty("last");
    expect(status).not.toHaveProperty("lastOk");
  });

  it.each(["soon", "a 5", "", "2026-02-30T06:00:00.000Z", 5, null, {}])(
    "takes a hand-edited last success of %j as unknown",
    async (lastOk) => {
      const failed = [{ path: mainPage(), error: "HTTP 401" }];
      state({ lastOk, lastOkRun: iso(2, 7), last: { at: iso(2, 7), failed } });
      expect(await auto("linux").status()).not.toHaveProperty("lastOk");
      // a good last run still gives it
      state({ lastOk, ...ranAt(2, 7) });
      expect((await auto("linux").status()).lastOk).toBe(iso(2, 7));
    },
  );

  it("drops a damaged last run and last success when a run fails", async () => {
    state({ last: { at: "yesterday", failed: [] }, lastOk: "soon" });
    const failed = { at: iso(3, 7), failed: [{ path: mainPage(), error: "HTTP 401" }] };
    await auto("linux").saveRun(failed);
    const status = await auto("linux").status();
    expect(status.last).toEqual(failed);
    expect(status).not.toHaveProperty("lastOk");
  });

  it("keeps no run and no last success without a schedule", async () => {
    await auto("linux").saveRun({ at: iso(3, 7), failed: [] });
    expect(existsSync(join(config.dataDir, "auto-refresh.json"))).toBe(false);
    expect(await auto("linux").status()).toEqual({ scheduled: false });
  });

  it.each([[5], ["notes.txt"], ["~"], [null]])(
    "says that the file is damaged when a page is %j",
    async (p) => {
      state({ pages: [mainPage(), p] });
      await expect(auto("linux").status()).rejects.toThrow(/auto-refresh\.json is damaged/);
      expect(await auto("linux").due(mainPage())).toBeUndefined();
    },
  );

  describe("a page that the user typed in the file", () => {
    const far = join(homedir(), "far.html");

    it("is the page that the job updates: in the data folder, ~ is the home folder", async () => {
      state({
        pages: ["coach.html", "~/far.html", "", join(config.dataDir, "sub", "..", "b.html")],
      });
      const pages = ["coach.html", "garmin-dashboard.html", "b.html"].map((f) =>
        join(config.dataDir, f),
      );
      const all = [pages[0], far, pages[1], pages[2]];
      expect(await auto("linux").pages()).toEqual(all);
      expect((await auto("linux").status()).pages).toEqual(all);
      expect(await auto("linux").due(pages[0])).toEqual(expect.any(String));
    });

    it("is in the list once", async () => {
      state({ pages: ["coach.html", join(config.dataDir, "coach.html"), "./coach.html"] });
      expect(await auto("linux").pages()).toEqual([join(config.dataDir, "coach.html")]);
    });

    it("is stopped by its name", async () => {
      state({ pages: ["coach.html", "other.html"] });
      const status = await auto("linux").off("coach.html");
      expect(status.pages).toEqual([join(config.dataDir, "other.html")]);
    });

    it("has the same path in the last run", async () => {
      const last = { at: iso(2, 7) };
      state({
        pages: ["coach.html"],
        last: {
          ...last,
          failed: [{ path: "coach.html", error: "HTTP 401" }],
          partial: [{ path: "~/far.html", gaps: "days: 2" }],
        },
      });
      expect((await auto("linux").status()).last).toEqual({
        ...last,
        failed: [{ path: join(config.dataDir, "coach.html"), error: "HTTP 401" }],
        partial: [{ path: far, gaps: "days: 2" }],
      });
    });
  });

  it.each([
    ["failed", { failed: [{ path: "a.txt", error: "HTTP 401" }] }],
    ["partial", { failed: [], partial: [{ path: "a.txt", gaps: "days: 2" }] }],
  ])("takes a last run with a %s page that is no page as unknown", async (_name, o) => {
    state({ last: { at: iso(2, 7), ...o } });
    const status = await auto("linux").status();
    expect(status.scheduled).toBe(true);
    expect(status).not.toHaveProperty("last");
  });

  async function late(o: object, now: Date) {
    state(o);
    return auto("linux").late(now);
  }

  describe("late", () => {
    it("is not known without a schedule, and not in the status", async () => {
      expect(await auto("linux").late()).toBeUndefined();
      state(ranAt(1, 8));
      expect(await auto("linux").late(nov(2, 12))).toBe(iso(2, 7));
      // the default is the current time
      vi.setSystemTime(nov(3, 12));
      expect(await auto("linux").late()).toBe(iso(3, 7));
      expect(await auto("linux").late(nov(11, 12))).toBe(iso(11, 7));
      expect(await auto("linux").status()).not.toHaveProperty("late");
    });

    it("is a run time without a run, more than 1 hour ago", async () => {
      // the same limit as the note on the page: 60 minutes is not late
      expect(await late(ranAt(10, 8), nov(11, 7, 59))).toBeUndefined();
      expect(await late(ranAt(10, 8), nov(11, 8))).toBeUndefined();
      expect(await late(ranAt(10, 8), nov(11, 8, 1))).toBe(iso(11, 7));
      // the first of two missed times, also when the newer one is a minute ago
      expect(await late(ranAt(10, 8), nov(12, 7, 1))).toBe(iso(11, 7));
    });

    it("is the newest missed run, so a page updated after an older one is late", async () => {
      expect(await late(ranAt(8, 8), nov(11, 12))).toBe(iso(11, 7));
      // the run of the 11th is not 1 hour late yet: the one before it
      expect(await late(ranAt(8, 8), nov(11, 8))).toBe(iso(10, 7));
    });

    it("counts a run at the run time itself, and a failed run", async () => {
      expect(await late(ranAt(11, 7), nov(11, 12))).toBeUndefined();
      const failed = [{ path: "a.html", error: "HTTP 401" }];
      expect(await late({ last: { at: iso(11, 7), failed } }, nov(11, 12))).toBeUndefined();
    });

    it("starts at the later of the last run and the start of the schedule", async () => {
      expect(await late({ ...ranAt(8, 8), since: iso(11, 8) }, nov(11, 12))).toBeUndefined();
      expect(await late({ ...ranAt(8, 8), since: iso(10, 8) }, nov(11, 12))).toBe(iso(11, 7));
      expect(await late({ ...ranAt(10, 8), since: iso(8, 8) }, nov(11, 12))).toBe(iso(11, 7));
      expect(await late({ since: iso(10, 8) }, nov(11, 12))).toBe(iso(11, 7));
    });

    it.each([["yesterday"], ["a 5"], ["2026-02-30T07:00:00.000Z"], [5], [null]])(
      "takes a hand-edited start of %j as unknown",
      async (since) => {
        // 2001 is what Date.parse gives for 5
        expect(await late({ since }, nov(11, 12))).toBe(iso(11, 7));
        expect(await late({ since, ...ranAt(10, 8) }, nov(11, 12))).toBe(iso(11, 7));
        expect(await late({ since, ...ranAt(11, 8) }, nov(11, 12))).toBeUndefined();
      },
    );

    it.each([
      ["last run", ranAt(20, 8)],
      ["start", { since: iso(20, 8) }],
      ["last run and start", { ...ranAt(20, 8), since: iso(20, 8) }],
    ])("ignores a %s in the future: the clock was ahead", async (_name, o) => {
      expect(await late(o, nov(11, 12))).toBe(iso(11, 7));
      expect(await auto("linux").missed(nov(11, 12))).toBe(true);
    });

    it("ignores a start that is not an ISO time", async () => {
      expect(await late({ since: "Nov 11 2026 08:00" }, nov(11, 12))).toBe(iso(11, 7));
    });

    it("uses the other time when one is in the future", async () => {
      expect(await late({ ...ranAt(11, 8), since: iso(20, 8) }, nov(11, 12))).toBeUndefined();
      expect(await auto("linux").missed(nov(11, 12))).toBe(false);
      expect(await late({ ...ranAt(20, 8), since: iso(11, 8) }, nov(11, 12))).toBeUndefined();
      expect(await auto("linux").missed(nov(11, 12))).toBe(false);
    });

    it("takes a last run at this moment as a run, and one a millisecond later not", async () => {
      const now = nov(11, 12);
      const ranIn = (ms: number) => ({
        last: { at: new Date(now.getTime() + ms).toISOString(), failed: [] },
      });
      expect(await late(ranIn(0), now)).toBeUndefined();
      expect(await late(ranIn(1), now)).toBe(iso(11, 7));
    });

    it("is the missed time of the second daily run", async () => {
      const twice = { cron: "0 7,19 * * *", ...ranAt(11, 7) };
      expect(await late(twice, nov(11, 20))).toBeUndefined();
      expect(await late(twice, nov(11, 20, 1))).toBe(iso(11, 19));
    });

    it("is the run before the newest one for hourly runs", async () => {
      const hourly = { cron: "0 * * * *", ...ranAt(11, 7) };
      expect(await late(hourly, nov(11, 9))).toBeUndefined();
      expect(await late(hourly, nov(11, 9, 1))).toBe(iso(11, 8));
      expect(await late(hourly, nov(11, 12, 30))).toBe(iso(11, 11));
    });

    it("says that the file is damaged", async () => {
      state({ pages: "a" });
      await expect(auto("linux").late()).rejects.toThrow(/is damaged/);
    });

    it("takes the last run time for a file without a run and a start", async () => {
      expect(await late({}, nov(11, 12))).toBe(iso(11, 7));
      expect(await late({}, nov(11, 7, 30))).toBe(iso(10, 7));
    });
  });

  onPosix("runs once for a missed run time, and not for a time before the schedule", async () => {
    const a = auto("darwin");
    expect(await a.missed()).toBe(false);
    await a.set({ cron: "0 7 * * *" });
    // set now: no run time has passed since
    expect(await a.missed()).toBe(false);
    const later = new Date(Date.now() + 2 * 86_400_000);
    expect(await a.missed(later)).toBe(true);
    const failed = [{ path: join(config.dataDir, "a.html"), error: "HTTP 401" }];
    await a.saveRun({ at: later.toISOString(), failed });
    // a failed run counts too: the next try is the next run time, not a loop on a broken key
    expect(await a.missed(later)).toBe(false);
    expect((await a.status()).last).toEqual({ at: later.toISOString(), failed });
    // the same cron again keeps the last run and the start
    await a.set({ path: "coach.html" });
    expect(await a.missed(later)).toBe(false);
    expect((await a.status()).last?.at).toBe(later.toISOString());
  });

  it("runs a missed time of a schedule saved before the start time existed", async () => {
    const page = join(config.dataDir, "garmin-dashboard.html");
    const file = join(config.dataDir, "auto-refresh.json");
    writeFileSync(file, JSON.stringify({ cron: "0 7 * * *", pages: [page] }));
    expect(await auto("linux").missed()).toBe(true);
  });

  onPosix("does not catch up a time of a new cron set after the last run", async () => {
    const page = join(config.dataDir, "garmin-dashboard.html");
    writeFileSync(
      join(config.dataDir, "auto-refresh.json"),
      JSON.stringify({
        cron: "0 7 * * *",
        pages: [page],
        since: daysAgo(5),
        last: { at: daysAgo(2), failed: [] },
      }),
    );
    const a = auto("darwin");
    expect(await a.missed()).toBe(true);
    // launchd starts the job as it loads the new cron: it must find nothing to do
    await a.set({ cron: "0 6 * * *" });
    expect(await a.missed()).toBe(false);
  });

  it("counts a run at the run time itself as done, and a run just before it as not", async () => {
    const a = auto("linux");
    await a.set({ cron: "0 7 * * *" });
    const seven = new Date(Date.now() + 3 * 86_400_000);
    seven.setHours(7, 0, 0, 0);
    expect(await a.missed(seven)).toBe(true);
    await a.saveRun({ at: seven.toISOString(), failed: [] });
    expect(await a.missed(seven)).toBe(false);
    await a.saveRun({ at: new Date(seven.getTime() - 1).toISOString(), failed: [] });
    expect(await a.missed(seven)).toBe(true);
  });

  it("saves no run when no page has a schedule", async () => {
    await auto("linux").saveRun({ at: new Date().toISOString(), failed: [] });
    expect(existsSync(join(config.dataDir, "auto-refresh.json"))).toBe(false);
  });
});

it("shows a time in local time, and n/a for a text that is not a time", () => {
  expect(localTime(new Date(2026, 0, 2, 3, 4, 59).toISOString())).toBe("2026-01-02 03:04");
  expect(localTime(new Date(2026, 10, 23, 11, 0).toISOString())).toBe("2026-11-23 11:00");
  for (const v of ["yesterday", "a 5", "5", "", "2026-11-02", "2026-02-30T07:00:00Z", 5, null, {}])
    expect([v, localTime(v)]).toEqual([v, "n/a"]);
  expect(localTime(undefined)).toBe("n/a");
});

it("refreshPages goes on after a page fails", async () => {
  const written: (string | undefined)[] = [];
  const writer = {
    write: async (o: { path?: string }) => {
      written.push(o.path);
      if (o.path === "a.html") throw new Error("gone");
      return { digest: {} } as never;
    },
  };
  const r = await refreshPages(writer, ["a.html", "b.html"]);
  expect(written).toEqual(["a.html", "b.html"]);
  expect(r.failed).toEqual([{ path: "a.html", error: "gone" }]);
  expect(r.lines[0]).toMatch(/failed a\.html: gone$/);
  expect(r.lines[1]).toMatch(/updated b\.html$/);
  expect(r.partial).toEqual([]);
});

it("refreshPages counts a page with gaps as updated, and says what is missing", async () => {
  const writer = {
    write: async (o: { path?: string }) =>
      ({
        digest:
          o.path === "a.html" ? { sync: { failedDays: 2, stoppedEarly: true } } : { sync: {} },
      }) as never,
  };
  const r = await refreshPages(writer, ["a.html", "b.html"]);
  expect(r.failed).toEqual([]);
  expect(r.partial).toEqual([{ path: "a.html", gaps: "days: 2; Garmin stopped answering" }]);
  expect(r.lines[0]).toMatch(/updated a\.html, with gaps: days: 2; Garmin stopped answering$/);
  expect(r.lines[1]).toMatch(/updated b\.html$/);
});

it("refreshPages gives a saved page with an old number the page code of the template", async () => {
  const dir = mkdtempSync(join(tmpdir(), "refresh-pages-"));
  const id = "bbbbbbbbbbbbbbbb";
  const template = `<!doctype html>
<meta name="garmin-template" content="${id}">
<script>
const DATA = /* garmin-data:start */null/* garmin-data:end */;
const LAYOUT = /* garmin-layout:start */null/* garmin-layout:end */;
const WIDGETS = /* garmin-widgets:start */[]/* garmin-widgets:end */;
</script>
`;
  const raw = JSON.stringify({
    start: "2026-08-03",
    end: "2026-10-26",
    weeks: 12,
    activities: [],
    previousActivities: [],
    hrv: [],
    recovery: [],
    sync: { failedDays: 0 },
  });
  const writer = new DashboardWriter(
    async () => raw,
    dir,
    async () => template,
  );
  const file = join(dir, "garmin-dashboard.html");
  await writer.write({ layout: "blank" });
  const layout = readBlock(readFileSync(file, "utf8"), "layout");
  writeFileSync(file, readFileSync(file, "utf8").replace(`content="${id}"`, 'content="15"'));

  const r = await refreshPages(writer, [file]);
  expect(r.failed).toEqual([]);
  const page = readFileSync(file, "utf8");
  expect(pageCode(page)).toEqual({ from: "template", id });
  expect(readBlock(page, "layout")).toEqual(layout);
  expect(existsSync(`${file}.bak`)).toBe(true);
  rmSync(dir, { recursive: true });
});

it("refreshPages carries the gaps of a real write, also with a data item excluded", async () => {
  const dir = mkdtempSync(join(tmpdir(), "refresh-pages-"));
  const template = `<!doctype html>
<meta name="garmin-template" content="bbbbbbbbbbbbbbbb">
<script>
const DATA = /* garmin-data:start */null/* garmin-data:end */;
const LAYOUT = /* garmin-layout:start */null/* garmin-layout:end */;
const WIDGETS = /* garmin-widgets:start */[]/* garmin-widgets:end */;
window.GARMIN_SETTINGS = /* garmin-settings:start */null/* garmin-settings:end */;
</script>
`;
  let failedDays = 2;
  const writer = new DashboardWriter(
    async () =>
      JSON.stringify({
        start: "2026-08-03",
        end: "2026-10-26",
        weeks: 12,
        activities: [],
        previousActivities: [],
        hrv: [],
        recovery: [],
        sync: { failedDays },
      }),
    dir,
    async () => template,
  );
  const file = join(dir, "garmin-dashboard.html");
  await writer.write({ layout: "blank" });

  const r = await refreshPages(writer, [file]);
  expect(r.failed).toEqual([]);
  expect(r.partial).toEqual([{ path: file, gaps: "days: 2" }]);
  expect(r.lines[0]).toMatch(/updated .*garmin-dashboard\.html, with gaps: days: 2$/);

  await writer.write({ settings: { exclude: ["recovery"] } });
  expect((await refreshPages(writer, [file])).partial).toEqual([{ path: file, gaps: "days: 2" }]);

  failedDays = 0;
  expect((await refreshPages(writer, [file])).partial).toEqual([]);
  rmSync(dir, { recursive: true });
});

it("refreshPages saves the new preset widgets and the record of an edited board", async () => {
  const dir = mkdtempSync(join(tmpdir(), "refresh-pages-"));
  const template = `<!doctype html>
<meta name="garmin-template" content="bbbbbbbbbbbbbbbb">
<script>
const DATA = /* garmin-data:start */null/* garmin-data:end */;
const LAYOUT = /* garmin-layout:start */null/* garmin-layout:end */;
const WIDGETS = /* garmin-widgets:start */[]/* garmin-widgets:end */;
</script>
`;
  const raw = JSON.stringify({
    start: "2026-08-03",
    end: "2026-10-26",
    weeks: 12,
    activities: [],
    previousActivities: [],
    hrv: [],
    recovery: [],
    sync: { failedDays: 0 },
  });
  const writer = new DashboardWriter(
    async () => raw,
    dir,
    async () => template,
  );
  const file = join(dir, "garmin-dashboard.html");
  await writer.write({});
  const board = preset("running").filter((i) => i.widget !== "longRuns");
  writeFileSync(
    file,
    writeBlock(readFileSync(file, "utf8"), "layout", {
      rev: "r1",
      base: "preset",
      boards: { running: board },
      seen: { running: board.map((i) => i.widget) },
    }),
  );

  expect((await refreshPages(writer, [file])).failed).toEqual([]);
  const layout = readBlock(readFileSync(file, "utf8"), "layout") as {
    rev: string;
    boards: { running: { widget: string }[] };
    seen: { running: string[] };
  };
  expect(layout.rev).toBe("r1");
  expect(layout.boards.running.map((i) => i.widget)).toContain("longRuns");
  expect(layout.seen.running).toContain("longRuns");
  rmSync(dir, { recursive: true });
});

const recordTemplate = (id: string) => `<!doctype html>
<meta name="garmin-template" content="${id}">
<script>
const DATA = /* garmin-data:start */null/* garmin-data:end */;
const LAYOUT = /* garmin-layout:start */null/* garmin-layout:end */;
const WIDGETS = /* garmin-widgets:start */[]/* garmin-widgets:end */;
const R = /* garmin-refresh:start */null/* garmin-refresh:end */;
</script>
`;

it("refreshPages saves the refresh record of an upgraded page", async () => {
  const dir = mkdtempSync(join(tmpdir(), "refresh-pages-"));
  const raw = JSON.stringify({
    start: "2026-08-03",
    end: "2026-10-26",
    weeks: 12,
    activities: [],
    previousActivities: [],
    hrv: [],
    recovery: [],
    sync: { failedDays: 0 },
  });
  let id = "aaaaaaaaaaaaaaaa";
  const writer = new DashboardWriter(
    async () => raw,
    dir,
    async () => recordTemplate(id),
  );
  const file = join(dir, "garmin-dashboard.html");
  await writer.write({});
  id = "bbbbbbbbbbbbbbbb";

  expect((await refreshPages(writer, [file])).failed).toEqual([]);
  expect(readBlock(readFileSync(file, "utf8"), "refresh")).toMatchObject({
    code: id,
    widgets: {},
  });
  rmSync(dir, { recursive: true });
});

// more than a pipe holds, so the write is still open when the command ends
const UNREAD = "x".repeat(4 * 1024 * 1024);

describe("run", () => {
  it("passes the input and gives the exit code, stdout and stderr, without a shell", async () => {
    const code =
      "process.stdin.pipe(process.stdout); process.stderr.write('e'); process.exitCode = 3";
    expect(await run(process.execPath, ["-e", code], "in $HOME")).toEqual({
      code: 3,
      stdout: "in $HOME",
      stderr: "e",
    });
    expect((await run(process.execPath, ["-e", ""])).code).toBe(0);
    // a process killed by a signal has no exit code: it counts as a failure
    expect((await run(process.execPath, ["-e", "process.kill(process.pid, 'SIGTERM')"])).code).toBe(
      1,
    );
  });

  // without the error handler of run these end in "Unhandled Errors: write EPIPE", which fails the run
  it("gives the exit code and the output of a command that exits before it reads the input", async () => {
    const code = "process.stdout.write('o'); process.stderr.write('e'); process.exitCode = 3";
    expect(await run(process.execPath, ["-e", code], UNREAD)).toEqual({
      code: 3,
      stdout: "o",
      stderr: "e",
    });
  });

  it("gives the exit code of a command that reads a part of the input and exits", async () => {
    const code = "process.stdin.once('data', () => process.exit(5))";
    expect((await run(process.execPath, ["-e", code], UNREAD)).code).toBe(5);
  });

  it("waits for a command that closes its input and goes on", async () => {
    const code =
      "process.stdin.destroy(); setTimeout(() => { process.stdout.write('late'); process.exitCode = 4 }, 300)";
    expect(await run(process.execPath, ["-e", code], UNREAD)).toEqual({
      code: 4,
      stdout: "late",
      stderr: "",
    });
  });

  it("counts a command killed by a signal before it reads the input as a failure", async () => {
    const code = "process.kill(process.pid, 'SIGTERM')";
    expect((await run(process.execPath, ["-e", code], UNREAD)).code).toBe(1);
  });

  it("rejects a command that does not exist, also with an input", async () => {
    await expect(run("garmin-no-such-command", [], "input")).rejects.toThrow(/ENOENT/);
  });

  it("rejects a command that does not exist", async () => {
    await expect(run("garmin-no-such-command", [])).rejects.toThrow(/ENOENT/);
  });
});

// Windows can look for a bare name in the current folder first: another program could take its place
describe("systemCommand", () => {
  it("gives the full path of a Windows command", () => {
    expect(systemCommand("schtasks", "win32", "D:\\Win")).toBe("D:\\Win\\System32\\schtasks.exe");
    for (const root of [undefined, ""]) {
      expect(systemCommand("icacls", "win32", root)).toBe("C:\\Windows\\System32\\icacls.exe");
    }
  });

  it("keeps a full path, and a command of macOS or Linux", () => {
    const node = "C:\\Program Files\\nodejs\\node.exe";
    expect(systemCommand(node, "win32", "C:\\Windows")).toBe(node);
    expect(systemCommand("crontab", "linux", undefined)).toBe("crontab");
    expect(systemCommand("launchctl", "darwin", undefined)).toBe("launchctl");
  });

  it.runIf(process.platform === "win32")(
    "starts the two commands that the server uses",
    async () => {
      for (const cmd of ["icacls", "schtasks"]) expect((await run(cmd, ["/?"])).code).toBe(0);
    },
  );
});

it("realEntry gives the real path of the script, or nothing", () => {
  const d = mkdtempSync(join(tmpdir(), "entry-"));
  writeFileSync(join(d, "index.js"), "");
  expect(realEntry(join(d, "index.js"))).toMatch(/[/\\]index\.js$/);
  expect(realEntry(join(d, "missing.js"))).toBe("");
  expect(realEntry(undefined)).toBe("");
});

// each form gets the next answer; the getters are read once per form
const inOrder = (...given: Answer[]): Answer => {
  let form = -1;
  return {
    get action() {
      form += 1;
      return given[form].action;
    },
    get content() {
      return given[form].content;
    },
  };
};

describe("scheduleDashboardRefresh", () => {
  const status: Status = { scheduled: true, cron: "0 7 * * *", pages: ["p"] };
  const planned: Plan = {
    cron: "0 18 * * 1,4",
    pages: ["/data/coach.html"],
    next: ["2026-11-23 18:00", "2026-11-26 18:00", "2026-11-30 18:00"],
    changed: true,
  };
  const fake = {
    status: vi.fn(async () => status),
    set: vi.fn(async () => status),
    off: vi.fn(async (): Promise<Status> => ({ scheduled: false })),
    plan: vi.fn(async (): Promise<Plan> => planned),
  };

  async function call(args: Record<string, unknown>): Promise<unknown> {
    const server = new McpServer({ name: "t", version: "1" });
    registerSchedule(server, fake as unknown as AutoRefresh);
    const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: "t", version: "1" });
    await server.connect(serverEnd);
    await client.connect(clientEnd);
    const r = await client.callTool({ name: "scheduleDashboardRefresh", arguments: args });
    return JSON.parse((r.content as { text: string }[])[0].text);
  }

  it("reads without arguments, sets with a cron or a page, and stops with off", async () => {
    expect(await call({})).toEqual(status);
    expect(fake.status).toHaveBeenCalledOnce();
    await call({ cron: "0 18 * * 1,4" });
    expect(fake.set).toHaveBeenLastCalledWith({ cron: "0 18 * * 1,4", path: undefined });
    await call({ path: "coach.html" });
    expect(fake.set).toHaveBeenLastCalledWith({ cron: undefined, path: "coach.html" });
    expect(await call({ off: true, path: "coach.html" })).toEqual({ scheduled: false });
    expect(fake.off).toHaveBeenCalledWith("coach.html");
  });

  describe.each<Era>(["2025", "2026-07-28"])("asks the user first, on the %s era", (era) => {
    beforeEach(() => vi.clearAllMocks());
    afterEach(closeAll);

    async function ask(args: Record<string, unknown>, answer: Answer | undefined) {
      const { client, asked } = await connect(era, answer, (server) =>
        registerSchedule(server, fake as unknown as AutoRefresh),
      );
      const r = await client.callTool({ name: "scheduleDashboardRefresh", arguments: args });
      const text = (r.content as { text: string }[])[0]?.text ?? "";
      return { reply: r.isError ? text : JSON.parse(text), isError: r.isError, asked };
    }
    const yes: Answer = { action: "accept", content: { confirm: true } };

    it("shows the cron, the pages and the next runs, and sets the schedule on yes", async () => {
      const { reply, asked } = await ask({ cron: "0 18 * * 1,4", path: "coach.html" }, yes);
      expect(asked).toEqual([
        expect.objectContaining({
          message:
            'Automatic refresh "0 18 * * 1,4" for /data/coach.html. Next runs: 2026-11-23 18:00, 2026-11-26 18:00, 2026-11-30 18:00. Confirm?',
        }),
      ]);
      expect(fake.plan).toHaveBeenCalledWith({ cron: "0 18 * * 1,4", path: "coach.html" });
      expect(fake.set).toHaveBeenCalledOnce();
      expect(fake.set).toHaveBeenCalledWith({ cron: "0 18 * * 1,4", path: "coach.html" });
      expect(reply).toEqual(status);
    });

    it("writes nothing on no, and says that the user declined", async () => {
      const { reply, asked } = await ask({ cron: "0 18 * * 1,4" }, { action: "decline" });
      expect(asked).toHaveLength(1);
      expect(fake.set).not.toHaveBeenCalled();
      expect(reply).toEqual({ ...status, declined: true });
    });

    const no: Answer = { action: "decline" };

    describe("when the plan changes between the question and the answer", () => {
      const other = { ...planned, cron: "0 6 * * *" };
      const morePages = { ...planned, pages: ["/data/coach.html", "/data/two.html"] };

      // the SDK calls the handler again with the yes: a yes must only install the plan the user saw
      it.each([
        ["the cron", other],
        ["the pages", morePages],
      ])(
        "asks again when %s changes, and a no to the new plan installs nothing",
        async (_what, changed) => {
          fake.plan
            .mockResolvedValueOnce(planned)
            .mockResolvedValueOnce(changed)
            .mockResolvedValueOnce(changed);
          const { reply, asked } = await ask({ cron: "0 18 * * 1,4" }, inOrder(yes, no));
          expect(asked).toHaveLength(2);
          expect(asked[1]).toEqual(
            expect.objectContaining({
              message: expect.stringContaining(
                `"${changed.cron}" for ${changed.pages.join(", ")}.`,
              ),
            }),
          );
          expect(fake.set).not.toHaveBeenCalled();
          expect(reply).toEqual({ ...status, declined: true });
        },
      );

      it("sets the schedule after a yes to the new plan", async () => {
        fake.plan
          .mockResolvedValueOnce(planned)
          .mockResolvedValueOnce(other)
          .mockResolvedValueOnce(other);
        const { asked } = await ask({ cron: "0 18 * * 1,4" }, inOrder(yes, yes));
        expect(asked).toHaveLength(2);
        expect(fake.set).toHaveBeenCalledOnce();
      });
    });

    // the times move with the clock: they are not what the user approves
    it("keeps the yes when only the next runs moved", async () => {
      fake.plan.mockResolvedValueOnce(planned).mockResolvedValueOnce({
        ...planned,
        next: ["2026-11-26 18:00", "2026-11-30 18:00", "2026-12-03 18:00"],
      });
      const { reply, asked } = await ask({ cron: "0 18 * * 1,4" }, inOrder(yes, no));
      expect(asked).toHaveLength(1);
      expect(fake.set).toHaveBeenCalledOnce();
      expect(reply).toEqual(status);
    });

    it("gives the refusal of the plan without a question", async () => {
      fake.plan.mockRejectedValueOnce(new Error("Cron needs 5 fields"));
      const { reply, isError, asked } = await ask({ cron: "0 7" }, yes);
      expect({ reply, isError, asked }).toEqual({
        reply: "Cron needs 5 fields",
        isError: true,
        asked: [],
      });
      expect(fake.set).not.toHaveBeenCalled();
    });

    it("does not ask when the schedule does not change, or when the client cannot ask", async () => {
      fake.plan.mockResolvedValueOnce({ ...planned, changed: false });
      expect((await ask({ path: "coach.html" }, yes)).asked).toEqual([]);
      expect((await ask({ path: "coach.html" }, undefined)).reply).toEqual(status);
      expect(fake.set).toHaveBeenCalledTimes(2);
    });

    it("does not ask to read or to stop", async () => {
      expect((await ask({}, yes)).asked).toEqual([]);
      expect((await ask({ off: true }, yes)).asked).toEqual([]);
      expect(fake.plan).not.toHaveBeenCalled();
    });
  });
});
