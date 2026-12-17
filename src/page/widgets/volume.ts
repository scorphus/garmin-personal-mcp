import { addDays } from "../../dates";
import {
  type Activity,
  consistency,
  dayOf,
  GOOD_WEEK,
  groupOf,
  groupsIn,
  sessionSeconds,
  weeksOf,
} from "../../analytics/calc";
import { append, h } from "../dom";
import { register } from "../registry";
import type { Ctx } from "../registry";
import {
  alpha,
  heatGrid,
  type HeatRow,
  everyActivity,
  typeName,
  kpi,
  kpiRow,
  maxHR,
  note,
  picker,
  weekLabel,
  windowEnd,
} from "./ui";

/** The heat of a calendar day by its training minutes. */
const level = (m: number) => (m === 0 ? 0 : m < 30 ? 1 : m < 60 ? 2 : m < 90 ? 3 : 4);

/** Bars stacked per type, one bar per week. */
function stackedWeeks(ctx: Ctx, value: (a: Activity) => number | undefined) {
  return groupsIn(ctx.activities).map((g) => ({
    type: "bar" as const,
    label: typeName(ctx.t, g),
    data: ctx.calc.weeklyKnown(
      ctx.activities.filter((a) => groupOf(a) === g),
      ctx.weeks,
      value,
    ),
    backgroundColor: ctx.color(g),
    stack: "types",
  }));
}

/** Weekly bars by type, with a picker for the metric and a 4-week average line. */
export function renderVolume(el: HTMLElement, ctx: Ctx, only?: string[]): void {
  const { t, fmt, calc } = ctx;
  const max = maxHR(ctx);
  const metrics: Record<
    string,
    [label: string, unit: string, value: (a: Activity) => number | undefined]
  > = {
    time: [t("m.time"), "h", (a) => sessionSeconds(a) / 3600],
    distance: [
      t("m.distance"),
      fmt.unit.dist,
      (a) => (typeof a.km === "number" ? fmt.to.dist(a.km) : undefined),
    ],
    sessions: [t("m.sessions"), "", () => 1],
    load: [t("m.load"), "", (a) => calc.loadOf(a, max)?.value],
  };
  const [metric, bar] = picker(
    ctx,
    "metric",
    Object.entries(metrics)
      .filter(([k]) => !only || only.includes(k))
      .map(([k, [label]]) => [k, label]),
    t("m.label"),
  );
  const [, unit, value] = metrics[metric];
  append(el, bar);
  if (ctx.activities.length === 0) {
    ctx.empty(el);
    return;
  }
  // the average of the first weeks needs the weeks before the window; the page has none before prevStart
  const floor = ctx.data.prevStart ?? ctx.data.start;
  const before = [21, 14, 7].map((n) => addDays(ctx.weeks[0]!, -n)).filter((w) => w >= floor);
  const rolled = calc.rolling(
    calc.weeklyKnown(ctx.ofType(everyActivity(ctx)), [...before, ...ctx.weeks], value),
    4,
  );
  ctx.chart(el, {
    type: "bar",
    data: {
      labels: ctx.weeks.map((w) => weekLabel(ctx, w)),
      datasets: [
        ...stackedWeeks(ctx, value),
        {
          type: "line",
          label: t("vol.avg"),
          data: rolled.slice(before.length),
          borderColor: ctx.color("text"),
          borderDash: [4, 3],
          pointRadius: 2,
        },
      ],
    },
    options: {
      scales: {
        x: { stacked: true },
        y: { stacked: true, title: { display: !!unit, text: unit } },
      },
      plugins: {
        tooltip: {
          callbacks: {
            label: (c) => `${c.dataset.label}: ${fmt.num(c.parsed.y ?? undefined, 1)} ${unit}`,
          },
        },
      },
    },
  });
}

register({
  id: "weeklyVolume",
  render: (el, ctx) => renderVolume(el, ctx),
});

