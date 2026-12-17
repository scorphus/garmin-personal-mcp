import { append, h, keepFocus } from "../dom";
import type { Key } from "../i18n";
import { register } from "../registry";
import type { Ctx } from "../registry";
import type { ExerciseStats, MuscleGroup, StrengthSet } from "../../analytics/strength";
import { oneSession } from "./types";
import {
  alpha,
  heatGrid,
  type HeatRow,
  kpi,
  kpiRow,
  note,
  showRest,
  table,
  weekHeads,
  weekLabel,
} from "./ui";

/** The Strength board: sets per movement, muscle-group balance, the exercises with their detail, the sessions. */

const mg = (g: string) => `mg.${g}` as Key;
register({
  id: "setsPerCategory",
  render(el, ctx) {
    if (oneSession(el, ctx) || noCompleteWeek(el, ctx)) return;
    const sets = ctx.calc.setsByCategory(ctx.activities, ctx.weeks);
    const names = Object.keys(sets).toSorted((a, b) => sum(sets[b]) - sum(sets[a]));
    const rows = names.map((name) => ({ label: name, values: sets[name] }));
    // no movement with a set: a grid of only a 0 total row would say "0 sets"
    if (rows.length === 0)
      return ctx.empty(el, noSetsText(ctx, "ex.noSetsWeeks") ?? ctx.t("sp.noSetsDone"));
    append(el, ...setsGrid(ctx, ctx.t("sp.label"), rows, ctx.weeks, 12, ctx.t("pc.total")));
    noSets(el, ctx, "ex.noSetsWeeks");
  },
});

/** The most sets in a cell, 1 at least: the top colour step. */
const top = (values: (number | null)[]) => Math.max(1, ...values.map((v) => v ?? 0));

/** A number of sets: muscle groups count half sets. */
const setsText = (ctx: Ctx, v: number) => ctx.fmt.num(v, Number.isInteger(v) ? 0 : 1);

/**
 * Sets as a row × week heat grid: one row each, its total at the end. A week that holds a session
 * without sets is n/a, never 0. The numbers show in the cells up to `room` weeks.
 */
function setsGrid(
  ctx: Ctx,
  label: string,
  rows: { label: string; values: (number | null)[] }[],
  weeks: string[],
  room: number,
  foot?: string,
) {
  const each = weeks.length <= room;
  const line = (r: { label: string; values: (number | null)[] }, max: number): HeatRow => ({
    label: r.label,
    total: setsText(ctx, sum(r.values)),
    cells: r.values.map((v, i) => ({
      level: v === null ? "na" : Math.ceil((4 * v) / max),
      label: `${r.label} · ${weekLabel(ctx, weeks[i])}`,
      value: v === null ? ctx.fmt.na : ctx.t("ex.setsN", { n: setsText(ctx, v) }),
      text: each ? (v ? setsText(ctx, v) : "") : undefined,
    })),
  });
  // the total of each week; a week with a gap in any row is a gap
  const week = weeks.map((_, i) =>
    rows.some((r) => r.values[i] === null) ? null : sum(rows.map((r) => r.values[i])),
  );
  return heatGrid(ctx, {
    label,
    color: "strengthTraining",
    head: weekHeads(ctx, weeks, each),
    focus: [0, weeks.length - 1],
    rows: rows.map((r) => line(r, top(rows.flatMap((x) => x.values)))),
    foot: foot === undefined ? undefined : line({ label: foot, values: week }, top(week)),
  });
}

// a week that holds a session without sets is null: it adds nothing
const sum = (v: (number | null)[]) => v.reduce<number>((s, x) => s + (x ?? 0), 0);

/** The note on the strength sessions without sets, when there are some. */
function noSets(el: HTMLElement, ctx: Ctx, key: Key): void {
  const text = noSetsText(ctx, key);
  if (text) append(el, note(text));
}

function noSetsText(ctx: Ctx, key: Key): string | undefined {
  const n = ctx.calc.missingSets(ctx.activities, ctx.weeks).sessions;
  return n > 0 ? ctx.t(key, { n }) : undefined;
}

/**
 * True, with the note as the empty state, when each week with strength sessions holds one without sets:
 * the chart would show only zeros, and none of them is real.
 */
function noCompleteWeek(el: HTMLElement, ctx: Ctx): boolean {
  const m = ctx.calc.missingSets(ctx.activities, ctx.weeks);
  if (m.sessions === 0 || m.complete > 0) return false;
  ctx.empty(el, noSetsText(ctx, "ex.noSetsWeeks"));
  return true;
}

