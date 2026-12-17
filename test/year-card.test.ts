import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GarminApiClient } from "../src/api-client";
import type { YearSummary } from "../src/analytics/year";
import { type CachedRows, GarminDashboard } from "../src/dashboard";
import { DashboardWriter, readBlock } from "../src/dashboard-page";
import { STYLES } from "../src/card/styles";
import { CARD_BUILT_IN } from "../src/card/i18n/built-in";
import { BUILT_IN } from "../src/page/i18n/built-in";
import { type GarminTools, isObject } from "../src/tools";
import { cardOf, cardPage, registerYearCard, YearCards } from "../src/year-card";
import { yearOf } from "../src/year-review";
import { closeAll, connect } from "./elicitation-client";

vi.mock("../src/log", () => ({ log: vi.fn() }));

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "garmin-card-"));
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-26T12:00:00"));
});

afterEach(async () => {
  await closeAll();
  vi.useRealTimers();
  rmSync(dir, { recursive: true, force: true });
});

/** A cached row, as summarize keeps it: a 10 km run of 50 minutes, with a name and a load. */
const row = (id: number, day: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: `Secret loop ${id}`,
  start: `${day} 07:00:00`,
  type: "running",
  sport: "running",
  km: 10,
  duration: "50:00",
  trainingLoad: 120,
  ...extra,
});

const cached: CachedRows = {
  activities: [
    row(1, "2026-03-02", { best: { "10k": "50:00", "5k": "24:00" } }),
    row(2, "2026-03-03", { duration: "48:00", best: { "10k": "48:00", "5k": "24:30" } }),
    row(3, "2026-03-04", {
      name: "Ride 3",
      type: "cycling",
      sport: "cycling",
      km: 40,
      duration: "1:30:00",
    }),
  ],
  hrv: [{ date: "2026-03-02", hrv: 50 }],
  recovery: [{ date: "2026-03-02", rhr: 45 }],
  zones: [{ maxHeartRateUsed: 180 }],
  coverage: {
    activities: { from: "2026-01-01", to: "2026-10-26" },
    hrv: { from: "2026-03-01", to: "2026-03-10" },
    rhr: { from: "2026-03-02", to: "2026-03-02" },
  },
  fillRequests: 1,
  fillStart: "2026-01-01",
  fillDrops: null,
};

/** The keys of a value, at any depth. */
const keysOf = (v: unknown): string[] =>
  Array.isArray(v)
    ? v.flatMap(keysOf)
    : isObject(v)
      ? Object.entries(v).flatMap(([k, x]) => [k, ...keysOf(x)])
      : [];

const recap = (rows: CachedRows = cached) => yearOf(rows, {}, 2026, "2026-10-26");

