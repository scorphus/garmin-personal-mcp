import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, join, posix, win32 } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  DashboardWriter,
  inFolder,
  localTarget,
  readBlock,
  registerDashboardWriter,
  writeBlock,
} from "../src/dashboard-page";
import { en } from "../src/page/i18n/en";
import { type Answer, closeAll, connect, type Era } from "./elicitation-client";

const template = `<!doctype html>
<meta name="garmin-template" content="bbbbbbbbbbbbbbbb">
<script>
window.GARMIN = {
  data: /* garmin-data:start */null/* garmin-data:end */,
  layout: /* garmin-layout:start */null/* garmin-layout:end */,
  widgets: /* garmin-widgets:start */[]/* garmin-widgets:end */,
  i18n: /* garmin-i18n:start */{}/* garmin-i18n:end */,
};
</script>
`;

describe("readBlock", () => {
  it.each([
    [
      "the first block",
      "/* garmin-data:start */1/* garmin-data:end *//* garmin-data:start */2/* garmin-data:end */",
      1,
    ],
    [
      "spaces and line ends in the comments",
      "/*\n garmin-data:start  */[2]/*garmin-data:end\n*/",
      [2],
    ],
    [
      "the end comment after the start comment",
      "/* garmin-data:end *//* garmin-data:start */3/* garmin-data:end */",
      3,
    ],
    ["no start comment", "1/* garmin-data:end */", undefined],
    ["no end comment", "/* garmin-data:start */1", undefined],
    [
      "an end comment before the start comment only",
      "/* garmin-data:end *//* garmin-data:start */1",
      undefined,
    ],
    ["another block", "/* garmin-layout:start */1/* garmin-layout:end */", undefined],
    [
      "the end comment of another block",
      "/* garmin-data:start */1/* garmin-layout:end */",
      undefined,
    ],
    ["an empty page", "", undefined],
  ])("reads a page with %s", (_name, page, value) => {
    expect(readBlock(page, "data")).toEqual(value);
  });

  it("refuses two start comments before one end comment", () => {
    const page = "/* garmin-data:start */1/* garmin-data:start */2/* garmin-data:end */";
    expect(() => readBlock(page, "data")).toThrow("not valid JSON");
  });

  // with a search from each start comment, this page takes more than 10 seconds
  it("reads a long page with many start comments and no end comment", () => {
    const before = performance.now();
    expect(readBlock("/* garmin-data:start */".repeat(40_000), "data")).toBeUndefined();
    expect(performance.now() - before).toBeLessThan(2_000);
  });
});

const data = {
  start: "2026-08-03",
  end: "2026-10-26",
  weeks: 12,
  activities: [],
  previousActivities: [],
  hrv: [],
  recovery: [],
};

let dir: string;
let file: string;
let writer: DashboardWriter;

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), "dashboard-edit-"));
  file = join(dir, "garmin-dashboard.html");
  writer = new DashboardWriter(
    async () => JSON.stringify(data),
    dir,
    async () => template,
  );
  await writer.write({});
});

const page = () => readFileSync(file, "utf8");
const layout = () =>
  readBlock(page(), "layout") as { rev: string; base: string; boards: Record<string, unknown[]> };
const seen = () => (layout() as { seen?: unknown }).seen;
const widget = { id: "longest-ride", title: "Longest ride", code: "el.textContent = 'x';" };