register({
  id: "muscleBalance",
  render(el, ctx) {
    const { t, fmt, calc } = ctx;
    if (oneSession(el, ctx) || noCompleteWeek(el, ctx)) return;
    const sets = calc.muscleSets(ctx.activities, ctx.weeks);
    // the mean of the whole weeks with every session's sets, without the week in progress
    const averages = calc.muscleAverages(ctx.activities, ctx.weeks, ctx.data.end);
    const groups = calc.MUSCLE_GROUPS.filter((g) => averages[g] !== undefined);
    const avg = groups.map((g) => averages[g]!);
    const ratio = calc.pushPull(sets);
    append(el, kpiRow(kpi(t("mb.pushPull"), ratio === null ? fmt.na : `${fmt.num(ratio, 2)} : 1`)));
    ctx.chart(
      el,
      {
        type: "bar",
        data: {
          labels: groups.map((g) => t(mg(g))),
          datasets: [
            {
              label: t("mb.avg"),
              data: avg,
              backgroundColor: avg.map((v) => ctx.color(v < 10 ? "warn" : v > 20 ? "bad" : "good")),
            },
          ],
        },
        options: {
          indexAxis: "y",
          plugins: {
            legend: { display: false },
            tooltip: {
              callbacks: {
                label: (c) => `${fmt.num(c.parsed.x ?? undefined, 1)} ${t("mb.perWeek")}`,
              },
            },
          },
          scales: { x: { title: { display: true, text: t("mb.perWeek") } } },
        },
      },
      Math.max(160, groups.length * 26),
    );
    // the weeks of each group, folded: the last 12 at most, the numbers in the cells up to 6
    const recent = ctx.weeks.slice(-12);
    const rows = calc.MUSCLE_GROUPS.flatMap((g) => {
      const values = (sets[g] ?? []).slice(-recent.length);
      return values.some((v) => v) ? [{ label: t(mg(g)), values }] : [];
    });
    if (rows.length > 0)
      append(
        el,
        h(
          "details",
          { class: "more-details" },
          h("summary", {}, t("mb.weeks")),
          ...setsGrid(ctx, t("mb.weeksLabel"), rows, recent, 6).filter((x) => x !== false),
        ),
      );
    append(el, note(t("mb.note")));
    noSets(el, ctx, "ex.noSetsWeeks");
  },
});

register({
  id: "planAdherence",
  render(el, ctx) {
    const { t, fmt, calc } = ctx;
    const plan = calc.planAdherence(ctx.activities, ctx.weeks);
    if (plan.sessions === plan.unplanned) {
      ctx.empty(el, t("plan.none"));
      append(el, note(t("plan.note")));
      return noSets(el, ctx, "ex.noSetsWeeks");
    }
    const hit = sum(plan.weeks.map((w) => w?.hit ?? null));
    const miss = sum(plan.weeks.map((w) => w?.miss ?? null));
    append(
      el,
      kpiRow(
        kpi(t("plan.sessions"), fmt.num(plan.sessions - plan.unplanned)),
        kpi(t("plan.hit"), fmt.num(hit)),
        kpi(t("plan.miss"), fmt.num(miss)),
        kpi(
          t("plan.share"),
          hit + miss > 0 ? `${Math.round((100 * hit) / (hit + miss))}%` : fmt.na,
        ),
      ),
    );
    // a chart needs 2 weeks with a planned exercise
    if (plan.weeks.filter((w) => w && w.hit + w.miss > 0).length > 1)
      ctx.chart(
        el,
        {
          type: "bar",
          data: {
            labels: ctx.weeks.map((w) => weekLabel(ctx, w)),
            datasets: [
              {
                label: t("plan.hit"),
                data: plan.weeks.map((w) => w?.hit ?? null),
                backgroundColor: ctx.color("good"),
              },
              {
                label: t("plan.miss"),
                data: plan.weeks.map((w) => w?.miss ?? null),
                backgroundColor: ctx.color("bad"),
              },
            ],
          },
          options: {
            // 0 exercises hit is a result: the hover box lists it
            plugins: { tooltip: { filter: () => true } },
            scales: { x: { stacked: true }, y: { stacked: true, ticks: { precision: 0 } } },
          },
        },
        220,
      );
    const missed = plan.exercises.slice(0, 5);
    if (missed.length > 0)
      append(
        el,
        table(
          [t("ex.name"), t("plan.missed"), t("plan.sets"), t("plan.reps")],
          missed.map((x) => [
            x.exercise,
            t("plan.of", { misses: x.misses, sessions: x.sessions }),
            fmt.num(x.sets),
            fmt.num(x.reps),
          ]),
          [1, 2, 3],
        ),
      );
    append(el, note(t("plan.note")));
    noSets(el, ctx, "ex.noSetsWeeks");
  },
});

