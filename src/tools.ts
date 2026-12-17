import { randomBytes } from "node:crypto";
import { chmod, mkdir, readFile, realpath, rename, rm, stat, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { Profile } from "@garmin/fitsdk";
import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import { type GarminApiClient, GarminApiError } from "./api-client";
import { type Catalogue, decodeFit, hms, lapsOf, paceText, round, setsOf, unzipFit } from "./fit";
import { type Activity, isIndoor } from "./analytics/calc";
import { kmPerHour, verticalPerHour, zoneShare } from "./analytics/sports";
import { addDays } from "./dates";
import { log } from "./log";

type Json = Record<string, unknown>;

const DAY_MS = 24 * 3600_000;
/** The activities of one search page: Garmin answers HTTP 500 to a page of about 190 or more, also in a date window. */
export const SEARCH_PAGE = 100;
/** The newest activities that `listActivities` filters by `names`; the prompt suggestions use the same window. */
export const NAME_SEARCH = 200;

/**
 * MCP tools over the Garmin Connect Personal API (read-only). Every tool returns a JSON string.
 * Endpoints from the official Swagger: https://developer.garmin.com/gc-developer-program/personal/swagger-docs/
 */
export class GarminTools {
  #catalogue: Catalogue | undefined;
  #catalogueRetryAt = 0;
  #downloads = new Map<number, Promise<string>>();

  constructor(
    private readonly api: GarminApiClient,
    private readonly dataDir: string,
  ) {}

  // ------------------------------------------------------------------ activities

  async listActivities(
    startDate?: string,
    endDate?: string,
    activityType?: string,
    limit?: number,
    raw?: boolean,
    names?: string[],
  ): Promise<string> {
    const wanted = names?.map((n) => n.toLowerCase()).filter(Boolean) ?? [];
    const asked = limit == null || limit <= 0 ? 20 : Math.min(limit, 200);
    const search = async (max: number, type?: string, subType?: string) => {
      const all: unknown[] = [];
      for (let start = 0; start < max; start += SEARCH_PAGE) {
        const size = Math.min(SEARCH_PAGE, max - start);
        const json = await this.api.getJson("/activitylist-service/activities/search/activities", {
          start: String(start),
          limit: String(size),
          startDate,
          endDate,
          activityType: type,
          activitySubType: subType,
        });
        const page = Array.isArray(json) ? json : firstArray(json);
        if (!page) return start === 0 ? json : all;
        all.push(...page);
        if (page.length < size) break;
      }
      return all;
    };
    const refused = (e: unknown) =>
      activityType !== undefined && e instanceof GarminApiError && /-> HTTP 400\b/.test(e.message);
    // shortcut: names are filtered in the last 200 activities of the window; page with start= when a window holds more
    const max = wanted.length > 0 ? NAME_SEARCH : asked;
    let json: unknown;
    let local = false;
    try {
      json = await search(max, activityType);
    } catch (e) {
      if (!refused(e)) throw e;
      // activityType takes parent types only; Garmin answers 400 to a subtype such as trail_running
      try {
        json = await search(max, undefined, activityType);
        log("INFO", `activityType ${activityType} refused, asked as activitySubType`);
      } catch (e2) {
        if (!refused(e2)) throw e2;
        log("INFO", `activityType ${activityType} refused as type and subtype, filtering locally`);
        json = await search(200);
        local = true;
      }
    }
    const list = Array.isArray(json) ? json : firstArray(json);
    if (!list) {
      return toJson(json);
    }
    const named = (a: unknown) => {
      const name = isObject(a) ? a.activityName : undefined;
      return typeof name === "string" && wanted.some((n) => name.toLowerCase().includes(n));
    };
    const filtered = local || wanted.length > 0;
    const rows = filtered
      ? list
          .filter(
            (a) =>
              (!local ||
                field(isObject(a) ? a.activityType : undefined, "typeKey") === activityType) &&
              (wanted.length === 0 || named(a)),
          )
          .slice(0, asked)
      : list;
    return toJson(
      raw === true
        ? filtered
          ? rows
          : json
        : rows.map((a) => withRideNumbers(summarize(isObject(a) ? a : {}))),
    );
  }

  async getActivity(activityId: number): Promise<string> {
    return toJson(await this.api.getJson(`/activity-service/activity/${activityId}`, {}));
  }

  async getActivityWorkouts(activityId: number): Promise<string> {
    // many fields of each step are null (equipment, weight, name): leaving them out keeps the answer short
    return toJson(
      await this.api.getJson(`/activity-service/activity/${activityId}/workouts`, {}),
      (_, v) => v === null,
    );
  }

  async downloadActivityFit(activityId: number): Promise<string> {
    const fit = await this.fetchFit(activityId);
    return toJson({ path: resolve(fit), bytes: (await stat(fit)).size });
  }

  async getActivityLaps(activityId: number): Promise<string> {
    return toJson(lapsOf(await this.#decodeFit(activityId), activityId));
  }

  async getActivitySets(activityId: number): Promise<string> {
    const fit = await this.#decodeFit(activityId);
    return toJson(setsOf(fit, activityId, await this.#exerciseCatalogue()));
  }

  // ------------------------------------------------------------------ health

  async getHrvRange(fromDate: string, toDate: string): Promise<string> {
    // no day cap: one small row per day, as getWeight
    checkRange(fromDate, toDate, Infinity);
    return toJson(await this.api.getJson(`/hrv-service/hrv/daily/${fromDate}/${toDate}`, {}));
  }

  async getDailyHeartRate(date: string): Promise<string> {
    return toJson(await this.api.getJson("/wellness-service/wellness/dailyHeartRate", { date }));
  }

  async getSleep(date: string, raw?: boolean): Promise<string> {
    const night = await this.api.getJson("/sleep-service/sleep/dailySleep", { date });
    return raw === true ? toJson(night, isRecordId) : toJson(nightRow(date, sleepSummary(night)));
  }

  async getSleepRange(fromDate: string, toDate: string, raw?: boolean): Promise<string> {
    checkRange(fromDate, toDate);
    const nights = await this.api.getJson("/sleep-service/sleep/dailySleepSummariesByDate", {
      startDate: fromDate,
      endDate: toDate,
    });
    if (raw === true || !Array.isArray(nights)) {
      return toJson(nights, isRecordId);
    }
    // Garmin leaves out some nights: answer each night asked, so a missing one is not skipped unseen
    const byDate = new Map(nights.map(sleepSummary).map((s) => [s.date, s]));
    const rows: Json[] = [];
    for (let day = fromDate; day <= toDate; day = addDays(day, 1)) {
      rows.push(nightRow(day, byDate.get(day)));
    }
    return toJson(rows);
  }

  async getWeight(fromDate: string, toDate: string, includeAll?: boolean): Promise<string> {
    // no day cap: one small row per day, and a weight trend needs months
    // the spec says kilograms, but Garmin answers grams (72500 for 72.5 kg)
    checkRange(fromDate, toDate, Infinity);
    return toJson(
      await this.api.getJson(`/weight-service/weight/range/${fromDate}/${toDate}`, {
        includeAll: includeAll === true ? "true" : undefined,
      }),
    );
  }

  async getBodyBattery(fromDate: string, toDate: string): Promise<string> {
    checkRange(fromDate, toDate);
    return toJson(
      await this.api.getJson("/wellness-service/wellness/bodyBattery/reports/daily", {
        startDate: fromDate,
        endDate: toDate,
      }),
    );
  }

  async getHeartRateZones(): Promise<string> {
    return toJson(await this.api.getJson("/biometric-service/heartRateZones/v2", {}));
  }

  async getFitnessAge(date: string): Promise<string> {
    if (!isDate(date)) throw new Error("date must be a real date yyyy-MM-dd");
    return toJson(await this.api.getJson(`/fitnessage-service/fitnessage/v2/${date}`, {}));
  }

  async getDailySummary(date: string): Promise<string> {
    return toJson(
      await this.api.getJson("/usersummary-service/usersummary/daily", { calendarDate: date }),
    );
  }

  async getDailySummaryRange(fromDate: string, toDate: string): Promise<string> {
    checkRange(fromDate, toDate);
    return toJson(
      await this.api.getJson("/usersummary-service/v2/dailysummaries", {
        startDate: fromDate,
        endDate: toDate,
      }),
    );
  }

  // ------------------------------------------------------------------ generic

  async garminGet(path: string, query?: string): Promise<string> {
    // decoded here, so the client encodes each value once; a repeated name keeps its last value
    const q: Record<string, string> = {};
    for (const [name, value] of new URLSearchParams(query ?? "")) {
      if (name) {
        q[name] = value;
      }
    }
    // only a night's `id` is a record id: elsewhere `id` can be an activity a tool takes back
    const drop = path.startsWith("/sleep-service/") ? isRecordId : undefined;
    return toJson(await this.api.getJson(path, q), drop);
  }

  // ------------------------------------------------------------------ FIT

  /** Downloads the original .FIT file once and keeps it in `<data-dir>/fit`; parallel calls share the download. */
  fetchFit(activityId: number): Promise<string> {
    let run = this.#downloads.get(activityId);
    if (!run) {
      run = this.#fetchFit(activityId).finally(() => this.#downloads.delete(activityId));
      this.#downloads.set(activityId, run);
    }
    return run;
  }

  /** Whether the .FIT file of the activity is saved in `<data-dir>/fit`: reading it needs no download. */
  async hasFit(activityId: number): Promise<boolean> {
    const saved = await stat(this.#fitPath(activityId)).catch(() => undefined);
    return saved?.isFile() === true && saved.size > 0;
  }

  #fitPath(activityId: number): string {
    return join(this.dataDir, "fit", `${activityId}.fit`);
  }

  async #fetchFit(activityId: number): Promise<string> {
    const target = this.#fitPath(activityId);
    if (await this.hasFit(activityId)) {
      return target;
    }
    const data = await this.api.getBytes(`/download-service/files/activity/${activityId}`, {});
    await writeAtomically(target, unzipFit(data, activityId));
    return target;
  }

  async #decodeFit(activityId: number) {
    return decodeFit(await readFile(await this.fetchFit(activityId)), activityId);
  }

  /**
   * Garmin's exercise catalogue, cached in `<data-dir>/exercises.json` and refreshed after 30 days.
   * Undefined when there is no copy at all: sets still work, without muscles.
   */
  async #exerciseCatalogue(): Promise<Catalogue | undefined> {
    if (this.#catalogue) {
      return this.#catalogue;
    }
    const file = join(this.dataDir, "exercises.json");
    try {
      const cached = await stat(file).catch(() => undefined);
      const fresh = cached?.isFile() && cached.mtimeMs > Date.now() - 30 * DAY_MS;
      if (!fresh && Date.now() > this.#catalogueRetryAt) {
        try {
          const data = await this.api.getExerciseCatalogue();
          if (!isCatalogue(JSON.parse(new TextDecoder().decode(data)))) {
            throw new GarminApiError("the exercise catalogue has no categories");
          }
          await writeAtomically(file, data);
        } catch (e) {
          if (!(e instanceof GarminApiError || e instanceof SyntaxError)) throw e;
          // a failed download is tried again only after a pause, not on every strength session
          this.#catalogueRetryAt = Date.now() + 10 * 60_000;
          log(
            "WARN",
            `Exercise catalogue not refreshed (${e.message}); ${cached?.isFile() ? "using the cached copy" : "sets will have no muscles"}`,
          );
        }
      }
      if ((await stat(file).catch(() => undefined))?.isFile()) {
        const saved: unknown = JSON.parse(await readFile(file, "utf8"));
        this.#catalogue = isCatalogue(saved) ? saved.categories : undefined;
      }
    } catch (e) {
      log("WARN", `Cannot read the exercise catalogue: ${(e as Error).message}`);
    }
    return this.#catalogue;
  }
}

// ------------------------------------------------------------------ summary

const SPORTS = Profile.types.sport as Record<number, string | undefined>;

/** A ride's km/h, ascent per hour and easy (Z1-2) and hard (Z4-5) zone share: the page's functions. */
function withRideNumbers(row: Json): Json {
  if (row.sport !== "cycling") return row;
  const a = row as Activity;
  const kmh = kmPerHour(a);
  const up = isIndoor(String(row.type ?? "")) ? undefined : verticalPerHour(a);
  const zones = Array.isArray(row.hrZonesSec) ? (row.hrZonesSec as number[]) : undefined;
  const easy = zones && zoneShare(zones, [0, 1]);
  const hard = zones && zoneShare(zones, [3, 4]);
  return {
    ...row,
    ...(kmh === undefined ? {} : { kmh: round(kmh, 1) }),
    ...(up === undefined ? {} : { ascentMPerHour: round(up, 0) }),
    ...(easy == null ? {} : { easyZonePct: round(easy, 0) }),
    ...(hard == null ? {} : { hardZonePct: round(hard, 0) }),
  };
}

/** The compact activity summary of listActivities and the dashboard. */
export function summarize(a: Json): Json {
  const o: Json = {};
  copy(a, o, "activityId", "id");
  copy(a, o, "activityName", "name");
  const typeKey = asString(field(a.activityType, "typeKey"));
  if (typeKey !== null) {
    o.type = typeKey;
  }
  // Garmin's sport number is the SDK sport: its name picks the dashboard board
  const sport = Number.isInteger(a.sportTypeId) ? SPORTS[a.sportTypeId as number] : undefined;
  if (sport !== undefined) {
    o.sport = sport;
  }
  copy(a, o, "startTimeLocal", "start");
  const distM = asDouble(a.distance, 0);
  const durS = asDouble(a.movingDuration, asDouble(a.duration, 0));
  if (distM > 0) {
    o.km = round(distM / 1000, 2);
  }
  if (durS > 0) {
    o.duration = hms(durS);
  }
  if (distM > 0 && durS > 0) {
    o.pace = paceText(durS / (distM / 1000));
  }
  copy(a, o, "averageHR", "avgHR");
  copy(a, o, "maxHR", "maxHR");
  copy(a, o, "averageRunningCadenceInStepsPerMinute", "cadenceSpm");
  copy(a, o, "elevationGain", "ascentM");

  // moving time is near zero for racket sports or strength: the elapsed time is the session length
  const elapsedS = asDouble(a.duration, 0);
  if (elapsedS - durS >= 60) {
    o.elapsed = hms(elapsedS);
  }
  if (asString(field(a.eventType, "typeKey")) === "race") {
    o.race = true;
  }
  putRounded(a, o, "activityTrainingLoad", "trainingLoad", 1);
  putRounded(a, o, "aerobicTrainingEffect", "aerobicTE", 1);
  putRounded(a, o, "anaerobicTrainingEffect", "anaerobicTE", 1);
  if (a.trainingEffectLabel != null) {
    o.teLabel = String(a.trainingEffectLabel).toLowerCase();
  }
  if ("hrTimeInZone_1" in a) {
    o.hrZonesSec = [1, 2, 3, 4, 5].map((n) => Math.round(asDouble(a[`hrTimeInZone_${n}`], 0)));
  }
  putRounded(a, o, "calories", "calories", 0);
  copy(a, o, "moderateIntensityMinutes", "moderateMinutes");
  copy(a, o, "vigorousIntensityMinutes", "vigorousMinutes");
  putRounded(a, o, "averageSwolf", "swolf", 0);
  const pool = asDouble(a.poolLength, 0);
  if (pool > 0) {
    // shortcut: assumes Garmin's centimetres (2500 = 25 m); unconfirmed on a real swim, check unitOfPoolLength if wrong
    o.poolLengthM = round(pool / 100, 1);
  }
  copy(a, o, "activeLengths", "lengths");
  putRounded(a, o, "strokes", "strokes", 0);
  copy(a, o, "differenceBodyBattery", "bodyBatteryDelta");
  copy(a, o, "steps", "steps");
  putRounded(a, o, "avgPower", "avgPowerW", 0);
  putRounded(a, o, "normPower", "normPowerW", 0);
  // mountain-bike dynamics: grit is how hard the trail was, flow how smoothly it was ridden (lower is smoother)
  putRounded(a, o, "grit", "grit", 1);
  putRounded(a, o, "avgFlow", "flow", 1);
  putRounded(a, o, "avgStrideLength", "strideCm", 1);
  putRounded(a, o, "avgGroundContactTime", "gctMs", 0);
  putRounded(a, o, "avgVerticalOscillation", "vertOscCm", 1);
  putRounded(a, o, "avgVerticalRatio", "vertRatioPct", 1);
  const gap = asDouble(a.avgGradeAdjustedSpeed, 0);
  if (gap > 0) {
    o.gap = paceText(1000 / gap);
  }

  const best: Json = {};
  for (const [m, name] of [
    ["1000", "1k"],
    ["1609", "mile"],
    ["5000", "5k"],
    ["10000", "10k"],
    ["21098", "half"],
    ["42195", "marathon"],
  ]) {
    const s = asDouble(a[`fastestSplit_${m}`], 0);
    if (s > 0) {
      best[name] = hms(s);
    }
  }
  if (Object.keys(best).length > 0) {
    o.best = best;
  }

  // Run Walk Run sessions: pace of the run segments only, and the time spent walking
  for (const split of Array.isArray(a.splitSummaries) ? a.splitSummaries : []) {
    const type = asString(field(split, "splitType")) ?? "";
    const speed = asDouble(field(split, "averageSpeed"), 0);
    if (type === "RWD_RUN" && speed > 0) {
      const runWalk = (o.runWalk ??= {}) as Json;
      runWalk.runPace = paceText(1000 / speed);
      runWalk.runKm = round(asDouble(field(split, "distance"), 0) / 1000, 2);
    } else if (type === "RWD_WALK") {
      ((o.runWalk ??= {}) as Json).walkTime = hms(asDouble(field(split, "duration"), 0));
    }
  }
  return o;
}

const SLEEP_HOURS = [
  ["sleepTimeSeconds", "sleepH"],
  ["deepSleepSeconds", "deepH"],
  ["lightSleepSeconds", "lightH"],
  ["remSleepSeconds", "remH"],
  ["awakeSleepSeconds", "awakeH"],
] as const;

/** The compact sleep row of getSleep and the dashboard; Garmin's night is about 3,000 characters. */
export function sleepSummary(night: unknown): Json {
  const n = isObject(night) ? night : {};
  const o: Json = {};
  copy(n, o, "calendarDate", "date");
  // a night without sleep has no calendarDate, but its sleep need names the night
  if (o.date === undefined && isObject(n.sleepNeed)) {
    copy(n.sleepNeed, o, "calendarDate", "date");
  }
  putLocalTime(n, o, "sleepStartTimestampLocal", "bedtime");
  putLocalTime(n, o, "sleepEndTimestampLocal", "wake");
  for (const [name, as] of SLEEP_HOURS) {
    const s = n[name];
    if (typeof s === "number") {
      o[as] = round(s / 3600, 2);
    }
  }
  const overall = field(n.sleepScores, "overall");
  if (isObject(overall)) {
    copy(overall, o, "value", "sleepScore");
    copy(overall, o, "qualifierKey", "sleepQuality");
  }
  const need = field(n.sleepNeed, "actual");
  if (typeof need === "number") {
    o.needH = round(need / 60, 2);
  }
  putRounded(n, o, "avgHeartRate", "avgHR", 0);
  putRounded(n, o, "averageSpO2Value", "avgSpO2", 0);
  putRounded(n, o, "lowestSpO2Value", "lowestSpO2", 0);
  putRounded(n, o, "averageRespirationValue", "avgRespiration", 1);
  putRounded(n, o, "awakeCount", "awakeCount", 0);
  putRounded(n, o, "avgSleepStress", "avgSleepStress", 1);
  copy(n, o, "sleepScoreFeedback", "feedback");
  return o;
}

/** A getSleep row: the night's summary, or only its date when Garmin has no sleep for it (a sleep need alone is not a night). */
function nightRow(date: string, s: Json | undefined): Json {
  return s !== undefined && "sleepH" in s ? { date, ...s } : { date };
}

/** A *Local timestamp is local wall time encoded as epoch ms: read as UTC, it gives the local HH:mm. */
function putLocalTime(from: Json, to: Json, name: string, as: string): void {
  const t = new Date(typeof from[name] === "number" ? from[name] : Number.NaN);
  if (!Number.isNaN(t.getTime())) {
    to[as] = t.toISOString().slice(11, 16);
  }
}

/** The `id` of a daily record (a night of sleep): a Garmin key that helps no answer. */
const isRecordId = (key: string) => key === "id";

/** The details of a person that Garmin gives in a profile: an object that has one is a profile. */
const PROFILE_KEYS =
  /^(garminGUID|userName|fullName|firstName|lastName|emailAddress|birthDate|profileImage\w*)$/i;

/** Ids of the user, their devices and daily records, at any depth: they help no answer and identify the user. */
const PRIVATE_KEYS =
  /^(userProfile(Pk|Id)|userId|profileId|owner\w*|userInfoDto|displayName|deviceId|userDailySummaryId|uuid|samplePk)$/i;

/** Whether `key` of `holder` is private. `id` and `location` are so only in a profile: elsewhere they can be an activity or a place. */
const isPrivate = (holder: object, key: string) =>
  PRIVATE_KEYS.test(key) ||
  PROFILE_KEYS.test(key) ||
  (/^(id|location)$/i.test(key) && Object.keys(holder).some((k) => PROFILE_KEYS.test(k)));

/** A tool result: the JSON without private keys and without the keys `drop` names. */
function toJson(value: unknown, drop?: (key: string, v: unknown) => boolean): string {
  const dropped = (holder: object, k: string, v: unknown) =>
    isPrivate(holder, k) || drop?.(k, v) === true;
  // an object of dropped keys only (activityUUID: { uuid }), at any depth, goes too; not an empty {} itself
  const emptied = (v: unknown): boolean =>
    isObject(v) &&
    Object.keys(v).length > 0 &&
    Object.entries(v).every(([k, x]) => dropped(v, k, x) || emptied(x));
  // the root always stays, so the answer is JSON; an item of ids only leaves its array (a null would count as an entry)
  return JSON.stringify(value, function (this: object, k: string, v: unknown) {
    if (k !== "" && (dropped(this, k, v) || emptied(v))) return undefined;
    return Array.isArray(v) ? v.filter((x) => !emptied(x)) : v;
  });
}

/** The activity list inside Garmin's answer when it is not a bare array. */
export function firstArray(json: unknown): unknown[] | undefined {
  if (!isObject(json)) return undefined;
  for (const k of ["activityList", "activities", "items", "data"]) {
    const v = json[k];
    if (Array.isArray(v)) return v;
  }
  return undefined;
}

// Windows refuses to replace a file that another process holds open, such as a virus scanner, a
// search indexer or a sync client, mostly for some milliseconds. Try again for about 0.5 s on the
// codes that graceful-fs retries; other platforms replace an open file, so they try once.
const RENAME_TRIES = 5;
const HELD = new Set(["EPERM", "EBUSY", "EACCES"]);

async function renameRetried(from: string, to: string): Promise<void> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await rename(from, to);
    } catch (e) {
      const held =
        e instanceof Error && "code" in e && typeof e.code === "string" && HELD.has(e.code);
      if (process.platform !== "win32" || !held || attempt === RENAME_TRIES) throw e;
      await new Promise((done) => setTimeout(done, 50 * attempt));
    }
  }
}

