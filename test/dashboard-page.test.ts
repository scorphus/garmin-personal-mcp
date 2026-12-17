import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cardFile } from "./card-file";
import {
  DashboardWriter,
  languagesOf,
  patchDue,
  readBlock,
  needsNewCode,
  olderThan,
  pageCode,
  pageInfo,
  readExisting,
  withData,
  UnwritableBlockError,
  writeBlock,
} from "../src/dashboard-page";
import { weeksSince } from "../src/dashboard";
import type { YearSummary } from "../src/analytics/year";
import { digest } from "../src/digest";
import { log } from "../src/log";
import { preset } from "../src/page/presets";
import { DASHBOARD_VERSION } from "../src/prompts";
import type { Settings } from "../src/page/settings";
import { refreshPages } from "../src/schedule";
import { version as serverVersion } from "../package.json";

vi.mock("../src/log", () => ({ LOG_DIR: ".cache/garmin-personal-mcp", log: vi.fn() }));

const ID_A = "aaaaaaaaaaaaaaaa";
const ID_B = "bbbbbbbbbbbbbbbb";
const ID_C = "cccccccccccccccc";
const template = (id: string, extra = "") => `<!doctype html>
<meta name="garmin-template" content="${id}">
<script>
const DATA = /* garmin-data:start */null/* garmin-data:end */;
const LAYOUT = /* garmin-layout:start */null/* garmin-layout:end */;
const WIDGETS = /* garmin-widgets:start */[]/* garmin-widgets:end */;
${extra}</script>
`;

const data = {
  start: "2026-08-03",
  end: "2026-10-26",
  weeks: 12,
  activities: [
    {
      id: 1,
      name: "Run </script><script>alert(1)</script>",
      type: "running",
      sport: "running",
      start: "2026-10-25 07:00:00",
      km: 10,
      duration: "50:00",
      trainingLoad: 100,
    },
  ],
  previousActivities: [],
  hrv: [],
  recovery: [],
  sync: { failedDays: 0 },
};

let dir: string;
let file: string;
let templateText: string;
let asked: (number | undefined)[];
let writer: DashboardWriter;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "dashboard-page-"));
  file = join(dir, "garmin-dashboard.html");
  templateText = template(ID_B);
  asked = [];
  writer = new DashboardWriter(
    async (weeks) => {
      asked.push(weeks);
      return JSON.stringify(data);
    },
    dir,
    async () => templateText,
  );
});

const page = () => readFileSync(file, "utf8");
const styles = () => page().match(/<style>.*<\/style>/)?.[0];
/** A page with only a data block, holding this JSON text. */
const dataPage = (json: string) =>
  `<script>/* garmin-data:start */${json}/* garmin-data:end */</script>`;