register({
  id: "intensityMinutes",
  render(el, ctx) {
    const { t, calc } = ctx;
    if (ctx.activities.length === 0) {
      ctx.empty(el);
      return;
    }
    const minutes = calc.weekly(ctx.activities, ctx.weeks, calc.intensityMinutes);
    ctx.chart(el, {
      type: "bar",
      data: {
        labels: ctx.weeks.map((w) => weekLabel(ctx, w)),
        datasets: [
          {
            type: "bar",
            label: t("w.intensityMinutes"),
            data: minutes,
            backgroundColor: minutes.map((m) => ctx.color(m >= 150 ? "good" : "accent")),
          },
          {
            type: "line",
            label: t("im.guide"),
            data: ctx.weeks.map(() => 150),
            borderColor: ctx.color("warn"),
            borderDash: [5, 4],
            pointRadius: 0,
          },
        ],
      },
      options: { scales: { y: { title: { display: true, text: "min" } } } },
    });
    append(el, note(t("im.note")));
  },
});

register({
  id: "loadSafety",
  render(el, ctx) {
    const { t, fmt, calc } = ctx;
    const max = maxHR(ctx);
    // the days before the window count in the first ramp and in the last 7 days
    const acts = everyActivity(ctx);
    // the same numbers as the digest's weekly rampPct and load.monotony
    const end = windowEnd(ctx);
    // the week before the window gives the ramp of the first week, when it is whole, as in the digest
    const before = addDays(ctx.from, -7);
    const lead = before >= ctx.data.start ? 1 : 0;
    const weeks = lead ? [before, ...ctx.weeks] : ctx.weeks;
    const all = calc.loadSafety(acts, weeks, end, max, ctx.data.start);
    const shown = <T>(values: T[]) => values.slice(lead);
    const week = {
      ...all,
      load: shown(all.load),
      ramp: shown(all.ramp),
      flagged: shown(all.flagged),
      weekMonotony: shown(all.weekMonotony),
      weekStrain: shown(all.weekStrain),
    };
    const { load, ramp, flagged, weekMonotony, weekStrain } = week;
    // none of the week's activities has a load: show n/a, not a 0 that was never measured
    const weekNa = week.unknown;
    // only the activities that count here: the weeks of the chart, with the week before that gives the
    // first ramp, and the last 7 days
    const first = lead ? before : ctx.from;
    const since = first < addDays(end, -6) ? first : addDays(end, -6);
    const estimated = acts.some((a) => {
      const d = dayOf(a);
      return d !== undefined && d >= since && d <= end && calc.loadOf(a, max)?.estimate;
    });
    append(
      el,
      kpiRow(
        kpi(t("ls.weekLoad"), weekNa ? fmt.na : fmt.num(week.weekLoad)),
        kpi(
          t("ls.monotony"),
          weekNa || week.monotony === null ? fmt.na : fmt.num(week.monotony, 2),
          week.monotony !== null &&
            week.monotony > 2 &&
            h("span", { class: "bad" }, t("ls.monotonyFlag")),
        ),
        kpi(t("ls.strain"), weekNa || week.strain === null ? fmt.na : fmt.num(week.strain)),
        kpi(t("ls.flagged"), String(flagged.filter(Boolean).length)),
      ),
    );
    ctx.chart(el, {
      type: "bar",
      data: {
        labels: ctx.weeks.map((w) => weekLabel(ctx, w)),
        datasets: [
          {
            type: "bar",
            label: t("ls.load"),
            data: load,
            // only the flagged weeks stand out
            backgroundColor: flagged.map((f) =>
              f ? ctx.color("bad") : alpha(ctx.color("muted"), 0.6),
            ),
            yAxisID: "y",
          },
          {
            type: "line",
            label: t("ls.ramp"),
            data: ramp,
            borderColor: ctx.color("warn"),
            yAxisID: "y1",
            spanGaps: true,
          },
        ],
      },
      options: {
        scales: {
          y: { title: { display: true, text: t("ls.load") } },
          y1: {
            position: "right",
            grid: { drawOnChartArea: false },
            title: { display: true, text: "%" },
          },
        },
      },
    });
    ctx.chart(el, {
      type: "bar",
      data: {
        labels: ctx.weeks.map((w) => weekLabel(ctx, w)),
        datasets: [
          {
            type: "bar",
            label: t("ls.weekStrain"),
            data: weekStrain,
            backgroundColor: alpha(ctx.color("accent"), 0.6),
            yAxisID: "y1",
          },
          {
            type: "line",
            label: t("ls.weekMonotony"),
            data: weekMonotony,
            borderColor: ctx.color("text"),
            pointBackgroundColor: weekMonotony.map((m) =>
              ctx.color(m !== null && m > 2 ? "bad" : "text"),
            ),
            yAxisID: "y",
            // a week in progress or before the data has no value, not a low one
            spanGaps: false,
          },
          {
            type: "line",
            label: t("ls.monotonyLimit"),
            data: ctx.weeks.map(() => 2),
            borderColor: ctx.color("warn"),
            borderDash: [5, 4],
            pointRadius: 0,
            yAxisID: "y",
          },
        ],
      },
      options: {
        scales: {
          y: { title: { display: true, text: t("ls.weekMonotony") } },
          y1: {
            position: "right",
            grid: { drawOnChartArea: false },
            title: { display: true, text: t("ls.weekStrain") },
          },
        },
      },
    });
    append(el, note(t("ls.note")), estimated && note(t("ls.estimated")));
  },
});

