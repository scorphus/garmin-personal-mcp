import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client, InMemoryTransport } from "@modelcontextprotocol/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { GROUPS } from "../src/analytics/calc";
import { LONG_RUN_SHARE_WARN } from "../src/analytics/running";
import { en } from "../src/page/i18n/en";
import { WIDGET_API, YEAR_FIELDS } from "../src/page/widget-api";
import { addDays } from "../src/dates";
import { activityNames } from "../src/prompts";
import { createServer } from "../src/server";
import { NAME_SEARCH } from "../src/tools";
import promptList from "./fixtures/prompt-list.json";

vi.mock("../src/log", () => ({ log: vi.fn() }));

let client: Client;

beforeAll(async () => {
  const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair();
  const server = createServer({
    baseUrl: "https://api.test",
    apiKeyFile: "/none",
    dataDir: "/none",
  });
  client = new Client({ name: "test", version: "1" });
  await server.connect(serverEnd);
  await client.connect(clientEnd);
});

beforeEach(() => {
  // Wednesday 28 Oct 2026, noon local time
  vi.useFakeTimers({ now: new Date(2026, 9, 28, 12), toFake: ["Date"] });
});

afterEach(() => {
  vi.useRealTimers();
});

async function render(name: string, args: Record<string, string> = {}): Promise<string> {
  const result = await client.getPrompt({ name, arguments: args });
  expect(result.messages).toHaveLength(1);
  expect(result.messages[0].role).toBe("user");
  const content = result.messages[0].content;
  if (content.type !== "text") throw new Error(`unexpected content ${content.type}`);
  return content.text;
}

const template = (name: string) =>
  readFileSync(new URL(`../prompts/${name}.md`, import.meta.url), "utf8");

/** What the reference prompt list and this server must agree on for each prompt. */
const shape = (p: { name: string; description?: string; arguments?: unknown[] }) => ({
  name: p.name,
  description: p.description,
  arguments: p.arguments,
});