/** The table state of each exercises widget: sort, group filter and search stay while the page is open. */
const state = new Map<
  string,
  { sort: string; desc: boolean; group: MuscleGroup | null; search: string }
>();

register({
  id: "exercises",
  render(el, ctx) {
    const { t, calc } = ctx;
    const stats = calc.exerciseStats(ctx.activities);
    if (stats.length === 0) return ctx.empty(el, noSetsText(ctx, "ex.noSets"));
    const key = `${ctx.board}/${ctx.id}`;
    const st = state.get(key) ?? { sort: "group", desc: false, group: null, search: "" };
    state.set(key, st);
    const groups = calc.MUSCLE_GROUPS.filter((g) => stats.some((s) => s.muscle === g));

    const box = h("div", { class: "ex-table" });
    const chips = h("div", { class: "chips", role: "group", "aria-label": t("ex.groups") });
    const search = h("input", {
      type: "search",
      class: "search",
      placeholder: t("ex.search"),
      "aria-label": t("ex.search"),
      value: st.search,
    });
    search.addEventListener("input", () => {
      st.search = search.value;
      draw();
    });
    const drawChips = () =>
      keepFocus(() =>
        chips.replaceChildren(
          h(
            "button",
            {
              class: "chip",
              "aria-pressed": String(st.group === null),
              onclick: () => {
                st.group = null;
                drawChips();
                draw();
              },
            },
            t("type.all"),
          ),
          ...groups.map((g) =>
            h(
              "button",
              {
                class: "chip",
                "aria-pressed": String(st.group === g),
                onclick: () => {
                  st.group = st.group === g ? null : g;
                  drawChips();
                  draw();
                },
              },
              t(mg(g)),
            ),
          ),
        ),
      );
    drawChips();
    const draw = () => keepFocus(() => box.replaceChildren(exerciseTable(ctx, stats, st, draw)));
    draw();
    append(el, h("div", { class: "ex-tools" }, chips, search), box);

    const open = stats.find((s) => calc.slug(s.name) === ctx.item);
    if (open) append(el, detail(ctx, open));
    append(el, note(t("ex.changeNote")), note(t("rec.estimate")));
    noSets(el, ctx, "ex.noSets");
  },
});