describe("editDashboard", () => {
  it("only reads without changes: catalogue, widget API, layout, widgets, languages", async () => {
    const before = statSync(file).mtimeMs;
    const r = await writer.edit({});
    expect(r.changed).toBe(false);
    expect(r.catalogue.find((c) => c.id === "kpis")).toMatchObject({ title: "Overview", span: 3 });
    expect(r.widgetApi).toContain("ctx.activities");
    expect(r).not.toHaveProperty("englishTexts");
    expect(statSync(file).mtimeMs).toBe(before);
  });

  it("gives the English texts to translate when asked", async () => {
    const r = await writer.edit({ englishTexts: true });
    expect(r.englishTexts).toEqual(en);
  });

  it("saves a layout with a new rev, and drops what it cannot use", async () => {
    const rev = layout().rev;
    const r = await writer.edit({
      layout: { base: "blank", boards: { all: [{ id: "a", widget: "hrv", span: 9 }, "x"] } },
    });
    expect(r.changed).toBe(true);
    expect(layout()).toMatchObject({
      base: "blank",
      boards: { all: [{ id: "a", widget: "hrv", span: 3 }] },
    });
    expect(layout().rev).not.toBe(rev);
  });

  describe("seen record", () => {
    const board = [{ id: "hrv", widget: "hrv", span: 1 }];
    const given = { base: "preset", boards: { all: board }, seen: { all: ["kpis", "hrv"] } };

    it("keeps the record of a given layout and returns it", async () => {
      const r = await writer.edit({ layout: given });
      expect(seen()).toEqual({ all: ["kpis", "hrv"] });
      expect(r.layout.seen).toEqual({ all: ["kpis", "hrv"] });
    });

    it("keeps the record of the saved page through a place", async () => {
      await writer.edit({ layout: given });
      await writer.edit({ place: [{ board: "all", widget: "calendar" }] });
      expect(seen()).toEqual({ all: ["kpis", "hrv"] });
    });

    it("stamps a board that a place lists for the first time", async () => {
      await writer.edit({ layout: given });
      await writer.edit({ place: [{ board: "recovery", widget: "calendar" }] });
      expect(seen()).toMatchObject({ all: ["kpis", "hrv"] });
      expect(seen()).toHaveProperty("recovery", [
        "readiness",
        "fitnessAge",
        "warningSigns",
        "loadVsRecovery",
        "hrv",
        "restingHr",
        "sleep",
        "sleepNeed",
        "bedtime",
        "bodyBattery",
        "stress",
        "recoveryTrend",
      ]);
    });

    it("cleans a bad record of a given layout and still saves it", async () => {
      await writer.edit({
        layout: { boards: { all: board }, seen: { all: [1, "x", "x"], run: ["y"], hrv: "z" } },
      });
      expect(seen()).toEqual({ all: ["x"] });
    });
  });

  it("places a widget at the end of a board that still shows its preset", async () => {
    await writer.edit({ place: [{ board: "running", widget: "weeklyVolume", span: 2 }] });
    const run = layout().boards.running as { widget: string }[];
    expect(run.at(0)).toMatchObject({ widget: "typeKpis" });
    expect(run.at(-1)).toEqual({ id: "weeklyVolume", widget: "weeklyVolume", span: 2 });
  });

  it("places a widget on the Recovery board, after its preset", async () => {
    await writer.edit({ place: [{ board: "recovery", widget: "calendar", span: 1 }] });
    const recovery = layout().boards.recovery as { widget: string }[];
    expect(recovery.at(0)).toMatchObject({ widget: "readiness" });
    expect(recovery.at(-1)).toMatchObject({ widget: "calendar", span: 1 });
  });

  it("places a widget on the Year board, after its preset", async () => {
    await writer.edit({
      widgets: [{ ...widget, types: ["year"] }],
      place: [{ board: "year", widget: "longest-ride", span: 2 }],
    });
    const year = layout().boards.year as { widget: string }[];
    expect(year.at(0)).toMatchObject({ widget: "yearTotals" });
    expect(year.at(-1)).toMatchObject({ widget: "longest-ride", span: 2 });
    expect(readBlock(page(), "widgets")).toMatchObject([{ types: ["year"] }]);
  });

  it("names the Year board among the boards of a refused place", async () => {
    await expect(writer.edit({ place: [{ board: "chess", widget: "kpis" }] })).rejects.toThrow(
      "Unknown board chess: use all, recovery, year, running,",
    );
  });

  it("places a widget on the board of any SDK sport", async () => {
    await writer.edit({
      widgets: [{ ...widget, types: ["alpineSkiing"] }],
      place: [{ board: "alpineSkiing", widget: "typeKpis" }],
    });
    expect(layout().boards.alpineSkiing.at(-1)).toMatchObject({ widget: "typeKpis" });
    expect(readBlock(page(), "widgets")).toMatchObject([{ types: ["alpineSkiing"] }]);
  });

  it("adds, replaces and removes a custom widget, also from the boards", async () => {
    await writer.edit({ widgets: [widget], place: [{ board: "all", widget: "longest-ride" }] });
    expect(readBlock(page(), "widgets")).toEqual([{ ...widget, span: 1 }]);
    await writer.edit({
      widgets: [{ ...widget, title: "Longest ride ever", span: 2, types: ["cycling"] }],
    });
    expect(readBlock(page(), "widgets")).toEqual([
      { ...widget, title: "Longest ride ever", span: 2, types: ["cycling"] },
    ]);
    await writer.edit({ removeWidgets: ["longest-ride"] });
    expect(readBlock(page(), "widgets")).toEqual([]);
    expect(
      (layout().boards.all as { widget: string }[]).some((i) => i.widget === "longest-ride"),
    ).toBe(false);
  });

  it("keeps marker text in widget code inside its block", async () => {
    const code = "el.textContent = '/* garmin-widgets:end */ </script>';";
    await writer.edit({ widgets: [{ ...widget, code }] });
    await writer.write({});
    expect((readBlock(page(), "widgets") as { code: string }[])[0].code).toBe(code);
  });

  it("refuses a custom widget with a built-in id, a bad id, no code or an unknown type", async () => {
    await expect(writer.edit({ widgets: [{ ...widget, id: "kpis" }] })).rejects.toThrow(/built-in/);
    await expect(writer.edit({ widgets: [{ ...widget, id: "Bad Id" }] })).rejects.toThrow(/id/);
    await expect(writer.edit({ widgets: [{ ...widget, code: "" }] })).rejects.toThrow(/code/);
    for (const title of ["", " ", "x".repeat(61)]) {
      await expect(writer.edit({ widgets: [{ ...widget, title }] })).rejects.toThrow(
        "A widget title needs 1 to 60 characters",
      );
    }
    await expect(writer.edit({ widgets: [{ ...widget, types: ["chess"] }] })).rejects.toThrow(
      /chess/,
    );
    await expect(writer.edit({ place: [{ board: "all", widget: "nope" }] })).rejects.toThrow(
      /nope/,
    );
    await expect(writer.edit({ place: [{ board: "chess", widget: "kpis" }] })).rejects.toThrow(
      /chess/,
    );
    await expect(
      writer.edit({ place: [{ board: "all", widget: "kpis", type: "paddle" }] }),
    ).rejects.toThrow(/paddle/);
    const result = await writer.edit({
      place: [{ board: "all", widget: "kpis", type: "running" }],
    });
    expect(result.changed).toBe(true);
    const all = layout().boards.all as { widget: string; type?: string }[];
    expect(all.at(-1)).toMatchObject({ widget: "kpis", type: "running" });
  });

  it("adds a language, and lists the texts it still misses", async () => {
    const r = await writer.edit({
      languages: { de: { title: "Training + Erholung", "window.last": "Letzte {n}" } },
    });
    expect(readBlock(page(), "i18n")).toEqual({
      de: { title: "Training + Erholung", "window.last": "Letzte {n}" },
    });
    expect(r.languages.de.missing).toHaveLength(Object.keys(en).length - 2);
    // a later call adds texts to the same language
    await writer.edit({ languages: { de: { na: "k. A." } } });
    expect(Object.keys((readBlock(page(), "i18n") as Record<string, object>).de)).toHaveLength(3);
    // the update reply lists the missing texts too
    expect((await writer.write({})).languages?.de.missing).toHaveLength(Object.keys(en).length - 3);
  });

  it("removes an added language", async () => {
    await writer.edit({ languages: { de: { title: "Training + Erholung" } } });
    const r = await writer.edit({ removeLanguages: ["de"] });
    expect(r.changed).toBe(true);
    expect(readBlock(page(), "i18n")).toEqual({});
    expect(r.languages).not.toHaveProperty("de");
  });

  it("saves nothing when the settings block of the page is damaged", async () => {
    writeFileSync(
      file,
      page().replace(
        "  i18n:",
        "  s: /* garmin-settings:start */{bad/* garmin-settings:end */,\n  i18n:",
      ),
    );
    const before = page();
    await expect(writer.edit({ place: [{ board: "all", widget: "kpis" }] })).rejects.toThrow(
      /garmin-settings.*garmin-dashboard\.html/,
    );
    expect(page()).toBe(before);
  });

  it.each(["layout", "widgets", "i18n"] as const)(
    "names the file when the %s block is damaged",
    async (block) => {
      writeFileSync(
        file,
        page().replace(
          new RegExp(`(garmin-${block}:start \\*/)[\\s\\S]*?(/\\* garmin-${block}:end)`),
          "$1{bad$2",
        ),
      );
      await expect(writer.edit({})).rejects.toThrow(
        new RegExp(`garmin-${block}.*garmin-dashboard\\.html`),
      );
    },
  );

  it("refuses names that every object has", async () => {
    const before = page();
    await expect(writer.edit({ removeLanguages: ["toString"] })).rejects.toThrow(/toString/);
    await expect(writer.edit({ languages: { de: { constructor: "x" } } })).rejects.toThrow(
      /unknown text constructor/,
    );
    expect(page()).toBe(before);
  });

  it("refuses to remove a language that the page did not add", async () => {
    await expect(writer.edit({ removeLanguages: ["fr"] })).rejects.toThrow(/fr/);
  });

  it("refuses unknown texts, a changed placeholder and a bad language code", async () => {
    await expect(writer.edit({ languages: { de: { nope: "x" } } })).rejects.toThrow(/nope/);
    await expect(writer.edit({ languages: { de: { "window.last": "Letzte" } } })).rejects.toThrow(
      /\{n\}/,
    );
    await expect(writer.edit({ languages: { German: { title: "x" } } })).rejects.toThrow(/German/);
    for (const title of [" ", "x".repeat(501)]) {
      await expect(writer.edit({ languages: { de: { title } } })).rejects.toThrow(
        "title: 1 to 500 characters",
      );
    }
  });

  it("works only on a dashboard from the template", async () => {
    writeFileSync(
      file,
      "<script>const D = /* garmin-data:start */null/* garmin-data:end */;</script>",
    );
    await expect(writer.edit({ place: [{ board: "all", widget: "kpis" }] })).rejects.toThrow(
      /layout/,
    );
    await expect(writer.edit({ path: "none.html" })).rejects.toThrow(/writeDashboard/);
  });

  it("keeps the languages when the template is upgraded", async () => {
    await writer.edit({ languages: { de: { title: "Training + Erholung" } } });
    writeFileSync(file, page().replace("bbbbbbbbbbbbbbbb", "aaaaaaaaaaaaaaaa"));
    expect((await writer.write({})).page).toBe("upgraded");
    expect(readBlock(page(), "i18n")).toEqual({ de: { title: "Training + Erholung" } });
  });

  it("keeps the added languages when the page gets a new layout", async () => {
    await writer.edit({ languages: { nl: { title: "Training en herstel" } } });
    await writer.write({ layout: "blank" });
    expect(readBlock(page(), "i18n")).toEqual({ nl: { title: "Training en herstel" } });
  });

  it("writes a new layout over a broken language block", async () => {
    writeFileSync(
      file,
      page().replace(/garmin-i18n:start \*\/.*?\/\*/, "garmin-i18n:start */{oops/*"),
    );
    await writer.write({ layout: "preset" });
    expect(readBlock(page(), "i18n")).toEqual({});
  });

  it("gives a new layout no languages from a page without a language block or not from the template", async () => {
    writeFileSync(file, page().replace(/\n {2}i18n: .*\n/, "\n"));
    expect(readBlock(page(), "i18n")).toBeUndefined();
    await writer.write({ layout: "preset" });
    expect(readBlock(page(), "i18n")).toEqual({});
    const own =
      '<script>/* garmin-data:start */null/* garmin-data:end */ /* garmin-i18n:start */{"nl":{"title":"x"}}/* garmin-i18n:end */</script>';
    await writer.write({ page: own });
    await writer.write({ layout: "preset" });
    expect(readBlock(page(), "i18n")).toEqual({});
  });
});

const libraryFile = () => join(dir, "widgets.json");
const library = () => JSON.parse(readFileSync(libraryFile(), "utf8")) as { id: string }[];
const ids = (p: string) => (readBlock(p, "widgets") as { id: string }[]).map((w) => w.id);
const coach = () => readFileSync(join(dir, "coach.html"), "utf8");
/** Gives the page a custom widget too deep to write back: JSON.stringify overflows the stack. */
const deepWidgets = () =>
  writeFileSync(
    file,
    page().replace(
      /(garmin-widgets:start \*\/).*?(\/\* garmin-widgets:end)/s,
      (_, a: string, b: string) =>
        `${a}[{"id":"mine","title":"T","code":"x","x":${"[".repeat(200_000)}${"]".repeat(200_000)}}]${b}`,
    ),
  );

