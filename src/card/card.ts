/**
 * The year card page: story slides of one calendar year, and the same year drawn as a PNG to share.
 * It reads only the blocks the server wrote (or the chat sent), and makes no request.
 */
import type { YearCard } from "../year-card";
import { h } from "../page/dom";
import {
  addLanguages,
  CATALOGUES,
  formatter,
  LANGUAGE_NAMES,
  languageTexts,
  pickLang,
  savedLanguage,
  translator,
  translatorOf,
} from "../page/i18n";
import type { Fmt, Key, Units } from "../page/i18n";
import { en } from "../page/i18n/en";
import { type CardKey, cardEn } from "./i18n/en";
import { colourToken, icon } from "../page/icons";
import { downloadFile, inChat } from "../page/mcp-app";
import { drawStill } from "./draw";
import { postLinks, videoName } from "./share";
import { BRANDS, type Brand, UI_ICONS, type UiIcon } from "./ui-icons";
import { makeVideo, NoEncoder, type Video } from "./video";
import { SLIDE_S } from "./motion";
import { STYLES, type StyleId } from "./styles";
import { readSettings, type Settings } from "../page/settings";
import { openingTheme, store, THEMES, themeKey, token } from "../page/theme";

/** How long a slide shows, in ms. */
export const SLIDE_MS = 5000;
const UNITS: readonly Units[] = ["metric", "statute_us", "statute_uk"];

const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The card of a data block, or null when the block is not a card this page can show. */
export function readCard(
  data: unknown,
): { card: YearCard; units: Units; style: StyleId | undefined } | null {
  if (!isObject(data) || !isObject(data.card)) return null;
  const c = data.card;
  const lists = [c.sports, c.months, c.bests, c.weekdays];
  if (c.v !== 1 || typeof c.year !== "number" || !isObject(c.totals) || !isObject(c.streaks)) {
    return null;
  }
  if (!lists.every(Array.isArray)) return null;
  const units = UNITS.find((u) => u === data.units) ?? "metric";
  // the server writes this shape; a hand-edited file that keeps v 1 keeps its shape too
  const style = STYLES.find((id) => id === data.style);
  return { card: c as unknown as YearCard, units, style };
}

/** A text of the card: its own (card.*), or one it shares with the dashboard page. */
type T = (key: Key | CardKey, params?: Record<string, string | number>) => string;

const isCardKey = (key: string): key is CardKey => Object.hasOwn(cardEn, key);

/** The card texts of each language of the languages block; English is in the script. */
const CARD_TEXTS: Record<string, Partial<Record<CardKey, string>>> = {};

/** The page and card translators of a language as one. */
function cardTranslator(lang: string): T {
  const page = translator(lang);
  const own = translatorOf(lang, CARD_TEXTS[lang] ?? cardEn, cardEn);
  return (key, params) => (isCardKey(key) ? own(key, params) : page(key, params));
}

/** A sport by its page name ("Run"), else by its Garmin key. */
function sportName(t: T, sport: string): string {
  const key = `type.${sport}`;
  return Object.hasOwn(en, key) ? t(key as Key) : sport;
}

interface View {
  card: YearCard;
  t: T;
  fmt: Fmt;
  lang: string;
}

const monthName = (lang: string, month: string, style: "long" | "short") =>
  new Intl.DateTimeFormat(lang, { month: style, timeZone: "UTC" }).format(
    new Date(`${month}-01T00:00:00Z`),
  );
// 2024-01-01 is a Monday: the card's weekdays are Monday first
const dayName = (lang: string, i: number, style: "long" | "short") =>
  new Intl.DateTimeFormat(lang, { weekday: style, timeZone: "UTC" }).format(
    new Date(Date.UTC(2024, 0, 1 + i)),
  );

/** A number that counts up from 0 when its slide shows; `data-n` holds the end value. */
function counter(n: number | null, v: View, digits = 0): HTMLElement {
  return h(
    "span",
    { class: "count", "data-n": n ?? "", "data-d": digits },
    v.fmt.num(n ?? undefined, digits),
  );
}

const badge = (name: string) => h("span", { class: "badge" }, icon(name));
const head = (name: string, text: string) =>
  h("div", { class: "head" }, badge(name), h("h2", {}, text));
const sportStyle = (sport: string) => `--sc:var(--${colourToken(sport)})`;
const hoursOf = (v: View, hours: number | null | undefined) => v.fmt.num(hours ?? undefined, 0);