describe("cardOf", () => {
  it("keeps what the slides show", () => {
    const card = cardOf(recap());
    expect(card).toMatchObject({
      v: 1,
      year: 2026,
      covered: { from: "2026-01-01", to: "2026-10-26" },
      complete: true,
      totals: { sessions: 3, activeDays: 3, km: 60 },
      topWeekday: 0,
      topTimeOfDay: "morning",
    });
    // most hours first: a ride of 1:30 against two runs of 1:38 in all
    expect(card.sports.map((s) => s.sport)).toEqual(["running", "cycling"]);
    // the months to today
    expect(card.months).toHaveLength(10);
    expect(card.biggestMonth?.month).toBe("2026-03");
    expect(card.streaks.days).toEqual({ from: "2026-03-02", to: "2026-03-04", length: 3 });
    // both fields: the exact seconds for the card, the hours that released versions wrote
    expect(card.longest).toMatchObject({
      date: "2026-03-04",
      sport: "cycling",
      hours: 1.5,
      seconds: 5400,
    });
    expect(card.bests.find((b) => b.distance === "10k")).toEqual({
      distance: "10k",
      date: "2026-03-03",
      time: "48:00",
      beat: "50:00",
    });
    // a slower 5 km later in the year sets no best
    expect(card.bests.find((b) => b.distance === "5k")).toMatchObject({
      time: "24:00",
      beat: null,
    });
  });

  it("has no activity name, id, load, HRV or resting HR", () => {
    const card = cardOf(recap());
    const keys = new Set(keysOf(card));
    for (const key of ["name", "id", "hrv", "rhr", "load", "estimatedLoads", "trainingLoad"]) {
      expect(keys).not.toContain(key);
    }
    expect(JSON.stringify(card)).not.toMatch(/Secret|Ride 3/);
  });

  it("leaves out a field that the recap gains later", () => {
    const y = recap();
    const more = {
      ...y,
      secret: 1,
      totals: { ...y.totals, secretTotal: 5 },
      sports: y.sports.map((s) => ({ ...s, secret: 2 })),
      months: y.months.map((m) => ({ ...m, secret: 3 })),
      rhythm: { ...y.rhythm, secret: 4 },
    } as YearSummary;
    expect(keysOf(cardOf(more))).not.toContain("secret");
    expect(keysOf(cardOf(more))).not.toContain("secretTotal");
  });

  it("takes the last best of each known distance, in distance order", () => {
    const y = recap();
    const card = cardOf({
      ...y,
      records: {
        "15k": [{ date: "2026-05-01", time: "1:10:00", previous: null }],
        "10k": [
          { date: "2026-04-01", id: 7, name: "Secret", time: "50:00", previous: null },
          { date: "2026-05-01", id: 8, name: "Secret", time: "48:00", previous: "50:00" },
        ],
        mile: [],
        "1k": [{ date: "2026-02-01", time: "4:00", previous: null }],
      },
    });
    expect(card.bests).toEqual([
      { distance: "1k", date: "2026-02-01", time: "4:00", beat: null },
      { distance: "10k", date: "2026-05-01", time: "48:00", beat: "50:00" },
    ]);
  });

  it("names the month with the most hours, not the one with the most load", () => {
    const rows = {
      ...cached,
      activities: [
        row(1, "2026-03-02", { km: 4, duration: "20:00", trainingLoad: 500 }),
        row(2, "2026-04-02", { type: "cycling", sport: "cycling", km: 60, duration: "3:00:00" }),
      ],
    };
    // the recap picks its top month by load
    expect(recap(rows).biggestMonth?.month).toBe("2026-03");
    expect(cardOf(recap(rows)).biggestMonth).toEqual({ month: "2026-04", hours: 3 });
  });

  it("names the first of two months with the same hours", () => {
    const rows = { ...cached, activities: [row(1, "2026-03-02"), row(2, "2026-05-02")] };
    expect(cardOf(recap(rows)).biggestMonth?.month).toBe("2026-03");
  });

  it.each([
    // a gap of today only: a dashboard update adds it
    [{ from: "2026-01-01", to: "2026-10-25" }, "2026-10-26", true],
    [{ from: "2026-01-01", to: "2026-10-25" }, undefined, false],
    [{ from: "2026-01-02", to: "2026-10-25" }, "2026-10-26", false],
    // a gap that ends today but starts before it: the earlier days are still missing
    [{ from: "2026-01-01", to: "2026-10-23" }, "2026-10-26", false],
  ])(
    "keeps the year complete only when the gap is today (%j, today %s)",
    (covered, today, complete) => {
      const rows = { ...cached, coverage: { ...cached.coverage, activities: covered } };
      expect(cardOf(recap(rows), today).complete).toBe(complete);
    },
  );

  it("gives 0 totals and null highlights for a covered year without sessions", () => {
    const card = cardOf(recap({ ...cached, activities: [] }));
    expect(card).toMatchObject({
      totals: { sessions: 0, km: 0, hours: 0, ascentM: 0 },
      sports: [],
      biggestMonth: null,
      consistentMonth: null,
      streaks: { days: null, weeks: null },
      longest: null,
      bests: [],
      topWeekday: null,
      topTimeOfDay: null,
    });
  });

  it("gives no covered days and an incomplete year without a cache", () => {
    const card = cardOf(
      recap({ ...cached, activities: [], coverage: { activities: null, hrv: null, rhr: null } }),
    );
    expect(card.covered).toBeNull();
    expect(card.complete).toBe(false);
    // a total the cache does not hold is null, never 0
    expect(card.totals).toMatchObject({ sessions: null, km: null, hours: null, ascentM: null });
  });

  it("keeps a year without a cache incomplete on 1 January, when the only gap is today", () => {
    const none = {
      ...cached,
      activities: [],
      coverage: { activities: null, hrv: null, rhr: null },
    };
    const y = yearOf(none, {}, 2026, "2026-01-01");
    expect(y.coverage.missing).toEqual([{ from: "2026-01-01", to: "2026-01-01" }]);
    expect(cardOf(y, "2026-01-01").complete).toBe(false);
  });
});