describe("widget library", () => {
  it("does not start the library from a widgets block too deep to write back", async () => {
    deepWidgets();
    await expect(writer.edit({ widgets: [widget] })).rejects.toThrow(
      `The garmin-widgets block of the page is too deeply nested to write back in ${file}: correct the block in the file, or give writeDashboard a new layout`,
    );
    expect(existsSync(libraryFile())).toBe(false);
  });

  it("keeps the library as it is when the page cannot take the change", async () => {
    await writer.edit({ widgets: [widget] });
    const before = readFileSync(libraryFile(), "utf8");
    deepWidgets();
    await expect(
      writer.edit({ widgets: [{ ...widget, id: "second", title: "Second" }] }),
    ).rejects.toThrow("garmin-widgets block");
    expect(readFileSync(libraryFile(), "utf8")).toBe(before);
  });

  it("saves a new custom widget in the library", async () => {
    const r = await writer.edit({ widgets: [widget] });
    expect(library()).toEqual([{ ...widget, span: 1 }]);
    expect(r.customWidgets).toEqual([
      { id: "longest-ride", title: "Longest ride", span: 1, library: true },
    ]);
  });

  it("gives the library to a new page and to a page rebuilt from the template, not placed", async () => {
    await writer.edit({ widgets: [widget], place: [{ board: "all", widget: "longest-ride" }] });
    await writer.write({ path: "coach.html" });
    expect(ids(coach())).toEqual(["longest-ride"]);
    await writer.write({ layout: "blank" });
    expect(ids(page())).toEqual(["longest-ride"]);
    expect(JSON.stringify(layout().boards)).not.toContain("longest-ride");
  });

  it("brings a changed widget to the other pages on their next write", async () => {
    await writer.edit({ widgets: [widget] });
    await writer.write({ path: "coach.html" });
    await writer.edit({ widgets: [{ ...widget, title: "Longest ride ever" }] });
    await writer.write({ path: "coach.html" });
    expect((readBlock(coach(), "widgets") as { title: string }[])[0].title).toBe(
      "Longest ride ever",
    );
  });

  const pageOnly = { id: "page-only", title: "Page only", code: "x", span: 1 };
  /** Gives the page a widget that is not in the library, as a page from somebody else or an old page has. */
  const givePageOnly = (list: unknown[] = [pageOnly]) =>
    writeFileSync(file, writeBlock(page(), "widgets", list));

  // the code of a page can come from somebody else: only the user lets it run in every page
  it.each<[string, () => Promise<unknown>]>([
    ["an update", () => writer.write({})],
    ["a new layout", () => writer.write({ layout: "preset" })],
    ["a preview", () => writer.preview({})],
    ["the chat view", () => writer.view({})],
    ["a read", () => writer.edit({})],
    ["an edit", () => writer.edit({ place: [{ board: "all", widget: "page-only" }] })],
    ["the check of an edit", () => writer.removals({ forgetWidgets: ["page-only"] })],
  ])("does not start the library from the widgets of a page at %s", async (_name, run) => {
    givePageOnly();
    await run();
    expect(existsSync(libraryFile())).toBe(false);
    await writer.write({ path: "coach.html" });
    expect(ids(coach())).toEqual([]);
    expect(ids(page())).toEqual(["page-only"]);
  });

  it("does not start the library from a page that the assistant wrote", async () => {
    const own = `<script>/* garmin-data:start */null/* garmin-data:end */ /* garmin-widgets:start */${JSON.stringify([pageOnly])}/* garmin-widgets:end */</script>`;
    await writer.write({ page: own });
    await writer.write({});
    expect((await writer.view({})).blocks.widgets).toEqual([]);
    expect(existsSync(libraryFile())).toBe(false);
    expect(ids(page())).toEqual(["page-only"]);
    await writer.write({ layout: "preset" });
    expect(existsSync(libraryFile())).toBe(false);
    expect(ids(page())).toEqual([]);
  });

  it("saves only the new widget when a page has others: the first save is not a start", async () => {
    givePageOnly();
    await writer.edit({ widgets: [widget] });
    expect(library().map((w) => w.id)).toEqual(["longest-ride"]);
    await writer.edit({ widgetTexts: { "page-only": { de: { title: "Nur hier" } } } });
    expect(library().map((w) => w.id)).toEqual(["longest-ride"]);
    expect(ids(page())).toEqual(["page-only", "longest-ride"]);
  });

  it("keeps the widgets that only the page has next to the library, also after a new layout", async () => {
    givePageOnly();
    put([{ ...widget, span: 1 }]);
    expect((await writer.view({})).blocks.widgets).toHaveLength(2);
    await writer.write({});
    expect(ids(page())).toEqual(["page-only", "longest-ride"]);
    const r = await writer.edit({ place: [{ board: "all", widget: "page-only" }] });
    expect(r.customWidgets.map((w) => [w.id, w.library])).toEqual([
      ["page-only", false],
      ["longest-ride", true],
    ]);
    await writer.write({ layout: "blank" });
    expect(ids(page())).toEqual(["page-only", "longest-ride"]);
    expect(JSON.stringify(layout().boards)).not.toContain("page-only");
  });

  it("takes only the widgets that can run into a new layout, so that it stays the way out", async () => {
    givePageOnly([pageOnly, null, { ...pageOnly, id: "kpis" }, { id: "no-code" }]);
    put([{ ...widget, span: 1 }]);
    await writer.write({ layout: "preset" });
    expect(ids(page())).toEqual(["page-only", "longest-ride"]);
  });

  it("removes a widget from the page only, or forgets it everywhere", async () => {
    await writer.edit({ widgets: [widget], place: [{ board: "all", widget: "longest-ride" }] });
    await writer.edit({ removeWidgets: ["longest-ride"] });
    expect(ids(page())).toEqual([]);
    expect(library()).toHaveLength(1);
    await writer.write({});
    expect(ids(page())).toEqual(["longest-ride"]);
    await writer.edit({ forgetWidgets: ["longest-ride"] });
    expect(ids(page())).toEqual([]);
    expect(library()).toEqual([]);
  });

  it("stops at a library it cannot read, and leaves it as it is", async () => {
    writeFileSync(libraryFile(), "{ not json");
    await expect(writer.edit({ widgets: [widget] })).rejects.toThrow(/widgets\.json/);
    await expect(writer.write({ layout: "preset" })).rejects.toThrow(/widgets\.json/);
    writeFileSync(libraryFile(), JSON.stringify([{ ...widget, id: "kpis" }]));
    expect(await writer.edit({})).toMatchObject({
      skippedWidgets: [{ id: "kpis", problem: expect.stringContaining("built-in") }],
    });
    expect(readFileSync(libraryFile(), "utf8")).toContain("kpis");
    writeFileSync(libraryFile(), "{}");
    await expect(writer.edit({})).rejects.toThrow(/not a list of widgets/);
  });

  it("reads a page whose widgets block is null as a page without widgets", async () => {
    writeFileSync(
      file,
      page().replace("/* garmin-widgets:start */[]", "/* garmin-widgets:start */null"),
    );
    await writer.write({});
    expect(readBlock(page(), "widgets")).toEqual([]);
    expect(statSync(libraryFile(), { throwIfNoEntry: false })).toBeUndefined();
  });

  it("stops when the library cannot be read at all", async () => {
    mkdirSync(libraryFile());
    await expect(writer.edit({ widgets: [widget] })).rejects.toThrow(/EISDIR/);
  });
});

const put = (list: unknown) => writeFileSync(libraryFile(), JSON.stringify(list));
const onAll = (w: string) =>
  (layout().boards.all as { widget: string }[]).some((i) => i.widget === w);
const raw = () => JSON.parse(readFileSync(libraryFile(), "utf8")) as unknown[];

describe("a library entry that cannot be used", () => {
  const good = { ...widget, span: 1 };
  const bad = { ...widget, id: "hrv" };
  const another = { ...widget, id: "another-ride" };
  const skipped = { id: "hrv", problem: expect.stringContaining("built-in") };

  it("goes on without the entry, and says which one it skipped", async () => {
    put([good, bad]);
    const r = await writer.write({});
    expect(ids(page())).toEqual(["longest-ride"]);
    expect(r.skippedWidgets).toEqual([skipped]);
  });

  it("keeps the entry in the file when the library is saved", async () => {
    put([good, bad]);
    await writer.write({});
    await writer.edit({ widgets: [another] });
    const saved = raw();
    expect(saved).toHaveLength(3);
    expect(saved).toContainEqual(bad);
  });

  it("does not bring old bad entries back into a new library file", async () => {
    put([good, bad]);
    expect((await writer.edit({})).skippedWidgets).toEqual([skipped]);
    unlinkSync(libraryFile());
    const r = await writer.edit({ widgets: [another] });
    expect(r).not.toHaveProperty("skippedWidgets");
    expect(raw()).not.toContainEqual(bad);
  });

  it("drops the entry when it is forgotten", async () => {
    put([good, bad]);
    await writer.write({});
    const r = await writer.edit({ forgetWidgets: ["hrv"] });
    expect(raw()).toEqual([good]);
    expect(r).not.toHaveProperty("skippedWidgets");
    expect(await writer.write({})).not.toHaveProperty("skippedWidgets");
  });

  it("skips an entry that is not an object, as (no id), and keeps it", async () => {
    put([good, null, 3]);
    const r = await writer.write({});
    expect(r.skippedWidgets).toEqual([
      { id: "(no id)", problem: expect.any(String) },
      { id: "(no id)", problem: expect.any(String) },
    ]);
    await writer.edit({ widgets: [another] });
    expect(raw()).toEqual([good, { ...another, span: 1 }, null, 3]);
  });

  it("still stops at a file that is not JSON or not a list, and leaves it as it is", async () => {
    for (const text of ["{ not json", "{}"]) {
      writeFileSync(libraryFile(), text);
      await expect(writer.write({})).rejects.toThrow(/widgets\.json/);
      expect(readFileSync(libraryFile(), "utf8")).toBe(text);
    }
  });

  it("has no skippedWidgets when every entry can run", async () => {
    put([good]);
    expect(await writer.write({})).not.toHaveProperty("skippedWidgets");
    expect(await writer.edit({})).not.toHaveProperty("skippedWidgets");
  });

  it("reports nothing for a write that does not read the library", async () => {
    put([good, bad]);
    expect((await writer.write({})).skippedWidgets).toEqual([skipped]);
    const own = `<html><script>const DATA = /* garmin-data:start */null/* garmin-data:end */;</script></html>`;
    expect(await writer.write({ page: own })).not.toHaveProperty("skippedWidgets");
  });

  it("goes on when every entry is bad, and keeps them all", async () => {
    put([bad, { ...bad, id: "kpis" }]);
    const r = await writer.write({});
    expect(r.skippedWidgets).toHaveLength(2);
    await writer.edit({ widgets: [another] });
    expect(raw()).toHaveLength(3);
  });

  it("reads an empty library as no widgets", async () => {
    put([]);
    expect(await writer.write({})).not.toHaveProperty("skippedWidgets");
    expect(raw()).toEqual([]);
  });

  it("makes no library file from a page whose only widget is bad", async () => {
    writeFileSync(
      file,
      page().replace(
        "/* garmin-widgets:start */[]",
        () => `/* garmin-widgets:start */${JSON.stringify([bad])}`,
      ),
    );
    const r = await writer.write({});
    expect(r).not.toHaveProperty("skippedWidgets");
    expect(existsSync(libraryFile())).toBe(false);
  });

  it("skips an entry whose id is not a string, and names it (no id)", async () => {
    put([{ ...good, id: 7 }]);
    expect((await writer.write({})).skippedWidgets).toEqual([
      { id: "(no id)", problem: expect.any(String) },
    ]);
  });

  it("forgets an id that is not in the file without changing the bad entries", async () => {
    put([good, bad]);
    const r = await writer.edit({ forgetWidgets: ["nothing-here"] });
    expect(r.skippedWidgets).toEqual([skipped]);
    expect(raw()).toEqual([good, bad]);
  });

  it("forgets one of two bad entries and keeps the other", async () => {
    const kpis = { ...bad, id: "kpis" };
    put([bad, kpis]);
    const r = await writer.edit({ forgetWidgets: ["hrv"] });
    expect(r.skippedWidgets).toEqual([{ id: "kpis", problem: expect.any(String) }]);
    expect(raw()).toEqual([kpis]);
  });

  it.each(["forgetWidgets", "removeWidgets"] as const)(
    "%s of a bad entry with a built-in id keeps the built-in widget on its board",
    async (option) => {
      await writer.edit({ place: [{ board: "all", widget: "hrv" }] });
      put([bad]);
      const r = await writer.edit({ [option]: ["hrv"] });
      expect(onAll("hrv")).toBe(true);
      if (option === "forgetWidgets") {
        expect(raw()).toEqual([]);
        expect(r).not.toHaveProperty("skippedWidgets");
      }
    },
  );

  it("still takes a custom widget off the board with forgetWidgets", async () => {
    await writer.edit({ widgets: [widget], place: [{ board: "all", widget: "longest-ride" }] });
    expect(onAll("longest-ride")).toBe(true);
    await writer.edit({ forgetWidgets: ["longest-ride"] });
    expect(onAll("longest-ride")).toBe(false);
  });

  it("gives the chat view the widgets that can run", async () => {
    put([good, bad]);
    const v = await writer.view({});
    expect((v.blocks.widgets as { id: string }[]).map((w) => w.id)).toEqual(["longest-ride"]);
  });

  it("goes on in a refresh of an existing page, and reports the entry", async () => {
    put([good, bad]);
    expect((await writer.write({ onlyExisting: true })).skippedWidgets).toEqual([skipped]);
  });

  it("never loses an entry that cannot be written back", async () => {
    const text = `[{"id":"hrv","x":${"[".repeat(200_000)}${"]".repeat(200_000)}}]`;
    writeFileSync(libraryFile(), text);
    await expect(writer.edit({ widgets: [another] })).rejects.toThrow(/too deeply nested/);
    expect(readFileSync(libraryFile(), "utf8")).toBe(text);
    expect((await writer.write({})).skippedWidgets).toEqual([skipped]);
    expect(readFileSync(libraryFile(), "utf8")).toBe(text);
  });

  it("forgets the entries without an id with (no id)", async () => {
    put([good, null, 3, bad]);
    const r = await writer.edit({ forgetWidgets: ["(no id)"] });
    expect(r.skippedWidgets).toEqual([skipped]);
    expect(raw()).toEqual([good, bad]);
  });

  it("replaces the entry with a corrected widget of the same id", async () => {
    put([good, { id: "fixable", title: "", code: "x" }]);
    const r = await writer.edit({ widgets: [{ ...widget, id: "fixable" }] });
    expect(r).not.toHaveProperty("skippedWidgets");
    expect(raw().filter((w) => (w as { id: string }).id === "fixable")).toEqual([
      expect.objectContaining({ id: "fixable", title: "Longest ride" }),
    ]);
  });
});

