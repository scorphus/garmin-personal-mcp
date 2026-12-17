import { mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Frame, Page } from "playwright-core";
import { build } from "tsdown";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { CARD_BUILT_IN } from "../../src/card/i18n/built-in";
import { STYLES, type StyleId } from "../../src/card/styles";
import { cardEn } from "../../src/card/i18n/en";
import { BUILT_IN } from "../../src/page/i18n/built-in";
import type { Settings } from "../../src/page/settings";
import { cardPage, type YearCard } from "../../src/year-card";
import { bestsProblems, closePages, launch, open } from "./page";

let browser: Browser;
let host: string;
beforeAll(async () => {
  const outDir = mkdtempSync(join(tmpdir(), "card-host-"));
  await build({
    config: false,
    entry: { host: "test/e2e/mcp-host.ts" },
    format: ["iife"],
    platform: "browser",
    outDir,
    dts: false,
    logLevel: "silent",
    deps: { alwaysBundle: [/.*/], onlyBundle: false },
  });
  host = readFileSync(join(outDir, "host.iife.js"), "utf8");
  browser = await launch();
});
afterEach(() => closePages(browser));
afterAll(async () => {
  await browser?.close();
});

const template = () => readFileSync("dist/year-card.html", "utf8");
const dir = mkdtempSync(join(tmpdir(), "card-e2e-"));
let n = 0;

const MONTHS = Array.from({ length: 12 }, (_, i) => ({
  month: `2025-${String(i + 1).padStart(2, "0")}`,
  covered: "all" as const,
  hours: 10 + i,
}));

/** A synthetic card with data for every slide. */
const full: YearCard = {
  v: 1,
  year: 2025,
  covered: { from: "2025-01-01", to: "2025-12-31" },
  complete: true,
  totals: { sessions: 180, activeDays: 150, km: 1500, hours: 200, ascentM: 12_000 },
  sports: [
    { sport: "running", sessions: 100, km: 1000, hours: 100 },
    { sport: "cycling", sessions: 50, km: 500, hours: 80 },
    { sport: "strengthTraining", sessions: 30, km: null, hours: 20 },
  ],
  months: MONTHS,
  biggestMonth: { month: "2025-12", hours: 21 },
  consistentMonth: { month: "2025-05", activeDays: 20, days: 31 },
  streaks: {
    days: { from: "2025-05-01", to: "2025-05-09", length: 9 },
    weeks: { from: "2025-01-06", to: "2025-06-29", length: 25 },
  },
  longest: { date: "2025-09-14", sport: "cycling", hours: 4.5, seconds: 16_200, km: 120 },
  bests: [
    { distance: "5k", date: "2025-04-01", time: "22:10", beat: "23:05" },
    { distance: "10k", date: "2025-06-01", time: "47:00", beat: null },
  ],
  weekdays: [20, 25, 20, 30, 10, 40, 35],
  topWeekday: 5,
  topTimeOfDay: "morning",
};
/** A card of March to November only. */
const partial: YearCard = {
  ...full,
  complete: false,
  covered: { from: "2025-03-01", to: "2025-11-30" },
  months: MONTHS.map((m, i) => (i < 2 || i === 11 ? { ...m, covered: "none", hours: null } : m)),
  biggestMonth: { month: "2025-11", hours: 20 },
};

const ALL_SLIDES = ["year", "sports", "month", "streak", "longest", "bests", "weekday", "summary"];

/** A card file, filled as the server fills it. */
function cardFile(
  card: YearCard = full,
  settings: Settings = {},
  profile: unknown = {},
  style?: StyleId,
): string {
  const file = join(dir, `card-${++n}.html`);
  writeFileSync(file, cardPage(template(), card, settings, profile, style).page);
  return file;
}

/** Opens a card file; reduced motion by default, so the slides do not move on their own. */
const openCard = (
  file: string,
  options: Parameters<typeof open>[2] = { reducedMotion: "reduce" },
) => open(browser, file, options);

const slides = (page: Page | Frame) =>
  page.$$eval("[data-slide]", (els) => els.map((e) => (e as HTMLElement).dataset.slide));
const shown = (page: Page | Frame) =>
  page.$eval("[data-slide].on", (e) => (e as HTMLElement).dataset.slide);

/** Opens a menu of the controls and picks an entry. */
async function pick(page: Page | Frame, button: string, entry: string): Promise<void> {
  await page.click(`.ctl .${button}`);
  await page.click(`.menu:popover-open ${entry}`);
}

describe("the card page", () => {
  it.each([
    // the reader's saved language counts only when the card offers it
    ["de", "it"],
    ["en", "en"],
    ["auto", "en"],
    ["constructor", "it"],
  ])(
    "opens a card of English and Italian with the saved language %s in %s",
    async (saved, lang) => {
      const file = cardFile(full, { languages: ["en", "it"], language: "it" });
      const { page, errors } = await openCard(file, {
        reducedMotion: "reduce",
        locale: "en-US",
        init: `localStorage.setItem("garmin-lang", ${JSON.stringify(saved)})`,
      });
      expect(await page.evaluate(() => document.documentElement.lang)).toBe(lang);
      expect(errors).toEqual([]);
    },
  );

  it("shows every slide that has data, in order, with the first one shown", async () => {
    const { page, errors } = await openCard(cardFile());
    expect(await slides(page)).toEqual(ALL_SLIDES);
    expect(await shown(page)).toBe("year");
    expect(await page.title()).toBe("My training year");
    expect(await page.innerText("[data-slide=year]")).toContain("2025");
    expect(await page.getAttribute("[data-slide=year]", "aria-label")).toBe("Slide 1 of 8");
    expect(await page.$$eval(".bars i", (els) => els.length)).toBe(8);
    // the hidden slides are hidden from a screen reader too
    expect(await page.getAttribute("[data-slide=sports]", "aria-hidden")).toBe("true");
    expect(errors).toEqual([]);
  });

  it("leaves out the slides without data", async () => {
    const card: YearCard = {
      ...full,
      sports: [{ sport: "walking", sessions: 3, km: 5, hours: 0 }],
      biggestMonth: null,
      longest: null,
      bests: [],
      topWeekday: null,
      streaks: { days: null, weeks: null },
    };
    const { page, errors } = await openCard(cardFile(card));
    expect(await slides(page)).toEqual(["year", "summary"]);
    expect(await page.getAttribute("[data-slide=summary]", "aria-label")).toBe("Slide 2 of 2");
    expect(errors).toEqual([]);
  });

  it("leaves out the weekday slide when the weekdays are not 7", async () => {
    const { page } = await openCard(cardFile({ ...full, weekdays: [1, 2, 3] }));
    expect(await slides(page)).not.toContain("weekday");
  });

  it("shows the day streak when the year has no week streak, without the daily line", async () => {
    const card = { ...full, streaks: { days: full.streaks.days, weeks: null } };
    const { page } = await openCard(cardFile(card));
    const text = await page.$eval("[data-slide=streak]", (e) => e.textContent);
    expect(text).toContain("Days in a row with training");
    expect(text).not.toContain("Longest daily streak");
    expect(text).toContain("Most consistent");
  });

  it("shows the week streak and the longest daily streak when the year has both", async () => {
    const { page } = await openCard(cardFile({ ...full, consistentMonth: null }));
    const text = await page.$eval("[data-slide=streak]", (e) => e.textContent);
    expect(text).toContain("Weeks in a row with training");
    expect(text).toContain("Longest daily streak: 9 days");
    expect(text).not.toContain("Most consistent");
  });

  it("names a best's earlier time, or says it is the first of the year", async () => {
    const { page } = await openCard(cardFile());
    const rows = await page.$$eval("[data-slide=bests] .pr > div", (els) =>
      els.map((e) => e.textContent),
    );
    expect(rows).toEqual(["5 km22:10was 23:05", "10 km47:00first of the year"]);
  });

  // The bests had three columns, and on a phone an h:mm:ss time ran over "first of the year":
  // each language, with all six distances and the longest times and captions, on cards of 232 px
  // (a 320 px phone on the site), 288, 343 and 420 px (the width the video lays a slide out at).
  const ALL_BESTS = ["1k", "mile", "5k", "10k", "half", "marathon"];
  const LANGS = ["en", ...Object.keys(CARD_BUILT_IN)];
  describe.each([
    ["an earlier time", "10:59:59"],
    ["no earlier time", null],
  ])("the bests with %s", (_, beat) => {
    const card: YearCard = {
      ...full,
      bests: ALL_BESTS.map((distance) => ({
        distance,
        date: "2025-04-01",
        time: "10:59:59",
        beat,
      })),
    };
    it.each(LANGS.flatMap((lang) => [264, 320, 375, 460].map((width) => [lang, width] as const)))(
      "keeps each text apart and every row on the card, in %s at %i px",
      async (lang, width) => {
        const { page, errors } = await openCard(cardFile(card, { languages: [lang] }), {
          reducedMotion: "reduce",
          // tall enough that the width sets the card's size
          viewport: { width, height: 900 },
        });
        for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowRight");
        expect(await shown(page)).toBe("bests");
        const problems = await page.$eval("[data-slide=bests]", bestsProblems);
        expect(problems).toEqual([]);
        expect(await page.$$("[data-slide=bests] .pr > div")).toHaveLength(6);
        expect(errors).toEqual([]);
      },
    );
  });

  it("puts the earlier time under the new one, both on the right", async () => {
    const { page } = await openCard(cardFile());
    for (let i = 0; i < 5; i++) await page.keyboard.press("ArrowRight");
    const [name, time, note] = await page.$$eval(
      "[data-slide=bests] .pr > div:first-child > *",
      (els) => els.map((e) => e.getBoundingClientRect().toJSON() as DOMRect),
    );
    expect(note.top).toBeGreaterThanOrEqual(time.bottom - 1);
    expect(Math.abs(note.right - time.right)).toBeLessThan(1);
    expect(name.right).toBeLessThan(time.left);
  });

  it("shows the exact time of the longest session", async () => {
    const { page } = await openCard(cardFile(full));
    expect(await page.$eval("[data-slide=longest] .big", (e) => e.textContent)).toBe("4:30:00");
  });

  it("shows the time of a card of an older version, that has the hours only", async () => {
    const { seconds: _seconds, ...old } = full.longest!;
    const { page } = await openCard(cardFile({ ...full, longest: old }));
    expect(await page.$eval("[data-slide=longest] .big", (e) => e.textContent)).toBe("4:30:00");
  });

  it("shows the seconds, not the rounded hours, when a card has both", async () => {
    const card = { ...full, longest: { ...full.longest!, hours: 1.5, seconds: 5560 } };
    const { page } = await openCard(cardFile(card));
    expect(await page.$eval("[data-slide=longest] .big", (e) => e.textContent)).toBe("1:32:40");
  });

  it("shows a session without distance with its sport only", async () => {
    const card = { ...full, longest: { ...full.longest!, sport: "strengthTraining", km: null } };
    const { page } = await openCard(cardFile(card));
    expect(await page.$eval("[data-slide=longest] .sub", (e) => e.textContent)).toBe("Strength");
  });

  it("shows one slide that says so for a year without sessions", async () => {
    const card: YearCard = {
      ...full,
      totals: { sessions: null, activeDays: null, km: null, hours: null, ascentM: null },
    };
    const { page, errors } = await openCard(cardFile(card));
    expect(await slides(page)).toEqual(["empty"]);
    expect(await page.innerText("[data-slide=empty]")).toContain(
      "No sessions in the days of 2025 that this computer has.",
    );
    expect(errors).toEqual([]);
  });

  it("says which days the card covers, and hatches the months without data", async () => {
    const { page } = await openCard(cardFile(partial));
    expect(await page.$$eval(".cov", (els) => els.map((e) => e.textContent))).toEqual([
      "Mar 1 to Nov 30 only",
      "Mar 1 to Nov 30 only",
    ]);
    expect(await page.$$eval("[data-slide=month] s.none", (els) => els.length)).toBe(3);
    expect(await page.$$eval("[data-slide=month] s.top", (els) => els.length)).toBe(1);
  });

  it("shows no coverage badge on a complete year", async () => {
    const { page } = await openCard(cardFile());
    expect(await page.$(".cov")).toBeNull();
  });

  it("shows the distance in the units of the profile", async () => {
    const { page } = await openCard(cardFile(full, {}, { units: "statute_us" }));
    expect(await page.innerText("[data-slide=year] .grid2")).toContain("mi");
    const metric = await openCard(cardFile(full, {}, { units: "made up" }));
    expect(await metric.page.innerText("[data-slide=year] .grid2")).toContain("km");
  });

  it.each([
    ["no data block", null],
    ["a card of another version", { card: { ...full, v: 2 } }],
    ["a card without its lists", { card: { ...full, bests: undefined } }],
    ["a card without totals", { card: { ...full, totals: null } }],
  ])("shows an error for %s", async (_, data) => {
    let page = cardPage(template(), full, {}, {}).page;
    page = page.replace(/\/\* garmin-data:start \*\/[\s\S]*?\/\* garmin-data:end \*\//, () =>
      ["/* garmin-data:start */", JSON.stringify(data), "/* garmin-data:end */"].join(" "),
    );
    const file = join(dir, `card-${++n}.html`);
    writeFileSync(file, page);
    const opened = await openCard(file);
    expect(await opened.page.innerText(".error")).toBe("The year card could not open.");
    expect(await opened.page.$(".card")).toBeNull();
  });
});