function coverage(v: View): HTMLElement | false {
  const c = v.card.covered;
  if (v.card.complete || !c) return false;
  return h(
    "span",
    { class: "cov" },
    v.t("card.partial", { from: v.fmt.day(c.from), to: v.fmt.day(c.to) }),
  );
}

interface Slide {
  id: string;
  /** A colour token. */
  colour: string;
  body: () => (Node | false)[];
}

const figure = (n: Node, label: string) =>
  h("div", {}, h("div", { class: "n" }, n), h("div", { class: "l" }, label));

/** A theme token's colour for the canvas, grey when the page has no such token. */
const col = (name: string) => token(name) || "#888";

/** A menu of the options, left out when there is only one. */
/** The slides that the card has data for, in order; a slide without data is left out. */
export function slidesOf(v: View): Slide[] {
  const { card, t, fmt, lang } = v;
  const tot = card.totals;
  if (!tot.sessions) {
    return [
      {
        id: "empty",
        colour: "accent",
        body: () => [
          h("div", { class: "year" }, String(card.year)),
          h("div", { class: "grow" }),
          h("p", { class: "sub" }, t("card.empty", { year: card.year })),
        ],
      },
    ];
  }
  const slides: Slide[] = [];
  const km = tot.km === null ? null : fmt.to.dist(tot.km);
  slides.push({
    id: "year",
    colour: "accent",
    body: () => [
      h("div", { class: "sub" }, t("card.yourYear")),
      h("div", { class: "year" }, String(card.year)),
      coverage(v),
      h("div", { class: "grow" }),
      h(
        "div",
        { class: "grid2" },
        figure(counter(tot.hours, v), t("card.hours")),
        figure(counter(tot.sessions, v), t("card.sessions")),
        figure(counter(tot.activeDays, v), t("card.activeDays")),
        figure(counter(km, v), fmt.unit.dist),
      ),
    ],
  });
  const sports = card.sports.filter((s) => (s.hours ?? 0) > 0).slice(0, 6);
  if (sports.length > 0) {
    const most = sports[0].hours ?? 1;
    slides.push({
      id: "sports",
      colour: colourToken(sports[0].sport),
      body: () => [
        head(sports[0].sport, t("card.sports")),
        h("div", { class: "grow" }),
        h(
          "div",
          { class: "split" },
          ...sports.map((s) =>
            h(
              "div",
              { style: sportStyle(s.sport) },
              icon(s.sport),
              h("span", {}, sportName(t, s.sport)),
              h("s", { style: `width:${Math.max(4, ((s.hours ?? 0) / most) * 100)}%` }),
              h("em", {}, `${hoursOf(v, s.hours)} h`),
            ),
          ),
        ),
        h("div", { class: "grow" }),
      ],
    });
  }
  const big = card.biggestMonth;
  if (big && card.months.length > 0) {
    const most = Math.max(...card.months.map((m) => m.hours ?? 0), 1);
    slides.push({
      id: "month",
      colour: "accent",
      body: () => [
        head("year", t("card.bigMonth")),
        h("div", { class: "big hl" }, monthName(lang, big.month, "long")),
        h("div", { class: "sub" }, `${hoursOf(v, big.hours)} ${t("card.hours")}`),
        h("div", { class: "grow" }),
        h(
          "div",
          { class: "cols months" },
          ...card.months.map((m) =>
            h(
              "span",
              {},
              m.covered === "none"
                ? h("s", { class: "none" })
                : h("s", {
                    class: m.month === big.month ? "top" : undefined,
                    style: `height:${((m.hours ?? 0) / most) * 100}%`,
                  }),
              monthName(lang, m.month, "short").slice(0, 1),
            ),
          ),
        ),
      ],
    });
  }
  const { weeks, days } = card.streaks;
  if (weeks || days) {
    const main = weeks ?? days!;
    const m = card.consistentMonth;
    slides.push({
      id: "streak",
      colour: "warn",
      body: () => [
        head("hiit", t(weeks ? "card.weeksRow" : "card.daysRow")),
        h("div", { class: "big hl" }, counter(main.length, v)),
        h(
          "div",
          { class: "sub" },
          t("card.range", { from: fmt.day(main.from), to: fmt.day(main.to) }),
        ),
        h("div", { class: "grow" }),
        weeks && days
          ? h("p", {}, t("card.longestDaily", { days: t("yr.days", { n: days.length }) }))
          : false,
        m
          ? h(
              "p",
              {},
              t("card.consistent", {
                month: monthName(lang, m.month, "long"),
                n: m.activeDays,
                days: m.days,
              }),
            )
          : false,
      ],
    });
  }
  const long = card.longest;
  if (long) {
    slides.push({
      id: "longest",
      colour: colourToken(long.sport),
      body: () => [
        head(long.sport, t("card.longest")),
        h("div", { class: "grow" }),
        h("div", { class: "big hl" }, fmt.hms(long.seconds ?? long.hours * 3600)),
        h(
          "div",
          { class: "sub" },
          [sportName(t, long.sport), long.km === null ? "" : fmt.dist(long.km)]
            .filter(Boolean)
            .join(" · "),
        ),
        h("div", { class: "foot" }, fmt.longDay(long.date)),
        h("div", { class: "grow" }),
      ],
    });
  }
  if (card.bests.length > 0) {
    slides.push({
      id: "bests",
      colour: "running",
      body: () => [
        head("running", t("card.bests")),
        h("div", { class: "grow" }),
        h(
          "div",
          { class: "pr" },
          ...card.bests.map((b) =>
            h(
              "div",
              {},
              h("span", {}, t(`d.${b.distance}` as Key)),
              h("b", {}, b.time),
              h("small", {}, b.beat ? t("card.beat", { time: b.beat }) : t("card.first")),
            ),
          ),
        ),
        h("div", { class: "grow" }),
      ],
    });
  }
  if (card.topWeekday !== null && card.weekdays.length === 7) {
    const most = Math.max(...card.weekdays, 1);
    const top = card.topWeekday;
    slides.push({
      id: "weekday",
      colour: "accent",
      body: () => [
        head("year", t("card.favDay")),
        h("div", { class: "big hl" }, dayName(lang, top, "long")),
        card.topTimeOfDay ? h("div", { class: "sub" }, t(`card.tod.${card.topTimeOfDay}`)) : false,
        h("div", { class: "grow" }),
        h(
          "div",
          { class: "cols days" },
          ...card.weekdays.map((n, i) =>
            h(
              "span",
              {},
              h("s", {
                class: i === top ? "top" : undefined,
                style: `height:${(n / most) * 100}%`,
              }),
              dayName(lang, i, "short"),
            ),
          ),
        ),
      ],
    });
  }
  slides.push({
    id: "summary",
    colour: "accent",
    body: () => [
      h("div", { class: "sub" }, t("card.summary", { year: card.year })),
      stripe(card),
      coverage(v),
      h("div", { class: "grow" }),
      h(
        "div",
        { class: "grid2" },
        figure(document.createTextNode(fmt.num(tot.hours ?? undefined)), t("card.hours")),
        figure(document.createTextNode(fmt.num(tot.sessions ?? undefined)), t("card.sessions")),
        figure(document.createTextNode(fmt.num(tot.activeDays ?? undefined)), t("card.activeDays")),
        figure(document.createTextNode(fmt.num(km ?? undefined)), fmt.unit.dist),
      ),
      h("div", { class: "grow" }),
      h("div", { class: "foot" }, t("card.made")),
    ],
  });
  return slides;
}