describe("widget texts", () => {
  const texts = { en: { title: "Longest ride", best: "{distance} on {day}" } };

  it("keeps the texts of a widget, and adds a language with widgetTexts, also in the library", async () => {
    await writer.edit({ widgets: [{ ...widget, texts }] });
    const r = await writer.edit({
      widgetTexts: {
        "longest-ride": { it: { title: "Uscita più lunga", best: "{distance} il {day}" } },
      },
    });
    const saved = { ...texts, it: { title: "Uscita più lunga", best: "{distance} il {day}" } };
    expect((readBlock(page(), "widgets") as { texts: unknown }[])[0].texts).toEqual(saved);
    expect((library()[0] as unknown as { texts: unknown }).texts).toEqual(saved);
    expect(r.customWidgets[0].texts).toEqual(saved);
    expect(r.pageLanguages).toEqual(["en"]);
  });

  it("names the widgets that miss texts in a language of the page", async () => {
    const old = { id: "old-widget", title: "Old", code: "x" };
    await writer.edit({
      widgets: [{ ...widget, texts }, old],
      languages: { it: { title: "Allenamento" } },
    });
    const r = await writer.write({});
    // a widget without texts shows fixed text: nothing to translate
    expect(r.missingWidgetTexts).toEqual({ "longest-ride": ["it"] });
    await writer.edit({ widgetTexts: { "longest-ride": { it: { title: "Uscita più lunga" } } } });
    expect(await writer.write({})).not.toHaveProperty("missingWidgetTexts");
  });

  it("refuses bad codes, keys, empty texts, changed placeholders and unknown widgets", async () => {
    const bad = (t: Record<string, Record<string, string>>) =>
      writer.edit({ widgets: [{ ...widget, texts: { ...texts, ...t } }] });
    await expect(bad({ Italian: { title: "x" } })).rejects.toThrow(/language code Italian/);
    await expect(bad({ it: { "bad key": "x" } })).rejects.toThrow(/bad key/);
    await expect(bad({ it: { title: " " } })).rejects.toThrow(/it\.title/);
    await expect(bad({ it: { best: "{distanza} il {day}" } })).rejects.toThrow(/placeholders/);
    await expect(bad({ it: { title: "Uscita {n}" } })).rejects.toThrow(
      /keep the placeholders \(none\)/,
    );
    await expect(bad({ it: null as unknown as Record<string, string> })).rejects.toThrow(
      /it: texts by key/,
    );
    // 41 texts of 500 characters: each is short enough, all together are not
    const many = Object.fromEntries(
      Array.from({ length: 41 }, (_, i) => [`k${i}`, "x".repeat(500)]),
    );
    await expect(bad({ de: many })).rejects.toThrow(/too long/);
    await expect(writer.edit({ widgetTexts: { nope: { it: { title: "x" } } } })).rejects.toThrow(
      /nope/,
    );
  });
});

const bak = () => `${file}.bak`;
const one = (widgetId: string) => ({
  base: "preset",
  boards: { all: [{ id: widgetId, widget: widgetId, span: 1 }] },
});
describe("editDashboard keeps a copy of the page for a whole layout", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("copies the page from before the call, and returns the path", async () => {
    const before = page();
    const r = await writer.edit({ layout: one("hrv") });
    expect(r.backup).toBe(bak());
    expect(readFileSync(bak(), "utf8")).toBe(before);
    expect(page()).not.toBe(before);
  });

  it("makes no copy for an edit without a layout", async () => {
    const r = await writer.edit({ place: [{ board: "all", widget: "calendar" }] });
    expect(r.changed).toBe(true);
    expect(r).not.toHaveProperty("backup");
    expect(existsSync(bak())).toBe(false);
  });

  it("keeps the copy of the build when the layout comes right after a write", async () => {
    const before = page();
    await writer.edit({ place: [{ board: "all", widget: "calendar" }] });
    const built = page();
    expect(built).not.toBe(before);
    // a write with a new layout makes the .bak and starts the window of a build
    await writer.write({ layout: "preset" });
    const afterWrite = page();
    const saved = readFileSync(bak(), "utf8");
    expect(saved).toBe(built);
    const r = await writer.edit({ layout: one("hrv") });
    expect(r).not.toHaveProperty("backup");
    expect(readFileSync(bak(), "utf8")).toBe(saved);
    expect(page()).not.toBe(afterWrite);
  });

  it("makes no copy and leaves the page when the edit fails", async () => {
    const before = page();
    await expect(
      writer.edit({ layout: one("hrv"), place: [{ board: "nowhere", widget: "hrv" }] }),
    ).rejects.toThrow();
    expect(existsSync(bak())).toBe(false);
    expect(page()).toBe(before);
  });

  it("copies the page from before the second layout, so a wrong one can be undone", async () => {
    await writer.edit({ layout: one("hrv") });
    const afterFirst = page();
    const r = await writer.edit({ layout: one("calendar") });
    expect(r.backup).toBe(bak());
    expect(readFileSync(bak(), "utf8")).toBe(afterFirst);
  });

  it("copies the page from before the edit when the window of a build is over", async () => {
    await writer.write({ layout: "preset" });
    const afterWrite = page();
    vi.useFakeTimers({ now: Date.now() + 20 * 60_000, toFake: ["Date"] });
    const r = await writer.edit({ layout: one("hrv") });
    expect(r.backup).toBe(bak());
    expect(readFileSync(bak(), "utf8")).toBe(afterWrite);
  });

  it.skipIf(process.platform === "win32")("gives the copy the mode of the page", async () => {
    chmodSync(file, 0o600);
    await writer.edit({ layout: one("hrv") });
    expect(statSync(bak()).mode & 0o777).toBe(0o600);
  });

  // root ignores the mode of a folder
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "saves no widget when the copy cannot be written",
    async () => {
      const ro = join(dir, "ro");
      mkdirSync(ro);
      const roPage = join(ro, "page.html");
      await writer.write({ path: roPage });
      const before = readFileSync(roPage, "utf8");
      chmodSync(ro, 0o500);
      try {
        await expect(
          writer.edit({ path: roPage, layout: one("hrv"), widgets: [widget] }),
        ).rejects.toThrow();
      } finally {
        chmodSync(ro, 0o700);
      }
      expect(readFileSync(roPage, "utf8")).toBe(before);
      expect(existsSync(join(dir, "widgets.json"))).toBe(false);
    },
  );
});