/** The CSS animations of the shown slide's texts, bars and badges, by name. */
const slideAnimations = (page: Page | Frame) =>
  page.$$eval("[data-slide].on *", (els) =>
    [...new Set(els.map((e) => getComputedStyle(e).animationName))].filter(
      (name) => name !== "none",
    ),
  );

describe("moving between the slides", () => {
  it.each(STYLES)(
    "moves no slide text under reduced motion in the %s style, and moves them otherwise",
    async (style) => {
      const { page, errors } = await openCard(cardFile(full, {}, {}, style));
      const badges = () =>
        page.$$eval("[data-slide].on .badge", (els) =>
          els.map((e) => getComputedStyle(e).animationName),
        );
      const still = new Set<string>();
      const moving = new Set<string>();
      const popped: string[] = [];
      for (let i = 0; i < ALL_SLIDES.length; i++) {
        for (const name of await slideAnimations(page)) still.add(name);
        await page.emulateMedia({ reducedMotion: "no-preference" });
        for (const name of await slideAnimations(page)) moving.add(name);
        popped.push(...(await badges()));
        await page.emulateMedia({ reducedMotion: "reduce" });
        await page.keyboard.press("ArrowRight");
      }
      expect([...still]).toEqual([]);
      // the same slides, allowed to move, rise in, grow their bars, and pop their badges as the video does
      expect([...moving].toSorted()).toEqual(["bar", "col", "pop", "rise"]);
      // every slide's badge, seen once each
      expect(popped).toHaveLength(await page.$$eval("[data-slide] .badge", (els) => els.length));
      expect(new Set(popped)).toEqual(new Set(["pop"]));
      expect(errors).toEqual([]);
    },
  );

  it("moves with the arrow keys and stops at both ends", async () => {
    const { page } = await openCard(cardFile());
    await page.keyboard.press("ArrowLeft");
    expect(await shown(page)).toBe("year");
    await page.keyboard.press("ArrowRight");
    expect(await shown(page)).toBe("sports");
    expect(await page.getAttribute("[data-slide=sports]", "aria-hidden")).toBe("false");
    expect(await page.$$eval(".bars i", (els) => els.map((e) => e.className))).toEqual([
      "done",
      "on",
      "",
      "",
      "",
      "",
      "",
      "",
    ]);
    await page.keyboard.press("ArrowLeft");
    expect(await shown(page)).toBe("year");
    for (let i = 0; i < 10; i++) await page.keyboard.press("ArrowRight");
    expect(await shown(page)).toBe("summary");
  });

  it("does not move with a modifier key or while the image window is open", async () => {
    const { page } = await openCard(cardFile());
    await page.keyboard.press("Alt+ArrowRight");
    await page.keyboard.press("Control+ArrowRight");
    await page.keyboard.press("Meta+ArrowRight");
    expect(await shown(page)).toBe("year");
    await pick(page, "image", ".save-square");
    await page.waitForSelector("dialog[open]");
    await page.keyboard.press("ArrowRight");
    expect(await shown(page)).toBe("year");
  });

  it("does not move while a menu has the focus: the keys move between its entries", async () => {
    const { page } = await openCard(cardFile(full, { languages: ["en", "it"] }));
    const focused = () => page.evaluate(() => document.activeElement?.textContent);
    await page.click(".ctl .theme");
    const names = await page.$$eval(".menu:popover-open button", (els) =>
      els.map((e) => e.textContent),
    );
    expect(names.length).toBeGreaterThan(2);
    expect(await focused()).toBe(names[0]);
    await page.keyboard.press("ArrowRight");
    expect(await focused()).toBe(names[1]);
    await page.keyboard.press("ArrowDown");
    expect(await focused()).toBe(names[2]);
    await page.keyboard.press("ArrowLeft");
    await page.keyboard.press("ArrowUp");
    expect(await focused()).toBe(names[0]);
    // round the ends, and Home and End
    await page.keyboard.press("ArrowUp");
    expect(await focused()).toBe(names.at(-1));
    await page.keyboard.press("ArrowDown");
    expect(await focused()).toBe(names[0]);
    await page.keyboard.press("End");
    expect(await focused()).toBe(names.at(-1));
    await page.keyboard.press("Home");
    expect(await focused()).toBe(names[0]);
    // another key does nothing in the menu, and does not reach the slides
    await page.keyboard.press("a");
    expect(await focused()).toBe(names[0]);
    expect(await shown(page)).toBe("year");
    // Escape closes the menu and gives the focus back to its button
    await page.keyboard.press("Escape");
    expect(await page.$(".menu:popover-open")).toBeNull();
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.classList.contains("theme")))
      .toBe(true);
    await expect.poll(() => page.getAttribute(".ctl .theme", "aria-expanded")).toBe("false");
    await page.keyboard.press("ArrowRight");
    expect(await shown(page)).toBe("sports");
  });

  it("moves with a tap on the right or the left part of the card", async () => {
    const { page } = await openCard(cardFile());
    await page.click(".tap .next");
    await page.click(".tap .next");
    expect(await shown(page)).toBe("month");
    await page.click(".tap .prev");
    expect(await shown(page)).toBe("sports");
    expect(await page.getAttribute(".tap .next", "aria-label")).toBe("Next slide");
  });

  it("plays the slides on their own and stops on the last one", async () => {
    const { page } = await openCard(cardFile(), {});
    // a short slide time, read by the next slide's bar: the page's own is 5 s
    await page.$eval(".card", (e) => e.setAttribute("style", "--dur:60ms"));
    await page.keyboard.press("ArrowRight");
    await expect.poll(() => shown(page), { timeout: 5000 }).toBe("summary");
    expect(await page.$$eval(".bars i", (els) => els.at(-1)?.className)).toBe("on");
  });

  it("pauses with the button and with the space bar", async () => {
    const { page } = await openCard(cardFile());
    const label = () =>
      page.$eval(".pause", (e) => [e.ariaLabel, e.getAttribute("title"), e.innerHTML]);
    const [pauseLabel, pauseTitle, pauseIcon] = await label();
    expect([pauseLabel, pauseTitle]).toEqual(["Pause", "Pause"]);
    await page.click(".pause");
    expect(await page.$eval(".card", (e) => e.classList.contains("paused"))).toBe(true);
    const [playLabel, playTitle, playIcon] = await label();
    expect([playLabel, playTitle]).toEqual(["Play", "Play"]);
    expect(playIcon).not.toBe(pauseIcon);
    // the space bar on the page toggles; on the focused button it presses the button only once
    await page.$eval(".pause", (e) => (e as HTMLElement).blur());
    await page.keyboard.press(" ");
    expect(await page.$eval(".card", (e) => e.classList.contains("paused"))).toBe(false);
    expect(await label()).toEqual([pauseLabel, pauseTitle, pauseIcon]);
    await page.focus(".pause");
    await page.keyboard.press(" ");
    expect((await label())[0]).toBe("Play");
  });

  it("pauses while the card is held, without moving to the next slide", async () => {
    const { page } = await openCard(cardFile());
    const box = (await page.$(".card"))!;
    const b = (await box.boundingBox())!;
    await page.mouse.move(b.x + b.width * 0.8, b.y + b.height / 2);
    await page.mouse.down();
    await expect.poll(() => page.$eval(".card", (e) => e.classList.contains("paused"))).toBe(true);
    await page.mouse.up();
    expect(await page.$eval(".card", (e) => e.classList.contains("paused"))).toBe(false);
    expect(await shown(page)).toBe("year");
    // a hold while paused leaves it paused
    await page.click(".pause");
    await page.mouse.move(b.x + b.width * 0.8, b.y + b.height / 2);
    await page.mouse.down();
    await page.waitForTimeout(400);
    await page.mouse.up();
    expect(await page.$eval(".card", (e) => e.classList.contains("paused"))).toBe(true);
    expect(await shown(page)).toBe("year");
  });

  it("takes two quick taps as two taps, not as a hold", async () => {
    const { page } = await openCard(cardFile());
    const b = (await (await page.$(".card"))!.boundingBox())!;
    await page.mouse.move(b.x + b.width * 0.8, b.y + b.height / 2);
    await page.mouse.down();
    await page.mouse.up();
    await page.waitForTimeout(150);
    // the second press is short, but lasts past 300 ms from the first one
    await page.mouse.down();
    await page.waitForTimeout(200);
    await page.mouse.up();
    expect(await shown(page)).toBe("month");
    expect(await page.$eval(".card", (e) => e.classList.contains("paused"))).toBe(false);
  });
});

/** Records the texts that the page draws on a canvas, from now on. */
async function recordDrawn(page: Page): Promise<void> {
  await page.evaluate(() => {
    const w = window as unknown as { drawn: string[]; ground?: string };
    w.drawn = [];
    const rect = CanvasRenderingContext2D.prototype.fillRect;
    CanvasRenderingContext2D.prototype.fillRect = function (...a) {
      w.ground ??= String(this.fillStyle);
      return rect.apply(this, a);
    };
    const fill = CanvasRenderingContext2D.prototype.fillText;
    CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) {
      w.drawn.push(text);
      return fill.call(this, text, ...rest);
    };
  });
}

const drawnTexts = (page: Page) =>
  page.evaluate(() => (window as unknown as { drawn: string[] }).drawn);

/** The size of the image in the open dialog, once it has loaded. */
async function storySize(page: Page): Promise<number[]> {
  await page.waitForFunction(
    () => document.querySelector<HTMLImageElement>("dialog img")?.complete,
  );
  return page.$eval("dialog img", (e) => [
    (e as HTMLImageElement).naturalWidth,
    (e as HTMLImageElement).naturalHeight,
  ]);
}

/** Makes the drawing of an image throw, until `heal`. */
const breakMeasure = (page: Page) =>
  page.evaluate(() => {
    const measure = Range.prototype.getClientRects;
    Range.prototype.getClientRects = () => {
      throw new Error("measure failed");
    };
    (window as unknown as { heal: () => void }).heal = () =>
      (Range.prototype.getClientRects = measure);
  });