/** The sports as one bar, each by its share of the hours. */
function stripe(card: YearCard): HTMLElement {
  const total = card.sports.reduce((s, x) => s + (x.hours ?? 0), 0);
  return h(
    "div",
    { class: "stripe", "aria-hidden": "true" },
    ...card.sports
      .filter((s) => (s.hours ?? 0) > 0)
      .map((s) =>
        h("i", { style: `${sportStyle(s.sport)};width:${((s.hours ?? 0) / total) * 100}%` }),
      ),
  );
}

const reduced = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Counts each `.count` of a slide up to its value, in about 0.8 s. */
function countUp(slide: Element, fmt: Fmt): void {
  if (reduced()) return;
  for (const el of slide.querySelectorAll<HTMLElement>(".count")) {
    const end = Number(el.dataset.n);
    if (el.dataset.n === "" || !Number.isFinite(end)) continue;
    const digits = Number(el.dataset.d);
    const start = performance.now();
    const step = (now: number) => {
      const f = Math.min(1, (now - start) / 800);
      el.textContent = fmt.num(end * (1 - (1 - f) ** 3), digits);
      if (f < 1) requestAnimationFrame(step);
    };
    requestAnimationFrame(step);
  }
}

/** Saves the PNG: through the host in the chat when it offers it, else as a link download; always shows it. */
async function save(
  v: View,
  square: boolean,
  dialog: HTMLDialogElement,
  last: HTMLElement,
): Promise<void> {
  const canvas = drawStill(last, (n, d) => v.fmt.num(n, d), square);
  const url = canvas.toDataURL("image/png");
  const name = `garmin-year-${v.card.year}-${square ? "square" : "story"}.png`;
  const img = dialog.querySelector("img")!;
  img.src = url;
  img.alt = v.t("card.summary", { year: v.card.year });
  dialog.showModal();
  // the chat blocks a link download: the host saves the file when it offers that; else a link, which a
  // frame that allows downloads (the website demo) or a browser tab takes
  const saved =
    inChat() && (await downloadFile(name, "image/png", url.slice(url.indexOf(",") + 1)));
  if (!saved) h("a", { href: url, download: name }).click();
}