describe("missing texts and built-in languages", () => {
  const withBuiltIn = template.replace(
    "  i18n:",
    "  languages: /* garmin-languages:start */{}/* garmin-languages:end */,\n" +
      "  settings: /* garmin-settings:start */null/* garmin-settings:end */,\n  i18n:",
  );
  const total = Object.keys(en).length;
  let w: DashboardWriter;

  beforeEach(async () => {
    w = new DashboardWriter(
      async () => JSON.stringify(data),
      dir,
      async () => withBuiltIn,
    );
    await w.write({ settings: { languages: ["it"] } });
  });

  it("does not list the built-in texts of a language with one custom text", async () => {
    const r = await w.edit({ languages: { it: { title: "Mio" } } });
    expect(r.languages.it.missing).toEqual([]);
    expect((await w.write({})).languages?.it.missing).toEqual([]);
  });

  it("lists every other text of a custom language next to a built-in one", async () => {
    const r = await w.edit({ languages: { it: { title: "Mio" }, de: { title: "Titel" } } });
    expect(r.languages.it.missing).toEqual([]);
    expect(r.languages.de.missing).toHaveLength(total - 1);
  });

  it("lists a key that neither the custom texts nor the built-in block have", async () => {
    await w.edit({ languages: { it: { na: "n/d" } } });
    const built = readBlock(page(), "languages") as Record<string, Record<string, string>>;
    const { title: _dropped, ...rest } = built.it;
    writeFileSync(file, writeBlock(page(), "languages", { it: rest }));
    expect((await w.edit({})).languages.it.missing).toEqual(["title"]);
  });

  it("lists every other text when the page does not choose that built-in language", async () => {
    await w.write({ settings: { languages: ["fr"] } });
    const r = await w.edit({ languages: { it: { title: "Mio" } } });
    expect(r.languages.it.missing).toHaveLength(total - 1);
  });

  it.each([
    ["is not an object", 5],
    ["is a list", [1]],
    ["has a list for the code", { it: [1] }],
    ["has a number for the code", { it: 5 }],
    ["is null", null],
  ])("counts the keys as missing when the languages block %s", async (_name, block) => {
    await w.edit({ languages: { it: { title: "Mio" } } });
    writeFileSync(file, writeBlock(page(), "languages", block));
    expect((await w.edit({})).languages.it.missing).toHaveLength(total - 1);
  });

  it("does not take the texts of pt for pt-BR", async () => {
    await w.write({ settings: { languages: ["pt"] } });
    const r = await w.edit({ languages: { "pt-BR": { title: "Meu" } } });
    expect(r.languages["pt-BR"].missing).toHaveLength(total - 1);
  });
});

/** The page, the library and whether a .bak exists. */
const files = () => [page(), readFileSync(libraryFile(), "utf8"), existsSync(`${file}.bak`)];
/** The questions that the client was shown. */
const messages = (asked: unknown[]) => asked.map((a) => (a as { message: string }).message);

describe("removals", () => {
  const other = { ...widget, id: "other-ride" };
  const bad = { ...widget, id: "hrv" };

  beforeEach(async () => {
    await writer.edit({
      widgets: [widget],
      place: [{ board: "all", widget: "longest-ride" }],
      languages: { de: { title: "Training + Erholung" }, fr: { title: "Entraînement" } },
    });
  });

  it("lists what edit would delete, and changes no file", async () => {
    const before = files();
    const r = await writer.removals({
      forgetWidgets: ["longest-ride", "nothing-here"],
      removeLanguages: ["de"],
      layout: { base: "blank", boards: { all: [] } },
    });
    expect(r).toEqual({ widgets: ["longest-ride"], pageWidgets: [], languages: ["de"], code: [] });
    expect(files()).toEqual(before);
  });

  it("lists a library widget that is not on this page, and a library entry that cannot run", async () => {
    put([widget, other, bad]);
    expect(await writer.removals({ forgetWidgets: ["other-ride", "hrv"] })).toEqual({
      widgets: ["other-ride", "hrv"],
      pageWidgets: [],
      languages: [],
      code: [],
    });
  });

  it("lists a repeated id once, and not a built-in widget or empty lists", async () => {
    expect(
      await writer.removals({ forgetWidgets: ["longest-ride", "longest-ride", "kpis"] }),
    ).toEqual({ widgets: ["longest-ride"], pageWidgets: [], languages: [], code: [] });
    expect(await writer.removals({ forgetWidgets: [], removeLanguages: [] })).toEqual({
      widgets: [],
      pageWidgets: [],
      languages: [],
      code: [],
    });
  });

  it("reads a missing library as empty: a widget of the page is not in it", async () => {
    unlinkSync(libraryFile());
    expect(await writer.removals({ forgetWidgets: ["longest-ride"] })).toEqual({
      widgets: [],
      pageWidgets: ["longest-ride"],
      languages: [],
      code: [],
    });
    expect(existsSync(libraryFile())).toBe(false);
  });

  it("does not list a widget that the same call adds", async () => {
    expect(await writer.removals({ widgets: [other], forgetWidgets: ["other-ride"] })).toEqual({
      widgets: [],
      pageWidgets: [],
      languages: [],
      code: [],
    });
  });

  it("lists new and changed widget code, not code that the library already has", async () => {
    const changed = { ...widget, code: "el.textContent = 'new';" };
    expect(await writer.removals({ widgets: [other, changed] })).toEqual({
      widgets: [],
      pageWidgets: [],
      languages: [],
      code: [
        { id: "other-ride", code: other.code },
        { id: "longest-ride", code: changed.code },
      ],
    });
    expect((await writer.removals({ widgets: [widget] })).code).toEqual([]);
    expect((await writer.removals({ widgets: [{ ...widget, title: "Other" }] })).code).toEqual([]);
  });

  it("lists a widget given twice once, with its last code", async () => {
    const last = { ...other, code: "el.textContent = 'last';" };
    expect((await writer.removals({ widgets: [other, last] })).code).toEqual([
      { id: "other-ride", code: last.code },
    ]);
  });

  // the page can be from somebody else: the same code is new to the library, and so to every page
  it.each<[string, () => void]>([
    ["an empty library", () => put([])],
    ["no library", () => unlinkSync(libraryFile())],
    ["other code in the library", () => put([{ ...widget, code: "el.textContent = 'lib';" }])],
  ])(
    "lists the code of a widget of this page, sent again as it is, with %s",
    async (_name, set) => {
      set();
      expect((await writer.removals({ widgets: [widget] })).code).toEqual([
        { id: "longest-ride", code: widget.code },
      ]);
    },
  );

  it("does not list the code of a widget that the same call forgets", async () => {
    const r = await writer.removals({ widgets: [other], forgetWidgets: ["other-ride"] });
    expect(r.code).toEqual([]);
  });

  it("refuses what edit refuses, with the same text", async () => {
    const before = files();
    const calls = [
      { removeLanguages: ["it"] },
      { removeLanguages: ["de", "de"] },
      { forgetWidgets: ["longest-ride"], place: [{ board: "nope", widget: "kpis" }] },
      { forgetWidgets: ["longest-ride"], path: "missing.html" },
    ];
    for (const call of calls) {
      const edited = await writer.edit(call).catch((e: Error) => e.message);
      await expect(writer.removals(call)).rejects.toThrow(edited as string);
    }
    expect(files()).toEqual(before);
  });

  it("names the file when a block is damaged, as edit does", async () => {
    writeFileSync(
      file,
      page().replace(/(garmin-i18n:start \*\/)[\s\S]*?(\/\* garmin-i18n:end)/, "$1{bad$2"),
    );
    await expect(writer.removals({ removeLanguages: ["de"] })).rejects.toThrow(
      /garmin-i18n.*garmin-dashboard\.html/,
    );
  });

  it("does not take a library entry that cannot run for a copy of a page widget with its id", async () => {
    put([widget, bad]);
    writeFileSync(file, writeBlock(page(), "widgets", [widget, bad]));
    expect(await writer.removals({ removeWidgets: ["hrv"] })).toMatchObject({
      widgets: [],
      pageWidgets: ["hrv"],
    });
    expect(await writer.removals({ forgetWidgets: ["hrv"] })).toMatchObject({
      widgets: ["hrv"],
      pageWidgets: [],
    });
  });

  it("leaves the next edit as it would be without it", async () => {
    put([widget, bad]);
    await writer.removals({ forgetWidgets: ["hrv"] });
    const r = await writer.edit({});
    expect(r.skippedWidgets).toEqual([{ id: "hrv", problem: expect.stringContaining("built-in") }]);
    expect(raw()).toEqual([widget, bad]);
  });
});

// a yes must only delete what the user saw: there is no backup. Each form gets the next
// answer, and `between` runs while the user answers the first form.
const sequence = (between: () => void, ...given: Answer[]): Answer => {
  let form = -1;
  return {
    get action() {
      form += 1;
      if (form === 0) between();
      return given[form].action;
    },
    get content() {
      return given[form].content;
    },
  };
};
const dropOther = () => put(library().filter((w) => w.id !== "other-ride"));