const heal = (page: Page) =>
  page.evaluate(() => (window as unknown as { heal: () => void }).heal());

describe("saving the image", () => {
  it.each([
    [".save-story", "story", 1920],
    [".save-square", "square", 1080],
  ])("saves %s as a PNG of 1080 wide, and shows it", async (button, kind, height) => {
    const { page, errors } = await openCard(cardFile());
    expect(await page.getAttribute(".ctl .image", "aria-label")).toBe("Save image");
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      pick(page, "image", button),
    ]);
    expect(download.suggestedFilename()).toBe(`garmin-year-2025-${kind}.png`);
    await page.waitForSelector("dialog[open]");
    await page.waitForFunction(
      () => document.querySelector<HTMLImageElement>("dialog img")?.complete,
    );
    const size = await page.$eval("dialog img", (e) => {
      const img = e as HTMLImageElement;
      return [img.naturalWidth, img.naturalHeight, img.alt];
    });
    expect(size).toEqual([1080, height, "2025 in one card"]);
    expect(await page.innerText("dialog p")).toContain("right-click or long-press");
    await page.click("dialog button");
    expect(await page.$("dialog[open]")).toBeNull();
    expect(errors).toEqual([]);
  });

  it.each([
    [false, ".save-story", ["Mar 1 to Nov 30 only"]],
    [true, ".save-story", []],
    [false, ".save-square", ["Mar 1 to Nov 30 only"]],
    [true, ".save-square", []],
  ])(
    "draws the covered days on the image of a partial year only (complete %s, %s)",
    async (complete, button, want) => {
      const card: YearCard = {
        ...full,
        complete,
        covered: { from: "2025-03-01", to: "2025-11-30" },
      };
      const { page } = await openCard(cardFile(card));
      await recordDrawn(page);
      await Promise.all([page.waitForEvent("download"), pick(page, "image", button)]);
      const drawn = await drawnTexts(page);
      // both sizes draw the summary slide, its coverage badge included
      expect(drawn).toContain("2025 in one card");
      expect(drawn.filter((t) => t.endsWith(" only"))).toEqual(want);
    },
  );

  it("draws the story image in the language chosen on the page", async () => {
    const { page, errors } = await openCard(cardFile(full, { languages: ["en", "it"] }));
    await pick(page, "lang", "[data-id=it]");
    await recordDrawn(page);
    await Promise.all([page.waitForEvent("download"), pick(page, "image", ".save-story")]);
    expect(await drawnTexts(page)).toEqual(
      expect.arrayContaining(["Il 2025 in una scheda", CARD_BUILT_IN.it["card.made"]]),
    );
    expect(errors).toEqual([]);
  });

  const SIZES = [
    ["story", 1920],
    ["square", 1080],
  ] as const;
  const grounds: Record<string, Record<string, string>> = { story: {}, square: {} };
  it.each(SIZES.flatMap(([kind, height]) => STYLES.map((style) => [kind, style, height] as const)))(
    "draws the %s image in the %s style from the last slide",
    async (kind, style, height) => {
      const { page, errors } = await openCard(cardFile());
      await pick(page, "style", `[data-id=${style}]`);
      await recordDrawn(page);
      await Promise.all([page.waitForEvent("download"), pick(page, "image", `.save-${kind}`)]);
      expect(await storySize(page)).toEqual([1080, height]);
      // the foot strip of the slide closes the image: drawn for 1920 px, a square would lose it
      const [foot, strip] = await page.$eval(
        "dialog img",
        (img, h) => {
          const c = document.createElement("canvas");
          c.width = 1080;
          c.height = h;
          const g = c.getContext("2d")!;
          g.drawImage(img as HTMLImageElement, 0, 0);
          const css = getComputedStyle(document.querySelector("[data-slide]")!, "::after");
          return [
            [...g.getImageData(540, h - 4, 1, 1).data].slice(0, 3),
            css.backgroundColor.match(/[\d.]+/g)!.map(Number),
          ];
        },
        height,
      );
      // classic, poster, track and bauhaus paint a strip; the others leave it transparent (alpha 0)
      if (strip[3] !== 0) expect(near(foot, strip), style).toBe(true);
      // the texts of the summary slide, the last one
      expect(await drawnTexts(page)).toEqual(
        expect.arrayContaining(["2025 in one card", cardEn["card.made"]]),
      );
      // every style draws these texts: the first fill, the ground of the slide, tells the styles apart
      grounds[kind][style] = await page.evaluate(
        () => (window as unknown as { ground: string }).ground,
      );
      expect(errors).toEqual([]);
    },
  );

  it.each(SIZES)(
    "paints the ground of the %s image in the style, not in the classic one",
    (kind) => {
      expect(grounds[kind].classic).toBeTruthy();
      const differing = STYLES.filter((s) => grounds[kind][s] !== grounds[kind].classic);
      expect(differing).toEqual(expect.arrayContaining(["poster", "mono", "topo", "bauhaus"]));
    },
  );

  it.each(SIZES)(
    "draws the %s image of a year without sessions in every style",
    async (kind, height) => {
      const card: YearCard = {
        ...full,
        sports: [],
        totals: { sessions: null, activeDays: null, km: null, hours: null, ascentM: null },
      };
      const { page, errors } = await openCard(cardFile(card));
      await recordDrawn(page);
      for (const style of STYLES) {
        await pick(page, "style", `[data-id=${style}]`);
        await page.evaluate(() => ((window as unknown as { drawn: string[] }).drawn = []));
        await Promise.all([page.waitForEvent("download"), pick(page, "image", `.save-${kind}`)]);
        expect(await storySize(page)).toEqual([1080, height]);
        // not a blank canvas: the year and the text of an empty year
        // the long text wraps into several draws
        const drawn = await drawnTexts(page);
        expect(drawn).toContain("2025");
        expect(drawn.join(" ")).toContain(cardEn["card.empty"].replace("{year}", "2025"));
        await page.click("dialog button");
      }
      expect(errors).toEqual([]);
    },
  );

  it.each(["story", "square"])(
    "leaves no off-screen stage behind after saving the %s image",
    async (kind) => {
      const { page, errors } = await openCard(cardFile());
      await Promise.all([page.waitForEvent("download"), pick(page, "image", `.save-${kind}`)]);
      expect(await page.$$eval("body > .card", (e) => e.length)).toBe(0);
      expect(errors).toEqual([]);
    },
  );

  it.each([".save-story", ".save-square"])(
    "says so when %s fails, removes the off-screen stage, and saves on the next try",
    async (button) => {
      const { page, errors } = await openCard(cardFile());
      await breakMeasure(page);
      await pick(page, "image", button);
      // the user hears of it, and the error does not escape the page
      await expect.poll(() => status(page)).toBe(cardEn["card.saveFailed"]);
      expect(await page.$$eval("body > .card", (e) => e.length)).toBe(0);
      // nothing is left half open: no menu, no dialog, not even one with an empty image
      expect(await page.$(".menu:popover-open")).toBeNull();
      expect(await page.$("dialog[open]")).toBeNull();
      expect(await page.getAttribute("dialog img", "src")).toBeNull();
      // the next try saves, and its message goes
      await heal(page);
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        pick(page, "image", button),
      ]);
      expect(download.suggestedFilename()).toMatch(/\.png$/);
      await page.waitForSelector("dialog[open]");
      expect(await status(page)).toBe("");
      expect(errors).toEqual([]);
    },
  );

  it("keeps the video's message when an image saves", async () => {
    const { page, errors } = await openCard(cardFile());
    await page.click(".ctl .video");
    await page.waitForSelector("dialog.vdlg[open]");
    await page.click("dialog.vdlg .close");
    await Promise.all([page.waitForEvent("download"), pick(page, "image", ".save-story")]);
    await page.waitForSelector("dialog[open]");
    expect(await status(page)).toBe(cardEn["card.ready"]);
    expect(errors).toEqual([]);
  });

  it("puts the video's message back when a save works after a failed one", async () => {
    const { page, errors } = await openCard(cardFile());
    await page.click(".ctl .video");
    await page.waitForSelector("dialog.vdlg[open]");
    await page.click("dialog.vdlg .close");
    await breakMeasure(page);
    // two failures: the second does not take the first one's message for the video's
    for (const button of [".save-story", ".save-square"]) {
      await pick(page, "image", button);
      await expect.poll(() => status(page)).toBe(cardEn["card.saveFailed"]);
    }
    await heal(page);
    await Promise.all([page.waitForEvent("download"), pick(page, "image", ".save-story")]);
    await page.waitForSelector("dialog[open]");
    await expect.poll(() => status(page)).toBe(cardEn["card.ready"]);
    expect(errors).toEqual([]);
  });

  it("keeps a newer message of the video when a save works after a failed one", async () => {
    const { page, errors } = await openCard(cardFile(), { reducedMotion: "reduce", init: GATE });
    await page.click(".ctl .video");
    expect(await status(page)).toBe(cardEn["card.making"]);
    await breakMeasure(page);
    await pick(page, "image", ".save-story");
    await expect.poll(() => status(page)).toBe(cardEn["card.saveFailed"]);
    // the video (which measures too) ends over the failure's message: the save after it must not
    // bring back "making"
    await heal(page);
    await release(page);
    await page.waitForSelector("dialog.vdlg[open]");
    await page.click("dialog.vdlg .close");
    expect(await status(page)).toBe(cardEn["card.ready"]);
    await Promise.all([page.waitForEvent("download"), pick(page, "image", ".save-story")]);
    await page.waitForSelector("dialog[open]");
    await expect.poll(() => status(page)).toBe(cardEn["card.ready"]);
    expect(errors).toEqual([]);
  });
});