describe("prompts", () => {
  it("builds from the template with the preset layout by default, or a blank one", async () => {
    const preset = await render("training-dashboard", { weeks: "12" });
    expect(preset).toContain('`layout` = "preset"');
    expect(preset).not.toContain("empty grid");
    const blank = await render("training-dashboard", { layout: " Blank " });
    expect(blank).toContain('`layout` = "blank"');
    expect(blank).toContain("empty grid");
    expect(await render("training-dashboard", { layout: "fancy" })).toContain(
      '`layout` = "preset"',
    );
    expect(preset).toContain("German (de)");
    expect(preset.includes("{{") || blank.includes("{{")).toBe(false);
  });

  it("asks for a title and a headline on a preset or blank page, and keeps the other settings", async () => {
    for (const layout of ["preset", "blank"]) {
      const text = await render("training-dashboard", { layout });
      expect(text).toContain(`else "${en.title}"`);
      expect(text).toContain(`else "${en.headline}"`);
      expect(text).toContain(
        "`settings` = the `settings` of the\n   last result with `title` and `headline`",
      );
    }
    expect(await render("training-dashboard", { layout: "freeform" })).not.toContain(
      "Keep the title",
    );
  });

  it("asks for a language with at most 4 options and names the other languages", async () => {
    const text = await render("training-dashboard");
    // AskUserQuestion takes 2 to 4 options, and the built-in languages are 5
    expect(text).toContain("at most 4 options in all");
    expect(text).toContain("offer at most 3 languages. Name the other built-in languages");
  });

  it("asks to keep the saved settings of a preset or blank page, or to reset them", async () => {
    for (const layout of ["preset", "blank"]) {
      const text = await render("training-dashboard", { weeks: "8", layout });
      expect(text).toContain("1. Call `writeDashboard` with `preview` = true and `weeks` = 8.");
      expect(text).toContain("only when `settings` has more than `title`, `headline` and");
      expect(text).toContain('"Keep these settings" (default)');
      expect(text).toContain(
        '"Reset these settings: all sports, all data,\n     English and the language of my Garmin profile, all themes, opens in midnight, no workout\n     comparison, no Recovery trend, no recap of the calendar year, the last 8 weeks". Say\n     that I can type my own choice, for example "all sports, keep the rest".',
      );
      expect(text).toContain('"all sports, keep the rest"');
      expect(text).toContain(
        "name each item that it excludes. Say that a\n     reset adds them to the page again, also on each automatic update",
      );
      expect(text.replace(/\s+/g, " ")).toContain(
        "If I typed my own choice for the settings, give `settings` = `settings` changed as I said. " +
          "My own title or headline is not such a choice: it is for step 5. If I said yes to the " +
          "workout comparison, give `settings` with `workouts` = true:",
      );
      expect(text).toContain('"Keep the title" (default: the `title` of `settings`');
      expect(text).toContain('"Keep the headline" (default: the `headline`\n     of `settings`');
      expect(text).toContain(`\`weeks\` = 8 and \`layout\` = "${layout}". If I chose`);
      expect(text.replace(/\s+/g, " ")).toContain(
        'If I chose "Reset these settings", also give `settings` = only the `title` and `headline` ' +
          "of `settings`, the ones that it has, or {} when it has none: the reset then removes the " +
          'other settings. If I asked for a reset with a change, for example "reset, but only ' +
          'running", add the change to the settings of the reset. If I typed my own choice for the settings, give',
      );
      // each question has a "(default)" option: a short reply must not drop `exclude`
      expect(text.replace(/\s+/g, " ")).toContain(
        "The questions are for the `settings` of the preview. A change that I make in my answers adds " +
          "no question: without my word, the page keeps the default of that question. " +
          'A reply such as "defaults", "use the defaults" or "all defaults" means the option marked ' +
          "(default) of each question: I keep these settings. With a change, for example " +
          '"the defaults, but only running", I keep these settings, changed as I said. I choose ' +
          '"Reset these settings" only when I pick it in the Settings question, by its name or its ' +
          'number, or ask in my own words for a reset of all the settings, for example "reset" or ' +
          '"reset, but only running". To reset a part, for example "reset the theme", is my own ' +
          "choice: take out only that part, and keep the other settings. To reset the Year tab is not my " +
          "own choice for the settings, but a no to the Year tab. If you cannot tell whether I mean all the settings or a part, or which setting the " +
          'part is, ask me: for example for "reset recovery" when `exclude` has `recovery` and ' +
          "`recoveryHistory` is true. Each time that a change takes an item out of `exclude`, say that " +
          "the page has that data again. 3. Call `writeDashboard`",
      );
      // no text calls the reset "the defaults": a reply with that word keeps the settings
      expect(text).not.toMatch(/"Use\s+the\s+defaults|cho(se|ose)\s+the\s+defaults/);
      expect(text).not.toMatch(/the\s+defaults\s+(add|then)/);
      // the steps after the questions follow in order
      expect(text.match(/^\d\. /gm)).toEqual(["1. ", "2. ", "3. ", "4. ", "5. ", "6. "]);
      expect(text.includes("{{")).toBe(false);
    }
    expect(await render("training-dashboard", { layout: "freeform" })).not.toContain(
      "Keep these settings",
    );
  });

  it("takes a layout given as the only argument, as Claude Code passes it in weeks", async () => {
    const freeformText = await render("training-dashboard", { weeks: "freeform" });
    expect(freeformText).toContain("You design the page; the server puts the data into it.");
    expect(freeformText).toContain("last **12 weeks**");
    expect(await render("training-dashboard", { weeks: " Blank " })).toContain(
      '`layout` = "blank"',
    );
    expect(await render("training-dashboard", { weeks: "blank", layout: "preset" })).toContain(
      '`layout` = "preset"',
    );
  });

  it("lets Claude design the whole page with the freeform layout, with the data from the server", async () => {
    const text = await render("training-dashboard", { layout: "freeform", weeks: "8" });
    expect(text).toContain("You design the page; the server puts the data into it.");
    expect(text).toContain("`page` = the page code");
    expect(text).toContain("last **8 weeks**");
    expect(text.includes("{{")).toBe(false);
  });

  it("gives a freeform page a pinned Chart.js and a policy that blocks requests", async () => {
    const text = await render("training-dashboard", { layout: "freeform" });
    expect(text).toMatch(
      /<script src="https:\/\/cdnjs\.cloudflare\.com\/ajax\/libs\/Chart\.js\/4\.\d+\.\d+\/chart\.umd(\.min)?\.js" integrity="sha512-[A-Za-z0-9+/=]{88}" crossorigin="anonymous"><\/script>/,
    );
    expect(text).toContain(
      `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'unsafe-inline' https://cdnjs.cloudflare.com; style-src 'unsafe-inline'; img-src data:; connect-src 'none'; form-action 'none'; base-uri 'none'">`,
    );
    expect(text).not.toContain("unsafe-eval");
    expect(text).not.toContain("self-contained");
    expect(text).toContain("`const DATA = /* garmin-data:start */null/* garmin-data:end */;`");
    expect(text).toMatch(/first in\s+the\s+first\s+inline\s+script\s+of\s+the\s+page/);
    expect(text.includes("{{")).toBe(false);
    const flat = text.replace(/\s+/g, " ");
    for (const line of [
      "Write the page as one HTML file, with everything inline except Chart.js. It has no calls to Garmin.",
      "Load Chart.js with exactly this tag.",
      "Put this tag first in `<head>`, exactly as it is. It blocks requests from the page:",
      "Do not load anything else from the web.",
      "Do not put data into the code.",
    ]) {
      expect(flat).toContain(line);
    }
    expect(flat).not.toContain("sending the data anywhere");
  });

  it("leaves the week in progress out of the average weekly sets in the freeform layout", async () => {
    const flat = (await render("training-dashboard", { layout: "freeform" })).replace(/\s+/g, " ");
    expect(flat).toContain(
      "Compare the average weekly sets of each group with the usual range of 10-20 sets/week; leave out the week in progress, unless it is the only one.",
    );
  });

  it("pins the hash of the Chart.js file that the dev dependency has", async () => {
    const text = await render("training-dashboard", { layout: "freeform" });
    const m = text.match(/Chart\.js\/(\d+\.\d+\.\d+)\/([\w.]+)" integrity="sha512-([^"]+)"/);
    expect(m).not.toBeNull();
    const [, version, file, hash] = m as RegExpMatchArray;
    const pkg = JSON.parse(
      readFileSync(new URL("../node_modules/chart.js/package.json", import.meta.url), "utf8"),
    );
    // cdnjs can be behind npm: a bump of the dev dependency must not fail here.
    if (pkg.version !== version) return;
    const bytes = readFileSync(new URL(`../node_modules/chart.js/dist/${file}`, import.meta.url));
    expect(createHash("sha512").update(bytes).digest("base64")).toBe(hash);
  });

  it.each(["preset", "blank"])("does not give the CDN tag to the %s layout", async (layout) => {
    const text = await render("training-dashboard", { layout });
    expect(text).not.toContain("cdnjs");
  });

  it("tells the update prompt that a page with different page code gets the server's code", async () => {
    const text = (await render("training-dashboard-update", {})).replace(/\s+/g, " ");
    expect(text).toContain("A page with different page code gets the page code of the server");
    expect(text).not.toContain("older template");
  });

  it("tells the update prompt to name both server versions after a refresh, in step 1", async () => {
    const argSets: Record<string, string>[] = [
      {},
      { weeks: "8" },
      { path: "coach.html" },
      { weeks: "8", path: "coach.html" },
    ];
    for (const args of argSets) {
      const text = (await render("training-dashboard-update", args)).replace(/\s+/g, " ");
      const rule = text.indexOf('`page: "upgraded"`');
      expect(rule).toBeGreaterThan(text.indexOf("1. Call `writeDashboard`"));
      expect(rule).toBeLessThan(text.indexOf("2. Write at most"));
      expect(rule).toBeLessThan(text.indexOf("3. Call `writeDashboard` again"));
      const step1 = text.slice(text.indexOf("1. Call"), text.indexOf("2. Write at most"));
      expect(step1).toContain("`previousServer`");
      expect(step1).toContain("`server`");
      expect(step1).toContain('"n/a"');
      expect(step1).toContain("reply of this first call");
      expect(step1).toContain("do not guess a version");
    }
  });

  it("tells the update prompt to name the added widgets of the first call, in step 1", async () => {
    const argSets: Record<string, string>[] = [{}, { weeks: "8", path: "coach.html" }];
    for (const args of argSets) {
      const text = (await render("training-dashboard-update", args)).replace(/\s+/g, " ");
      const step1 = text.slice(text.indexOf("1. Call"), text.indexOf("2. Write at most"));
      expect(step1).toContain("`addedWidgets`");
      expect(step1).toContain("reply of this first call has `addedWidgets`");
      expect(step1).toContain("The reply of step 3 does not have them");
      expect(step1).toContain("Without `addedWidgets`, say nothing about added widgets");
      expect(step1).toContain("do not make up a title");
      expect(step1).toContain("If the reply has `skippedWidgets`");
    }
  });

  it("updates with the weeks given, or the weeks of the page", async () => {
    expect(await render("training-dashboard-update", { weeks: "8" })).toContain("`weeks` = 8,");
    const keep = await render("training-dashboard-update", { weeks: " " });
    expect(keep).toContain("no `weeks` (the page keeps its weeks)");
    expect(keep).toContain("2026-10-28");
    expect(keep.includes("{{")).toBe(false);
  });

  it("updates the page file given as path, or as the only positional argument", async () => {
    const withPath = await render("training-dashboard-update", { weeks: "8", path: "coach.html" });
    expect(withPath).toContain('`weeks` = 8 and `path` = "coach.html", without `layout`');
    expect(withPath).toContain('the same `weeks` and `path` = "coach.html" and the `notes`');
    expect(withPath).toContain('call `editDashboard` with `path` = "coach.html" to save them');
    expect(withPath.includes("{{")).toBe(false);
    const plain = await render("training-dashboard-update", {});
    expect(plain).not.toContain("`path`");
    expect(plain).not.toMatch(/\S {2}\S/);
    expect(plain).toContain("call `editDashboard` to save them");
    const positional = await render("training-dashboard-update", { weeks: "coach.html" });
    expect(positional).toContain('`path` = "coach.html"');
    expect(positional).toContain("no `weeks` (the page keeps its weeks)");
    const upper = await render("training-dashboard-update", { weeks: "6", path: "Coach.HTML" });
    expect(upper).toContain('`path` = "Coach.HTML"');
  });

  it("passes on a path without .html, so the tool can refuse it", async () => {
    const text = await render("training-dashboard-update", { path: "coach" });
    expect(text).toContain('`path` = "coach"');
    expect(text).toContain("no `weeks` (the page keeps its weeks)");
  });

  it("treats a positional value without .html as weeks, not as a path", async () => {
    const text = await render("training-dashboard-update", { weeks: "8" });
    expect(text).not.toContain("`path`");
    expect(text).toContain("`weeks` = 8");
  });

  it("asks Claude to name the failed days and the failed sections", async () => {
    for (const text of [
      await render("training-dashboard"),
      await render("training-dashboard-update"),
      await render("training-dashboard", { layout: "freeform" }),
    ]) {
      expect(text).toContain("failedDates");
      expect(text).toContain("failedSections");
      expect(text).toContain("failedDetails");
      expect(text).toContain("stoppedEarly");
    }
  });

  it("tells Claude that the last saved zones and units are used when a call fails", async () => {
    for (const text of [
      await render("training-dashboard"),
      await render("training-dashboard-update"),
      await render("training-dashboard", { layout: "freeform" }),
    ]) {
      expect(text).toContain("last saved");
    }
  });

  it("offers the automatic refresh when a page is made, and only mentions it on an update", async () => {
    for (const text of [
      await render("training-dashboard"),
      await render("training-dashboard", { layout: "freeform" }),
      await render("dashboard-setup"),
    ]) {
      expect(text).toContain("ask me once whether to update the page automatically");
      expect(text).toContain("removes the coach notes");
      expect(text).toContain("in my own words, in any language");
      expect(text).toContain("call `scheduleDashboardRefresh` with `cron`");
    }
    const update = await render("training-dashboard-update");
    expect(update).toContain("`scheduleDashboardRefresh` without arguments");
    expect(update).not.toContain("ask me once");
  });

  it("asks to name the sessions that the totals leave out", async () => {
    const sentence =
      "If `unlikelyTimes` is more than 0, say how many sessions the totals leave out because no one did them; the page names them above each activity board.";
    for (const name of ["training-dashboard", "dashboard-setup", "training-dashboard-update"]) {
      expect((await render(name)).replace(/\s+/g, " ")).toContain(sentence);
    }
    expect((await render("week-review")).replace(/\s+/g, " ")).toContain(
      "When `unlikelyTimes` is more than 0, say how many sessions of the page's period the totals leave out because no one did them.",
    );
  });

  it("block-review and train-today name the sessions that the totals leave out", async () => {
    const block = (await render("block-review")).replace(/\s+/g, " ");
    expect(block).toContain(
      "When `unlikelyTimes` is more than 0, say how many sessions the totals leave out because no one did them.",
    );
    expect(block).not.toContain("of the page's period");
    expect((await render("train-today")).replace(/\s+/g, " ")).toContain(
      "When `unlikelyTimes` is more than 0, say how many sessions of the page's period the totals leave out because no one did them.",
    );
  });

  it("block-review puts the left-out sentence after the estimated-loads one", async () => {
    const text = (await render("block-review")).replace(/\s+/g, " ");
    expect(text).toContain(
      "are estimates from heart rate. When `unlikelyTimes` is more than 0, say how many sessions the totals leave out",
    );
  });

  it("train-today puts the left-out sentence after the estimated-loads one", async () => {
    const text = (await render("train-today")).replace(/\s+/g, " ");
    expect(text).toContain(
      "are estimates from heart rate. When `unlikelyTimes` is more than 0, say how many sessions of the page's period",
    );
  });

  it("tells the setup prompt to name the widgets that its write added", async () => {
    const text = (await render("dashboard-setup")).replace(/\s+/g, " ");
    const step4 = text.slice(text.indexOf("4. Call `writeDashboard`"), text.indexOf("5. Unless"));
    expect(step4).toContain("If the reply has `addedWidgets`");
    expect(step4).toContain("Without it, say nothing about them");
  });

  it("asks the setup questions with the built-in languages and themes, and the weeks", async () => {
    const text = await render("dashboard-setup", { weeks: "8" });
    expect(text).toContain("last **8 weeks** (today is 2026-10-28)");
    expect(text).toContain('"All: English, Italian, German, French, Spanish, and Portuguese"');
    expect(text).toContain("the codes to keep: en, it");
    expect(text).toContain('options "Training + Recovery" (default) and "Type my own"');
    expect(text).toContain("system, midnight, graphite");
    expect(text).toContain("`preview` = true");
    expect(text.includes("{{")).toBe(false);
    expect(await render("dashboard-setup")).toContain("last **12 weeks**");
  });

  it("says that the dashboard preview writes no page file", async () => {
    const today =
      "Call `writeDashboard` with `preview` = true. Do not give `weeks`: the server then uses the weeks of the dashboard page, so the numbers match the page. It writes no page file and returns the `digest`. Do not call `getDashboardData`: its whole result is too large for this check.";
    const cases: [string, Record<string, string>, string[]][] = [
      [
        "dashboard-setup",
        {},
        [
          "3. Call `writeDashboard` with `preview` = true, `weeks` = 12 and the `path`. It writes no page file. Ask which sports to keep (multiple choice) from the boards of `boards`, with their number of activities. With more than 4 boards, show the 3 largest and say that I can type the others. Default: all.",
        ],
      ],
      [
        "race-readiness",
        { date: "2026-11-15", distance: "half", goal: "1:45:00" },
        [
          "Call `writeDashboard` with `preview` = true and `weeks` = 12. It writes no page file and returns the `digest`: the weekly km and load, the weekly easy/hard zone share and long-run share, the load of the last 7 and 28 days, best efforts, races, the long runs and races with their split and HR drift (`longRuns`), the longest run (`longestRun`), the race predictions (`racePredictions`), HRV (`hrvLast14`) and sleep (`recovery`).",
        ],
      ],
      [
        "swim-readiness",
        { date: "2026-08-01", distance: "1.9 km", tests: "" },
        [
          "Call `writeDashboard` with `preview` = true and `weeks` = 12. It writes no page file and returns the `digest`: the swims (`swims`), the load of the last 7 and 28 days (`load`), HRV (`hrvLast14`) and sleep (`recovery`). Quote the digest numbers instead of your own sums. Do not call `getDashboardData`: its whole result is too large for this check.",
        ],
      ],
      ["train-today", {}, [today]],
      ["week-review", {}, [today]],
      [
        "training-dashboard",
        { weeks: "12", layout: "freeform" },
        [
          "First call `writeDashboard` with `preview` = true and `weeks` = 12. It writes no page file. Its `settings` are the settings of the page at the path now: the **old settings**.",
          'If `repeatedRuns` of the `digest` of the last preview is not empty, ask me one question before you design the page: whether to compare those workouts across weeks. Name them with their number of runs. If your client has a tool for questions with choices, use it: "No" (default) and "Yes, compare them across weeks". Say that a yes adds a Workout trend section, and that the page then downloads the laps of the last 8 runs of each workout, once: this build takes longer.',
        ],
      ],
      [
        "training-dashboard",
        { weeks: "12" },
        [
          "1. Call `writeDashboard` with `preview` = true and `weeks` = 12. It writes no page file.",
          'Its `settings` are the settings of the page, or none when there is no page, and its `digest` has `repeatedRuns`: the workouts with more than one run (a run name without the place that Garmin puts before " - ").',
        ],
      ],
    ];
    for (const [name, args, sentences] of cases) {
      const text = (await render(name, args)).replace(/\s+/g, " ");
      for (const sentence of sentences) expect(text, name).toContain(sentence);
      expect(text, name).not.toContain("writes nothing");
    }
  });

  it("has the names, descriptions and arguments of the reference prompt list", async () => {
    const { prompts } = await client.listPrompts();
    const sorted = prompts.toSorted((a, b) => a.name.localeCompare(b.name));
    if (process.env.UPDATE_DOCS) {
      const rows = sorted.map(({ name, description, arguments: args }) => ({
        name,
        description,
        arguments: args,
      }));
      writeFileSync("test/fixtures/prompt-list.json", `${JSON.stringify(rows, null, 2)}\n`);
    } else {
      expect(sorted.map(shape), "the prompt list changed: run pnpm guide").toEqual(
        promptList.map(shape),
      );
    }
  });

  it("returns the prompt description with the messages", async () => {
    const result = await client.getPrompt({ name: "training-dashboard", arguments: {} });
    expect(result.description).toBe(
      promptList.find((p) => p.name === "training-dashboard")?.description,
    );
  });

  it("fills the dates of the time window from today", async () => {
    const text = await render("training-dashboard", { weeks: "4", layout: "freeform" });
    expect(text).toBe(
      template("training-dashboard-freeform")
        .replaceAll("{{weeks}}", "4")
        .replaceAll("{{today}}", "2026-10-28")
        .replaceAll("{{startDate}}", "2026-09-28")
        .replaceAll("{{prevStartDate}}", "2026-08-24")
        .replaceAll("{{prevEndDate}}", "2026-09-27")
        .replaceAll("{{yearFields}}", YEAR_FIELDS),
    );
  });

  it.each([
    ["2026-10-26", "4", "2026-09-28", "2026-08-24", "2026-09-27"],
    ["2026-11-01", "4", "2026-09-28", "2026-08-24", "2026-09-27"],
    ["2026-11-01", "1", "2026-10-19", "2026-10-05", "2026-10-18"],
    ["2027-01-03", "1", "2026-12-21", "2026-12-07", "2026-12-20"],
  ])(
    "starts the time window on a Monday when today is %s",
    async (today, weeks, start, prevStart, prevEnd) => {
      const [y, m, d] = today.split("-").map(Number);
      vi.setSystemTime(new Date(y, m - 1, d, 12));
      const text = await render("training-dashboard", { weeks, layout: "freeform" });
      expect(text).toBe(
        template("training-dashboard-freeform")
          .replaceAll("{{weeks}}", weeks)
          .replaceAll("{{today}}", today)
          .replaceAll("{{startDate}}", start)
          .replaceAll("{{prevStartDate}}", prevStart)
          .replaceAll("{{prevEndDate}}", prevEnd)
          .replaceAll("{{yearFields}}", YEAR_FIELDS),
      );
    },
  );

  it.each([
    ["", 12],
    ["8", 8],
    [" 8 ", 8],
    ["+8", 8],
    ["0", 1],
    ["-3", 1],
    ["99", 52],
    ["eight", 12],
    ["8.5", 12],
    ["99999999999", 52],
  ])("reads weeks %j as %i", async (weeks, expected) => {
    expect(await render("training-dashboard", { weeks })).toContain(`last **${expected} weeks**`);
  });

  it("trims any whitespace and control characters around an argument", async () => {
    expect(await render("training-dashboard", { weeks: "\u00018\t" })).toContain(
      "last **8 weeks**",
    );
    expect(await render("training-dashboard", { weeks: "\u00a08\u2003" })).toContain(
      "last **8 weeks**",
    );
  });
});

describe("widget and language prompts", () => {
  it("puts the idea into the widget prompt", async () => {
    const text = await render("dashboard-widget", { idea: "  my longest ride each month\n" });
    expect(text).toContain("dashboard: my longest ride each month. Use");
    expect(text).toContain("Never invent");
    expect(text.includes("{{")).toBe(false);
  });

  it("keeps the dollar patterns of an argument as typed", async () => {
    const idea = "cost over $$100, $& and $' and $` and $1";
    const text = await render("dashboard-widget", { idea });
    expect(text).toContain(`dashboard: ${idea}. Use`);
  });

  it("keeps a marker in an argument as typed and fills the markers of the template", async () => {
    const idea = "rides {{pathWith}} on {{today}}, {{idea}} and {{today";
    const text = await render("dashboard-widget", { idea, path: "coach.html" });
    expect(text).toContain(`dashboard: ${idea}. Use`);
    expect(text).toContain('call `writeDashboard` with `path` = "coach.html" first');
    expect(text).toContain('call `editDashboard` again with `path` = "coach.html", at most');
  });

  it("adds the widget to the page file given as path", async () => {
    const text = await render("dashboard-widget", { idea: "my longest ride", path: "coach.html" });
    expect(text).toContain("dashboard: my longest ride. Use");
    expect(text).toContain('with no other arguments and `path` = "coach.html". Read');
    expect(text).toContain('call `writeDashboard` with `path` = "coach.html" first');
    expect(text).toContain('(`all` if no board fits) and `path` = "coach.html".');
    expect(text).toContain('call `editDashboard` again with `path` = "coach.html", at most');
    expect(text.includes("{{")).toBe(false);
  });

  it("takes a last word ending in .html as the page file", async () => {
    const text = await render("dashboard-widget", { idea: "my longest ride coach.html" });
    expect(text).toContain("dashboard: my longest ride. Use");
    expect(text).toContain('`path` = "coach.html"');
  });

  it("rejoins an idea that the slash command split by position", async () => {
    const text = await render("dashboard-widget", { idea: "my", path: "longest ride coach.html" });
    expect(text).toContain("dashboard: my longest ride. Use");
    expect(text).toContain('`path` = "coach.html"');
  });

  it("passes on a named path without .html", async () => {
    const text = await render("dashboard-widget", { idea: "my longest ride", path: "coach" });
    expect(text).toContain("dashboard: my longest ride. Use");
    expect(text).toContain('`path` = "coach"');
  });

  it("leaves out path when no file is given", async () => {
    const text = await render("dashboard-widget", { idea: "my longest ride" });
    expect(text).not.toContain("`path`");
    expect(text.includes("{{")).toBe(false);
  });

  it("asks for the language, or uses the language of the chat", async () => {
    expect(await render("dashboard-language", { language: "German" })).toContain(
      "Add German to my",
    );
    expect(await render("dashboard-language", {})).toContain(
      "Add my language (the language of this chat) to my",
    );
  });

  it("adds the language to the page file given as path, also as the only argument", async () => {
    const text = await render("dashboard-language", { language: "German", path: "coach.html" });
    expect(text).toContain("Add German to my");
    expect(text).toContain('with `englishTexts: true` and `path` = "coach.html"');
    expect(text).toContain('call `writeDashboard` with `path` = "coach.html" first');
    expect(text).toContain('} and `path` = "coach.html".');
    expect(text.includes("{{")).toBe(false);
    const positional = await render("dashboard-language", { language: "coach.html" });
    expect(positional).toContain("Add my language (the language of this chat) to my");
    expect(positional).toContain('`path` = "coach.html"');
    const odd = await render("dashboard-language", { language: "German", path: "coach.htm" });
    expect(odd).toContain('`path` = "coach.htm"');
    expect(odd).toContain("German");
    const plain = await render("dashboard-language", { language: "German" });
    expect(plain).not.toContain("`path`");
    expect(plain).toContain("call `writeDashboard` first");
  });

  it("tells the assistant not to translate a built-in language", async () => {
    // by name, by code, not built in, and the language of the chat
    const cases: Record<string, string>[] = [
      { language: "German" },
      { language: "de" },
      { language: "Dutch" },
      {},
    ];
    for (const args of cases) {
      const text = await render("dashboard-language", args);
      expect(text).toContain("built in: Italian (it), German (de),");
      expect(text).toContain("is one of them, do not translate");
      expect(text.includes("{{")).toBe(false);
    }
  });
});

describe("workout comparison", () => {
  it("asks for it in every prompt that makes a page, when runs repeat a name", async () => {
    for (const layout of ["preset", "blank"]) {
      const text = await render("training-dashboard", { layout });
      expect(text).toContain("**Workout comparison**: only when `repeatedRuns` is not empty");
      expect(text).toContain("give `settings` with `workouts` = true");
    }
    const freeform = await render("training-dashboard", { layout: "freeform" });
    expect(freeform).toContain(
      "If `repeatedRuns` of the `digest` of the last preview is not empty",
    );
    expect(freeform.replace(/\s+/g, " ")).toContain(
      'On a yes: - Give `"workouts": true` in the `settings` (Page settings). The page keeps it, so its updates load the laps too.',
    );
    expect(freeform).toContain("10. **Workout trend**, only when I said yes");
    const setup = await render("dashboard-setup");
    expect(setup).toContain("ask about the **Workout comparison**, only when `repeatedRuns`");
    expect(setup).toContain("`workouts` (true when I said yes to the workout comparison)");
    // an update keeps the choice of the page and asks nothing
    expect(await render("training-dashboard-update")).not.toContain("Workout comparison");
  });
});

/** The prompt on one line per paragraph, so that a reflow does not change a pin. */
const pageText = async (name: string, args: Record<string, string> = {}) =>
  (await render(name, args)).replace(/\s+/g, " ");

const freeText = () => pageText("training-dashboard", { layout: "freeform" });

describe("page settings in the freeform prompt", () => {
  it("copies the settings of the page into the first write, before the questions", async () => {
    const text = await pageText("training-dashboard", { layout: "freeform" });
    const section = text.slice(
      text.indexOf("## Page settings"),
      text.indexOf("## Sports and data left out"),
    );
    expect(section).toBe(
      "## Page settings First call `writeDashboard` with `preview` = true and `weeks` = 12. It writes no " +
        "page file. Its `settings` are the settings of the page at the path now: the **old settings**. The " +
        "`settings` that you give replace all of them, so in the first `writeDashboard` call that writes the " +
        "page, give `settings` = a copy of the old settings, with what I say yes to below added. Keep `sports` and `exclude` as " +
        "they are, unless I choose otherwise below: else the new page can hold data that I left out. Leave " +
        "out `since` (this page covers weeks). Leave out `workouts`, `recoveryHistory` and `yearReview` too, " +
        "unless their section below says to give them: a question that you do not ask is not a yes. The " +
        "page keeps these settings. When the `settings` that you give are not empty, put this line first in " +
        "the first inline script of the page, once: " +
        "`window.GARMIN_SETTINGS = /* garmin-settings:start */null/* garmin-settings:end */;` ",
    );
  });

  it("says which sports and data stay left out, and asks whether they do", async () => {
    const text = await freeText();
    const section = text.slice(
      text.indexOf("## Sports and data left out"),
      text.indexOf("## Workout comparison"),
    );
    expect(section).toBe(
      "## Sports and data left out When the old settings have `sports` or `exclude`, ask me " +
        "this first. Tell me in words which sports the page keeps, and name each item that it excludes. Say " +
        "that all sports and all data also come back on each update: this matters for a page that I share. " +
        'Options "Keep them left out" (default) and "Use all sports and all data". Say that I can type my ' +
        'own choice, for example "all sports, keep the rest". When I do not answer, keep them left out. ' +
        "When my choice changes `sports` or `exclude`, call the preview again with `weeks` = 12 and the " +
        "`settings` that you give, only for `repeatedRuns` of its `digest`. Its reply does not change the " +
        "old settings, and you do not ask this again. ",
    );
  });

  it.each(["workouts", "recoveryHistory", "yearReview"])(
    "gives %s in one place, which needs a yes",
    async (name) => {
      const text = await freeText();
      expect(text.split(`Give \`"${name}": true\``)).toHaveLength(2);
    },
  );

  it("does not offer the Recovery trend of a page that excludes recovery", async () => {
    const text = await freeText();
    const section = text.slice(
      text.indexOf("## Recovery trend"),
      text.indexOf("## Recap of the calendar year"),
    );
    expect(section).toBe(
      "## Recovery trend After that question, ask whether to add a Recovery trend, only when the " +
        "`exclude` of the `settings` that you give has no `recovery`. Else the page has no Recovery trend. " +
        'Options "No" (default) and "Yes, add the Recovery trend". Say that a yes adds a section with the ' +
        "weekly average of sleep, sleep score and resting HR for the whole period, and that the page file " +
        "then holds these values for each day: this matters for a page that I share. On a yes: - Give " +
        '`"recoveryHistory": true` in the `settings` (Page settings). - Add the Recovery trend to the ' +
        "Recovery board (below). ",
    );
  });

  it("shows the tabs and chips of the kept sports only", async () => {
    const text = await freeText();
    expect(text).toContain(
      "The sports of the page can change later with no new page code, so the page reads " +
        "`window.GARMIN_SETTINGS?.sports` when it opens, and fixes nothing from it at build time. When it has " +
        "sports, the data has only these: show only **All** and the tabs and chips of these sports, and say " +
        "under the header which sports the page shows. When it has none, show the tabs above. Its values are: " +
        "`running`, `strengthTraining`, `walking`, `hiking`, `cycling`, `swimming`, `racket`, `generic` " +
        "(Other), and for another sport its name in `sport`.",
    );
    for (const group of GROUPS) expect(text).toContain(`\`${group}\``);
  });

  it("says which activities the load ratio counts", async () => {
    const text = await freeText();
    expect(text).toContain(
      "The **load ratio always uses all activities of the data**: say this next to the tile when a filter " +
        "is active. When `window.GARMIN_SETTINGS?.sports` has sports, say always that it counts only these " +
        "sports: next to the tile, at the load ratio of Readiness today, and at the Load safety numbers.",
    );
    expect(text).not.toContain("always uses all activities**");
  });

  it("says in the setup prompt which freeform pages keep settings", async () => {
    const text = await pageText("dashboard-setup");
    expect(text).toContain(
      "Settings need a page from the template, or a page designed with layout freeform that has a `garmin-settings` block.",
    );
    expect(text).not.toContain("cannot keep them");
  });

  it("calls only the first preview the old settings", async () => {
    const text = await freeText();
    expect(text).not.toContain("`settings` of the preview");
    expect(text.match(/the \*\*old settings\*\*/g)).toHaveLength(1);
  });

  it("gives no readiness verdict without HRV and sleep", async () => {
    const text = await freeText();
    expect(text).toContain(
      'When the HRV status and the sleep score are both missing, the verdict is "n/a". Else it is "go easy" if HRV is low',
    );
    expect(text.indexOf("are both missing")).toBeLessThan(text.indexOf('Otherwise it is "normal"'));
  });

  it("has no coach notes on a page that excludes them", async () => {
    expect(await freeText()).toContain(
      "When `exclude` of the `settings` that you give has `notes`, write no notes: do not make the call with the notes, and leave this section out.",
    );
  });

  it("gives no settings object that drops the others", async () => {
    const text = await pageText("training-dashboard", { layout: "freeform" });
    expect(text).toContain(
      "1. Call `writeDashboard` with `weeks` = 12, `page` = the page code and the `settings` (Page settings). The server puts",
    );
    expect(text).not.toContain("`settings` = {");
    expect(text.split("window.GARMIN_SETTINGS =").length).toBe(2);
  });
});

describe("recap of the calendar year in the freeform prompt", () => {
  it("says the whole rule of the recap in its own section", async () => {
    const text = await freeText();
    const section = text.slice(
      text.indexOf("## Recap of the calendar year"),
      text.indexOf("## 1. The data"),
    );
    expect(section).toBe(
      "## Recap of the calendar year Do not offer the recap of the calendar year: it is for a page whose " +
        "user asks for it. When I ask for it, tell me that the page file then holds data of days before " +
        "its period, also data that the week window does not show. When I share the page, wait for my " +
        "yes. When the old settings have `yearReview` = true and I did not ask for it, ask " +
        'me once whether the new page keeps the recap, with the same remark. Options "No" (default) and ' +
        '"Yes, keep the recap". When I do not say yes, the new `settings` have no `yearReview`. When the ' +
        'page gets the recap: - Give `"yearReview": true` in the `settings` (Page settings). - Add the ' +
        "Recap section to the All tab (below). ",
    );
  });

  it("asks for the settings before the questions, and the questions before the data", async () => {
    const headings = [
      ...(await render("training-dashboard", { layout: "freeform" })).matchAll(/^## (.+)$/gm),
    ];
    expect(headings.map((h) => h[1])).toEqual([
      "Page settings",
      "Sports and data left out",
      "Workout comparison",
      "Recovery trend",
      "Recap of the calendar year",
      "1. The data",
      "2. Compute",
      "3. Build the dashboard",
    ]);
  });

  it("numbers the widgets of the All tab in order", async () => {
    const text = await render("training-dashboard", { layout: "freeform" });
    const tab = text.slice(text.indexOf("### All tab"), text.indexOf("### Type tabs"));
    const items = [...tab.matchAll(/^(\d+)\. \*\*([^*]+)\*\*/gm)].map((m) => [m[1], m[2]]);
    expect(items.map(([n]) => Number(n))).toEqual(Array.from({ length: 13 }, (_, i) => i + 1));
    expect(items.slice(10)).toEqual([
      ["11", "Recap"],
      ["12", "Recent activities"],
      ["13", "Coach notes"],
    ]);
  });

  it.each([
    ["the layout alone", { weeks: "freeform" }],
    ["1 week", { weeks: "1", layout: "freeform" }],
    ["52 weeks", { weeks: "52", layout: "freeform" }],
    ["weeks that are no number", { weeks: "x", layout: "freeform" }],
  ])("fills the fields with %s", async (_, args) => {
    const text = await render("training-dashboard", args);
    expect(text).toContain(`Fields: ${YEAR_FIELDS}\n`);
    expect(text).not.toContain("{{");
  });

  it.each([
    ["training-dashboard", { layout: "preset" }],
    ["training-dashboard", { layout: "blank" }],
    ["dashboard-setup", {}],
    ["dashboard-widget", { idea: "x" }],
    ["training-dashboard-update", {}],
  ])("does not give the fields in %s %j", async (name, args) => {
    const text = await render(name, args);
    expect(text).not.toContain(YEAR_FIELDS);
    expect(text).not.toContain("yearFields");
  });

  it("does not offer it, and adds it when the user asks", async () => {
    const text = await freeText();
    expect(text).toContain(
      "Do not offer the recap of the calendar year: it is for a page whose user asks for it.",
    );
    expect(text).toContain(
      "When I ask for it, tell me that the page file then holds data of days before its period, " +
        "also data that the week window does not show. When I share the page, wait for my yes.",
    );
  });

  it("asks when the page at the path has it, and drops it without a yes", async () => {
    expect(await freeText()).toContain(
      "When the old settings have `yearReview` = true and I did not ask for it, ask me " +
        'once whether the new page keeps the recap, with the same remark. Options "No" (default) and ' +
        '"Yes, keep the recap". When I do not say yes, the new `settings` have no `yearReview`.',
    );
  });

  it("gives the setting in the page settings", async () => {
    expect(await freeText()).toContain(
      'When the page gets the recap: - Give `"yearReview": true` in the `settings` (Page settings). ' +
        "- Add the Recap section to the All tab (below).",
    );
  });

  it("names the fields of DATA.year, as the widget reference does", async () => {
    const text = await freeText();
    expect(text).toContain(
      "- `year`: only with `yearReview`: the recap of the calendar year. Fields:",
    );
    expect(text).toContain(YEAR_FIELDS.replace(/\s+/g, " "));
    expect(text).not.toContain("{{");
    expect(WIDGET_API).toContain(`Fields: ${YEAR_FIELDS}`);
  });

  it("shows n/a without the recap, and the missing days", async () => {
    expect(await freeText()).toContain(
      "**Recap**, only when the page gets the recap of the calendar year: the totals, the months, the " +
        "sports, the records and the streaks of `DATA.year`. Only show its values, and calculate nothing " +
        'from them. When `DATA.year` is missing or a value is null, show "n/a", never 0. When ' +
        "`coverage.complete` is false, name the days of `coverage.missing`: they are not rest days. The " +
        "section does not follow the week window or the type chips, and says so.",
    );
  });

  it("is not in the preset and blank prompts", async () => {
    for (const layout of ["preset", "blank"])
      expect(await pageText("training-dashboard", { layout })).not.toContain("DATA.year");
  });
});

describe("recovery trend", () => {
  const ask =
    '**Recovery trend**: only when `settings` has no `recoveryHistory` and its `exclude` has no `recovery`. Options "No" (default) and "Yes, add the Recovery trend". Say that a yes adds a widget with the weekly average of sleep, sleep score and resting HR for the whole period, and that the page file then holds these values for each day: this matters for a page that I share.';

  it("is asked in the preset and blank prompts, and given as a setting", async () => {
    for (const layout of ["preset", "blank"]) {
      const text = await pageText("training-dashboard", { layout });
      expect(text).toContain(ask);
      expect(text).toContain(
        "Do the same with `recoveryHistory` = true if I said yes to the Recovery trend.",
      );
    }
  });

  it("is asked in the freeform prompt, with the settings and the board", async () => {
    const text = await pageText("training-dashboard", { layout: "freeform" });
    expect(text).toContain("## Recovery trend");
    expect(text).toContain(
      'ask whether to add a Recovery trend, only when the `exclude` of the `settings` that you give has no `recovery`. Else the page has no Recovery trend. Options "No" (default) and "Yes, add the Recovery trend".',
    );
    expect(text).toContain('Give `"recoveryHistory": true` in the `settings` (Page settings).');
    expect(text).toContain(
      "With `recoveryHistory`, the rows cover the whole period: a row older than the last 14 days has only `date`, `sleepH`, `sleepScore` and `rhr`, so a panel of the last 14 days uses the last 14 rows.",
    );
    expect(text).toContain(
      "Only when I said yes to the Recovery trend: a weekly chart over the week window with the mean of `sleepH`, `sleepScore` and `rhr`. A mean counts only days with a value above 0, and a week with no value is a gap, never 0.",
    );
  });

  it("is asked in the setup prompt, and given as a setting", async () => {
    const setup = await pageText("dashboard-setup");
    expect(setup).toContain(
      'ask about the **Recovery trend**, only when I kept the recovery data. Options "No" (default) and "Yes, add the Recovery trend".',
    );
    expect(setup).toContain("`recoveryHistory` (true when I said yes to the Recovery trend)");
    expect(setup.replace(/\s+/g, " ")).toContain(
      "`shared` (true when the page is for a person I share it with)",
    );
  });

  it("keeps the recap of the calendar year in the setup prompt, but not on a shared page without a yes", async () => {
    const setup = await pageText("dashboard-setup");
    expect(setup.replace(/\s+/g, " ")).toContain(
      "After this call, when the `settings` of the preview have `yearReview` = true, tell me, without " +
        "a question, whether the page keeps the recap of the calendar year, which holds days before " +
        "its period, and that I can change this. A page for a person I share it with does not keep it " +
        'without my yes. With `pageFrom` = "assistant", speak of the recap in the file of the page, not ' +
        "of a Year tab: a designed page has none. Tell me also when those settings have a `title` or `headline` that the page " +
        "does not keep. If the reply has `addedWidgets`",
    );
  });

  it("takes no short reply for the data of a shared page in the setup prompt", async () => {
    expect(await pageText("dashboard-setup")).toContain(
      "For me, the default is all of them. For a shared page, ask about each one. A shared page has no " +
        'default here: a reply such as "defaults", or no reply, does not answer this question. Ask it ' +
        "again at once, and go to step 3 only with my answer. A selection answers for all four, also " +
        '"none". The server removes from the file the data that I do not select.',
    );
  });

  it("replaces the settings of the page in the setup prompt, and leaves out each default", async () => {
    expect(await pageText("dashboard-setup")).toContain(
      "These settings replace those of the page: a setting that you leave out goes back to its " +
        "default. Give `settings` also when they are {}. Leave out each setting that keeps its default, also `title` or `headline` when I " +
        "chose the text that the question offers: the page then shows its own text in each language. " +
        "The exception is `yearReview` = false, which is saved. If there is no page at the path, also " +
        'give `layout` = "preset". `yearReview` is',
    );
  });

  it("offers the Year tab in the preset and blank prompts, off by default", async () => {
    for (const layout of ["preset", "blank"]) {
      const text = await pageText("training-dashboard", { layout });
      expect(text).toContain(
        "for the whole period, and that the page file then holds these values for each day: this " +
          "matters for a page that I share. - **Year tab**: only when `settings` has no `yearReview` = true. " +
          'Options "No" (default) and "Yes, add a Year tab with the recap of the calendar year". Say ' +
          "that the page file then holds data of days before its period: this matters for a page that " +
          "I share. - **Period**",
      );
      expect(text).toContain(
        "Do the same with `recoveryHistory` = true if I said yes to the Recovery trend. Do the same " +
          "with `since` if I chose a start day. Give no `weeks` when I chose a start day or keep the " +
          "`since` of `settings`. Also save my answer about the Year tab. It is the first of these that " +
          'applies: - true: I said yes to it, also as a change to a reset, for example "reset, but keep ' +
          'the Year tab". - false: I said no to it, you asked about it and I replied "defaults", or I ' +
          'chose "Reset these settings". - no answer, in all other cases: give no `answers`, and leave ' +
          "`yearReview` as it is in `settings`. With an answer: if this step gives `settings` for " +
          "another reason, also when they are {}, put `yearReview` in them. Else give `answers` = " +
          '{ "yearReview": true } or { "yearReview": false }: the page keeps its other settings. Never ' +
          "give `settings` and `answers` together. No update asks again. The server gets the data",
      );
    }
  });

  it("offers the Year tab in the setup prompt, in a call of its own", async () => {
    const setup = (await pageText("dashboard-setup")).replace(/\s+/g, " ");
    // the call before has four questions, the most that a tool for questions takes
    expect(setup).toContain(
      "in a new year it keeps its start day. Then ask, in a call of its own, about the **Year tab**, " +
        "only when the `settings` of the preview have no `yearReview` = true and its `pageFrom` is not " +
        '"assistant" (a designed page has no Year tab). Options "No" (default) and ' +
        '"Yes, add a Year tab with the recap of the calendar year". Say that the page file then holds ' +
        "data of days before its period: this matters for a page that I share.",
    );
    expect(setup).toContain(
      "`yearReview` (see below), `shared` (true when the page is for a person I share it with),",
    );
    expect(setup).toContain(
      "`yearReview` is the first of these that applies: - true: I said yes to the Year tab or asked " +
        "for it, or the page is for me, the `settings` of the preview have it as true and I did not " +
        'say no. - left out: `pageFrom` is "assistant". - false: I said no, you asked and I replied ' +
        '"defaults", or the page is for a person I share it with and the `settings` of the preview ' +
        "have it as true. The answer is saved: no update asks again. - no answer, in all other cases: " +
        "as the `settings` of the preview have it, or left out when they do not have it. After this " +
        "call,",
    );
  });

  it("does not ask again after the questions, and saves a late answer, in the preset and blank prompts", async () => {
    for (const layout of ["preset", "blank"]) {
      const text = await pageText("training-dashboard", { layout });
      const step5 = text.slice(text.indexOf("5. Call"), text.indexOf("6. If the result has"));
      expect(step5).toContain(
        "the other settings of the page stay. If the reply of step 3 has `offers`, I gave no answer about " +
          "the Year tab: do not ask again and say nothing about the tab, the " +
          "`training-dashboard-update` prompt asks later. If I " +
          "answer after step 3, save the answer in the next `writeDashboard` call: `yearReview` in its " +
          "`settings` if it gives them, else `answers`. If no such call is left, make one more with " +
          "`answers` and the same `weeks` and `notes`, without `layout`.",
      );
    }
  });

  it("saves no answer in the setup prompt when I gave none, and does not ask again", async () => {
    const setup = await pageText("dashboard-setup");
    // step 5 is not for each page: without coach notes it has no call
    const step4 = setup.slice(setup.indexOf("4. Call"), setup.indexOf("5. Unless"));
    expect(step4).toContain(
      "If the reply of this call has `offers`, I gave no answer about the Year tab: do not ask again " +
        "and say nothing about the tab, the `training-dashboard-update` prompt asks later. If I answer after this call, save the " +
        "answer with `answers`: in the call of step 5, or in one more `writeDashboard` call with the " +
        "same `weeks` and `path`, and the same `notes` if there are any.",
    );
    expect(setup).not.toContain("else false");
  });

  it("does not ask about the settings of a page that has only an answer about the Year tab", async () => {
    for (const layout of ["preset", "blank"]) {
      expect(await pageText("training-dashboard", { layout })).toContain(
        "only when `settings` has more than `title`, `headline` and `yearReview` = false",
      );
    }
  });

  it("offers the Year tab one time in the update prompt, and saves the answer", async () => {
    const argSets: Record<string, string>[] = [
      {},
      { weeks: "8" },
      { path: "coach.html" },
      { weeks: "8", path: "coach.html" },
    ];
    for (const args of argSets) {
      const text = await pageText("training-dashboard-update", args);
      const path = args.path === undefined ? "" : ' and `path` = "coach.html"';
      const step1 = text.slice(text.indexOf("1. Call"), text.indexOf("2. Write at most"));
      expect(step1).toContain(
        "If the reply of this first call has `offers` with `yearReview`, ask me, before step 3, " +
          "whether to add a Year tab. If your client has a tool for questions with choices, use it. " +
          'Options "No" (default) and "Yes, add a Year tab with the recap of the calendar year". Say ' +
          "that the page file then holds data of days before its period: this matters for a page that " +
          "I share. Say that you ask this one time for this page. Without `offers`, do not ask. ",
      );
      const step3 = text.slice(text.indexOf("3. Call"), text.indexOf("4. If the reply lists"));
      expect(step3).toContain(
        `the same \`weeks\`${path} and the \`notes\`, without \`settings\`: the page keeps them. ` +
          "If I answered about the Year tab, also give `answers` = " +
          '{ "yearReview": true } if I said yes, or { "yearReview": false } if I said no: the answer is ' +
          "saved, and no update asks again. If I gave no answer, or you did not ask, give no `answers`. " +
          "After a yes, say in one line " +
          "that the Year tab has the days of the year that the cache has, that the `year-review` " +
          "prompt can add the others after a yes in its form, in a client with a form, and that the " +
          "page shows them after the next update.",
      );
    }
  });

  it("does not offer the Year tab in the freeform prompt, which has no boards", async () => {
    expect(await pageText("training-dashboard", { layout: "freeform" })).not.toContain("Year tab");
  });

  it("pins the other sentences of the Recovery trend in the three prompts", async () => {
    for (const layout of ["preset", "blank"]) {
      expect(await pageText("training-dashboard", { layout })).toContain(
        'opens in midnight, no workout comparison, no Recovery trend, no recap of the calendar year, the last 12 weeks". Say that I can type my own choice',
      );
    }
    expect(await pageText("dashboard-setup")).toContain(
      "Say that a yes adds a widget with the weekly average of sleep, sleep score and resting HR for the whole period, and that the page file then holds these values for each day: this matters for a page that I share.",
    );
    const free = await pageText("training-dashboard", { layout: "freeform" });
    expect(free).toContain(
      "Say that a yes adds a section with the weekly average of sleep, sleep score and resting HR for the whole period, and that the page file then holds these values for each day: this matters for a page that I share. On a yes:",
    );
    expect(free).toContain("Add the Recovery trend to the Recovery board (below).");
    expect(free).toContain("a week with no value is a gap, never 0.");
  });

  it("is not asked in an update, which keeps the choice of the page", async () => {
    expect(await render("training-dashboard-update")).not.toContain("Recovery trend");
  });
});

describe("start day", () => {
  const rules =
    'Start day: turn the day I chose into `since` = yyyy-MM-dd ("Since 1 January" is 1 January of the year of today). If I typed only numbers that can be read as day/month and as month/day (01/09 is 1 September or 9 January), ask which one. If my day does not exist (31 April) or is after today, tell me what is wrong and ask again. When I typed the day, tell me the day with the weekday and the month as words, in my language (for example "Tuesday 1 September 2026"), and the Monday that the page starts on, and wait for my yes before you write the page. With `since`, the `writeDashboard` calls that write the page give no `weeks`.';
  const period =
    'options "The last 8 weeks" (default), "Since 1 January" with the year of today (for example "Since 1 January 2026") and "From a day I choose". Say that I can type the day in my own words. Say that with a day, the page starts in the week of that day and gets one more week at each update, up to 52 weeks; after that it shows the last 52 weeks. Say that the page does not start again on 1 January: in a new year it keeps its start day.';

  it("is asked in the preset and blank prompts, read back and given as a setting", async () => {
    for (const layout of ["preset", "blank"]) {
      const text = await pageText("training-dashboard", { weeks: "8", layout });
      expect(text).toContain(
        `**Period**: only when \`settings\` has no \`since\`. O${period.slice(1)}`,
      );
      expect(text).toContain(rules);
      expect(text).toContain(
        "Do the same with `since` if I chose a start day. Give no `weeks` when I chose a start day or keep the `since` of `settings`.",
      );
    }
  });

  it("is asked in the setup prompt, read back and given as a setting", async () => {
    const setup = await pageText("dashboard-setup", { weeks: "8" });
    expect(setup).toContain(`In the same call, ask about the **Period**: ${period}`);
    expect(setup).toContain(rules);
    expect(setup).toContain("`since` (the start day, when I chose one; then no `weeks`)");
  });

  it("keeps the start day of the page in an update", async () => {
    expect(await pageText("training-dashboard-update")).toContain(
      "If the call is refused because the page starts on a day (`since`), call it again without `weeks`, and tell me that the page keeps its start day: the `training-dashboard` prompt can change it.",
    );
  });
});

const check = (tests: string) =>
  render("swim-readiness", { date: "2026-08-01", distance: "1.9 km", tests });

describe("coach prompts", () => {
  it.each(["run-review", "strength-review", "swim-review", "ride-review"])(
    "%s shows a night without sleep data as n/a",
    async (name) => {
      const text = (await render(name)).replace(/\s+/g, " ");
      expect(text).toContain(
        'A `getSleep` row with only the `date` means that night has no sleep data: show its sleep as "n/a".',
      );
    },
  );

  it("run-review quotes split and the fade of each step instead of computing them", async () => {
    const text = (await render("run-review")).replace(/\s+/g, " ");
    expect(text).toContain(
      "The run is intervals when the `getActivityLaps` answer has `work`. Else it is steady.",
    );
    // the per-lap table of the reps stays
    expect(text).toContain("each active lap of 20 m and 8 s or more, with its pace, HR");
    expect(text).toContain(
      'Also the fade of each step from `work.fade`: `pct` is the last rep against the first, in %. When `pct` is null, the reps are not alike: write "n/a".',
    );
    expect(text).toContain("`split.hrDriftPct`");
    // the same boundary as the page: drift above 5% is bad
    expect(text).toContain("5% or less shows a solid aerobic base.");
    expect(text).toContain('When it is null, a lap has no heart rate: write "n/a".');
    expect(text).toContain('When `split` is null, the run has fewer than 2 laps: write "n/a" too.');
    expect(text).not.toContain("The halves split at half the distance");
  });

  it("run-review quotes the plan of getActivityLaps as the plan against execution", async () => {
    const text = (await render("run-review")).replace(/\s+/g, " ");
    const call = text.slice(text.indexOf("2. Call"), text.indexOf("3. Call"));
    // the plan comes from the .FIT file: no getActivityWorkouts call
    expect(call).toBe("2. Call `getActivity` and `getActivityLaps` with its `activityId`. ");
    const plan = text.slice(
      text.indexOf("- **Plan against execution**"),
      text.indexOf("- **Reps**"),
    );
    expect(plan).toBe(
      [
        "- **Plan against execution**: when `plan` of `getActivityLaps` is not null, a table with one row",
        "per row of `plan.laps`, in lap order: the lap, its `step`, the target (`type`, `low` to `high` in",
        "its `unit`, or its `zone`), what the lap did (`done`), and the `verdict` (hit or miss) with `off`",
        "(how far outside the target, in its unit; for a pace, above 0 is slower). Quote the verdict: do",
        "not judge a lap yourself. A row with a null `verdict` has no hit or miss, and a row with a null",
        '`target` has no target. A null value shows as "n/a". When `plan` is null, say "no planned',
        'workout" in one line. ',
      ].join(" "),
    );
  });

  it("reviews a run by id, by name, or the latest run", async () => {
    const byId = await render("run-review", { activity: " 21000000123 " });
    expect(byId).toContain("`activityId` = 21000000123.");
    expect(byId).toContain("Today is\n2026-10-28.");
    expect(byId).toContain('a failed call shows as "n/a"');
    expect(byId.includes("{{")).toBe(false);
    const byName = await render("run-review", { activity: "Riverside" });
    expect(byName).toContain('`names` = ["Riverside"], and keep the runs');
    expect(byName).not.toContain("`limit` = 100");
    expect(byName).toContain(
      "When no row is a run and the list has 20 rows, call it again with `endDate` = the day of the oldest row, at most 5 calls in all.",
    );
    expect(byName).toContain(
      "When no row is a run and the last list has fewer than 20 rows, say that none of my activities with that name is a run, and stop.",
    );
    expect(byName).toContain(
      "After 5 calls without one, say that none of my last 100 activities with that name is a run, and stop.",
    );
    expect(byName).not.toContain("none of my last 200 activities");
    // the slash command can pass only the first word of the name
    expect(byName).toContain(
      "when the runs have more than one name, list the 5 most recent with date and name and ask me which one",
    );
    // 100 activities answer about 55,000 characters, over a client's tool output limit: page by 20
    const latest = await render("run-review");
    expect(latest).toContain(
      "Call `listActivities` and take the most recent run (a type that ends in `running`). When none of them is one, call it again with `endDate` = the day of the oldest activity in the list, at most 5 calls in all. When none of them has one, say that none of my last 100 activities is a run, and stop.",
    );
    expect(latest).not.toContain("`limit` = 100");
  });

  it("strength-review says what to compare when a set has no e1RM, no reps or another form", async () => {
    const text = (await render("strength-review")).replace(/\s+/g, " ");
    expect(text).toContain(
      "A set with 0 reps was not done: leave it and its `restSec` out of every count and median.",
    );
    // the tool gives the top set and the e1RM: the prompt quotes them and computes neither
    expect(text).toContain(
      "the top set (`top`) and the e1RM (`e1rmKg`: the best estimate of its sets of 1 to 12 reps) of `getActivitySets`.",
    );
    expect(text).toContain(
      'When `e1rmKg` is null, show "n/a" and give the change in % of the top set\'s weight.',
    );
    expect(text).toContain("The e1RM is an estimate: say so.");
    expect(text).toContain("**Never invent or estimate a missing value**: a missing value");
    expect(text).not.toContain("kg × (1 + reps / 30)");
    expect(text).not.toContain("The top set is the heaviest set");
    expect(text).toContain(
      'When the previous session has the exercise in another form (timed sets against sets with reps, or sets without weight against sets with weight), show its comparison as "n/a".',
    );
    // a search by name in step 1 already holds this session and the previous ones
    expect(text).toContain(
      "3. When step 1 called `listActivities` with `names`, use its rows; otherwise call `listActivities` with `names` = [the session's name] and `endDate` = the session's day (`getActivity` gives the name and the day when you have only the id). Its row of this session is the summary. The previous session is the most recent strength session of the same name before this one: call `getActivitySets` with its `activityId`. Without one, show the comparison as \"n/a\".",
    );
    expect(text).not.toContain("`limit` = 100");
  });

  it("reviews a strength session by id, by name, or the latest one", async () => {
    const byId = await render("strength-review", { activity: "21000000456" });
    expect(byId).toContain("The strength session is the activity with `activityId` = 21000000456.");
    expect(byId).toContain('a failed call shows as "n/a"');
    expect(byId.includes("{{")).toBe(false);
    const byName = await render("strength-review", { activity: "Upper" });
    expect(byName).toContain(
      'Call `listActivities` with `names` = ["Upper"], and keep the strength sessions (a type that contains `strength`).',
    );
    expect(byName).not.toContain("`limit` = 100");
    expect(byName).toContain(
      "When no row is a strength session and the list has 20 rows, call it again with `endDate` = the day of the oldest row, at most 5 calls in all.",
    );
    expect(byName).toContain(
      "When no row is a strength session and the last list has fewer than 20 rows, say that none of my activities with that name is a strength session, and stop.",
    );
    expect(byName).toContain(
      "After 5 calls without one, say that none of my last 100 activities with that name is a strength session, and stop.",
    );
    expect(byName).not.toContain("none of my last 200 activities");
    expect(byName).toContain(
      "when the strength sessions have more than one name, list the 5 most recent",
    );
    expect(await render("strength-review")).toContain(
      "Call `listActivities` and take the most recent strength session (a type that contains `strength`). When none of them is one, call it again with `endDate` = the day of the oldest activity in the list, at most 5 calls in all. When none of them has one, say that none of my last 100 activities is a strength session, and stop.",
    );
  });

  it("compares planned sets with done sets and never shows a planned weight", async () => {
    // the sentences as one line: the template wraps them anywhere
    const text = (await render("strength-review")).replace(/\s+/g, " ");
    expect(text).toContain("The plan has no weights: do not show a planned weight.");
    expect(text).toContain("A set with 0 reps was not done");
    expect(text).toContain("the previous session when it has that exercise");
    expect(text).toContain(
      "The rep drop: the reps of the last set against the first set at the same weight, when the exercise has 2 or more of them.",
    );
    // the tool marks a rest-pause row: the prompt does not compute the group from plannedRestSec
    expect(text).toContain(
      "When the exercise's row in `plan.exercises` has `restPause`, the exercise is done in rest-pause groups: a group starts at the first set and at each set after a `restSec` over 20.",
    );
    expect(text).toContain(
      "A drop inside a group is the plan: compare only the first set of each group.",
    );
    expect(text).not.toContain("first value of the exercise's `plannedRestSec`");
    expect(text).toContain(
      'When it is empty, the plan has no rest right after the exercise (for example the first exercise of a superset): show "n/a (no planned rest)".',
    );
    expect(text).toContain("`plannedRestSec` of its rows in `plan.exercises`");
    const call = text.slice(text.indexOf("2. Call"), text.indexOf("3. When"));
    // the planned rest comes from the .FIT file: no getActivityWorkouts call
    expect(call).toBe("2. Call `getActivitySets` with its `activityId`. ");
    expect(text).not.toContain("getActivityWorkouts");
    expect(text).toContain("compare each with the rests after the sets it follows");
    expect(text).toContain("The warm-up and cool-down stay out of Sets and Rest.");
    // the time of a timed set follows the lap button: it is no gain or loss
    expect(text).toContain("for a timed one, the longest set in seconds, without a change");
  });

  it("quotes the plan of getActivitySets as the plan against execution", async () => {
    const text = (await render("strength-review")).replace(/\s+/g, " ");
    const bullet = text.slice(
      text.indexOf("- **Plan against execution**"),
      text.indexOf("- **Sets**"),
    );
    expect(bullet).toBe(
      [
        "- **Plan against execution**: when `plan` of `getActivitySets` is not null, a table with one",
        "row per row of `plan.exercises`, in its order: the exercise, the planned sets and reps",
        '(`plannedSets`, `plannedReps` from `low` to `high`; `high` null is "at least `low`"), the done',
        "sets and reps (`doneSets`, `reps`), and the `verdict` (hit or miss) with its `why` (`sets`,",
        "`reps`). Add `extra` (done sets above the plan) and `over` (done sets above the high end) when",
        "they are not 0. Show a row with `part` as the warm-up or cool-down and a row with `notInPlan` as",
        '"not in the plan", both without hit or miss. The plan has no weights: do not show a planned',
        'weight. A null value shows as "n/a". The warm-up and cool-down stay out of Sets and Rest. When',
        '`plan` is null, say "no planned workout" in one line. ',
      ].join(" "),
    );
  });

  it("keeps the data that the page settings leave out of the coach notes", async () => {
    const texts = await Promise.all([
      render("training-dashboard"),
      render("training-dashboard", { layout: "freeform" }),
      render("training-dashboard-update"),
      render("dashboard-setup"),
    ]);
    for (const text of texts) {
      // the digest has no excluded data, but an earlier tool result in the chat can
      expect(text.replace(/\s+/g, " ")).toContain(
        "Do not mention in the notes the data or the sports that the `settings` of the reply exclude. This rule applies also to data that another tool showed earlier in this chat.",
      );
    }
  });

  it("checks race readiness with the race, the goal and the plan", async () => {
    const text = await render("race-readiness", {
      date: "2026-11-15",
      distance: "half",
      goal: "1:45:00",
    });
    expect(text).toContain("Race: half on 2026-11-15, goal time 1:45:00.");
    // the digest from a preview, not the whole getDashboardData result
    expect(text).toContain("Call `writeDashboard` with `preview` = true and `weeks` = 12.");
    // one call: the long runs and the race predictions are in the digest
    expect(text).not.toContain("listActivities");
    expect(text).not.toContain("getActivityLaps");
    expect(text).toContain("`longRuns`");
    expect(text).toContain("`racePredictions`");
    expect(text).toContain("my goal time of 1:45:00");
    expect(text).toContain("from the goal time when it is realistic");
    expect(text).not.toContain("is missing");
    expect(text.includes("{{")).toBe(false);
  });

  it("race-readiness follows the sports and exclude settings of the page", async () => {
    const text = (await render("race-readiness", { date: "2026-11-15" })).replace(/\s+/g, " ");
    const stop =
      "When `settings.sports` is there and lacks `running`, say that the dashboard leaves out running, which this check needs, and stop.";
    expect(text).toContain(stop);
    expect(text.indexOf(stop)).toBeLessThan(text.indexOf("Then answer in chat"));
    const load = text.slice(text.indexOf("- **Load and taper**"), text.indexOf("- **Prediction**"));
    expect(load).toContain(
      "When `settings.sports` is there, say that the load counts only the sports that the page keeps.",
    );
    const recovery = text.slice(text.indexOf("- **Recovery**"), text.indexOf("- **Race plan**"));
    expect(recovery).toContain(
      "When `settings.exclude` has `recovery`, leave out the HRV and sleep.",
    );
    expect(text).toContain(
      "Apart from that, do not mention the data or the sports that the `settings` of the reply exclude, also where a rule above names a missing value. Do not create or change a dashboard.",
    );
  });

  it("quotes the digest's aerobic efficiency in the training block", async () => {
    const text = (await render("race-readiness", { date: "2026-11-15" })).replace(/\s+/g, " ");
    const block = text.slice(
      text.indexOf("- **Training block**"),
      text.indexOf("- **Load and taper**"),
    );
    expect(block).toBe(
      '- **Training block**: a table of the run km (`weekly.<monday>.runKm`), the load, the easy / hard % (`runEasyPct` / `runHardPct`) and the long run % (`longRunSharePct`) of each week. A null value in the table is "n/a". Name each week whose long run is over 35% of its km, except the week of today (2026-10-28): it is not over, so one run can be most of its km. When `runIntensityApproximate` is true, say that some runs count in the zone of their average HR. The first week can be partial (`partial: true`): say so. Also the longest run and its date (`longestRun`). For each long run (`longRuns`): the pace of the first and the second half, the split, and the HR drift. An HR drift of 5% or less shows a solid aerobic base. `null` is n/a: for example, a lap without heart rate. Then the aerobic efficiency (`aerobicEfficiency`): the metres per heartbeat of the runs below zone 4, the last `comparedWeeks` weeks against the first, and the change in % (`changePct`). A higher value is more distance for each heartbeat. A null value, or no `aerobicEfficiency`, is n/a. ',
    );
  });

  it("quotes the digest's weekly run intensity and long-run share, null as n/a", async () => {
    const text = await render("race-readiness", { date: "2026-11-15" });
    for (const key of ["runEasyPct", "runHardPct", "longRunSharePct", "runIntensityApproximate"]) {
      expect(text).toContain(`\`${key}\``);
    }
    for (const sentence of [
      "Call `writeDashboard` with `preview` = true and `weeks` = 12. It writes no page file and returns\n   the `digest`: the weekly km and load, the weekly easy/hard zone share and long-run share, the load\n   of the last 7 and 28 days, best efforts, races, the long runs and races with their split and HR\n   drift (`longRuns`), the longest run (`longestRun`), the race predictions (`racePredictions`), HRV\n   (`hrvLast14`) and sleep (`recovery`).",
      "Quote the digest numbers\n   instead of your own sums.",
      "- **Training block**: a table of the run km (`weekly.<monday>.runKm`), the load, the easy / hard %\n  (`runEasyPct` / `runHardPct`) and the long run % (`longRunSharePct`) of each week.",
      'A null value in\n  the table is "n/a".',
      `Name each week whose long run is over ${LONG_RUN_SHARE_WARN}% of its km, except the week of today\n  (2026-10-28): it is not over, so one run can be most of its km.`,
      "When `runIntensityApproximate` is\n  true, say that some runs count in the zone of their average HR.",
      "The\n  first week can be partial (`partial: true`): say so.",
    ]) {
      expect(text).toContain(sentence);
    }
  });

  it("leaves the week of today out of the long-run warning, with today's date", async () => {
    vi.setSystemTime(new Date(2026, 10, 4, 12));
    const text = await render("race-readiness", { date: "2026-11-15" });
    expect(text).toContain(
      "Name each week whose long run is over 35% of its km, except the week of today\n  (2026-11-04): it is not over, so one run can be most of its km.",
    );
  });

  it("reads the race date and goal by their shape from any slot, as the slash command passes them", async () => {
    // "/mcp__garmin-personal__race-readiness half marathon 2026-11-15 1:45:00" fills the slots in order
    const text = await render("race-readiness", {
      date: "half",
      distance: "marathon",
      goal: "2026-11-15 1:45:00",
    });
    expect(text).toContain("Race: half marathon on 2026-11-15, goal time 1:45:00.");
  });

  it("asks for a missing race date or distance, and predicts only without a goal", async () => {
    const text = await render("race-readiness", { distance: "10k" });
    expect(text).toContain("Race: 10k on a date not given.");
    expect(text).toContain("The race date or distance is missing: ask me for it");
    expect(text).toContain("I have no goal time: give the prediction only.");
    expect(text).toContain("split, from the prediction.");
    expect(await render("race-readiness", { date: "2026-11-15" })).toContain(
      "Race: distance not given on 2026-11-15.",
    );
  });

  it("checks today's training with the page's readiness and fitness from one call", async () => {
    const { prompts } = await client.listPrompts();
    expect(prompts.find((p) => p.name === "train-today")?.arguments ?? []).toEqual([]);
    const text = await render("train-today");
    const flat = text.replace(/\s+/g, " ");
    expect(text.includes("{{")).toBe(false);
    expect(text).toContain("Today is 2026-10-28.");
    // the digest from a preview, with the weeks of the page
    expect(text).toContain("Call `writeDashboard` with `preview` = true.");
    expect(text).not.toContain("listActivities");
    expect(text).toContain("`readiness.verdict`");
    expect(text).toContain("`fitnessFatigue`");
    // the rules of the page's readiness(), in the same order
    expect(flat).toContain(
      '"easy" when the HRV status is LOW, or the sleep score is less than 60, or the resting HR is 5 bpm or more above the 7-day average.',
    );
    expect(flat).toContain(
      '"push" when the HRV status is BALANCED, the sleep score is 80 or more, and the load ratio is less than 1.3.',
    );
    expect(flat).toContain(
      "Say that this is the dashboard's own rule, not Garmin's Training Readiness.",
    );
    expect(flat).toContain(
      'If the digest has no `readiness`, write "n/a" for the verdict and for each input: there is no HRV and no sleep data.',
    );
    expect(flat).toContain(
      "If `settings.exclude` has `recovery`, say that the dashboard leaves out the recovery data.",
    );
    expect(flat).toContain(
      '**Never invent or estimate a missing value**: a missing value or a failed call shows as "n/a".',
    );
  });

  it("train-today names the days in a row with warning signs between Why and Fitness and form", async () => {
    const text = (await render("train-today")).replace(/\s+/g, " ");
    const why = text.indexOf("- **Why**");
    const start = text.indexOf("- **Warning signs**");
    expect(why).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(why);
    expect(text.slice(start, text.indexOf("- **Fitness and form**"))).toBe(
      '- **Warning signs**: from `warningSigns`, the days in a row up to `warningSigns.date` when 2 or more of these were off: the resting HR 5 bpm or more above its 7-day base, last night\'s HRV under the low end of its range, and a sleep score under 60. Call the HRV "last night\'s HRV": it is not the HRV status above. When `warningSigns.date` is not 2026-10-28, give that date. The verdict reads the newest rows (`hrvDate`, `recoveryDate`), so it can be from a newer day than the signs: then say so, and do not change the verdict. 1. When `flag` is true, write "N days in a row with warning signs", where N is `streak`; a `streak` of 14 is "14 or more days". Then, for each sign day of the streak, newest first, from `warningSigns.days`: its date and each signal that is true, with its numbers: the resting HR (`rhr`) and its base (`rhrBase`), last night\'s HRV (`hrv`) and the low end of its range (`hrvLow`), the sleep score (`sleepScore`). 2. When `streak` is 1: one line that one day had warning signs, with its numbers as above, and "watch the next one". 3. When `streak` is 0: "none". Without `warningSigns`, write "n/a". Say in one line that the signs do not change the verdict and are not a diagnosis. ',
    );
    for (const line of template("train-today").split("\n")) {
      expect(line.length).toBeLessThanOrEqual(100);
    }
  });

  it("train-today lets the coach note name the warning signs, never against the verdict", async () => {
    const text = (await render("train-today")).replace(/\s+/g, " ");
    expect(text.slice(text.indexOf("- **Coach note**"), text.indexOf("Every number"))).toBe(
      "- **Coach note**: 1 or 2 sentences: what to do today. Base each sentence on a number above; it can name the warning signs. Do not go against the verdict. ",
    );
  });

  it("week-review leaves out the parts of the sports that the page leaves out", async () => {
    const text = (await render("week-review")).replace(/\s+/g, " ");
    const part = (from: string, to: string) => text.slice(text.indexOf(from), text.indexOf(to));
    expect(part("- **The week**", "- **Against the weeks before**")).toContain(
      "When `settings.sports` is there and lacks `running`, leave out the run km column.",
    );
    expect(part("- **New bests**", "- **Strength plan**")).toContain(
      "When `settings.sports` is there and lacks `running`, leave out this part.",
    );
    expect(part("- **Strength plan**", "- **Run plan**")).toContain(
      "When `settings.sports` is there and lacks `strengthTraining`, leave out this part.",
    );
    expect(part("- **Run plan**", "- **Coach note**")).toContain(
      "When `settings.sports` is there and lacks `running`, leave out this part.",
    );
  });

  it("week-review names the warning-sign days of the reviewed week after Now", async () => {
    const text = (await render("week-review")).replace(/\s+/g, " ");
    const now = text.indexOf("- **Now**");
    const start = text.indexOf("- **Recovery**");
    expect(now).toBeGreaterThan(-1);
    expect(start).toBeGreaterThan(now);
    expect(text.slice(start, text.indexOf("- **New bests**"))).toBe(
      '- **Recovery**: the warning-sign days of the week of `2026-10-19`, Monday to Sunday, from `warningSigns.days`: the days when 2 or more of their `signals` are true. Give each one with its date, its true signals and their numbers: the resting HR (`rhr`) and its 7-day base (`rhrBase`), last night\'s HRV (`hrv`) and the low end of its range (`hrvLow`), the sleep score (`sleepScore`). A day of that week that is not in `warningSigns.days` is "n/a". Without a sign day in the week, write "none". Then the days in a row with warning signs up to `warningSigns.date` (`streak`; 14 is "14 or more"), and when `flag` is true, that 2 or more in a row is the page\'s warning. Without `warningSigns`, write "n/a"; if `settings.exclude` has `recovery`, say that the dashboard leaves out the recovery data. Say in one line that the signs are not a diagnosis. ',
    );
  });

  it("reviews the last whole week with the page's numbers from one call", async () => {
    const { prompts } = await client.listPrompts();
    expect(prompts.find((p) => p.name === "week-review")?.arguments ?? []).toEqual([]);
    const text = await render("week-review");
    const flat = text.replace(/\s+/g, " ");
    expect(text.includes("{{")).toBe(false);
    expect(text).toContain("Today is 2026-10-28.");
    // Monday 2026-10-26 is this week's: the last whole week starts one week before
    expect(text).toContain("`2026-10-19`");
    expect(text).toContain("Call `writeDashboard` with `preview` = true.");
    expect(text).not.toContain("listActivities");
    expect(flat).toContain("without a row had no sessions");
    expect(flat).toContain("A week before `digest.period.start` has no data");
    expect(flat).toContain("say that the page does not cover it");
    expect(flat).toContain(
      "Do not mention the data or the sports that the `settings` of the reply exclude.",
    );
    expect(flat).toContain("not the reviewed week");
    expect(text).toContain('"n/a"');
    for (const line of template("week-review").split("\n")) {
      expect(line.length).toBeLessThanOrEqual(100);
    }
  });

  it("quotes the page's load ramp, monotony and strain of the digest", async () => {
    const text = (await render("week-review")).replace(/\s+/g, " ");
    const part = text.slice(
      text.indexOf("- **Against the weeks before**"),
      text.indexOf("- **Recovery**"),
    );
    expect(part).toBe(
      '- **Against the weeks before**: how the week\'s load and hours compare with the mean of the weeks before it in the table, as a percent. Without an earlier week or with a null load, write "n/a". Then the page\'s load ramp of the week (`rampPct`): its load against the week before, in %. A ramp of more than 10% is the page\'s warning level: say so. A null `rampPct` is "n/a". - **Now**: the load ratio of 7 to 28 days (`load.acuteToChronic`), the monotony and strain of the last 7 days (`load.monotony`, `load.strain`), and `fitnessFatigue.form` (below 0 you carry fatigue). A monotony above 2 is the page\'s flag: the days are too alike. Say that these describe today, not the reviewed week. A null value is "n/a". If `fitnessFatigue` is null, write "n/a". ',
    );
  });

  it("lists the new run bests of the week from the digest's progression", async () => {
    const text = (await render("week-review")).replace(/\s+/g, " ");
    const part = text.slice(text.indexOf("- **New bests**"), text.indexOf("- **Strength plan**"));
    expect(part).toBe(
      '- **New bests**: the run bests of the week of `2026-10-19`: each entry of `recordProgression` with a date in that week, with the distance, the time and the `previous` time it beat. These are bests since `digest.period.start` only: an older, faster run can sit before that date, so name each one "best since" that date, never a personal record. A null `previous` means no earlier effort of that distance since that date, not a first ever. Without such an entry, write "none". When `settings.sports` is there and lacks `running`, leave out this part. ',
    );
  });

  it("quotes the plan verdicts of the strength sessions done, and says that skipped ones are not seen", async () => {
    const text = (await render("week-review")).replace(/\s+/g, " ");
    const part = text.slice(text.indexOf("- **Strength plan**"), text.indexOf("- **Run plan**"));
    expect(part).toBe(
      '- **Strength plan**: the exercises hit and missed in the strength sessions of the week of `2026-10-19`, from its key in `strengthPlan.weeks`. These count only the sessions done: a planned session that was skipped leaves no file and is not seen, so never read "all hit" as "every planned session done". Then the exercises that miss most in the page period (`strengthPlan.mostMissed`), each with its misses of its sessions and the reason (`sets`: too few sets, `reps`: reps under the plan); an empty list is "none". A week without a key is "no planned strength session", and a null week is "n/a" (sets not read). Without `strengthPlan`, write "no planned strength session" in one line. When `settings.sports` is there and lacks `strengthTraining`, leave out this part. ',
    );
  });

  it("quotes the lap verdicts of the runs read, and says how many runs were not read", async () => {
    const text = (await render("week-review")).replace(/\s+/g, " ");
    const part = text.slice(text.indexOf("- **Run plan**"), text.indexOf("- **Coach note**"));
    expect(part).toBe(
      '- **Run plan**: the laps on the planned target (hit) and off it (miss) in the runs of the week of `2026-10-19`, from its key in `runPlan.weeks`. These count only the runs whose laps the page read: a planned run that was skipped leaves no file and is not seen. Then the drills that miss most in the page period (`runPlan.mostMissed`), each with its workout, its target type, its misses of its laps, and how many laps were under (`low`) and over (`high`) the range; for a pace, under is faster. An empty list is "none". Then the planned runs with no target to check (`runPlan.untargeted`), and "N of M runs not read" with `runPlan.unread` and `runPlan.runs`. When `runPlan.unread` is above 0, add one sentence: the page setting `workouts` reads the laps of the runs whose workout name repeats. A week without a key is "no planned run with a target", and a null week is "n/a" (laps not read). Without `runPlan`, write "no run" in one line. When `settings.sports` is there and lacks `running`, leave out this part. ',
    );
  });

  it("starts the last whole week one week before a Monday, and before a Sunday", async () => {
    vi.setSystemTime(new Date(2026, 9, 26, 12));
    expect(await render("week-review")).toContain(
      "The last whole week starts on Monday `2026-10-19`.",
    );
    vi.setSystemTime(new Date(2026, 10, 1, 12));
    expect(await render("week-review")).toContain(
      "The last whole week starts on Monday `2026-10-19`.",
    );
  });

  it("swim-review quotes the set fade, keeps open water apart and does not judge on HR alone", async () => {
    const text = (await render("swim-review")).replace(/\s+/g, " ");
    expect(text).toContain("The swim is open water when its type contains `open_water`.");
    expect(text).toContain("each row of `sets`");
    expect(text).toContain("A lap with `metres` 0 or `intensity` `rest` is a rest");
    expect(text).toContain("Do not judge the swim on heart rate alone");
    expect(text).toContain("Compare SWOLF only within this swim");
    expect(text).toContain("**Never invent or estimate a missing value**");
    expect(text).toContain("the most recent swim (a type that contains `swimming`)");
    // the server judges no swim plan: the prompt must not ask the assistant for a verdict
    expect(text).not.toContain("what the lap did, and hit or miss");
    expect(text).toContain(
      "Give no hit or miss: the server judges no swim plan, so say in one line that the table shows the plan beside the laps.",
    );
    expect(text).toContain(
      '- **Plan against execution**: when `getActivityWorkouts` gives steps, a table with one row per lap that has a `step`: the step (its `intensity`, duration and target as `getActivityWorkouts` gives them) and what the lap did (`metres`, `time`, `swimPace`). A lap\'s `step` is the `stepIndex` of its plan step. Match by it, not in order. Give no hit or miss: the server judges no swim plan, so say in one line that the table shows the plan beside the laps. With an empty list, say "no planned workout" in one line.',
    );
    expect(text.includes("{{")).toBe(false);
  });

  it("swim-review finds a swim by id or by words of its name", async () => {
    expect(await render("swim-review", { activity: "21000000789" })).toContain(
      "The swim is the activity with `activityId` = 21000000789.",
    );
    const byName = await render("swim-review", { activity: "Morning" });
    expect(byName).toContain('`names` = ["Morning"]');
    expect(byName).toContain(
      "When no row is a swim and the list has 20 rows, call it again with `endDate` = the day of the oldest row, at most 5 calls in all.",
    );
    expect(byName).toContain(
      "When no row is a swim and the last list has fewer than 20 rows, say that none of my activities with that name is a swim, and stop.",
    );
    expect(byName).toContain(
      "After 5 calls without one, say that none of my last 100 activities with that name is a swim, and stop.",
    );
    expect(byName).not.toContain("none of my last 200 activities");
    expect(await render("swim-review")).toContain(
      "at most 5 calls in all. When none of them has one, say that none of my last 100 activities is a swim, and stop.",
    );
  });

  it("ride-review gives its whole text for a ride by id, with the argument trimmed", async () => {
    const text = (await render("ride-review", { activity: "\u0001 21000000790\t" })).replace(
      /\s+/g,
      " ",
    );
    expect(text).toBe(
      [
        "Review one of my rides as a cycling coach. Use the tools of the `garmin-personal` MCP server. Today",
        "is 2026-10-28.",
        "1. The ride is the activity with `activityId` = 21000000790.",
        "2. Call `getActivityLaps` and `getActivityWorkouts` with its `activityId`.",
        "3. Call `listActivities` with `names` = [the ride's full name] and `endDate` = the ride's day",
        "(`getActivity` gives the name and the day when you have only the id). Its row of this ride is the",
        "summary. The earlier rides are the rows before this one with the same `type` and the same name,",
        "ignoring case. Same name does not prove the same route: leave out a ride whose `km` differs from",
        "this ride's by more than 10%, and say how many you left out.",
        "When the summary row has no `sport`, or its `sport` is not `cycling`, say that the activity is not a",
        "ride, and stop.",
        "4. Call `getSleep` with `date` = the day after the ride (the night after it), and `getHrvRange` with",
        "`fromDate` and `toDate` = that day. When that night has not come yet, skip both calls and show the",
        'recovery as "n/a".',
        "The ride is a mountain-bike ride when its type is `mountain_biking`. Else it is a road ride. An",
        "indoor ride (type `indoor_cycling` or `virtual_ride`) has no real ascent: show its `ascentM`, also",
        'in the laps, and its ascent per hour as "n/a".',
        "Then answer in chat, in this order, short:",
        "- **Summary**, from the `listActivities` row: date, name, road or mountain bike, distance, the",
        "moving time `duration` (and `elapsed` when the row has it), the speed `kmh` (the row's `pace` is",
        "for foot sports, do not quote it), ascent `ascentM`, the ascent per hour `ascentMPerHour`, average",
        "and max HR, and the",
        "training effect (`aerobicTE`, `anaerobicTE` and its label `teLabel`) and the `trainingLoad`.",
        '- **Power**: `avgPowerW` and `normPowerW` of the row. When the row has neither, write "n/a: the ride',
        'has no power data" in one line, and give no power, IF or TSS from heart rate or speed.',
        "- **Trail**: for a mountain-bike ride, `grit` (how hard the trail was) and `flow` (how smoothly you",
        'rode it: lower is smoother). A missing value shows "n/a". Skip this part for a road ride.',
        "- **Effort**: `easyZonePct` (the share of the zone time in Z1-2) and `hardZonePct`",
        '(Z4-5). Without them, write "n/a".',
        "- **Plan against execution**: when `getActivityWorkouts` gives steps, a table with one row per lap",
        "that has a `step`: the step (its `intensity`, duration and target as `getActivityWorkouts` gives",
        "them) and what the lap did (`km`, `time`, `kmh`, `avgHR`, `avgPowerW`). A lap's `step` is the",
        "`stepIndex` of its plan step. Match by it, not in order. Give no hit or miss: the server judges no",
        "ride plan, so say in one line that the table shows the plan beside the laps. With an empty list,",
        'say "no planned workout" in one line.',
        "- **Laps**: when the ride has 2 laps or more, a table with one row per lap: `km`, `time`, `kmh`,",
        '`avgHR`, `cadence`, `ascentM` and `avgPowerW`, "n/a" when a lap has no value. A lap\'s speed follows',
        "its climb: do not read a slower lap with more `ascentM` as a fade. With 1 lap, skip this part.",
        "- **Same route**: the earlier rides of step 3, at most the 5 most recent: date, `km`, `kmh`,",
        "`ascentMPerHour`, average HR, and `grit` and `flow` for a mountain-bike ride. Say how many rides you compared",
        "and the date of the oldest. Wind, weather and the trail surface change speed and HR on one route:",
        "say so in one line. The search gives at most 20 rows of this name: without an earlier ride,",
        'write "n/a: no earlier ride of this name in the search".',
        "- **Recovery**: the sleep score and hours of the night after the ride, and its HRV (`lastNightAvg`)",
        "against Garmin's 7-day average of that night (`weeklyAvg`).",
        'A `getSleep` row with only the `date` means that night has no sleep data: show its sleep as "n/a".',
        "- **Coach note**: 2 or 3 sentences: what went well and what to change next time. Base each sentence",
        "on a number above. Compare speed, HR and ascent per hour only with the rides of **Same route**: a",
        "hillier route gives a lower speed and a higher ascent per hour at the same fitness.",
        "Every number comes from a tool result. **Never invent",
        'or estimate a missing value**: a missing value or a failed call shows as "n/a". If a call fails, say',
        "which one and why in one line. Do not create or change a dashboard.",
      ].join(" ") + " ",
    );
  });

  it("ride-review finds a ride by id or by words of its name", async () => {
    expect(await render("ride-review", { activity: "21000000790" })).toContain(
      "The ride is the activity with `activityId` = 21000000790.",
    );
    const byName = await render("ride-review", { activity: "Trail" });
    expect(byName).toContain('`names` = ["Trail"], and keep the rides (`sport` = `cycling`).');
    expect(byName).toContain(
      "when the rides have more than one name, list the 5 most recent with date and name and ask me which one",
    );
    expect(byName).toContain(
      "When no row is a ride and the list has 20 rows, call it again with `endDate` = the day of the oldest row, at most 5 calls in all.",
    );
    expect(byName).toContain(
      "When no row is a ride and the last list has fewer than 20 rows, say that none of my activities with that name is a ride, and stop.",
    );
    expect(byName).toContain(
      "After 5 calls without one, say that none of my last 100 activities with that name is a ride, and stop.",
    );
    expect(byName).not.toContain("none of my last 200 activities");
    // a blank argument is no name: the latest ride, never a search for ""
    const latest = await render("ride-review", { activity: " \u2003\n" });
    expect(latest).toContain(
      "Call `listActivities` and take the most recent ride (`sport` = `cycling`).",
    );
    expect(latest).not.toContain('`names` = [""]');
    // digits inside a name are a name, not an id
    expect(await render("ride-review", { activity: "Loop 2" })).toContain('`names` = ["Loop 2"]');
  });

  it("ride-review shows no indoor ascent and stops on an activity that is not a ride", async () => {
    const text = (await render("ride-review")).replace(/\s+/g, " ");
    expect(text).toContain(
      'An indoor ride (type `indoor_cycling` or `virtual_ride`) has no real ascent: show its `ascentM`, also in the laps, and its ascent per hour as "n/a".',
    );
    expect(text).toContain(
      "the training effect (`aerobicTE`, `anaerobicTE` and its label `teLabel`) and the `trainingLoad`.",
    );
    expect(text).toContain(
      "When the summary row has no `sport`, or its `sport` is not `cycling`, say that the activity is not a ride, and stop.",
    );
  });

  it("ride-review quotes the numbers of the listActivities row and asks for no division", async () => {
    const text = (await render("ride-review")).replace(/\s+/g, " ");
    expect(text).toContain(
      "the speed `kmh` (the row's `pace` is for foot sports, do not quote it), ascent `ascentM`, the ascent per hour `ascentMPerHour`, average and max HR,",
    );
    expect(text).toContain(
      '- **Effort**: `easyZonePct` (the share of the zone time in Z1-2) and `hardZonePct` (Z4-5). Without them, write "n/a".',
    );
    expect(text).toContain(
      "- **Same route**: the earlier rides of step 3, at most the 5 most recent: date, `km`, `kmh`, `ascentMPerHour`, average HR, and `grit` and `flow` for a mountain-bike ride.",
    );
    expect(text).toContain("Every number comes from a tool result. **Never invent or estimate");
    expect(text).not.toContain("your own division");
  });

  describe("swim-readiness", () => {
    it("checks one event from the digest, with no prediction", async () => {
      const text = (await check("")).replace(/\s+/g, " ");
      expect(text).toContain("Event: 1.9 km on 2026-08-01.");
      expect(text).toContain("Call `writeDashboard` with `preview` = true and `weeks` = 12.");
      expect(text).not.toContain("listActivities");
      expect(text).toContain("`swims.weekly`");
      expect(text).toContain("`swims.poolTrend`");
      expect(text).toContain("Pool and open water in two separate tables");
      expect(text).toContain("Give no predicted time");
      expect(text).toContain("**Never invent or estimate a missing value**");
      expect(text).not.toContain("is missing");
      // weeks = 12 covers the 12 whole weeks and this week so far
      expect(text).toContain(
        'When the digest has no `swims`, say that the 12 weeks and this week have no swim, and show each swim value below as "n/a".',
      );
      expect(text).toContain("say how many of these weeks have a swim");
      expect(text).toContain(
        '- **Training block**: a table of the swims and km of each week (`swims.weekly`): the 12 whole weeks and this week so far. `null` km is "n/a": no swim of that week has a distance. Leave out the weeks that are not in `swims.weekly`, and say how many of these weeks have a swim.',
      );
      expect(text).not.toContain("first compared date");
      expect(text).toContain(
        'For the pool, `swims.poolTrend`: the pace and strokes per length of the last `comparedSwims` swims against as many before them, in one pool length (`poolLengthM`). `swims` is the number of swims of that pool length since `from`, the date of the first of them; `left` is the other swims (open water, another pool length, or no strokes). A `null` comparison is "n/a": too few swims, or too close together.',
      );
      expect(text.includes("{{")).toBe(false);
    });

    it("follows the sports and exclude settings of the page", async () => {
      const text = (await check("")).replace(/\s+/g, " ");
      const stop =
        "When `settings.sports` is there and lacks `swimming`, say that the dashboard leaves out swimming, which this check needs, and stop.";
      expect(text).toContain(stop);
      expect(text.indexOf(stop)).toBeLessThan(text.indexOf("When the digest has no `swims`"));
      const load = text.slice(
        text.indexOf("- **Load and recovery**"),
        text.indexOf("- **Verdict**"),
      );
      expect(load).toContain(
        "When `settings.sports` is there, say that the load counts only the sports that the page keeps.",
      );
      expect(load).toContain(
        "When `settings.exclude` has `recovery`, leave out the HRV and sleep.",
      );
      expect(text).toContain(
        "Apart from that, do not mention the data or the sports that the `settings` of the reply exclude, also where a rule above names a missing value. Do not create or change a dashboard.",
      );
    });

    it("computes CSS from the two test times, in either order", async () => {
      for (const tests of ["3:10 6:40", "6:40 3:10"]) {
        const text = await check(tests);
        expect(text).toContain("My test times are 3:10 for 200 m and 6:40 for 400 m.");
        expect(text).toContain("= 1:45/100 m.");
      }
    });

    it.each([
      ["no time", "", "I gave no test times"],
      ["one time", "3:10", "I gave 3:10, not 2 test times"],
      ["three times", "3:10 6:40 3:20", "I gave 3:10, 6:40, 3:20, not 2 test times"],
      ["a 400 m at twice the 200 m", "3:20 6:40", "the test is not valid"],
      ["two equal times", "6:40 6:40", "the test is not valid"],
      ["a time of zero", "0:00 6:40", "the test is not valid"],
      ["a 400 m under twice the 200 m", "3:30 6:40", "the test is not valid"],
    ])("gives no CSS with %s", async (_why, tests, line) => {
      const text = await check(tests);
      expect(text).toContain(line);
      expect(text).toContain('"n/a"');
      expect(text).not.toContain("CSS = (400 m time");
    });

    it.each(["3:10, 6:40", "3:10,6:40"])("reads the test times %s", async (tests) => {
      const text = await check(tests);
      expect(text).toContain("Event: 1.9 km on 2026-08-01.");
      expect(text).toContain("= 1:45/100 m.");
    });

    it("keeps a decimal comma in the distance, and a time that is no time in the event", async () => {
      const text = await render("swim-readiness", {
        date: "2026-08-01",
        distance: "1,9 km",
        tests: "3:75",
      });
      expect(text).toContain("Event: 1,9 km 3:75 on 2026-08-01.");
      expect(text).toContain("I gave no test times");
    });

    it("reads the date and the times by their shape from any slot", async () => {
      // "/mcp__garmin-personal__swim-readiness 1.9 km 2026-08-01 3:10 6:40" fills the slots in order
      const text = await render("swim-readiness", {
        date: "1.9",
        distance: "km",
        tests: "2026-08-01 3:10 6:40",
      });
      expect(text).toContain("Event: 1.9 km on 2026-08-01.");
      expect(text).toContain("= 1:45/100 m.");
    });

    it("asks for a missing date or distance", async () => {
      const noDate = await render("swim-readiness", { distance: "3.8 km" });
      expect(noDate).toContain("Event: 3.8 km on a date not given.");
      expect(noDate).toContain("The event date or distance is missing: ask me for it");
      expect(await render("swim-readiness", { date: "2026-08-01" })).toContain(
        "Event: distance not given on 2026-08-01.",
      );
    });

    it("keeps an event distance with a dollar pattern or a marker as typed", async () => {
      const text = await render("swim-readiness", {
        date: "2026-08-01",
        distance: "$'1k {{today}}",
      });
      expect(text).toContain("Event: $'1k {{today}} on 2026-08-01.");
    });
  });

  it("keeps a race distance with a dollar pattern or a marker as typed", async () => {
    const text = await render("race-readiness", {
      date: "2026-12-06",
      distance: "$'10k {{today}}",
    });
    expect(text).toContain("Race: $'10k {{today}} on 2026-12-06.");
  });

  it("the review prompts page past newer activities of another sport only when searching by name", async () => {
    for (const name of ["run-review", "strength-review", "swim-review", "ride-review"]) {
      expect(await render(name, { activity: "Morning" }), name).not.toContain(
        "last 200 activities",
      );
      for (const activity of ["123", ""]) {
        expect(await render(name, { activity }), `${name} ${activity}`).not.toContain(
          "the list has 20 rows",
        );
      }
    }
  });
});

/** A cache row as summarize writes it. */
const row = (name: unknown, start: unknown, sport: unknown = "running", type = "running") => ({
  name,
  start,
  sport,
  type,
});

/** The whitespace-normalized block-review text from `from` up to `to` (the end without `to`). */
const blockPart = async (from: string, to?: string) => {
  const text = (await render("block-review")).replace(/\s+/g, " ");
  return text.slice(text.indexOf(from), to === undefined ? undefined : text.indexOf(to));
};

describe("block-review", () => {
  it("lists one optional weeks argument and names what the block review gives", async () => {
    const { prompts } = await client.listPrompts();
    const p = prompts.find((x) => x.name === "block-review");
    expect(p?.arguments).toEqual([
      {
        name: "weeks",
        description: "Number of whole weeks in the block, 4 to 12, default 8",
        required: false,
      },
    ]);
    expect(p?.description).toBe(
      "Review the last 4 to 12 weeks as one block: load, monotony, intensity and aerobic efficiency",
    );
    expect(p?.description?.length).toBeLessThanOrEqual(100);
  });

  it.each([
    ["", 8],
    ["abc", 8],
    ["6.5", 8],
    ["3", 4],
    ["4", 4],
    ["-2", 4],
    ["8", 8],
    [" 5 ", 5],
    ["12", 12],
    ["13", 12],
  ])("reads weeks %j as a block of %i weeks in step 1", async (weeks, n) => {
    const text = (await render("block-review", { weeks })).replace(/\s+/g, " ");
    expect(text.slice(text.indexOf("1. Call"), text.indexOf("`digest.weekly` has"))).toBe(
      `1. Call \`writeDashboard\` with \`preview\` = true and \`weeks\` = ${n}. It writes no page file and returns the \`digest\`. Do not call \`getDashboardData\`: its whole result is too large for this check. `,
    );
  });

  it.each([
    // the Monday, Wednesday and Sunday of one week give the same block
    ["2026-10-26", "", 8, "2026-08-31", "2026-10-19"],
    ["2026-10-28", "", 8, "2026-08-31", "2026-10-19"],
    ["2026-11-01", "", 8, "2026-08-31", "2026-10-19"],
    ["2026-10-28", "4", 4, "2026-09-28", "2026-10-19"],
    ["2026-01-05", "12", 12, "2025-10-13", "2025-12-29"],
  ])(
    "on %s with weeks %j gives the %i weeks from %s to %s",
    async (today, weeks, n, first, last) => {
      const [y, m, d] = today.split("-").map(Number);
      vi.setSystemTime(new Date(y, m - 1, d, 12));
      const text = (await render("block-review", { weeks })).replace(/\s+/g, " ");
      expect(text.slice(0, text.indexOf("1. Call"))).toBe(
        `Review my last ${n} whole training weeks as one block, as a coach. Use the tools of the \`garmin-personal\` MCP server. Today is ${today}. The block starts on Monday \`${first}\`, and its last week starts on Monday \`${last}\`. `,
      );
    },
  );

  it("keeps the week in progress and the weeks before the data out of the block", async () => {
    expect(await blockPart("`digest.weekly` has", "- **The block**")).toBe(
      '`digest.weekly` has one row for each week, keyed by its Monday. The block is the rows from `2026-08-31` to `2026-10-19`. The week in progress is not in the block: do not use its row. A Monday of the block from `digest.period.start` on without a row had no sessions: show it with 0 sessions, not as "n/a". A Monday before `digest.period.start` has no data: leave it out, say how many whole weeks the block has, and go on with those. With fewer than 4 whole weeks, say so and stop. Then answer in chat, in this order, short: ',
    );
  });

  it("tables each week of the block with its load, ramp, monotony, strain and shares", async () => {
    expect(await blockPart("- **The block**", "- **Load**")).toBe(
      '- **The block**: a table with one row for each week of the block, oldest first: sessions, hours, km, load, the load ramp (`rampPct`), `monotony`, `strain`, and the easy and hard share in % of runs (`runEasyPct`, `runHardPct`) and of rides (`rideEasyPct`, `rideHardPct`). A null value is "n/a". When `runEasyPct` or `rideEasyPct` is missing or null in every row of the block, leave out the columns of that sport and say so in one line. When `estimatedLoads` is more than 0, say that some loads of that week are estimates from heart rate. When `unlikelyTimes` is more than 0, say how many sessions the totals leave out because no one did them. ',
    );
  });

  it("names the weeks the page flags and the strain at both ends", async () => {
    expect(await blockPart("- **Load**", "- **Intensity**")).toBe(
      '- **Load**: the weeks with a `rampPct` above 10 and the weeks with a `monotony` above 2: these are the page\'s flags. Without such a week, write "none". Then the `strain` of the first and the last week of the block, as given. A low `monotony` in a week with 1 or 2 sessions does not make it a good week: say that the week has few sessions. ',
    );
  });

  it("compares the easy and hard share of the first and last week by sport", async () => {
    expect(await blockPart("- **Intensity**", "- **Aerobic**")).toBe(
      "- **Intensity**: the easy and hard share of the first and the last week of the block, runs and rides apart. When `runIntensityApproximate` is true, say that some runs count in the zone of their average HR. When `rideIntensityApproximate` is true, say the same of the rides. ",
    );
  });

  it("gives the aerobic efficiency of the whole weeks with the reason of each n/a", async () => {
    expect(await blockPart("- **Aerobic**", "- **Coach note**")).toBe(
      '- **Aerobic**: from `blockEfficiency`. For runs (`blockEfficiency.runs`): the metres per heartbeat of the runs below zone 4, `last` against `first`, over `comparedWeeks` weeks at each end of the block, and the change in % (`changePct`). For rides (`blockEfficiency.rides`): the normalized power per heartbeat of the rides below zone 4, in W per bpm, in the same way. A higher value is more for each heartbeat. Say that this counts the whole weeks of the block only, and that the aerobic efficiency tile of the page also counts this week. A null `first` or `last` is "n/a". A null `changePct` is "n/a (F and L sessions at the two ends; the change needs 3 at each end)", where F and L are `firstRuns` and `lastRuns`, or `firstRides` and `lastRides`: give the numbers, and say that a longer block has more sessions. A `ridesWithPower` of 0 is "n/a (no ride with power: the ride trend needs a power meter)" for all the ride values. When only one of `runs` and `rides` is there, the other sport has no session in the page period: write "n/a (no runs)" or "n/a (no rides)". Without `blockEfficiency`: when a row of the block has the key `runEasyPct` or `rideEasyPct`, also with a null value, the page has no HR zones: write "n/a (no HR zones)" for both. Else write "n/a" for both. ',
    );
  });

  it("ends with a coach note from these numbers and the rules on missing and excluded data", async () => {
    expect(await blockPart("- **Coach note**")).toBe(
      '- **Coach note**: 2 or 3 sentences: what the block built, and what the next block changes. Base each sentence on a number above. Every number comes from the tool result. **Never invent or estimate a missing value**: a missing value or a failed call shows as "n/a". If a call fails, say which one and why in one line. Do not mention the data or the sports that the `settings` of the reply exclude, also where a rule above names a missing value. Do not create or change a dashboard. ',
    );
  });

  it("fills every marker and keeps each template line at 100 characters or fewer", async () => {
    expect((await render("block-review")).includes("{{")).toBe(false);
    for (const line of template("block-review").split("\n")) {
      expect(line.length).toBeLessThanOrEqual(100);
    }
  });
});
/** The year-review text, whitespace-normalized, with one line for each part of the answer. */
const yearText = async (args: Record<string, string> = {}) =>
  (await render("year-review", args))
    .replace(/\s+/g, " ")
    .replaceAll(" - **", "\n- **")
    .replace(" Every number", "\nEvery number");

/** The year-review text before its answer rules. */
const yearStep = async (args: Record<string, string>) => {
  const text = await yearText(args);
  return text.slice(0, text.indexOf(" It reads a local cache."));
};

/** Noon of a yyyy-MM-dd day in the local time zone. */
const setToday = (today: string) => {
  const [y, m, d] = today.split("-").map(Number);
  vi.setSystemTime(new Date(y, m - 1, d, 12));
};

/** The HRV and resting HR part of the answer. */
const hrvPart = async () => {
  const text = await yearText();
  const from = text.indexOf("- **HRV and resting HR**");
  return text.slice(from, text.indexOf("\nEvery number"));
};

describe("year-review", () => {
  it("lists the optional year and path and names what the year review gives", async () => {
    const { prompts } = await client.listPrompts();
    const p = prompts.find((x) => x.name === "year-review");
    expect(p?.arguments).toEqual([
      {
        name: "year",
        description:
          "Calendar year, 2000 to this year; default this year (the year before until 14 January)",
        required: false,
      },
      {
        name: "path",
        description:
          "The dashboard file, e.g. garmin-dashboard-coach.html; empty = the default page",
        required: false,
      },
    ]);
    expect(p?.description).toBe(
      "Review a calendar year: totals, sports, months, best block, streaks, records, HRV and resting HR",
    );
    expect(p?.description?.length).toBeLessThanOrEqual(100);
    const reply = await client.getPrompt({ name: "year-review", arguments: {} });
    expect(reply.description).toBe(p?.description);
  });

  it("gives the whole text for the default year", async () => {
    expect(await yearText({ year: "" })).toBe(
      [
        "Give me my year in review for 2026. Use the tools of the `garmin-personal` MCP server. Today is 2026-10-28. 1. Call `getYearReview` with `year` = 2026. When I name a dashboard page, also give it as `path`: its sports and its excluded data apply. It reads a local cache. When days are missing, it can ask me in a form before it fetches them. Call no other tool, also not for a missing day. If the call fails, say why in one line. If it refuses the `path`, also say which `path` you sent, that text that is not a year is read as the page, and what this command takes: a year, the `.html` file of a dashboard page, or both. Then ask me to correct it and stop: until I do, do not call it again without the `path` or with another `path`. The reply has `year`, `fill`, `lastDayOpen` and `settings`. A field below without one of these names before it is a field of `year`. Then answer in chat, in this order, short:",
        '- **The year**: the first line. When `coverage.complete` is true, name `year.year` and its days, `from` to `to`. Else name `year.year`, say that the recap covers the days from `coverage.activities.from` to `coverage.activities.to` only, and write "n/a (not in the cache)" for each range of `coverage.missing`. When `coverage.activities` is null, say instead that the cache has no day of this year, and write only the parts Missing days and HRV and resting HR: a 0 in the other parts is not a known value.',
        '- **Missing days**: one line from `fill.asked`. `notNeeded`: no line. `yes`: the activity list was fetched, with `fill.garminCalls` requests. With a `fill.error`, say instead that the fetch failed, that no activities were saved, and give the `fill.error`. `no`: "nothing was fetched (you said no)". `unasked`, for each range of `coverage.missing`: "n/a from A to B: the assistant cannot show the confirm form, so nothing was fetched". `tooLarge`, for each range: "n/a from A to B: the fetch needs about N requests, which is too many, so nothing was fetched", where N is `fill.estimate`. With `tooLarge`, when `year.year` is before the year of today, also tell me to review a newer year first, then this one, and that this works only when the assistant can show the confirm form. Offer no other way to fetch these days.',
        "- **Last day**: only when `lastDayOpen` is true, and `fill.asked` is not `yes` or there is a `fill.error`. Say that `coverage.activities.to`, the last day in the cache, can lack a session that came to Garmin after the last update of the cache. When `fill.asked` is `notNeeded` and the year is the year of today, also say that a dashboard update adds it.",
        "- **Totals**: from `totals`: the sessions (`activities`), `activeDays`, `km`, `hours`, `ascentM` in metres, `calories` and `load`. When `estimatedLoads` is more than 0, say how many of the loads are estimates from heart rate. When `unlikelyTimes` is more than 0, say how many sessions the recap leaves out because no one did them (a run slower than 20:00/km, or over 12 h at under 1 km/h, unless Garmin gives a load for its moving time; strength and racket sports count their total time): they count in no total.",
        "- **Sports**: a table of `sports` in the given order: `sport`, `sessions`, `km`, `hours` and `load`. Then `topSport`, the sport with the most hours. When `hours` is null in each row, it is the sport with the most sessions: say so.",
        '- **Months**: a table of `months`: `month`, `sessions`, `activeDays`, `km`, `hours` and `load`. A month with `covered` = "none" is "n/a (not in the cache)" in each column. With "part", say that the month counts only its `days` days in the cache.',
        '- **Highlights**: `biggestMonth`, `biggestWeek` (its `monday`) and `bestBlock` (the best 4 weeks in a row: `from`, `to`, `sessions` and `value`). When `measure` is "load", they compare the load. When it is "hours", no session has a load: say it, and that they compare the hours. The weeks go from Monday to Sunday. A week counts only when all its 7 days are in the year and in the cache. Then `mostConsistentMonth`: `activeDays` of its `days` days, `sharePct` %. A month needs 14 days in the cache for this.',
        "- **Streaks**: `streaks.days`, the most days in a row with a session, and `streaks.weeks`, the most weeks in a row with a session: the `length`, `from` and `to` of each. A day that is not in the cache ends a streak.",
        "- **Sessions**: `longest` (`hours` and `km`) and `biggest` (`load`), each with its `date`, its `sport`, and its `name` when it has one. When `estimate` is true, say that this load is an estimate from heart rate.",
        '- **Records**: from `records`, for each distance the runs that set a new best, in the given order: `date`, `time`, and the time that it beat (`previous`). A null `previous` is "first of the year". Say that these are the bests of the year in the cache, not all-time records. When `settings.sports` is a list without "running", leave this part out. Else an empty `records` is "n/a (no best effort)".',
        "- **Rhythm**: from `rhythm`: the sessions of each weekday (`weekdays`, Monday first) and the top one (`topWeekday`, where 0 is Monday), and the sessions of each part of the day (`timeOfDay`: night 22:00-4:59, morning 5:00-11:59, afternoon 12:00-17:59, evening 18:00-21:59) and the top one (`topTimeOfDay`).",
        '- **HRV and resting HR**: one table by month: the `mean` of `hrv` in ms with its `nights`, and the `mean` of `rhr` in bpm with its `days`. A null `mean` is "n/a (N nights; a mean needs 7)" or "n/a (N days; a mean needs 7)": give the number. A month without a row is "n/a". When `settings.exclude` has "recovery", leave this part out. Else a missing `hrv` or `rhr` is "n/a (not in the cache)". When a month before the month of today has no row for `hrv` or `rhr`, add one line: the review does not fetch it, and the cache has no value for it. When one of these months ends on or after 2025-10-27, offer also: I can ask for the dashboard data of 52 weeks with `recoveryHistory`, then for this review again. That reaches back to 2025-10-27, adds only what the watch records, and can need many Garmin requests. If I did this already, Garmin has no more. Do not call it now. For a month that ends before 2025-10-27, offer no way.',
        'Every number comes from the tool result: do not compute one. **Never invent or estimate a missing value**: a null or missing value shows as "n/a", never as 0. Do not mention the data or the sports that the `settings` of the reply exclude, also when this chat holds them, and also where a rule above names a missing value. Do not create or change a dashboard. ',
      ].join("\n"),
    );
  });

  it.each([
    ["2026-10-28", "", 2026],
    ["2026-10-28", " ", 2026],
    ["2026-10-28", "2024", 2024],
    ["2026-10-28", "\u00a02024 ", 2024],
    ["2026-10-28", "+2024", 2024],
    ["2026-10-28", "1999", 2000],
    ["2026-10-28", "2000", 2000],
    ["2026-10-28", "-2024", 2000],
    ["2026-10-28", "2026", 2026],
    ["2026-10-28", "2027", 2026],
    ["2026-10-28", "99999999999999999999", 2026],
    // the default is the year before until 14 January, but a year in the argument stays
    ["2027-01-01", "", 2026],
    ["2027-01-14", "", 2026],
    ["2027-01-14", "2027", 2027],
    ["2027-01-14", "2028", 2027],
    ["2027-01-15", "", 2027],
    ["2027-12-31", "", 2027],
  ])("on %s reads year %j as %i", async (today, year, n) => {
    setToday(today);
    expect(await yearStep({ year })).toBe(
      `Give me my year in review for ${n}. Use the tools of the \`garmin-personal\` MCP server. Today is ${today}. 1. Call \`getYearReview\` with \`year\` = ${n}. When I name a dashboard page, also give it as \`path\`: its sports and its excluded data apply.`,
    );
  });

  it("takes the default year without an argument", async () => {
    expect(await yearStep({})).toContain("1. Call `getYearReview` with `year` = 2026. When I");
  });

  it.each([
    // the slots in order
    ["2025", "garmin-dashboard-coach.html", 2025, "garmin-dashboard-coach.html"],
    ["2025", " Coach.HTML ", 2025, "Coach.HTML"],
    ["", "coach.html", 2026, "coach.html"],
    ["1999", "coach.html", 2000, "coach.html"],
    // a page alone, or before the year
    ["garmin-dashboard-coach.html", "", 2026, "garmin-dashboard-coach.html"],
    [" Coach.HTML ", "", 2026, "Coach.HTML"],
    ["Coach.HTML", " +2025 ", 2025, "Coach.HTML"],
    ["coach.html ", "2025", 2025, "coach.html"],
    ["coach.html", "1999", 2000, "coach.html"],
    ["coach.html", "-2025", 2000, "coach.html"],
    ["coach.html", "2027", 2026, "coach.html"],
    // text that is no year is a page, so the tool refuses it and no page is dropped
    ["coach", "", 2026, "coach"],
    ["coach", "2025", 2025, "coach"],
    ["x2025", "", 2026, "x2025"],
    ["2025x", "", 2026, "2025x"],
    ["2025.5", "", 2026, "2025.5"],
    ["+", "", 2026, "+"],
    ["2025 coach.html", "", 2026, "2025 coach.html"],
    ["2025", "coach", 2025, "coach"],
    // two words are one name
    ["my", "coach.html", 2026, "my coach.html"],
    ["a.html ", " b.html", 2026, "a.html b.html"],
    ["a.html", "2025.5", 2026, "a.html 2025.5"],
    ["a.html", "v2025", 2026, "a.html v2025"],
    ["a.html", "20 25", 2026, "a.html 20 25"],
    // a number in the path is a year only after a page
    ["2025", "2024", 2025, "2024"],
    ["", "2024", 2026, "2024"],
    [" ", "2024", 2026, "2024"],
  ])("with year %j and path %j reviews %i with the page %j", async (year, path, n, page) => {
    expect(await yearStep({ year, path })).toContain(
      `1. Call \`getYearReview\` with \`year\` = ${n} and \`path\` = "${page}". When I name`,
    );
  });

  it.each<Record<string, string>>([
    { year: "2025", path: "" },
    { year: "2025", path: " " },
    { year: "2025" },
  ])("gives no path for %j", async (args) => {
    expect(await yearStep(args)).toContain(
      "1. Call `getYearReview` with `year` = 2025. When I name",
    );
  });

  it.each([
    ["2026-10-28", "2026"],
    ["2027-01-15", "2026"],
    ["2027-06-01", "2020"],
  ])("on %s with year %s leaves the last day to the reply", async (today, year) => {
    setToday(today);
    expect(await yearText({ year })).toContain(
      "- **Last day**: only when `lastDayOpen` is true, and `fill.asked` is not `yes` or there is a `fill.error`.",
    );
  });

  it("gives no way to fetch the year but the tool, and changes no page", async () => {
    const text = await yearText();
    for (const tool of ["getDashboardData", "writeDashboard", "garminGet", "listActivities"])
      expect(text).not.toContain(tool);
    expect(text).not.toMatch(/\b(?!52 weeks)\d+[- ]weeks?\b(?! in a row)/);
    expect(text).toContain("Do not create or change a dashboard.");
  });

  describe("the hint for a missing HRV and resting HR", () => {
    it("keeps each rule that was there", async () => {
      const part = await hrvPart();
      expect(part).toContain('A month without a row is "n/a".');
      expect(part).toContain('When `settings.exclude` has "recovery", leave this part out.');
      expect(part).toContain('Else a missing `hrv` or `rhr` is "n/a (not in the cache)".');
    });

    it("always says that the review does not fetch a missing month, and that the cache has none", async () => {
      expect(await hrvPart()).toContain(
        "When a month before the month of today has no row for `hrv` or `rhr`, add one line: the review does not fetch it, and the cache has no value for it.",
      );
    });

    it("does not read the coverage, which can be null or early while months are missing", async () => {
      expect(await hrvPart()).not.toMatch(/coverage\.(hrv|rhr)/);
    });

    it.each([
      ["2026-10-28", "2025-10-27"],
      ["2026-12-17", "2025-12-15"],
      ["2027-01-12", "2026-01-12"],
      ["2026-06-10", "2025-06-09"],
    ])("on %s the first day that 52 weeks reach is %s", async (today, reach) => {
      setToday(today);
      const part = await hrvPart();
      expect(part).toContain(`When one of these months ends on or after ${reach}, offer also:`);
      expect(part).toContain(`That reaches back to ${reach},`);
      expect(part).toContain(`For a month that ends before ${reach}, offer no way.`);
    });

    it("gives the reach for the review of the year before, in December and in January", async () => {
      // 2025: January to November end before 2025-12-15; only December is in reach
      setToday("2026-12-17");
      expect(await yearText({ year: "2025" })).toContain("on or after 2025-12-15");
      // 2026 in January: the months of 2026 are in reach from 2026-01-12
      setToday("2027-01-12");
      expect(await yearText({ year: "2026" })).toContain("on or after 2026-01-12");
    });

    it("promises no value, and says that Garmin has no more after a first try", async () => {
      const part = await hrvPart();
      expect(part).toContain(
        "adds only what the watch records, and can need many Garmin requests.",
      );
      expect(part).toContain("If I did this already, Garmin has no more.");
      expect(part).toContain(
        "I can ask for the dashboard data of 52 weeks with `recoveryHistory`, then for this review again.",
      );
    });

    it("does not call a tool, and the rule of the other tools stays", async () => {
      const text = await yearText();
      expect(text).toContain("Do not call it now.");
      expect(text).toContain("Call no other tool, also not for a missing day.");
      expect(text).not.toContain("getDashboardData");
      expect(text).toContain("Do not create or change a dashboard.");
    });

    it("stays short: the bullet has at most 1500 characters", async () => {
      expect((await hrvPart()).length).toBeLessThanOrEqual(1500);
    });
  });

  it("fills every marker and keeps each template line at 100 characters or fewer", async () => {
    expect((await render("year-review")).includes("{{")).toBe(false);
    for (const line of template("year-review").split("\n")) {
      expect(line.length).toBeLessThanOrEqual(100);
    }
  });
});

/** The start of a row `n` days after 1 Jan 2025. */
const day = (n: number) => `${addDays("2025-01-01", n)} 07:00:00`;
const cacheOf = (...rows: object[]) => ({
  activities: Object.fromEntries(rows.map((r, i) => [String(i), r])),
});

describe("activityNames", () => {
  it("gives the names of one board only", () => {
    const cache = cacheOf(
      row("Park - Easy", "2026-10-20 07:00:00"),
      row("Gravel loop", "2026-10-19 07:00:00", "cycling", "mountain_biking"),
      row("Push day", "2026-10-18 07:00:00", "fitnessEquipment", "strength_training"),
      row("Lake swim", "2026-10-17 07:00:00", "swimming", "open_water_swimming"),
    );
    expect(activityNames(cache, "running", "")).toEqual(["Park - Easy"]);
    expect(activityNames(cache, "cycling", "")).toEqual(["Gravel loop"]);
    expect(activityNames(cache, "strengthTraining", "")).toEqual(["Push day"]);
    expect(activityNames(cache, "swimming", "")).toEqual(["Lake swim"]);
  });

  it("gives the newest first, and a row without a start last", () => {
    const cache = cacheOf(
      row("Old", "2026-01-01 07:00:00"),
      row("No start", undefined),
      row("New", "2026-10-01 07:00:00"),
    );
    expect(activityNames(cache, "running", "")).toEqual(["New", "Old", "No start"]);
  });

  it("gives a repeated name once, in the spelling of its newest row", () => {
    const cache = cacheOf(
      row("long run", "2026-01-01 07:00:00"),
      row("Long Run", "2026-10-01 07:00:00"),
      row("LONG RUN", "2026-05-01 07:00:00"),
    );
    expect(activityNames(cache, "running", "")).toEqual(["Long Run"]);
  });

  it("keeps the names that contain the typed text, case ignored", () => {
    const cache = cacheOf(
      row("Park - 5x1k", "2026-10-03 07:00:00"),
      row("Track - 5X1K", "2026-10-02 07:00:00"),
      row("Long Run", "2026-10-01 07:00:00"),
    );
    expect(activityNames(cache, "running", "5x1")).toEqual(["Park - 5x1k", "Track - 5X1K"]);
    expect(activityNames(cache, "running", "  LONG ")).toEqual(["Long Run"]);
    expect(activityNames(cache, "running", "tempo")).toEqual([]);
    expect(activityNames(cache, "running", "   ")).toHaveLength(3);
  });

  it("reads regex characters in the typed text as plain text", () => {
    const cache = cacheOf(row("Hills (6x)", "2026-10-01 07:00:00"), row("Easy", "2026-09-01"));
    expect(activityNames(cache, "running", "(6")).toEqual(["Hills (6x)"]);
    expect(activityNames(cache, "running", ".*")).toEqual([]);
  });
});

describe("activityNames on bad cache data", () => {
  it("cleans the ends of a name and skips a row whose name is empty or whose fields are not text", () => {
    const cache = cacheOf(
      row(" \u0007Park - Easy\t", "2026-10-05 07:00:00"),
      row("   ", "2026-10-04 07:00:00"),
      row(42, "2026-10-03 07:00:00"),
      { start: "2026-10-02 07:00:00", sport: "running", type: "running" },
      row("Tempo", 20261001),
      row("Hills", "2026-10-01 07:00:00", 3),
    );
    expect(activityNames(cache, "running", "")).toEqual(["Park - Easy"]);
  });

  it("gives no names for a cache of the wrong shape", () => {
    for (const cache of [null, "x", 7, [], {}, { activities: [] }, { activities: "x" }])
      expect(activityNames(cache, "running", ""), JSON.stringify(cache)).toEqual([]);
    expect(activityNames({ activities: { a: 1, b: null, c: [] } }, "running", "")).toEqual([]);
  });

  it("keeps the rows of an older cache that have a sport, and skips rows without one", () => {
    const cache = {
      activitiesSummary: 1,
      activities: {
        a: row("With sport", "2026-10-02 07:00:00"),
        b: { name: "No sport", start: "2026-10-01 07:00:00", type: "running" },
      },
    };
    expect(activityNames(cache, "running", "")).toEqual(["With sport"]);
  });
});

describe("activityNames search window", () => {
  it("takes only the newest activities that listActivities searches by name, of every sport", () => {
    // newest first: NAME_SEARCH - 1 strength rows, then the last run inside the window, then one outside
    const strength = Array.from({ length: NAME_SEARCH - 1 }, (_, i) =>
      row(`Push ${i}`, day(300 - i), "fitnessEquipment", "strength_training"),
    );
    const cache = cacheOf(
      ...strength,
      row("Inside", day(300 - NAME_SEARCH + 1)),
      row("Outside", day(300 - NAME_SEARCH)),
    );
    expect(activityNames(cache, "running", "")).toEqual(["Inside"]);
    expect(activityNames(cache, "strengthTraining", "")).toHaveLength(NAME_SEARCH - 1);
  });

  it("puts a row whose start is not text after the window, so it does not push a name out", () => {
    const strength = Array.from({ length: NAME_SEARCH - 1 }, (_, i) =>
      row(`Push ${i}`, day(300 - i), "fitnessEquipment", "strength_training"),
    );
    const cache = cacheOf(row("Broken", 99_999), ...strength, row("Inside", day(1)));
    expect(activityNames(cache, "running", "")).toEqual(["Inside"]);
  });
});

/** The completion of one prompt argument, from a server on `dataDir`. */
async function complete(dataDir: string, prompt: string, argument: string, value: string) {
  const [clientEnd, serverEnd] = InMemoryTransport.createLinkedPair();
  const server = createServer({ baseUrl: "https://api.test", apiKeyFile: "/none", dataDir });
  const c = new Client({ name: "test", version: "1" });
  await server.connect(serverEnd);
  await c.connect(clientEnd);
  try {
    return {
      completions: c.getServerCapabilities()?.completions,
      ...(
        await c.complete({
          ref: { type: "ref/prompt", name: prompt },
          argument: { name: argument, value },
        })
      ).completion,
    };
  } finally {
    await c.close();
  }
}
/** A data folder with this dashboard cache. */
const folder = (cache: string) => {
  const dir = mkdtempSync(join(tmpdir(), "garmin-complete-"));
  writeFileSync(join(dir, "dashboard-cache.json"), cache);
  return dir;
};

describe("completions", () => {
  const cache = JSON.stringify(
    cacheOf(
      row("Park - 5x1k", "2026-10-06 07:00:00"),
      row("Track - 5x1k", "2026-10-05 07:00:00"),
      row("Long Run", "2026-10-04 07:00:00"),
      row("Push day", "2026-10-03 07:00:00", "training", "strength_training"),
      row("Lake swim", "2026-10-02 07:00:00", "swimming", "open_water_swimming"),
      row("Gravel loop", "2026-10-01 07:00:00", "cycling", "mountain_biking"),
    ),
  );
  let fetchSpy: ReturnType<typeof vi.spyOn>;
  beforeEach(() => {
    fetchSpy = vi.spyOn(globalThis, "fetch");
  });
  afterEach(() => {
    expect(fetchSpy, "a completion makes no Garmin call").not.toHaveBeenCalled();
    fetchSpy.mockRestore();
  });

  it("suggests the run names that contain the typed text, and announces the capability", async () => {
    const answer = await complete(folder(cache), "run-review", "activity", "5x");
    expect(answer.values).toEqual(["Park - 5x1k", "Track - 5x1k"]);
    expect(answer.completions).toEqual({});
  });

  it("suggests the names of each review's own board", async () => {
    const dir = folder(cache);
    expect((await complete(dir, "strength-review", "activity", "")).values).toEqual(["Push day"]);
    expect((await complete(dir, "swim-review", "activity", "")).values).toEqual(["Lake swim"]);
    expect((await complete(dir, "ride-review", "activity", "")).values).toEqual(["Gravel loop"]);
  });

  it("suggests nothing, with no error, without a cache or with an unreadable one", async () => {
    expect((await complete("/none", "run-review", "activity", "")).values).toEqual([]);
    expect((await complete(folder("{not json"), "run-review", "activity", "")).values).toEqual([]);
  });

  it("gives the first 100 of more names and says that there are more", async () => {
    const many = cacheOf(...Array.from({ length: 120 }, (_, i) => row(`Run ${i}`, day(i))));
    const answer = await complete(folder(JSON.stringify(many)), "run-review", "activity", "");
    expect(answer.values).toHaveLength(100);
    expect(answer).toMatchObject({ total: 120, hasMore: true });
  });

  it("suggests nothing for an argument without suggestions", async () => {
    expect((await complete(folder(cache), "race-readiness", "goal", "1")).values).toEqual([]);
  });

  it.each([
    ["", ["5k", "10k", "half", "marathon"]],
    ["  ", ["5k", "10k", "half", "marathon"]],
    ["h", ["half"]],
    ["H", ["half"]],
    ["MAR", ["marathon"]],
    ["1", ["10k"]],
    ["5", ["5k"]],
    ["10k", ["10k"]],
    ["k", []],
    ["21", []],
    ["half marathon", []],
  ])("race-readiness suggests the distances that start with %j", async (typed, values) => {
    expect((await complete("/none", "race-readiness", "distance", typed)).values).toEqual(values);
  });
});