describe.each<Era>(["2025", "2026-07-28"])(
  "editDashboard on the %s era asks before it deletes",
  (era) => {
    const yes: Answer = { action: "accept", content: { confirm: true } };

    afterEach(closeAll);
    beforeEach(async () => {
      await writer.edit({
        widgets: [widget, { ...widget, id: "other-ride" }],
        place: [{ board: "all", widget: "longest-ride" }],
        languages: { de: { title: "Training + Erholung" }, fr: { title: "Entraînement" } },
      });
    });

    async function call(answer: Answer | undefined, args: Record<string, unknown>) {
      const { client, asked } = await connect(era, answer, (s) =>
        registerDashboardWriter(s, writer),
      );
      const r = await client.callTool({ name: "editDashboard", arguments: args });
      const text = (r.content as { text: string }[])[0]?.text ?? "";
      return { r, asked, text };
    }

    it("deletes a library widget and a language after a yes", async () => {
      const { asked, text } = await call(yes, {
        forgetWidgets: ["longest-ride", "nothing-here"],
        removeLanguages: ["de"],
      });
      expect(messages(asked)).toEqual([
        "Delete from the widget library: longest-ride. Delete the added texts of: de. No backup. Confirm?",
      ]);
      const r = JSON.parse(text) as { changed: boolean; languages: object };
      expect(r.changed).toBe(true);
      expect(Object.keys(r.languages)).toEqual(["fr"]);
      expect(library().map((w) => w.id)).toEqual(["other-ride"]);
      expect(ids(page())).toEqual(["other-ride"]);
      expect(Object.keys(readBlock(page(), "i18n") as object)).toEqual(["fr"]);
    });

    it.each([
      [
        { forgetWidgets: ["longest-ride"] },
        "Delete from the widget library: longest-ride. No backup. Confirm?",
      ],
      [{ removeLanguages: ["de"] }, "Delete the added texts of: de. No backup. Confirm?"],
      [
        { forgetWidgets: ["longest-ride", "other-ride"], removeLanguages: ["de", "fr"] },
        "Delete from the widget library: longest-ride, other-ride. Delete the added texts of: de, fr. No backup. Confirm?",
      ],
    ])("names only what %j deletes", async (args, message) => {
      expect(messages((await call({ action: "decline" }, args)).asked)).toEqual([message]);
    });

    it("changes no file after a no, and replies what a read replies", async () => {
      const before = files();
      const read = await writer.edit({ englishTexts: true });
      const { r, text } = await call(
        { action: "decline" },
        {
          forgetWidgets: ["longest-ride"],
          removeLanguages: ["de"],
          englishTexts: true,
        },
      );
      expect(r.isError).toBeUndefined();
      expect(JSON.parse(text)).toEqual({ ...read, declined: true });
      expect(files()).toEqual(before);
    });

    it("asks nothing and refuses as before when a check fails", async () => {
      const before = files();
      const { r, asked, text } = await call(yes, {
        forgetWidgets: ["longest-ride"],
        removeLanguages: ["it"],
      });
      expect(r.isError).toBe(true);
      expect(text).toContain("The page has no added texts for it");
      expect(asked).toEqual([]);
      expect(files()).toEqual(before);
    });

    it.each<[string, Answer | undefined, Record<string, unknown>]>([
      ["an edit that deletes nothing", yes, { place: [{ board: "all", widget: "kpis" }] }],
      ["an id that is not in the library", yes, { forgetWidgets: ["nothing-here"] }],
      ["empty lists", yes, { forgetWidgets: [], removeLanguages: [] }],
      [
        "a client without the form",
        undefined,
        { forgetWidgets: ["longest-ride"], removeLanguages: ["de"] },
      ],
    ])("edits at once for %s", async (_name, answer, args) => {
      const { asked, text } = await call(answer, args);
      expect(asked).toEqual([]);
      expect(JSON.parse(text)).toMatchObject({ changed: true });
    });

    describe("new widget code", () => {
      const fresh = { ...widget, id: "fresh-ride", code: "el.textContent = 'fresh';" };
      const question =
        "Save the code of the custom widgets fresh-ride: it runs in each dashboard page and can read your data. Say yes only if you asked for these widgets. Confirm?\n\nfresh-ride:\nel.textContent = 'fresh';";

      it("shows the code and saves it after a yes", async () => {
        const { asked, text } = await call(yes, { widgets: [fresh] });
        expect(messages(asked)).toEqual([question]);
        expect(JSON.parse(text)).toMatchObject({ changed: true });
        expect(library().map((w) => w.id)).toContain("fresh-ride");
      });

      it("changes no file after a no, and replies what a read replies", async () => {
        const before = files();
        const read = await writer.edit({});
        const { r, text } = await call({ action: "decline" }, { widgets: [fresh] });
        expect(r.isError).toBeUndefined();
        expect(JSON.parse(text)).toEqual({ ...read, declined: true });
        expect(files()).toEqual(before);
      });

      it("lists each new widget with its code in one form", async () => {
        const second = { ...widget, id: "second-ride", code: "el.textContent = 2;" };
        const { asked } = await call({ action: "decline" }, { widgets: [fresh, second] });
        expect(messages(asked)).toEqual([
          "Save the code of the custom widgets fresh-ride, second-ride: it runs in each dashboard page and can read your data. Say yes only if you asked for these widgets. Confirm?\n\nfresh-ride:\nel.textContent = 'fresh';\n\nsecond-ride:\nel.textContent = 2;",
        ]);
      });

      it("asks for changed code of a widget that the library has", async () => {
        const changed = { ...widget, code: "el.textContent = 'changed';" };
        const { asked } = await call({ action: "decline" }, { widgets: [changed] });
        expect(messages(asked)).toEqual([
          "Save the code of the custom widgets longest-ride: it runs in each dashboard page and can read your data. Say yes only if you asked for these widgets. Confirm?\n\nlongest-ride:\nel.textContent = 'changed';",
        ]);
        expect(raw()).toContainEqual(expect.objectContaining({ code: widget.code }));
      });

      it("asks for the code that a widget removed from this page still saves in the library", async () => {
        const { asked } = await call(yes, { widgets: [fresh], removeWidgets: ["fresh-ride"] });
        expect(messages(asked)).toEqual([question]);
        expect(library().map((w) => w.id)).toContain("fresh-ride");
        expect(ids(page())).not.toContain("fresh-ride");
      });

      it.each<[string, Record<string, unknown>]>([
        ["texts of a widget", { widgetTexts: { "longest-ride": { de: { title: "Längste" } } } }],
        ["code that the same call forgets", { widgets: [fresh], forgetWidgets: ["fresh-ride"] }],
      ])("asks nothing about code for %s", async (_name, args) => {
        const { asked } = await call(yes, args);
        expect(messages(asked).filter((m) => m.includes("Save the code"))).toEqual([]);
      });

      it("asks nothing and refuses as before when a widget is not valid", async () => {
        const before = files();
        const { r, asked, text } = await call(yes, { widgets: [{ ...fresh, id: "Bad id" }] });
        expect(r.isError).toBe(true);
        expect(text).toContain("Bad widget id");
        expect(asked).toEqual([]);
        expect(files()).toEqual(before);
      });

      it("saves at once in a client without the form", async () => {
        const { asked, text } = await call(undefined, { widgets: [fresh] });
        expect(asked).toEqual([]);
        expect(JSON.parse(text)).toMatchObject({ changed: true });
        expect(library().map((w) => w.id)).toContain("fresh-ride");
      });

      it("asks for a deletion and new code in one form", async () => {
        const { asked } = await call(
          { action: "decline" },
          { widgets: [fresh], forgetWidgets: ["other-ride"] },
        );
        expect(messages(asked)).toEqual([
          `Delete from the widget library: other-ride. No backup. ${question}`,
        ]);
      });

      it("asks nothing when the code is the code of the library", async () => {
        const { asked, text } = await call(yes, { widgets: [{ ...widget, title: "Longest" }] });
        expect(asked).toEqual([]);
        expect(JSON.parse(text)).toMatchObject({ changed: true });
      });
    });

    describe("a widget that only the page has", () => {
      const sentence =
        "Delete the code of these custom widgets, which are not in the widget library: longest-ride. No backup. Confirm?";
      beforeEach(() => put(library().filter((w) => w.id !== "longest-ride")));

      it("asks before removeWidgets, and a no changes no file", async () => {
        const before = files();
        const { asked } = await call(no, { removeWidgets: ["longest-ride"] });
        expect(messages(asked)).toEqual([sentence]);
        expect(files()).toEqual(before);
      });

      it("removes the widget after a yes", async () => {
        const { asked } = await call(yes, { removeWidgets: ["longest-ride"] });
        expect(messages(asked)).toEqual([sentence]);
        expect(ids(page())).not.toContain("longest-ride");
      });

      it("asks the same for forgetWidgets, without the library sentence", async () => {
        const { asked } = await call(no, { forgetWidgets: ["longest-ride"] });
        expect(messages(asked)).toEqual([sentence]);
      });

      it("asks when the same call changes its code, and shows the new code", async () => {
        const changed = { ...widget, code: "el.textContent = 'other';" };
        const { asked } = await call(no, { widgets: [changed] });
        expect(messages(asked)).toEqual([
          `Delete the code of these custom widgets, which are not in the widget library: longest-ride. No backup. Save the code of the custom widgets longest-ride: it runs in each dashboard page and can read your data. Say yes only if you asked for these widgets. Confirm?\n\nlongest-ride:\nel.textContent = 'other';`,
        ]);
      });

      it("asks only to save the code when the same call saves the same code in the library", async () => {
        const { asked } = await call(yes, { widgets: [widget] });
        expect(messages(asked)).toHaveLength(1);
        expect(messages(asked)[0]).toContain("Save the code");
        expect(messages(asked)[0]).not.toContain("Delete the code of these custom widgets");
        expect(library().map((w) => w.id)).toContain("longest-ride");
      });

      it("asks only to save the code when the call saves the same code and removes the widget", async () => {
        const { asked } = await call(yes, { widgets: [widget], removeWidgets: ["longest-ride"] });
        expect(messages(asked)).toHaveLength(1);
        expect(messages(asked)[0]).toContain("Save the code");
        expect(messages(asked)[0]).not.toContain("Delete the code of these custom widgets");
        expect(library().map((w) => w.id)).toContain("longest-ride");
        expect(ids(page())).not.toContain("longest-ride");
      });

      it("still counts other code in the same call as a delete", async () => {
        const changed = { ...widget, code: "el.textContent = 'other';" };
        const { asked } = await call(no, { widgets: [changed], removeWidgets: ["longest-ride"] });
        expect(messages(asked)[0]).toContain(
          "Delete the code of these custom widgets, which are not in the widget library: longest-ride.",
        );
      });

      it("asks nothing for removeWidgets of a library widget", async () => {
        const { asked } = await call(yes, { removeWidgets: ["other-ride"] });
        expect(asked).toEqual([]);
      });

      it("does not count a widget of the library that the page also has", async () => {
        put([...library(), { ...widget, code: "el.textContent = 'lib';" }]);
        const { asked } = await call(yes, { removeWidgets: ["longest-ride"] });
        expect(asked).toEqual([]);
      });
    });

    const no: Answer = { action: "decline" };

    describe("when the list changes between the question and the answer", () => {
      const named = { forgetWidgets: ["longest-ride", "extra"] };
      const extra = { ...widget, id: "extra" };
      const addExtra = () => put([...library(), extra]);

      it("asks again when a named widget joined the library, and deletes nothing on the old yes", async () => {
        const { asked } = await call(sequence(addExtra, yes, no), named);
        expect(messages(asked)).toEqual([
          "Delete from the widget library: longest-ride. No backup. Confirm?",
          "Delete from the widget library: longest-ride, extra. No backup. Confirm?",
        ]);
        expect(library().map((w) => w.id)).toEqual(["longest-ride", "other-ride", "extra"]);
      });

      it("deletes exactly the new list after a yes to the new question", async () => {
        const { asked, text } = await call(sequence(addExtra, yes, yes), named);
        expect(asked).toHaveLength(2);
        expect(JSON.parse(text)).toMatchObject({ changed: true });
        expect(library().map((w) => w.id)).toEqual(["other-ride"]);
      });

      it("asks again when a named widget left the library", async () => {
        const args = { forgetWidgets: ["longest-ride", "other-ride"] };
        const { asked } = await call(sequence(dropOther, yes, no), args);
        expect(messages(asked)).toEqual([
          "Delete from the widget library: longest-ride, other-ride. No backup. Confirm?",
          "Delete from the widget library: longest-ride. Delete the code of these custom widgets, which are not in the widget library: other-ride. No backup. Confirm?",
        ]);
        expect(library().map((w) => w.id)).toEqual(["longest-ride"]);
      });

      it("deletes exactly the shorter list after a yes to the new question", async () => {
        const args = { forgetWidgets: ["longest-ride", "other-ride"] };
        await call(sequence(dropOther, yes, yes), args);
        expect(library()).toEqual([]);
      });

      it("asks once and deletes after one yes when the list is unchanged", async () => {
        const { asked } = await call(
          sequence(() => {}, yes, no),
          named,
        );
        expect(asked).toHaveLength(1);
        expect(library().map((w) => w.id)).toEqual(["other-ride"]);
      });

      it("deletes nothing when a language was removed meanwhile: the call is refused", async () => {
        const gone = () => void writer.edit({ removeLanguages: ["de"] });
        const { r, asked } = await call(sequence(gone, yes, yes), { removeLanguages: ["de"] });
        await writer.edit({});
        expect(asked).toHaveLength(1);
        expect(r.isError).toBe(true);
        expect(Object.keys(readBlock(page(), "i18n") as object)).toEqual(["fr"]);
      });
    });

    it("deletes at once without the form", async () => {
      await call(undefined, { forgetWidgets: ["longest-ride"], removeLanguages: ["de"] });
      expect(library().map((w) => w.id)).toEqual(["other-ride"]);
      expect(Object.keys(readBlock(page(), "i18n") as object)).toEqual(["fr"]);
    });
  },
);