/**
 * Writes a temp file and moves it into place, so a stopped process never leaves a half-written file. A link stays
 * a link and an existing file keeps its mode. A new file gets `newMode`, private (0600) by default, and a folder
 * it makes is private (0700): the data folder holds health data and GPS tracks. With `force`, an existing file
 * gets `newMode` too.
 */
export async function writeAtomically(
  target: string,
  data: Uint8Array | string,
  newMode = 0o600,
  force = false,
): Promise<void> {
  const real = await realpath(target).catch(() => target);
  const existing = force ? undefined : (await stat(real).catch(() => undefined))?.mode;
  const mode = (existing ?? newMode) & 0o777;
  await mkdir(dirname(resolve(real)), { recursive: true, mode: 0o700 });
  // a unique name: two writers of one file never share a temp file
  const tmp = `${real}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  try {
    // the mode from the start: a private page is never readable by others, also not for a moment
    await writeFile(tmp, data, { mode });
    // writeFile's mode goes through the umask. Windows has no modes
    if (process.platform !== "win32") await chmod(tmp, mode);
    await renameRetried(tmp, real);
  } catch (e) {
    await rm(tmp, { force: true });
    throw e;
  }
}

function putRounded(from: Json, to: Json, name: string, as: string, decimals: number): void {
  const v = from[name];
  if (typeof v === "number") {
    to[as] = decimals === 0 ? Math.round(v) : round(v, decimals);
  }
}

function copy(from: Json, to: Json, name: string, as: string): void {
  const v = from[name];
  if (v !== undefined && v !== null) {
    to[as] = v;
  }
}

export function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/** Whether this is an exercise catalogue that the server uses. */
export function isCatalogue(v: unknown): v is { categories: Catalogue } {
  return isObject(v) && isObject(v.categories);
}

function field(v: unknown, name: string): unknown {
  return isObject(v) ? v[name] : undefined;
}

/** A number, or text holding one (spaces around it allowed); the default otherwise (null too). */
function asDouble(v: unknown, d: number): number {
  if (typeof v === "number") return v;
  if (typeof v === "string" && /^\s*[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?\s*$/.test(v))
    return Number(v);
  return d;
}

/** Text, or a number as text; null otherwise. */
function asString(v: unknown): string | null {
  return typeof v === "string" ? v : typeof v === "number" ? String(v) : null;
}

/** The most days a range tool answers: 14 days of sleep or summaries stay well under the chat's tool output limit. */
const RANGE_DAYS = 14;

/** A real calendar date in the form yyyy-MM-dd: 2026-02-31 is not one. */
function isDate(d: string): boolean {
  const t = Date.parse(`${d}T00:00:00Z`);
  return (
    /^\d{4}-\d{2}-\d{2}$/.test(d) && !Number.isNaN(t) && new Date(t).toISOString().startsWith(d)
  );
}

/** Throws unless from and to are real yyyy-MM-dd dates, from <= to, and the range has at most maxDays days. */
function checkRange(from: string, to: string, maxDays = RANGE_DAYS): void {
  if (!isDate(from) || !isDate(to) || from > to) {
    throw new Error("fromDate and toDate must be real dates yyyy-MM-dd with fromDate <= toDate");
  }
  const days = (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / 86_400_000 + 1;
  if (days > maxDays) {
    throw new Error(
      `A range has at most ${maxDays} days; this one has ${days}. Ask for it in parts.`,
    );
  }
}

/** A tool call for one date or for a range: `date` alone, or `fromDate` and `toDate` without it. */
function dayOrRange(
  a: { date?: string; fromDate?: string; toDate?: string },
  day: (date: string) => Promise<string>,
  range: (fromDate: string, toDate: string) => Promise<string>,
): Promise<string> {
  if (a.date !== undefined && a.fromDate === undefined && a.toDate === undefined) {
    return day(a.date);
  }
  if (a.date === undefined && a.fromDate !== undefined && a.toDate !== undefined) {
    return range(a.fromDate, a.toDate);
  }
  throw new Error("Give date, or fromDate and toDate");
}

// ------------------------------------------------------------------ MCP registration

const activityId = z.number().int().describe("Garmin activity id");
const date = z.string().describe("Date yyyy-MM-dd");
const dayOrRangeInput = z.object({
  date: date.optional(),
  fromDate: z.string().describe("First date yyyy-MM-dd, with toDate").optional(),
  toDate: z.string().describe("Last date yyyy-MM-dd, with fromDate").optional(),
});
const text = (s: string) => ({ content: [{ type: "text" as const, text: s }] });

/** Registers the 15 tools. */
/** MCP Apps visibility: only the model calls a tool. The page in the chat calls none, so code in it cannot. */
export const MODEL_ONLY = { ui: { visibility: ["model"] } };
/** A tool that reads Garmin and writes nothing: a tool that saves a .FIT file or a cache does not get it. */
const READ_ONLY = { readOnlyHint: true, openWorldHint: true };

export function registerTools(server: McpServer, tools: GarminTools): void {
  server.registerTool(
    "listActivities",
    {
      _meta: MODEL_ONLY,
      annotations: READ_ONLY,
      description: [
        "List the user's Garmin activities (most recent first) as a compact summary: id, name, type,",
        "local start time, distance (km), moving duration, average pace, average/max heart rate,",
        "cadence, ascent; when Garmin has them: elapsed time (if longer than moving time), race flag,",
        "Garmin training load, aerobic/anaerobic training effect and label, seconds in HR zones 1-5,",
        "calories, moderate/vigorous intensity minutes, body battery change, steps, swim SWOLF, pool",
        "length, lengths and strokes, power, mountain-bike grit and flow, a ride's km/h, ascent per hour",
        "and easy (zones 1-2) and hard (zones 4-5) share of the zone time, running form (stride,",
        "ground contact, vertical oscillation and ratio), grade-adjusted pace, best efforts (1k,",
        "mile, 5k, 10k, half, marathon) and run/walk segments. Dates are yyyy-MM-dd. Set raw=true for Garmin's",
        "full JSON. limit is at most 200; names filters the last 200 activities of the date window.",
        "Use it to find activity ids and to compare many activities. For the laps, sets or plan of one",
        "activity, give its id to getActivityLaps, getActivitySets or getActivityWorkouts.",
      ].join("\n"),
      inputSchema: z.object({
        startDate: z.string().describe("Start date yyyy-MM-dd (optional)").optional(),
        endDate: z.string().describe("End date yyyy-MM-dd (optional)").optional(),
        activityType: z
          .string()
          .describe(
            "Activity type key (optional): a parent type such as running or cycling, or a subtype such as trail_running",
          )
          .optional(),
        limit: z.number().int().describe("Max number of activities, default 20").optional(),
        raw: z.boolean().describe("Return Garmin's raw JSON instead of the summary").optional(),
        names: z
          .array(z.string())
          .describe(
            "Activity names (optional): keep only the activities whose name contains one of them, ignoring case",
          )
          .optional(),
      }),
    },
    async (a) =>
      text(
        await tools.listActivities(a.startDate, a.endDate, a.activityType, a.limit, a.raw, a.names),
      ),
  );
  server.registerTool(
    "getActivity",
    {
      _meta: MODEL_ONLY,
      annotations: READ_ONLY,
      description: [
        "Garmin's full JSON for one activity: summaryDTO (start time, distance in metres, duration and",
        "movingDuration in seconds, averageSpeed in m/s, HR, calories, training effect and load,",
        "intensity minutes, Body Battery change, sets and reps of a strength session), splitSummaries",
        "(one total per split type, such as the run and walk segments), the activity type and",
        "metadataDTO (device maker, lap count, personal record flag). Private ids are left out.",
        "Use it for a field that listActivities does not give: listActivities gives the common fields",
        "in km and min/km, for many activities in one call. It has no laps, sets or samples: use",
        "getActivityLaps, getActivitySets or downloadActivityFit for them.",
      ].join("\n"),
      inputSchema: z.object({ activityId }),
    },
    async (a) => text(await tools.getActivity(a.activityId)),
  );
  server.registerTool(
    "getActivityWorkouts",
    {
      _meta: MODEL_ONLY,
      annotations: READ_ONLY,
      description: [
        "The planned workout that an activity followed, as created in Garmin Connect: its steps in",
        "order, each with its intensity (warmup/active/rest/recovery/cooldown), its duration (time in",
        "seconds, reps, or open), its target (cadence, heart rate, pace, or open, with low and high",
        "values), the exercise for strength steps, and the coach's notes. A step with durationType",
        "REPEAT_UNTIL_STEPS_CMPLT repeats the steps from stepIndex durationValue up to it, targetValue",
        "times in all. Use it for the whole plan and its notes. For plan against done (hit or miss),",
        "read the plan field of getActivitySets (strength) or getActivityLaps (runs) instead; a ride",
        "or a swim has no plan field.",
        "An empty list means the activity followed no planned workout. Null fields are left out.",
      ].join("\n"),
      inputSchema: z.object({ activityId }),
    },
    async (a) => text(await tools.getActivityWorkouts(a.activityId)),
  );
  server.registerTool(
    "downloadActivityFit",
    {
      _meta: MODEL_ONLY,
      description: [
        "Download the ORIGINAL .FIT file of an activity and save it on the user's computer.",
        "Returns the absolute path of the saved .fit file (second-by-second HR, cadence, speed, laps).",
        "The file is saved once in the fit folder of the data dir; a later call does not download it",
        "again. Use it only when the user wants the file itself: getActivityLaps and getActivitySets",
        "already read it.",
      ].join("\n"),
      inputSchema: z.object({ activityId }),
    },
    async (a) => text(await tools.downloadActivityFit(a.activityId)),
  );
  server.registerTool(
    "getActivityLaps",
    {
      _meta: MODEL_ONLY,
      description: [
        "Laps of an activity as recorded by the watch (manual laps, auto-lap every km, or workout",
        "steps), read from the original .FIT file. One row per lap: distance (km), timer time,",
        "pace (min/km, foot sports) or speed (km/h), average/max HR, cadence (spm for running),",
        "ascent/descent, average power, running form (gctMs, vertRatioPct, vertOscCm, strideCm),",
        "intensity (active, interval, rest, recovery, warmup, cooldown; the auto laps of a free run can",
        "be interval), lap trigger, and the step of the planned workout (step: the reps of one drill",
        "share it). A swim lap also has metres, swimPace (per 100 m), stroke, lengths, swolf and strokes.",
        "Use it for intervals and per-km splits; getActivity does not have them.",
        "For a run: split (pace of the first and second half, kind, hrDriftPct) and, for a structured",
        "workout, work (reps, pace, avgHR, and the fade of each step with more than one rep, pct). For a",
        "swim: sets, the laps in a row of one distance, stroke and intensity (reps, firstPace, lastPace, pct: above 0 is",
        "slower, firstSwolf, lastSwolf). null is n/a.",
        "For a run, plan is the planned workout that the watch ran (null without one): its name and,",
        "per lap with a step in lap order, the step's target (type, low, high, unit; or zone), done (the",
        "lap in that unit), verdict (hit inside the target, ends included, or miss) and off (how far",
        "outside, in the unit: s/km for pace, above 0 is slower). An open or zone target, a target in",
        "%max or %ftp, a target outside a plausible range, a lap under 15 m or 8 s or a lap without the",
        "value has verdict null.",
      ].join("\n"),
      inputSchema: z.object({ activityId }),
    },
    async (a) => text(await tools.getActivityLaps(a.activityId)),
  );
  server.registerTool(
    "getActivitySets",
    {
      _meta: MODEL_ONLY,
      description: [
        "Strength training sets of an activity, read from the original .FIT file. One entry per",
        "exercise, in the order first done, with its movement category, its primary and secondary",
        "muscles (from Garmin's exercise catalogue) and its active sets: reps,",
        "weight (kg, absent when none was recorded), set time in seconds and the rest after the set",
        "(restSec). Each exercise with weight also has top (the heaviest set of 1 to 12 reps, then the",
        "most reps; without one, the heaviest set) and e1rmKg (the best estimated 1RM, Epley, of its",
        "sets of 1 to 12 reps; null when it has none). Exercise names are stable across sessions, so",
        "they can be used for per-exercise trends. Edits made later in Garmin Connect (renamed",
        "exercises, corrected reps or weights) are not in the .FIT file. Use it for strength sessions;",
        "for runs, rides and swims use getActivityLaps.",
        "plan is the planned workout that the watch ran (null without one): its name and, per planned",
        "exercise and rep plan (a pyramid gives a row per rep plan) in plan order, plannedSets,",
        "plannedReps (low to high; high null is at least low),",
        "doneSets, reps, and verdict (hit or miss, why: sets or reps; extra and over count the done sets",
        "above the plan and above the high end); a warm-up or cool-down row (part) and a notInPlan row",
        "have verdict null. In a rest-pause group (a repeat of one exercise with a rest of 20 s or less",
        "inside it and a longer rest after it), only the first set of each pass is judged on reps.",
        "Such a row has restPause true.",
        "Each planned row also has plannedRestSec: the planned rests right after its sets,",
        "in seconds and plan order (null: an open rest, ended with the lap button; empty: no",
        "rest right after it, such as the first exercise of a superset).",
      ].join("\n"),
      inputSchema: z.object({ activityId }),
    },
    async (a) => text(await tools.getActivitySets(a.activityId)),
  );
  server.registerTool(
    "getHrvRange",
    {
      _meta: MODEL_ONLY,
      annotations: READ_ONLY,
      description: [
        "Overnight HRV for a date range, yyyy-MM-dd: hrvSummaries, one row per night with HRV data",
        "(a night without data has no row), with calendarDate, lastNightAvg (ms, the average of the",
        "night), lastNight5MinHigh, weeklyAvg (the 7-night average), status (BALANCED, UNBALANCED or",
        "LOW) and baseline (balancedLow to balancedUpper: the normal range). Ask at most 28 days in",
        "one call: Garmin may refuse a longer range. Use it for the HRV trend; for the sleep of a",
        "night use getSleep, and for resting HR use getDailyHeartRate or getDailySummary.",
      ].join("\n"),
      inputSchema: z.object({
        fromDate: z.string().describe("From date yyyy-MM-dd"),
        toDate: z.string().describe("To date yyyy-MM-dd"),
      }),
    },
    async (a) => text(await tools.getHrvRange(a.fromDate, a.toDate)),
  );
  server.registerTool(
    "getDailyHeartRate",
    {
      _meta: MODEL_ONLY,
      annotations: READ_ONLY,
      description: [
        "Heart rate of one day, yyyy-MM-dd: restingHeartRate, minHeartRate and maxHeartRate (bpm),",
        "lastSevenDaysAvgRestingHeartRate, and heartRateValues, the samples of the day as [timestamp,",
        "bpm] pairs (several hundred, so the answer is about 13 KB). Use it for the HR curve of a day.",
        "For resting HR over several days use getDailySummary with fromDate and toDate; for the zone",
        "limits use getHeartRateZones.",
      ].join("\n"),
      inputSchema: z.object({ date }),
    },
    async (a) => text(await tools.getDailyHeartRate(a.date)),
  );
  server.registerTool(
    "getSleep",
    {
      _meta: MODEL_ONLY,
      annotations: READ_ONLY,
      description: [
        "Sleep for one night (date: the morning you woke up), or for up to 14 nights (fromDate and",
        "toDate), yyyy-MM-dd, as one compact row per night: bedtime and wake (local HH:mm), hours of",
        "sleep, deep, light, REM and awake, the sleep score and its quality, the sleep need (hours),",
        "average heart rate, average and lowest SpO2, average respiration, awake count, average sleep",
        "stress and Garmin's feedback. Missing values are left out, and a night without sleep data has",
        "only its date. Set raw=true for Garmin's JSON.",
      ].join("\n"),
      inputSchema: dayOrRangeInput.extend({
        raw: z.boolean().describe("Return Garmin's raw JSON instead of the summary").optional(),
      }),
    },
    async (a) =>
      text(
        await dayOrRange(
          a,
          (d) => tools.getSleep(d, a.raw),
          (f, t) => tools.getSleepRange(f, t, a.raw),
        ),
      ),
  );
  server.registerTool(
    "getWeight",
    {
      _meta: MODEL_ONLY,
      annotations: READ_ONLY,
      description: [
        "Weight for a date range, yyyy-MM-dd: the latest weight of each day (with body fat, muscle",
        "and bone mass, BMI and body water when a scale records them), the average of the range, and",
        "the last weight before and the first after the range. Set includeAll=true for every entry",
        "of each day. Weight, muscle mass and bone mass are in grams. The range has no day cap: ask a",
        "trend of months in one call.",
      ].join("\n"),
      inputSchema: z.object({
        fromDate: z.string().describe("From date yyyy-MM-dd"),
        toDate: z.string().describe("To date yyyy-MM-dd"),
        includeAll: z
          .boolean()
          .describe("Every weight entry of each day, not only the latest")
          .optional(),
      }),
    },
    async (a) => text(await tools.getWeight(a.fromDate, a.toDate, a.includeAll)),
  );
  server.registerTool(
    "getBodyBattery",
    {
      _meta: MODEL_ONLY,
      annotations: READ_ONLY,
      description: [
        "Body Battery for up to 14 days, yyyy-MM-dd: for each day how much it charged and drained,",
        "its readings through the day as [timestamp, level] pairs, and the events that changed it",
        "(sleep, activities, stress, naps) with their start, duration and impact, and Garmin's",
        "feedback. Use it to see why Body Battery went up or down. For one number per day with steps",
        "and stress use getDailySummary; for the change of one activity, listActivities.",
      ].join("\n"),
      inputSchema: z.object({
        fromDate: z.string().describe("From date yyyy-MM-dd"),
        toDate: z.string().describe("To date yyyy-MM-dd"),
      }),
    },
    async (a) => text(await tools.getBodyBattery(a.fromDate, a.toDate)),
  );
  server.registerTool(
    "getHeartRateZones",
    {
      _meta: MODEL_ONLY,
      annotations: READ_ONLY,
      description: [
        "The heart rate zones set in Garmin Connect: a list with one entry per sport that has its own",
        "zones (sport DEFAULT for the others), each with trainingMethod (how Garmin sets the zones),",
        "zone1Floor to zone5Floor (the lowest bpm of each zone; a zone ends where the next one",
        "starts, zone 5 at maxHeartRateUsed), maxHeartRateUsed, restingHeartRateUsed and",
        "lactateThresholdHeartRateUsed. It takes no parameters. It gives the limits only: the time in",
        "each zone of an activity is hrZonesSec in listActivities.",
      ].join("\n"),
      inputSchema: z.object({}),
    },
    async () => text(await tools.getHeartRateZones()),
  );
  server.registerTool(
    "getFitnessAge",
    {
      _meta: MODEL_ONLY,
      annotations: READ_ONLY,
      description: [
        "Garmin fitness age for a date, yyyy-MM-dd: fitnessAge, chronologicalAge, achievableFitnessAge",
        "and previousFitnessAge, and components: bodyFat, vigorousDaysAvg and vigorousMinutesAvg (per",
        "week) and rhr (resting HR), each with its value and, when Garmin suggests one, targetValue and",
        "potentialAge (the fitness age at the target). stale is Garmin's flag for an old value. Use it",
        "for fitness age; for the body fat trend use getWeight.",
      ].join("\n"),
      inputSchema: z.object({ date }),
    },
    async (a) => text(await tools.getFitnessAge(a.date)),
  );
  server.registerTool(
    "getDailySummary",
    {
      _meta: MODEL_ONLY,
      annotations: READ_ONLY,
      description:
        "Daily user summary (steps, calories, stress, body battery, resting HR) for one date, or for up to 14 days (fromDate and toDate; the range answer has Garmin's v2 field names), yyyy-MM-dd. Use it for the totals of each day; for sleep use getSleep, for the Body Battery events getBodyBattery, and for the HR samples getDailyHeartRate.",
      inputSchema: dayOrRangeInput,
    },
    async (a) =>
      text(
        await dayOrRange(
          a,
          (d) => tools.getDailySummary(d),
          (f, t) => tools.getDailySummaryRange(f, t),
        ),
      ),
  );
  server.registerTool(
    "garminGet",
    {
      _meta: MODEL_ONLY,
      annotations: READ_ONLY,
      description: [
        "Generic read-only GET on the Garmin Connect Personal API, for endpoints not covered by the",
        "other tools or when a query parameter name has to be adjusted. 'path' is relative and starts",
        "with '/', e.g. /fitnessage-service/fitnessage/v2/2026-10-25 . 'query' is an optional",
        "URL query string without '?', e.g. date=2026-10-25&foo=bar .",
      ].join("\n"),
      inputSchema: z.object({
        path: z.string().describe("Relative API path starting with /"),
        query: z.string().describe("Query string, e.g. a=1&b=2").optional(),
      }),
    },
    async (a) => text(await tools.garminGet(a.path, a.query)),
  );
}