register({
  id: "fitnessFatigue",
  render(el, ctx) {
    const { t, fmt, calc } = ctx;
    const max = maxHR(ctx);
    const end = windowEnd(ctx);
    const acts = everyActivity(ctx);
    const ff = calc.fitnessFatigueFrom(acts, ctx.from, end, max);
    if (!ff) return ctx.empty(el);
    const { fitness, fatigue, form } = ff;
    const days: string[] = [];
    for (let d = ctx.from; d <= end; d = addDays(d, 1)) days.push(d);
    append(
      el,
      kpiRow(
        kpi(t("ff.fitness"), fmt.num(fitness.at(-1))),
        kpi(t("ff.fatigue"), fmt.num(fatigue.at(-1))),
        kpi(t("ff.form"), fmt.num(form.at(-1))),
      ),
    );
    ctx.chart(
      el,
      {
        type: "bar",
        data: {
          labels: days.map((d) => fmt.day(d)),
          datasets: [
            {
              type: "line" as const,
              label: t("ff.fitness"),
              data: fitness,
              borderColor: ctx.color("accent"),
              pointRadius: 0,
            },
            {
              type: "line" as const,
              label: t("ff.fatigue"),
              data: fatigue,
              borderColor: ctx.color("warn"),
              pointRadius: 0,
            },
            {
              type: "bar" as const,
              label: t("ff.form"),
              data: form,
              backgroundColor: form.map((v) => alpha(ctx.color(v < 0 ? "bad" : "good"), 0.5)),
            },
          ],
        },
        options: { scales: { y: { title: { display: true, text: t("m.load") } } } },
      },
      240,
    );
    append(
      el,
      note(t("ff.note")),
      // 42 days is the fitness time constant
      ff.warmupDays < 42 && note(t("ff.short")),
      acts.some((a) => calc.loadOf(a, max)?.estimate) && note(t("ls.estimated")),
    );
  },
});

register({
  id: "loadVsRecovery",
  render(el, ctx) {
    const { t, calc } = ctx;
    const max = maxHR(ctx);
    const end = windowEnd(ctx);
    const days: string[] = [];
    for (let d = ctx.from; d <= end; d = addDays(d, 1)) days.push(d);
    const hrv = new Map(
      ctx.data.hrv.map((r) => [String(r.date), typeof r.hrv === "number" ? r.hrv : null]),
    );
    ctx.chart(
      el,
      {
        type: "bar",
        data: {
          labels: days.map((d) => ctx.fmt.day(d)),
          datasets: [
            ...groupsIn(ctx.activities).map((g) => ({
              type: "bar" as const,
              label: typeName(ctx.t, g),
              data: calc.dailyLoads(
                ctx.activities.filter((a) => groupOf(a) === g),
                ctx.from,
                end,
                max,
              ),
              backgroundColor: ctx.color(g),
              stack: "load",
              yAxisID: "y",
            })),
            {
              type: "line" as const,
              label: t("lvr.hrv"),
              data: days.map((d) => hrv.get(d) ?? null),
              borderColor: ctx.color("text"),
              pointRadius: 1,
              yAxisID: "y1",
              spanGaps: true,
            },
          ],
        },
        options: {
          scales: {
            x: { stacked: true },
            y: { stacked: true, title: { display: true, text: t("ls.load") } },
            y1: {
              position: "right",
              grid: { drawOnChartArea: false },
              title: { display: true, text: t("lvr.hrv") },
            },
          },
        },
      },
      260,
    );
    append(el, note(t("lvr.note")));
  },
});

