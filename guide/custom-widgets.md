# Custom widgets

A custom widget is a small piece of JavaScript that your assistant writes for you. The server keeps
it in the page and in your widget library, and each update keeps it.

## Tutorial: your first widget

Each step is a request to your assistant, and what you then see.

1. **Make it.** Run the `dashboard-widget` prompt with your idea, for example "my longest ride of
   each month". Reload the page: the widget is on the board that fits the idea.
2. **Change it.** Ask "Rename the longest-ride widget to Longest monthly ride", or "Show only the
   last 6 months". Reload the page to see the change.
3. **Translate it.** Run the `dashboard-language` prompt with a language, for example "German".
   The page and your widgets change language together.
4. **Use it again.** Ask "Write a dashboard for my coach in coach.html". Open the new page, then the
   settings menu, **Edit layout** and **Add widget**: your widget is in the list.
5. **Remove it.** Ask "Remove the longest-ride widget from this page": it stays in **Add widget**.
   Ask "Forget the longest-ride widget": it also goes from your library.
6. **Keep it.** Copy `widgets.json` from the data folder to keep a copy of your widgets, or to use
   them on another computer.

In Claude Code, step 1 is `/mcp__garmin-personal__dashboard-widget my longest ride of each month`.

## How the assistant makes a widget

The `dashboard-widget` prompt takes your idea. The optional `path` argument, or a last word that
ends in `.html`, picks the page file. The assistant:

1. reads the widget catalogue. If a built-in widget shows the same thing, the assistant adds that
   widget instead.
2. writes the widget and saves it with the `editDashboard` tool.
3. puts the widget on the board that fits the idea.

The assistant cannot open the page, so it cannot test the widget.

## Languages

A custom widget keeps its texts by language: its title and every text that it shows. The assistant
writes them in English and in each language of your page. When a page gets a new language, from
the `dashboard-language` prompt or from the page settings, the assistant also translates your
custom widgets. A text without a translation shows in English.

## Your widget library

Your widget library is `widgets.json` in the data folder. It stays on your computer: the server
does not send it anywhere.

- Each page gets every widget of the library: a new page, a page that you make again from the
  template, and each update. A widget that is not on a board is in **Add widget**.
- When you change a widget, each page gets the new version at its next update.
- A widget of the library removed from one page (`removeWidgets`) stays in the library. A forgotten
  widget (`forgetWidgets`) leaves the library and this page; other pages keep their copy until you
  remove it there.
- A widget that only the page has (not in the library) loses its code when you remove it from the
  page or change its code, and your client can ask you first.
- Before new or changed widget code goes into the library, your client can ask you to confirm in a
  form. The form shows the code. When you decline, the server saves nothing. The same clients show
  this form, and a client without the form saves the code at once.
- Before a widget leaves the library, your client can ask you to confirm in a form. When you
  decline, the server deletes nothing. Claude Code (tested with 2.1.329) and the MCP Inspector
  (tested with 2.16.0) show this form. A client without the form deletes the widget at once: Claude
  Desktop does this (tested with 6.6395.1).
- An entry that the server cannot use, for example because a new release has a built-in widget
  with the same id, stays in the file. The updates go on without it. The update tells you its id
  and the problem. Give the widget another id with `editDashboard`, or remove it with
  `forgetWidgets`.

A page can have a widget that is not in the library, for example a page from before the library
existed or a page from another person. The page keeps the widget through each update and each new
layout, but other pages do not get it. To use it in every page, ask your assistant to save it in the
library, for example "Save the longest-ride widget of this page in my library". Your client can show
you the code in a form first.

## When a widget fails

The page runs each widget in its own tile. When a widget fails, its tile shows the error, and the
other widgets work. A widget with a syntax error shows the error the same way.

## Safety

A custom widget runs in your page, as the built-in widgets do. It can read the data of the page and
draw in its tile. The assistant writes it only when you ask, and the server stores it in your
page and in your widget library (`widgets.json`). Each page from the template gets the library,
also a page that you share. Read the code in the page file if you want to see it.

The page blocks most requests to other sites, also from a widget. It does not block WebRTC or a
link. A widget can open a web address, and in the chat it can ask for a link to open, so it could
put your data in the address. Read the code of a widget before you keep it, and before you share a
page: a shared page carries your whole widget library.

Text in your Garmin data, such as the name of an activity or a workout, can try to steer the
assistant. So the server asks you before it saves new widget code, in clients that show the form.
Say yes only to a widget that you asked for. The server never takes a widget from a page into your
library without this question, because the page can come from another person.

## The widget API

The assistant gets this text from `editDashboard`. It is the same text that the server sends.