/** A card template: two theme rules and the three blocks. */
const TEMPLATE =
  "<title>Training year</title>" +
  '<style>a{}:root[data-theme="midnight"]{--bg:#000}:root[data-theme="paper"]{--bg:#fff}</style>' +
  "<script>window.S = /* garmin-settings:start */ null /* garmin-settings:end */;" +
  "window.GARMIN = { data: /* garmin-data:start */ null /* garmin-data:end */, " +
  "languages: /* garmin-languages:start */ {} /* garmin-languages:end */ };</script>";

describe("cardPage", () => {
  const card = cardOf(recap());

  it("keeps only the look of the settings", () => {
    const { page, blocks } = cardPage(
      TEMPLATE,
      card,
      {
        title: "Private title",
        headline: "Private headline",
        exclude: ["names"],
        sports: ["running"],
        theme: "paper",
        themes: ["paper"],
        language: "it",
        languages: ["it", "en"],
      },
      {},
    );
    const look = { theme: "paper", themes: ["paper"], language: "it", languages: ["it", "en"] };
    expect(blocks.settings).toEqual(look);
    expect(readBlock(page, "settings")).toEqual(look);
    expect(page).not.toMatch(/Private/);
    expect(page).toContain("<title>Training year</title>");
    // the CSS of a theme the page does not offer is left out
    expect(page).toContain('[data-theme="paper"]');
    expect(page).not.toContain('[data-theme="midnight"]');
    expect(Object.keys(blocks.languages as object)).toEqual(["it"]);
  });

  it("writes no settings block without a look", () => {
    const { page, blocks } = cardPage(TEMPLATE, card, { exclude: ["names"] }, {});
    expect(blocks.settings).toEqual({});
    expect(readBlock(page, "settings")).toBeNull();
    expect(page).toContain('[data-theme="midnight"]');
  });

  it("writes the card and the units of the profile", () => {
    const { page, blocks } = cardPage(TEMPLATE, card, {}, { units: "statute_us", locale: "en" });
    expect(blocks.data).toEqual({ card, units: "statute_us" });
    expect(readBlock(page, "data")).toEqual(blocks.data);
  });

  it.each([
    ["an unknown unit", { units: "imperial" }],
    ["a unit that is not text", { units: 5 }],
    ["no profile", null],
    ["a profile that is a list", [{ units: "statute_uk" }]],
  ])("writes no units for %s", (_, profile) => {
    expect(cardPage(TEMPLATE, card, {}, profile).blocks.data).toEqual({ card });
  });

  it("writes the style into the data block, next to the units, and only when given", () => {
    const profile = { units: "statute_us" };
    const { blocks, page } = cardPage(TEMPLATE, card, {}, profile, "watch");
    expect(blocks.data).toEqual({ card, units: "statute_us", style: "watch" });
    expect(readBlock(page, "data")).toEqual(blocks.data);
    expect(page).toContain('"style":"watch"');
    const none = cardPage(TEMPLATE, card, {}, profile);
    expect("style" in (none.blocks.data as object)).toBe(false);
    expect(none.page).not.toContain('"style":');
  });

  it("adds the language of the profile", () => {
    const { blocks } = cardPage(TEMPLATE, card, {}, { locale: "de" });
    expect(Object.keys(blocks.languages as object)).toEqual(["de"]);
  });

  it("writes each language with the page texts and the card's own texts", () => {
    const { page, blocks } = cardPage(TEMPLATE, card, { languages: ["it", "de"] }, {});
    expect(readBlock(page, "languages")).toEqual(blocks.languages);
    expect(blocks.languages).toEqual({
      it: { ...BUILT_IN.it, ...CARD_BUILT_IN.it },
      de: { ...BUILT_IN.de, ...CARD_BUILT_IN.de },
    });
  });

  it("escapes a closing tag in the card", () => {
    const odd = { ...card, sports: [{ sport: "</script><b>", sessions: 1, km: null, hours: 1 }] };
    const { page, blocks } = cardPage(TEMPLATE, odd, {}, {});
    expect(page).not.toContain("</script><b>");
    expect(blocks.data.card.sports[0].sport).toBe("</script><b>");
  });
});

