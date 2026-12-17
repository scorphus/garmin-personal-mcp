import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DashboardWriter, readBlock, UnwritableBlockError } from "../src/dashboard-page";

// JSON.parse reads any depth, JSON.stringify overflows the stack: far past every Node stack size
const DEEP = "[".repeat(200_000) + "]".repeat(200_000);
const DEEP_BLOCKS = {
  layout: `{"rev":"r","base":"preset","boards":{},"x":${DEEP}}`,
  widgets: `[{"id":"mine","title":"T","code":"return 1","x":${DEEP}}]`,
  i18n: `{"xx":${DEEP}}`,
} as const;
type DeepBlock = keyof typeof DEEP_BLOCKS;

const template = (id: string) => `<!doctype html>
<meta name="garmin-template" content="${id}">
<script>
window.GARMIN_SETTINGS = /* garmin-settings:start */null/* garmin-settings:end */;
const DATA = /* garmin-data:start */null/* garmin-data:end */;
const LAYOUT = /* garmin-layout:start */null/* garmin-layout:end */;
const WIDGETS = /* garmin-widgets:start */[]/* garmin-widgets:end */;
const I18N = /* garmin-i18n:start */{}/* garmin-i18n:end */;
const REFRESH = /* garmin-refresh:start */null/* garmin-refresh:end */;
</script>
`;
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
let templateText: string;
let writer: DashboardWriter;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "deep-block-"));
  file = join(dir, "garmin-dashboard.html");
  templateText = template("aaaaaaaaaaaaaaaa");
  writer = new DashboardWriter(
    async () => JSON.stringify(data),
    dir,
    async () => templateText,
  );
});

afterEach(() => rmSync(dir, { recursive: true, force: true }));

const page = () => readFileSync(file, "utf8");
const library = () => join(dir, "widgets.json");

/** Sets a block of the page file to this JSON text, as a hand edit does. */
function setBlock(block: string, json: string): void {
  const re = new RegExp(`(garmin-${block}:start \\*/).*?(/\\* garmin-${block}:end)`, "s");
  writeFileSync(
    file,
    page().replace(re, (_, a: string, b: string) => a + json + b),
  );
}

/** A page from the template with `block` set to a deep value; returns the page text. */
async function pageWith(block: DeepBlock, otherLibrary = false): Promise<string> {
  await writer.write({});
  setBlock(block, DEEP_BLOCKS[block]);
  if (otherLibrary) {
    writeFileSync(library(), JSON.stringify([{ id: "other", title: "O", code: "return 2" }]));
  }
  return page();
}

type Call = { name: string; run: () => Promise<unknown> };
const settings: Call = {
  name: "new settings",
  run: () => writer.write({ settings: { title: "Mine" } }),
};
const upgrade: Call = {
  name: "an upgrade",
  run: () => {
    templateText = template("bbbbbbbbbbbbbbbb");
    return writer.write({});
  },
};
const update: Call = { name: "a data update", run: () => writer.write({}) };
const view: Call = { name: "the chat view", run: () => writer.view({}) };
const place: Call = {
  name: "an edit that places a widget",
  run: () => writer.edit({ place: [{ board: "all", widget: "calendar" }] }),
};
const language: Call = {
  name: "an edit that adds texts",
  run: () => writer.edit({ languages: { de: { na: "k. A." } } }),
};

const cases: { block: DeepBlock; otherLibrary: boolean; calls: Call[] }[] = [
  { block: "layout", otherLibrary: false, calls: [settings, upgrade, view] },
  {
    block: "widgets",
    otherLibrary: false,
    calls: [settings, upgrade, update, view, place, language],
  },
  { block: "widgets", otherLibrary: true, calls: [settings, upgrade, update, view, place] },
  { block: "i18n", otherLibrary: false, calls: [settings, upgrade, view, language] },
];

