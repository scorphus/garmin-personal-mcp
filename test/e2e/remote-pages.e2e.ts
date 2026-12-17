import { once } from "node:events";
import { readFileSync } from "node:fs";
import { copyFile, mkdtemp, writeFile } from "node:fs/promises";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Browser, Page } from "playwright-core";
import { afterAll, afterEach, beforeAll, expect, it } from "vitest";
import { main } from "../../src/remote-http";
import { cardPage, type YearCard } from "../../src/year-card";
import { closePages, launch, pageFile } from "./page";

const TOKEN = "a".repeat(40);
const card: YearCard = {
  v: 1,
  year: 2025,
  covered: { from: "2025-01-01", to: "2025-12-31" },
  complete: true,
  totals: { sessions: 10, activeDays: 10, km: 100, hours: 12, ascentM: 500 },
  sports: [{ sport: "running", sessions: 10, km: 100, hours: 12 }],
  months: Array.from({ length: 12 }, (_, i) => ({
    month: `2025-${String(i + 1).padStart(2, "0")}`,
    covered: "all" as const,
    hours: 1,
  })),
  biggestMonth: null,
  consistentMonth: null,
  streaks: { days: null, weeks: null },
  longest: null,
  bests: [],
  weekdays: [1, 1, 1, 1, 1, 1, 1],
  topWeekday: null,
  topTimeOfDay: null,
};

let browser: Browser;
let server: Server;
let base: string;

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), "remote-pages-"));
  await copyFile(pageFile(), join(dir, "garmin-dashboard.html"));
  const template = readFileSync("dist/year-card.html", "utf8");
  await writeFile(join(dir, "garmin-year-2025.html"), cardPage(template, card, {}, {}).page);
  server = main({ MCP_API_TOKEN: TOKEN, PORT: "0", GARMIN_DATA_DIR: dir });
  await once(server, "listening");
  base = `http://localhost:${(server.address() as AddressInfo).port}`;
  browser = await launch();
});
afterEach(() => closePages(browser));
afterAll(async () => {
  server.close();
  await browser?.close();
});

async function open(path: string): Promise<{ page: Page; errors: string[] }> {
  const context = await browser.newContext({
    extraHTTPHeaders: { Authorization: `Bearer ${TOKEN}` },
    reducedMotion: "reduce",
  });
  const page = await context.newPage();
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(`pageerror: ${e.message}`));
  page.on("console", (m) => {
    if (m.type() === "error") errors.push(`console: ${m.text()}`);
  });
  const answer = await page.goto(`${base}${path}`);
  expect(answer?.headers()["content-security-policy"]).toMatch(/^sandbox allow-scripts/);
  return { page, errors };
}

it("runs the dashboard in a sandbox with an origin of its own", async () => {
  const { page, errors } = await open("/dashboard");
  await page.waitForSelector("#app > *");
  expect(await page.evaluate(() => window.origin)).toBe("null");
  expect(errors).toEqual([]);
});

it("runs the year card in a sandbox that still saves an image and opens a link", async () => {
  const { page, errors } = await open("/year-card");
  await page.waitForSelector("[data-slide].on");
  expect(await page.evaluate(() => window.origin)).toBe("null");
  await page.click(".ctl .image");
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.click(".menu:popover-open .save-story"),
  ]);
  expect(download.suggestedFilename()).toBe("garmin-year-2025-story.png");
  const [popup] = await Promise.all([
    page.context().waitForEvent("page"),
    page.evaluate((url) => {
      Object.assign(document.createElement("a"), { href: url, target: "_blank" }).click();
    }, `${base}/health`),
  ]);
  await popup.waitForLoadState();
  expect(await popup.evaluate(() => window.origin)).toBe(base);
  expect(errors).toEqual([]);
});
