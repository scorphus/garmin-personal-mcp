import { join } from "node:path";
import type { CallToolResult, McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";
import type { DayRange, YearSummary } from "./analytics/year";
import type { GarminDashboard } from "./dashboard";
import { STYLES, type StyleId } from "./card/styles";
import { CARD_BUILT_IN } from "./card/i18n/built-in";
import { type DashboardWriter, languagesOf, readBlock, styled, writeBlock } from "./dashboard-page";
import { FIRST_YEAR, localToday, reviewYear } from "./dates";
import type { Settings } from "./page/settings";
import { isObject, MODEL_ONLY, writeAtomically } from "./tools";
import { yearOf } from "./year-review";

const CARD_URI = "ui://garmin-personal/year-card.html";
const CARD_MIME = "text/html;profile=mcp-app";
const UNITS = ["metric", "statute_us", "statute_uk"];

/**
 * What the year card shows, and nothing more: the file is made to be shared. No activity name, id,
 * place, load, HRV or resting HR. A value that the cache does not hold is null, never 0.
 */
export interface YearCard {
  readonly v: 1;
  readonly year: number;
  /** The days of the year that the cache holds, null with none; `complete` when it holds them all. */
  readonly covered: DayRange | null;
  readonly complete: boolean;
  readonly totals: {
    readonly sessions: number | null;
    readonly activeDays: number | null;
    readonly km: number | null;
    readonly hours: number | null;
    readonly ascentM: number | null;
  };
  /** Most hours first. */
  readonly sports: readonly {
    readonly sport: string;
    readonly sessions: number;
    readonly km: number | null;
    readonly hours: number | null;
  }[];
  readonly months: readonly {
    readonly month: string;
    readonly covered: "all" | "part" | "none";
    readonly hours: number | null;
  }[];
  readonly biggestMonth: { readonly month: string; readonly hours: number | null } | null;
  readonly consistentMonth: {
    readonly month: string;
    readonly activeDays: number;
    readonly days: number;
  } | null;
  readonly streaks: {
    readonly days: (DayRange & { readonly length: number }) | null;
    readonly weeks: (DayRange & { readonly length: number }) | null;
  };
  readonly longest: {
    readonly date: string;
    readonly sport: string;
    readonly hours: number;
    /** Cards of older versions do not have it. */
    readonly seconds?: number;
    readonly km: number | null;
  } | null;
  /** The best time of the year per distance; `beat`: the time of the year that it beat, null for the first. */
  readonly bests: readonly {
    readonly distance: string;
    readonly date: string;
    readonly time: string;
    readonly beat: string | null;
  }[];
  /** The sessions of each weekday, Monday first. */
  readonly weekdays: readonly number[];
  readonly topWeekday: number | null;
  readonly topTimeOfDay: "morning" | "afternoon" | "evening" | "night" | null;
}

/** The record distances of the card, in this order; others are left out. */
const DISTANCES = ["1k", "mile", "5k", "10k", "half", "marathon"];

const streak = (s: YearSummary["streaks"]["days"]) =>
  s ? { from: s.from, to: s.to, length: s.length } : null;

/** The days of the recap that the cache does not have, without today: a dashboard update adds it. */
export const missingOf = (y: YearSummary, today?: string) =>
  y.coverage.missing.filter((r) => r.from !== today);

/** The month with the most hours, first on a tie; null when no month has any. The recap's own top
 * month can be the one with the most load, which the card neither shows nor names. */
function mostHours(y: YearSummary): YearCard["biggestMonth"] {
  let top: YearSummary["months"][number] | undefined;
  for (const m of y.months) if ((m.hours ?? 0) > (top?.hours ?? 0)) top = m;
  return top ? { month: top.month, hours: top.hours } : null;
}

/**
 * The recap reduced to what the card shows. Built field by field, so a new recap field never leaks
 * into it. `today` is the day the recap ends on: a gap of today only leaves the year complete.
 */
export function cardOf(y: YearSummary, today?: string): YearCard {
  const { totals: t, streaks, longest, mostConsistentMonth: m, rhythm } = y;
  return {
    v: 1,
    year: y.year,
    covered: y.coverage.activities ? { ...y.coverage.activities } : null,
    complete: y.coverage.activities !== null && missingOf(y, today).length === 0,
    totals: {
      sessions: t.activities,
      activeDays: t.activeDays,
      km: t.km,
      hours: t.hours,
      ascentM: t.ascentM,
    },
    sports: y.sports.map(({ sport, sessions, km, hours }) => ({ sport, sessions, km, hours })),
    months: y.months.map(({ month, covered, hours }) => ({ month, covered, hours })),
    biggestMonth: mostHours(y),
    consistentMonth: m ? { month: m.month, activeDays: m.activeDays, days: m.days } : null,
    streaks: { days: streak(streaks.days), weeks: streak(streaks.weeks) },
    longest: longest
      ? {
          date: longest.date,
          sport: longest.sport,
          hours: longest.hours,
          seconds: longest.seconds,
          km: longest.km,
        }
      : null,
    bests: DISTANCES.flatMap((distance) => {
      const best = y.records[distance]?.at(-1);
      return best ? [{ distance, date: best.date, time: best.time, beat: best.previous }] : [];
    }),
    weekdays: [...rhythm.weekdays],
    topWeekday: rhythm.topWeekday,
    topTimeOfDay: rhythm.topTimeOfDay,
  };
}

/** The settings that the card keeps: the look only. The page's title, headline and choices stay out of a shared file. */
function cardSettings(s: Settings): Settings {
  const { theme, themes, language, languages } = s;
  return Object.fromEntries(
    Object.entries({ theme, themes, language, languages }).filter(([, v]) => v !== undefined),
  );
}

/** The blocks of a card page: what the page shows, in the chat or from the file. */
export interface CardBlocks {
  data: { card: YearCard; units?: string; style?: StyleId };
  languages: unknown;
  settings: Settings;
}

/** The card page from its template, with the card, the units, the opening style and the languages of the settings. */
export function cardPage(
  template: string,
  card: YearCard,
  settings: Settings,
  profile: unknown,
  style?: StyleId,
) {
  const p = isObject(profile) ? profile : {};
  const units = typeof p.units === "string" && UNITS.includes(p.units) ? p.units : undefined;
  const look = cardSettings(settings);
  let page = styled(template, look);
  // each language with the card's own texts, which the dashboard's catalogues do not have
  const languages = Object.entries(languagesOf(look, p.locale)).map(([code, texts]) => [
    code,
    { ...texts, ...CARD_BUILT_IN[code] },
  ]);
  page = writeBlock(page, "languages", Object.fromEntries(languages));
  page = writeBlock(page, "data", {
    card,
    ...(units ? { units } : {}),
    ...(style ? { style } : {}),
  });
  const blocks: CardBlocks = {
    data: readBlock(page, "data") as CardBlocks["data"],
    languages: readBlock(page, "languages"),
    settings: look,
  };
  return { page, blocks };
}

export interface CardResult {
  /** The card file. */
  readonly path: string;
  readonly card: YearCard;
  /** The days of the year that the cache does not have, without today. */
  readonly missing: readonly DayRange[];
  readonly blocks: CardBlocks;
}

/** Makes the year card file from the local cache: no Garmin call. */
export class YearCards {
  constructor(
    private readonly dashboard: Pick<GarminDashboard, "readCached" | "load">,
    private readonly writer: Pick<DashboardWriter, "settings">,
    private readonly dataDir: string,
    private readonly template: () => Promise<string>,
  ) {}

  async write(
    options: { year?: number; path?: string; style?: StyleId } = {},
  ): Promise<CardResult> {
    const today = localToday();
    const year = options.year ?? reviewYear(today);
    // the settings first: a mistyped page path stops here, before any file is written
    const settings = await this.writer.settings(options.path);
    const cached = await this.dashboard.readCached(`${year}-01-01`, today);
    const recap = yearOf(cached, settings, year, today);
    const card = cardOf(recap, today);
    const { page, blocks } = cardPage(
      await this.template(),
      card,
      settings,
      await this.dashboard.load(),
      options.style,
    );
    const path = join(this.dataDir, `garmin-year-${year}.html`);
    await writeAtomically(path, page);
    return { path, card, missing: missingOf(recap, today), blocks };
  }
}

const thisYear = () => Number(localToday().slice(0, 4));

/** Registers showYearCard and the card page that the chat shows. */
export function registerYearCard(
  server: McpServer,
  cards: YearCards,
  template: () => Promise<string>,
): void {
  server.registerTool(
    "showYearCard",
    {
      title: "Year card",
      description: [
        "A shareable card of a calendar year, from the local cache, with no Garmin call: animated slides",
        "(hours, km, sessions, sports, the biggest month, streaks, the longest session, running bests,",
        "the favourite weekday) and buttons that save it as a video or an image. It has no activity names, places,",
        "loads, HRV or resting HR. Writes the card as a file, garmin-year-<year>.html in the data dir, and",
        "shows it in the chat in clients that show apps. Returns the file path and `missing`, the days of",
        "the year before today that the cache does not have: the card then says which days it covers. To add them,",
        "use `getYearReview` first. For the numbers themselves, use `getYearReview`.",
      ].join("\n"),
      inputSchema: z.object({
        year: z
          .number({ error: () => `Give a whole year from ${FIRST_YEAR} to ${thisYear()}` })
          .int()
          .min(FIRST_YEAR)
          .refine((y) => y <= thisYear())
          .describe(
            `Calendar year, ${FIRST_YEAR} to this year; default this year (the year before until 14 January)`,
          )
          .optional(),
        path: z
          .string()
          .describe(
            "The dashboard page whose theme, languages, sports and excluded data apply; it must exist; relative paths are inside the data dir; default: the page garmin-dashboard.html, when there is one",
          )
          .optional(),
        style: z
          .enum(STYLES)
          .describe(
            `The look of the card: ${STYLES.join(", ")}. The card opens in it, and the viewer can pick another; default: the style picked last on the card, else classic`,
          )
          .optional(),
      }),
      _meta: { ui: { ...MODEL_ONLY.ui, resourceUri: CARD_URI } },
    },
    async (a): Promise<CallToolResult> => {
      const { path, card, missing, blocks } = await cards.write(a);
      const reply = { path, year: card.year, sessions: card.totals.sessions, missing };
      // the blocks are for the page only: hosts keep structuredContent out of the model's context
      return {
        content: [{ type: "text" as const, text: JSON.stringify(reply) }],
        structuredContent: { ...blocks },
      };
    },
  );

  server.registerResource(
    "Year card",
    CARD_URI,
    { mimeType: CARD_MIME, description: "The year card page that showYearCard fills" },
    async () => ({ contents: [{ uri: CARD_URI, mimeType: CARD_MIME, text: await template() }] }),
  );
}