describe("the menus", () => {
  it("shows the theme and language menus when the page has more than one of each", async () => {
    const { page } = await openCard(cardFile(full, { languages: ["en", "it"] }));
    expect(await page.$$eval(".ctl [aria-haspopup]", (els) => els.map((e) => e.ariaLabel))).toEqual(
      ["Save image", "Share", "Style", "Theme", "Language"],
    );
    const checked = () =>
      page.$$eval(".menu [aria-checked=true]", (els) => els.map((e) => e.textContent));
    await page.click(".ctl .theme");
    expect(await page.getAttribute(".ctl .theme", "aria-expanded")).toBe("true");
    expect(await checked()).toEqual(["Midnight"]);
    await page.click(".menu:popover-open [data-id=paper]");
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("paper");
    expect(await page.evaluate(() => localStorage.getItem("garmin-theme"))).toBe("paper");
    expect(await page.$(".menu:popover-open")).toBeNull();
    await expect.poll(() => page.getAttribute(".ctl .theme", "aria-expanded")).toBe("false");
    expect(await checked()).toEqual(["Paper"]);
    // the menu is made once: the second opening shows the same entries
    await page.click(".ctl .theme");
    expect(await page.$$(".menu")).toHaveLength(1);
    expect(await checked()).toEqual(["Paper"]);
  });

  it("switches the style from its menu, keeps it, and keeps the shown slide", async () => {
    const { page, errors } = await openCard(cardFile());
    expect(await page.evaluate(() => document.documentElement.dataset.style)).toBe("classic");
    await page.keyboard.press("ArrowRight");
    await page.click(".ctl .style");
    expect(
      await page.$$eval(".menu:popover-open button", (b) => b.map((e) => e.textContent)),
    ).toEqual(["Classic", "Poster", "Track", "Mono", "Topo", "Scoreboard", "Bauhaus", "Watch"]);
    await page.click(".menu:popover-open [data-id=scoreboard]");
    expect(await page.evaluate(() => document.documentElement.dataset.style)).toBe("scoreboard");
    expect(await page.evaluate(() => localStorage.getItem("garmin-card-style"))).toBe("scoreboard");
    expect(
      await page.$$eval(".menu [aria-checked=true]", (e) => e.map((x) => x.textContent)),
    ).toEqual(["Scoreboard"]);
    expect(await page.$(".menu:popover-open")).toBeNull();
    expect(await shown(page)).toBe("sports");
    await page.reload();
    expect(await page.evaluate(() => document.documentElement.dataset.style)).toBe("scoreboard");
    expect(errors).toEqual([]);
  });

  it("opens in the style of the card over the saved one, and the menu stays free", async () => {
    const { page, errors } = await openCard(cardFile(full, {}, {}, "topo"), {
      reducedMotion: "reduce",
      init: `localStorage.setItem("garmin-card-style", "mono")`,
    });
    expect(await page.evaluate(() => document.documentElement.dataset.style)).toBe("topo");
    // opening does not store: the saved pick stays
    expect(await page.evaluate(() => localStorage.getItem("garmin-card-style"))).toBe("mono");
    await pick(page, "style", "[data-id=watch]");
    expect(await page.evaluate(() => document.documentElement.dataset.style)).toBe("watch");
    expect(await page.evaluate(() => localStorage.getItem("garmin-card-style"))).toBe("watch");
    expect(errors).toEqual([]);
  });

  it.each([
    ["the saved pick", `localStorage.setItem("garmin-card-style", "mono")`, "mono"],
    ["classic with none saved", "", "classic"],
  ])("falls back to %s when the style of the card is unknown", async (_, init, expected) => {
    const { page, errors } = await openCard(cardFile(full, {}, {}, "podium" as StyleId), {
      reducedMotion: "reduce",
      init,
    });
    expect(await page.evaluate(() => document.documentElement.dataset.style)).toBe(expected);
    expect(errors).toEqual([]);
  });

  it.each([
    ["the saved pick", `localStorage.setItem("garmin-card-style", "mono")`, "mono"],
    ["classic with none saved", "", "classic"],
  ])("falls back to %s when the style of the card is not a string", async (_, init, expected) => {
    for (const style of [5, {}]) {
      const { page, errors } = await openCard(cardFile(full, {}, {}, style as unknown as StyleId), {
        reducedMotion: "reduce",
        init,
      });
      expect(await page.evaluate(() => document.documentElement.dataset.style)).toBe(expected);
      expect(errors).toEqual([]);
    }
  });

  it("opens in the classic style when the stored style is unknown", async () => {
    const { page, errors } = await openCard(cardFile(), {
      reducedMotion: "reduce",
      init: `localStorage.setItem("garmin-card-style", "podium")`,
    });
    expect(await page.evaluate(() => document.documentElement.dataset.style)).toBe("classic");
    expect(errors).toEqual([]);
  });

  it("opens in the classic style and still switches when the storage throws", async () => {
    const { page, errors } = await openCard(cardFile(), {
      reducedMotion: "reduce",
      init: `Object.defineProperty(window, "localStorage", { get() { throw new Error("blocked"); } })`,
    });
    expect(await page.evaluate(() => document.documentElement.dataset.style)).toBe("classic");
    await pick(page, "style", "[data-id=bauhaus]");
    expect(await page.evaluate(() => document.documentElement.dataset.style)).toBe("bauhaus");
    expect(errors).toEqual([]);
  });

  it("shows the style menu with one theme and one language, and the keys move in it", async () => {
    const { page } = await openCard(cardFile(full, { themes: ["paper"], languages: ["it"] }));
    expect(await page.$$(".ctl .style")).toHaveLength(1);
    const focused = () => page.evaluate(() => document.activeElement?.textContent);
    await page.click(".ctl .style");
    expect(await focused()).toBe(CARD_BUILT_IN.it["card.style.classic"]);
    await page.keyboard.press("ArrowUp");
    expect(await focused()).toBe(CARD_BUILT_IN.it["card.style.watch"]);
    await page.keyboard.press("Home");
    await page.keyboard.press("ArrowDown");
    expect(await focused()).toBe(CARD_BUILT_IN.it["card.style.poster"]);
    await page.keyboard.press("End");
    expect(await focused()).toBe(CARD_BUILT_IN.it["card.style.watch"]);
    await page.keyboard.press("Escape");
    await expect
      .poll(() => page.evaluate(() => document.activeElement?.classList.contains("style")))
      .toBe(true);
    expect(await page.getAttribute(".ctl .style", "aria-label")).toBe(
      CARD_BUILT_IN.it["card.style"],
    );
  });

  it("changes the style while the image window is open, without moving a slide", async () => {
    const { page, errors } = await openCard(cardFile());
    await page.keyboard.press("ArrowRight");
    await pick(page, "image", ".save-square");
    await page.waitForSelector("dialog[open]");
    await page.evaluate(() => {
      document.querySelector<HTMLElement>(".ctl .style")?.click();
      document.querySelector<HTMLElement>(".menu [data-id=track]")?.click();
    });
    await page.keyboard.press("ArrowRight");
    expect(await page.evaluate(() => document.documentElement.dataset.style)).toBe("track");
    expect(await shown(page)).toBe("sports");
    expect(errors).toEqual([]);
  });

  it("keeps the shown slide when the language changes", async () => {
    const { page } = await openCard(cardFile(full, { languages: ["en", "it"] }));
    await page.keyboard.press("ArrowRight");
    await pick(page, "lang", "[data-id=it]");
    expect(await page.evaluate(() => document.documentElement.lang)).toBe("it");
    expect(await shown(page)).toBe("sports");
    // the focus stays on the language button of the new controls
    expect(await page.evaluate(() => document.activeElement?.classList.contains("lang"))).toBe(
      true,
    );
    // a card text and a page text, both from the languages block
    expect(await page.getAttribute(".ctl .image", "aria-label")).toBe(
      CARD_BUILT_IN.it["card.image"],
    );
    expect(await page.innerText(".slide.on")).toContain(BUILT_IN.it["type.running"]);
    expect(await page.evaluate(() => localStorage.getItem("garmin-lang"))).toBe("it");
  });

  it("shows no menu with one theme and one language, and drops English when not listed", async () => {
    const { page } = await openCard(cardFile(full, { themes: ["paper"], languages: ["it"] }));
    expect(await page.$$(".ctl :is(.theme, .lang)")).toHaveLength(0);
    expect(await page.evaluate(() => document.documentElement.dataset.theme)).toBe("paper");
    expect(await page.evaluate(() => document.documentElement.lang)).toBe("it");
  });
});

/** The metadata of the video in the video window, once loaded. */
const videoMeta = (page: Page | Frame) =>
  page.$eval(
    "dialog.vdlg[open] video",
    (v: HTMLVideoElement) =>
      new Promise<{ duration: number; width: number; height: number; autoplay: boolean }>(
        (done) => {
          const read = () =>
            done({
              duration: v.duration,
              width: v.videoWidth,
              height: v.videoHeight,
              autoplay: v.autoplay,
            });
          if (v.readyState >= 1) read();
          else v.addEventListener("loadedmetadata", read, { once: true });
        },
      ),
  );

const status = (page: Page | Frame) => page.innerText(".status [role=status]");
const busy = (page: Page | Frame) =>
  page.$$eval(".status :is(progress, .cancel)", (els) =>
    els.map((e) => !(e as HTMLElement).hidden),
  );

/** Waits for the video: it takes about a second, longer than a poll's default. */
const ready = (page: Page | Frame, text = "The video is ready.") =>
  expect.poll(() => status(page), { timeout: 20_000 }).toBe(text);

/** Holds the video until the test calls \`release()\`, to act before it is ready. */
const GATE = `{
  const ok = VideoEncoder.isConfigSupported.bind(VideoEncoder);
  const gate = new Promise((r) => (window.release = r));
  VideoEncoder.isConfigSupported = async (c) => (await gate, ok(c));
}`;
const release = (page: Page | Frame) =>
  page.evaluate(() => (window as unknown as { release: () => void }).release());

/** Holds the end of the video (the encoder's flush) until the test calls \`releaseEnd()\`. */
const END_GATE = `{
  const flush = VideoEncoder.prototype.flush;
  const gate = new Promise((r) => (window.releaseEnd = r));
  VideoEncoder.prototype.flush = async function () {
    await gate;
    await flush.call(this);
  };
  // the video's file is its last step: after it only promise callbacks run
  const B = window.Blob;
  window.videos = 0;
  window.Blob = class extends B {
    constructor(parts, options) {
      super(parts, options);
      if (options?.type?.startsWith("video/")) window.videos++;
    }
  };
}`;
/** Lets a held video end, and waits until its promises have settled. */
async function releaseEnd(page: Page | Frame): Promise<void> {
  await page.evaluate(() => (window as unknown as { releaseEnd: () => void }).releaseEnd());
  await expect
    .poll(() => page.evaluate(() => (window as unknown as { videos: number }).videos))
    .toBe(1);
  // one task later, every promise callback of that end has run
  await page.evaluate(() => new Promise((r) => setTimeout(r)));
}

/** Counts the video encoders made, to see a video made once. */
const COUNT_ENCODERS = `{
  const V = window.VideoEncoder;
  window.encoders = 0;
  window.shut = 0;
  window.VideoEncoder = class extends V {
    constructor(init) { super(init); window.encoders++; }
    close() { window.shut++; return super.close(); }
  };
}`;
const encoders = (page: Page | Frame) =>
  page.evaluate(() => (window as unknown as { encoders: number }).encoders);

/** Logs the texts drawn on a canvas of the video's size, counts its plain strokes (a hatch), and
 * logs the boxes of its hatches. */
const LOG_TEXTS = `{
  window.drawn = [];
  window.strokes = 0;
  const video = (g) => g.canvas.width === 1080 && g.canvas.height === 1920;
  const fill = CanvasRenderingContext2D.prototype.fillText;
  CanvasRenderingContext2D.prototype.fillText = function (text, ...rest) {
    if (video(this)) window.drawn.push(text);
    return fill.call(this, text, ...rest);
  };
  const stroke = CanvasRenderingContext2D.prototype.stroke;
  CanvasRenderingContext2D.prototype.stroke = function (...path) {
    if (video(this) && path.length === 0) window.strokes++;
    return stroke.apply(this, path);
  };
  // a hatch is the one shape the video clips to: log the box of each clip
  window.hatches = [];
  let box = null;
  const roundRect = CanvasRenderingContext2D.prototype.roundRect;
  CanvasRenderingContext2D.prototype.roundRect = function (...args) {
    if (video(this)) box = args.slice(0, 4);
    return roundRect.apply(this, args);
  };
  const clip = CanvasRenderingContext2D.prototype.clip;
  CanvasRenderingContext2D.prototype.clip = function (...args) {
    if (video(this)) window.hatches.push(box);
    return clip.apply(this, args);
  };
}`;
/** Makes the video of a card, in a style if given, and gives what it drew. */
async function drawnIn(card: YearCard, settings: Settings = {}, style?: StyleId) {
  const { page } = await openCard(cardFile(card, settings), {
    reducedMotion: "reduce",
    init: style ? `${LOG_TEXTS} localStorage.setItem("garmin-card-style", "${style}");` : LOG_TEXTS,
  });
  await page.click(".ctl .video");
  await page.waitForSelector("dialog.vdlg[open]");
  const drawn = await page.evaluate(() => {
    const w = window as unknown as { drawn: string[]; strokes: number; hatches: number[][] };
    return { texts: w.drawn, strokes: w.strokes, hatches: w.hatches };
  });
  return { page, ...drawn };
}