/** Saves the cache file that GarminDashboard reads: the rows of `cached`, from `from` to today. */
const saveCache = (from = "2026-01-01", extra: Record<string, unknown> = {}) =>
  writeFileSync(
    join(dir, "dashboard-cache.json"),
    JSON.stringify({
      activitiesSummary: 3,
      activitiesFrom: from,
      activitiesTo: "2026-10-26",
      activities: Object.fromEntries(cached.activities.map((a) => [(a as { id: number }).id, a])),
      hrvFrom: "2026-01-01",
      hrvTo: "2026-10-26",
      hrv: { "2026-03-02": { date: "2026-03-02", hrv: 50 } },
      units: "statute_uk",
      ...extra,
    }),
  );
const savePage = (settings: object, name = "garmin-dashboard.html") =>
  writeFileSync(
    join(dir, name),
    "<script>window.D = /* garmin-data:start */{}/* garmin-data:end */;" +
      `window.S = /* garmin-settings:start */${JSON.stringify(settings)}/* garmin-settings:end */;</script>`,
  );

function parts() {
  const api = { getJson: vi.fn() };
  const dashboard = new GarminDashboard({} as GarminTools, api as unknown as GarminApiClient, dir);
  const writer = new DashboardWriter(
    async () => "{}",
    dir,
    async () => "",
    undefined,
  );
  const template = vi.fn(async () => TEMPLATE);
  return { api, cards: new YearCards(dashboard, writer, dir, template), template };
}

describe("YearCards", () => {
  it("writes the card of the year from the cache, with no Garmin call", async () => {
    saveCache();
    const { api, cards } = parts();
    const r = await cards.write({ year: 2026 });
    expect(r.path).toBe(join(dir, "garmin-year-2026.html"));
    expect(r.missing).toEqual([]);
    expect(r.card.totals.sessions).toBe(3);
    const page = readFileSync(r.path, "utf8");
    expect(readBlock(page, "data")).toEqual({ card: r.card, units: "statute_uk" });
    expect(r.blocks.data).toEqual({ card: r.card, units: "statute_uk" });
    expect(api.getJson).not.toHaveBeenCalled();
    expect(JSON.stringify(page)).not.toMatch(/Secret/);
  });

  // Windows has no owner-only mode bits: a file reads as 0o666 there
  it.skipIf(process.platform === "win32")(
    "writes the card readable by its owner only",
    async () => {
      saveCache();
      const r = await parts().cards.write({ year: 2026 });
      expect(statSync(r.path).mode & 0o777).toBe(0o600);
    },
  );

  it("names the days the cache does not have", async () => {
    saveCache("2026-03-01");
    const r = await parts().cards.write({ year: 2026 });
    expect(r.missing).toEqual([{ from: "2026-01-01", to: "2026-02-28" }]);
    expect(r.card).toMatchObject({ complete: false, covered: { from: "2026-03-01" } });
  });

  it("leaves out a gap of today only, which a dashboard update adds", async () => {
    saveCache("2026-01-01", { activitiesTo: "2026-10-25" });
    const r = await parts().cards.write({ year: 2026 });
    expect(r.missing).toEqual([]);
    expect(r.card).toMatchObject({ complete: true, covered: { to: "2026-10-25" } });
  });

  it("writes an empty card for a year the cache does not have", async () => {
    const r = await parts().cards.write({ year: 2025 });
    expect(r.path).toBe(join(dir, "garmin-year-2025.html"));
    // a value the cache does not hold is null, never 0
    expect(r.card).toMatchObject({ year: 2025, covered: null, totals: { sessions: null } });
    expect(r.missing).toEqual([{ from: "2025-01-01", to: "2025-12-31" }]);
  });

  it("takes the year before until 14 January", async () => {
    vi.setSystemTime(new Date("2027-01-10T12:00:00"));
    const r = await parts().cards.write();
    expect(r.card.year).toBe(2026);
  });

  it("applies the sports and the excluded data of the page", async () => {
    saveCache();
    savePage({ sports: ["running"], theme: "paper", title: "Mine" });
    const r = await parts().cards.write({ year: 2026 });
    expect(r.card.sports.map((s) => s.sport)).toEqual(["running"]);
    expect(r.blocks.settings).toEqual({ theme: "paper" });
  });

  it("reads the page of the path", async () => {
    saveCache();
    savePage({ theme: "paper" }, "other.html");
    const r = await parts().cards.write({ year: 2026, path: "other.html" });
    expect(r.blocks.settings).toEqual({ theme: "paper" });
  });

  it("writes the style into the file and the blocks, and none when it is not given", async () => {
    saveCache();
    const r = await parts().cards.write({ year: 2026, style: "topo" });
    expect(readBlock(readFileSync(r.path, "utf8"), "data")).toMatchObject({ style: "topo" });
    expect(r.blocks.data.style).toBe("topo");
    const plain = await parts().cards.write({ year: 2026 });
    expect("style" in plain.blocks.data).toBe(false);
  });

  it("writes no file for a page that does not exist", async () => {
    saveCache();
    const { cards, template } = parts();
    await expect(cards.write({ year: 2026, path: "typo.html" })).rejects.toThrow();
    expect(existsSync(join(dir, "garmin-year-2026.html"))).toBe(false);
    expect(template).not.toHaveBeenCalled();
  });
});