function exerciseTable(
  ctx: Ctx,
  stats: ExerciseStats[],
  st: { sort: string; desc: boolean; group: MuscleGroup | null; search: string },
  redraw: () => void,
): HTMLElement {
  const { t, fmt, calc } = ctx;
  const value: Record<string, (s: ExerciseStats) => number | string> = {
    name: (s) => s.name,
    sessions: (s) => s.sessions.length,
    last: (s) => s.sessions.at(-1)!.date,
    top: (s) => s.sessions.at(-1)!.top?.kg ?? s.sessions.at(-1)!.maxReps,
    best: (s) => s.best1rm ?? 0,
    change: (s) => s.change ?? -Infinity,
  };
  const cols: [string, Key][] = [
    ["name", "ex.name"],
    ["sessions", "ex.sessions"],
    ["last", "ex.last"],
    ["top", "ex.top"],
    ["best", "ex.best"],
    ["change", "ex.change"],
  ];
  const sortBy = (col: string) => {
    st.desc = st.sort === col ? !st.desc : col !== "name";
    st.sort = col;
    redraw();
  };
  const head = h(
    "tr",
    {},
    ...cols.map(([col, k], i) =>
      h(
        "th",
        {
          scope: "col",
          class: i > 0 ? "num" : undefined,
          "aria-sort": st.sort === col ? (st.desc ? "descending" : "ascending") : undefined,
        },
        h(
          "button",
          { class: "sort", onclick: () => sortBy(col) },
          t(k),
          st.sort === col ? (st.desc ? " ↓" : " ↑") : "",
        ),
      ),
    ),
    h("th", { scope: "col" }, t("ex.trend")),
  );
  const body = h("tbody");
  const needle = st.search.trim().toLowerCase();
  for (const g of calc.MUSCLE_GROUPS) {
    if (st.group && st.group !== g) continue;
    const rows = stats.filter(
      (s) => s.muscle === g && (!needle || s.name.toLowerCase().includes(needle)),
    );
    if (rows.length === 0) continue;
    const order = st.sort === "group" ? "name" : st.sort;
    rows.sort((a, b) => {
      const x = value[order](a);
      const y = value[order](b);
      const c = typeof x === "string" ? x.localeCompare(String(y), ctx.lang) : x - (y as number);
      return st.desc ? -c : c;
    });
    body.append(
      h(
        "tr",
        { class: "group-row" },
        h(
          "th",
          { colspan: "7", scope: "rowgroup" },
          `${t(mg(g))} · ${t("ex.groupRow", { n: rows.length, sets: rows.reduce((s, r) => s + r.completedSets, 0) })}`,
        ),
      ),
    );
    for (const s of rows) {
      const last = s.sessions.at(-1)!;
      const selected = ctx.item === calc.slug(s.name);
      const toggle = () => {
        ctx.setItem(selected ? undefined : calc.slug(s.name));
        // the detail opens after the table: take the focus there
        if (!selected)
          document.getElementById(`ex-detail-${ctx.id}`)?.querySelector<HTMLElement>("h3")?.focus();
      };
      body.append(
        h(
          "tr",
          {
            class: `ex-row${selected ? " selected" : ""}`,
            "data-exercise": calc.slug(s.name),
            onclick: toggle,
          },
          h(
            "td",
            {},
            h(
              "button",
              {
                class: "linkish",
                "aria-expanded": String(selected),
                "aria-controls": `ex-detail-${ctx.id}`,
                onclick: (e: Event) => {
                  e.stopPropagation(); // the row would toggle it again
                  toggle();
                },
              },
              s.name,
            ),
            // the state of the lift now, apart from the change since its first sessions
            (s.status === "stalled" || s.status === "down") &&
              h(
                "span",
                {
                  class: "tag",
                  title: t(s.status === "stalled" ? "ex.stalledHint" : "ex.downHint"),
                },
                t(s.status === "stalled" ? "ex.stalled" : "ex.down"),
              ),
          ),
          h("td", { class: "num" }, String(s.sessions.length)),
          h("td", { class: "num" }, fmt.day(last.date)),
          h("td", { class: "num" }, topText(ctx, s, last)),
          h("td", { class: "num" }, s.best1rm === undefined ? fmt.na : fmt.mass(s.best1rm)),
          h(
            "td",
            { class: "num" },
            s.change === null
              ? fmt.na
              : h(
                  "span",
                  { class: calc.changeClass(s.change, true) },
                  `${s.change > 0 ? "↑" : s.change < 0 ? "↓" : "→"} ${fmt.pct(s.change)}`,
                ),
          ),
          h("td", {}, sparkline(s)),
        ),
      );
    }
  }
  return h("table", { class: "data exercises" }, h("thead", {}, head), body);
}

function topText(ctx: Ctx, s: ExerciseStats, x: ExerciseStats["sessions"][number]): string {
  if (s.kind === "weight") return x.top ? `${ctx.fmt.mass(x.top.kg)} × ${x.top.reps}` : ctx.fmt.na;
  if (s.kind === "reps") return ctx.t("ex.reps", { n: x.maxReps });
  return `${x.longest} s`;
}

/** One set as "62.5 × 10", "45 s" or "12 reps". */
function setText(ctx: Ctx, set: StrengthSet): string {
  if (set.kg) return `${ctx.fmt.num(ctx.fmt.to.mass(set.kg), 1)} × ${set.reps ?? 0}`;
  if (ctx.calc.timed(set)) return `${set.seconds} s`;
  return ctx.t("ex.reps", { n: set.reps ?? 0 });
}

/** A small decorative trend line of the top set (or max reps, or the longest set). */
function sparkline(s: ExerciseStats): SVGElement {
  const v = s.sessions.map((x) =>
    s.kind === "weight" ? (x.top?.kg ?? 0) : s.kind === "reps" ? x.maxReps : x.longest,
  );
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.setAttribute("viewBox", "0 0 80 20");
  svg.setAttribute("class", "spark");
  svg.setAttribute("aria-hidden", "true");
  if (v.length > 1) {
    const min = Math.min(...v);
    const span = Math.max(...v) - min || 1;
    const line = document.createElementNS("http://www.w3.org/2000/svg", "polyline");
    line.setAttribute(
      "points",
      v.map((y, i) => `${(i / (v.length - 1)) * 78 + 1},${19 - ((y - min) / span) * 18}`).join(" "),
    );
    svg.append(line);
  }
  return svg;
}