/** The colour of a pixel of the video at a time, and the colours of the page it should have. */
async function pixels(page: Page, at: number) {
  return page.$eval(
    "dialog.vdlg[open] video",
    async (v: HTMLVideoElement, t) => {
      v.pause();
      v.currentTime = t;
      await new Promise((r) => v.addEventListener("seeked", r, { once: true }));
      const c = document.createElement("canvas");
      c.width = 1080;
      c.height = 1920;
      const g = c.getContext("2d")!;
      g.drawImage(v, 0, 0);
      const px = (x: number, y: number) => [...g.getImageData(x, y, 1, 1).data].slice(0, 3);
      const slide = document.querySelector("[data-slide]")!;
      const [pageBg, pageFoot] = [
        getComputedStyle(document.querySelector(".card")!).backgroundColor,
        getComputedStyle(slide, "::after").backgroundColor,
      ].map((css) => css.match(/\d+/g)!.slice(0, 3).map(Number));
      return { bg: px(4, 1000), foot: px(540, 1914), pageBg, pageFoot };
    },
    at,
  );
}
const near = (a: number[], b: number[]) => a.every((x, i) => Math.abs(x - b[i]) <= 16);

describe("the video", () => {
  it("makes an MP4 story of 1080×1920, 3 s per slide, shows it and saves it", async () => {
    const { page, errors } = await openCard(cardFile());
    expect(await page.getAttribute(".ctl .video", "title")).toBe(cardEn["card.videoHint"]);
    expect(await busy(page)).toEqual([false, false]);
    await page.click(".ctl .video");
    expect(await status(page)).toBe("Making the video…");
    expect(await busy(page)).toEqual([true, true]);
    await page.waitForSelector("dialog.vdlg[open]");
    expect(await status(page)).toBe("The video is ready.");
    expect(await busy(page)).toEqual([false, false]);
    expect(await page.$eval(".status progress", (p) => (p as HTMLProgressElement).value)).toBe(1);
    expect(await videoMeta(page)).toEqual({
      duration: 24,
      width: 1080,
      height: 1920,
      // the page asks for less motion
      autoplay: false,
    });
    expect(await page.innerText("dialog.vdlg p")).toMatch(/^MP4, \d+\.\d MB, 24 s$/);
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.click("dialog.vdlg .save-video"),
    ]);
    expect(download.suggestedFilename()).toBe("garmin-year-2025.mp4");
    const bytes = readFileSync((await download.path())!);
    // a few MB, as the guide says
    expect(bytes.length).toBeGreaterThan(500_000);
    expect(bytes.length).toBeLessThan(5_000_000);
    expect(bytes.subarray(4, 8).toString()).toBe("ftyp");
    // the window closes, and goes
    await page.click("dialog.vdlg .close");
    await expect.poll(() => page.$("dialog.vdlg")).toBeNull();
    // the page's own policy lets the video play
    expect(errors).toEqual([]);
  });

  it("plays the video on its own when the page allows motion", async () => {
    const { page } = await openCard(cardFile(), {});
    await page.click(".ctl .pause");
    await page.click(".ctl .video");
    await page.waitForSelector("dialog.vdlg[open]");
    expect((await videoMeta(page)).autoplay).toBe(true);
  });

  it.each(["midnight", "light"])(
    "draws the slides in the colours of the %s theme, with the foot strip",
    async (theme) => {
      const { page } = await openCard(cardFile(), {
        reducedMotion: "reduce",
        init: `localStorage.setItem("garmin-theme", "${theme}")`,
      });
      await page.click(".ctl .video");
      await page.waitForSelector("dialog.vdlg[open]");
      await videoMeta(page);
      const p = await pixels(page, 2);
      expect(near(p.bg, p.pageBg), `${p.bg} against ${p.pageBg}`).toBe(true);
      expect(near(p.foot, p.pageFoot), `${p.foot} against ${p.pageFoot}`).toBe(true);
      expect(near(p.bg, p.foot)).toBe(false);
    },
  );

  it("draws the texts of every slide, and counts the numbers up", async () => {
    const { page, texts: drawn, strokes } = await drawnIn(full);
    for (const text of ["2025", "1,500", "180", cardEn["card.sessions"]])
      expect(drawn).toContain(text);
    // the distance passes through values between 0 and its end
    const km = drawn.map((t) => Number(t.replaceAll(",", ""))).filter((x) => x > 200 && x < 1500);
    expect(km.length).toBeGreaterThan(3);
    // the texts of each slide on the page are drawn
    const texts = await page.$$eval("[data-slide] .anim, [data-slide] h2", (els) =>
      els.map((e) => (e as HTMLElement).innerText.trim()).filter(Boolean),
    );
    const all = drawn.join(" ");
    for (const t of texts.slice(0, 5)) for (const w of t.split(/\s+/)) expect(all).toContain(w);
    // a whole year has no hatched month
    expect(strokes).toBe(0);
  });

  it("hatches the months without data", async () => {
    const { strokes } = await drawnIn(partial);
    // 3 months, several lines each, in each frame of the month slide
    expect(strokes).toBeGreaterThan(3 * 90);
  });

  it("draws a text on the lines the page wrapped it into", async () => {
    const text = CARD_BUILT_IN.es["card.weeksRow"];
    const { page, texts } = await drawnIn(full, { languages: ["es"] });
    const lines = await page.$eval(
      "[data-slide=streak]",
      (s, t) => {
        s.classList.add("on");
        const w = document.createTreeWalker(s, NodeFilter.SHOW_TEXT);
        for (let node = w.nextNode(); node; node = w.nextNode()) {
          if (node.textContent !== t) continue;
          const r = document.createRange();
          r.selectNodeContents(node);
          return r.getClientRects().length;
        }
        return 0;
      },
      text,
    );
    expect(lines).toBe(2);
    expect(texts).not.toContain(text);
    const parts = [...new Set(texts.filter((t) => t.length > 1 && text.includes(t)))];
    expect(parts.length).toBeGreaterThanOrEqual(2);
    expect(parts.some((t) => text.startsWith(t)) && parts.some((t) => text.endsWith(t))).toBe(true);
  });

  it("falls back to WebM when the browser cannot encode H.264", async () => {
    const { page, errors } = await openCard(cardFile(), {
      reducedMotion: "reduce",
      init: `{
        const ok = VideoEncoder.isConfigSupported.bind(VideoEncoder);
        VideoEncoder.isConfigSupported = (c) =>
          c.codec.startsWith("avc") ? Promise.resolve({ supported: false, config: c }) : ok(c);
      }`,
    });
    await page.click(".ctl .video");
    await page.waitForSelector("dialog.vdlg[open]");
    expect(await page.innerText("dialog.vdlg p")).toMatch(/^WebM, \d+\.\d MB, 24 s$/);
    expect((await videoMeta(page)).width).toBe(1080);
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.click("dialog.vdlg .save-video"),
    ]);
    expect(download.suggestedFilename()).toBe("garmin-year-2025.webm");
    // a WebM file, not an MP4 with another name
    expect(readFileSync((await download.path())!).readUInt32BE(0)).toBe(0x1a45dfa3);
    expect(errors).toEqual([]);
  });

  it.each([
    ["has no encoder", "delete window.VideoEncoder", cardEn["card.noVideo"]],
    [
      "fails to encode",
      "VideoEncoder.prototype.encode = function () { throw new Error('broken'); }",
      cardEn["card.videoFailed"],
    ],
  ])("says so when the browser %s", async (_, init, text) => {
    const { page } = await openCard(cardFile(), { reducedMotion: "reduce", init });
    await page.click(".ctl .video");
    await ready(page, text);
    expect(await busy(page)).toEqual([false, false]);
    expect(await page.$("dialog.vdlg")).toBeNull();
  });

  it("closes the encoder of a video that fails midway", async () => {
    const { page } = await openCard(cardFile(), {
      reducedMotion: "reduce",
      init: `${COUNT_ENCODERS}{
        const add = CanvasRenderingContext2D.prototype.roundRect;
        let n = 0;
        CanvasRenderingContext2D.prototype.roundRect = function (...a) {
          if (this.canvas.height === 1920 && ++n > 2000) throw new Error("broken");
          return add.apply(this, a);
        };
      }`,
    });
    await page.click(".ctl .video");
    await ready(page, cardEn["card.videoFailed"]);
    expect(await encoders(page)).toBe(1);
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { shut: number }).shut))
      .toBe(1);
  });

  it.each([
    ["Cancel", (page: Page) => page.click(".status .cancel")],
    ["a change of theme", (page: Page) => pick(page, "theme", "[data-id=paper]")],
  ])("keeps no video after %s while it ends", async (_, act) => {
    const { page } = await openCard(cardFile(), {
      reducedMotion: "reduce",
      init: COUNT_ENCODERS + END_GATE,
    });
    await page.click(".ctl .video");
    // every frame is in: the video is ending
    await expect
      .poll(() => page.$eval(".status progress", (p) => (p as HTMLProgressElement).value), {
        timeout: 20_000,
      })
      .toBe(1);
    await act(page);
    // at once, before the end: no status, no progress, no Cancel
    expect(await status(page)).toBe("");
    expect(await busy(page)).toEqual([false, false]);
    await releaseEnd(page);
    expect(await page.$("dialog.vdlg")).toBeNull();
    expect(await status(page)).toBe("");
    expect(await busy(page)).toEqual([false, false]);
    await page.click(".ctl .share");
    expect(await page.getAttribute(".menu:popover-open a", "aria-disabled")).toBe("true");
    await page.keyboard.press("Escape");
    // the next tap makes a new one
    await page.click(".ctl .video");
    await page.evaluate(() => (window as unknown as { releaseEnd: () => void }).releaseEnd());
    await page.waitForSelector("dialog.vdlg[open]");
    expect(await encoders(page)).toBe(2);
  });

  it("keeps the new video's status when an older one ends after it", async () => {
    const { page } = await openCard(cardFile(), {
      reducedMotion: "reduce",
      init: COUNT_ENCODERS + END_GATE,
    });
    await page.click(".ctl .video");
    await expect
      .poll(() => page.$eval(".status progress", (p) => (p as HTMLProgressElement).value), {
        timeout: 20_000,
      })
      .toBe(1);
    // a new theme, and a new video started before the old one ends
    await pick(page, "theme", "[data-id=paper]");
    await page.click(".ctl .video");
    expect(await status(page)).toBe("Making the video…");
    await releaseEnd(page);
    expect(await status(page)).toBe("Making the video…");
    expect(await busy(page)).toEqual([true, true]);
    await page.waitForSelector("dialog.vdlg[open]");
    expect(await status(page)).toBe("The video is ready.");
    expect(await page.$$eval("dialog.vdlg", (d) => d.length)).toBe(1);
  });

  it("stops with Cancel, and starts again on the next tap", async () => {
    const { page } = await openCard(cardFile(), {
      reducedMotion: "reduce",
      init: COUNT_ENCODERS + GATE,
    });
    await page.click(".ctl .video");
    await page.click(".status .cancel");
    await release(page);
    await expect.poll(() => busy(page)).toEqual([false, false]);
    expect(await status(page)).toBe("");
    expect(await page.$("dialog.vdlg")).toBeNull();
    await page.click(".ctl .video");
    await page.waitForSelector("dialog.vdlg[open]");
    // the cancelled one stopped before its encoder
    expect(await encoders(page)).toBe(1);
  });

  it("makes the video once, and again after a change of theme, language or style", async () => {
    const { page } = await openCard(cardFile(full, { languages: ["en", "it"] }), {
      reducedMotion: "reduce",
      init: COUNT_ENCODERS,
    });
    await page.click(".ctl .video");
    await page.waitForSelector("dialog.vdlg[open]");
    await page.click("dialog.vdlg .close");
    // a second tap while it is ready, and two quick taps on a new one, make no other
    await page.click(".ctl .video");
    expect(await busy(page)).toEqual([false, false]);
    await page.waitForSelector("dialog.vdlg[open]");
    await page.click("dialog.vdlg .close");
    expect(await encoders(page)).toBe(1);
    await page.click(".ctl .share");
    expect(await page.getAttribute(".menu:popover-open a", "aria-disabled")).toBeNull();
    await page.keyboard.press("Escape");
    await pick(page, "theme", "[data-id=paper]");
    expect(await status(page)).toBe("");
    expect(
      await page.$$eval(".needs-video", (els) => els.map((e) => e.getAttribute("aria-disabled"))),
    ).toEqual(["true", "true", "true", "true"]);
    await page.click(".ctl .video");
    await page.click(".ctl .video");
    await page.waitForSelector("dialog.vdlg[open]");
    expect(await encoders(page)).toBe(2);
    // two taps while it was made, one window
    expect(await page.$$eval("dialog.vdlg", (d) => d.length)).toBe(1);
    await page.click("dialog.vdlg .close");
    await pick(page, "lang", "[data-id=it]");
    await page.click(".ctl .share");
    expect(await page.getAttribute(".menu:popover-open a", "aria-disabled")).toBe("true");
    await ready(page, CARD_BUILT_IN.it["card.ready"]);
    expect(await encoders(page)).toBe(3);
    await page.keyboard.press("Escape");
    await pick(page, "style", "[data-id=poster]");
    await page.click(".ctl .video");
    await page.waitForSelector("dialog.vdlg[open]");
    expect(await encoders(page)).toBe(4);
  });

  it("stops the video being made when the style changes", async () => {
    const { page } = await openCard(cardFile(), { reducedMotion: "reduce", init: GATE });
    await page.click(".ctl .video");
    expect(await status(page)).toBe("Making the video…");
    await pick(page, "style", "[data-id=mono]");
    expect(await status(page)).toBe("");
    expect(await busy(page)).toEqual([false, false]);
    await release(page);
  });
});