/** A client of a server with showYearCard only. */
async function open() {
  const { cards, template } = parts();
  const { client } = await connect("2026-07-28", undefined, (server) =>
    registerYearCard(server, cards, template),
  );
  return client;
}

describe("showYearCard", () => {
  it("is listed with its page, and is not read-only: it writes a file", async () => {
    const tool = (await (await open()).listTools()).tools.find((t) => t.name === "showYearCard");
    expect(tool).toMatchObject({
      _meta: { ui: { visibility: ["model"], resourceUri: "ui://garmin-personal/year-card.html" } },
    });
    expect(tool?.annotations?.readOnlyHint).toBeUndefined();
    expect(tool?.description).toContain("no Garmin call");
  });

  it("returns the path and the missing days, and the blocks for the page", async () => {
    saveCache("2026-03-01");
    const r = await (await open()).callTool({ name: "showYearCard", arguments: { year: 2026 } });
    const text = (r.content as { text: string }[])[0].text;
    expect(JSON.parse(text)).toEqual({
      path: join(dir, "garmin-year-2026.html"),
      year: 2026,
      sessions: 3,
      missing: [{ from: "2026-01-01", to: "2026-02-28" }],
    });
    // the blocks go to the page only: the text holds no card
    expect(text).not.toContain("bests");
    expect(r.structuredContent).toMatchObject({ data: { card: { year: 2026 } }, settings: {} });
  });

  it.each(STYLES)("accepts the style %s and passes it to the card", async (style) => {
    saveCache();
    const r = await (
      await open()
    ).callTool({
      name: "showYearCard",
      arguments: { year: 2026, style },
    });
    expect(r.isError).toBeFalsy();
    expect(r.structuredContent).toMatchObject({ data: { style } });
    expect(
      readBlock(readFileSync(join(dir, "garmin-year-2026.html"), "utf8"), "data"),
    ).toMatchObject({ style });
  });

  it("refuses a style it does not have, and names the styles", async () => {
    const r = await (
      await open()
    ).callTool({
      name: "showYearCard",
      arguments: { year: 2026, style: "podium" },
    });
    expect(r.isError).toBe(true);
    expect((r.content as { text: string }[])[0].text).toContain("scoreboard");
    expect(existsSync(join(dir, "garmin-year-2026.html"))).toBe(false);
  });

  it("describes the style for any assistant, with the 8 styles and the default", async () => {
    const tool = (await (await open()).listTools()).tools.find((t) => t.name === "showYearCard");
    const props = tool?.inputSchema.properties as Record<string, { description: string }>;
    for (const id of STYLES) expect(props.style.description).toContain(id);
    expect(props.style.description).toContain("else classic");
  });

  it.each([1999, 2027, 2026.5])("refuses the year %s", async (year) => {
    const r = await (await open()).callTool({ name: "showYearCard", arguments: { year } });
    expect(r.isError).toBe(true);
    expect(existsSync(join(dir, `garmin-year-${year}.html`))).toBe(false);
  });

  it("serves the card page", async () => {
    const r = await (await open()).readResource({ uri: "ui://garmin-personal/year-card.html" });
    expect(r.contents).toEqual([
      {
        uri: "ui://garmin-personal/year-card.html",
        mimeType: "text/html;profile=mcp-app",
        text: TEMPLATE,
      },
    ]);
  });
});