describe("a page block too deep to write back", () => {
  for (const { block, otherLibrary, calls } of cases) {
    const label = block === "widgets" ? `${block} (${otherLibrary ? "a" : "no"} library)` : block;
    for (const call of calls) {
      it(`refuses ${call.name} with a deep ${label} block, and names the block and the file`, async () => {
        const before = await pageWith(block, otherLibrary);
        const err = await call.run().then(
          () => undefined,
          (e: unknown) => e,
        );
        expect(err).toBeInstanceOf(Error);
        expect(err).not.toBeInstanceOf(RangeError);
        expect((err as Error).message).toContain(`garmin-${block} block`);
        expect((err as Error).message).toContain(file);
        expect((err as Error).cause).toBeInstanceOf(UnwritableBlockError);
        expect(page()).toBe(before);
        expect(existsSync(`${file}.bak`)).toBe(false);
        expect(existsSync(library())).toBe(otherLibrary);
      });
    }
  }

  it.each([
    ["layout", []],
    // the part of the widget that the server knows can be written
    ["widgets", [{ id: "mine", title: "T", code: "return 1", span: 1 }]],
    ["i18n", []],
  ] as const)("lets a new layout replace a page with a deep %s block", async (block, widgets) => {
    await pageWith(block);
    expect((await writer.write({ layout: "preset" })).page).toBe("replaced");
    expect(readBlock(page(), "i18n")).toEqual({});
    expect(readBlock(page(), "widgets")).toEqual(widgets);
    expect(existsSync(library())).toBe(false);
  });
});

describe("a page block too deep to write back: what still works", () => {
  it.each(["layout", "i18n"] as const)(
    "a data update keeps a deep %s block as it is",
    async (block) => {
      await pageWith(block);
      expect((await writer.write({})).page).toBe("updated");
      expect(page()).toContain(DEEP_BLOCKS[block]);
    },
  );

  it.each(["layout", "widgets", "i18n"] as const)(
    "an edit that only reads works with a deep %s block",
    async (block) => {
      await pageWith(block);
      expect((await writer.edit({})).changed).toBe(false);
    },
  );

  it("an edit writes a deep layout back with only the fields that it knows", async () => {
    await pageWith("layout");
    await expect(place.run()).resolves.toMatchObject({ changed: true });
    expect(page()).not.toContain(DEEP);
    expect(readBlock(page(), "layout")).not.toHaveProperty("x");
  });

  it("an edit that does not change the languages keeps a deep i18n block as it is", async () => {
    await pageWith("i18n");
    await expect(place.run()).resolves.toMatchObject({ changed: true });
    expect(page()).toContain(DEEP_BLOCKS.i18n);
  });

  it("a library widget with the same id takes the place of a deep custom widget", async () => {
    await pageWith("widgets");
    writeFileSync(library(), JSON.stringify([{ id: "mine", title: "Library", code: "return 3" }]));
    expect((await writer.write({})).page).toBe("updated");
    expect(readBlock(page(), "widgets")).toEqual([
      { id: "mine", title: "Library", code: "return 3", span: 1 },
    ]);
    expect((await writer.edit({})).changed).toBe(false);
  });

  it.each(["layout", "widgets"] as const)(
    "a new layout keeps the added languages with a deep %s block",
    async (block) => {
      await pageWith(block);
      setBlock("i18n", '{"de":{"na":"k. A."}}');
      expect((await writer.write({ layout: "preset" })).page).toBe("replaced");
      expect(readBlock(page(), "i18n")).toEqual({ de: { na: "k. A." } });
    },
  );

  it("a new layout keeps the library, and a deep custom widget without its deep part", async () => {
    await pageWith("widgets", true);
    const before = readFileSync(library(), "utf8");
    expect((await writer.write({ layout: "preset" })).page).toBe("replaced");
    expect(readBlock(page(), "widgets")).toEqual([
      { id: "mine", title: "T", code: "return 1", span: 1 },
      { id: "other", title: "O", code: "return 2", span: 1 },
    ]);
    expect(readFileSync(library(), "utf8")).toBe(before);
  });

  it("new settings drop a deep refresh record and still write the page", async () => {
    await writer.write({});
    setBlock("refresh", `{"x":${DEEP}}`);
    expect((await writer.write({ settings: { title: "Mine" } })).page).toBe("replaced");
    expect(readBlock(page(), "refresh")).toBeNull();
  });
});

describe("a page that is older than the widget library", () => {
  it("keeps its custom widgets through new settings, an update and an upgrade, and makes no library", async () => {
    const old = [{ id: "mine", title: "Mine", code: "return 1" }];
    await writer.write({});
    setBlock("widgets", JSON.stringify(old));
    for (const [call, kind] of [
      [settings, "replaced"],
      [update, "updated"],
      [upgrade, "upgraded"],
    ] as const) {
      expect(await call.run()).toMatchObject({ page: kind });
      expect(readBlock(page(), "widgets")).toEqual(old);
    }
    expect(existsSync(library())).toBe(false);
  });
});