/**
 * The texts and hatched months of the shown slide that lie outside the card, and the texts of a
 * figure that run out of the sides of its own shape or tile, for `$eval`.
 */
function offCard(card: Element): string[] {
  const slide = card.querySelector("[data-slide].on")!;
  // the texts rise into place, even with reduced motion: measure where they end
  for (const a of slide.getAnimations({ subtree: true })) a.finish();
  const box = card.getBoundingClientRect();
  const off = (q: DOMRect) =>
    q.left < box.left - 1 ||
    q.right > box.right + 1 ||
    q.top < box.top - 1 ||
    q.bottom > box.bottom + 1;
  const out = [...slide.querySelectorAll("s.none")]
    .filter((e) => off(e.getBoundingClientRect()))
    .map(() => "a hatched month");
  const walk = document.createTreeWalker(slide, NodeFilter.SHOW_TEXT);
  for (let node = walk.nextNode(); node; node = walk.nextNode()) {
    const range = document.createRange();
    range.selectNodeContents(node);
    const rects = [...range.getClientRects()];
    const figure = node.parentElement!.closest(".grid2 > div")?.getBoundingClientRect();
    if (!node.textContent!.trim()) continue;
    if (rects.some(off)) out.push(node.textContent!);
    // across only: a text box is as high as its font, taller than a figure set at line-height 1
    else if (figure && rects.some((q) => q.left < figure.left - 1 || q.right > figure.right + 1))
      out.push(`${node.textContent!} out of its figure`);
  }
  return out;
}

/** The pairs of texts or shapes of the shown sports slide that lie on each other, for `$eval`. */
function sportsOverlaps(slide: Element): string[] {
  for (const a of slide.getAnimations({ subtree: true })) a.finish();
  const boxes = [...slide.querySelectorAll(".split span, .split em, .split s")].map(
    (e) => [e.textContent || e.tagName, e.getBoundingClientRect()] as const,
  );
  return boxes.flatMap(([a, p], i) =>
    boxes
      .slice(i + 1)
      .filter(
        ([, q]) =>
          p.left < q.right - 1 &&
          q.left < p.right - 1 &&
          p.top < q.bottom - 1 &&
          q.top < p.bottom - 1,
      )
      .map(([b]) => `${a} on ${b}`),
  );
}

/** Opens a card in a style and a language, at 320 px unless told. */
const openStyled = (card: YearCard, style: StyleId, lang = "de", width = 320) =>
  openCard(cardFile(card, { languages: [lang] }), {
    reducedMotion: "reduce",
    viewport: { width, height: 900 },
    init: `localStorage.setItem("garmin-card-style", "${style}");`,
  });

describe("the styles", () => {
  /** A partial year with the longest words and figures of the card. */
  const stress: YearCard = {
    ...partial,
    months: partial.months.map((m) => (m.month === "2025-09" ? { ...m, hours: 30 } : m)),
    biggestMonth: { month: "2025-09", hours: 30 },
    weekdays: [20, 25, 20, 40, 10, 30, 35],
    topWeekday: 3,
    longest: { ...full.longest!, hours: 12.6, seconds: 45_296 },
    bests: full.bests.map((b) => ({ ...b, time: "12:34:56" })),
  };
  const empty: YearCard = {
    ...full,
    sports: [],
    totals: { sessions: null, activeDays: null, km: null, hours: null, ascentM: null },
  };
  /** The stress card of a heavy year: the longest figures a real year can have. */
  const bigTotals: YearCard = {
    ...stress,
    totals: { sessions: 999, activeDays: 365, km: 12_345, hours: 1234, ascentM: 123_456 },
    longest: { ...stress.longest!, hours: 24, seconds: 86_399 },
  };
  const SPORTS = ["running", "cycling", "strengthTraining", "swimming", "racket", "hiking"];
  it.each(
    STYLES.flatMap((style) => [
      [style, "the stress values", stress, "12:34:56"] as const,
      [style, "big totals", bigTotals, "23:59:59"] as const,
    ]),
  )(
    "keeps every text of every slide inside the card in the %s style, in German at 320 px, with %s",
    async (style, _, card, longest) => {
      const { page, errors } = await openStyled(card, style);
      expect(await page.$$eval(".big", (els) => els.map((e) => e.textContent))).toEqual(
        expect.arrayContaining(["September", "Donnerstag", longest]),
      );
      expect(await page.$$eval("[data-slide] .cov", (els) => els.length)).toBe(2);
      const problems: string[] = [];
      for (const id of await slides(page)) {
        expect(await shown(page)).toBe(id);
        for (const text of await page.$eval(".card", offCard)) problems.push(`${id}: ${text}`);
        await page.keyboard.press("ArrowRight");
      }
      expect(problems).toEqual([]);
      expect(errors).toEqual([]);
    },
  );

  it.each(STYLES)(
    "keeps every text of the square inside its frame in the %s style",
    async (style) => {
      const problems: string[] = [];
      for (const [name, card] of [
        ["full", { ...stress, complete: true }],
        ["partial", stress],
        // one sport: the biggest share of the sports bar
        ["one sport", { ...stress, sports: stress.sports.slice(0, 1) }],
        ["big totals", bigTotals],
        ["empty", empty],
      ] as const) {
        const { page, errors } = await openStyled(card, style);
        // measure the stage of the square image as the save lays it out, just before it goes
        await page.evaluate(`window.offCard = ${offCard}`);
        await page.evaluate(() => {
          const w = window as unknown as { offCard: typeof offCard; square?: string[] };
          const remove = Element.prototype.remove;
          Element.prototype.remove = function (this: Element) {
            if (this.matches("body > .card.square")) {
              const box = this.getBoundingClientRect();
              const cov = String(this.querySelectorAll(".cov").length);
              w.square = [`${box.width}x${box.height}`, cov, ...w.offCard(this)];
            }
            remove.call(this);
          };
        });
        await Promise.all([page.waitForEvent("download"), pick(page, "image", ".save-square")]);
        const [size, cov, ...off] = await page.evaluate(
          () => (window as unknown as { square: string[] }).square,
        );
        expect(size).toBe("420x420");
        expect(cov).toBe(name === "full" || name === "empty" ? "0" : "1");
        problems.push(...off.map((text) => `${name}: ${text}`));
        expect(errors).toEqual([]);
      }
      expect(problems).toEqual([]);
    },
  );

  it("keeps the text of a year without sessions inside the card in every style", async () => {
    const { page, errors } = await openStyled(empty, "classic");
    expect(await slides(page)).toEqual(["empty"]);
    const problems: string[] = [];
    for (const style of STYLES) {
      await pick(page, "style", `[data-id=${style}]`);
      expect(await page.evaluate(() => document.documentElement.dataset.style)).toBe(style);
      for (const text of await page.$eval(".card", offCard)) problems.push(`${style}: ${text}`);
    }
    expect(problems).toEqual([]);
    expect(errors).toEqual([]);
  });

  it.each(
    (["scoreboard", "bauhaus"] as const).flatMap((style) =>
      [1, 2, 3, 4, 5, 6].flatMap((count) => [
        [count, style, "de", 320] as const,
        [count, style, "en", 420] as const,
      ]),
    ),
  )(
    "keeps %i sports apart and inside the card in the %s style, in %s at %i px",
    async (count, style, lang, width) => {
      const sports = SPORTS.slice(0, count).map((sport, i) => ({
        sport,
        sessions: 10,
        km: null,
        hours: 60 - i * 10,
      }));
      const { page, errors } = await openStyled({ ...full, sports }, style, lang, width);
      await page.keyboard.press("ArrowRight");
      expect(await shown(page)).toBe("sports");
      expect(await page.$$("[data-slide=sports] .split > div")).toHaveLength(count);
      expect(await page.$eval(".card", offCard)).toEqual([]);
      expect(await page.$eval("[data-slide=sports]", sportsOverlaps)).toEqual([]);
      if (style === "bauhaus") {
        // the approved design: big shapes, the top sport's ball about 40% of the card's width
        const share = await page.$eval(
          ".card",
          (c) =>
            c.querySelector(".split s")!.getBoundingClientRect().width /
            c.getBoundingClientRect().width,
        );
        expect(share).toBeGreaterThan(0.35);
      }
      expect(errors).toEqual([]);
    },
  );

  it.each(STYLES)("draws the texts of every slide in the video in the %s style", async (style) => {
    const { page, texts: drawn, strokes } = await drawnIn(full, {}, style);
    for (const text of ["2025", "1,500", "180", cardEn["card.sessions"]])
      expect(drawn).toContain(text);
    // the distance passes through values between 0 and its end
    const km = drawn.map((t) => Number(t.replaceAll(",", ""))).filter((x) => x > 200 && x < 1500);
    expect(km.length).toBeGreaterThan(3);
    // the texts of each slide on the page are drawn
    const texts = await page.$$eval("[data-slide] .anim, [data-slide] h2", (els) =>
      els.map((e) => (e as HTMLElement).innerText.trim()).filter(Boolean),
    );
    const all = drawn.join(" ");
    for (const t of texts) for (const w of t.split(/\s+/)) expect(all).toContain(w);
    // a whole year has no hatched month
    expect(strokes).toBe(0);
  });

  it.each(STYLES)(
    "hatches the months without data on the page and in the video in the %s style",
    async (style) => {
      const { page, texts, strokes, hatches } = await drawnIn(partial, {}, style);
      // 3 months, several lines each, in each frame of the month slide
      expect(strokes).toBeGreaterThan(3 * 90);
      const cov = await page.$eval("[data-slide] .cov", (e) => e.textContent!);
      for (const w of cov.split(/\s+/)) expect(texts.join(" ")).toContain(w);
      // the page: the month slide laid out as the video lays it, 420 px wide
      const months = await page.$eval(".card", (card) => {
        (card as HTMLElement).style.width = "420px";
        const slide = card.querySelector("[data-slide=month]")!;
        for (const s of card.querySelectorAll("[data-slide]"))
          s.classList.toggle("on", s === slide);
        for (const a of slide.getAnimations({ subtree: true })) a.finish();
        const base = slide.getBoundingClientRect();
        const top = getComputedStyle(slide.querySelector("s.top")!).backgroundColor;
        return [...slide.querySelectorAll("s.none")].map((e) => {
          const cs = getComputedStyle(e);
          const r = e.getBoundingClientRect();
          return {
            hatched: cs.backgroundImage.includes("repeating-linear-gradient"),
            likeTop: cs.backgroundColor === top,
            box: [r.left - base.left, r.top - base.top, r.width, r.height],
          };
        });
      });
      expect(months).toHaveLength(3);
      for (const m of months) expect([m.hatched, m.likeTop]).toEqual([true, false]);
      // the video hatches the same boxes: a disc on the page is its square in the video
      const boxes = [...new Set(hatches.map((h) => JSON.stringify(h)))].map(
        (h) => JSON.parse(h) as number[],
      );
      expect(boxes).toHaveLength(3);
      boxes.forEach((box, i) =>
        box.forEach((v, j) => expect(Math.abs(v - months[i].box[j])).toBeLessThan(1)),
      );
    },
  );

  it("lays the bauhaus month dots in two rows of six, big, in the free middle", async () => {
    const { page } = await openStyled(full, "bauhaus", "en", 420);
    for (let i = 0; i < 2; i++) await page.keyboard.press("ArrowRight");
    expect(await shown(page)).toBe("month");
    const { dots, free } = await page.$eval("[data-slide=month]", (slide) => {
      for (const a of slide.getAnimations({ subtree: true })) a.finish();
      const below = slide.querySelector(".sub")!.getBoundingClientRect().bottom;
      const floor =
        slide.getBoundingClientRect().bottom - parseFloat(getComputedStyle(slide).paddingBottom);
      return {
        free: { top: below, bottom: floor },
        dots: [...slide.querySelectorAll(".cols.months span")].map((e) => {
          const s = e.querySelector("s")!.getBoundingClientRect();
          const r = e.getBoundingClientRect();
          return {
            top: Math.round(r.top),
            bottom: r.bottom,
            left: r.left,
            label: e.textContent,
            area: s.width * s.height,
            isTop: e.querySelector("s.top") !== null,
          };
        }),
      };
    });
    // calendar order: January to June on the first row, July to December under them
    expect(dots.map((d) => d.label).join("")).toBe("JFMAMJJASOND");
    const rows = [dots.slice(0, 6), dots.slice(6)];
    for (const row of rows) {
      expect(new Set(row.map((d) => d.top)).size).toBe(1);
      const lefts = row.map((d) => d.left);
      expect(lefts).toEqual(lefts.toSorted((x, y) => x - y));
    }
    expect(rows[1][0].top).toBeGreaterThan(rows[0][0].top);
    const biggest = Math.max(...dots.map((d) => d.area));
    expect(dots.find((d) => d.isTop)!.area).toBe(biggest);
    // a smaller value gives a smaller dot
    expect(dots[0].area).toBeLessThan(biggest / 2);
    // the dots fill the middle that the text leaves: from the first row's top to the last label,
    // at least half its height (one row at the bottom, the regression, took about 15%)
    const filled = (dots[11].bottom - dots[0].top) / (free.bottom - free.top);
    expect(filled).toBeGreaterThanOrEqual(0.5);
  });
});

