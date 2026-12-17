import { spawn } from "node:child_process";
import { existsSync, realpathSync, statSync } from "node:fs";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve, win32 } from "node:path";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { name } from "../package.json";
import { isLate } from "./analytics/calc";
import type { Config } from "./config";
import { confirm } from "./confirm";
import {
  type DashboardWriter,
  isDay,
  localTarget,
  pageTarget,
  patchDue,
  readExisting,
  YearCardError,
} from "./dashboard-page";
import { syncGaps } from "./digest";
import { LOG_DIR, log } from "./log";
import { MODEL_ONLY, writeAtomically } from "./tools";

/**
 * The automatic refresh of dashboard pages: one job in the scheduler of the operating system (launchd,
 * cron or Task Scheduler) runs `refresh --auto`, which updates the pages listed in
 * `<data-dir>/auto-refresh.json`. Nothing is installed until the user asks.
 */

export const DAYS = [
  "sunday",
  "monday",
  "tuesday",
  "wednesday",
  "thursday",
  "friday",
  "saturday",
] as const;
const MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];
/** Garmin gets about 7 requests per refresh: two runs must be at least this far apart. */
const MIN_GAP_MINUTES = 60;

/** A 5-field cron expression in local time, read into its values. */
export interface Cron {
  text: string;
  /** The run times of a day, as minutes after midnight, sorted. */
  times: number[];
  /** Days of the month, months (1-12) and weekdays (0 = Sunday); undefined = every. */
  days?: number[];
  months?: number[];
  weekdays?: number[];
}

export interface Status {
  scheduled: boolean;
  cron?: string;
  /** The next runs, local time. */
  next?: string[];
  pages?: string[];
  scheduler?: string;
  /**
   * False when the job is no longer in the system scheduler, or its node or server file is gone (set
   * the schedule again).
   */
  installed?: boolean;
  /** The data folder that the installed job updates, when it is not this one (only one job exists for each user). */
  otherFolder?: string;
  log?: string;
  /** The last run of `refresh --auto`, and the pages it could not update. */
  last?: LastRun;
  /** The last run that updated every page, as an ISO time. Unknown after a failed run of an older version. */
  lastOk?: string;
}

export interface LastRun {
  at: string;
  failed: { path: string; error: string }[];
  /** Pages that were written with gaps (data that Garmin did not give). */
  partial?: { path: string; gaps: string }[];
}

interface State {
  cron: string;
  pages: string[];
  /** When the schedule was set: a run time before it is not missed. */
  since?: string;
  last?: LastRun;
  /** Kept beside `last`: a failed run replaces `last`. */
  lastOk?: string;
  /** The time of the last run that `lastOk` was saved with: the job of an older version saves only `last`. */
  lastOkRun?: string;
  /** What the job starts: status checks that it still exists. */
  job?: { program: string; entry?: string };
}

export type Run = (
  cmd: string,
  args: string[],
  input?: string,
) => Promise<{ code: number; stdout: string; stderr: string }>;

/** The full path of a Windows command given by name: a program with the same name in another folder must not run. */
export const systemCommand = (
  cmd: string,
  platform: NodeJS.Platform = process.platform,
  root = process.env.SystemRoot,
): string =>
  platform === "win32" && !win32.isAbsolute(cmd)
    ? win32.join(root || "C:\\Windows", "System32", `${cmd}.exe`)
    : cmd;

/** Runs a command without a shell; its output never reaches our stdout. */
export const run: Run = (cmd, args, input) =>
  new Promise((ok, fail) => {
    const p = spawn(systemCommand(cmd), args, { stdio: "pipe" });
    let stdout = "";
    let stderr = "";
    p.stdout.on("data", (d) => (stdout += d));
    p.stderr.on("data", (d) => (stderr += d));
    p.on("error", fail);
    p.on("close", (code) => ok({ code: code ?? 1, stdout, stderr }));
    // a command can exit before it reads the input (EPIPE): its exit code tells the result
    p.stdin.on("error", () => {});
    p.stdin.end(input ?? "");
  });

const STATE_FILE = "auto-refresh.json";
const DEFAULT_CRON = "0 7 * * *";
const LABEL = "com.indaco.garmin-personal-mcp.refresh";
const TASK = "garmin-personal-mcp refresh";
const MARK = "# garmin-personal-mcp refresh";
const FIELDS = [
  ["minute", 0, 59],
  ["hour", 0, 23],
  ["day of month", 1, 31],
  ["month", 1, 12],
  ["weekday", 0, 7],
] as const;

/** One cron field: *, n, a-b, with an optional /step, separated by commas. */
function field(text: string, [label, min, max]: (typeof FIELDS)[number]): number[] {
  const values = new Set<number>();
  for (const part of text.split(",")) {
    const m = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
    const from = m?.[2] === undefined ? min : Number(m[2]);
    const to = m?.[3] !== undefined ? Number(m[3]) : m?.[2] === undefined || m[4] ? max : from;
    const step = m?.[4] === undefined ? 1 : Number(m[4]);
    if (!m || from < min || to > max || from > to || step < 1) {
      throw new Error(`Cron ${label}: "${part}" is not ${min}-${max}, a list, a range or a /step`);
    }
    for (let v = from; v <= to; v += step) values.add(label === "weekday" && v === 7 ? 0 : v);
  }
  return [...values].toSorted((a, b) => a - b);
}