/** The 1st of a month in the week of `monday`, if it has one. */
const firstOfMonth = (monday: string) =>
  [0, 1, 2, 3, 4, 5, 6].map((d) => addDays(monday, d)).find((d) => d.endsWith("-01"));

/** The short month name over the week that holds the 1st, and over the first week unless the next one has it. */
function monthHeads(lang: string, weeks: string[]): string[] {
  const month = new Intl.DateTimeFormat(lang, { month: "short", timeZone: "UTC" });
  return weeks.map((w, i) => {
    const day =
      firstOfMonth(w) ?? (i === 0 && !(weeks[1] && firstOfMonth(weeks[1])) ? w : undefined);
    return day ? month.format(new Date(`${day}T00:00:00Z`)) : "";
  });
}

register({
  id: "calendar",
  render(el, ctx) {
    const { t, fmt } = ctx;
    const byDay = new Map<string, Activity[]>();
    for (const a of ctx.activities) {
      const d = dayOf(a);
      if (d) byDay.set(d, [...(byDay.get(d) ?? []), a]);
    }
    const minutes = (d: string) =>
      (byDay.get(d) ?? []).reduce((s, a) => s + sessionSeconds(a) / 60, 0);
    const weekday = new Intl.DateTimeFormat(ctx.lang, { weekday: "short", timeZone: "UTC" });
    // the last day of the window takes the tab stop
    const last = windowEnd(ctx);
    let focus: [number, number] = [0, 0];
    const rows: HeatRow[] = [0, 1, 2, 3, 4, 5, 6].map((day) => ({
      label: day % 2 === 0 ? weekday.format(new Date(Date.UTC(2026, 0, 5 + day))) : "",
      cells: ctx.weeks.map((w, c) => {
        const d = addDays(w, day);
        if (d > ctx.data.end) return null;
        if (d === last) focus = [day, c];
        const acts = byDay.get(d) ?? [];
        return {
          level: level(minutes(d)),
          label: fmt.longDay(d),
          value: acts.length ? t("cal.minutes", { n: fmt.num(minutes(d)) }) : t("cal.rest"),
          more: () =>
            acts.map(
              (a) =>
                `${a.name ?? ""} · ${typeof a.km === "number" ? `${fmt.dist(a.km)} · ` : ""}${fmt.hours(sessionSeconds(a))}`,
            ),
          date: d,
        };
      }),
    }));
    // the runs of good weeks end at the window's last week and look back before it: a short window still shows the run that led into it
    const all = weeksOf(ctx.data.start, ctx.data.end);
    const runs = consistency(
      ctx.ofType(ctx.data.activities),
      all,
      ctx.data.end,
      ctx.weeks[0],
      ctx.weeks.at(-1),
    );
    const days = runs.days.slice(all.indexOf(ctx.weeks[0] ?? ""));
    const foot: HeatRow = {
      label: t("cal.days"),
      cells: ctx.weeks.map((w, c) => {
        const n = days[c] ?? 0;
        return {
          level: n >= GOOD_WEEK ? 2 : 0,
          label: t("cal.week", { date: fmt.longDay(w) }),
          value: t("cal.activeDays", { n }),
          text: String(n),
          bar: n / 7,
        };
      }),
    };
    append(
      el,
      h(
        "div",
        { class: "kpis plain" },
        kpi(t("cal.average"), fmt.num(runs.average ?? undefined, 1)),
        kpi(t("cal.current", { n: GOOD_WEEK }), fmt.num(runs.current)),
        kpi(t("cal.longest"), fmt.num(runs.longest)),
      ),
      ...heatGrid(ctx, {
        label: t("cal.label"),
        rows,
        focus,
        head: monthHeads(ctx.lang, ctx.weeks),
        sparseHead: true,
        foot,
        steps: [t("cal.rest"), "< 30", "30–59", "60–89", "90+"].map((x, i) =>
          i === 0 ? x : t("cal.minutes", { n: x }),
        ),
      }),
    );
  },
});