interface Blocks {
  data?: unknown;
  languages?: unknown;
  settings?: unknown;
}

/** Shows the card page from its blocks. */
export function showCard(blocks: Blocks): void {
  const app = document.getElementById("app")!;
  const read = readCard(blocks.data);
  if (!read) {
    app.replaceChildren(h("main", {}, h("p", { class: "error" }, cardEn["card.failed"])));
    return;
  }
  const settings: Settings = readSettings(blocks.settings);
  addLanguages(blocks.languages);
  for (const [code, own] of languageTexts(blocks.languages, cardEn)) CARD_TEXTS[code] = own;
  if (settings.languages && !settings.languages.includes("en")) delete LANGUAGE_NAMES.en;
  const root = document.documentElement;
  root.dataset.theme = openingTheme(settings, store.get("garmin-theme"));
  const savedStyle = store.get("garmin-card-style");
  // a style in the data only opens the card: the menu stays free
  root.dataset.style = read.style ?? STYLES.find((id) => id === savedStyle) ?? "classic";
  let choice = savedLanguage(store.get("garmin-lang")) ?? settings.language ?? "auto";
  const state = { at: 0, paused: false };
  /** The video made, and the one being made, with the language and theme they show. */
  let made: (Video & { key: string; url: string }) | null = null;
  let making: {
    key: string;
    promise: Promise<Video & { key: string; url: string }>;
    stop: AbortController;
  } | null = null;
  /**
   * The link of the last video saved as a link download. A browser that asks where to save reads
   * it only after the answer, so it is kept until the next one.
   */
  let savedUrl = "";
  /** Drops the video, made or being made: the language or the theme changed. */
  const forget = () => {
    making?.stop.abort();
    making = null;
    if (made) URL.revokeObjectURL(made.url);
    made = null;
    for (const x of document.querySelectorAll(".needs-video"))
      x.setAttribute("aria-disabled", "true");
  };

  const render = () => {
    forget();
    let lang = pickLang(choice, navigator.languages ?? [navigator.language]);
    if (!(lang in LANGUAGE_NAMES) || !(lang in CATALOGUES)) lang = Object.keys(LANGUAGE_NAMES)[0];
    root.lang = lang;
    const v: View = {
      card: read.card,
      t: cardTranslator(lang),
      fmt: formatter(lang, read.units),
      lang,
    };
    const { t } = v;
    document.title = t("card.title");
    const slides = slidesOf(v);
    state.at = Math.min(state.at, slides.length - 1);
    const bars = h(
      "div",
      { class: "bars", "aria-hidden": "true" },
      ...slides.map(() => h("i", {}, h("b"))),
    );
    const views = slides.map((s, i) =>
      h(
        "section",
        {
          class: `slide${i % 2 ? " alt" : ""}`,
          "data-slide": s.id,
          style: `--c:var(--${s.colour})`,
          role: "group",
          "aria-roledescription": "slide",
          "aria-label": t("card.slide", { n: i + 1, total: slides.length }),
        },
        ...s.body(),
      ),
    );
    const cardEl = h(
      "div",
      { class: "card", style: `--dur:${SLIDE_MS}ms` },
      bars,
      ...views,
      h(
        "div",
        { class: "tap" },
        h("button", {
          type: "button",
          class: "prev",
          "aria-label": t("card.prev"),
          onClick: () => go(state.at - 1),
        }),
        h("button", {
          type: "button",
          class: "next",
          "aria-label": t("card.next"),
          onClick: () => go(state.at + 1),
        }),
      ),
    );
    const pause = iconButton("pause", t("card.pause"), () => setPaused(!state.paused));
    pause.classList.add("pause");
    const dialog = h(
      "dialog",
      {},
      h("img", { alt: "" }),
      h("p", {}, t("card.saveHint")),
      h("div", { class: "acts" }, closeButton()),
    );
    /** Closes its window: a button, not a form, as a sandbox without allow-forms drops a submit. */
    function closeButton(): HTMLElement {
      const b = h("button", { type: "button", class: "close" }, t("card.close"));
      b.addEventListener("click", () => b.closest("dialog")!.close());
      return b;
    }
    const status = h("span", { role: "status" });
    const progress = h("progress", { max: 1, value: 0, hidden: true });
    const cancel = h(
      "button",
      { type: "button", class: "cancel", hidden: true, onClick: () => stopVideo() },
      t("card.cancel"),
    );
    /** Drops the video being made at once, with its status: a Cancel or a change of theme. */
    function stopVideo(): void {
      forget();
      status.textContent = "";
      progress.hidden = true;
      cancel.hidden = true;
    }
    const menuButton = (name: UiIcon, label: string, menu: () => HTMLElement) => {
      let built: HTMLElement | null = null;
      const b = iconButton(name, label, (click) => {
        if (!built) {
          built = menu();
          built.addEventListener("toggle", (e) => {
            if ((e as ToggleEvent).newState !== "closed") return;
            // the focus goes back to the button on its own (a popover's hide)
            b.setAttribute("aria-expanded", "false");
          });
          main.append(built);
        }
        // a second tap closes it; a pointer closes it already on pointerdown (light dismiss).
        // A key (detail 0) has no pointerdown: an old one, released off the button, does not count.
        if (built.matches(":popover-open")) built.hidePopover();
        else if (!wasOpen || click.detail === 0) openMenu(b, built);
        wasOpen = false;
      });
      let wasOpen = false;
      b.addEventListener("pointerdown", () => (wasOpen = built?.matches(":popover-open") ?? false));
      b.setAttribute("aria-haspopup", "menu");
      b.setAttribute("aria-expanded", "false");
      return b;
    };
    const image = menuButton("image", t("card.image"), () => {
      const failed = t("card.saveFailed");
      /** The message under the failure's (the video's), put back by the next save that works. */
      let covered = "";
      /** Saves an image; a failure (in the drawing) shows in the status until a save works. */
      const saveImage = (square: boolean) => {
        // closed here, not by the dialog, which a failure does not open
        m.hidePopover();
        save(v, square, dialog, views[views.length - 1]).then(
          () => {
            // a newer message (the video's) in its place stays
            if (status.textContent === failed) status.textContent = covered;
          },
          () => {
            if (status.textContent !== failed) covered = status.textContent;
            status.textContent = failed;
          },
        );
      };
      const m = menuOf([
        menuItem("story", t("card.saveStory"), () => saveImage(false), { class: "save-story" }),
        menuItem("square", t("card.saveSquare"), () => saveImage(true), { class: "save-square" }),
      ]);
      return m;
    });
    image.classList.add("image");
    const videoButton = h(
      "button",
      { type: "button", class: "main video", title: t("card.videoHint") },
      uiIcon("video"),
      h("span", {}, t("card.video")),
    );
    videoButton.addEventListener("click", () => {
      void film().then(showVideo, () => {});
    });
    const share = menuButton("share", t("card.share"), shareMenu);
    share.classList.add("share");
    // the first tap starts the video; the menu's entries switch on when it is ready
    share.addEventListener("click", () => void film().catch(() => {}));
    const themes = THEMES.filter(({ id }) => !settings.themes || settings.themes.includes(id));
    const themeButton =
      themes.length > 1 &&
      menuButton("palette", t("menu.theme"), () => {
        const m = menuOf(
          themes.map(({ id }) =>
            menuItem(
              null,
              t(themeKey(id)),
              () => {
                root.dataset.theme = id;
                store.set("garmin-theme", id);
                // the video has the colours of the theme it was made in
                stopVideo();
                for (const x of m.querySelectorAll<HTMLElement>("[role=menuitemradio]")) {
                  x.setAttribute("aria-checked", String(x.dataset.id === id));
                }
                m.hidePopover();
              },
              { checked: root.dataset.theme === id, id },
            ),
          ),
        );
        return m;
      });
    const styleButton = menuButton("layout", t("card.style"), () => {
      const m = menuOf(
        STYLES.map((id) =>
          menuItem(
            null,
            t(`card.style.${id}`),
            () => {
              root.dataset.style = id;
              store.set("garmin-card-style", id);
              // the video has the look of the style it was made in
              stopVideo();
              for (const x of m.querySelectorAll<HTMLElement>("[role=menuitemradio]")) {
                x.setAttribute("aria-checked", String(x.dataset.id === id));
              }
              m.hidePopover();
            },
            { checked: root.dataset.style === id, id },
          ),
        ),
      );
      return m;
    });
    styleButton.classList.add("style");
    const languages = Object.entries(LANGUAGE_NAMES);
    const languageButton =
      languages.length > 1 &&
      menuButton("globe", t("menu.language"), () =>
        menuOf(
          languages.map(([code, name]) =>
            menuItem(
              null,
              name,
              () => {
                choice = code;
                store.set("garmin-lang", code);
                render();
                document.querySelector<HTMLElement>(".ctl .lang")?.focus();
              },
              { checked: code === lang, id: code },
            ),
          ),
        ),
      );
    if (themeButton) themeButton.classList.add("theme");
    if (languageButton) languageButton.classList.add("lang");
    const controls = h(
      "div",
      { class: "ctl", role: "group", "aria-label": t("card.controls") },
      h("div", { class: "grp" }, pause),
      h("div", { class: "grp" }, image, videoButton, share),
      h("div", { class: "grp" }, styleButton, themeButton, languageButton),
    );
    const main = h(
      "main",
      {},
      h("div", { class: "stage" }, cardEl),
      controls,
      h("div", { class: "status" }, status, progress, cancel),
      dialog,
    );
    app.replaceChildren(main);

    /** The video of the card in this language and theme: made once, then kept. */
    function film(): Promise<Video & { url: string }> {
      const key = `${lang}|${root.dataset.theme}|${root.dataset.style}`;
      if (made?.key === key) return Promise.resolve(made);
      if (making?.key === key) return making.promise;
      forget();
      const stop = new AbortController();
      status.textContent = t("card.making");
      progress.value = 0;
      progress.hidden = false;
      cancel.hidden = false;
      const promise = makeVideo(
        views,
        { track: col("text"), fill: col("text") },
        (n, d) => v.fmt.num(n, d),
        stop.signal,
        (done) => {
          if (!stop.signal.aborted) progress.value = done;
        },
      )
        .then((video) => {
          // cancelled, or forgotten (a change of theme), while it finished: not kept
          if (stop.signal.aborted || making?.promise !== promise)
            throw new DOMException("The video was cancelled.", "AbortError");
          made = { key, ...video, url: URL.createObjectURL(video.blob) };
          status.textContent = t("card.ready");
          for (const x of main.querySelectorAll(".needs-video")) x.removeAttribute("aria-disabled");
          return made;
        })
        .catch((e: unknown) => {
          if (making?.promise === promise)
            status.textContent =
              e instanceof DOMException && e.name === "AbortError"
                ? ""
                : t(e instanceof NoEncoder ? "card.noVideo" : "card.videoFailed");
          throw e;
        })
        .finally(() => {
          if (making?.promise !== promise) return;
          making = null;
          progress.hidden = true;
          cancel.hidden = true;
        });
      making = { key, promise, stop };
      return promise;
    }

    /** Saves the video: through the host in the chat when it offers it, else as a link download. */
    async function saveVideo(video: Video & { url: string }): Promise<void> {
      const name = videoName(v.card.year, video.type);
      const saved = inChat() && (await downloadFile(name, video.type, await base64(video.blob)));
      if (saved) return;
      // its own link: the video's may be revoked meanwhile (a change of theme)
      URL.revokeObjectURL(savedUrl);
      savedUrl = URL.createObjectURL(video.blob);
      h("a", { href: savedUrl, download: name }).click();
    }

    function showVideo(video: Video & { url: string }): void {
      // two taps while it was being made: one window
      if (main.querySelector("dialog.vdlg")) return;
      const mb = (video.blob.size / 1e6).toFixed(1);
      const d = h(
        "dialog",
        { class: "vdlg" },
        h("video", {
          src: video.url,
          controls: true,
          muted: true,
          loop: true,
          playsinline: true,
          autoplay: !reduced(),
        }),
        h(
          "p",
          {},
          t("card.videoMeta", {
            format: video.type === "video/mp4" ? "MP4" : "WebM",
            size: v.fmt.num(Number(mb), 1),
            seconds: views.length * SLIDE_S,
          }),
        ),
        h(
          "div",
          { class: "acts" },
          h(
            "button",
            {
              type: "button",
              class: "main save-video",
              onClick: () => void saveVideo(video),
            },
            t("card.save"),
          ),
          closeButton(),
        ),
      );
      d.addEventListener("close", () => d.remove());
      main.append(d);
      d.showModal();
    }

    function shareMenu(): HTMLElement {
      const text = t("card.shareText", { year: v.card.year });
      const items: HTMLElement[] = [];
      if (typeof navigator.canShare === "function") {
        items.push(
          menuItem(
            "share",
            t("card.shareSheet"),
            () => {
              if (made) void shareFile(made, text);
            },
            { class: "sheet" },
          ),
        );
      }
      for (const link of postLinks(text)) {
        const a = h(
          "a",
          { href: link.url, target: "_blank", rel: "noopener noreferrer", role: "menuitem" },
          brandIcon(link.brand, link.colour),
          h("span", {}, link.name),
        );
        a.addEventListener("click", (e) => {
          // before the video is ready the link does nothing, also in the chat
          if (!made) {
            e.preventDefault();
            e.stopPropagation();
            return;
          }
          void saveVideo(made);
        });
        items.push(a);
      }
      const m = menuOf(items, items.length > 4 ? t("card.sheetNote") : t("card.linksNote"));
      for (const x of items) x.classList.add("needs-video");
      if (!made) for (const x of items) x.setAttribute("aria-disabled", "true");
      return m;
    }

    async function shareFile(video: Video & { url: string }, text: string): Promise<void> {
      const file = new File([video.blob], videoName(v.card.year, video.type), {
        type: video.type,
      });
      try {
        if (!navigator.canShare({ files: [file] })) throw new Error("no file sharing");
        await navigator.share({ files: [file], title: text, text });
      } catch (e) {
        // the user closed the sheet: nothing to say
        if (e instanceof DOMException && e.name === "AbortError") return;
        status.textContent = t("card.shareFailed");
      }
    }

    function setPaused(p: boolean): void {
      state.paused = p;
      cardEl.classList.toggle("paused", p);
      const label = t(p ? "card.play" : "card.pause");
      pause.replaceChildren(uiIcon(p ? "play" : "pause"));
      pause.setAttribute("aria-label", label);
      pause.title = label;
    }
    function go(i: number): void {
      if (i < 0 || i >= slides.length) return;
      state.at = i;
      views.forEach((s, n) => {
        s.classList.toggle("on", n === i);
        s.classList.remove("anim");
        s.setAttribute("aria-hidden", String(n !== i));
      });
      [...bars.children].forEach((b, n) => {
        b.className = n < i ? "done" : n === i ? "on" : "";
        // a new element restarts the fill animation
        b.replaceChildren(h("b"));
      });
      const now = views[i];
      void now.offsetWidth;
      now.classList.add("anim");
      countUp(now, v.fmt);
    }
    // the fill of the shown slide's bar ends: the next slide; the last one stays
    bars.addEventListener("animationend", () => go(state.at + 1));
    // a press longer than a tap pauses until it ends, and does not change the slide
    let pressed = 0;
    let held = false;
    // one timer per press: the timer of an earlier tap must not mark the next press held
    let timer = 0;
    cardEl.addEventListener("pointerdown", () => {
      pressed = performance.now();
      held = false;
      clearTimeout(timer);
      timer = window.setTimeout(() => {
        if (!pressed) return;
        held = true;
        cardEl.classList.add("paused");
      }, 300);
    });
    const release = () => {
      pressed = 0;
      clearTimeout(timer);
      if (held) cardEl.classList.toggle("paused", state.paused);
    };
    cardEl.addEventListener("pointerup", release);
    cardEl.addEventListener("pointercancel", release);
    cardEl.addEventListener(
      "click",
      (e) => {
        if (!held) return;
        held = false;
        e.stopPropagation();
      },
      true,
    );
    keys.go = go;
    keys.at = () => state.at;
    keys.toggle = () => setPaused(!state.paused);
    setPaused(state.paused);
    go(state.at);
  };

  document.addEventListener("keydown", (e) => {
    if (document.querySelector("dialog[open]") || e.altKey || e.ctrlKey || e.metaKey) return;
    // the arrow keys of a menu move between its entries, not between the slides
    const menu = e.target instanceof Element ? e.target.closest(".menu") : null;
    if (menu) return moveInMenu(menu, e);
    if (e.key === "ArrowRight") keys.go(keys.at() + 1);
    else if (e.key === "ArrowLeft") keys.go(keys.at() - 1);
    else if (
      e.key === " " &&
      (e.target === document.body || e.target === document.documentElement)
    ) {
      e.preventDefault();
      keys.toggle();
    } else return;
  });
  render();
}