/** Answers the post pages, so a test needs no network. */
const offline = (page: Page) =>
  page.context().route(/^https:/, (r) => r.fulfill({ contentType: "text/html", body: "ok" }));
const NO_SHEET = "delete Navigator.prototype.canShare; delete Navigator.prototype.share;";
const POSTS = [
  "https://wa.me/?text=My%202025%20training%20year",
  "https://x.com/intent/post?text=My%202025%20training%20year",
  "https://www.threads.com/intent/post?text=My%202025%20training%20year",
  "https://bsky.app/intent/compose?text=My%202025%20training%20year",
];

/** A share sheet that logs what it gets, and answers as `how` says. */
const sheet = (how: "shares" | "closed" | "fails" | "no files") => `{
  window.shared = [];
  Navigator.prototype.canShare = (d) => !(${how === "no files"} && d && d.files);
  Navigator.prototype.share = async (d) => {
    const f = d.files[0];
    window.shared.push({ name: f.name, type: f.type, size: f.size, title: d.title, text: d.text });
    if (${how === "closed"}) throw new DOMException("closed", "AbortError");
    if (${how === "fails"}) throw new TypeError("no sheet");
  };
}`;

describe("sharing the video", () => {
  it("offers the post links, which wait for the video, then save it and open the post page", async () => {
    const { page, errors } = await openCard(cardFile(), {
      reducedMotion: "reduce",
      init: NO_SHEET + GATE,
    });
    await offline(page);
    let opened = 0;
    let saved = 0;
    page.context().on("page", () => opened++);
    page.on("download", () => saved++);
    await page.click(".ctl .share");
    const menu = ".menu:popover-open";
    expect(await page.$(`${menu} .sheet`)).toBeNull();
    expect(await page.innerText(`${menu} p`)).toBe(cardEn["card.linksNote"]);
    const entries = await page.$$eval(`${menu} a`, (els) =>
      els.map((a) => [
        a.getAttribute("href"),
        a.getAttribute("target"),
        a.getAttribute("rel"),
        a.getAttribute("role"),
        a.getAttribute("aria-disabled"),
        a.textContent,
      ]),
    );
    expect(entries).toEqual(
      POSTS.map((url, i) => [
        url,
        "_blank",
        "noopener noreferrer",
        "menuitem",
        "true",
        ["WhatsApp", "X", "Threads", "Bluesky"][i],
      ]),
    );
    // a tap before the video is ready does nothing
    // (forced: a menu entry marked disabled is not clickable for Playwright)
    await page.click(`${menu} a >> nth=0`, { force: true });
    await release(page);
    await ready(page);
    // the tap opened nothing meanwhile
    expect([opened, saved]).toEqual([0, 0]);
    expect(await page.getAttribute(`${menu} a >> nth=0`, "aria-disabled")).toBeNull();
    const [download, popup] = await Promise.all([
      page.waitForEvent("download"),
      page.context().waitForEvent("page"),
      page.click(`${menu} a >> nth=0`),
    ]);
    expect(download.suggestedFilename()).toBe("garmin-year-2025.mp4");
    expect(popup.url()).toBe(POSTS[0]);
    // the post page gets no link back to the card
    expect(await popup.evaluate(() => window.opener)).toBeNull();
    expect(errors).toEqual([]);
  });

  it("shares the video file through the share sheet", async () => {
    const { page, errors } = await openCard(cardFile(), {
      reducedMotion: "reduce",
      init: sheet("shares") + GATE,
    });
    await page.click(".ctl .share");
    const menu = ".menu:popover-open";
    expect(await page.innerText(`${menu} p`)).toBe(cardEn["card.sheetNote"]);
    expect(await page.$$eval(`${menu} [role=menuitem]`, (els) => els.length)).toBe(5);
    expect(await page.getAttribute(`${menu} .sheet`, "aria-disabled")).toBe("true");
    await page.click(`${menu} .sheet`, { force: true });
    expect(await page.evaluate(() => (window as unknown as { shared: unknown[] }).shared)).toEqual(
      [],
    );
    await release(page);
    await ready(page);
    expect(await page.getAttribute(`${menu} .sheet`, "aria-disabled")).toBeNull();
    await page.click(`${menu} .sheet`);
    await expect
      .poll(() => page.evaluate(() => (window as unknown as { shared: unknown[] }).shared))
      .toEqual([
        {
          name: "garmin-year-2025.mp4",
          type: "video/mp4",
          size: expect.any(Number),
          title: "My 2025 training year",
          text: "My 2025 training year",
        },
      ]);
    expect(await status(page)).toBe("The video is ready.");
    expect(errors).toEqual([]);
  });

  it.each([
    ["closed", "The video is ready."],
    ["fails", cardEn["card.shareFailed"]],
    ["no files", cardEn["card.shareFailed"]],
  ] as const)("says what happened when the sheet is %s", async (how, text) => {
    const { page } = await openCard(cardFile(), { reducedMotion: "reduce", init: sheet(how) });
    await page.click(".ctl .share");
    await ready(page);
    await page.click(".menu:popover-open .sheet");
    await expect.poll(() => status(page)).toBe(text);
  });

  it.each(["image", "share", "theme", "lang"])("closes the %s menu on a second tap", async (b) => {
    const { page } = await openCard(cardFile(full, { languages: ["en", "it"] }));
    await page.click(`.ctl .${b}`);
    expect(await page.$$(".menu:popover-open")).toHaveLength(1);
    await page.click(`.ctl .${b}`);
    expect(await page.$$(".menu:popover-open")).toHaveLength(0);
    await expect.poll(() => page.getAttribute(`.ctl .${b}`, "aria-expanded")).toBe("false");
    await page.click(`.ctl .${b}`);
    expect(await page.$$(".menu:popover-open")).toHaveLength(1);
    // a press on the button, released off it: the menu closes, and a key opens it again
    const { x, y, width, height } = (await (await page.$(`.ctl .${b}`))!.boundingBox())!;
    await page.mouse.move(x + width / 2, y + height / 2);
    await page.mouse.down();
    await page.mouse.move(0, 0);
    await page.mouse.up();
    expect(await page.$$(".menu:popover-open")).toHaveLength(0);
    await page.focus(`.ctl .${b}`);
    await page.keyboard.press("Enter");
    expect(await page.$$(".menu:popover-open")).toHaveLength(1);
  });

  it.each(["image", "share", "theme", "lang"])(
    "keeps the %s menu inside a phone screen",
    async (button) => {
      const { page } = await openCard(cardFile(full, { languages: ["en", "it"] }), {
        reducedMotion: "reduce",
        viewport: { width: 360, height: 640 },
      });
      await page.click(`.ctl .${button}`);
      const box = await page.$eval(".menu:popover-open", (m) => m.getBoundingClientRect().toJSON());
      expect(box.left).toBeGreaterThanOrEqual(8);
      expect(box.top).toBeGreaterThanOrEqual(0);
      expect(box.right).toBeLessThanOrEqual(352);
      expect(box.bottom).toBeLessThanOrEqual(640);
    },
  );
});

describe("the built pages", () => {
  it("hold the card texts in the card page only, and only in English", () => {
    const card = template();
    const dashboard = readFileSync("dist/dashboard.html", "utf8");
    for (const key of ["card.yourYear", "card.saveHint", "card.made"] as const) {
      expect(card).toContain(cardEn[key]);
      expect(dashboard).not.toContain(cardEn[key]);
      for (const own of Object.values(CARD_BUILT_IN)) expect(card).not.toContain(own[key]);
    }
  });

  it("keeps the card page small, and the video code out of the dashboard", () => {
    // minified; the MP4 and WebM writer (Mediabunny) is most of it: 339 KiB when it came in;
    // the seven style sheets add 35 KiB
    expect(statSync("dist/year-card.html").size).toBeLessThan(400 * 1024);
    const dashboard = readFileSync("dist/dashboard.html", "utf8");
    for (const word of ["VideoEncoder", "wa.me/", "bsky.app"]) {
      expect(template()).toContain(word);
      expect(dashboard).not.toContain(word);
    }
  });
});