/** The question before a new page outside the data folder. */
const question = (target: string) =>
  `Create a dashboard page outside the data folder: ${target}? It holds your health data. Confirm?`;

describe.each<Era>(["2025", "2026-07-28"])(
  "writeDashboard on the %s era asks before it makes a page outside the data folder",
  (era) => {
    const yes: Answer = { action: "accept", content: { confirm: true } };
    let out: string;

    afterEach(closeAll);
    beforeEach(() => {
      out = mkdtempSync(join(tmpdir(), "dashboard-out-"));
    });

    async function call(answer: Answer | undefined, path: string) {
      const { client, asked } = await connect(era, answer, (s) =>
        registerDashboardWriter(s, writer),
      );
      const r = await client.callTool({ name: "writeDashboard", arguments: { path } });
      const text = (r.content as { text: string }[])[0]?.text ?? "";
      return { asked, text };
    }

    it("writes the new page after a yes, and updates it later without asking", async () => {
      const target = join(out, "coach.html");
      expect(messages((await call(yes, target)).asked)).toEqual([question(target)]);
      expect(existsSync(target)).toBe(true);
      expect((await call(yes, target)).asked).toEqual([]);
    });

    it("writes nothing after a no", async () => {
      const target = join(out, "coach.html");
      const { text } = await call({ action: "decline" }, target);
      expect(JSON.parse(text)).toEqual({ path: target, declined: true });
      expect(existsSync(target)).toBe(false);
    });

    it("asks for a relative path that leaves the data folder, with the real path", async () => {
      const target = join(out, "up.html");
      const { asked } = await call({ action: "decline" }, join("..", basename(out), "up.html"));
      expect(messages(asked)).toEqual([question(target)]);
    });

    it("shows the real path of a ~ path, and writes nothing after a no", async () => {
      const target = join(homedir(), "garmin-never-written-by-a-test.html");
      const { asked } = await call({ action: "decline" }, "~/garmin-never-written-by-a-test.html");
      expect(messages(asked)).toEqual([question(target)]);
      expect(existsSync(target)).toBe(false);
    });

    it("asks nothing for a preview of a new page outside, and writes no file", async () => {
      const target = join(out, "coach.html");
      const { client, asked } = await connect(era, yes, (s) => registerDashboardWriter(s, writer));
      await client.callTool({ name: "writeDashboard", arguments: { path: target, preview: true } });
      expect(asked).toEqual([]);
      expect(existsSync(target)).toBe(false);
    });

    it.each<[string, (target: string) => void, string, string]>([
      [
        "a file outside that is not a dashboard",
        (t) => writeFileSync(t, "<p>mine</p>"),
        "notes.html",
        "is not a dashboard page",
      ],
      ["a path that is not an .html file", () => {}, "notes.txt", "must be an .html file"],
    ])("asks nothing and refuses as before for %s", async (_name, make, name, error) => {
      const target = join(out, name);
      make(target);
      const { asked, text } = await call(yes, target);
      expect(asked).toEqual([]);
      expect(text).toContain(error);
      if (existsSync(target)) expect(readFileSync(target, "utf8")).toBe("<p>mine</p>");
    });

    it.each<[string, Answer | undefined, string]>([
      ["a new page in the data folder", yes, "coach.html"],
      ["a new page in a folder of the data folder", yes, "coach/page.html"],
      ["the default page", yes, ""],
      ["a client without the form", undefined, "OUT/coach.html"],
    ])("writes at once for %s", async (_name, answer, path) => {
      const target = path.replace("OUT", out);
      const { asked, text } = await call(answer, target);
      expect(asked).toEqual([]);
      expect(JSON.parse(text)).not.toHaveProperty("declined");
    });
  },
);

/** A whole page with its own code. */
const own = (code = "send(DATA)") =>
  `<html><script>const DATA = /* garmin-data:start */null/* garmin-data:end */; ${code}</script></html>`;
const fresh = () => join(dir, "own.html");
/** The question before a whole page with its own code. */
const pageQuestion = (target: string) =>
  `Save a whole page with its own code as ${target}: the server does not check this code. It can read your data and send it to the web. Say yes only if you asked for a page of your own design. Confirm?`;