<!-- widget-api:start -->
```text
A custom widget is the body of a JavaScript function (el, ctx). Draw into el. The page runs it like a built-in widget, inside try/catch: an error shows in its tile only.

ctx gives:
- ctx.data: the getDashboardData result (activities, previousActivities, hrv, recovery, zones, fitnessAge, sync, units) and notes (plain text). The data is always metric (km, m, kg, seconds per km); units is the measurement system of the Garmin profile (metric, statute_us or statute_uk).
- ctx.data.year: the recap of the calendar year, the year object of the getYearReview answer. It is there only on a page with the setting yearReview. A null value is n/a. Fields: v (the version of this shape), year, from, to, coverage { activities: { from, to }, missing: [{ from, to }], complete, hrv, rhr }, measure ("load" or "hours": what biggestMonth, biggestWeek and bestBlock compare), totals { activities, activeDays, km, hours, ascentM, calories, load, estimatedLoads, unlikelyTimes }, sports: [{ sport, sessions, km, hours, load }], topSport, months: [{ month ("yyyy-MM"), covered ("all", "part" or "none"), days (that the cache holds), activeDays, sessions, km, hours, load }], biggestMonth { month, km, hours, load }, biggestWeek { monday, km, hours, load }, bestBlock { from, to, value, sessions }, mostConsistentMonth { month, activeDays, days (that the cache holds), sharePct }, streaks { days, weeks } (each { from, to, length }), longest { date, id, name, sport, hours, seconds, km }, biggest { date, id, name, sport, load, estimate }, records (by distance, such as "5k": [{ date, id, name, time, previous }], oldest first), rhythm { weekdays (7 counts, Monday first), topWeekday (0 is Monday), timeOfDay { night, morning, afternoon, evening }, topTimeOfDay }, hrv: [{ month, mean, nights }], rhr: [{ month, mean, days }]. hrv, rhr, id and name can be absent.
- ctx.type: "all" or the board the widget shows: running, strengthTraining, walking, hiking, cycling, swimming, racket, generic (Other), or another SDK sport name such as alpineSkiing. Each activity has type (the Garmin type key) and sport (the SDK sport name).
- ctx.from, ctx.to: Mondays of the first and last week of the window; ctx.weeks: every Monday in it.
- ctx.activities: the activities of the window and of ctx.type. ctx.allActivities: every type. ctx.ofType(list): the same type filter for any list. When the user chooses activity names on the page, ctx.activities and ctx.ofType keep only the activities with those names; ctx.allActivities and ctx.data keep every activity.
- ctx.t(key, params): a page text; ctx.lang: the page language.
- ctx.text(key, params): a text of the widget's own texts in the page language, else in English, with its {placeholders} filled from params.
- ctx.fmt: num(v, digits), pct(v), day("yyyy-MM-dd"), longDay(d), hms(seconds), hours(seconds), na (the text for a missing value). In the profile's units, from metric data: dist(km, digits), pace(secondsPerKm), speed(kmh), elev(m), mass(kg), swimPace(secondsPer100m). ctx.fmt.to.dist/pace/speed/elev/mass/swim(value) give the number only, for sums and charts; ctx.fmt.unit.dist/pace/speed/elev/mass/swim give the unit names, for axis titles. Show every distance, pace, speed, elevation and weight with these, never with a fixed "km" or "kg".
- ctx.calc: groupOf(activity) (its board), sportOf(typeKey), isRunning(activity) (true for the running board, and for a row without sport whose type key ends in running), seconds("1:02:03"), sessionSeconds(activity), consistency(activities, weeks, end, from?, to?) (the Consistency numbers: { days: the days with a session in each week, average: the average of the done weeks from from to to, null without one, current and longest: the runs of weeks with GOOD_WEEK (3) days or more up to the week to (they look back before from); a week in progress joins a run once it has 3 }), implausible(activity) (a run slower than 20:00/km or any session over 12 hours at under 1 km/h, unless its moving time has a Garmin load; the page and the year recap leave these out, and the page names them above each activity board), dayOf(activity), mondayOf(day), weekly(activities, weeks, a => value), loadOf(activity, maxHR), loadRatio(activities, day, maxHR, dataStart?) (null ratio when the data starts inside the 28 days), loadSafety(activities, weeks, end, maxHR, dataStart?) (the Load safety numbers: { load, ramp, flagged, weekLoad, monotony, strain, unknown, weekMonotony, weekStrain }; weekMonotony and weekStrain give each week's monotony and strain, null for a week in progress, a week that starts before dataStart and a week whose loads have no spread; a week in progress has no ramp), dailyLoads(activities, from, to, maxHR), fitnessFatigue(dailyLoads), mean, sd, rolling(values, n), change(now, before), zonesOf(ctx.data.zones), zoneSeconds(activity, floors), paceSeconds(activity), efficiency(activity), bestProgression(runs) (each distance's best efforts of the runs, oldest first, one entry per strict improvement: { distance: [{ s, time, a }] }), aerobicTrend(activities, weeks, z4, measure?) (the efficiency of the activities below the zone 4 floor z4, by measure(activity), efficiency by default: { weekly, runs, n, first, last, firstRuns, lastRuns, change }), workoutOf(name), repeatedWorkouts(activities) (the workouts run more than once, with their number of runs, in the order they first appear in activities, so on the page the workout run most recently comes first; the runs are those of isRunning(activity): the activities of the running board, and a row without sport whose type key ends in running), workoutMetrics(activity) (the numbers of one run, each key left out when the run lacks it: { pace, hr, efficiency, cadence, gct, vertRatio, stride, power, plan (the percent of the laps with a planned target that were inside it, from planVerdicts), reps, fade }), workoutSessions(activities), workOf(laps), epley(kg, reps), riegel(seconds, km, km), exerciseStats(activities), topSet(sets) (the heaviest set of 1 to 12 reps, else the heaviest), bestE1rm(sets), muscleSets(activities, weeks) (sets per week of each muscle group; null for a week that holds a strength session without sets), muscleAverages(activities, weeks, end) (the average weekly sets of each muscle group, the Muscle balance numbers: without the week in progress, unless it is the only counted week, and without a week that holds a session without sets), missingSets(activities, weeks) (those sessions: { sessions, weeks, complete }), planAdherence(activities, weeks) (the planVerdicts of the strength sessions done, one count per exercise per session; a skipped session has no file and is not counted: { weeks: one { hit, miss } per week, null for a week that holds a session without sets (its sessions count nowhere); exercises: those with a miss, most misses first, as { exercise, sessions, misses, sets, reps }; sessions; unplanned }), runPlanAdherence(activities, weeks) (the planVerdicts of the runs read, one count per lap with a verdict; a skipped run has no file and is not counted: { weeks: one { hit, miss } per week, null for a week with a run whose laps were not read and no counted lap; mostMissed: the workouts and target types with a miss, most misses first, as { workout, type, laps, misses, low, high }; runs; untargeted; unread }), planOfSets(steps, sets) and planOfLaps(steps, laps) (the plan matchers of getActivitySets and getActivityLaps; the page data has no plan steps), swimPace(activity), strokesPerLength(activity), distancePerStroke(activity), swimTrend(activities) (the pool swims of one pool length: { poolLengthM, sessions, left, window }), verticalPerHour(activity), powerPerBeat(activity) (normalized power over average HR, in W per bpm; undefined without both).
- ctx.chart(el, config, heightPx): a Chart.js 4 chart that follows the theme, with tooltips. Chart types: bar, line, scatter, doughnut, pie, with the category and linear scales. A bar or line chart with one label for each of ctx.weeks (ctx.fmt.day(week)) zooms with the weekly charts of the page when the user drags across it: the zoom sets the min and max of its x axis. Pass { zoom: "day" } as the fourth argument (ctx.chart(el, config, undefined, { zoom: "day" })) for a bar or line chart on days of the 14-day recovery charts: with three labels or more, all of them those days (ctx.fmt.day(date)) in date order, it zooms with those charts. The hover box leaves out a bar of 0, unless it would list only bars of 0; set options.plugins.tooltip.filter to () => true to list every bar.
- ctx.color(token): a theme colour: text, muted, accent, good, bad, warn, line, panel, panel2, or a sport colour (the boards running, strengthTraining, walking, hiking, cycling, swimming, racket, generic, and the families hiit, ball, snow); another sport gets the colour of its family, else the generic colour.
- ctx.empty(el, message): a short message in place of the content.

Texts: give every text that the widget shows in its texts, by language code and key: { en: { title: "...", best: "Best: {value}" }, it: { ... } }. title is the widget's title. Write English and each language of pageLanguages (from editDashboard), with the same keys and {placeholders}. Draw texts with ctx.text(key, params), never as fixed strings in the code. A missing text shows in English.

Rules: build elements with document.createElement and set text with textContent, never innerHTML with data. Use only values in ctx.data; show ctx.fmt.na for a missing value; label an estimate as one. Keep the code short. Requests from the page are blocked: fetch, XMLHttpRequest, and images, scripts and styles from the web.

Example (the longest ride of the window), with texts { en: { title: "Longest ride", best: "{distance} on {day}" } }:
const rides = ctx.activities.filter((a) => ctx.calc.groupOf(a) === "cycling" && typeof a.km === "number");
if (rides.length === 0) return ctx.empty(el);
const best = rides.reduce((x, y) => (y.km > x.km ? y : x));
const p = document.createElement("p");
p.textContent = ctx.text("best", { distance: ctx.fmt.dist(best.km), day: ctx.fmt.day(best.start.slice(0, 10)) });
el.append(p);
```
<!-- widget-api:end -->