const read = (id: string) =>
  readFileSync(join(__dirname, "..", "src", "card", "styles", `${id}.css`), "utf8");
const noComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, "");

describe("the style sheets", () => {
  const sheets = STYLES.filter((id) => id !== "classic");
  it("has one sheet for each style but classic, and the build lists the same", () => {
    const files = readdirSync(join(__dirname, "..", "src", "card", "styles")).toSorted();
    expect(files).toEqual(sheets.map((id) => `${id}.css`).toSorted());
    // the build script is .mjs and cannot import STYLES: this keeps its list in step
    const script = readFileSync(join(__dirname, "..", "scripts", "build-template.mjs"), "utf8");
    const listed = /const STYLE_IDS = \[([^\]]*)\]/.exec(script)?.[1] ?? "";
    expect([...listed.matchAll(/"(\w+)"/g)].map((m) => m[1])).toEqual(sheets);
  });

  it("scopes every rule to its own style, and leaves the controls alone", () => {
    // so that one style never restyles another, nor the menu, the dialog or the status line
    for (const id of sheets) {
      const selectors = [...noComments(read(id)).matchAll(/([^{}]+)\{/g)]
        .map((m) => m[1].trim())
        // a font face is global but restyles nothing; any other at-rule (a @keyframes rise would
        // replace the one of card.css for every style) fails the scope below
        .filter((s) => s !== "@font-face")
        .flatMap((s) => s.split(/,(?![^(]*\))/))
        .map((s) => s.trim());
      expect(selectors.length).toBeGreaterThan(5);
      for (const s of selectors) {
        expect(s, id).toMatch(new RegExp(`^:root\\[data-style="${id}"\\]\\s`));
        expect(s).not.toMatch(/\.ctl|\.menu|dialog|\.status/);
      }
    }
  });

  it("gives each font face a family that no other sheet names", () => {
    // a face is global: a family that card.css or another style also names would change its font
    const card = noComments(readFileSync(join(__dirname, "..", "src", "card", "card.css"), "utf8"));
    for (const id of sheets) {
      const families = [
        ...noComments(read(id)).matchAll(/@font-face\s*\{[^}]*font-family:([^;]+);/g),
      ];
      for (const [, family] of families) {
        const others = [card, ...sheets.filter((s) => s !== id).map((s) => noComments(read(s)))];
        expect(
          others.filter((css) => css.includes(family.trim())),
          `${id}: ${family}`,
        ).toEqual([]);
      }
    }
  });

  it("keeps the shrunk poster fallbacks after the condensed faces and before system-ui", () => {
    // a wider face placed before a shrunk one would win and overflow "2025" on Linux, Android, ChromeOS
    const css = noComments(read("poster"));
    for (const family of ["Poster Wide", "Poster Roboto"]) {
      const face = css.match(new RegExp(`@font-face\\s*\\{[^}]*"${family}"[^}]*\\}`))?.[0] ?? "";
      expect(face, family).toMatch(/font-weight:\s*700/);
      expect(Number(/size-adjust:\s*(\d+)%/.exec(face)?.[1]), family).toBeLessThan(100);
    }
    const stack = /\.big,[^{]*\{\s*font-family:([^;]+);/.exec(css)?.[1] ?? "";
    expect([...stack.matchAll(/"([^"]+)"|(system-ui)/g)].map((m) => m[1] ?? m[2])).toEqual([
      "DIN Condensed",
      "Bahnschrift Condensed",
      "Poster Wide",
      "Poster Roboto",
      "system-ui",
    ]);
  });

  it("stays in what the video can draw", () => {
    // the video draws solid fills, borders and text: a gradient, shadow, filter, transform or url() would show on the page only
    const banned = /gradient\(|box-shadow|filter:|transform:|text-transform|writing-mode|url\(/;
    // the one exception: the video hatches a month without data, so its rule may hatch it on the page
    const none = /[^{}]*s\.none[^{}]*\{[^}]*\}/g;
    for (const id of sheets) {
      const css = noComments(read(id));
      expect(css.replace(none, ""), id).not.toMatch(banned);
      for (const rule of css.match(none) ?? [])
        expect(rule.replaceAll("repeating-linear-gradient(", ""), id).not.toMatch(banned);
    }
  });
});