function detail(ctx: Ctx, s: ExerciseStats): HTMLElement {
  const { t, fmt } = ctx;
  const panel = h(
    "section",
    { class: "detail", id: `ex-detail-${ctx.id}`, "aria-label": s.name },
    h(
      "header",
      { class: "detail-head" },
      h("h3", { tabindex: "-1" }, s.name),
      h(
        "span",
        { class: "muted small" },
        `${t(mg(s.muscle))}${s.medianRest === undefined ? "" : ` · ${t("ex.rest", { v: fmt.hms(s.medianRest) })}`}`,
      ),
      h(
        "button",
        { class: "tool", "aria-label": t("add.close"), onclick: () => ctx.setItem(undefined) },
        "✕",
      ),
    ),
  );
  if (s.sessions.length > 1) {
    const labels = s.sessions.map((x) => fmt.day(x.date));
    const line = (label: string, data: (number | null)[], color: string) => ({
      type: "line" as const,
      label,
      data,
      borderColor: ctx.color(color),
      yAxisID: "y",
      spanGaps: true,
    });
    const datasets =
      s.kind === "weight"
        ? [
            line(
              t("ex.weight", { unit: fmt.unit.mass }),
              s.sessions.map((x) => (x.top ? fmt.to.mass(x.top.kg) : null)),
              "strengthTraining",
            ),
            line(
              t("ex.e1rm", { unit: fmt.unit.mass }),
              s.sessions.map((x) => (x.e1rm === undefined ? null : fmt.to.mass(x.e1rm))),
              "accent",
            ),
            {
              type: "bar" as const,
              label: t("ex.volume", { unit: fmt.unit.mass }),
              data: s.sessions.map((x) => fmt.to.mass(x.volume)),
              backgroundColor: alpha(ctx.color("muted"), 1 / 3),
              yAxisID: "y1",
            },
          ]
        : s.kind === "reps"
          ? [
              line(
                t("ex.maxReps"),
                s.sessions.map((x) => x.maxReps),
                "strengthTraining",
              ),
              {
                type: "bar" as const,
                label: t("ex.totalReps"),
                data: s.sessions.map((x) => x.reps),
                backgroundColor: alpha(ctx.color("muted"), 1 / 3),
                yAxisID: "y1",
              },
            ]
          : [
              line(
                t("ex.longest"),
                s.sessions.map((x) => x.longest),
                "strengthTraining",
              ),
            ];
    ctx.chart(
      panel,
      {
        type: "bar",
        data: { labels, datasets },
        options: {
          scales: {
            y: { position: "left" },
            y1: {
              position: "right",
              grid: { drawOnChartArea: false },
              display: datasets.length > 2 || s.kind === "reps",
            },
          },
        },
      },
      200,
    );
  } else {
    append(panel, note(t("one.session")));
  }
  const list = h("ol", { class: "ex-sessions", reversed: true });
  for (const x of s.sessions.toReversed()) {
    const sets = x.sets.map((set) => {
      const done = ctx.calc.completed(set);
      const what = setText(ctx, set);
      const pct =
        set.kg && set.reps && s.best1rm ? ` (${fmt.num((set.kg / s.best1rm) * 100)}%)` : "";
      const rest = set.restSec ? ` · ${t("ex.restAfter", { v: fmt.hms(set.restSec) })}` : "";
      return h(
        "li",
        { class: done ? undefined : "not-done" },
        `${what}${pct}${rest}${done ? "" : ` · ${t("ex.notDone")}`}`,
      );
    });
    list.append(
      h(
        "li",
        {},
        h("strong", {}, `${fmt.day(x.date)} · ${x.workout}`),
        h("ul", { class: "sets" }, ...sets),
      ),
    );
  }
  append(panel, list);
  return panel;
}

register({
  id: "strengthSessions",
  render(el, ctx) {
    const { t, fmt, calc } = ctx;
    const acts = ctx.activities.filter((a) => calc.exercisesOf(a).length > 0);
    if (acts.length === 0) return ctx.empty(el);
    const sessions: HTMLElement[] = [];
    for (const a of acts) {
      const exercises = calc.exercisesOf(a);
      sessions.push(
        h(
          "details",
          { class: "session" },
          h(
            "summary",
            {},
            `${fmt.day(String(a.start).slice(0, 10))} · ${a.name ?? ""} · ${t("ss.count", { n: exercises.length })}`,
          ),
          h(
            "ol",
            { class: "ex-sessions" },
            ...exercises.map((e) =>
              h(
                "li",
                {},
                h("strong", {}, e.exercise),
                h("span", { class: "muted small" }, ` · ${t(mg(calc.exerciseGroup(e)))}`),
                h("div", { class: "small" }, e.sets.map((x) => setText(ctx, x)).join(", ")),
              ),
            ),
          ),
        ),
      );
    }
    // the activities come newest first: the older sessions go behind "Show all"
    append(el, ...sessions, showRest(ctx, sessions));
  },
});