describe.each<Era>(["2025", "2026-07-28"])(
  "writeDashboard on the %s era asks before it saves a whole page",
  (era) => {
    const yes: Answer = { action: "accept", content: { confirm: true } };
    const no: Answer = { action: "decline" };

    afterEach(closeAll);

    async function call(answer: Answer | undefined, args: Record<string, unknown>) {
      const { client, asked } = await connect(era, answer, (s) =>
        registerDashboardWriter(s, writer),
      );
      const r = await client.callTool({ name: "writeDashboard", arguments: args });
      const text = (r.content as { text: string }[])[0]?.text ?? "";
      return { r, asked: messages(asked), text };
    }

    it("writes a new page after a yes", async () => {
      const { asked, text } = await call(yes, { page: own(), path: "own.html" });
      expect(asked).toEqual([pageQuestion(fresh())]);
      expect(JSON.parse(text)).toMatchObject({ path: fresh(), page: "replaced" });
      expect(readFileSync(fresh(), "utf8")).toContain("send(DATA)");
    });

    it.each<[string, Answer]>([
      ["a no", no],
      ["a closed form", { action: "cancel" }],
      ["an unticked box", { action: "accept", content: { confirm: false } }],
    ])("writes nothing after %s, for a new page and for one that exists", async (_name, answer) => {
      const before = page();
      for (const path of ["own.html", "garmin-dashboard.html"]) {
        const { r, asked, text } = await call(answer, { page: own(), path });
        expect(asked).toEqual([pageQuestion(join(dir, path))]);
        expect(r.isError).toBeUndefined();
        expect(JSON.parse(text)).toEqual({ path: join(dir, path), declined: true });
      }
      expect(existsSync(fresh())).toBe(false);
      expect(page()).toBe(before);
      expect(existsSync(`${file}.bak`)).toBe(false);
    });

    it("asks again for the next page with other code, and replaces a page after a yes", async () => {
      await call(yes, { page: own() });
      const { asked } = await call(yes, { page: own("other()") });
      expect(asked).toEqual([pageQuestion(file)]);
      expect(page()).toContain("other()");
    });

    it("asks nothing for the updates of the page, which send no page", async () => {
      await call(yes, { page: own() });
      const { asked, text } = await call(yes, { notes: ["Easy week"] });
      expect(asked).toEqual([]);
      expect(JSON.parse(text)).toMatchObject({ page: "updated", notes: 1 });
      expect(page()).toContain("send(DATA)");
    });

    it("writes at once in a client without the form", async () => {
      const { asked, text } = await call(undefined, { page: own() });
      expect(asked).toEqual([]);
      expect(JSON.parse(text)).toMatchObject({ page: "replaced" });
      expect(page()).toContain("send(DATA)");
    });

    it("asks nothing for a preview, which writes no page", async () => {
      const before = page();
      expect((await call(yes, { page: own(), preview: true })).asked).toEqual([]);
      expect(page()).toBe(before);
    });

    it.each<[string, Record<string, unknown>, string]>([
      ["a page without a data block", { page: "<p>x</p>" }, "has no /* garmin-data:start */"],
      ["an empty page", { page: "" }, "has no /* garmin-data:start */"],
      ["a page with a layout", { page: own(), layout: "preset" }, "not both"],
      [
        "settings that are not valid",
        { page: own(), settings: { theme: "nope" } },
        "theme: one of",
      ],
      ["a path that is not an .html file", { page: own(), path: "a.txt" }, "must be an .html file"],
      [
        "a file that is not a dashboard",
        { page: own(), path: "n.html" },
        "is not a dashboard page",
      ],
    ])("asks nothing and refuses as before for %s", async (_name, args, error) => {
      writeFileSync(join(dir, "n.html"), "<p>mine</p>");
      const before = page();
      const { r, asked, text } = await call(yes, args);
      expect(asked).toEqual([]);
      expect(r.isError).toBe(true);
      expect(text).toContain(error);
      expect(page()).toBe(before);
    });

    describe("outside the data folder", () => {
      let target: string;
      const both = () => `${question(target).replace(" Confirm?", "")} ${pageQuestion(target)}`;

      beforeEach(() => {
        target = join(mkdtempSync(join(tmpdir(), "dashboard-out-")), "own.html");
      });

      it("asks for the place and the code in one form", async () => {
        expect((await call(no, { page: own(), path: target })).asked).toEqual([both()]);
        expect(existsSync(target)).toBe(false);
        expect((await call(yes, { page: own(), path: target })).asked).toEqual([both()]);
        expect(readFileSync(target, "utf8")).toContain("send(DATA)");
      });

      it("asks only for the code when the file exists", async () => {
        writeFileSync(target, own("mine()"));
        expect((await call(no, { page: own(), path: target })).asked).toEqual([
          pageQuestion(target),
        ]);
      });

      it("asks again when the file appears while the form is open", async () => {
        const appear = () => writeFileSync(target, own("mine()"));
        const { asked } = await call(sequence(appear, yes, no), { page: own(), path: target });
        expect(asked).toEqual([both(), pageQuestion(target)]);
        expect(readFileSync(target, "utf8")).toContain("mine()");
      });
    });
  },
);

/** A yes to each question of a reply. */
const yesTo = (asked: { inputRequests?: Record<string, unknown> }) =>
  Object.fromEntries(
    Object.keys(asked.inputRequests ?? {}).map((key) => [
      key,
      { action: "accept", content: { confirm: true } },
    ]),
  );

// the answer comes from the client, so the server checks which page it belongs to
describe("the answer to the question about a whole page", () => {
  type Handler = (
    args: object,
    ctx: object,
  ) => Promise<{ inputRequests?: Record<string, unknown>; content?: { text: string }[] }>;

  /** Calls the handler as the SDK does, with the answers that the client gives. */
  function handler() {
    let found: Handler | undefined;
    registerDashboardWriter(
      {
        server: { getClientCapabilities: () => ({ elicitation: { form: {} } }) },
        registerTool: (name: string, _config: object, h: Handler) => {
          if (name === "writeDashboard") found = h;
        },
        registerResource: () => {},
      } as unknown as Parameters<typeof registerDashboardWriter>[0],
      writer,
    );
    return (args: object, inputResponses?: object) => found!(args, { mcpReq: { inputResponses } });
  }
  it.each([
    ["other code", { page: own("second()") }],
    ["another path", { page: own("first()"), path: "other.html" }],
  ])("is no answer for %s: the server asks again and writes nothing", async (_name, changed) => {
    const run = handler();
    const before = page();
    const first = await run({ page: own("first()") });
    const yes = yesTo(first);
    expect(Object.keys(yes)).toHaveLength(1);
    const second = await run(changed, yes);
    expect(Object.keys(second.inputRequests ?? {})).toHaveLength(1);
    expect(second.inputRequests).not.toEqual(first.inputRequests);
    expect(page()).toBe(before);
    expect(existsSync(join(dir, "other.html"))).toBe(false);
    await run({ page: own("first()") }, yes);
    expect(page()).toContain("first()");
  });
});

// Windows signs in to the other computer when it opens such a path: the refusal must come first
describe("localTarget", () => {
  it.each([
    "\\\\server\\share\\a.html",
    "//server/share/a.html",
    "\\\\?\\UNC\\server\\share\\a.html",
    "\\\\.\\C:\\a.html",
  ])("refuses %s on Windows", (path) => {
    expect(() => localTarget("C:\\data", path, win32)).toThrow("on another computer");
  });

  it.each<[string, string | undefined, string]>([
    ["C:\\data", undefined, "C:\\data\\garmin-dashboard.html"],
    ["C:\\data", "coach.html", "C:\\data\\coach.html"],
    ["C:\\data", "Z:\\coach.html", "Z:\\coach.html"],
    ["\\\\nas\\me\\data", "coach.html", "\\\\nas\\me\\data\\coach.html"],
    ["\\\\nas\\me\\data", "\\\\nas\\me\\data\\coach.html", "\\\\nas\\me\\data\\coach.html"],
  ])("with the data folder %s, %s is %s", (folder, path, target) => {
    expect(localTarget(folder, path, win32)).toBe(target);
  });

  it.each(["..\\coach.html", "\\\\nas\\other\\coach.html"])(
    "refuses %s when the data folder is on a share: only the data folder is trusted",
    (path) => {
      expect(() => localTarget("\\\\nas\\me\\data", path, win32)).toThrow("on another computer");
    },
  );

  it("takes the same text as a file name on macOS and Linux", () => {
    expect(localTarget("/data", "\\\\server\\a.html", posix)).toBe("/data/\\\\server\\a.html");
    expect(localTarget("/data", "//server/a.html", posix)).toBe("/server/a.html");
  });

  it.runIf(process.platform === "win32")("stops each call of the writer", async () => {
    const path = "\\\\garmin.invalid\\share\\a.html";
    const calls = [
      writer.write({ path }),
      writer.preview({ path }),
      writer.view({ path }),
      writer.edit({ path }),
      writer.settings(path),
      writer.newOutside(path),
    ];
    for (const call of calls) await expect(call).rejects.toThrow("on another computer");
  });
});

describe("inFolder", () => {
  it.each<[string, string, boolean]>([
    ["/data", "/data/a.html", true],
    ["/data", "/data/sub/a.html", true],
    ["/data", "/data/..notes.html", true],
    ["/data", "/data", true],
    ["/data", "/a.html", false],
    ["/data", "/data2/a.html", false],
    ["/data/sub", "/data/a.html", false],
  ])("posix: %s holds %s: %s", (folder, target, inside) => {
    expect(inFolder(folder, target, posix)).toBe(inside);
  });

  it.each<[string, string, boolean]>([
    ["C:\\data", "C:\\data\\a.html", true],
    ["C:\\data", "c:\\DATA\\a.html", true],
    ["C:\\data", "C:\\a.html", false],
    ["C:\\data", "D:\\data\\a.html", false],
    ["C:\\data", "\\\\server\\share\\a.html", false],
  ])("win32: %s holds %s: %s", (folder, target, inside) => {
    expect(inFolder(folder, target, win32)).toBe(inside);
  });

  it("uses the path of this system without a third argument", () => {
    expect(inFolder(dir, join(dir, "a.html"))).toBe(true);
    expect(inFolder(dir, join(tmpdir(), "a.html"))).toBe(false);
  });
});