/** Reads and checks a cron expression: numbers only, and at least an hour between two runs. */
export function parseCron(text: string): Cron {
  const parts = text.trim().split(/\s+/);
  if (parts.length !== 5) {
    throw new Error(
      `Cron: 5 fields, minute hour day-of-month month weekday (0 = Sunday), e.g. "0 7 * * 1"`,
    );
  }
  const [minutes, hours, days, months, weekdays] = parts.map((p, i) => field(p, FIELDS[i]));
  const times = hours.flatMap((h) => minutes.map((m) => h * 60 + m)).toSorted((a, b) => a - b);
  // the gap before each time; the first one is from the last time of the day before
  const gaps = times.map((t, i) => (i === 0 ? t + 24 * 60 : t) - times[(i || times.length) - 1]);
  if (times.length > 1 && Math.min(...gaps) < MIN_GAP_MINUTES) {
    throw new Error("Cron: the runs must be at least 1 hour apart");
  }
  // a field that covers every value (*, */1, 1-31) is every; field() gives sorted values, 7 as 0
  const someDays = days.length < 31;
  const someWeekdays = weekdays.length < 7;
  // cron: when a day field starts with *, both day fields must match, which launchd and Task
  // Scheduler cannot say; otherwise either one runs, so one that covers every day makes every day
  const star = parts[2].startsWith("*") || parts[4].startsWith("*");
  if (star && someDays && someWeekdays) {
    throw new Error(
      "Cron: with a day of month and a weekday, write both as numbers or lists, without *",
    );
  }
  const restricts = star || (someDays && someWeekdays);
  const cron: Cron = {
    text: parts.join(" "),
    times,
    ...(someDays && restricts ? { days } : {}),
    ...(months.length < 12 ? { months } : {}),
    ...(someWeekdays && restricts ? { weekdays } : {}),
  };
  if (nextRuns(cron, new Date(), 1).length === 0) throw new Error("Cron: this date never comes");
  return cron;
}

/** The CLI forms: daily [HH:MM], weekdays [HH:MM], weekly <day> [HH:MM], or a cron expression. */
export function cronOf(words: string[]): string {
  if (words.length === 1 && words[0].trim().includes(" ")) return words[0];
  const [kind, ...rest] = words.map((w) => w.toLowerCase());
  const day =
    kind === "weekly" && rest[0] && !rest[0].includes(":")
      ? DAYS.indexOf(rest.shift() as (typeof DAYS)[number])
      : 1;
  const m = /^([01]?\d|2[0-3]):([0-5]\d)$/.exec(rest[0] ?? "07:00");
  const weekday = { daily: "*", weekdays: "1-5", weekly: String(day) }[kind ?? ""];
  if (!weekday || !m || rest.length > 1 || day < 0) {
    throw new Error(
      'Schedule: daily [HH:MM], weekdays [HH:MM], weekly <day> [HH:MM] or a cron expression in quotes, e.g. "0 7 * * 1"',
    );
  }
  return `${Number(m[2])} ${Number(m[1])} * * ${weekday}`;
}

