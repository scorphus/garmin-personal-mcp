import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Profile } from "@garmin/fitsdk";
import { describe, expect, it, vi } from "vitest";
import {
  addLanguages,
  CATALOGUES,
  formatter,
  LANGUAGE_NAMES,
  languageName,
  pickLang,
  savedLanguage,
  translator,
  widgetText,
} from "../../src/page/i18n";
import { BUILT_IN } from "../../src/page/i18n/built-in";
import { en } from "../../src/page/i18n/en";
import { typeName } from "../../src/page/widgets/ui";

const names = (s: string) => (s.match(/\{\w+\}/g) ?? []).toSorted();
const ALL = { en, ...BUILT_IN };
// the built-in languages come from the page's languages block, as the server writes it
addLanguages(BUILT_IN);

describe("catalogues", () => {
  it("uses each text of the English catalogue in the page code", () => {
    const files = execFileSync(
      "git",
      // new files too; ignored ones (an agent's local copies) stay out
      [
        "ls-files",
        "-z",
        "--cached",
        "--others",
        "--exclude-standard",
        "--",
        "src/page",
        "src/card",
      ],
      { encoding: "utf8" },
    )
      .split("\0")
      .filter((f) => /\.(ts|html|css)$/.test(f) && !f.startsWith("src/page/i18n/locales/"));
    const code = files.map((f) => readFileSync(f, "utf8")).join("\n");
    // keys built at run time: `prefix.${...}` or "prefix." + ...; the three groups of garminWord
    // (src/page/widgets/ui.ts) build theirs as `${group}.${word}`, which the pattern cannot see
    const prefixes = [
      ...code.matchAll(/[`"']([A-Za-z]\w*(?:\.\w+)*\.)(?:\$\{|["']\s*\+)/g),
      ...["hrvStatus.", "lapType.", "teLabel."].map((p) => [p, p]),
    ].map((m) => m[1]);
    const unused = Object.keys(en).filter(
      (k) =>
        !['"', "'", "`"].some((q) => code.includes(q + k + q)) &&
        !prefixes.some((p) => k.startsWith(p)),
    );
    expect(unused).toEqual([]);
  });

  it("has only English in the page script", async () => {
    vi.resetModules();
    const fresh = await import("../../src/page/i18n");
    expect(Object.keys(fresh.CATALOGUES)).toEqual(["en"]);
  });

  it("names a language of a block by its own name, and keeps a block's texts over the built-in ones", () => {
    addLanguages({ it: { title: "Il mio allenamento" } });
    expect(translator("it")("title")).toBe("Il mio allenamento");
    expect(translator("it")("na")).toBe("n/d");
    addLanguages(BUILT_IN);
  });

  it("ignores a block that is not an object, bad codes, and texts that are not strings or keys of en", () => {
    const before = Object.keys(CATALOGUES);
    addLanguages(null);
    addLanguages("de");
    addLanguages({ German: { title: "x" }, fr: null, es: "x" });
    expect(Object.keys(CATALOGUES)).toEqual(before);
    addLanguages({ xx: { na: "-", title: 5, nope: "y" } });
    expect(translator("xx")("na")).toBe("-");
    expect(translator("xx")("title")).toBe(en.title);
    // a code with no catalogue at all: English
    expect(translator("zz")("title")).toBe(en.title);
    expect(CATALOGUES.xx).not.toHaveProperty("nope");
    delete CATALOGUES.xx;
    delete LANGUAGE_NAMES.xx;
  });

  it("names a language by its own name, or by its code when the browser cannot", () => {
    expect(languageName("de")).toBe("Deutsch");
    expect(languageName("!!")).toBe("!!");
  });

  it.each(Object.entries(ALL))("%s has exactly the keys of en, none empty", (_, catalogue) => {
    expect(Object.keys(catalogue).toSorted()).toEqual(Object.keys(en).toSorted());
    expect(Object.values(catalogue).filter((v) => v.trim() === "")).toEqual([]);
  });

  it.each(Object.entries(BUILT_IN))(
    "%s has its own non-empty text for the Recovery trend",
    (_, catalogue) => {
      for (const key of ["w.recoveryTrend", "rt.note"] as const) {
        expect(catalogue[key].trim(), key).not.toBe("");
        expect(catalogue[key], key).not.toBe(en[key]);
      }
    },
  );

  it.each(Object.entries(ALL))("%s keeps every {placeholder} of en", (_, catalogue) => {
    for (const [key, text] of Object.entries(en)) {
      expect([key, names(catalogue[key as keyof typeof en])]).toEqual([key, names(text)]);
    }
  });

  // the left-out texts say the rule of implausible(): a Garmin load keeps a session only for a moving
  // time, and strength and racket sports count their total time; none says these sessions have no load
  it.each([
    ["en", "moving time", "racket", "without a Garmin load", "have no Garmin load"],
    ["de", "Bewegungszeit", "Rückschlagsport", "ohne Garmin-Belastung", "keine Garmin-Belastung"],
    ["es", "tiempo en movimiento", "raqueta", "sin carga de Garmin", "no tienen carga de Garmin"],
    ["fr", "temps en mouvement", "raquette", "sans charge Garmin", "n'ont pas de charge Garmin"],
    ["it", "tempo in movimento", "racchetta", "senza carico Garmin", "non hanno un carico Garmin"],
    ["pt", "tempo em movimento", "raquete", "sem carga da Garmin", "não têm carga da Garmin"],
  ] as const)(
    "%s says the left-out rule with the moving time and the racket sports",
    (lang, moving, racket, oldYear, oldBanner) => {
      const catalogue = lang === "en" ? en : BUILT_IN[lang];
      if (!catalogue) throw new Error(`no catalogue ${lang}`);
      const texts = [...catalogue["yr.unlikely"].split("|"), catalogue["odd.text"]];
      expect(texts).toHaveLength(3);
      expect(texts.map((s) => [s.includes(moving), s.includes(racket)])).toEqual([
        [true, true],
        [true, true],
        [true, true],
      ]);
      expect(catalogue["yr.unlikely"]).not.toContain(oldYear);
      expect(catalogue["odd.text"]).not.toContain(oldBanner);
    },
  );
});

describe("sport names", () => {
  it("has a text for every sport of the FIT SDK, the name of its board", () => {
    const sports = Object.values(Profile.types.sport).filter((s) => s !== "all");
    expect(sports.filter((s) => !(`type.${s}` in en))).toEqual([]);
  });

  it("names a board in the page language, or by its key when it has no text", () => {
    expect(typeName(translator("it"), "alpineSkiing")).toBe("Sci alpino");
    expect(typeName(translator("en"), "hiit")).toBe("HIIT");
    expect(typeName(translator("en"), "newSport")).toBe("newSport");
  });
});

describe("savedLanguage", () => {
  // the storage is shared by every page and can be edited: only a language of this page's menu counts
  it.each([
    ["it", "it"],
    ["en", "en"],
    ["auto", "auto"],
    ["xx", undefined],
    ["constructor", undefined],
    ["__proto__", undefined],
    ["", undefined],
    [null, undefined],
  ])("%j gives %j", (saved, expected) => {
    expect(savedLanguage(saved)).toBe(expected);
  });

  it("drops a language that the page took out of its menu", () => {
    const name = LANGUAGE_NAMES.en;
    delete LANGUAGE_NAMES.en;
    try {
      expect(savedLanguage("en")).toBeUndefined();
    } finally {
      LANGUAGE_NAMES.en = name!;
    }
  });
});

describe("pickLang", () => {
  it("uses the chosen language, then the browser languages, then English", () => {
    expect(pickLang("it", ["en-US"])).toBe("it");
    expect(pickLang("auto", ["ja-JP", "it-IT", "en"])).toBe("it");
    expect(pickLang("auto", ["ja-JP"])).toBe("en");
    expect(pickLang("xx", [])).toBe("en");
  });

  // a hand-edited settings block or localStorage must not blank the page
  const INHERITED = ["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"];

  it.each(INHERITED)("does not take the inherited key %s as a chosen language", (key) => {
    expect(pickLang(key, ["ja-JP"])).toBe("en");
    expect(pickLang(key, ["it-IT"])).toBe("it");
  });

  it.each(INHERITED)("does not match the inherited key %s as a browser language", (key) => {
    expect(pickLang("auto", [key])).toBe("en");
    expect(pickLang("auto", [key, "it"])).toBe("it");
  });

  it("keeps a real code, a full tag as its language, and treats the empty string as none", () => {
    expect(pickLang("it", [])).toBe("it");
    expect(pickLang("auto", ["it-IT"])).toBe("it");
    expect(pickLang("auto", ["IT"])).toBe("it");
    expect(pickLang("", [])).toBe("en");
    expect(pickLang("", ["it"])).toBe("it");
  });
});

describe("translator", () => {
  it("fills placeholders", () => {
    expect(translator("en")("window.last", { n: 4 })).toBe("Last 4 weeks");
    expect(translator("it")("window.last", { n: 4 })).toBe("Ultime 4 settimane");
  });
});

describe("translator with an inherited key", () => {
  // Intl.PluralRules("constructor") throws, which blanked the whole page
  it.each(["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf"])(
    "falls back to English for %s",
    (key) => {
      const t = translator(key);
      expect(t("window.last", { n: 4 })).toBe("Last 4 weeks");
      expect(t("kpi.totals", { distance: "5 km", time: "1h", n: 1 })).toBe("5 km · 1h · 1 session");
    },
  );

  it("falls back to English for an unknown code, and the empty string", () => {
    expect(translator("xx")("window.last", { n: 4 })).toBe("Last 4 weeks");
    expect(translator("")("window.last", { n: 4 })).toBe("Last 4 weeks");
  });
});

describe("plurals", () => {
  it("picks the singular or plural form of a text with {n}", () => {
    expect(translator("en")("kpi.totals", { distance: "5 km", time: "1h", n: 1 })).toBe(
      "5 km · 1h · 1 session",
    );
    expect(translator("en")("kpi.totals", { distance: "5 km", time: "1h", n: 2 })).toBe(
      "5 km · 1h · 2 sessions",
    );
    expect(translator("it")("ss.count", { n: 1 })).toBe("1 esercizio");
    expect(translator("it")("ss.count", { n: 3 })).toBe("3 esercizi");
  });
});

describe("formatter", () => {
  it("formats numbers and dates in the page language", () => {
    expect(formatter("en").num(1234.5, 1)).toBe("1,234.5");
    // Italian groups thousands from 5 digits
    expect(formatter("it").num(1234.5, 1)).toBe("1234,5");
    expect(formatter("it").num(12345.5, 1)).toBe("12.345,5");
    expect(formatter("en").day("2026-10-26")).toBe("Oct 26");
    expect(formatter("it").day("2026-10-26")).toBe("26 ott");
  });

  it("shows metric data in the units of the Garmin profile", () => {
    const m = formatter("en");
    const us = formatter("en", "statute_us");
    const uk = formatter("en", "statute_uk");
    expect([m.dist(5), us.dist(5), uk.dist(5)]).toEqual(["5.0 km", "3.1 mi", "3.1 mi"]);
    expect([m.pace(300), us.pace(300), uk.pace(300)]).toEqual(["5:00/km", "8:03/mi", "8:03/mi"]);
    expect([m.speed(30), us.speed(30)]).toEqual(["30.0 km/h", "18.6 mph"]);
    expect([m.elev(100), us.elev(100), uk.elev(100)]).toEqual(["100 m", "328 ft", "100 m"]);
    expect([m.mass(100), us.mass(100), uk.mass(100)]).toEqual(["100.0 kg", "220.5 lb", "220.5 lb"]);
    expect([m.swimPace(110), us.swimPace(110), uk.swimPace(110)]).toEqual([
      "1:50/100 m",
      "1:41/100 yd",
      "1:50/100 m",
    ]);
    expect(us.to.dist(1.609344)).toBeCloseTo(1);
    expect(us.unit).toMatchObject({ dist: "mi", pace: "/mi", mass: "lb", elev: "ft" });
  });

  it("shows metric for a measurement system it does not know", () => {
    expect(formatter("en", "nautical" as never).dist(5)).toBe("5.0 km");
  });

  // an inherited key gave "undefined" (toString) or a RangeError (constructor) in place of "n/a"
  it.each(["constructor", "__proto__", "toString", "hasOwnProperty", "valueOf", ""])(
    "writes a missing value as n/a, never undefined, for the bad language %j",
    (key) => {
      const f = formatter(key);
      expect(f.num(undefined)).toBe("n/a");
      expect(f.dist(undefined)).toBe("n/a");
      expect(f.hms(undefined)).toBe("n/a");
      expect(f.num(1234.5, 1)).toBe("1,234.5");
    },
  );

  it("writes a missing value as n/a", () => {
    expect(formatter("en", "statute_us").dist(undefined)).toBe("n/a");
    expect(formatter("en", "statute_us").pace(Number.NaN)).toBe("n/a");
    expect(formatter("en", "statute_us").swimPace(undefined)).toBe("n/a");
    expect(formatter("en").hms(undefined)).toBe("n/a");
    expect(formatter("en").num(undefined)).toBe("n/a");
    expect(formatter("en").num(Number.NaN)).toBe("n/a");
    expect(formatter("en").longDay(undefined)).toBe("n/a");
    expect(formatter("en").hours(undefined)).toBe("n/a");
  });

  it("writes durations and paces", () => {
    const f = formatter("en");
    expect(f.hms(3723)).toBe("1:02:03");
    expect(f.hms(307)).toBe("5:07");
    expect(f.hours(5400)).toBe("1h 30m");
    expect(f.pct(12.34)).toBe("+12%");
    expect(f.pct(-3)).toBe("-3%");
    expect(f.pct(0)).toBe("0%");
  });
});

describe("widgetText", () => {
  const texts = {
    en: { title: "Ride", best: "Best" },
    pt: { title: "Pedal" },
    "pt-BR": { title: "Pedalada" },
  };

  it("takes the full tag, then the language, then English", () => {
    expect(widgetText(texts, "pt-BR", "title")).toBe("Pedalada");
    expect(widgetText(texts, "pt-PT", "title")).toBe("Pedal");
    expect(widgetText(texts, "pt-BR", "best")).toBe("Best");
    expect(widgetText(texts, "de", "title")).toBe("Ride");
  });

  it("gives nothing for a widget without the text or without texts", () => {
    expect(widgetText(texts, "en", "nope")).toBeUndefined();
    expect(widgetText(undefined, "en", "title")).toBeUndefined();
  });
});