/** The keys act on the card that shows now; render sets these. */
const keys: { go: (i: number) => void; at: () => number; toggle: () => void } = {
  go: () => {},
  at: () => 0,
  toggle: () => {},
};

const SVG = "http://www.w3.org/2000/svg";

function svgOf(viewBox: string, cls: string, d: string): SVGElement {
  const svg = document.createElementNS(SVG, "svg");
  svg.setAttribute("viewBox", viewBox);
  svg.setAttribute("aria-hidden", "true");
  svg.setAttribute("class", cls);
  const path = document.createElementNS(SVG, "path");
  path.setAttribute("d", d);
  svg.append(path);
  return svg;
}

const uiIcon = (name: UiIcon) => svgOf("0 0 16 16", "ui", UI_ICONS[name]);

/** A brand mark in its colour; a black mark takes the text colour, so it shows on a dark theme. */
function brandIcon(brand: Brand, colour: string | null): SVGElement {
  const svg = svgOf("0 0 24 24", "brand", BRANDS[brand]);
  svg.setAttribute("style", `--b:${colour ?? "var(--text)"}`);
  return svg;
}

/** A round button with an icon; its label is for a screen reader and the hover tip. */
function iconButton(
  name: UiIcon,
  label: string,
  onClick: (e: MouseEvent) => void,
): HTMLButtonElement {
  return h("button", { type: "button", "aria-label": label, title: label, onClick }, uiIcon(name));
}