/** Whether the job runs on that day. */
function runsOn(c: Cron, d: Date): boolean {
  if (c.months && !c.months.includes(d.getMonth() + 1)) return false;
  if (c.days && c.weekdays) return c.days.includes(d.getDate()) || c.weekdays.includes(d.getDay());
  if (c.days) return c.days.includes(d.getDate());
  return c.weekdays?.includes(d.getDay()) ?? true;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** The run times after `from`, in order; none when the date never comes. */
function* runDates(c: Cron, from: Date): Generator<Date> {
  // 8 years: a 29 February runs at least once in that time
  for (let i = 0; i < 366 * 8; i++) {
    const d = new Date(from.getFullYear(), from.getMonth(), from.getDate() + i);
    if (!runsOn(c, d)) continue;
    for (const t of c.times) {
      const at = new Date(d.getFullYear(), d.getMonth(), d.getDate(), Math.floor(t / 60), t % 60);
      if (at > from) yield at;
    }
  }
}

/** The last run time at or before `now`; undefined when there is none in 8 years. */
export function lastRunTime(c: Cron, now: Date): Date | undefined {
  for (let i = 0; i < 366 * 8; i++) {
    const d = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
    if (!runsOn(c, d)) continue;
    for (const t of c.times.toReversed()) {
      const at = new Date(d.getFullYear(), d.getMonth(), d.getDate(), Math.floor(t / 60), t % 60);
      if (at <= now) return at;
    }
  }
  return undefined;
}

/** The next `count` runs after `from`, as local "YYYY-MM-DD HH:MM"; empty when the date never comes. */
export function nextRuns(c: Cron, from: Date, count: number): string[] {
  const runs: string[] = [];
  for (const at of runDates(c, from)) {
    if (runs.length === count) break;
    runs.push(local(at));
  }
  return runs;
}

const local = (at: Date): string =>
  `${at.getFullYear()}-${pad(at.getMonth() + 1)}-${pad(at.getDate())} ${pad(at.getHours())}:${pad(at.getMinutes())}`;

/** A saved ISO time. Date.parse alone also takes "a 5", and turns 2026-02-30 into March 2. */
export const isTime = (v: unknown): v is string =>
  typeof v === "string" &&
  isDay(v.split("T")[0]) &&
  v.includes("T") &&
  !Number.isNaN(Date.parse(v));

/** A saved ISO time as local "YYYY-MM-DD HH:MM"; n/a when it is not a time. */
export function localTime(iso: unknown): string {
  return isTime(iso) ? local(new Date(iso)) : "n/a";
}

/** A list of `{path, [key]}` texts, as the last run keeps them. */
const isPageList = (list: unknown, key: string): boolean =>
  Array.isArray(list) &&
  list.every((e) => typeof e?.path === "string" && typeof e[key] === "string");

/** The last run of a state file, which a user can edit; undefined when a part of it is not right. */
function lastRunOf(v: unknown, dataDir: string): LastRun | undefined {
  const saved = v as Partial<LastRun> | null | undefined;
  if (
    !isTime(saved?.at) ||
    !isPageList(saved.failed, "error") ||
    (saved.partial !== undefined && !isPageList(saved.partial, "gaps"))
  ) {
    return undefined;
  }
  const { at, failed, partial } = saved as LastRun;
  const inPlace = <T extends { path: string }>(e: T): T => ({
    ...e,
    path: pageTarget(dataDir, e.path),
  });
  try {
    return {
      at,
      failed: failed.map(inPlace),
      ...(partial ? { partial: partial.map(inPlace) } : {}),
    };
  } catch {
    // a path that is no page
    return undefined;
  }
}

/**
 * The last success of a state file; undefined when it is not known. After a failed run of an older
 * version it is not: a success before that run is not in the file. A time in the future comes from a
 * clock that was ahead.
 */
function lastOkOf(state: Partial<State>, last: LastRun | undefined): string | undefined {
  if (!last) return undefined;
  const saved = state.lastOkRun === last.at ? state.lastOk : undefined;
  const at = last.failed.length === 0 ? last.at : saved;
  return isTime(at) && Date.parse(at) <= Date.now() ? at : undefined;
}

/** The pages of a state file as the job updates them; undefined when one of them is no page. */
function pagesOf(v: unknown, dataDir: string): string[] | undefined {
  if (!Array.isArray(v) || !v.every((p) => typeof p === "string")) return undefined;
  try {
    return [...new Set(v.map((p) => pageTarget(dataDir, p)))];
  } catch {
    return undefined;
  }
}

/** The next run of the cron as an ISO time, for the page's `due`; undefined when it never runs. */
function dueOf(cron: string): string | undefined {
  const [at] = runDates(parseCron(cron), new Date());
  return at?.toISOString();
}

/** What the job runs, with the environment it needs. */
export interface Job {
  program: string;
  args: string[];
  env: Record<string, string>;
  log: string;
}

const xml = (s: string) =>
  s.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");

/** launchd has no cron syntax: each run time is a dict, and a run matches any dict of the array. */
function calendar(c: Cron): Record<string, number>[] {
  const months = c.months ?? [undefined];
  const days: Record<string, number>[] =
    c.days || c.weekdays
      ? [
          ...(c.days ?? []).map((d) => ({ Day: d })),
          ...(c.weekdays ?? []).map((w) => ({ Weekday: w })),
        ]
      : [{}];
  return c.times.flatMap((t) =>
    months.flatMap((m) =>
      days.map((d) => ({
        ...(m === undefined ? {} : { Month: m }),
        ...d,
        Hour: Math.floor(t / 60),
        Minute: t % 60,
      })),
    ),
  );
}

export function plist(job: Job, c: Cron): string {
  const when = calendar(c).map(
    (e) =>
      `    <dict>${Object.entries(e)
        .map(([k, v]) => `<key>${k}</key><integer>${v}</integer>`)
        .join("")}</dict>`,
  );
  const strings = (xs: string[]) => xs.map((x) => `    <string>${xml(x)}</string>`).join("\n");
  const env = Object.entries(job.env)
    .map(([k, v]) => `    <key>${k}</key><string>${xml(v)}</string>`)
    .join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LABEL}</string>
  <key>ProgramArguments</key>
  <array>
${strings([job.program, ...job.args])}
  </array>
  <key>EnvironmentVariables</key>
  <dict>
${env}
  </dict>
  <key>RunAtLoad</key><true/>
  <key>StartCalendarInterval</key>
  <array>
${when.join("\n")}
  </array>
  <key>StandardOutPath</key><string>${xml(job.log)}</string>
  <key>StandardErrorPath</key><string>${xml(job.log)}</string>
</dict>
</plist>
`;
}

const sh = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`;

/**
 * The crontab line; % is a newline for cron, so it is escaped. The command starts with `mkdir -p`
 * for the log folder: without it the shell cannot open the log and does not run the command.
 */
export function cronLine(job: Job, c: Cron): string {
  const env = Object.entries(job.env).map(([k, v]) => `${k}=${sh(v)}`);
  const body = [...env, sh(job.program), ...job.args.map(sh), ">>", sh(job.log), "2>&1"].join(" ");
  const command = `mkdir -p ${sh(dirname(job.log))}; ${body}`;
  return `${c.text} ${command.replaceAll("%", "\\%")} ${MARK}`;
}

/** Our crontab line: active (not commented out) and ending with the mark. */
const isOurs = (l: string) => !l.trimStart().startsWith("#") && l.trimEnd().endsWith(MARK);

/** The crontab with our line replaced (or removed when `line` is undefined); other lines stay. */
export function withCronLine(crontab: string, line: string | undefined): string {
  const kept = crontab.split("\n").filter((l) => l.trim() !== "" && !isOurs(l));
  return [...kept, ...(line ? [line] : [])].map((l) => `${l}\n`).join("");
}

/** A folder that a job names: unknown (undefined) when it is missing or not absolute. */
const absolute = (v: string | undefined) => (v !== undefined && isAbsolute(v) ? v : undefined);

/** The data folder in the plist of the job. */
export function plistOwner(text: string): string | undefined {
  const v = /<key>GARMIN_DATA_DIR<\/key><string>([^<]*)<\/string>/.exec(text)?.[1];
  return absolute(v?.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&amp;", "&"));
}

/** The data folder in our active crontab line. */
export function cronOwner(crontab: string): string | undefined {
  const line = crontab.split("\n").find(isOurs);
  const v = /GARMIN_DATA_DIR='((?:[^']|'\\'')*)'/.exec(line ?? "")?.[1];
  return absolute(v?.replaceAll("\\%", "%").replaceAll("'\\''", "'"));
}

/** The data folder in the Windows script of the job. */
export function scriptOwner(text: string): string | undefined {
  const v = /^set "GARMIN_DATA_DIR=([^\r\n]*)"\r?$/m.exec(text)?.[1];
  return absolute(v?.replaceAll("%%", "%"));
}

/** The script that the task runs: the <Command> of `schtasks /Query /XML`; undefined without one. */
export function taskCommand(text: string): string | undefined {
  const v = /<Command>([^<]*)<\/Command>/.exec(text)?.[1]?.trim();
  if (!v) return undefined;
  const plain = v
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&quot;", '"')
    .replaceAll("&apos;", "'")
    .replaceAll("&amp;", "&");
  // the Task Scheduler window saves a path with a space inside one pair of quotes
  const bare =
    plain.length > 1 && plain.startsWith('"') && plain.endsWith('"') ? plain.slice(1, -1) : plain;
  return bare || undefined;
}

/** A value in a batch file: % starts a variable, so a literal % is %%. */
const bat = (s: string) => s.replaceAll("%", "%%");

/**
 * The .cmd file the Windows task runs. cmd.exe reads a batch file in the OEM code page: chcp 65001
 * makes it read the next lines as UTF-8, for a user folder such as C:\Users\José. No `call`: it
 * expands % a second time; npx.cmd is the last line, so it does not need to come back.
 */
export function windowsScript(job: Job): string {
  const env = Object.entries(job.env).map(([k, v]) =>
    k === "PATH" ? `set "PATH=${bat(v)};%PATH%"` : `set "${k}=${bat(v)}"`,
  );
  const command = [job.program, ...job.args].map((a) => `"${bat(a)}"`).join(" ");
  const folder = bat(win32.dirname(job.log));
  return [
    "@echo off",
    "chcp 65001 >nul",
    ...env,
    `if not exist "${folder}" mkdir "${folder}"`,
    `${command} >> "${bat(job.log)}" 2>&1`,
    "",
  ].join("\r\n");
}

const tags = (names: string[]) => names.map((n) => `<${n} />`).join("");

/**
 * The Task Scheduler task: schtasks /SC cannot say most cron schedules, so each run time is a calendar
 * trigger. StartWhenAvailable runs a time that the computer missed, as launchd does.
 */
export function taskXml(script: string, c: Cron): string {
  const months = `<Months>${tags((c.months ?? MONTHS.map((_, i) => i + 1)).map((m) => MONTHS[m - 1]))}</Months>`;
  const weekdays = c.weekdays
    ? `<DaysOfWeek>${tags(c.weekdays.map((w) => DAYS[w][0].toUpperCase() + DAYS[w].slice(1)))}</DaysOfWeek>`
    : "";
  const byMonth = (days: number[]) =>
    `<ScheduleByMonth><DaysOfMonth>${days.map((d) => `<Day>${d}</Day>`).join("")}</DaysOfMonth>${months}</ScheduleByMonth>`;
  const schedules = [
    ...(c.days ? [byMonth(c.days)] : []),
    ...(c.weekdays
      ? [
          c.months
            ? `<ScheduleByMonthDayOfWeek><Weeks><Week>1</Week><Week>2</Week><Week>3</Week><Week>4</Week><Week>Last</Week></Weeks>${weekdays}${months}</ScheduleByMonthDayOfWeek>`
            : `<ScheduleByWeek><WeeksInterval>1</WeeksInterval>${weekdays}</ScheduleByWeek>`,
        ]
      : []),
    ...(c.days || c.weekdays
      ? []
      : [
          c.months
            ? byMonth(Array.from({ length: 31 }, (_, i) => i + 1))
            : "<ScheduleByDay><DaysInterval>1</DaysInterval></ScheduleByDay>",
        ]),
  ];
  const triggers = c.times.flatMap((t) =>
    schedules.map(
      (s) =>
        `    <CalendarTrigger><StartBoundary>2026-01-01T${pad(Math.floor(t / 60))}:${pad(t % 60)}:00</StartBoundary>${s}</CalendarTrigger>`,
    ),
  );
  return `<?xml version="1.0" encoding="UTF-16"?>
<Task version="1.2" xmlns="http://schemas.microsoft.com/windows/2004/02/mit/task">
  <RegistrationInfo><Description>Updates the Garmin dashboard pages (${xml(c.text)})</Description></RegistrationInfo>
  <Triggers>
${triggers.join("\n")}
  </Triggers>
  <Settings>
    <MultipleInstancesPolicy>IgnoreNew</MultipleInstancesPolicy>
    <DisallowStartIfOnBatteries>false</DisallowStartIfOnBatteries>
    <StopIfGoingOnBatteries>false</StopIfGoingOnBatteries>
    <StartWhenAvailable>true</StartWhenAvailable>
    <ExecutionTimeLimit>PT1H</ExecutionTimeLimit>
  </Settings>
  <Actions><Exec><Command>${xml(script)}</Command></Exec></Actions>
</Task>
`;
}

const OLD_JOB_FILES = ["auto-refresh.cmd", "auto-refresh-task.xml"];

export class AutoRefresh {
  constructor(
    private readonly config: Config,
    private readonly platform: NodeJS.Platform = process.platform,
    private readonly home = homedir(),
    private readonly exec: Run = run,
    private readonly nodeDir = dirname(process.execPath),
    /** The running dist/index.js: a global or local install, or a copy in the npx cache. */
    private readonly entry = realEntry(process.argv[1]),
  ) {}

  get #stateFile() {
    return join(this.config.dataDir, STATE_FILE);
  }
  get #plist() {
    return join(this.home, "Library/LaunchAgents", `${LABEL}.plist`);
  }
  /** The Windows job files are in the profile: a data folder that others can write cannot change them. */
  get #jobDir() {
    return join(this.home, ".config/garmin-mcp");
  }
  get #script() {
    return join(this.#jobDir, "auto-refresh.cmd");
  }
  get #taskFile() {
    return join(this.#jobDir, "auto-refresh-task.xml");
  }
  /** The job files of earlier versions were in the data folder. */
  async #rmOldFiles() {
    for (const f of OLD_JOB_FILES) await rm(join(this.config.dataDir, f), { force: true });
  }
  get #log() {
    return join(this.home, LOG_DIR, "refresh.log");
  }
  get #scheduler() {
    return { darwin: "launchd", linux: "cron", win32: "Task Scheduler" }[this.platform as string];
  }

  /** The pages that `refresh --auto` updates. */
  async pages(): Promise<string[]> {
    return (await this.#state())?.pages ?? [];
  }

  async status(): Promise<Status> {
    const state = await this.#state();
    if (!state) return { scheduled: false };
    const otherFolder = await this.#otherOwner();
    return {
      scheduled: true,
      cron: state.cron,
      next: nextRuns(parseCron(state.cron), new Date(), 3),
      pages: state.pages,
      scheduler: this.#scheduler,
      installed: !otherFolder && (await this.#installed()) && this.#canStart(state),
      ...(otherFolder ? { otherFolder } : {}),
      log: this.#log,
      ...(state.last ? { last: state.last } : {}),
      ...(state.lastOk ? { lastOk: state.lastOk } : {}),
    };
  }

  /** The next run for a scheduled page, as an ISO time; undefined when the page has no schedule. */
  async due(path: string): Promise<string | undefined> {
    let state: State | undefined;
    try {
      state = await this.#state();
    } catch (e) {
      // every page write asks: a damaged state file must not stop it
      log("WARN", (e as Error).message);
      return undefined;
    }
    if (!state?.pages.includes(path)) return undefined;
    return dueOf(state.cron);
  }

  /**
   * Whether `refresh --auto` must run: a run time passed since the last run (or since the schedule
   * was set). launchd and Task Scheduler also start the job at login or wake, so a time that the
   * computer missed runs then, once. cron skips it.
   */
  async missed(now = new Date()): Promise<boolean> {
    const state = await this.#state();
    if (!state) return false;
    const time = lastRunTime(parseCron(state.cron), now);
    return time !== undefined && startOf(state, now) < time.getTime();
  }

  /**
   * The newest run time that passed more than 1 hour ago, when no run came since, as an ISO time: the
   * limit of the note on the page. `doctor` only: a page that the user updated since is not late.
   */
  async late(now = new Date()): Promise<string | undefined> {
    const state = await this.#state();
    if (!state) return undefined;
    const cron = parseCron(state.cron);
    let time = lastRunTime(cron, now);
    while (time && !isLate(time.toISOString(), now.getTime())) {
      time = lastRunTime(cron, new Date(time.getTime() - 1));
    }
    return time && startOf(state, now) < time.getTime() ? time.toISOString() : undefined;
  }

  /** Keeps the result of a `refresh --auto` run for the status; nothing when no page is scheduled. */
  async saveRun(last: LastRun): Promise<void> {
    const state = await this.#state();
    if (!state) return;
    const lastOk = last.failed.length ? state.lastOk : last.at;
    await this.#save({ ...state, last, lastOk, lastOkRun: last.at });
  }

  /** The schedule that `set` would save, with the same checks and no write. */
  async plan(o: { cron?: string; path?: string }): Promise<Plan> {
    const { old, cron, pages } = await this.#check(o);
    return {
      cron: cron.text,
      pages,
      next: nextRuns(cron, new Date(), 3),
      changed: old?.cron !== cron.text || pages.length !== old.pages.length,
    };
  }

  /** The refusals of `set`, before it changes anything. */
  async #check(o: { cron?: string; path?: string }) {
    if (!this.#scheduler) throw new Error("Automatic refresh works on macOS, Linux and Windows");
    if (!existsSync(this.config.apiKeyFile)) {
      // the job must never hold the key, so it reads the key file
      throw new Error(
        `Save the API key in ${this.config.apiKeyFile} first, with the setup command: a scheduled job cannot read the key from your MCP client`,
      );
    }
    const page = localTarget(this.config.dataDir, o.path);
    if (!existsSync(page)) {
      throw new Error(`${page} does not exist: make it first with the training-dashboard prompt`);
    }
    // a folder or another file: each run of the job would fail on it
    if (statSync(page).isDirectory()) {
      throw new Error(
        `${page} is a folder, not a dashboard page: name a page that the training-dashboard prompt made`,
      );
    }
    let text: string | undefined;
    try {
      text = await readExisting(page);
    } catch (e) {
      if (e instanceof YearCardError) {
        throw new Error(
          `${page} is a year card, not a dashboard page: name a page that the training-dashboard prompt made`,
          { cause: e },
        );
      }
      // a read error has a code; the error of a page without the block has none
      const code = (e as { code?: unknown }).code;
      if (typeof code === "string") {
        throw new Error(`${page} could not be read as a dashboard page: ${code}`, {
          cause: e,
        });
      }
    }
    if (text === undefined) {
      throw new Error(
        `${page} is not a dashboard page (no garmin-data block): name a page that the training-dashboard prompt made`,
      );
    }
    const { program } = this.#job();
    if (!existsSync(program)) {
      throw new Error(
        `${program} does not exist, so the scheduled job could not start: start the server with a Node.js that comes with npm`,
      );
    }
    const old = await this.#state();
    const cron = parseCron(o.cron ?? old?.cron ?? DEFAULT_CRON);
    const pages = [...new Set([...(old?.pages ?? []), page])];
    // an owner without a state file is an orphan: the job is replaced
    const owner = await this.#otherOwner();
    if (owner && existsSync(join(owner, STATE_FILE))) {
      throw new Error(
        `The ${this.#scheduler} job updates the pages of ${owner.replace(/[\p{Cc}\p{Zl}\p{Zp}]+/gu, " ")}. A computer user has one schedule: run "schedule off" with GARMIN_DATA_DIR set to that folder first.`,
      );
    }
    return { old, cron, pages };
  }

  /** Adds the page (default: the main dashboard) and sets the cron, or keeps the current one. */
  async set(o: { cron?: string; path?: string }): Promise<Status> {
    const { old, cron, pages } = await this.#check(o);
    // a new cron starts now, so the job does not catch up a time of the old one
    const since = old?.cron === cron.text && old.since ? old.since : new Date().toISOString();
    // saved first: launchd starts the job as it loads it, and the job must see `since`
    const job = { program: this.#job().program, ...(this.#npx ? {} : { entry: this.entry }) };
    await this.#save({ ...old, cron: cron.text, pages, since, job });
    try {
      await this.#install(cron);
    } catch (e) {
      // launchd booted the old job out before the failed load: put it back, or remove the new one
      if (old) {
        await this.#save(old);
        await this.#install(parseCron(old.cron)).catch((e2) =>
          log("WARN", `schedule: the old job could not be restored: ${(e2 as Error).message}`),
        );
      } else {
        await this.#uninstall().catch(() => undefined);
        await rm(this.#stateFile, { force: true });
      }
      throw e;
    }
    // a new cron moves the next run: each page must expect the new one, or it warns too early
    const due = dueOf(cron.text);
    for (const p of pages) await patchDue(p, due);
    return this.status();
  }

  /** Removes the page; without a page, or when no page is left, removes the job. */
  async off(path?: string): Promise<Status> {
    let old: State | undefined;
    // the job of another data folder stays
    const owner = await this.#owner();
    const mine = owner !== undefined && this.#isThis(owner);
    const other = owner !== undefined && !mine;
    try {
      old = await this.#state();
    } catch {
      // a damaged file: the page list is lost; each page clears its due time on its next write
      if (!other) await this.#uninstall();
      await rm(this.#stateFile, { force: true });
      return { scheduled: false };
    }
    if (!old) {
      // no state file: only a job that names this folder is ours
      if (mine) await this.#uninstall();
      return { scheduled: false };
    }
    const pages = path ? old.pages.filter((p) => p !== pageTarget(this.config.dataDir, path)) : [];
    // a page without a schedule expects no run
    for (const p of old.pages) if (!pages.includes(p)) await patchDue(p, undefined);
    if (pages.length > 0) {
      await this.#save({ ...old, pages });
      return this.status();
    }
    if (!other) await this.#uninstall();
    await rm(this.#stateFile, { force: true });
    return { scheduled: false };
  }

  /** The node and the server file of the job still exist; a schedule saved before has no record. */
  #canStart(state: State): boolean {
    return !state.job || Object.values(state.job).every((f) => existsSync(f));
  }

  /**
   * A package manager can prune its cache (npx, pnpm dlx, bunx, yarn dlx), so a server started from
   * one schedules npx with the latest release.
   */
  get #npx(): boolean {
    return this.entry === "" || /[/\\](?:_npx|dlx|dlx-\d+|bunx-\d+-[^/\\]+)[/\\]/.test(this.entry);
  }

  #job(): Job {
    const win = this.platform === "win32";
    const npx = this.#npx;
    return {
      program: join(this.nodeDir, npx ? (win ? "npx.cmd" : "npx") : win ? "node.exe" : "node"),
      args: [...(npx ? ["-y", `${name}@latest`] : [this.entry]), "refresh", "--auto"],
      env: {
        GARMIN_DATA_DIR: this.config.dataDir,
        GARMIN_API_KEY_FILE: this.config.apiKeyFile,
        GARMIN_BASE_URL: this.config.baseUrl,
        // npx starts node by name; Windows adds its own PATH in the script
        PATH: win ? this.nodeDir : [this.nodeDir, "/usr/bin", "/bin"].join(delimiter),
      },
      log: this.#log,
    };
  }

  async #install(c: Cron): Promise<void> {
    const logDir = dirname(this.#log);
    await mkdir(logDir, { recursive: true, mode: 0o700 });
    // an older version made the folder readable by others, and with it refresh.log and the .1 file
    if (this.platform !== "win32" && ((await stat(logDir)).mode & 0o077) !== 0)
      await chmod(logDir, 0o700).catch(() => {});
    const job = this.#job();
    if (this.platform === "darwin") {
      await mkdir(dirname(this.#plist), { recursive: true });
      await writeFile(this.#plist, plist(job, c));
      await this.exec("launchctl", ["bootout", this.#domain(), this.#plist]);
      await this.#must("launchctl", ["bootstrap", this.#domain(), this.#plist]);
    } else if (this.platform === "linux") {
      await this.#must("crontab", ["-"], withCronLine(await this.#crontab(), cronLine(job, c)));
    } else {
      await mkdir(this.#jobDir, { recursive: true });
      await writeFile(this.#script, windowsScript(job));
      // schtasks reads the task XML as UTF-16 with a byte order mark
      await writeFile(this.#taskFile, Buffer.from(`\ufeff${taskXml(this.#script, c)}`, "utf16le"));
      await this.#must("schtasks", ["/Create", "/F", "/TN", TASK, "/XML", this.#taskFile]);
      await this.#rmOldFiles();
    }
  }

  async #uninstall(): Promise<void> {
    if (this.platform === "darwin") {
      await this.exec("launchctl", ["bootout", this.#domain(), this.#plist]);
      await rm(this.#plist, { force: true });
    } else if (this.platform === "linux") {
      await this.#must("crontab", ["-"], withCronLine(await this.#crontab(), undefined));
    } else {
      await this.exec("schtasks", ["/Delete", "/F", "/TN", TASK]);
      await rm(this.#script, { force: true });
      await rm(this.#taskFile, { force: true });
      await this.#rmOldFiles();
    }
  }

  async #installed(): Promise<boolean> {
    if (this.platform === "darwin") {
      // a plist is not enough: a failed bootstrap leaves one that launchd did not load
      const job = `${this.#domain()}/${LABEL}`;
      return existsSync(this.#plist) && (await this.exec("launchctl", ["print", job])).code === 0;
    }
    if (this.platform === "linux") return (await this.#crontab()).split("\n").some(isOurs);
    return (await this.exec("schtasks", ["/Query", "/TN", TASK])).code === 0;
  }

  /** The data folder that the installed job updates; undefined when there is no job or it does not say. */
  async #owner(): Promise<string | undefined> {
    try {
      if (this.platform === "darwin") return plistOwner(await readFile(this.#plist, "utf8"));
      if (this.platform === "linux") return cronOwner(await this.#crontab());
      return await this.#windowsOwner();
    } catch {
      return undefined;
    }
  }

  /** The job of an older version has its script in its data folder: the task names it. */
  async #windowsOwner(): Promise<string | undefined> {
    const own = await readFile(this.#script, "utf8").catch(() => undefined);
    if (own !== undefined) return scriptOwner(own);
    const task = await this.exec("schtasks", ["/Query", "/TN", TASK, "/XML", "ONE"]);
    const script = task.code === 0 ? taskCommand(task.stdout) : undefined;
    return script === undefined ? undefined : scriptOwner(await readFile(script, "utf8"));
  }

  /** The owner of the job when it is another data folder. */
  async #otherOwner(): Promise<string | undefined> {
    const owner = await this.#owner();
    return owner !== undefined && !this.#isThis(owner) ? owner : undefined;
  }

  #isThis(folder: string): boolean {
    const [a, b] = [resolve(folder), resolve(this.config.dataDir)];
    // Windows folders do not tell C:\Data from c:\data
    return this.platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
  }

  #domain(): string {
    // only macOS gets here, and it always has a user id
    return `gui/${process.getuid!()}`;
  }

  /** The user's crontab; "" when there is none. Any other failure stops: a write would erase it. */
  async #crontab(): Promise<string> {
    const r = await this.exec("crontab", ["-l"]);
    if (r.code === 0) return r.stdout;
    // cronie, vixie and macOS: "no crontab for <user>"; BusyBox: "can't open ... No such file"
    if (/no crontab for|No such file or directory/i.test(r.stderr)) return "";
    throw new Error(`crontab -l failed (${r.code}): ${(r.stderr || r.stdout).trim()}`);
  }

  async #must(cmd: string, args: string[], input?: string): Promise<void> {
    const r = await this.exec(cmd, args, input);
    if (r.code !== 0) {
      throw new Error(`${cmd} failed (${r.code}): ${(r.stderr || r.stdout).trim()}`);
    }
  }

  async #save(state: State): Promise<void> {
    // the job runs in another process: it must never read a half-written file
    await writeAtomically(this.#stateFile, `${JSON.stringify(state, null, 2)}\n`);
  }

  async #state(): Promise<State | undefined> {
    const text = await readFile(this.#stateFile, "utf8").catch(() => undefined);
    if (text === undefined) return undefined;
    let state: Partial<State> | null = null;
    try {
      state = JSON.parse(text) as Partial<State> | null;
    } catch {
      // stays null: damaged
    }
    const { dataDir } = this.config;
    const pages = pagesOf(state?.pages, dataDir);
    if (typeof state?.cron !== "string" || !validCron(state.cron) || !pages) {
      throw new Error(
        `${this.#stateFile} is damaged: stop the automatic refresh (off), then set it again`,
      );
    }
    const last = lastRunOf(state.last, dataDir);
    return { ...(state as State), pages, last, lastOk: lastOkOf(state, last) };
  }
}

/**
 * The later of the last run and the start: a new cron does not catch up its times before it. A time
 * after `now` comes from a clock that was ahead: with it, no run would come until that time.
 */
const startOf = (state: State, now: Date): number =>
  Math.max(
    ...[state.last?.at, state.since]
      .map((t) => (isTime(t) ? Date.parse(t) : 0))
      .filter((t) => t <= now.getTime()),
  );

/** The real path of the running script, so the job does not follow a link that can change. */
export function realEntry(path: string | undefined): string {
  try {
    return path ? realpathSync(path) : "";
  } catch {
    return "";
  }
}

const validCron = (text: string): boolean => {
  try {
    parseCron(text);
    return true;
  } catch {
    return false;
  }
};

/** Updates each page; one failure does not stop the others. Returns one log line per page. */
export async function refreshPages(
  writer: Pick<DashboardWriter, "write">,
  pages: string[],
): Promise<{
  lines: string[];
  failed: LastRun["failed"];
  partial: NonNullable<LastRun["partial"]>;
}> {
  const lines: string[] = [];
  const failed: LastRun["failed"] = [];
  const partial: NonNullable<LastRun["partial"]> = [];
  for (const path of pages) {
    const at = new Date().toISOString();
    try {
      const report = await writer.write({ path, onlyExisting: true });
      const gaps = syncGaps(report.digest.sync);
      if (gaps) partial.push({ path, gaps });
      lines.push(`${at} updated ${path}${gaps ? `, with gaps: ${gaps}` : ""}`);
    } catch (e) {
      const error = (e as Error).message;
      failed.push({ path, error });
      lines.push(`${at} failed ${path}: ${error}`);
    }
  }
  return { lines, failed, partial };
}

/** The tool reply: the status as JSON. */
function reply(r: object) {
  return { content: [{ type: "text" as const, text: JSON.stringify(r) }] };
}

/** What `set` would save, and whether it differs from the saved schedule. */
export type Plan = { cron: string; pages: string[]; next: string[]; changed: boolean };

/** Registers scheduleDashboardRefresh. */
export function registerSchedule(server: McpServer, auto: AutoRefresh): void {
  server.registerTool(
    "scheduleDashboardRefresh",
    {
      _meta: MODEL_ONLY,
      description: [
        "Turns on, changes or stops the automatic refresh of a dashboard page. Use it only when the user",
        "asks for it or says yes to the question of a dashboard prompt. A job in the scheduler of the",
        "computer (launchd, cron or Task Scheduler) replaces the data of the page at the given times, also",
        "with no assistant open. The refresh removes the coach notes, because old notes do not agree",
        "with new data. The computer must be on at that time. The page must exist and be a dashboard page (writeDashboard first).",
        "`last` is the last automatic run: its time, the pages that it could not update, with the error,",
        "and in `partial` the pages that it updated with gaps. A page shows a note when its update is",
        "more than 1 hour late: `last` tells why. `lastOk` is the last run that updated every page.",
        "`cron`: convert what the user says, in any language, into a 5-field cron expression in local",
        'time: minute hour day-of-month month weekday, numbers only (0 = Sunday), e.g. "0 7 * * 1-5" for',
        "weekdays at 7. Two runs must be at least 1 hour apart. The cron is for all scheduled pages;",
        "`path` adds that page (default the main page); `off` stops the refresh of `path`, or of every",
        "page when no `path` is given. Without arguments it only reads. The reply has `next`, the next",
        "runs in local time: tell them to the user in their language, so they can check the schedule.",
      ].join("\n"),
      inputSchema: z.object({
        cron: z
          .string()
          .describe('minute hour day-of-month month weekday, e.g. "0 7 * * *"; default 0 7 * * *')
          .optional(),
        path: z
          .string()
          .describe("The .html file; relative paths are inside the data dir")
          .optional(),
        off: z.boolean().describe("Stop the refresh").optional(),
      }),
    },
    async ({ cron, path, off }, ctx) => {
      if (off) return reply(await auto.off(path));
      if (cron === undefined && path === undefined) return reply(await auto.status());
      // checked before the question: the SDK calls this handler again with the answer
      const plan = await auto.plan({ cron, path });
      // the plan is the key: a yes to another plan is no answer to this one ("Next runs" moves, so it is not in the key)
      const c = plan.changed
        ? confirm(
            server,
            ctx,
            `schedule ${plan.cron} ${plan.pages.join(",")}`,
            `Automatic refresh "${plan.cron}" for ${plan.pages.join(", ")}. Next runs: ${plan.next.join(", ")}. Confirm?`,
          )
        : { answer: "unasked" as const };
      if ("ask" in c) return c.ask;
      if (c.answer === "no") return reply({ ...(await auto.status()), declined: true });
      return reply(await auto.set({ cron, path }));
    },
  );
}