describe("the size of the card", () => {
  it.each([0, 27])(
    "keeps the controls close to the card and to each other on a tall phone (a scrollbar of %d px)",
    async (bar) => {
      const { page } = await openCard(cardFile(full, { languages: ["en", "it"] }), {
        reducedMotion: "reduce",
        viewport: { width: 430, height: 1100 },
      });
      // a classic scrollbar takes width from the page, not from the window (headless hides it)
      await page.addStyleTag({ content: `html { padding-right: ${bar}px }` });
      const fit = await page.evaluate(() => {
        const card = document.querySelector(".card")!.getBoundingClientRect();
        const b = [...document.querySelectorAll(".ctl button")].map((x) =>
          x.getBoundingClientRect(),
        );
        return {
          under: b[0].top - card.bottom,
          above: card.top,
          below: innerHeight - b[0].bottom,
          gaps: b.slice(1).map((r, i) => r.left - b[i].right),
        };
      });
      // one gap of 16 px between the card and the buttons
      expect(fit.under).toBeCloseTo(16, 0);
      // card and controls in the middle of the screen: below the buttons, the status row (20 px), a
      // gap of 16 px and 4 px more padding than above the card
      expect(fit.below - fit.above).toBeCloseTo(40, 0);
      for (const g of fit.gaps) expect(g).toBeLessThanOrEqual(8);
    },
  );

  it.each([
    [740, 340],
    [844, 300],
  ])("keeps the top of the card in view on a low screen %dx%d", async (width, height) => {
    const { page } = await openCard(cardFile(full, { languages: ["en", "it"] }), {
      reducedMotion: "reduce",
      viewport: { width, height },
    });
    const fit = await page.evaluate(() => ({
      top: document.querySelector(".card")!.getBoundingClientRect().top,
      scroll: document.documentElement.scrollHeight - innerHeight,
    }));
    // the padding above it, and the rest a scroll away
    expect(fit.top).toBeCloseTo(20, 0);
    expect(fit.scroll).toBeGreaterThan(0);
  });

  it.each([316, 360, 390])(
    "fits the card, its controls on one row and the status in a phone %d wide",
    async (width) => {
      const { page } = await openCard(cardFile(full, { languages: ["en", "it"] }), {
        reducedMotion: "reduce",
        viewport: { width, height: 700 },
        init: GATE,
      });
      // the video being made: the status row shows its progress and Cancel
      await page.click(".ctl .video");
      const fit = await page.evaluate(() => {
        const [card, ctl, row, cancel] = [".card", ".ctl", ".status", ".status .cancel"].map((s) =>
          document.querySelector(s)!.getBoundingClientRect(),
        );
        const tops = [...document.querySelectorAll(".ctl button")].map(
          (b) => b.getBoundingClientRect().top,
        );
        return {
          buttons: [...document.querySelectorAll(".ctl button")].map((b) => {
            const r = b.getBoundingClientRect();
            return { main: b.classList.contains("main"), w: r.width, h: r.height };
          }),
          card,
          ctl,
          status: row,
          cancel,
          rows: new Set(tops.map(Math.round)).size,
          scroll: document.documentElement.scrollWidth,
        };
      });
      expect(fit.rows).toBe(1);
      // round buttons stay round: none is squeezed; the Video button keeps its text from 380 wide
      for (const b of fit.buttons) {
        // seven buttons: 36 on a phone, where 40 would not fit them in one row
        const size = width < 440 ? 36 : 40;
        expect(b.h).toBe(size);
        if (!b.main || width < 380) expect(b.w).toBe(size);
        else expect(b.w).toBeGreaterThan(60);
      }
      expect(await page.getByRole("button", { name: "Video", exact: true }).count()).toBe(1);
      expect(fit.ctl.bottom).toBeLessThanOrEqual(700);
      expect(fit.status.bottom).toBeLessThanOrEqual(700);
      expect(fit.cancel.right).toBeLessThanOrEqual(width);
      expect(fit.card.right).toBeLessThanOrEqual(width);
      expect(fit.scroll).toBeLessThanOrEqual(width);
      expect(fit.card.height / fit.card.width).toBeCloseTo(16 / 9, 1);
    },
  );

  it("shows the card at 420 wide on a large screen", async () => {
    const { page } = await openCard(cardFile(), {
      reducedMotion: "reduce",
      viewport: { width: 1280, height: 1100 },
    });
    expect(await page.$eval(".card", (e) => e.getBoundingClientRect().width)).toBe(420);
  });
});

/** The card page shown by the test host, as a host shows the showYearCard resource. */
async function inHost(
  blocks: unknown,
  download?: "saves" | "refuses",
  failure?: string,
): Promise<{ page: Page; frame: Frame; errors: string[] }> {
  const page = await (
    await browser.newContext({ viewport: { width: 1280, height: 900 }, reducedMotion: "reduce" })
  ).newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  // a secure page, as a host's: the video encoder is there only in a secure context
  await page.route("https://host.test/", (r) =>
    r.fulfill({ contentType: "text/html", body: "<!doctype html><body></body>" }),
  );
  await page.goto("https://host.test/");
  await page.addScriptTag({ content: host });
  await page.evaluate(
    ([html, b, f, d]) => window.showApp(html, b as Record<string, unknown> | null, undefined, f, d),
    [template(), blocks, failure, download] as const,
  );
  const frame = page.frames()[1];
  await frame.waitForSelector("main");
  // the link fallback, logged: a sandboxed frame takes no download
  await frame.evaluate(() => {
    const w = window as unknown as { links: string[]; hrefs: string[] };
    w.links = [];
    w.hrefs = [];
    HTMLAnchorElement.prototype.click = function () {
      w.links.push(this.download);
      w.hrefs.push(this.href);
    };
  });
  return { page, frame, errors };
}

const blocks = () => cardPage(template(), full, {}, { units: "metric" }).blocks;
const links = (frame: Frame) =>
  frame.evaluate(() => (window as unknown as { links: string[] }).links);

describe("the card in the chat", () => {
  it("opens in the style of the data", async () => {
    const styled = cardPage(template(), full, {}, { units: "metric" }, "topo").blocks;
    const { frame, errors } = await inHost(styled);
    await frame.waitForSelector(".card");
    expect(await frame.evaluate(() => document.documentElement.dataset.style)).toBe("topo");
    expect(errors).toEqual([]);
  });

  it("shows the card at its fixed width, and asks the host to save the image", async () => {
    const { page, frame, errors } = await inHost(blocks(), "saves");
    await frame.waitForSelector(".card");
    expect(await frame.evaluate(() => document.documentElement.classList.contains("chat"))).toBe(
      true,
    );
    expect(await frame.$eval(".card", (e) => e.getBoundingClientRect().width)).toBe(420);
    await pick(frame, "image", ".save-story");
    await expect.poll(() => page.evaluate(() => window.hostLog.downloads.length)).toBe(1);
    const [file] = await page.evaluate(() => window.hostLog.downloads);
    expect(file.uri).toBe("file:///garmin-year-2025-story.png");
    expect(file.mimeType).toBe("image/png");
    expect(file.bytes).toBeGreaterThan(10_000);
    await frame.waitForSelector("dialog[open]");
    expect(await links(frame)).toEqual([]);
    // the host's sandbox has no allow-forms: the window still closes
    await frame.click("dialog[open] .close");
    await expect.poll(() => frame.$("dialog[open]")).toBeNull();
    // the host sizes the frame to the page
    await expect
      .poll(() => page.evaluate(() => window.hostLog.sizes.at(-1) ?? 0))
      .toBeGreaterThan(746);
    expect(errors).toEqual([]);
  });

  it("falls back to a link when the host does not offer to save a file", async () => {
    const { page, frame } = await inHost(blocks());
    await frame.waitForSelector(".card");
    await pick(frame, "image", ".save-square");
    await expect.poll(() => links(frame)).toEqual(["garmin-year-2025-square.png"]);
    expect(await page.evaluate(() => window.hostLog.downloads)).toEqual([]);
  });

  it("falls back to a link when the host does not save the file", async () => {
    const { page, frame } = await inHost(blocks(), "refuses");
    await frame.waitForSelector(".card");
    await pick(frame, "image", ".save-story");
    await expect.poll(() => links(frame)).toEqual(["garmin-year-2025-story.png"]);
    expect(await page.evaluate(() => window.hostLog.downloads)).toHaveLength(1);
  });

  it("asks the host to save the video", async () => {
    const { page, frame, errors } = await inHost(blocks(), "saves");
    await frame.waitForSelector(".card");
    await frame.click(".ctl .video");
    await frame.waitForSelector("dialog.vdlg[open]");
    await frame.click("dialog.vdlg .save-video");
    await expect.poll(() => page.evaluate(() => window.hostLog.downloads.length)).toBe(1);
    const [file] = await page.evaluate(() => window.hostLog.downloads);
    expect(file.uri).toBe("file:///garmin-year-2025.mp4");
    expect(file.mimeType).toBe("video/mp4");
    expect(file.bytes).toBeGreaterThan(100_000);
    expect(await links(frame)).toEqual([]);
    await frame.click("dialog.vdlg .close");
    await expect.poll(() => frame.$("dialog.vdlg")).toBeNull();
    expect(errors).toEqual([]);
  });

  it("saves the video as a link that still works after a change of theme and a minute", async () => {
    const { page, frame } = await inHost(blocks(), "refuses");
    await frame.waitForSelector(".card");
    // the theme menu built, then closed
    await frame.click(".ctl .theme");
    await page.keyboard.press("Escape");
    await frame.click(".ctl .video");
    await frame.waitForSelector("dialog.vdlg[open]");
    // the theme changes while the host answers that it does not save the file; a wait of a
    // minute or more passes at once
    await frame.evaluate(() => {
      const wait = window.setTimeout;
      window.setTimeout = ((f: () => void, ms = 0) =>
        wait(f, ms >= 60_000 ? 0 : ms)) as typeof window.setTimeout;
      document.querySelector<HTMLElement>("dialog.vdlg .save-video")!.click();
      document.querySelector<HTMLElement>(".menu [data-id=paper]")!.click();
    });
    await expect.poll(() => links(frame)).toEqual(["garmin-year-2025.mp4"]);
    // the link still opens: a player reads the video from it
    const play = (i: number) =>
      frame.evaluate((at) => {
        const href = (window as unknown as { hrefs: string[] }).hrefs[at];
        const v = document.createElement("video");
        return new Promise<number | string>((ok) => {
          v.addEventListener("loadedmetadata", () => ok(v.duration));
          v.addEventListener("error", () => ok("no video"));
          v.src = href;
        });
      }, i);
    expect(await play(0)).toBeCloseTo(24, 0);
    // the next save replaces the link: only the new one is kept
    await frame.click("dialog.vdlg .save-video");
    await expect.poll(() => links(frame)).toHaveLength(2);
    expect(await play(0)).toBe("no video");
    expect(await play(1)).toBeCloseTo(24, 0);
  });

  it("saves the video as a link, and opens a post page through the host once it is ready", async () => {
    const { page, frame } = await inHost(blocks());
    await frame.waitForSelector(".card");
    await frame.evaluate(() => {
      delete (Navigator.prototype as Partial<Navigator>).canShare;
    });
    await frame.click(".ctl .share");
    const first = ".menu:popover-open a >> nth=0";
    // before the video is ready, a tap opens nothing in the host either
    await frame.click(first, { force: true });
    expect(await page.evaluate(() => window.hostLog.links)).toEqual([]);
    await ready(frame);
    await frame.click(first);
    await expect.poll(() => page.evaluate(() => window.hostLog.links)).toEqual([POSTS[0]]);
    expect(await links(frame)).toEqual(["garmin-year-2025.mp4"]);
  });

  it("shows the error of a failed call", async () => {
    const { frame } = await inHost(null, undefined, "Give a whole year from 2000 to 2026");
    await frame.waitForSelector(".error");
    expect(await frame.innerText(".error")).toBe(
      "The year card could not open. Give a whole year from 2000 to 2026",
    );
  });
});
