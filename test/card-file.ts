import type { CachedRows } from "../src/dashboard";
import { cardOf, cardPage } from "../src/year-card";
import { yearOf } from "../src/year-review";

const TEMPLATE =
  "<title>Training year</title><style>a{}</style>" +
  "<script>window.S = /* garmin-settings:start */ null /* garmin-settings:end */;" +
  "window.GARMIN = { data: /* garmin-data:start */ null /* garmin-data:end */, " +
  "languages: /* garmin-languages:start */ {} /* garmin-languages:end */ };</script>";

/** The text of a year card file, made with the real `cardPage`: its data block is `{"card":...}`. */
export const cardFile = (): string =>
  cardPage(
    TEMPLATE,
    cardOf(
      yearOf(
        {
          activities: [],
          hrv: [],
          recovery: [],
          zones: null,
          coverage: { activities: null, hrv: null, rhr: null },
          fillRequests: 0,
          fillStart: "2026-01-01",
          fillDrops: null,
        } as CachedRows,
        {},
        2026,
        "2026-10-26",
      ),
    ),
    {},
    {},
  ).page;