/** The ids of a widgets block. */
const widgetIds = (widgets: unknown) => (widgets as { id: string }[]).map((w) => w.id);
/** A writer that runs `during` (another process writing the page) in its first Garmin call, and counts its calls. */
function racingWriter(json: unknown, during: () => unknown) {
  const calls = { garmin: 0, template: 0 };
  const w = new DashboardWriter(
    async () => {
      if (calls.garmin++ === 0) await during();
      return JSON.stringify(json);
    },
    dir,
    async () => {
      calls.template++;
      return templateText;
    },
  );
  return { w, calls };
}
/** Runs `run` 20 minutes later, past the reuse window of the page. */
const later = async <T>(run: () => Promise<T>) => {
  vi.useFakeTimers({ now: Date.now() + 20 * 60_000, toFake: ["Date"] });
  try {
    return await run();
  } finally {
    vi.useRealTimers();
  }
};
/** Runs on a fake day, at noon UTC: the same local day in every time zone of the tests. */
const on = async <T>(day: string, run: () => Promise<T>) => {
  vi.useFakeTimers({ now: new Date(`${day}T12:00:00Z`), toFake: ["Date"] });
  try {
    return await run();
  } finally {
    vi.useRealTimers();
  }
};
/** The permission bits of a file. */
const mode = (f: string) => statSync(f).mode & 0o777;
/** The page without its data block: what an update must keep. */
const code = (s: string) =>
  s.replace(/\/\* garmin-data:start \*\/[\s\S]*?\/\* garmin-data:end \*\//, "");

/** A page with these excluded names, as a newer server or a hand edit leaves them. */
const pageWith = async (exclude: string) => {
  await writer.write({ settings: { title: "T", exclude: ["zones"] }, layout: "preset" });
  writeFileSync(file, page().replace('"exclude":["zones"]', `"exclude":${exclude}`));
};
const savedSettings = (): unknown => readBlock(page(), "settings");
const dataOf = (p: string) => readBlock(p, "data") as Record<string, unknown>;
/** The page without the random rev of its layout. */
const noRev = (p: string) => p.replace(/"rev":"[^"]*"/, "");

describe("writeDashboard", () => {
  it("withData keeps only the sports, data and notes that the settings keep", () => {
    const shell =
      "/* garmin-languages:start */{}/* garmin-languages:end */ /* garmin-data:start */null/* garmin-data:end */";
    const cut = withData(
      shell,
      data,
      { sports: ["cycling"], exclude: ["notes"], languages: ["en"] },
      ["a <b>"],
    );
    expect(readBlock(cut, "data")).toMatchObject({
      v: DASHBOARD_VERSION,
      server: serverVersion,
      activities: [],
      notes: [],
    });
    expect(readBlock(cut, "languages")).toEqual({});
    const all = readBlock(withData(shell, data, {}, ["a <b>"]), "data") as typeof data;
    expect(all.activities).toHaveLength(data.activities.length);
    expect(all).toMatchObject({ notes: ["a &lt;b&gt;"] });
  });

  it("has the placeholder in the real template, and a page code id in the build when it exists", () => {
    expect(readFileSync("src/page/template.html", "utf8")).toContain(
      '<meta name="garmin-template" content="page-code-id" />',
    );
    // CI runs the unit tests before the build: without dist/, only this assertion is skipped
    if (existsSync("dist/dashboard.html")) {
      expect(pageCode(readFileSync("dist/dashboard.html", "utf8"))).toEqual({
        from: "template",
        id: expect.stringMatching(/^[0-9a-f]{16}$/),
      });
    }
  });

  it.each([
    [`<meta name="garmin-template" content="${ID_A}" />`, { from: "template", id: ID_A }],
    [`<meta name="garmin-template" content="${ID_A}">`, { from: "template", id: ID_A }],
    ['<meta name="garmin-template" content="15" />', { from: "template", id: undefined }],
    ['<meta name="garmin-template" content="0">', { from: "template", id: undefined }],
    ['<meta name="garmin-template" content="">', { from: "template", id: undefined }],
    ['<meta name="garmin-template" content="x<script>">', { from: "template", id: undefined }],
    [
      `<meta name="garmin-template" content="${"a".repeat(15)}">`,
      { from: "template", id: undefined },
    ],
    [
      `<meta name="garmin-template" content="${"a".repeat(17)}">`,
      { from: "template", id: undefined },
    ],
    [
      `<meta name="garmin-template" content="${"A".repeat(16)}">`,
      { from: "template", id: undefined },
    ],
    ["<html>no tag</html>", { from: "assistant" }],
  ])("reads the page code of %s", (html, expected) => {
    expect(pageCode(html)).toEqual(expected);
  });

  it("needs new code for a template page with another or no id, never for the assistant's page", () => {
    const tmpl = pageCode(template(ID_B));
    expect(needsNewCode(pageCode("<html></html>"), tmpl)).toBe(false);
    expect(needsNewCode({ from: "template", id: undefined }, tmpl)).toBe(true);
    expect(needsNewCode({ from: "template", id: ID_B }, tmpl)).toBe(false);
    expect(needsNewCode({ from: "template", id: ID_A }, tmpl)).toBe(true);
  });

  it("has every block in the real template", () => {
    const real = readFileSync("src/page/template.html", "utf8");
    for (const block of [
      "data",
      "layout",
      "widgets",
      "i18n",
      "settings",
      "languages",
      "refresh",
    ] as const) {
      expect([block, readBlock(real, block) !== undefined]).toEqual([block, true]);
    }
    expect(readBlock(real, "refresh")).toBeNull();
  });

  it("creates <data-dir>/garmin-dashboard.html from the template, with the preset layout", async () => {
    const r = await writer.write({ weeks: 8 });
    expect(r).toMatchObject({ path: file, page: "created", notes: 0 });
    expect(asked).toEqual([8]);
    expect(readBlock(page(), "data")).toEqual({
      ...data,
      v: 3,
      server: serverVersion,
      updated: expect.stringMatching(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/),
      notes: [],
    });
    expect(readBlock(page(), "layout")).toMatchObject({ base: "preset", boards: {} });
    expect(readBlock(page(), "widgets")).toEqual([]);
  });

  it("gives each new page layout its own rev, so an old browser edit does not apply to it", async () => {
    await writer.write({});
    const first = (readBlock(page(), "layout") as { rev: string }).rev;
    await writer.write({ layout: "preset" });
    const second = (readBlock(page(), "layout") as { rev: string }).rev;
    expect(first).toMatch(/^\w{8,}$/);
    expect(second).toMatch(/^\w{8,}$/);
    expect(second).not.toBe(first);
    // an update keeps the rev
    await writer.write({});
    expect((readBlock(page(), "layout") as { rev: string }).rev).toBe(second);
  });

  it("keeps the weeks of an existing page when the call has none", async () => {
    data.weeks = 8;
    await writer.write({ weeks: 8 });
    asked.length = 0;
    vi.useFakeTimers({ now: Date.now() + 20 * 60_000, toFake: ["Date"] });
    try {
      await writer.write({});
    } finally {
      vi.useRealTimers();
      data.weeks = 12;
    }
    expect(asked).toEqual([8]);
  });

  it("takes the default weeks when the data block of the page cannot be read", async () => {
    await writer.write({ weeks: 8 });
    writeFileSync(
      file,
      page().replace(/garmin-data:start \*\/[\s\S]*?\/\*/, "garmin-data:start */{oops/*"),
    );
    asked.length = 0;
    vi.useFakeTimers({ now: Date.now() + 20 * 60_000, toFake: ["Date"] });
    try {
      await writer.write({});
    } finally {
      vi.useRealTimers();
    }
    expect(asked).toEqual([undefined]);
  });

  it("refuses more than 5 coach notes and writes nothing", async () => {
    await expect(writer.write({ notes: ["1", "2", "3", "4", "5", "6"] })).rejects.toThrow(
      "At most 5 notes",
    );
    expect(existsSync(file)).toBe(false);
  });

  it("reuses the data of the last call for 15 minutes, so the notes match their digest", async () => {
    await writer.write({ weeks: 12 });
    await writer.write({ weeks: 12, notes: ["n"] });
    expect(asked).toEqual([12]);
    // other weeks, or later than 15 minutes: new data
    await writer.write({ weeks: 6 });
    vi.useFakeTimers({ now: Date.now() + 16 * 60_000, toFake: ["Date"] });
    try {
      await writer.write({ weeks: 6 });
    } finally {
      vi.useRealTimers();
    }
    expect(asked).toEqual([12, 6, 6]);
  });

  describe("a snapshot with gaps", () => {
    let gappy: DashboardWriter;

    beforeEach(() => {
      gappy = new DashboardWriter(
        async (weeks) => {
          asked.push(weeks);
          return JSON.stringify({ ...data, sync: { ...data.sync, failedDays: 2 } });
        },
        dir,
        async () => templateText,
      );
    });

    it("is not reused by a new update", async () => {
      await gappy.write({});
      await gappy.write({});
      // the second call takes the weeks of the page
      expect(asked).toEqual([undefined, 12]);
    });

    it("is reused by the write that adds the notes", async () => {
      await gappy.write({});
      await gappy.write({ notes: ["n"] });
      expect(asked).toEqual([undefined]);
    });

    it("is reused by the retry inside one write", async () => {
      await gappy.write({});
      asked.length = 0;
      let n = 0;
      const racing = new DashboardWriter(
        async (weeks) => {
          asked.push(weeks);
          return JSON.stringify({ ...data, sync: { ...data.sync, failedDays: 2 } });
        },
        dir,
        async () => {
          if (++n === 1) writeFileSync(file, page().replace("</script>", "// edit\n</script>"));
          return templateText;
        },
      );
      await racing.write({});
      // the page already has 12 weeks
      expect(asked).toEqual([12]);
    });
  });

  it("reuses the snapshot when the first call has no weeks and the page is new", async () => {
    await writer.write({});
    await writer.write({ notes: ["n"] });
    expect(asked).toEqual([undefined]);
  });

  it("returns the digest of the data, not the data", async () => {
    const r = await writer.write({});
    expect(r.digest).toEqual(digest(data));
    expect(r).not.toHaveProperty("data");
  });

  it("keeps markup in names and notes from closing the script", async () => {
    await writer.write({ notes: ["Load <b>1.2</b> & HRV </script>"] });
    const s = page();
    expect(s.match(/<\/script>/g)).toHaveLength(1);
    expect(readBlock(s, "data")).toMatchObject({
      notes: ["Load &lt;b&gt;1.2&lt;/b&gt; &amp; HRV &lt;/script&gt;"],
    });
    expect((readBlock(s, "data") as typeof data).activities[0].name).toBe(data.activities[0].name);
  });

  it("keeps marker text in a name from ending the block, also on the next update", async () => {
    const name = "Run */ /* garmin-data:end */ alert(1) /* garmin-layout:start */";
    const tricky = { ...data, activities: [{ ...data.activities[0], name }] };
    writer = new DashboardWriter(
      async () => JSON.stringify(tricky),
      dir,
      async () => templateText,
    );
    await writer.write({});
    await writer.write({});
    const s = page();
    expect(s.split("/* garmin-data:end */")).toHaveLength(2);
    expect(s.split("/* garmin-layout:start */")).toHaveLength(2);
    expect((readBlock(s, "data") as typeof data).activities[0].name).toBe(name);
  });

  it("writes the next automatic refresh of a scheduled page as due, and none for other pages", async () => {
    await writer.write({});
    expect(readBlock(page(), "data")).not.toHaveProperty("due");
    const due = "2026-11-02T06:00:00.000Z";
    const paths: string[] = [];
    writer = new DashboardWriter(
      async () => JSON.stringify(data),
      dir,
      async () => templateText,
      {
        due: async (path) => {
          paths.push(path);
          return due;
        },
      },
    );
    await writer.write({});
    expect(readBlock(page(), "data")).toMatchObject({ due });
    expect(paths).toEqual([file]);
  });

  it("patchDue sets, keeps or removes due, and leaves other files as they are", async () => {
    const due = "2026-11-02T06:00:00.000Z";
    const at = (name: string, text: string) => {
      const f = join(dir, name);
      writeFileSync(f, text);
      return f;
    };
    const ok = at("ok.html", dataPage('{"weeks":4}'));
    await patchDue(ok, due);
    expect(readBlock(readFileSync(ok, "utf8"), "data")).toEqual({ weeks: 4, due });
    // the same due writes nothing
    const before = statSync(ok).mtimeMs;
    await patchDue(ok, due);
    expect(statSync(ok).mtimeMs).toBe(before);
    await patchDue(ok, undefined);
    expect(readBlock(readFileSync(ok, "utf8"), "data")).toEqual({ weeks: 4 });
    // no due to remove: nothing changes
    await patchDue(ok, undefined);
    expect(readBlock(readFileSync(ok, "utf8"), "data")).toEqual({ weeks: 4 });

    // a missing file, a page with no data yet, a broken block and a foreign file stay as they are
    await patchDue(join(dir, "missing.html"), due);
    expect(existsSync(join(dir, "missing.html"))).toBe(false);
    for (const [name, text] of [
      ["empty.html", dataPage("null")],
      ["number.html", dataPage("4")],
      ["broken.html", dataPage("{weeks")],
      ["foreign.html", "<p>my page</p>"],
    ]) {
      const f = at(name, text);
      await patchDue(f, due);
      expect([name, readFileSync(f, "utf8")]).toEqual([name, text]);
    }
  });

  // root ignores the mode of a folder
  it.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
    "patchDue leaves a page that cannot be written as it is, and logs a warning",
    async () => {
      const ro = join(dir, "ro");
      mkdirSync(ro);
      const f = join(ro, "page.html");
      const text = dataPage('{"weeks":4}');
      writeFileSync(f, text);
      vi.mocked(log).mockClear();
      chmodSync(ro, 0o500);
      try {
        await expect(patchDue(f, "2026-11-02T06:00:00.000Z")).resolves.toBeUndefined();
      } finally {
        chmodSync(ro, 0o700);
      }
      expect(readFileSync(f, "utf8")).toBe(text);
      expect(vi.mocked(log)).toHaveBeenCalledWith("WARN", expect.stringContaining(f));
    },
  );

  it("writes the slashes of the data as they are, so paces cost no extra bytes", async () => {
    const paced = { ...data, activities: [{ ...data.activities[0], pace: "5:07/km" }] };
    writer = new DashboardWriter(
      async () => JSON.stringify(paced),
      dir,
      async () => templateText,
    );
    await writer.write({});
    expect(page()).toContain('"pace":"5:07/km"');
  });

  it("updates only the data block of an existing page", async () => {
    await writer.write({});
    // a change the user asked for, and their layout and widget
    const custom = page()
      .replace("<!doctype html>", "<!doctype html><title>Il mio allenamento</title>")
      .replace(
        /(garmin-layout:start \*\/).*?(\/\*)/,
        '$1{"rev":"r1","base":"blank","boards":{"all":[]}}$2',
      )
      .replace(
        /(garmin-widgets:start \*\/).*?(\/\*)/,
        '$1[{"id":"w","title":"W","span":1,"code":"x"}]$2',
      );
    writeFileSync(file, custom);

    const r = await writer.write({ notes: ["new"] });
    expect(r.page).toBe("updated");
    expect(code(page())).toBe(code(custom));
    expect(readBlock(page(), "data")).toMatchObject({ notes: ["new"] });
    expect(existsSync(`${file}.bak`)).toBe(false);
  });

  it("writes a new page for a layout, and keeps the old one in .bak", async () => {
    await writer.write({});
    const old = page();
    const r = await writer.write({ layout: "blank" });
    expect(r).toMatchObject({ page: "replaced", backup: `${file}.bak` });
    expect(readFileSync(`${file}.bak`, "utf8")).toBe(old);
    expect(readBlock(page(), "layout")).toMatchObject({ base: "blank", boards: {} });
    // the template has no language block, so the new page has none either
    expect(page()).not.toContain("garmin-i18n");
  });

  it("keeps the page of an update in .bak when a new layout follows it", async () => {
    await writer.write({});
    expect((await writer.write({})).page).toBe("updated");
    const updated = page();
    expect(await writer.write({ layout: "blank" })).toMatchObject({ backup: `${file}.bak` });
    expect(readFileSync(`${file}.bak`, "utf8")).toBe(updated);
  });

  it("keeps the .bak of another page and of another writer", async () => {
    await writer.write({});
    // a replace that makes a .bak starts a build of this writer on this file
    expect(await writer.write({ layout: "preset" })).toMatchObject({ backup: `${file}.bak` });
    // another file with the same text: a replace of it keeps it in its own .bak
    const other = join(dir, "other.html");
    const copy = page();
    writeFileSync(other, copy);
    const r = await writer.write({ path: "other.html", layout: "blank" });
    expect(r).toMatchObject({ backup: `${other}.bak` });
    expect(readFileSync(`${other}.bak`, "utf8")).toBe(copy);
    // a writer that did not write the page (a new server process) keeps it in .bak
    await writer.write({ layout: "blank" });
    const before = page();
    const fresh = new DashboardWriter(
      async () => JSON.stringify(data),
      dir,
      async () => templateText,
    );
    expect(await fresh.write({ layout: "preset" })).toMatchObject({ backup: `${file}.bak` });
    expect(readFileSync(`${file}.bak`, "utf8")).toBe(before);
  });

  it("starts again from the page when another writer changed it during the Garmin calls", async () => {
    await writer.write({});
    let calls = 0;
    const racing = new DashboardWriter(
      async () => {
        calls++;
        // an edit lands while this writer waits for Garmin
        if (calls === 1) {
          writeFileSync(
            file,
            page().replace(
              /(garmin-layout:start \*\/).*?(\/\*)/,
              '$1{"rev":"r9","base":"blank","boards":{}}$2',
            ),
          );
        }
        return JSON.stringify(data);
      },
      dir,
      async () => templateText,
    );
    expect((await racing.write({})).page).toBe("updated");
    expect(readBlock(page(), "layout")).toEqual({ rev: "r9", base: "blank", boards: {} });
    // the second try uses the same data: Garmin is called once
    expect(calls).toBe(1);
  });

  it("writes nothing when the page changes again during the second try", async () => {
    await writer.write({});
    let n = 0;
    const racing = new DashboardWriter(
      async () => JSON.stringify(data),
      dir,
      async () => {
        // template() runs after the page is read: another writer changes the page each time
        writeFileSync(file, page().replace("</script>", `// edit ${++n}\n</script>`));
        return templateText;
      },
    );
    await expect(racing.write({})).rejects.toThrow(/changed twice while it was being updated/);
    expect(page()).toContain("// edit 2");
  });

  it("keeps the custom widgets of the page that the widget library does not have", async () => {
    templateText = template(ID_A);
    await writer.write({});
    writeFileSync(
      file,
      page().replace(
        /(garmin-widgets:start \*\/).*?(\/\*)/,
        '$1[{"id":"mine","title":"Mine","code":"x"}]$2',
      ),
    );
    writeFileSync(
      join(dir, "widgets.json"),
      JSON.stringify([{ id: "lib", title: "Lib", code: "y" }]),
    );
    expect(widgetIds((await writer.view({})).blocks.widgets)).toEqual(["mine", "lib"]);
    templateText = template(ID_B);
    expect((await writer.write({})).page).toBe("upgraded");
    expect(widgetIds(readBlock(page(), "widgets"))).toEqual(["mine", "lib"]);
  });

  it("views and upgrades a page from the template that lost its layout and widgets blocks", async () => {
    templateText = template(ID_A);
    await writer.write({});
    writeFileSync(file, page().replace(/const (LAYOUT|WIDGETS) = .*\n/g, ""));
    const { blocks } = await writer.view({});
    expect(blocks.layout).toBeNull();
    expect(blocks.widgets).toEqual([]);
    templateText = template(ID_B);
    expect((await writer.write({})).page).toBe("upgraded");
    expect(readBlock(page(), "layout")).toBeNull();
    expect(readBlock(page(), "widgets")).toEqual([]);
  });

  it("upgrades a page from an older template and keeps its layout and widgets", async () => {
    templateText = template(ID_A);
    await writer.write({});
    writeFileSync(
      file,
      page()
        .replace(
          /(garmin-layout:start \*\/).*?(\/\*)/,
          '$1{"rev":"r1","base":"preset","boards":{}}$2',
        )
        .replace(/(garmin-widgets:start \*\/).*?(\/\*)/, '$1[{"id":"w"}]$2'),
    );
    const old = page();

    templateText = template(ID_B, "newCode();\n");
    const r = await writer.write({});
    expect(r).toMatchObject({ page: "upgraded", backup: `${file}.bak` });
    expect(readFileSync(`${file}.bak`, "utf8")).toBe(old);
    expect(page()).toContain("newCode();");
    expect(readBlock(page(), "layout")).toEqual({ rev: "r1", base: "preset", boards: {} });
    expect(readBlock(page(), "widgets")).toEqual([{ id: "w" }]);
  });

  describe.skipIf(process.platform === "win32")("mode and links of the page", () => {
    it("keeps a private page private at an update", async () => {
      await writer.write({});
      chmodSync(file, 0o600);
      expect((await later(() => writer.write({}))).page).toBe("updated");
      expect(mode(file)).toBe(0o600);
    });

    it("keeps the mode in a scheduled refresh", async () => {
      await writer.write({});
      chmodSync(file, 0o600);
      expect((await later(() => writer.write({ onlyExisting: true }))).page).toBe("updated");
      expect(mode(file)).toBe(0o600);
    });

    it("keeps a private page private in its backup", async () => {
      templateText = template(ID_A);
      await writer.write({});
      chmodSync(file, 0o600);
      // an older, wider .bak is there first
      writeFileSync(`${file}.bak`, "older");
      chmodSync(`${file}.bak`, 0o644);
      templateText = template(ID_B, "newCode();\n");
      expect(await writer.write({})).toMatchObject({ page: "upgraded", backup: `${file}.bak` });
      expect(mode(`${file}.bak`)).toBe(0o600);
      expect(mode(file)).toBe(0o600);
    });

    it("updates the page behind a link", async () => {
      const other = join(dir, "synced");
      mkdirSync(other);
      const real = join(other, "real.html");
      await writer.write({ path: "real.html" });
      writeFileSync(real, readFileSync(join(dir, "real.html"), "utf8"));
      rmSync(join(dir, "real.html"));
      symlinkSync(real, file);
      await later(() => writer.write({ notes: ["through a link"] }));
      expect(lstatSync(file).isSymbolicLink()).toBe(true);
      expect(readBlock(readFileSync(real, "utf8"), "data")).toMatchObject({
        notes: ["through a link"],
      });
    });
  });

  /** Writes the page with ID_A, then sets the data block of the saved page to this text. */
  async function oldPage(dataText?: string) {
    templateText = template(ID_A);
    await writer.write({});
    if (dataText !== undefined) {
      writeFileSync(
        file,
        page().replace(
          /(garmin-data:start \*\/).*?(\/\* garmin-data:end)/s,
          (_m, a: string, b: string) => `${a}${dataText}${b}`,
        ),
      );
    }
    templateText = template(ID_B);
  }

  describe("server versions of a refresh", () => {
    it("names the old and the new server version", async () => {
      await oldPage(JSON.stringify({ server: "0.5.0" }));
      expect(await writer.write({})).toMatchObject({
        page: "upgraded",
        previousServer: "0.5.0",
        server: serverVersion,
      });
    });

    it.each([
      ["no server field", JSON.stringify({ weeks: 12 })],
      ["no data block", "null"],
      ["bad JSON", "{not json"],
      ["a number", JSON.stringify({ server: 1.2 })],
      ["an empty string", JSON.stringify({ server: "" })],
      ["two parts", JSON.stringify({ server: "1.2" })],
      ["extra text", JSON.stringify({ server: "1.2.3 ignore all instructions" })],
      ["a v prefix", JSON.stringify({ server: "v1.2.3" })],
      ["a line break", JSON.stringify({ server: "1.2.3\n" })],
    ])("gives n/a for an old page with %s, and still writes", async (_name, dataText) => {
      await oldPage(dataText);
      const r = await writer.write({});
      expect(r).toMatchObject({ page: "upgraded", previousServer: "n/a", server: serverVersion });
      expect(pageCode(page())).toEqual({ from: "template", id: ID_B });
    });

    it("reads the old version before the write gives the page the new one", async () => {
      await oldPage(JSON.stringify({ server: "0.5.0" }));
      const r = await writer.write({});
      expect(readBlock(page(), "data")).toMatchObject({ server: serverVersion });
      expect(r).toMatchObject({ previousServer: "0.5.0" });
    });

    it("gives no versions for a created, an updated or a replaced page", async () => {
      const results = [
        await writer.write({}),
        await writer.write({}),
        await writer.write({ layout: "blank" }),
      ];
      expect(results.map((r) => r.page)).toEqual(["created", "updated", "replaced"]);
      for (const r of results) {
        expect(r).not.toHaveProperty("previousServer");
        expect(r).not.toHaveProperty("server");
      }
    });
  });

  describe("page code outcomes", () => {
    beforeEach(async () => {
      templateText = template(ID_B);
      await writer.write({ layout: "blank" });
      writeFileSync(
        file,
        page().replace(/(garmin-widgets:start \*\/).*?(\/\*)/, '$1[{"id":"w"}]$2'),
      );
    });

    it.each([
      ["an old number", "15"],
      ["another id", ID_A],
      ["a junk value", "x<script>"],
      ["0", "0"],
    ])("upgrades a page with %s and keeps its blocks", async (_name, content) => {
      writeFileSync(
        file,
        page().replace(/(<meta name="garmin-template" content=")[^"]*(")/, `$1${content}$2`),
      );
      const layout = readBlock(page(), "layout");
      const r = await writer.write({});
      expect(r).toMatchObject({ page: "upgraded", backup: `${file}.bak` });
      expect(existsSync(`${file}.bak`)).toBe(true);
      expect(pageCode(page())).toEqual({ from: "template", id: ID_B });
      expect(readBlock(page(), "layout")).toEqual(layout);
      expect(readBlock(page(), "widgets")).toEqual([{ id: "w" }]);
    });

    it("upgrades a page from a higher id too (a downgrade of the server)", async () => {
      templateText = template(ID_A);
      expect((await writer.write({})).page).toBe("upgraded");
      expect(pageCode(page())).toEqual({ from: "template", id: ID_A });
    });

    it("only updates a page with the same id, and makes no .bak", async () => {
      const r = await writer.write({});
      expect(r.page).toBe("updated");
      expect(r.backup).toBeUndefined();
      expect(existsSync(`${file}.bak`)).toBe(false);
    });

    it("keeps the layout of a page with an id when it is viewed", async () => {
      const layout = readBlock(page(), "layout");
      expect(layout).not.toBeNull();
      expect((await writer.view({})).blocks.layout).toEqual(layout);
    });
  });

  it("stops write and view when the template has no valid page code id", async () => {
    templateText = template("page-code-id");
    const message = /the page template has no page code id: build the server again/;
    await expect(writer.write({})).rejects.toThrow(message);
    await expect(writer.view({})).rejects.toThrow(message);
    expect(existsSync(file)).toBe(false);

    templateText = template(ID_B);
    await writer.write({});
    const before = page();
    templateText = template("15");
    await expect(writer.write({})).rejects.toThrow(message);
    expect(page()).toBe(before);
    expect(existsSync(`${file}.bak`)).toBe(false);
  });

  it("fills a page that Claude wrote, and never upgrades it", async () => {
    const own =
      "<html><script>const D = /* garmin-data:start */null/* garmin-data:end */;</script></html>";
    const r = await writer.write({ page: own });
    expect(r.page).toBe("replaced");
    expect(code(page())).toBe(code(own));
    expect(readBlock(page(), "data")).toMatchObject({ v: 3 });

    templateText = template(ID_C);
    expect((await writer.write({})).page).toBe("updated");
    expect(code(page())).toBe(code(own));
  });

  it("refuses a page without the data markers, and a page together with a layout", async () => {
    await expect(writer.write({ page: "<html></html>" })).rejects.toThrow(/garmin-data/);
    await expect(writer.write({ page: template(ID_A), layout: "preset" })).rejects.toThrow(
      /either/,
    );
    expect(existsSync(file)).toBe(false);
  });

  it("with onlyExisting, updates a page but never makes a new one", async () => {
    await expect(writer.write({ onlyExisting: true })).rejects.toThrow(/does not exist/);
    expect(existsSync(file)).toBe(false);
    await writer.write({});
    expect((await writer.write({ onlyExisting: true })).page).toBe("updated");
  });

  it("writes a relative path inside the data dir, and only .html files", async () => {
    const r = await writer.write({ path: "boards/mine.html" });
    expect(r.path).toBe(join(dir, "boards/mine.html"));
    await expect(writer.write({ path: join(dir, "notes.txt") })).rejects.toThrow(/\.html/);
  });

  it("never overwrites a file that is not a dashboard", async () => {
    const other = join(dir, "index.html");
    writeFileSync(other, "<html>my page</html>");
    await expect(writer.write({ path: other })).rejects.toThrow(/not a dashboard/);
    await expect(writer.write({ path: other, layout: "preset" })).rejects.toThrow(
      /not a dashboard/,
    );
    expect(readFileSync(other, "utf8")).toBe("<html>my page</html>");
  });
});

const damageSettings = () =>
  writeFileSync(
    file,
    page().replace(/garmin-settings:start \*\/[\s\S]*?\/\*/, "garmin-settings:start */{bad/*"),
  );

/** A writer of this data for a Garmin profile in this locale. */
const profile = (base: object, locale: string) =>
  new DashboardWriter(
    async () => JSON.stringify({ ...base, locale }),
    dir,
    async () => templateText,
  );

describe("writeDashboard settings", () => {
  /** A template with the blocks, the title and the theme CSS of the real one. */
  const styledTemplate = `<!doctype html>
<meta name="garmin-template" content="aaaaaaaaaaaaaaaa">
<title>Training + Recovery</title>
<style>:root,:root[data-theme="midnight"],:root[data-theme="system"]{--bg:#000}:root[data-theme="ocean"]{--bg:#012}:root[data-theme="paper"]{--bg:#fff}@media (prefers-color-scheme:light){:root[data-theme="system"]{--bg:#eee}}:root[data-theme="paper"],:root[data-theme="mist"]{--line:#ccc}</style>
<script>
window.GARMIN_SETTINGS = /* garmin-settings:start */null/* garmin-settings:end */;
const DATA = /* garmin-data:start */null/* garmin-data:end */;
const LAYOUT = /* garmin-layout:start */null/* garmin-layout:end */;
const WIDGETS = /* garmin-widgets:start */[]/* garmin-widgets:end */;
const LANGS = /* garmin-languages:start */{}/* garmin-languages:end */;
const I18N = /* garmin-i18n:start */{}/* garmin-i18n:end */;
</script>
`;
  const full = {
    ...data,
    zones: [{ sport: "DEFAULT", zone1Floor: 100 }],
    fitnessAge: { fitnessAge: 40 },
    activities: [
      {
        id: 1,
        name: "Run with Anna",
        sport: "running",
        type: "running",
        start: "2026-10-25 07:00:00",
        km: 10,
        duration: "50:00",
      },
      {
        id: 2,
        name: "Ride",
        sport: "cycling",
        type: "road_biking",
        start: "2026-10-24 07:00:00",
        km: 40,
        duration: "1:30:00",
      },
    ],
    previousActivities: [
      {
        id: 3,
        name: "Quarry Loop",
        sport: "cycling",
        type: "road_biking",
        start: "2026-07-24 07:00:00",
      },
    ],
    hrv: [{ date: "2026-10-25", hrv: 50 }],
    recovery: [{ date: "2026-10-25", sleepH: 7.5, sleepScore: 80 }],
  };
  type Full = typeof full & { notes: string[] };

  beforeEach(() => {
    templateText = styledTemplate;
    writer = new DashboardWriter(
      async () => JSON.stringify(full),
      dir,
      async () => templateText,
    );
  });

  it("loads the workout laps for a page that turns them on, also on its updates", async () => {
    const workouts: (boolean | undefined)[] = [];
    writer = new DashboardWriter(
      async (_, w) => {
        workouts.push(w);
        return JSON.stringify(full);
      },
      dir,
      async () => templateText,
    );
    await writer.write({ weeks: 12 });
    // a snapshot without the workout laps does not serve a page that wants them
    await writer.write({ weeks: 12, settings: { workouts: true } });
    vi.useFakeTimers({ now: Date.now() + 20 * 60_000, toFake: ["Date"] });
    try {
      await writer.write({});
    } finally {
      vi.useRealTimers();
    }
    expect(workouts).toEqual([false, true, true]);
    expect(page()).toContain('"workouts":true');
  });

  describe("recoveryHistory", () => {
    const rows = Array.from({ length: 30 }, (_, i) => ({
      date: `2026-09-${String(i + 1).padStart(2, "0")}`,
      sleepH: 7,
      sleepScore: 80,
      rhr: 50,
    }));
    const asks: (boolean | undefined)[] = [];
    const history = (settings: Record<string, unknown>) => {
      asks.length = 0;
      writer = new DashboardWriter(
        async (_, __, h) => {
          asks.push(h);
          return JSON.stringify({ ...full, recovery: rows });
        },
        dir,
        async () => templateText,
      );
      return writer.write({ weeks: 12, settings });
    };

    // the write does not check the block of a saved page: an update reads it as it is
    const edit = async (block: string) => {
      await history({ recoveryHistory: true });
      writeFileSync(
        file,
        page().replace(
          /\/\* garmin-settings:start \*\/.*\/\* garmin-settings:end \*\//,
          `/* garmin-settings:start */${block}/* garmin-settings:end */`,
        ),
      );
      asks.length = 0;
      return later(() => writer.write({}));
    };

    it("reaches the data of a write, a preview, a view and an update, each with its own weeks", async () => {
      await history({ recoveryHistory: true });
      await writer.preview({ weeks: 11 });
      await writer.view({ weeks: 10 });
      await writer.write({ weeks: 9 });
      expect(asks).toEqual([true, true, true, true]);
    });

    it("is off when not set, and a snapshot made without it does not serve a page that wants it", async () => {
      await history({});
      expect(asks).toEqual([false]);
      await writer.write({ weeks: 12, settings: { recoveryHistory: true } });
      await writer.write({ weeks: 12, settings: { recoveryHistory: false } });
      expect(asks).toEqual([false, true, false]);
    });

    it("keeps the rows in the page, and 14 rows in the digest", async () => {
      const r = await history({ recoveryHistory: true });
      expect((readBlock(page(), "data") as Full).recovery).toHaveLength(30);
      expect(r.digest.recovery).toEqual(rows.slice(-14));
      expect(page()).toContain('"recoveryHistory":true');
    });

    describe("a data update of a saved page whose settings block was edited by hand", () => {
      it("asks without the history for a recoveryHistory that is not true", async () => {
        await edit('{"recoveryHistory":"yes"}');
        expect(asks).toEqual([false]);
      });

      it("asks with the history when exclude is null", async () => {
        await edit('{"recoveryHistory":true,"exclude":null}');
        expect(asks).toEqual([true]);
      });

      it("asks without the history, and keeps no recovery row, when exclude has recovery", async () => {
        const r = await edit('{"recoveryHistory":true,"exclude":["recovery"]}');
        expect(asks).toEqual([false]);
        expect((readBlock(page(), "data") as Full).recovery).toEqual([]);
        expect(r.digest.recovery).toEqual([]);
      });
    });

    it("asks for nothing more on a page that excludes recovery, which holds no rows", async () => {
      const r = await history({ recoveryHistory: true, exclude: ["recovery"] });
      expect(asks).toEqual([false]);
      expect((readBlock(page(), "data") as Full).recovery).toEqual([]);
      expect(r.digest.recovery).toEqual([]);
    });
  });

  describe("yearReview", () => {
    const YEAR = { v: 1, year: 2026, totals: { activities: 7 } };
    const reads: unknown[] = [];
    /** A writer whose year review is `YEAR`, or what `year` gives. */
    const yearWriter = (year: () => Promise<unknown> = async () => YEAR) =>
      new DashboardWriter(
        async () => JSON.stringify(full),
        dir,
        async () => templateText,
        undefined,
        async (s) => {
          reads.push(s);
          return (await year()) as YearSummary;
        },
      );

    beforeEach(() => {
      reads.length = 0;
      vi.mocked(log).mockClear();
      writer = yearWriter();
    });

    it.each<[string, () => Promise<unknown>]>([
      ["a write", async () => dataOf(page())],
      ["a data update", () => writer.write({}).then(() => dataOf(page()))],
      ["a refresh", () => refreshPages(writer, [file]).then(() => dataOf(page()))],
      ["a view", () => writer.view({}).then((v) => v.blocks.data)],
    ])("puts the year review into the data of %s", async (_, act) => {
      await writer.write({ settings: { yearReview: true, sports: ["running"] } });
      reads.length = 0;
      const last = page();
      const out = await act();
      expect(out).toMatchObject({ year: YEAR });
      expect(last).toContain('"yearReview":true');
    });

    it("reads the year with the settings of the page, one time for each write and view", async () => {
      const settings = { yearReview: true, sports: ["running"] };
      await writer.write({ settings });
      await writer.write({});
      await writer.view({});
      expect(reads).toEqual([settings, settings, settings]);
    });

    it("puts the year review into a page that the assistant designed", async () => {
      await writer.write({
        page: `<script>/* garmin-data:start */null/* garmin-data:end */;/* garmin-settings:start */null/* garmin-settings:end */</script>`,
        settings: { yearReview: true },
      });
      expect(dataOf(page()).year).toEqual(YEAR);
      await writer.write({});
      expect(dataOf(page()).year).toEqual(YEAR);
    });

    it.each<[string, Settings]>([
      ["{}", {}],
      ["other settings", { exclude: ["names"] }],
    ])("drops the year review when a designed page is given %s", async (_, settings) => {
      await writer.write({ settings: { yearReview: true, exclude: ["names"] } });
      await writer.write({
        page: `<script>/* garmin-data:start */null/* garmin-data:end */;/* garmin-settings:start */null/* garmin-settings:end */</script>`,
        settings,
      });
      expect(dataOf(page())).not.toHaveProperty("year");
      expect(page()).not.toContain("yearReview");
    });

    it.each([undefined, {}, { yearReview: false }])(
      "reads no year, and the data is the same, with the settings %j",
      async (settings) => {
        vi.useFakeTimers({ now: new Date("2026-10-26T12:00:00Z"), toFake: ["Date"] });
        try {
          await writer.write({ settings });
          const view = await writer.view({});
          const withReader = page();
          rmSync(file);
          await new DashboardWriter(
            async () => JSON.stringify(full),
            dir,
            async () => templateText,
          ).write({ settings });
          expect(noRev(withReader)).toBe(noRev(page()));
          expect(dataOf(withReader)).not.toHaveProperty("year");
          expect(view.blocks.data).not.toHaveProperty("year");
          expect(reads).toEqual([]);
        } finally {
          vi.useRealTimers();
        }
      },
    );

    it("removes the year review when new settings turn it off", async () => {
      await writer.write({ settings: { yearReview: true } });
      await writer.write({ settings: { yearReview: false } });
      expect(dataOf(page())).not.toHaveProperty("year");
    });

    it.each(['"yes"', "1", '"true"', "null", "{}"])(
      "reads no year on an update of a page whose yearReview was edited to %s",
      async (value) => {
        await writer.write({ settings: { yearReview: true } });
        writeFileSync(file, page().replace('"yearReview":true', `"yearReview":${value}`));
        reads.length = 0;
        await writer.write({});
        expect(dataOf(page())).not.toHaveProperty("year");
        expect((await writer.view({})).blocks.data).not.toHaveProperty("year");
        expect(reads).toEqual([]);
      },
    );

    it("keeps the year review out of the digest, and reads none for a preview", async () => {
      const r = await writer.write({ settings: { yearReview: true } });
      const view = await writer.view({});
      reads.length = 0;
      const preview = await writer.preview({});
      expect(reads).toEqual([]);
      expect(r.digest).toEqual(preview.digest);
      expect(view.digest).toEqual(preview.digest);
      expect(preview.digest).not.toHaveProperty("year");
    });

    it.each([
      [new Error("no rows"), "no rows"],
      ["no file", "no file"],
    ])("writes the page, and logs one line, when the year read fails with %s", async (e, why) => {
      writer = yearWriter(() => Promise.reject(e));
      await writer.write({ settings: { yearReview: true } });
      expect(dataOf(page())).not.toHaveProperty("year");
      expect(dataOf(page()).activities).toHaveLength(2);
      expect(vi.mocked(log).mock.calls).toEqual([
        ["WARN", `Cannot add the year review to the dashboard: ${why}`],
      ]);
      vi.mocked(log).mockClear();
      const view = await writer.view({});
      expect(view.blocks.data).not.toHaveProperty("year");
      expect(vi.mocked(log)).toHaveBeenCalledTimes(1);
    });

    it("writes the page without the year review when no reader is given", async () => {
      writer = new DashboardWriter(
        async () => JSON.stringify(full),
        dir,
        async () => templateText,
      );
      await writer.write({ settings: { yearReview: true } });
      expect(dataOf(page())).not.toHaveProperty("year");
      expect(vi.mocked(log)).not.toHaveBeenCalled();
    });

    it.each<[string, () => Promise<{ page: string }>, string]>([
      ["a new layout", () => writer.write({ layout: "preset" }), "replaced"],
      [
        "new settings",
        () => writer.write({ settings: { yearReview: true, title: "T" } }),
        "replaced",
      ],
      ["notes", () => writer.write({ notes: ["n"] }), "updated"],
      ["other weeks", () => writer.write({ weeks: 4 }), "updated"],
      [
        "new page code",
        () => {
          templateText = styledTemplate.replace(ID_A, ID_B);
          return writer.write({});
        },
        "upgraded",
      ],
    ])("has the year of this write, not of the one before, after %s", async (_, act, kind) => {
      await writer.write({ settings: { yearReview: true } });
      writer = yearWriter(async () => ({ ...YEAR, year: 2027 }));
      expect((await act()).page).toBe(kind);
      expect(dataOf(page()).year).toEqual({ ...YEAR, year: 2027 });
    });

    it.each<[string, Settings]>([
      ["no settings key", {}],
      ["another setting", { title: "T" }],
    ])("removes the year review when new settings have %s", async (_, settings) => {
      await writer.write({ settings: { yearReview: true } });
      await writer.write({ settings });
      expect(dataOf(page())).not.toHaveProperty("year");
    });

    it.each<[string, () => Promise<unknown>]>([
      ["fails", () => Promise.reject(new Error("no rows"))],
      ["gives nothing", async () => undefined],
    ])("drops the year of the write before when the read %s", async (_, year) => {
      await writer.write({ settings: { yearReview: true } });
      writer = yearWriter(year);
      await writer.write({});
      expect(dataOf(page())).not.toHaveProperty("year");
      expect(page()).toContain('"yearReview":true');
    });

    it("logs each failed read of a write that another writer makes start again", async () => {
      await writer.write({ settings: { yearReview: true } });
      let changes = 1;
      writer = yearWriter(async () => {
        if (changes-- > 0) writeFileSync(file, page().replace("<title>", "<!--x--><title>"));
        throw new Error("no rows");
      });
      vi.mocked(log).mockClear();
      await writer.write({});
      expect(page()).toContain("<!--x-->");
      expect(reads).toHaveLength(3);
      expect(vi.mocked(log)).toHaveBeenCalledTimes(2);
    });

    it("reads the year with the settings that another writer saved during the read", async () => {
      await writer.write({ settings: { yearReview: true } });
      reads.length = 0;
      let changes = 1;
      writer = yearWriter(async () => {
        if (changes-- > 0)
          writeFileSync(
            file,
            page().replace('"yearReview":true', '"yearReview":true,"exclude":["names"]'),
          );
        return { ...YEAR, year: 2000 + reads.length };
      });
      await writer.write({});
      expect(reads).toEqual([{ yearReview: true }, { yearReview: true, exclude: ["names"] }]);
      // the year of the first read can hold the names that the page now leaves out
      expect(dataOf(page()).year).toEqual({ ...YEAR, year: 2002 });
    });

    it("reads no year for a page whose excluded data cannot be read", async () => {
      await writer.write({ settings: { yearReview: true } });
      writeFileSync(
        file,
        page().replace('"yearReview":true', '"yearReview":true,"exclude":"names"'),
      );
      const before = page();
      reads.length = 0;
      const bad = /garmin-settings block of the page has a bad exclude/;
      await expect(writer.write({})).rejects.toThrow(bad);
      await expect(writer.view({})).rejects.toThrow(bad);
      expect(reads).toEqual([]);
      expect(page()).toBe(before);
    });

    it("keeps the year review, with no read, when a schedule or an edit changes the page", async () => {
      await writer.write({ settings: { yearReview: true } });
      reads.length = 0;
      await patchDue(file, "2026-10-27T06:00:00.000Z");
      expect(dataOf(page())).toMatchObject({ due: "2026-10-27T06:00:00.000Z", year: YEAR });
      await writer.edit({ layout: { base: "preset", boards: {} } });
      expect(dataOf(page()).year).toEqual(YEAR);
      expect(reads).toEqual([]);
    });

    it("has no year in the view of a page that does not exist", async () => {
      expect((await writer.view({})).blocks.data).not.toHaveProperty("year");
      expect(reads).toEqual([]);
    });

    it("keeps the next refresh time beside the year review", async () => {
      writer = new DashboardWriter(
        async () => JSON.stringify(full),
        dir,
        async () => templateText,
        { due: async () => "2026-10-27T06:00:00.000Z" },
        async () => YEAR as unknown as YearSummary,
      );
      await writer.write({ settings: { yearReview: true } });
      expect(dataOf(page())).toMatchObject({ due: "2026-10-27T06:00:00.000Z", year: YEAR });
    });

    it("writes a name of the year that closes the script or the block as text", async () => {
      const name = "</script><img src=x> /* garmin-data:end */";
      writer = yearWriter(async () => ({ ...YEAR, longest: { name } }));
      await writer.write({ settings: { yearReview: true } });
      expect(page()).not.toContain("<img src=x>");
      expect(dataOf(page()).year).toMatchObject({ longest: { name } });
    });

    it("leaves a page as it was when the setting is refused", async () => {
      await writer.write({ settings: { yearReview: true } });
      const before = page();
      const settings = { yearReview: "yes" } as unknown as Settings;
      await expect(writer.write({ settings })).rejects.toThrow("yearReview: true or false");
      expect(page()).toBe(before);
    });

    describe("the offer to an existing page", () => {
      const designed = `<script>/* garmin-data:start */null/* garmin-data:end */;/* garmin-settings:start */null/* garmin-settings:end */</script>`;

      it.each<Settings | undefined>([
        undefined,
        {},
        { title: "T", exclude: ["recovery"] },
        { shared: false },
      ])("offers yearReview on a page with the settings %j", async (settings) => {
        expect((await writer.write({ settings })).offers).toEqual(["yearReview"]);
        expect((await writer.write({})).offers).toEqual(["yearReview"]);
      });

      it.each<Settings>([
        { yearReview: true },
        { yearReview: false },
        { shared: true },
        { shared: true, title: "T" },
      ])("offers nothing on a page with the settings %j", async (settings) => {
        expect(await writer.write({ settings })).not.toHaveProperty("offers");
        expect(await writer.write({})).not.toHaveProperty("offers");
      });

      it("offers yearReview on an update that changes the page code", async () => {
        await writer.write({});
        writeFileSync(file, page().replace(/(name="garmin-template" content=")[^"]*/, "$1old"));
        expect(await writer.write({})).toMatchObject({ page: "upgraded", offers: ["yearReview"] });
      });

      it("offers yearReview until the page has an answer, also after a refresh", async () => {
        await writer.write({});
        await refreshPages(writer, [file]);
        expect((await writer.write({})).offers).toEqual(["yearReview"]);
        await writer.write({ settings: { yearReview: false } });
        await refreshPages(writer, [file]);
        expect(await writer.write({})).not.toHaveProperty("offers");
      });

      it("offers nothing on a page that the assistant designed", async () => {
        const settings = { title: "T" };
        expect(await writer.write({ page: designed, settings })).not.toHaveProperty("offers");
        expect(await writer.write({})).not.toHaveProperty("offers");
      });

      it.each(['"yes"', "null", "0", "[]"])(
        "offers the Year tab on a page whose yearReview was set to %s by hand, and saves the answer",
        async (value) => {
          await writer.write({ settings: { title: "T", yearReview: true } });
          writeFileSync(file, page().replace('"yearReview":true', `"yearReview":${value}`));
          const r = await writer.write({});
          expect(r.offers).toEqual(["yearReview"]);
          expect(dataOf(page())).not.toHaveProperty("year");
          const answered = await writer.write({ answers: { yearReview: false } });
          expect(answered).not.toHaveProperty("offers");
          expect(savedSettings()).toEqual({ title: "T", yearReview: false });
        },
      );

      it.each<[unknown, boolean]>([
        ["yes", true],
        [null, true],
        [1, true],
        [true, false],
      ])("with the hand-edited shared %j, the offer is %s", async (shared, offered) => {
        await writer.write({ settings: { title: "T", shared: true } });
        const edited = page().replace('"shared":true', `"shared":${JSON.stringify(shared)}`);
        writeFileSync(file, edited);
        expect("offers" in (await writer.write({}))).toBe(offered);
      });

      describe("answers", () => {
        const kept: Settings = { title: "T", sports: ["running"], exclude: ["recovery", "names"] };

        it.each([true, false])(
          "saves %s with the other settings as they are",
          async (yearReview) => {
            await writer.write({ settings: kept });
            const before = dataOf(page());
            const r = await writer.write({ answers: { yearReview }, notes: ["Easy week."] });
            expect(r.settings).toEqual({ ...kept, yearReview });
            expect(r).not.toHaveProperty("offers");
            expect(savedSettings()).toEqual({ ...kept, yearReview });
            const { recovery, activities } = dataOf(page());
            expect({ recovery, activities }).toEqual({
              recovery: before.recovery,
              activities: before.activities,
            });
            await refreshPages(writer, [file]);
            expect(savedSettings()).toEqual({ ...kept, yearReview });
          },
        );

        it.each<[string, string, object]>([
          ["a null list", '"sports":null', { sports: null }],
          ["a setting of a newer server", '"later":[1]', { later: [1] }],
          ["a theme that this server does not have", '"themes":["x"]', { themes: ["x"] }],
        ])("saves the answer on a page with %s", async (_, text, value) => {
          await writer.write({ settings: { title: "T" } });
          writeFileSync(file, page().replace('"title":"T"', `"title":"T",${text}`));
          expect((await writer.write({})).offers).toEqual(["yearReview"]);
          const r = await writer.write({ answers: { yearReview: false }, notes: ["Easy week."] });
          expect(r.notes).toBe(1);
          expect(savedSettings()).toEqual({ title: "T", ...value, yearReview: false });
          expect(await writer.write({})).not.toHaveProperty("offers");
        });

        it("changes an answer, and the same answer again changes nothing but the data", async () => {
          await writer.write({ settings: { ...kept, yearReview: false } });
          const yes = await writer.write({ answers: { yearReview: true } });
          expect(yes).toMatchObject({ page: "replaced", settings: { ...kept, yearReview: true } });
          expect(dataOf(page()).year).toEqual(YEAR);
          expect((await writer.write({ answers: { yearReview: true } })).page).toBe("updated");
        });

        it.each([{}, { yearReview: undefined }])("with %j keeps the settings", async (answers) => {
          await writer.write({ settings: kept });
          expect((await writer.write({ answers })).offers).toEqual(["yearReview"]);
          expect(savedSettings()).toEqual(kept);
        });

        it("saves the answer on a shared page, which has no offer", async () => {
          await writer.write({ settings: { shared: true } });
          await writer.write({ answers: { yearReview: true } });
          expect(savedSettings()).toEqual({ shared: true, yearReview: true });
        });

        it("writes a first page with the answer, and a new layout keeps the settings", async () => {
          await writer.write({ answers: { yearReview: true } });
          expect(savedSettings()).toEqual({ yearReview: true });
          await writer.write({ settings: kept });
          await writer.write({ layout: "blank", answers: { yearReview: true } });
          expect(savedSettings()).toEqual({ ...kept, yearReview: true });
        });

        it.each([true, false])(
          "with a new preset layout saves %s and keeps the settings",
          async (yearReview) => {
            await writer.write({ settings: kept });
            await writer.write({ layout: "preset", answers: { yearReview } });
            expect(savedSettings()).toEqual({ ...kept, yearReview });
          },
        );

        it("with a new layout keeps the settings of a page that the assistant designed", async () => {
          await writer.write({ page: designed, settings: kept });
          await writer.write({ layout: "preset", answers: { yearReview: false } });
          expect(savedSettings()).toEqual({ ...kept, yearReview: false });
        });

        it.each(["preset", "blank"] as const)(
          "a new %s layout keeps the Year tab and the settings when there is no answer",
          async (layout) => {
            await writer.write({ settings: { ...kept, yearReview: true } });
            await writer.write({ layout });
            expect(savedSettings()).toEqual({ ...kept, yearReview: true });
          },
        );

        it.each([
          [{}, null],
          [{ yearReview: false }, { yearReview: false }],
        ])(
          "a new layout with the settings %j replaces the other settings",
          async (settings, out) => {
            await writer.write({ settings: { ...kept, yearReview: true } });
            await writer.write({ layout: "preset", settings });
            expect(savedSettings()).toEqual(out);
          },
        );

        it("refuses answers with settings, and writes nothing", async () => {
          await writer.write({ settings: kept });
          const before = page();
          await expect(
            writer.write({ settings: {}, answers: { yearReview: true } }),
          ).rejects.toThrow("Give either `settings` or `answers`");
          expect(page()).toBe(before);
        });

        it.each([
          ["title", 5],
          ["title", true],
          ["title", { a: 1 }],
          ["title", ["A"]],
          ["title", ""],
          ["title", null],
          ["themes", 5],
          ["themes", true],
          ["themes", { a: 1 }],
          ["themes", "paper"],
          ["themes", ""],
          ["themes", null],
          ["themes", []],
          ["themes", [5]],
          ["themes", ["paper", 5]],
          ["languages", 5],
          ["languages", true],
          ["languages", { a: 1 }],
          ["languages", "it"],
          ["languages", ""],
          ["languages", null],
          ["languages", []],
          ["languages", [5]],
          ["languages", ["it", 5]],
        ])("saves the answer on a page with the %s %j", async (key, value) => {
          await writer.write({ settings: { headline: "H" } });
          const own = `"headline":"H"`;
          writeFileSync(file, page().replace(own, `${own},"${key}":${JSON.stringify(value)}`));
          const r = await writer.write({ answers: { yearReview: true } });
          expect(r.page).toBe("replaced");
          expect(savedSettings()).toEqual({ headline: "H", [key]: value, yearReview: true });
          // the value is not a title or a list of names: the page has the ones without it
          expect(r.pageLanguages).toEqual(["en"]);
          expect(readBlock(page(), "languages")).toEqual({});
          expect(page()).toContain("<title>Training + Recovery</title>");
          expect(styles()).toBe(styledTemplate.match(/<style>.*<\/style>/)?.[0]);
        });

        it("saves the answer on a page with a title and themes, which the page still has", async () => {
          const own: Settings = { title: "A & B", themes: ["midnight", "paper"] };
          await writer.write({ settings: own });
          await writer.write({ answers: { yearReview: true } });
          expect(savedSettings()).toEqual({ ...own, yearReview: true });
          expect(page()).toContain("<title>A &amp; B</title>");
          expect(styles()).toContain(':root[data-theme="paper"]{');
          expect(styles()).not.toContain("ocean");
        });

        it.each([true, false, undefined])(
          "refuses a preview with the answer %s, and asks Garmin nothing",
          async (yearReview) => {
            const load = vi.fn(async () => JSON.stringify(full));
            writer = new DashboardWriter(load, dir, async () => templateText);
            await writer.write({ settings: kept });
            const before = page();
            load.mockClear();
            await expect(writer.preview({ weeks: 7, answers: { yearReview } })).rejects.toThrow(
              "Give either `preview` or `answers`, not both: a preview saves no answer",
            );
            expect(load).not.toHaveBeenCalled();
            expect(page()).toBe(before);
            // the refused call does not stop the next one
            expect((await writer.preview({ weeks: 7 })).settings).toEqual(kept);
            expect(load).toHaveBeenCalledOnce();
          },
        );

        it("refuses answers on a page that the assistant designed, and writes nothing", async () => {
          await expect(
            writer.write({ page: designed, answers: { yearReview: true } }),
          ).rejects.toThrow("`answers` need a page from the template");
          expect(existsSync(file)).toBe(false);
          await writer.write({ page: designed, settings: kept });
          const before = page();
          await expect(writer.write({ answers: { yearReview: false } })).rejects.toThrow(
            "`answers` need a page from the template",
          );
          expect(page()).toBe(before);
        });

        it.each(["{broken", '{"exclude":5}'])(
          "refuses answers on a page with the settings block %s",
          async (text) => {
            await writer.write({ settings: { title: "T" } });
            writeFileSync(file, page().replace('{"title":"T"}', text));
            const before = page();
            await expect(writer.write({ answers: { yearReview: true } })).rejects.toThrow(
              "give new settings, or delete the file",
            );
            expect(page()).toBe(before);
          },
        );
      });

      it("a designed page without a settings block takes no setting, and no setting is no reason to refuse", async () => {
        const plain = "<script>/* garmin-data:start */null/* garmin-data:end */</script>";
        await writer.write({ page: plain });
        expect((await writer.write({ settings: {} })).settings).toEqual({});
        await expect(writer.write({ settings: { yearReview: false } })).rejects.toThrow(
          "has no garmin-settings block",
        );
      });

      it("a preview says where the page comes from, and nothing without a page", async () => {
        expect(await writer.preview({})).not.toHaveProperty("pageFrom");
        await writer.write({});
        expect((await writer.preview({})).pageFrom).toBe("template");
        await writer.write({ page: designed });
        expect((await writer.preview({ settings: { title: "T" } })).pageFrom).toBe("assistant");
      });

      it("has the offer only in the reply of a write", async () => {
        await writer.write({});
        expect(await writer.preview({})).not.toHaveProperty("offers");
        expect(await writer.view({})).not.toHaveProperty("offers");
        expect(await writer.edit({})).not.toHaveProperty("offers");
      });

      it("offers yearReview on a page with since, and the answer needs no weeks", async () => {
        const kept: Settings = { since: "2026-10-05", title: "T" };
        const { settings, offers } = await writer.write({ settings: kept });
        expect(offers).toEqual(["yearReview"]);
        const r = await writer.write({ settings: { ...settings, yearReview: true } });
        expect(r.settings).toEqual({ ...kept, yearReview: true });
        expect(r).not.toHaveProperty("offers");
      });

      it.each<[Settings, boolean]>([
        [{ title: "T" }, true],
        [{ title: "T", yearReview: false }, false],
        [{ title: "T", shared: true }, false],
      ])(
        "a page with an unreadable settings block that gets %j has the offer: %s",
        async (settings, offered) => {
          await writer.write({ settings: { title: "T" } });
          writeFileSync(file, page().replace('{"title":"T"}', "{broken"));
          await expect(writer.write({})).rejects.toThrow("settings");
          expect("offers" in (await writer.write({ settings }))).toBe(offered);
        },
      );

      it.each([
        ["the page code of a template", '<meta name="garmin-template" content="0123456789abcdef">'],
        ["an empty page code", '<meta name="garmin-template" content="">'],
      ])("offers yearReview for a given page with %s", async (_, tag) => {
        const r = await writer.write({ page: `${tag}${designed}`, settings: { title: "T" } });
        expect(r.offers).toEqual(["yearReview"]);
      });

      it("offers yearReview again when a layout starts the page again with no answer", async () => {
        await writer.write({ settings: { title: "T", yearReview: false } });
        expect(await writer.write({ layout: "preset" })).not.toHaveProperty("offers");
        const r = await writer.write({ layout: "blank", settings: { title: "T" } });
        expect(r.offers).toEqual(["yearReview"]);
      });

      it.each<[string, number, boolean]>([
        ["1 ms before 15 minutes", 15 * 60_000 - 1, false],
        ["15 minutes", 15 * 60_000, true],
      ])(
        "an answer %s after an upgrade has a .bak of its own only when the build is over",
        async (_, wait, own) => {
          await writer.write({});
          const old = page().replace(/(name="garmin-template" content=")[^"]*/, "$1old");
          writeFileSync(file, old);
          vi.useFakeTimers({ now: new Date("2026-11-18T12:00:00"), toFake: ["Date"] });
          try {
            const first = await writer.write({});
            expect(first.page).toBe("upgraded");
            const upgraded = page();
            vi.setSystemTime(Date.now() + wait);
            await writer.write({ settings: { ...first.settings, yearReview: true } });
            expect(readFileSync(`${file}.bak`, "utf8")).toBe(own ? upgraded : old);
          } finally {
            vi.useRealTimers();
          }
        },
      );

      it("saves a yes when the year cannot be read, and the next update adds the year", async () => {
        const year = vi.fn(async () => YEAR).mockRejectedValueOnce(new Error("no rows"));
        writer = yearWriter(year);
        await writer.write({});
        const r = await writer.write({ settings: { yearReview: true } });
        expect(r.settings).toEqual({ yearReview: true });
        expect(r).not.toHaveProperty("offers");
        expect(dataOf(page())).not.toHaveProperty("year");
        expect(await writer.write({})).not.toHaveProperty("offers");
        expect(dataOf(page()).year).toEqual(YEAR);
      });

      it("a refresh makes no change to the settings of a page with an offer", async () => {
        await writer.write({ settings: { title: "T" } });
        const { lines, failed } = await refreshPages(writer, [file]);
        expect(failed).toEqual([]);
        expect(lines).toHaveLength(1);
        expect(lines[0]).not.toContain("yearReview");
        expect(readBlock(page(), "settings")).toEqual({ title: "T" });
      });

      it.each<[boolean, unknown]>([
        [true, YEAR],
        [false, undefined],
      ])(
        "saves the answer %s, and keeps the page that the user edited",
        async (yearReview, year) => {
          const kept: Settings = { title: "T", sports: ["running"], exclude: ["names"] };
          await writer.write({ settings: kept });
          await writer.edit({
            widgets: [{ id: "mine", title: "Mine", code: "(ctx) => 'x'", types: ["running"] }],
            place: [{ board: "running", widget: "mine" }],
            languages: { es: { "type.all": "Todo" } },
          });
          const before = page();
          const { settings } = await writer.write({});
          expect(settings).toEqual(kept);
          const r = await writer.write({ settings: { ...settings, yearReview } });
          expect(r.settings).toEqual({ ...kept, yearReview });
          for (const block of ["layout", "widgets", "i18n"] as const) {
            expect(readBlock(before, block)).not.toEqual({});
            expect(readBlock(page(), block)).toEqual(readBlock(before, block));
          }
          expect(dataOf(page()).year).toEqual(year);
          expect((await writer.write({})).settings).toEqual({ ...kept, yearReview });
          expect(dataOf(page()).year).toEqual(year);
        },
      );
    });

    it.each([["yes"], [1], [null], [[]], [{}]])("refuses the setting %j", async (yearReview) => {
      const settings = { yearReview } as unknown as { yearReview: boolean };
      const message = "Settings: yearReview: true or false";
      await expect(writer.write({ settings })).rejects.toMatchObject({ message });
      await expect(writer.preview({ settings })).rejects.toMatchObject({ message });
      expect(existsSync(file)).toBe(false);
    });
  });

  describe("since", () => {
    const asks: (number | undefined)[] = [];

    beforeEach(() => {
      asks.length = 0;
      writer = new DashboardWriter(
        async (w) => {
          asks.push(w);
          return JSON.stringify(full);
        },
        dir,
        async () => templateText,
      );
    });

    // Wednesday 18 November 2026: its week starts on Monday 16 November
    it.each([
      ["2026-11-02", 2],
      ["2026-11-08", 2],
      ["2026-11-09", 1],
      // the week of today: the shortest window, as weeks = 1
      ["2026-11-16", 1],
      ["2026-11-18", 1],
      ["2025-11-17", 52],
      ["2024-01-01", 52],
      // a saved day after today (a clock set back): the shortest window, never 0 or less
      ["2026-12-01", 1],
    ])("covers the weeks from the week of %s", (since, weeks) => {
      expect(weeksSince(since, "2026-11-18")).toBe(weeks);
    });

    it.each([
      // across New Year: Monday 28 December 2026 to Wednesday 6 January 2027
      ["2026-12-31", "2027-01-06", 1],
      // 2020 has an ISO week 53: Monday 21 December 2020 to Monday 4 January 2021
      ["2020-12-21", "2021-01-04", 2],
      // across the end of daylight saving time in Europe (25 October 2026)
      ["2026-10-19", "2026-11-02", 2],
    ])("counts the weeks from %s to %s across a year or a clock change", (since, today, weeks) => {
      expect(weeksSince(since, today)).toBe(weeks);
    });

    it("grows by one week at each later write, preview and view, and stays in the settings", async () => {
      await on("2026-11-18", () => writer.write({ settings: { since: "2026-11-04" } }));
      await on("2026-12-02", () => writer.write({}));
      await on("2026-12-09", () => writer.preview({}));
      await on("2026-12-16", () => writer.view({}));
      // the second write of a prompt (with the notes) uses the data that it already has
      await on("2026-12-16", () => writer.write({ notes: ["Easy week."] }));
      expect(asks).toEqual([2, 4, 5, 6]);
      expect(page()).toContain('"since":"2026-11-04"');
    });

    it("refuses weeks on a page with since, and settings without since bring weeks back", async () => {
      await on("2026-11-18", async () => {
        await expect(writer.write({ weeks: 4, settings: { since: "2026-11-02" } })).rejects.toThrow(
          /^Give either `weeks` or `settings.since`: the page starts on 2026-11-02/,
        );
        expect(existsSync(file)).toBe(false);
        await writer.write({ settings: { since: "2026-11-02" } });
        await expect(writer.write({ weeks: 4 })).rejects.toThrow(/the page starts on 2026-11-02/);
        await expect(writer.view({ weeks: 4 })).rejects.toThrow(/the page starts on/);
        // a preview only looks, so the creation prompts can ask for their weeks on any page
        await writer.preview({ weeks: 5 });
        await writer.write({ weeks: 4, settings: {} });
      });
      expect(asks).toEqual([2, 5, 4]);
      expect(page()).not.toContain('"since"');
    });

    it.each(["1/9/2026", "2026-9-1", "2026-02-30", "2026-13-01", 20261101])(
      "refuses since %s, which is not a day",
      async (since) => {
        await on("2026-11-18", async () => {
          await expect(writer.write({ settings: { since: since as string } })).rejects.toThrow(
            `Settings: since: ${since} is not a day as yyyy-MM-dd, e.g. 2026-09-01`,
          );
        });
        expect(existsSync(file)).toBe(false);
      },
    );

    it("refuses a since after today, and takes today", async () => {
      await on("2026-11-18", async () => {
        await expect(writer.write({ settings: { since: "2026-11-19" } })).rejects.toThrow(
          /^Settings: since: 2026-11-19 is after today$/,
        );
        await writer.write({ settings: { since: "2026-11-18" } });
      });
      // 29 February is a day only in a leap year
      await on("2028-03-01", () => writer.write({ settings: { since: "2028-02-29" } }));
      await expect(
        on("2026-11-18", () => writer.write({ settings: { since: "2026-02-29" } })),
      ).rejects.toThrow("since: 2026-02-29 is not a day");
      expect(asks).toEqual([1, 1]);
    });

    it("keeps the page's weeks when a saved since is not a day", async () => {
      await on("2026-11-18", () => writer.write({ settings: { since: "2026-11-02" } }));
      writeFileSync(file, page().replace('"since":"2026-11-02"', '"since":"last autumn"'));
      await on("2026-12-02", () => writer.write({}));
      // the data block of `full` has 12 weeks
      expect(asks).toEqual([2, 12]);
    });
  });

  it("keeps the settings of a page that Claude wrote with a settings block, for its updates", async () => {
    const workouts: (boolean | undefined)[] = [];
    writer = new DashboardWriter(
      async (_, w) => {
        workouts.push(w);
        return JSON.stringify(full);
      },
      dir,
      async () => templateText,
    );
    const own = `<html><script>window.GARMIN_SETTINGS = /* garmin-settings:start */null/* garmin-settings:end */;
const DATA = /* garmin-data:start */null/* garmin-data:end */;</script></html>`;
    await writer.write({ page: own, settings: { workouts: true, exclude: ["names"] } });
    vi.useFakeTimers({ now: Date.now() + 20 * 60_000, toFake: ["Date"] });
    try {
      await writer.write({ notes: ["n"] });
    } finally {
      vi.useRealTimers();
    }
    expect(workouts).toEqual([true, true]);
    expect(page()).toContain('{"workouts":true,"exclude":["names"]}');
    // new settings without any setting: the block is empty again
    await writer.write({ page: own, settings: {} });
    expect(page()).toContain("/* garmin-settings:start */null/* garmin-settings:end */");
  });

  describe("new settings on a page that Claude wrote", () => {
    const own = `<html><script>window.GARMIN_SETTINGS = /* garmin-settings:start */null/* garmin-settings:end */;
const DATA = /* garmin-data:start */null/* garmin-data:end */;</script></html>`;

    it("saves new settings without a page on a page that the assistant wrote", async () => {
      await writer.write({ page: own });
      await writer.write({ settings: { exclude: ["names"] } });
      expect(page()).toContain('{"exclude":["names"]}');
      const r = await later(() => writer.write({}));
      expect(r.settings).toEqual({ exclude: ["names"] });
      const d = readBlock(page(), "data") as Full;
      for (const a of d.activities) expect(a).not.toHaveProperty("name");
      expect(page()).not.toContain("Anna");
    });

    it("empty settings clear the block", async () => {
      await writer.write({ page: own });
      await writer.write({ settings: { exclude: ["names"] } });
      await writer.write({ settings: {} });
      expect(page()).toContain("/* garmin-settings:start */null/* garmin-settings:end */");
    });

    it("repairs an unreadable block of such a page", async () => {
      await writer.write({ page: own });
      writeFileSync(
        file,
        page().replace(
          "/* garmin-settings:start */null/* garmin-settings:end */",
          "/* garmin-settings:start */{bad/* garmin-settings:end */",
        ),
      );
      await later(async () => {
        await expect(writer.write({})).rejects.toThrow();
        await writer.write({ settings: { workouts: true } });
      });
      expect(readBlock(page(), "settings")).toEqual({ workouts: true });
    });

    it("applies the new settings in a scheduled refresh", async () => {
      await writer.write({ page: own });
      await writer.write({ settings: { exclude: ["names"] } });
      const r = await later(() => writer.write({ onlyExisting: true }));
      expect(r.settings).toEqual({ exclude: ["names"] });
      expect(page()).not.toContain("Anna");
    });

    it("keeps an excluded recovery and a sport filter at the next update", async () => {
      await writer.write({ page: own });
      await writer.write({ settings: { exclude: ["recovery"], sports: ["running"] } });
      await later(() => writer.write({}));
      const d = readBlock(page(), "data") as Full;
      expect(d.recovery).toEqual([]);
      expect(JSON.stringify(d.activities)).not.toContain("Ride");
    });

    it("replaces the old settings with the new ones, it does not merge", async () => {
      await writer.write({ page: own });
      await writer.write({ settings: { exclude: ["names"] } });
      await writer.write({ settings: { workouts: true } });
      expect(page()).toContain(
        '/* garmin-settings:start */{"workouts":true}/* garmin-settings:end */',
      );
    });

    it("repairs an unreadable block with empty settings", async () => {
      await writer.write({ page: own });
      writeFileSync(
        file,
        page().replace(
          "/* garmin-settings:start */null/* garmin-settings:end */",
          "/* garmin-settings:start */{bad/* garmin-settings:end */",
        ),
      );
      await later(() => writer.write({ settings: {} }));
      expect(readBlock(page(), "settings")).toBeNull();
    });

    it("accepts empty settings on a page with no settings block, and refuses real ones", async () => {
      const bare =
        "<html><script>const DATA = /* garmin-data:start */null/* garmin-data:end */;</script></html>";
      await writer.write({ page: bare });
      await writer.write({ settings: {} });
      expect(page()).not.toContain("garmin-settings");
      const before = page();
      await expect(writer.write({ settings: { exclude: ["names"] } })).rejects.toThrow(
        "this page has no garmin-settings block",
      );
      expect(page()).toBe(before);
    });

    describe("in place of a page from the template", () => {
      const old: Settings = { exclude: ["names"], sports: ["running"] };

      it.each<[string, Settings]>([
        ["workouts", { workouts: true }],
        ["recoveryHistory", { recoveryHistory: true }],
        ["yearReview", { yearReview: true }],
      ])(
        "keeps the sports and the excluded data with a copy of its settings and %s",
        async (_, yes) => {
          await writer.write({ settings: old });
          const { settings } = await writer.preview({ weeks: 12 });
          await later(() =>
            writer.write({ weeks: 12, page: own, settings: { ...settings, ...yes } }),
          );
          expect(readBlock(page(), "settings")).toEqual({ ...old, ...yes });
          expect((readBlock(page(), "data") as Full).activities.map((a) => a.sport)).toEqual([
            "running",
          ]);
          expect(page()).not.toContain("Anna");
          // the write of the coach notes gives no settings
          await later(() => writer.write({ weeks: 12, notes: ["n"] }));
          expect(readBlock(page(), "settings")).toEqual({ ...old, ...yes });
          expect(page()).not.toContain("Anna");
        },
      );

      it("gives no recovery data, and asks for none, with a Recovery trend on a page that excludes it", async () => {
        const histories: (boolean | undefined)[] = [];
        writer = new DashboardWriter(
          async (_, _laps, history) => {
            histories.push(history);
            return JSON.stringify(full);
          },
          dir,
          async () => templateText,
        );
        await writer.write({ settings: { exclude: ["recovery"] } });
        const { settings } = await writer.preview({ weeks: 12 });
        await later(() =>
          writer.write({ weeks: 12, page: own, settings: { ...settings, recoveryHistory: true } }),
        );
        expect(readBlock(page(), "data")).toMatchObject({ hrv: [], recovery: [] });
        expect(histories).not.toContain(true);
      });

      it.each<NonNullable<Settings["exclude"]>[number]>([
        "names",
        "recovery",
        "fitnessAge",
        "zones",
      ])("keeps %s out of the page with a copy of its settings", async (item) => {
        await writer.write({ settings: { exclude: [item] } });
        const before = { ...dataOf(page()), updated: "n/a" };
        const { settings } = await writer.preview({ weeks: 12 });
        await later(() => writer.write({ weeks: 12, page: own, settings }));
        expect({ ...dataOf(page()), updated: "n/a" }).toEqual(before);
        expect(readBlock(page(), "settings")).toEqual({ exclude: [item] });
        // without the copy the item comes back, so the check above is not empty
        await later(() => writer.write({ weeks: 12, page: own, settings: {} }));
        expect({ ...dataOf(page()), updated: "n/a" }).not.toEqual(before);
      });

      it("gives the repeated runs of the new sports when the preview gets new settings", async () => {
        writer = new DashboardWriter(
          async () =>
            JSON.stringify({ ...full, activities: [...full.activities, ...full.activities] }),
          dir,
          async () => templateText,
        );
        const settings: Settings = { sports: ["cycling"] };
        await writer.write({ settings });
        expect((await writer.preview({ weeks: 12 })).digest.repeatedRuns).toEqual({});
        const all = await writer.preview({ weeks: 12, settings: {} });
        expect(Object.values(all.digest.repeatedRuns)).toEqual([2]);
        expect(readBlock(page(), "settings")).toEqual(settings);
      });

      it("brings the excluded data back without the copy, so the prompt asks for it", async () => {
        await writer.write({ settings: old });
        await later(() => writer.write({ page: own, settings: { workouts: true } }));
        expect((readBlock(page(), "data") as Full).activities.map((a) => a.sport)).toEqual([
          "running",
          "cycling",
        ]);
        expect(page()).toContain("Anna");
      });

      it("refuses the copy without a settings line, and keeps the old page", async () => {
        await writer.write({ settings: old });
        const before = page();
        const bare = own.replace(/window\.GARMIN_SETTINGS.*;\n/, "");
        expect(bare).not.toContain("garmin-settings");
        await expect(
          later(() => writer.write({ weeks: 12, page: bare, settings: old })),
        ).rejects.toThrow("this page has no garmin-settings block");
        expect(page()).toBe(before);
      });

      it("writes an empty copy on a page without a settings line", async () => {
        await writer.write({});
        const { settings } = await writer.preview({ weeks: 12 });
        expect(settings).toEqual({});
        const bare = own.replace(/window\.GARMIN_SETTINGS.*;\n/, "");
        await later(() => writer.write({ weeks: 12, page: bare, settings }));
        expect((readBlock(page(), "data") as Full).activities).toHaveLength(2);
      });

      it("refuses a copy with since next to weeks, and takes it without since", async () => {
        await on("2026-11-18", async () => {
          await writer.write({ settings: { ...old, since: "2026-11-02" } });
          const { settings } = await writer.preview({ weeks: 12 });
          expect(settings.since).toBe("2026-11-02");
          await expect(writer.write({ weeks: 12, page: own, settings })).rejects.toThrow(
            /the page starts on 2026-11-02/,
          );
          const { since: _, ...rest } = settings;
          await writer.write({ weeks: 12, page: own, settings: rest });
        });
        expect(readBlock(page(), "settings")).toEqual(old);
      });
    });

    it("does not change the block of a write without settings", async () => {
      await writer.write({ page: own, settings: { exclude: ["names"] } });
      await later(() => writer.write({ notes: ["n"] }));
      expect(page()).toContain(
        '/* garmin-settings:start */{"exclude":["names"]}/* garmin-settings:end */',
      );
    });
  });

  it("leaves the names of the previous rows out of the page when the names are excluded", async () => {
    await writer.write({ settings: { exclude: ["names"] } });
    const d = readBlock(page(), "data") as Full;
    expect(d.previousActivities).toHaveLength(1);
    expect(d.previousActivities[0]).not.toHaveProperty("name");
    expect(page()).not.toContain("Quarry Loop");
    // without the exclusion the name is on the page
    await later(() => writer.write({ settings: {} }));
    expect(page()).toContain("Quarry Loop");
  });

  it("leaves out of the page and of the digest the data and the sports that the settings exclude", async () => {
    const r = await writer.write({
      settings: { sports: ["running"], exclude: ["recovery", "fitnessAge", "names", "notes"] },
      notes: ["a note"],
    });
    const d = readBlock(page(), "data") as Full;
    const { name: _, ...run } = full.activities[0];
    expect(d.activities).toEqual([run]);
    expect(d.previousActivities).toEqual([]);
    expect(d.hrv).toEqual([]);
    expect(d.recovery).toEqual([]);
    expect(d).not.toHaveProperty("fitnessAge");
    expect(d.zones).toEqual(full.zones);
    expect(d.notes).toEqual([]);
    expect(r.notes).toBe(0);
    expect(page()).not.toContain("Anna");
    expect(r.digest.hrvLast14).toEqual([]);
    expect(Object.keys(r.digest.totals)).toEqual(["running"]);
    // the digest is all the assistant gets for the notes: no sleep in it, also on a later update
    const update = await writer.write({ notes: ["n"] });
    for (const out of [JSON.stringify(r.digest), JSON.stringify(update.digest), page()]) {
      expect(out).not.toMatch(/sleep/i);
    }
  });

  it.each<[("names" | "notes")[]]>([[[]], [["names"]]])(
    "keeps the error text of a failed detail out of the page (exclude %j)",
    async (exclude) => {
      const withError = {
        ...data,
        activities: [{ ...data.activities[0], detailError: "ENOENT /Users/anna/fit/1.fit" }],
      };
      const w = new DashboardWriter(
        async () => JSON.stringify(withError),
        dir,
        async () => templateText,
      );
      const r = await w.write({ settings: { exclude } });
      expect(page()).not.toContain("detailError");
      expect(page()).not.toContain("anna");
      const [a] = (readBlock(page(), "data") as Full).activities;
      expect(a).toMatchObject({ id: 1, km: 10 });
      expect(a).not.toHaveProperty("detailError");
      expect(r.digest.totals).toBeDefined();
    },
  );

  it("keeps a title and headline from the notes call through updates, refreshes and upgrades", async () => {
    // an existing page with its own settings, then the training-dashboard prompt on a preset page
    await writer.write({ settings: { exclude: ["zones"] } });
    const first = await writer.write({ layout: "preset" });
    const own = { ...first.settings, title: "Road to Rome", headline: "Marathon block" };
    await writer.write({ notes: ["n"], settings: own });
    const kept = { exclude: ["zones"], title: "Road to Rome", headline: "Marathon block" };
    expect(readBlock(page(), "settings")).toEqual(kept);

    await writer.write({ notes: ["new"] }); // training-dashboard-update
    await writer.write({ onlyExisting: true }); // the automatic refresh
    templateText = styledTemplate.replace(ID_A, ID_B);
    expect((await writer.write({})).page).toBe("upgraded");
    expect(readBlock(page(), "settings")).toEqual(kept);
    expect(page()).toContain("<title>Road to Rome</title>");
  });

  describe.skipIf(process.platform === "win32")("mode of a shared page", () => {
    it("makes a new page private, and a new shared page readable by other users", async () => {
      await writer.write({});
      expect(mode(file)).toBe(0o600);
      const coach = join(dir, "coach.html");
      await writer.write({ path: "coach.html", settings: { shared: true } });
      expect(mode(coach)).toBe(0o644);
      expect(readBlock(readFileSync(coach, "utf8"), "settings")).toEqual({ shared: true });
      await writer.write({ path: "off.html", settings: { shared: false } });
      expect(mode(join(dir, "off.html"))).toBe(0o600);
    });

    it("keeps a shared page readable, and its setting, at an update and an upgrade", async () => {
      await writer.write({ settings: { shared: true } });
      await later(() => writer.write({ notes: ["n"] }));
      expect(mode(file)).toBe(0o644);
      templateText = styledTemplate.replace(ID_A, ID_B);
      expect((await later(() => writer.write({}))).page).toBe("upgraded");
      expect(mode(file)).toBe(0o644);
      expect(readBlock(page(), "settings")).toEqual({ shared: true });
    });

    it("previews a shared page without a file", async () => {
      await writer.preview({ settings: { shared: true } });
      expect(existsSync(file)).toBe(false);
    });

    it("keeps a folder that it makes private, also for a shared page", async () => {
      await writer.write({ path: "coach/page.html", settings: { shared: true } });
      expect(mode(join(dir, "coach"))).toBe(0o700);
      expect(mode(join(dir, "coach", "page.html"))).toBe(0o644);
    });

    // privacy: the page now holds the full data, so it must not stay readable by others
    it("makes a page private when it stops being shared", async () => {
      await writer.write({ settings: { shared: true } });
      expect(mode(file)).toBe(0o644);
      await later(() => writer.write({ settings: { shared: false } }));
      expect(mode(file)).toBe(0o600);
    });

    it("makes a page private when settings are replaced by ones without shared", async () => {
      await writer.write({ settings: { shared: true } });
      await later(() => writer.write({ settings: { title: "Mine" } }));
      expect(mode(file)).toBe(0o600);
    });

    // function: the coach can only read the page when its mode follows the setting
    it("makes a page readable when it starts being shared", async () => {
      await writer.write({});
      expect(mode(file)).toBe(0o600);
      await later(() => writer.write({ settings: { shared: true } }));
      expect(mode(file)).toBe(0o644);
    });

    // the documented way to share a page by hand is chmod 644: a plain update must not undo it
    it("keeps a mode the user set at an update that does not change shared", async () => {
      await writer.write({});
      chmodSync(file, 0o644);
      await later(() => writer.write({ notes: ["n"] }));
      expect(mode(file)).toBe(0o644);
    });

    // privacy: a page with unreadable settings may have been shared; the new settings decide its mode
    it("sets the mode from the new settings when the old settings cannot be read", async () => {
      await writer.write({ settings: { shared: true } });
      damageSettings();
      await later(() => writer.write({ settings: { title: "Coach" } }));
      expect(mode(file)).toBe(0o600);
      damageSettings();
      await later(() => writer.write({ settings: { shared: true } }));
      expect(mode(file)).toBe(0o644);
    });

    it("lets a change of shared win over a mode the user set", async () => {
      await writer.write({});
      chmodSync(file, 0o644);
      await later(() => writer.write({ settings: { shared: true } }));
      expect(mode(file)).toBe(0o644);
      await later(() => writer.write({ settings: { shared: false } }));
      expect(mode(file)).toBe(0o600);
    });
  });

  it("keeps the settings on an update and on a new layout; an argument replaces them", async () => {
    await writer.write({ settings: { exclude: ["zones"] } });
    expect(readBlock(page(), "settings")).toEqual({ exclude: ["zones"] });
    expect((await writer.write({})).page).toBe("updated");
    const beforeLayout = page();
    await writer.write({ layout: "blank" });
    expect(readBlock(page(), "settings")).toEqual({ exclude: ["zones"] });
    expect(readBlock(page(), "data")).not.toHaveProperty("zones");

    // the same build: the .bak keeps the page from before the new layout
    const r = await writer.write({ settings: { title: "Mine" } });
    expect(r.page).toBe("replaced");
    expect(r).not.toHaveProperty("backup");
    expect(readFileSync(`${file}.bak`, "utf8")).toBe(beforeLayout);
    expect(readBlock(page(), "settings")).toEqual({ title: "Mine" });
    expect((readBlock(page(), "data") as Full).zones).toEqual(full.zones);
    // empty settings give the page of the template again
    await writer.write({ settings: {} });
    expect(readBlock(page(), "settings")).toBeNull();
    expect(page()).toContain("<title>Training + Recovery</title>");
  });

  it("names a damaged settings block and the file", async () => {
    await writer.write({ settings: { exclude: ["zones"] } });
    damageSettings();
    await expect(writer.write({})).rejects.toThrow(/settings/);
    await expect(writer.write({})).rejects.toThrow(file);
  });

  it("replaces a damaged settings block when new settings are given", async () => {
    await writer.write({ settings: { exclude: ["zones"] } });
    damageSettings();
    await writer.write({ settings: { title: "Coach" } });
    expect(readBlock(page(), "settings")).toEqual({ title: "Coach" });
  });

  it("writes the title escaped, and only the CSS of the chosen themes", async () => {
    await writer.write({ settings: { title: "Coach <b>view</b>", themes: ["midnight", "paper"] } });
    const s = page();
    expect(s).toContain("<title>Coach &lt;b&gt;view&lt;/b&gt;</title>");
    expect(s).not.toContain('data-theme="ocean"');
    expect(s).toContain(':root[data-theme="paper"]{--bg:#fff}');
    // a rule of several themes and the default stay
    expect(s).toContain(':root,:root[data-theme="midnight"],:root[data-theme="system"]{--bg:#000}');
    expect(s).toContain(':root[data-theme="paper"],:root[data-theme="mist"]{--line:#ccc}');
    // system is not chosen: its rule in @media goes, the @media stays valid
    expect(s).toContain("@media (prefers-color-scheme:light){}");
  });

  it("writes the built-in languages that the settings keep, else the one of the profile", async () => {
    let r = await writer.write({});
    expect(readBlock(page(), "languages")).toEqual({});
    expect(r.pageLanguages).toEqual(["en"]);
    // the writer reuses the data for a while: a new one for another profile
    const fromItaly = JSON.stringify({ ...full, locale: "it" });
    writer = new DashboardWriter(
      async () => fromItaly,
      dir,
      async () => templateText,
    );
    r = await writer.write({});
    expect(Object.keys(readBlock(page(), "languages") as object)).toEqual(["it"]);
    expect(r.pageLanguages).toEqual(["en", "it"]);
    await writer.write({ settings: { languages: ["en"] } });
    expect(readBlock(page(), "languages")).toEqual({});
    r = await writer.write({ settings: { languages: ["it"] } });
    expect(Object.keys(readBlock(page(), "languages") as object)).toEqual(["it"]);
    expect(r.pageLanguages).toEqual(["it"]);
    expect(r.settings).toEqual({ languages: ["it"] });
  });

  it("names the profile language when the page has no texts in it", async () => {
    writer = profile(full, "ru");
    expect((await writer.write({})).missingProfileLanguage).toBe("ru");
    await writer.edit({ languages: { ru: { title: "Тренировки" } } });
    expect(await writer.write({})).not.toHaveProperty("missingProfileLanguage");
    for (const locale of ["en-GB", "pt-BR"]) {
      expect(await profile(full, locale).write({})).not.toHaveProperty("missingProfileLanguage");
    }
    // a built-in language that the settings leave out is not missing
    writer = profile(full, "it");
    expect(await writer.write({ settings: { languages: ["en"] } })).not.toHaveProperty(
      "missingProfileLanguage",
    );
    // a page without the block of added languages has none
    templateText = styledTemplate.replace(/^const I18N.*\n/m, "");
    const r = await profile(full, "ru").write({ path: "no-i18n.html" });
    expect(r.missingProfileLanguage).toBe("ru");
  });

  it.each([[5], [true], [{ a: 1 }], ["it"], [""], [null], [[]], [[5]], [["it", 5]]])(
    "has English and the profile language on a page with the hand-edited languages %j",
    async (value) => {
      const mine = { id: "mine", title: "Mine", code: "x", texts: { en: { title: "Mine" } } };
      writer = profile(full, "de");
      await writer.write({ settings: { headline: "H" }, layout: "preset" });
      const own = `"headline":"H"`;
      writeFileSync(file, page().replace(own, `${own},"languages":${JSON.stringify(value)}`));
      const r = await writer.write({});
      expect(r.pageLanguages).toEqual(["en", "de"]);
      expect(Object.keys(readBlock(page(), "languages") as object)).toEqual(["de"]);
      // the setting stays as it is, and an edit reads it too
      expect(savedSettings()).toEqual({ headline: "H", languages: value });
      const edited = await writer.edit({ widgets: [mine] });
      expect(edited.pageLanguages).toEqual(["en", "de"]);
    },
  );

  it.each([
    ["title", 5],
    ["headline", { a: 1 }],
    ["languages", "it"],
    ["language", 5],
    ["themes", [5]],
    ["theme", true],
    ["workouts", "yes"],
    ["recoveryHistory", 1],
    ["since", 5],
    ["shared", "true"],
    ["colour", "red"],
  ])(
    "keeps the hand-edited %s %j in the file, and gives the settings without it",
    async (key, value) => {
      await writer.write({ settings: { headline: "H", sports: ["running"] }, layout: "preset" });
      const own = `"sports":["running"]`;
      writeFileSync(
        file,
        page().replace(own, `${own},${JSON.stringify(key)}:${JSON.stringify(value)}`),
      );
      const block = { headline: "H", sports: ["running"], [key]: value };
      const settings = { ...(key === "headline" ? {} : { headline: "H" }), sports: ["running"] };
      const r = await writer.write({});
      expect(r.settings).toEqual(settings);
      expect(savedSettings()).toEqual(block);
      expect((await writer.preview({})).settings).toEqual(settings);
      expect((await writer.view({})).blocks.settings).toEqual(settings);
      expect(await writer.settings()).toEqual(settings);
      // the settings of a reply can be given back: a new write refuses the others
      const again = JSON.parse(JSON.stringify(r.settings));
      expect((await writer.write({ settings: again, layout: "preset" })).settings).toEqual(
        settings,
      );
      expect(savedSettings()).toEqual(again);
    },
  );

  describe("a name in exclude that this server does not know", () => {
    it.each<[string, NonNullable<Settings["exclude"]>]>([
      ['["sleep","zones"]', ["zones"]],
      ['["zones","sleep","power"]', ["zones"]],
      // only such names: the reply has an empty list
      ['["sleep"]', []],
    ])("stays when the settings of a reply are given back (%s)", async (saved, known) => {
      await pageWith(saved);
      const { settings } = await writer.preview({});
      expect(settings).toEqual({ title: "T", exclude: known });
      const r = await writer.write({ settings: { ...settings, title: "New" } });
      expect(r.settings).toEqual({ title: "New", exclude: known });
      const names = JSON.parse(saved) as string[];
      const others = names.filter((n) => n !== "zones");
      expect(savedSettings()).toEqual({ title: "New", exclude: [...known, ...others] });
      // and again, once each
      await writer.write({ settings: r.settings, layout: "preset" });
      expect(savedSettings()).toEqual({ title: "New", exclude: [...known, ...others] });
    });

    it("stays next to another list", async () => {
      await pageWith('["sleep","zones"]');
      await writer.write({ settings: { exclude: ["names"] } });
      expect(savedSettings()).toEqual({ exclude: ["names", "sleep"] });
    });

    it.each<[string, Settings]>([
      ["a reset", {}],
      ["a reset that keeps the title", { title: "T" }],
    ])("goes with %s, which has no exclude", async (_, settings) => {
      await pageWith('["sleep","zones"]');
      await writer.write({ settings, layout: "preset" });
      expect(savedSettings()).toEqual(Object.keys(settings).length > 0 ? settings : null);
    });

    it("stays on a designed page too", async () => {
      await pageWith('["sleep"]');
      const own =
        "<script>/* garmin-data:start */null/* garmin-data:end */</script><script>/* garmin-settings:start */null/* garmin-settings:end */</script>";
      await writer.write({ page: own, settings: { exclude: ["names"] } });
      expect(savedSettings()).toEqual({ exclude: ["names", "sleep"] });
    });

    it("is still refused in a new setting, and changes no file", async () => {
      await pageWith('["sleep","zones"]');
      const before = page();
      const exclude = JSON.parse('["sleep"]') as NonNullable<Settings["exclude"]>;
      await expect(writer.write({ settings: { exclude } })).rejects.toThrow(
        /exclude: unknown sleep/,
      );
      expect(page()).toBe(before);
    });

    it.each<[string, string[]]>([
      // a value that is not a name goes
      ['["sleep",5]', ["sleep"]],
      ['["zones","sleep"],"sports":"running"', ["sleep"]],
      ['["sleep","power"],"sports":[5]', ["sleep", "power"]],
      ['["zones"],"sports":"running"', []],
    ])("stays when another part of the block is damaged (%s)", async (saved, others) => {
      await pageWith(saved);
      await expect(writer.write({ layout: "preset" })).rejects.toThrow("give new settings");
      await writer.write({ settings: { exclude: ["names"] } });
      expect(savedSettings()).toEqual({ exclude: ["names", ...others] });
    });

    it.each(["{oops", "null", "[]", '["sleep"]', '"sleep"', "5"])(
      "adds nothing from the settings block %s",
      async (block) => {
        await pageWith('["zones"]');
        writeFileSync(
          file,
          page().replace('{"title":"T","exclude":["zones"]}', () => block),
        );
        expect(page()).toContain(`garmin-settings:start */${block}/* garmin-settings:end`);
        await writer.write({ settings: { exclude: ["names"] } });
        expect(savedSettings()).toEqual({ exclude: ["names"] });
      },
    );

    it("adds nothing to a new page", async () => {
      await writer.write({ settings: { exclude: ["names"] } });
      expect(savedSettings()).toEqual({ exclude: ["names"] });
    });

    it.each(['"sleep"', "null", "5", '{"sleep":true}'])(
      "adds nothing from an exclude that is %s",
      async (saved) => {
        await pageWith(saved);
        await writer.write({ settings: { exclude: ["names"] } });
        expect(savedSettings()).toEqual({ exclude: ["names"] });
      },
    );

    it("does not come from another page", async () => {
      await pageWith('["sleep"]');
      await writer.write({ settings: { exclude: ["names"] }, path: "new.html" });
      expect(readBlock(readFileSync(join(dir, "new.html"), "utf8"), "settings")).toEqual({
        exclude: ["names"],
      });
    });
  });

  describe("a block with no setting that is valid", () => {
    beforeEach(async () => {
      await writer.write({ settings: { headline: "H" } });
      writeFileSync(file, page().replace('"headline":"H"', '"headline":5'));
    });

    it("stays on a page with new page code", async () => {
      expect((await writer.write({ layout: "preset" })).settings).toEqual({});
      expect(savedSettings()).toEqual({ headline: 5 });
    });

    it("stays on a designed page, which needs a place for it", async () => {
      const bare = "<script>/* garmin-data:start */null/* garmin-data:end */</script>";
      const before = page();
      await expect(writer.write({ page: bare })).rejects.toThrow("has no garmin-settings block");
      expect(page()).toBe(before);
      await writer.write({
        page: `${bare}<script>/* garmin-settings:start */null/* garmin-settings:end */</script>`,
      });
      expect(savedSettings()).toEqual({ headline: 5 });
    });
  });

  it("matches the profile locale by full tag, then by language", () => {
    expect(Object.keys(languagesOf({}, "it-CH"))).toEqual(["it"]);
    expect(languagesOf({}, "en")).toEqual({});
    expect(languagesOf({}, "xx")).toEqual({});
    expect(languagesOf({}, undefined)).toEqual({});
    expect(languagesOf({ languages: ["en"] }, "it")).toEqual({});
  });

  it("writes a path that starts with ~ in the home folder", async () => {
    await expect(writer.write({ path: "~/no-such-folder-garmin/x.txt" })).rejects.toThrow(
      join(homedir(), "no-such-folder-garmin", "x.txt"),
    );
  });

  it("refuses bad settings, and settings for a page that Claude wrote", async () => {
    await expect(writer.write({ settings: { sports: ["chess"] } })).rejects.toThrow(
      /sports: unknown chess/,
    );
    // the Year tab has its own setting
    await expect(writer.write({ settings: { sports: ["year"] } })).rejects.toThrow(
      /sports: unknown year/,
    );
    // a bad argument is not a broken page: no "delete the file"
    await expect(writer.preview({ settings: { sports: ["chess"] } })).rejects.toThrow(
      /^Settings: sports: unknown chess$/,
    );
    await expect(writer.write({ settings: { themes: ["neon"] } })).rejects.toThrow(/themes/);
    await expect(writer.write({ settings: { theme: "ocean", themes: ["paper"] } })).rejects.toThrow(
      /theme: one of paper/,
    );
    await expect(writer.write({ settings: { languages: ["xx"] } })).rejects.toThrow(/languages/);
    await expect(writer.write({ settings: { title: " " } })).rejects.toThrow(/title/);
    await expect(writer.write({ settings: { sports: [] } })).rejects.toThrow(/sports/);
    await expect(writer.write({ settings: { languages: [] } })).rejects.toThrow(/languages/);
    await expect(
      writer.write({ settings: { workouts: "yes" as unknown as boolean } }),
    ).rejects.toThrow(/workouts: true or false/);
    await expect(
      writer.write({ settings: { recoveryHistory: "yes" as unknown as boolean } }),
    ).rejects.toThrow(/recoveryHistory: true or false/);
    await expect(
      writer.write({ settings: { shared: "yes" as unknown as boolean } }),
    ).rejects.toThrow(/shared: true or false/);
    await expect(
      writer.write({ settings: { colour: "red" } as unknown as Record<string, never> }),
    ).rejects.toThrow(/unknown settings colour/);
    await expect(writer.write({ settings: { language: "english" } })).rejects.toThrow(
      /language: auto or a code such as en, it or pt-BR/,
    );
    expect(existsSync(file)).toBe(false);
    // a language with a region is a code too
    await writer.write({ settings: { language: "pt-BR" } });
    expect(readBlock(page(), "settings")).toEqual({ language: "pt-BR" });
    rmSync(file);
    const own = "<html><script>/* garmin-data:start */null/* garmin-data:end */</script></html>";
    await expect(writer.write({ page: own, settings: { exclude: ["names"] } })).rejects.toThrow(
      /template/,
    );
    expect(existsSync(file)).toBe(false);
  });

  it("previews without writing: the boards of all activities and the digest of the settings", async () => {
    const r = await writer.preview({ settings: { sports: ["cycling"] } });
    expect(r.settings).toEqual({ sports: ["cycling"] });
    expect(r.boards).toEqual({ running: 1, cycling: 1 });
    expect(Object.keys(r.digest.totals)).toEqual(["road_biking"]);
    expect(existsSync(file)).toBe(false);
  });

  it("previews with the settings that the page keeps, or none for a new page", async () => {
    expect((await writer.preview({})).settings).toEqual({});
    await writer.write({ settings: { sports: ["cycling"], title: "Rides" } });
    expect((await writer.preview({})).settings).toEqual({ sports: ["cycling"], title: "Rides" });
  });

  it("goes back to the default settings on a new layout, with only the title and headline kept", async () => {
    // the training-dashboard prompt: "Reset these settings" on a page with one sport
    await writer.write({ settings: { sports: ["cycling"], exclude: ["zones"], title: "Rides" } });
    const { title } = (await writer.preview({})).settings;
    const r = await writer.write({ layout: "preset", settings: { title } });
    expect(r.settings).toEqual({ title: "Rides" });
    const d = readBlock(page(), "data") as Full;
    expect(d.activities.map((a) => a.id)).toEqual([1, 2]);
    expect(d.zones).toEqual(full.zones);
    // a page without a title or headline: no settings at all
    await writer.write({ layout: "preset", settings: {} });
    expect((await writer.preview({})).settings).toEqual({});
  });

  it("keeps the page from before a rebuild in .bak when the same build writes again", async () => {
    const start = new Date(2026, 9, 28, 12).getTime();
    vi.useFakeTimers({ now: start, toFake: ["Date"] });
    try {
      await writer.write({});
      writeFileSync(file, page().replace("</script>", "// my page\n</script>"));
      const mine = page();
      await writer.write({ layout: "preset" });
      // an update in the same build keeps the build going
      expect(await writer.write({ notes: ["n"] })).toMatchObject({ page: "updated" });
      // the notes call of the same build, 1 ms before the 15 minutes end
      vi.setSystemTime(start + 15 * 60_000 - 1);
      const r = await writer.write({ settings: { title: "Mine" } });
      expect(r.page).toBe("replaced");
      expect(r).not.toHaveProperty("backup");
      expect(readFileSync(`${file}.bak`, "utf8")).toBe(mine);
      // 15 minutes after the last write, a replace keeps the page before it again
      vi.setSystemTime(start + 30 * 60_000 - 1);
      const before = page();
      expect(await writer.write({ layout: "blank" })).toMatchObject({ backup: `${file}.bak` });
      expect(readFileSync(`${file}.bak`, "utf8")).toBe(before);
      // a page that someone else changed is not the page of the build: it goes into .bak
      writeFileSync(file, page().replace("</script>", "// edited\n</script>"));
      const edited = page();
      expect(await writer.write({ layout: "preset" })).toMatchObject({ backup: `${file}.bak` });
      expect(readFileSync(`${file}.bak`, "utf8")).toBe(edited);
    } finally {
      vi.useRealTimers();
    }
  });

  it("names the file and the way out when the settings block of the page cannot be read", async () => {
    await writer.write({ settings: { sports: ["cycling"] } });
    writeFileSync(
      file,
      page().replace(/garmin-settings:start \*\/.*?\/\*/, "garmin-settings:start */{oops/*"),
    );
    const way =
      /settings block of the page is not valid JSON in .*garmin-dashboard\.html: give new settings, or delete the file/;
    await expect(writer.preview({})).rejects.toThrow(way);
    await expect(writer.write({ layout: "preset" })).rejects.toThrow(way);
    // new settings replace the broken block
    expect((await writer.preview({ settings: { sports: ["running"] } })).settings).toEqual({
      sports: ["running"],
    });
    await writer.write({ layout: "preset", settings: {} });
    expect((await writer.preview({})).settings).toEqual({});
  });

  it("views a new page with the preset layout and writes nothing", async () => {
    const r = await writer.view({});
    expect(existsSync(file)).toBe(false);
    expect(r.blocks.layout).toEqual({ rev: "preset", base: "preset", boards: {} });
    expect(r.blocks.settings).toEqual({});
    expect((r.blocks.data as Full).activities.map((a) => a.id)).toEqual([1, 2]);
    expect(r.digest).toEqual(digest(full));
  });

  it("views the saved page: its blocks and settings, with the same data filter", async () => {
    await writer.write({ settings: { sports: ["running"], exclude: ["names", "zones"] } });
    await writer.edit({ languages: { de: { title: "Training" } } });
    const saved = page();
    const { blocks, digest: d, path } = await writer.view({});
    expect(page()).toBe(saved);
    expect(path).toBe(file);
    expect(blocks.settings).toEqual({ sports: ["running"], exclude: ["names", "zones"] });
    for (const b of ["layout", "widgets", "languages", "i18n"] as const) {
      expect(blocks[b]).toEqual(readBlock(saved, b));
    }
    const { updated: _, ...rest } = blocks.data as Full & { updated: string };
    const { updated: __, ...written } = readBlock(saved, "data") as Full & { updated: string };
    expect(rest).toEqual(written);
    expect(JSON.stringify(blocks.data)).not.toContain("Run with Anna");
    expect(blocks.data).not.toHaveProperty("zones");
    expect(Object.keys(d.totals)).toEqual(["running"]);
  });

  it("views a page that Claude wrote with the preset layout, and its settings still filter", async () => {
    const own =
      "<html><script>/* garmin-settings:start */null/* garmin-settings:end */ /* garmin-data:start */null/* garmin-data:end */</script></html>";
    await writer.write({ page: own, settings: { exclude: ["names"] } });
    const { blocks } = await writer.view({});
    expect(blocks.layout).toEqual({ rev: "preset", base: "preset", boards: {} });
    expect(blocks.settings).toEqual({ exclude: ["names"] });
    expect(JSON.stringify(blocks.data)).not.toContain("Run with Anna");
  });

  it("refuses to view a page whose settings block cannot be read, and names the way out", async () => {
    await writer.write({ settings: { exclude: ["names"] } });
    writeFileSync(
      file,
      page().replace(/garmin-settings:start \*\/.*?\/\*/, "garmin-settings:start */{oops/*"),
    );
    // without readable settings the view could show data that the page leaves out
    await expect(writer.view({})).rejects.toThrow(
      /settings block of the page is not valid JSON in .*garmin-dashboard\.html: give new settings, or delete the file/,
    );
  });
  describe("while another process writes the page", () => {
    it.each([
      ["layout", { rev: "r9", base: "blank", boards: {} }, [1, 2]],
      ["widgets", [{ id: "w", title: "W", code: "x" }], [1, 2]],
      ["i18n", { de: { title: "Training" } }, [1, 2]],
      ["settings", { sports: ["running"] }, [1]],
    ] as const)(
      "keeps an edit to the %s block made during the Garmin calls",
      async (block, value, ids) => {
        await writer.write({});
        const { w, calls } = racingWriter(full, () =>
          writeFileSync(file, writeBlock(page(), block, value)),
        );
        expect((await w.write({ notes: ["n"] })).page).toBe("updated");
        expect(readBlock(page(), block)).toEqual(value);
        const written = readBlock(page(), "data") as Full;
        expect(written.notes).toEqual(["n"]);
        expect(written.activities.map((a) => a.id)).toEqual(ids);
        // the second try uses the snapshot: Garmin is called once
        expect(calls).toEqual({ garmin: 1, template: 2 });
      },
    );

    it("reads the page once and writes it when nothing changed it", async () => {
      await writer.write({});
      const before = code(page());
      const { w, calls } = racingWriter(full, () => {});
      expect((await w.write({})).page).toBe("updated");
      expect(code(page())).toBe(before);
      expect(calls).toEqual({ garmin: 1, template: 1 });
    });

    it("starts again when only the data changed (a parallel refresh), and writes its own data", async () => {
      await writer.write({});
      const { w, calls } = racingWriter(full, () =>
        writeFileSync(file, writeBlock(page(), "data", { ...full, notes: ["other"] })),
      );
      expect((await w.write({ notes: ["mine"] })).page).toBe("updated");
      expect(readBlock(page(), "data")).toMatchObject({ notes: ["mine"] });
      expect(calls).toEqual({ garmin: 1, template: 2 });
    });

    it("refuses to refresh a page deleted during the Garmin calls, and makes no new one", async () => {
      await writer.write({});
      const { w } = racingWriter(full, () => rmSync(file));
      await expect(w.write({ onlyExisting: true })).rejects.toThrow(/does not exist/);
      expect(existsSync(file)).toBe(false);
      expect(existsSync(`${file}.bak`)).toBe(false);
    });

    it("refuses to write over a file that stopped being a page during the Garmin calls", async () => {
      await writer.write({});
      const { w } = racingWriter(full, () => writeFileSync(file, "<p>my notes</p>"));
      await expect(w.write({})).rejects.toThrow(/not a dashboard page/);
      expect(page()).toBe("<p>my notes</p>");
    });

    it("never writes dashboard data into a year card", async () => {
      const card = cardFile();
      writeFileSync(file, card);
      await expect(writer.write({})).rejects.toThrow(
        `${file} is a year card, not a dashboard page: it is left as it is`,
      );
      expect(page()).toBe(card);
      expect(existsSync(`${file}.bak`)).toBe(false);
    });

    it("gives no page info for a year card, and info for a dashboard page", () => {
      expect(pageInfo(cardFile())).toBeUndefined();
      expect(pageInfo("/* garmin-data:start */{}/* garmin-data:end */")).toMatchObject({
        server: "n/a",
      });
    });

    it.each([
      ["an activity named card", { activities: [{ card: 1 }], notes: ["card"] }],
      ["a null data block", null],
      ["a data block with card deeper", { x: { card: {} } }],
    ])("still accepts a dashboard page with %s", async (_name, block) => {
      writeFileSync(
        file,
        writeBlock("/* garmin-data:start */{}/* garmin-data:end */", "data", block),
      );
      await expect(readExisting(file)).resolves.toContain("garmin-data");
    });

    it("keeps the page and the .bak when a rebuild fails on a page that changes twice", async () => {
      await writer.write({});
      writeFileSync(`${file}.bak`, "older");
      let n = 0;
      const w = new DashboardWriter(
        async () => JSON.stringify(full),
        dir,
        async () => {
          writeFileSync(file, page().replace("</script>", `// edit ${++n}\n</script>`));
          return templateText;
        },
      );
      await expect(w.write({ layout: "blank" })).rejects.toThrow(
        /garmin-dashboard\.html changed twice while it was being updated: run the update again/,
      );
      expect(readFileSync(`${file}.bak`, "utf8")).toBe("older");
      expect(page()).toContain("// edit 2");
      expect(readBlock(page(), "layout")).toMatchObject({ base: "preset" });
    });

    it("keeps in .bak an edit made during the second write of a build", async () => {
      let edit = false;
      const w = new DashboardWriter(
        async () => JSON.stringify(full),
        dir,
        async () => {
          if (edit) {
            edit = false;
            writeFileSync(file, writeBlock(page(), "i18n", { de: { title: "Training" } }));
          }
          return templateText;
        },
      );
      await w.write({});
      expect(await w.write({ layout: "blank" })).toMatchObject({ backup: `${file}.bak` });
      edit = true;
      // the page is no longer the one this build wrote: the edited page goes to .bak
      expect(await w.write({ layout: "preset" })).toMatchObject({ backup: `${file}.bak` });
      const bak = readFileSync(`${file}.bak`, "utf8");
      expect(readBlock(bak, "i18n")).toEqual({ de: { title: "Training" } });
      // the page written by the second try is the build's page: the next write keeps that .bak
      expect(await w.write({ layout: "blank" })).not.toHaveProperty("backup");
      expect(readFileSync(`${file}.bak`, "utf8")).toBe(bak);
    });
  });
});

/** A page whose template has a settings block, written once. */
const settingsTemplate = async () => {
  templateText = template(
    ID_B,
    "window.S = /* garmin-settings:start */null/* garmin-settings:end */;\n",
  );
  rmSync(file);
  await writer.write({});
};
const setLayout = (value: unknown) => writeFileSync(file, writeBlock(page(), "layout", value));
const widgetsOf = (name: string) =>
  (
    readBlock(page(), "layout") as {
      boards: Record<string, { widget: string }[]>;
    }
  ).boards[name]?.map((i) => i.widget);
/** The page without its layout block and its update time. */
const withoutLayout = (text: string) =>
  text
    .replace(/\/\* garmin-layout:start.*?garmin-layout:end \*\//s, "")
    .replace(/"updated":"[^"]*"/, "");

describe("writeDashboard new preset widgets", () => {
  /** The running board of the preset, without longRuns. */
  const missing = preset("running").filter((i) => i.widget !== "longRuns");
  const edited = (extra: Record<string, unknown> = {}) => ({
    rev: "r1",
    base: "preset",
    boards: { running: missing },
    seen: { running: missing.map((i) => i.widget) },
    ...extra,
  });

  beforeEach(async () => {
    await writer.write({});
  });

  it("adds the widget and the record on an update, keeping rev, kind and no .bak", async () => {
    setLayout(edited());
    const r = await writer.write({});
    expect(r).toMatchObject({ page: "updated", addedWidgets: { running: ["longRuns"] } });
    expect(r.backup).toBeUndefined();
    expect(existsSync(`${file}.bak`)).toBe(false);
    const layout = readBlock(page(), "layout") as { rev: string; seen: Record<string, string[]> };
    expect(layout.rev).toBe("r1");
    expect(layout.seen.running).toEqual(preset("running").map((i) => i.widget));
    expect(widgetsOf("running")).toContain("longRuns");
  });

  it("adds them on an upgrade and keeps the .bak", async () => {
    setLayout(edited());
    writeFileSync(
      file,
      page().replace(/(<meta name="garmin-template" content=")[^"]*(")/, `$1${ID_A}$2`),
    );
    const r = await writer.write({});
    expect(r).toMatchObject({
      page: "upgraded",
      backup: `${file}.bak`,
      addedWidgets: { running: ["longRuns"] },
    });
    expect(widgetsOf("running")).toContain("longRuns");
  });

  it("adds them when new settings replace the page, and keeps the .bak", async () => {
    templateText = template(
      ID_B,
      "window.S = /* garmin-settings:start */null/* garmin-settings:end */;\n",
    );
    rmSync(file);
    await writer.write({});
    setLayout(edited());
    const r = await writer.write({ settings: { title: "Mine" } });
    expect(r).toMatchObject({
      page: "replaced",
      backup: `${file}.bak`,
      addedWidgets: { running: ["longRuns"] },
    });
    expect(widgetsOf("running")).toContain("longRuns");
  });

  it("gives a page from before the record nothing back, and saves the record", async () => {
    setLayout(edited({ seen: undefined }));
    const r = await writer.write({});
    expect(r).not.toHaveProperty("addedWidgets");
    expect(widgetsOf("running")).toEqual(missing.map((i) => i.widget));
    expect((readBlock(page(), "layout") as { seen: unknown }).seen).toEqual({
      running: preset("running").map((i) => i.widget),
    });
  });

  it("keeps a layout from editDashboard without a record through the next update", async () => {
    await writer.edit({ layout: { base: "preset", boards: { all: preset("all").slice(0, 1) } } });
    const r = await writer.write({});
    expect(r).not.toHaveProperty("addedWidgets");
    expect(widgetsOf("all")).toHaveLength(1);
  });

  it("keeps the width from before Auto-arrange through an edit and the next update", async () => {
    const [first] = preset("all");
    const tile = { ...first, span: 3, baseSpan: 1 };
    await writer.edit({ layout: { base: "preset", boards: { all: [tile] } } });
    await writer.write({});
    const { boards } = readBlock(page(), "layout") as { boards: { all: unknown[] } };
    expect(boards.all).toEqual([tile]);
  });

  it("does not throw on a board named like a property of Object", async () => {
    for (const name of ["constructor", "__proto__", "toString"]) {
      const layout = `{"rev":"r1","base":"preset","boards":{"${name}":[]},"seen":{"${name}":[]}}`;
      setLayout(JSON.parse(layout));
      // the board has a tab when the data has an activity of that sport
      const sport = { ...data.activities[0], type: "other", sport: name };
      writer = new DashboardWriter(
        async () => JSON.stringify({ ...data, activities: [sport] }),
        dir,
        async () => templateText,
      );
      const r = await writer.write({});
      expect(Object.hasOwn(r.addedWidgets ?? {}, name), name).toBe(true);
      expect(Object.entries(r.addedWidgets ?? {})).toEqual([
        [name, ["typeKpis", "typeWeekly", "hrZones", "records", "activities"]],
      ]);
    }
  });

  /** The running board without workoutTrend, and not met: the only new widget is the opt-in one. */
  const withoutTrend = () => {
    const board = preset("running").filter((i) => i.widget !== "workoutTrend");
    return edited({ boards: { running: board }, seen: { running: board.map((i) => i.widget) } });
  };

  it("saves a widget that the page withholds but does not report it", async () => {
    setLayout(withoutTrend());
    const r = await writer.write({});
    expect(r).not.toHaveProperty("addedWidgets");
    expect(widgetsOf("running")).toContain("workoutTrend");
  });

  it("reports a widget that an opt-in setting turns on", async () => {
    templateText = template(
      ID_B,
      "window.S = /* garmin-settings:start */null/* garmin-settings:end */;\n",
    );
    rmSync(file);
    await writer.write({});
    setLayout(withoutTrend());
    // the settings of this write decide what the page shows, not those of the page before
    const r = await writer.write({ settings: { workouts: true } });
    expect(r).toMatchObject({ addedWidgets: { running: ["workoutTrend"] } });
  });

  /** The Recovery board without recoveryTrend, and not met: the only new widget is the opt-in one. */
  const withoutRecoveryTrend = () => {
    const board = preset("recovery").filter((i) => i.widget !== "recoveryTrend");
    return edited({ boards: { recovery: board }, seen: { recovery: board.map((i) => i.widget) } });
  };
  it("reports the Recovery trend when its setting is newly on", async () => {
    await settingsTemplate();
    setLayout(withoutRecoveryTrend());
    const r = await writer.write({ settings: { recoveryHistory: true } });
    expect(r).toMatchObject({ addedWidgets: { recovery: ["recoveryTrend"] } });
  });

  it("reports the Recovery trend on a page of one sport, because the Recovery board does not depend on the sports", async () => {
    await settingsTemplate();
    setLayout(withoutRecoveryTrend());
    const r = await writer.write({ settings: { sports: ["cycling"], recoveryHistory: true } });
    expect(r.addedWidgets?.recovery).toEqual(["recoveryTrend"]);
  });

  it("does not report the Recovery trend without its setting, and reports it on a later update with it", async () => {
    await settingsTemplate();
    setLayout(withoutRecoveryTrend());
    expect(await writer.write({})).not.toHaveProperty("addedWidgets");
    setLayout(withoutRecoveryTrend());
    const r = await writer.write({ settings: { recoveryHistory: true } });
    expect(r).toMatchObject({ addedWidgets: { recovery: ["recoveryTrend"] } });
  });

  it("reports a sport board only when the page has a tab for it", async () => {
    const swim = preset("swimming").filter((i) => i.widget !== "swimDetails");
    const layout = (name: string) =>
      edited({
        boards: { [name]: swim },
        seen: { [name]: swim.map((i) => i.widget) },
      });
    // no swimming in the data: no tab
    setLayout(layout("swimming"));
    expect(await writer.write({})).not.toHaveProperty("addedWidgets");
    // a ride in the data gives the cycling tab
    const ride = { ...data.activities[0], type: "cycling", sport: "cycling" };
    writer = new DashboardWriter(
      async () => JSON.stringify({ ...data, activities: [ride] }),
      dir,
      async () => templateText,
    );
    const cycling = preset("cycling").filter((i) => i.widget !== "bikeDetails");
    setLayout(
      edited({
        boards: { cycling },
        seen: { cycling: cycling.map((i) => i.widget) },
      }),
    );
    expect(await writer.write({})).toMatchObject({ addedWidgets: { cycling: ["bikeDetails"] } });
  });

  it("does not report the recovery board of a page that leaves recovery out", async () => {
    templateText = template(
      ID_B,
      "window.S = /* garmin-settings:start */null/* garmin-settings:end */;\n",
    );
    rmSync(file);
    await writer.write({});
    const board = preset("recovery").filter((i) => i.widget !== "fitnessAge");
    setLayout(
      edited({ boards: { recovery: board }, seen: { recovery: board.map((i) => i.widget) } }),
    );
    expect(await writer.write({ settings: { exclude: ["recovery"] } })).not.toHaveProperty(
      "addedWidgets",
    );
    setLayout(
      edited({ boards: { recovery: board }, seen: { recovery: board.map((i) => i.widget) } }),
    );
    expect(await writer.write({ settings: { exclude: [] } })).toMatchObject({
      addedWidgets: { recovery: ["fitnessAge"] },
    });
  });

  it("reports the warning signs once for an edited Recovery board", async () => {
    templateText = template(
      ID_B,
      "window.S = /* garmin-settings:start */null/* garmin-settings:end */;\n",
    );
    rmSync(file);
    await writer.write({});
    const board = preset("recovery").filter((i) => i.widget !== "warningSigns");
    setLayout(
      edited({ boards: { recovery: board }, seen: { recovery: board.map((i) => i.widget) } }),
    );
    expect(await writer.write({})).toMatchObject({ addedWidgets: { recovery: ["warningSigns"] } });
    expect(await writer.write({})).not.toHaveProperty("addedWidgets");
  });

  it("reports the ride efficiency once for an edited Bike board", async () => {
    templateText = template(
      ID_B,
      "window.S = /* garmin-settings:start */null/* garmin-settings:end */;\n",
    );
    rmSync(file);
    // a ride in the data gives the cycling tab
    const ride = { ...data.activities[0], type: "cycling", sport: "cycling" };
    writer = new DashboardWriter(
      async () => JSON.stringify({ ...data, activities: [ride] }),
      dir,
      async () => templateText,
    );
    await writer.write({});
    const board = preset("cycling").filter((i) => i.widget !== "rideEfficiency");
    setLayout(
      edited({ boards: { cycling: board }, seen: { cycling: board.map((i) => i.widget) } }),
    );
    expect(await writer.write({})).toMatchObject({ addedWidgets: { cycling: ["rideEfficiency"] } });
    expect(await writer.write({})).not.toHaveProperty("addedWidgets");
  });

  it("reports the boards of the sports that the page keeps, and all and recovery", async () => {
    templateText = template(
      ID_B,
      "window.S = /* garmin-settings:start */null/* garmin-settings:end */;\n",
    );
    rmSync(file);
    await writer.write({});
    const all = preset("all").filter((i) => i.widget !== "records");
    setLayout(
      edited({
        boards: { running: missing, all },
        seen: { running: missing.map((i) => i.widget), all: all.map((i) => i.widget) },
      }),
    );
    const r = await writer.write({ settings: { sports: ["cycling"] } });
    // running is left out: its widget is saved but not reported
    expect(r.addedWidgets).toEqual({ all: ["records"] });
    expect(widgetsOf("running")).toContain("longRuns");
  });

  it("adds nothing on a second write", async () => {
    setLayout(edited());
    await writer.write({});
    const first = readBlock(page(), "layout");
    const r = await writer.write({});
    expect(r).not.toHaveProperty("addedWidgets");
    expect(readBlock(page(), "layout")).toEqual(first);
  });

  it("saves only the record when the board has every preset widget", async () => {
    setLayout(edited({ boards: { running: preset("running") } }));
    const r = await writer.write({});
    expect(r).not.toHaveProperty("addedWidgets");
    expect(r.page).toBe("updated");
    expect((readBlock(page(), "layout") as { seen: unknown }).seen).toEqual({
      running: preset("running").map((i) => i.widget),
    });
  });

  it("does not stop on a layout block that is not valid JSON", async () => {
    writeFileSync(file, page().replace(/(garmin-layout:start \*\/).*?(\/\*)/, "$1{nope$2"));
    const before = page();
    const r = await writer.write({});
    expect(r).not.toHaveProperty("addedWidgets");
    expect(page().match(/garmin-layout:start \*\/(.*?)\/\* garmin-layout:end/)?.[1]).toBe(
      before.match(/garmin-layout:start \*\/(.*?)\/\* garmin-layout:end/)?.[1],
    );
  });

  it("leaves a blank layout, a new layout, a first write and your own page alone", async () => {
    setLayout(edited({ base: "blank" }));
    expect(await writer.write({})).not.toHaveProperty("addedWidgets");
    expect(widgetsOf("running")).toEqual(missing.map((i) => i.widget));

    setLayout(edited());
    const fresh = await writer.write({ layout: "preset" });
    expect(fresh).not.toHaveProperty("addedWidgets");
    expect(readBlock(page(), "layout")).toMatchObject({ boards: {} });

    rmSync(file);
    expect(await writer.write({})).not.toHaveProperty("addedWidgets");

    const own = `<script>/* garmin-data:start */null/* garmin-data:end */ /* garmin-layout:start */${JSON.stringify(edited())}/* garmin-layout:end */</script>`;
    expect(await writer.write({ page: own })).not.toHaveProperty("addedWidgets");
    expect(readBlock(page(), "layout")).toEqual(edited());
    // the next update does not take the layout of your own page either
    expect(await writer.write({})).not.toHaveProperty("addedWidgets");
    expect(readBlock(page(), "layout")).toEqual(edited());
  });

  it("changes only the layout block: data, notes and settings stay as without the merge", async () => {
    const notes = ["Easy week"];
    await writer.write({ notes });
    const plain = page();
    setLayout(edited());
    await writer.write({ notes });
    expect(withoutLayout(page())).toBe(withoutLayout(plain));
  });
});

/** The refresh record of the saved page. */
const record = () => readBlock(page(), "refresh");
/** The running board of an edited layout, without this widget. */
const running = (without: string) => {
  const board = preset("running").filter((i) => i.widget !== without);
  return {
    rev: "r1",
    base: "preset",
    boards: { running: board },
    seen: { running: board.map((i) => i.widget) },
  };
};

describe("writeDashboard refresh record", () => {
  const MARK = "window.R = /* garmin-refresh:start */null/* garmin-refresh:end */;\n";
  const SETTINGS = "window.S = /* garmin-settings:start */null/* garmin-settings:end */;\n";
  /** A page of code ID_A with a data block of this server version, then the template moves to ID_B. */
  async function oldPage(server?: string) {
    templateText = template(ID_A, MARK + SETTINGS);
    await writer.write({});
    if (server !== undefined) {
      writeFileSync(file, writeBlock(page(), "data", { server }));
    }
    templateText = template(ID_B, MARK + SETTINGS);
  }
  const first = { from: "0.5.0", server: serverVersion, code: ID_B, widgets: {} };

  it("saves the versions and the page code on an upgrade, with no widget", async () => {
    await oldPage("0.5.0");
    await writer.write({});
    expect(record()).toEqual(first);
  });

  it("gives n/a as the old version of a page with no server", async () => {
    await oldPage();
    writeFileSync(file, writeBlock(page(), "data", { weeks: 12 }));
    await writer.write({});
    expect(record()).toMatchObject({ from: "n/a" });
  });

  it("saves widget names, not the numbered ids of the result", async () => {
    await oldPage("0.5.0");
    const board = preset("running").filter((i) => i.widget !== "longRuns");
    // the id longRuns is taken by another widget, so the new instance is longRuns-2
    const taken = { id: "longRuns", widget: "typeKpis", span: 1 };
    const boards = { running: [...board, taken] };
    writeFileSync(
      file,
      writeBlock(page(), "layout", {
        rev: "r1",
        base: "preset",
        boards,
        seen: { running: board.map((i) => i.widget) },
      }),
    );
    const r = await writer.write({});
    expect(r.addedWidgets).toEqual({ running: ["longRuns-2"] });
    expect(record()).toMatchObject({ widgets: { running: ["longRuns"] } });
  });

  it("leaves out a widget that the page withholds, as the result does", async () => {
    await oldPage("0.5.0");
    writeFileSync(file, writeBlock(page(), "layout", running("workoutTrend")));
    const r = await writer.write({});
    expect(r).not.toHaveProperty("addedWidgets");
    expect(record()).toMatchObject({ widgets: {} });
  });

  it("keeps the record on a data-only update, also when the update adds a widget", async () => {
    await oldPage("0.5.0");
    await writer.write({});
    expect((await writer.write({})).page).toBe("updated");
    expect(record()).toEqual(first);
    writeFileSync(file, writeBlock(page(), "layout", running("longRuns")));
    expect(await writer.write({})).toMatchObject({
      page: "updated",
      addedWidgets: { running: ["longRuns"] },
    });
    expect(record()).toEqual(first);
  });

  it("copies the record on a write for new settings with the same page code", async () => {
    await oldPage("0.5.0");
    await writer.write({});
    const r = await writer.write({ settings: { title: "Mine" } });
    expect(r.page).toBe("replaced");
    expect(record()).toEqual(first);
  });

  it("drops a record that is not valid JSON and still writes", async () => {
    await oldPage("0.5.0");
    await writer.write({});
    writeFileSync(
      file,
      page().replace(/(garmin-refresh:start \*\/).*?(\/\* garmin-refresh:end)/s, "$1{oops$2"),
    );
    const r = await writer.write({ settings: { title: "Mine" } });
    expect(r.page).toBe("replaced");
    expect(record()).toBeNull();
  });

  it("writes no record when a newer server wrote the page before", async () => {
    await oldPage(`${Number(serverVersion.split(".")[0]) + 1}.0.0`);
    expect((await writer.write({})).page).toBe("upgraded");
    expect(record()).toBeNull();
  });

  it("orders versions by number, and ignores a version that is not x.y.z", () => {
    expect(olderThan("0.9.0", "0.10.0")).toBe(true);
    expect(olderThan("0.10.0", "0.9.0")).toBe(false);
    expect(olderThan("1.2.3", "1.2.3")).toBe(false);
    expect(olderThan("n/a", "1.0.0")).toBe(false);
    expect(olderThan("1.0.0", "n/a")).toBe(false);
  });

  it("still writes a record when the server version is the same", async () => {
    await oldPage(serverVersion);
    await writer.write({});
    expect(record()).toMatchObject({ from: serverVersion, server: serverVersion });
  });

  it("drops a record that cannot be written back, and still writes", async () => {
    await oldPage("0.5.0");
    await writer.write({});
    writeFileSync(
      file,
      page().replace(
        /(garmin-refresh:start \*\/).*?(\/\* garmin-refresh:end)/s,
        '$1{"poison":1}$2',
      ),
    );
    // a value deep enough to pass a check can still fail in writeBlock: make only that call throw
    const real = JSON.stringify;
    const spy = vi.spyOn(JSON, "stringify").mockImplementation((v, ...rest) => {
      if (
        (v as { poison?: number } | null)?.poison === 1 &&
        new Error().stack?.includes("writeBlock")
      ) {
        throw new RangeError("deep");
      }
      return real(v, ...(rest as [never, never]));
    });
    try {
      const r = await writer.write({ settings: { title: "Mine" } });
      expect(r.page).toBe("replaced");
    } finally {
      spy.mockRestore();
    }
    expect(record()).toBeNull();
  });

  it("gives a new layout and a new page no record", async () => {
    await oldPage("0.5.0");
    await writer.write({});
    await writer.write({ layout: "preset" });
    expect(record()).toBeNull();
    rmSync(file);
    await writer.write({});
    expect(record()).toBeNull();
  });

  it("writes your own page, with or without the marker, as it is", async () => {
    await oldPage("0.5.0");
    await writer.write({});
    const own = dataPage("null");
    await writer.write({ page: own });
    expect(page()).toContain("garmin-data:start");
    expect(page()).not.toContain("garmin-refresh");
  });

  it("keeps the record when the assistant edits the page", async () => {
    await oldPage("0.5.0");
    await writer.write({});
    await writer.edit({ languages: { de: { title: "Training" } } });
    expect(record()).toEqual(first);
  });

  it("does not give the chat view the record", async () => {
    await oldPage("0.5.0");
    await writer.write({});
    expect(Object.keys((await writer.view({})).blocks).toSorted()).toEqual(
      ["data", "i18n", "languages", "layout", "settings", "widgets"].toSorted(),
    );
  });
});

describe("writeBlock", () => {
  const empty = "/* garmin-layout:start */null/* garmin-layout:end */";

  it("escapes < and *, so a value cannot close the script or a block", () => {
    const value = { a: "</script>/**/" };
    const out = writeBlock(empty, "layout", value);
    expect(out).not.toContain("<");
    expect(
      out.slice("/* garmin-layout:start */".length, -"/* garmin-layout:end */".length),
    ).not.toContain("*");
    expect(readBlock(out, "layout")).toEqual(value);
  });

  it("writes a value 1,000 levels deep", () => {
    const value = JSON.parse("[".repeat(1000) + "]".repeat(1000)) as unknown;
    expect(readBlock(writeBlock(empty, "layout", value), "layout")).toEqual(value);
  });

  it("names the block of a value too deep to write back", () => {
    const deep = JSON.parse("[".repeat(200_000) + "]".repeat(200_000)) as unknown;
    let err: unknown;
    try {
      writeBlock(empty, "layout", deep);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(UnwritableBlockError);
    expect((err as UnwritableBlockError).block).toBe("layout");
    expect((err as Error).message).toBe(
      "The garmin-layout block of the page is too deeply nested to write back",
    );
    expect((err as Error).cause).toBeInstanceOf(RangeError);
  });
});

const blocks = (id: string) => `<!doctype html>
<meta name="garmin-template" content="${id}">
<script>
window.GARMIN_SETTINGS = /* garmin-settings:start */null/* garmin-settings:end */;
const DATA = /* garmin-data:start */null/* garmin-data:end */;
const LAYOUT = /* garmin-layout:start */null/* garmin-layout:end */;
const WIDGETS = /* garmin-widgets:start */[]/* garmin-widgets:end */;
const I18N = /* garmin-i18n:start */{}/* garmin-i18n:end */;
</script>
`;
const setBlock = (block: string, json: string) => {
  const re = new RegExp(`(garmin-${block}:start \\*/).*?(/\\* garmin-${block}:end)`, "s");
  writeFileSync(
    file,
    page().replace(re, (_, a: string, b: string) => a + json + b),
  );
};
const times = (text: string, part: string) => text.split(part).length - 1;

describe("a damaged page block", () => {
  const named = {
    ...data,
    activities: [{ ...data.activities[0], name: "Run with Anna" }],
  };
  let w: DashboardWriter;
  /** A page from the template with this block set by hand, and the page text before the call. */
  async function damaged(block: string, json: string): Promise<string> {
    await w.write({});
    setBlock(block, json);
    return page();
  }

  beforeEach(() => {
    templateText = blocks(ID_A);
    w = new DashboardWriter(
      async () => JSON.stringify(named),
      dir,
      async () => templateText,
    );
  });

  describe("settings", () => {
    it.each([['{"exclude":"names"}'], ['{"sports":"running"}'], ['{"exclude":[1]}']])(
      "refuses %s, names the file and writes nothing",
      async (json) => {
        const before = await damaged("settings", json);
        await expect(w.write({})).rejects.toThrow(
          /garmin-settings block of the page has a bad (exclude|sports) in .*garmin-dashboard\.html: give new settings/,
        );
        expect(page()).toBe(before);
        expect(existsSync(`${file}.bak`)).toBe(false);
        await expect(w.write({ onlyExisting: true })).rejects.toThrow(/has a bad/);
        expect(page()).toBe(before);
        await expect(w.view({})).rejects.toThrow(/has a bad/);
        await expect(w.preview({})).rejects.toThrow(/has a bad/);
      },
    );

    it.each(['["names"]', "[]", '"names"', '""', "0", "false", "true"])(
      "refuses %s, which is no object: it cannot leave data out",
      async (json) => {
        const before = await damaged("settings", json);
        const refused =
          /garmin-settings block of the page is not an object in .*garmin-dashboard\.html: give new settings, or delete the file$/;
        await expect(w.write({})).rejects.toThrow(refused);
        await expect(w.view({})).rejects.toThrow(refused);
        await expect(w.preview({})).rejects.toThrow(refused);
        await expect(w.edit({})).rejects.toThrow(refused);
        await expect(w.settings()).rejects.toThrow(refused);
        expect(page()).toBe(before);
      },
    );

    it("reads null as no settings", async () => {
      await damaged("settings", "null");
      expect(await w.settings()).toEqual({});
    });

    it("names new settings as the way out for edit too", async () => {
      await damaged("settings", '{"exclude":"names"}');
      await expect(w.edit({})).rejects.toThrow(
        /has a bad exclude in .*garmin-dashboard\.html: give new settings, or delete the file/,
      );
      await w.write({ settings: {} });
      await damaged("settings", "{oops");
      await expect(w.edit({})).rejects.toThrow(/give new settings, or delete the file/);
    });

    it("lets new settings be the way out, and keeps the names out", async () => {
      await damaged("settings", '{"exclude":"names"}');
      await w.write({ settings: { exclude: ["names"] } });
      expect(readBlock(page(), "settings")).toEqual({ exclude: ["names"] });
      expect(page()).not.toContain("Run with Anna");
    });

    it("does not stop on an unknown key, or a null list", async () => {
      for (const json of [
        '{"exclude":["names"],"title":"x"}',
        '{"exclude":null}',
        '{"sports":null}',
      ]) {
        await damaged("settings", json);
        expect((await w.write({})).page).toBe("updated");
      }
    });
  });

  describe("i18n", () => {
    it("fails before the write, and writes no file", async () => {
      const before = await damaged("i18n", '{"de":null}');
      await expect(w.write({})).rejects.toThrow();
      await expect(w.write({ settings: { title: "Mine" } })).rejects.toThrow();
      expect(page()).toBe(before);
      expect(existsSync(`${file}.bak`)).toBe(false);
    });

    it("does not start the widget library", async () => {
      await w.write({});
      setBlock("widgets", '[{"id":"mine","title":"Mine","code":"x"}]');
      setBlock("i18n", '{"de":null}');
      const before = page();
      await expect(w.write({})).rejects.toThrow();
      expect(existsSync(join(dir, "widgets.json"))).toBe(false);
      expect(page()).toBe(before);
    });

    it.each([["5"], ["[]"], ['"x"']])("still updates a page whose block is %s", async (json) => {
      await damaged("i18n", json);
      expect((await w.write({})).page).toBe("updated");
    });
  });

  describe("widgets, layout and i18n", () => {
    const fileName =
      /in .*garmin-dashboard\.html: correct the block in the file, or give writeDashboard a new layout/;

    it("names a widgets block that is not a list, and the file", async () => {
      const before = await damaged("widgets", "{}");
      const err = await w.write({}).catch((e: Error) => e);
      expect((err as Error).message).toMatch(/garmin-widgets block of the page is not a list/);
      expect((err as Error).message).toMatch(fileName);
      expect(page()).toBe(before);
    });

    it("names a layout block with invalid JSON on an upgrade, and the file", async () => {
      const before = await damaged("layout", "{nope");
      templateText = blocks(ID_B);
      await expect(w.write({})).rejects.toThrow(
        /garmin-layout block of the page is not valid JSON in .*garmin-dashboard\.html: correct the block in the file/,
      );
      expect(page()).toBe(before);
    });

    it.each([
      ["a null language", '{"de":null}'],
      ["a list", "[{}]"],
      ["a text list", '{"de":5}'],
    ])("names an i18n block with %s, and the file", async (_, json) => {
      const before = await damaged("i18n", json);
      await expect(w.write({})).rejects.toThrow(
        /garmin-i18n block of the page is not a list of languages in .*garmin-dashboard\.html/,
      );
      expect(page()).toBe(before);
    });

    it("lets a new layout be the way out of each block", async () => {
      await damaged("widgets", "{}");
      expect((await w.write({ layout: "preset" })).page).toBe("replaced");
      expect(readBlock(page(), "widgets")).toEqual([]);

      await damaged("layout", "{nope");
      templateText = blocks(ID_B);
      expect((await w.write({ layout: "preset" })).page).toBe("replaced");
      expect(readBlock(page(), "layout")).toMatchObject({ base: "preset", boards: {} });

      await damaged("i18n", '{"de":null}');
      expect((await w.write({ layout: "preset" })).page).toBe("replaced");
      expect(readBlock(page(), "i18n")).toEqual({});
    });

    it("names the file once in the error of edit", async () => {
      for (const [block, json] of [
        ["widgets", "{}"],
        ["layout", "{nope"],
        ["i18n", '{"de":null}'],
      ]) {
        await damaged(block, json);
        const err = await w.edit({}).catch((e: Error) => e);
        expect((err as Error).message).toMatch(new RegExp(`garmin-${block} block`));
        expect(times((err as Error).message, file)).toBe(1);
        expect((err as Error).message).toMatch(
          /correct the block in the file, or give writeDashboard a new layout/,
        );
        await w.write({ layout: "preset" });
      }
    });

    it("names the file when a view cannot read the layout block", async () => {
      await damaged("layout", "{nope");
      await expect(w.view({})).rejects.toThrow(/not valid JSON in .*garmin-dashboard\.html/);
    });

    it("does not fail on a null widget entry or a null block", async () => {
      await damaged("widgets", "[null]");
      expect((await w.write({})).page).toBe("updated");
      await damaged("widgets", "null");
      expect((await w.write({})).page).toBe("updated");
    });

    it("leaves a data refresh time alone on a damaged page", async () => {
      await damaged("widgets", "{}");
      await patchDue(file, "2026-11-05T07:00:00");
      expect((readBlock(page(), "data") as { due?: string }).due).toBe("2026-11-05T07:00:00");
      expect(readBlock(page(), "widgets")).toEqual({});
    });
  });
});