/** A menu entry; `checked` makes it one choice of several. */
function menuItem(
  name: UiIcon | null,
  label: string,
  onClick: () => void,
  { checked, id, class: cls }: { checked?: boolean; id?: string; class?: string } = {},
): HTMLButtonElement {
  return h(
    "button",
    {
      type: "button",
      class: cls,
      "data-id": id,
      role: checked === undefined ? "menuitem" : "menuitemradio",
      "aria-checked": checked === undefined ? undefined : String(checked),
      onClick,
    },
    name && uiIcon(name),
    h("span", {}, label),
  );
}

function menuOf(items: HTMLElement[], note?: string): HTMLElement {
  const m = h("div", { class: "menu", popover: "auto", role: "menu" }, ...items);
  if (note) m.append(h("p", {}, note));
  return m;
}

/** Opens a menu next to its button, inside the screen, with the focus on its first entry. */
function openMenu(button: HTMLElement, menu: HTMLElement): void {
  menu.showPopover({ source: button });
  const r = button.getBoundingClientRect();
  const { offsetWidth: mw, offsetHeight: mh } = menu;
  menu.style.left = `${Math.max(8, Math.min(innerWidth - mw - 8, r.left + r.width / 2 - mw / 2))}px`;
  // above the button when it fits, else below it, never past the bottom of the screen
  const above = r.top - mh - 8;
  const top = above >= 8 ? above : Math.min(r.bottom + 8, innerHeight - mh - 8);
  menu.style.top = `${Math.max(8, top)}px`;
  menu.style.maxHeight = `${innerHeight - 16}px`;
  button.setAttribute("aria-expanded", "true");
  menu.querySelector<HTMLElement>("button, a")?.focus();
}

/** The arrow keys, Home and End move between the entries of a menu. */
function moveInMenu(menu: Element, e: KeyboardEvent): void {
  const items = [...menu.querySelectorAll<HTMLElement>("button, a")];
  const at = items.indexOf(document.activeElement as HTMLElement);
  const to =
    e.key === "ArrowDown" || e.key === "ArrowRight"
      ? (at + 1) % items.length
      : e.key === "ArrowUp" || e.key === "ArrowLeft"
        ? (at - 1 + items.length) % items.length
        : e.key === "Home"
          ? 0
          : e.key === "End"
            ? items.length - 1
            : -1;
  if (to < 0) return;
  e.preventDefault();
  items[to].focus();
}

/** The base64 of a file, for the host's download. */
async function base64(blob: Blob): Promise<string> {
  const url = await new Promise<string>((resolve, reject) => {
    const r = new FileReader();
    r.addEventListener("load", () => resolve(r.result as string));
    r.addEventListener("error", () => reject(r.error));
    r.readAsDataURL(blob);
  });
  return url.slice(url.indexOf(",") + 1);
}
