# The training dashboard

The training dashboard is one HTML file. It shows your training load next to HRV, sleep and resting
heart rate. The server writes the file, and the assistant writes the coach notes.

- [Make the dashboard](#make-the-dashboard)
- [Update the dashboard](#update-the-dashboard)
- [Update the dashboard on a schedule](#update-the-dashboard-on-a-schedule)
- [Show the dashboard in the chat](#show-the-dashboard-in-the-chat)
- [Boards and widgets](#boards-and-widgets)
- [Change the layout](#change-the-layout)
- [Themes and languages](#themes-and-languages)
- [Page settings](#page-settings)
- [How the page keeps your changes](#how-the-page-keeps-your-changes)

## Make the dashboard

Run the `training-dashboard` prompt. It has two optional arguments:

| Argument | Values                          | Default  |
| -------- | ------------------------------- | -------- |
| `weeks`  | 1 to 52                         | 12       |
| `layout` | `preset`, `blank` or `freeform` | `preset` |

| Layout     | What you get                                                                                                                      |
| ---------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `preset`   | The built-in widgets on each board, in a fixed order. A build takes less than a minute.                                           |
| `blank`    | An empty grid on each board. You add the widgets that you want.                                                                   |
| `freeform` | The assistant designs the whole page from a long description. A build can take 25 minutes or more, and each page looks different. |

With `preset` and `blank`, the assistant first asks for the title and the headline (the line under
the title). Keep them or type your own. Later updates keep them, also the automatic update. When the
page has other settings, for example only one sport or no sleep data, the assistant tells you these
settings. When the page excludes data, for example on a page for your coach, the assistant names
that data. It also tells you that a reset adds that data to the page again. Keep the settings
(the default), or reset them. After a reset, the page has all sports, all data, all themes, and
English and the language of your Garmin profile. It opens in midnight. It has no workout comparison,
no Recovery trend and no recap of the calendar year. A reply such as "use the defaults" does not
reset: it keeps the settings. You can also type your own choice, for example "all sports, keep the
rest". With `freeform`, the assistant asks about the sports and the data that the old page leaves
out, when it does. It keeps them left out (the default), or uses all sports and all data.

To set the sports and the data of the page too, for example for a page that you share with your
coach, run `dashboard-setup`. See [Page settings](#page-settings).

With `preset` and `blank`, the assistant does not write the page. The server writes the page from
its template, and the assistant writes only the coach notes. The page is the same in every client.

The server writes `garmin-dashboard.html` in the data folder. The assistant gives you the path and
the command to open the file. An existing page stays as `garmin-dashboard.html.bak`. A new page
keeps the languages and the custom widgets of the old page, but not a block that it cannot read or write back. The `.bak` keeps the page from before the build, also when the
assistant then writes the coach notes or your title. To write the page in a different place, ask
your assistant for a path. A relative path is in the data folder. Before the server makes a new
page outside the data folder, your client can ask you to confirm the path in a form. It can also ask
before the server saves a page that the assistant designed (`freeform`), also in place of a page that
exists, because the server does not check its code. A no writes nothing. A later update of the data
or the notes never asks. Claude Code and the MCP Inspector show this form. A client without the form
writes the page at once.

On Windows, the path cannot be on another computer, such as `\\server\share\coach.html`, unless the
data folder is there. Use a mapped drive letter, for example `Z:\coach.html`.

A page from the template works offline. It has Chart.js inside, and its own code sends no
requests. Its footer tells the date and
time when the server wrote the data, in the time zone of the browser. When Garmin did not give some days, the footer also gives their number: their
values show "n/a". The footer also shows the version of the server that wrote the page, with a link
to that version on the What's new page of the website. Give this version when you report a problem. A freeform page loads Chart.js
from the web.

## Update the dashboard

An update replaces the data. Your layout, your custom widgets, your languages and your page
settings stay. The layout changes only when a release adds a preset widget to a board that you
edited (see below). Use one of these procedures:

- **Prompt**: run `training-dashboard-update`. The assistant writes new coach notes. Leave `weeks`
  empty to keep the weeks of the page. A page with a start day (`since`) gets one more week.
- **Your own words**: ask your assistant, for example "update my dashboard without coach notes".
  This also works in a client that does not show MCP prompts.
- **Terminal**: run `npx -y @indaco/garmin-personal-mcp@latest refresh`. It removes the coach notes.
  See [`refresh`](cli.md#refresh). In Claude Code, type `!` before the command to run it from the
  chat.
- **Schedule**: see [Update the dashboard on a schedule](#update-the-dashboard-on-a-schedule).

When a release adds a widget to the preset of a board that you edited, the update also puts that widget
on the board, one time, and saves in the page which preset widgets each board has met. A widget that
you remove later stays removed. The assistant tells you which widgets the update added to which board.
The scheduled refresh does the same, without the message.

When the server has other page code than your page, the update writes the page code of the server.
This also happens with an older server. See [Update the page code after a release](#update-the-page-code-after-a-release).

After an update that writes new page code, the page shows a note on the board, one time in each
browser. The note gives the server version, the preset widgets that the update added to the boards that you edited, and a link to the
[What's new](https://garmin-personal-mcp.indaco.dev/whats-new.html) page of the website. An update to an older version with other page code does not show the note and removes the record. Select **Close** to hide it. The dashboard in the chat does not show the note.

The first update sends about 10 requests to Garmin, and one more for each .FIT file that it does not
have yet. Later updates use the local cache and send about 7. An update fetches only the days of the
dashboard: it can drop the earlier days of a [year review](year-review.md).

Reload the page in the browser to see the new data.

## Update the page code after a release

A release can change the page code, for example to add widgets or icons, or to correct a problem.
The next update of your page writes the new page code. Use one of these procedures:

- **Prompt**: run `training-dashboard-update`. The assistant tells you that the page has new page
  code. It also tells you which server version wrote the page before.
- **Terminal**: run `npx -y @indaco/garmin-personal-mcp@latest refresh`. It removes the
  coach notes. See [`refresh`](cli.md#refresh).
- **Schedule**: the [scheduled refresh](#update-the-dashboard-on-a-schedule) does the same update.
  It does not show a message.

The update compares the page code of your page with the page code of the server. When they are
different, the update writes the page code of the server. Your layout, custom widgets, languages
and page settings stay. The old page stays as a `.bak` file. `editDashboard` with a whole `layout`
also keeps the old page as a `.bak` file.

The client keeps the server process that it started. Thus, after a release, restart the client
before you run the prompt:

- Claude Code: start a new session.
- Claude Desktop: quit and start the client again.

A client configuration with a fixed version after the package name keeps that version. Change the
version to `@latest`, then restart the client. The terminal command with
`@latest` always uses the latest release.

## Update the dashboard on a schedule

This is optional. The server can update the data of your page at fixed times, also when no
assistant is open.

When you make a page with `training-dashboard` (all layouts) or `dashboard-setup`, the assistant
asks one time if the page must update automatically:

| Choice                | Schedule                   |
| --------------------- | -------------------------- |
| No (default)          | no automatic update        |
| Every day at 07:00    | each day                   |
| Weekdays at 07:00     | Monday to Friday           |
| Every Monday at 07:00 | once a week                |
| Your own words        | any schedule that you type |

When a schedule is already set, the assistant offers it first, after "No". When the page already
updates automatically, the assistant does not ask. It tells you the schedule and the next update.
You can ask it to change or stop the schedule. The `training-dashboard-update` prompt does not ask:
it only reminds you that you can ask.

You can also ask at any time. Say when in your own words, in any language, for example:

- "Update my dashboard every day at 7."
- "Update my dashboard on Monday and Thursday at 18."
- "Aggiorna la mia dashboard ogni lunedì alle 8."
- "Update my coach page on the first day of each month at 8."
- "Stop the automatic update of my dashboard."
- "When does my dashboard update?"

The assistant turns your words into a cron expression and tells you the next three updates, so you
can check that it understood you. Two updates must be at least 1 hour apart. Without a time, the
update is every day at 07:00. All the pages that update automatically use the same schedule.

Before the server writes a new or changed schedule, your client can ask you in a form. The form
shows the cron expression, the pages and the next three updates. When you decline, the server
writes nothing. Claude Code (tested with 2.1.329) and the MCP Inspector (tested with 2.16.0) show
this form. Claude Desktop: not tested. A client without the form writes the schedule at once.

- The update replaces the data of the page. It keeps the weeks, the layout, the custom widgets, the
  languages and the settings.
- It removes the coach notes, because old notes do not agree with the new data. To get new notes,
  run the `training-dashboard-update` prompt.
- The computer must be on at that time. A Mac that was asleep updates the page when it wakes up. A
  Mac that was off updates the page when you log in. A Windows computer that was asleep or off
  updates the page when it starts again. Linux skips that time. A missed time runs one time only.
- When the network is not ready, for example right after you log in, the update tries again after 30
  seconds, 1 minute and 2 minutes.
- When an update is more than 1 hour late, the page shows a note. Ask your assistant "when does my
  dashboard update?": the reply gives the last update and the pages that it could not update.
- The server adds one job to the scheduler of your computer: launchd on macOS, your crontab on
  Linux, and Task Scheduler on Windows. The job reads the API key from the key file
  (`GARMIN_API_KEY_FILE`), never from your MCP client configuration. Save the key in that file
  first, with [`setup`](cli.md#setup).
- The job runs the server as you installed it. A server that `npx` or `pnpm dlx` starts schedules
  the latest release through `npx`. The server also looks for the folders of `bunx` and `yarn dlx`
  (not tested). A server installed with `npm install -g` schedules that copy. After you change the
  Node.js version, set the schedule again. Ask your assistant "when does my dashboard update?": the
  reply says when the job cannot start.
- Each update writes one line to `~/.cache/garmin-personal-mcp/refresh.log`.

You can also set, show and stop the schedule from a terminal, with the
[`schedule` command](cli.md#schedule).

## Show the dashboard in the chat

In Claude Desktop, the dashboard can open inside the chat. The page has the same boards, charts and
themes as the page file, with new data. You do not open a file or a browser.

There is no prompt for this. Ask in your own words, and say "in the chat":

| You ask                                                | The chat shows                                 |
| ------------------------------------------------------ | ---------------------------------------------- |
| "Show my training dashboard in the chat."              | your saved page, with the weeks of the page    |
| "Show my dashboard in the chat for the last 26 weeks." | the same page, with 26 weeks                   |
| "Show garmin-dashboard-coach.html in the chat."        | that page, for example the page for your coach |

The assistant calls the `showDashboard` tool. When it writes a file instead, ask again with "in the
chat". The tool has two optional arguments:

| Argument | Values                                                | Default                        |
| -------- | ----------------------------------------------------- | ------------------------------ |
| `weeks`  | 1 to 52                                               | the weeks of the page, else 12 |
| `path`   | the page file. A relative path is in the data folder. | `garmin-dashboard.html`        |

- The page has the layout, the custom widgets, the languages and the settings of your saved page.
  Without a saved page, it has the preset widgets.
- The server writes no page file (it updates the data cache), and the page has no coach notes.
- When the client can show the page full screen, a button next to **Settings** does it. The same
  button goes back to the chat.
- The data goes only to the page. The assistant gets the digest of the data, as with
  `writeDashboard`.
- A layout that you change in the chat is not saved in the file.
- A client can block the code of custom widgets. Then a custom widget shows an error, and the other
  widgets show as usual. Claude Desktop runs custom widgets. The page file always runs them.
- The page in the chat calls no tool of the server. Each tool tells the client that only the
  assistant can call it. A client that obeys the MCP Apps rules does not let the page, or a custom
  widget in it, call a tool.

| Client                                                | What you get                                                             |
| ----------------------------------------------------- | ------------------------------------------------------------------------ |
| Claude Desktop                                        | the page in the chat (tested)                                            |
| Claude Code, the Codex CLI and other terminal clients | a short text reply. Run `training-dashboard` to write the page as a file |
| Codex in the ChatGPT desktop app                      | not tested yet                                                           |
| The ChatGPT chat, Claude on the web                   | not available: they connect only to servers on the internet              |

The page in the chat is an MCP App. An MCP server gives this page to the client, and the client
shows it in the chat. Other clients that show MCP Apps can also work, but they are not tested. The
ChatGPT chat and Claude on the web show MCP Apps too, but they cannot start a server on your
computer.

## Boards and widgets

Each tab is a board: a grid of widgets with up to 3 columns. A board has 2 columns on a tablet and 1
column on a phone. Each widget is 1, 2 or 3 columns wide.

The page uses the training load, HR zones and training effect from Garmin. It labels each value that
it calculates as an estimate, and a missing value shows as "n/a".

The page leaves out a session that no one did: a run slower than 20:00/km, or any session over 12
hours at under 1 km/h. A watch that kept recording gives these. A session whose moving time has a
Garmin load stays, such as a steep climb or an ultra. A strength or racket session counts its total
time, so one that was left on is left out even with a Garmin load. A note above each activity board
names these sessions, so that you can correct or delete them in Garmin Connect. The Year tab
leaves out the same sessions. The digest that the assistant reads leaves out the same sessions and
counts them in `unlikelyTimes`.

The All board shows all types. Its Load safety widget has a second chart: the monotony and
strain of each week. The Recovery board shows readiness, fitness age, the warning signs,
load against recovery and the 14-day recovery widgets: HRV, resting HR, stress, sleep, sleep need,
bedtime and Body Battery. With the `recoveryHistory` setting, it also shows the Recovery trend widget. Each type
board shows one sport. The board of an activity is its
sport in the Garmin FIT SDK. Garmin sends that sport as a number with each activity. The server
gives it the SDK name, for example `running` or `racket`. The Bike board has a Ride efficiency
widget: the normalized power per heartbeat of the rides below zone 4. It needs a power meter.

The All and Recovery tabs are always there. The Year tab shows with the `yearReview` setting. It has
the totals of the calendar year, each month, the sports, the weekdays and times, the highlights, the
longest streaks, the records of the runs, and HRV and resting HR by month. A sport tab shows only
when you have activities of that sport. [Page settings](#page-settings) can keep fewer sport tabs,
and remove the Recovery tab.

| Tab           | Board key          | Activities                                       |
| ------------- | ------------------ | ------------------------------------------------ |
| Recovery      | `recovery`         | all; its widgets show the days, not activities   |
| Year          | `year`             | all of the calendar year, from the cache         |
| Run           | `running`          | SDK sport `running`                              |
| Strength      | `strengthTraining` | Garmin type `strength_training`                  |
| Walk          | `walking`          | SDK sport `walking`                              |
| Hike          | `hiking`           | SDK sport `hiking`                               |
| Bike          | `cycling`          | SDK sport `cycling`                              |
| Swim          | `swimming`         | SDK sport `swimming`                             |
| Racket sports | `racket`           | SDK sport `racket`, and Garmin type `pickleball` |
| Other         | `generic`          | activities without a sport                       |

Two Garmin types are exceptions, because their SDK sport does not fit:

- Garmin sends strength training as the sport `training` or `fitnessEquipment`.
- Garmin sends pickleball as the sport `hiit`.

Each other sport gets a tab of its own, with the widgets of the Other board. The tab shows the name
of the sport in the page language: `alpineSkiing` is "Alpine skiing" in English and "Sci alpino" in
Italian. The tabs of other sports come after Racket sports,
in the order of their keys. Other is always the last tab.

[The widget catalogue](widgets.md) lists every widget, with what it shows and how it calculates.

Above the boards is **the week window**: the last 4, 8 or 12 weeks, all the weeks, or a first and a
last week. The page has whole weeks: its data starts on the Monday of its first week. Every widget about training follows the window. The widgets about today do not follow it:
readiness, fitness age and the 14-day recovery widgets. On a phone the window folds into one control,
for example **Last 12 weeks**, and the header stays at the top while you scroll.

To look closer at some weeks, drag the mouse across a weekly chart. All the weekly charts then show
only those weeks, and a line under the window gives the zoomed weeks. **Reset**, a double-click on a
chart or Esc shows all the weeks again. Esc during a drag cancels the drag and keeps the zoom you
had. The zoom changes only the weekly bar and line charts: the numbers, the tables and the calendar
keep the whole window. The zoom stays when you change the theme, the language or the board, and goes
when you change the window. A board without a weekly chart hides the zoom line, and Esc there does
not reset the zoom. A drag needs a mouse; on a touch screen a swipe scrolls the page.

The 14-day recovery charts (HRV, resting heart rate, sleep, sleep need, bedtime, body battery and
stress) zoom the same way, on their days: a drag across one of them shows those days on all of them,
and a second line gives the zoomed days. The day zoom and the week zoom are separate. The day zoom
goes when the data gets a new day.

Below the window, **Activity names** shows only the activities with the names you choose, for
example the sessions of a training plan. It opens a list of the names of the window on the current
board, the most frequent first, with a search. The chosen names show next to the button: ✕ removes
one. The training widgets and the tab counts follow it. The load widgets of the body
do not: load safety, the load ratio and the share of all load count every activity.

The URL keeps the board, the window, the chosen names and an open exercise. A reload or a shared link opens the same
view.

In a chart, a click on a legend item shows only that series. A second click on it shows all the
series again. Shift-click, or Cmd-click on a Mac, hides or shows only that series.

## Change the layout

Open the settings menu (the sliders button at the top right) and select **Edit layout**. An empty
board has its own **Edit layout** button. Each widget then has these controls:

| Control             | Action                                                                                                                                                          |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| ⠿                   | Drag the widget to a new place. A dashed slot shows where it lands, and the page scrolls near the top or the bottom. This works with touch too. Escape cancels. |
| ⠿ from the keyboard | Press Space to pick the widget up, the arrow keys, Home or End to move it, and Space to drop it. Escape puts it back.                                           |
| The right edge      | Drag it to set the width: it snaps to 1, 2 or 3 columns. From the keyboard it is a slider: the arrow keys, Home and End. A tablet has 2 columns, a phone 1.     |
| The eye             | Hide the widget. **Add widget** lists the hidden widgets: show one again, or remove it.                                                                         |

Some widgets have a narrowest width: Activities and Period comparison need 2 columns.

The tiles of one row have the same height. On a tablet, a tile with no neighbour in its row fills the row.

The edit bar stays at the top of the window while you scroll. It has:

- **Add widget**: opens the catalogue: the built-in widgets, your custom widgets and the hidden
  widgets of the board. Type in the search field to find a widget by its title, in the page
  language or in English.
- **Reset board**: puts the preset widgets back on the board.
- **Auto-arrange**: fills every row of the current board and keeps the order you gave the widgets.
  It keeps your widgets and custom widgets, unlike **Reset board**. It changes only the widths: it
  makes a tile wider where a row has free columns, and never narrower than you made it. The layout
  saves the width you gave a tile, so a width that a press added can go back on a later press, also
  after **Done**. Each press starts from your widths. When you resize a tile, its new width is yours.
  It uses as few rows as it can, and of those it picks the rows whose tiles have the closest
  heights. Move a widget to change which
  tiles share a row. When swapping two neighbouring widgets would save a row or give rows of
  clearly closer heights, the bar shows a tip with a **Swap** button. **Swap** makes that swap and
  arranges the board again. A chart can get taller when it gets wider, so **Swap** then measures
  the new rows: when they are not more even, the board stays as it was and the bar says so,
  and Auto-arrange does not suggest that swap on this board again until you leave edit mode. Any
  other edit removes the tip. Select **Done** to keep the result, or
  **Discard** to undo it.
- **Copy layout**: gives the layout as text.
- **Discard**: puts the layout back as it was before you selected **Edit layout**, on every board.
  When you have changes, the page asks first. Escape does the same.
- **Done**: saves the changes and shows the board.

Your changes are a draft until you select **Done**. The bar says "Unsaved changes" when you have
some, and the browser asks before you close the page with them.

You can also ask your assistant to change the layout, for example "hide the bedtime widget and move
HRV to the top". The assistant uses the `editDashboard` tool.

To make your own widget, see [Custom widgets](custom-widgets.md). Your widgets stay in your widget
library on your computer, and each page that you make gets them.

## Themes and languages

The settings menu has **Language** and **Theme**. The **Theme** menu has 13 themes: System, six dark themes, four light themes and two
high-contrast themes. Midnight is the default.

The **Language** menu has English, the language of your Garmin profile when it is built in, and the
languages that you add. The built-in languages are English, Italian, German, French, Spanish and
Portuguese. The [page settings](#page-settings) can keep other built-in languages in the file. The
page opens in the language of your Garmin profile until you choose one in the menu. _Auto_ follows
the language of the browser. The page can have no texts in the language of your Garmin profile, for
example Russian. Then it shows English, and the settings menu gives the name of that language. When
the assistant makes the page, it tells you this. It offers to add that language and asks if you want
one more. [Languages](languages.md) tells how to add a language.

## Units

The page uses the units of your Garmin profile (in Garmin Connect, the measurement units of your
user settings). The server reads them each time it writes the page. There is no units menu on the
page: change the setting in Garmin Connect, then update the dashboard.

| Value     | Metric | Statute US | Statute UK |
| --------- | ------ | ---------- | ---------- |
| Distance  | km     | mi         | mi         |
| Pace      | /km    | /mi        | /mi        |
| Speed     | km/h   | mph        | mph        |
| Elevation | m      | ft         | m          |
| Weight    | kg     | lb         | lb         |
| Swim pace | /100 m | /100 yd    | /100 m     |

Race names such as 5 km and 10 km stay the same in every system. If Garmin does not answer with
the setting, the page uses metric.

## Page settings

The `dashboard-setup` prompt asks you questions and writes a page with your answers. You can also
ask your assistant directly, for example "make a dashboard for my coach without my sleep data". The
assistant calls `writeDashboard` with `settings`:

| Setting           | What it does                                                               | Default                                                |
| ----------------- | -------------------------------------------------------------------------- | ------------------------------------------------------ |
| `title`           | replaces the title in every language                                       | the built-in title                                     |
| `headline`        | replaces the line under the title in every language                        | the built-in headline                                  |
| `sports`          | the boards to keep, for example `running` and `cycling`                    | all                                                    |
| `exclude`         | the data to leave out: `recovery`, `fitnessAge`, `zones`, `names`, `notes` | none                                                   |
| `languages`       | the built-in languages to keep: `en`, `it`, `de`, `fr`, `es`, `pt`         | English and the language of the Garmin profile         |
| `language`        | the language that the page opens in: `auto` or a language code             | the profile language when the page has it, else `auto` |
| `themes`          | the themes to keep                                                         | all                                                    |
| `theme`           | the theme that the page opens in                                           | `midnight`                                             |
| `workouts`        | compare the same run workout across weeks (the Workout trend widget)       | off                                                    |
| `recoveryHistory` | keep sleep and resting HR for the whole period (the Recovery trend widget) | off                                                    |
| `yearReview`      | adds the Year tab, with the recap of the calendar year                     | off                                                    |
| `shared`          | a page for another person: other users can read its file                   | off                                                    |
| `since`           | the first day of the page, as `yyyy-MM-dd`, in place of `weeks`            | none: the last `weeks` weeks                           |

The server leaves the excluded data and sports out of the file, and out of the digest for the coach
notes. `getYearReview` leaves them out of its answer too. The server cannot remove data from the
chat. If another tool showed the data earlier in the same chat, the assistant has it. Then only the
prompt tells the assistant not to use that data in the notes. Make a page for someone else in a new
chat. A widget does not show when the settings exclude its data. With `recovery` excluded, the page
has no Recovery board. `names` removes the names of the activities; the sport stays. A page can have
a name in `exclude` that your version of the server does not know, for example from a newer version.
Your version cannot leave out the data of that name: the data is in the file until a version that
knows the name writes the page. New settings that have `exclude`, also as an empty list, keep the
name when the settings block is valid JSON. Settings without `exclude` remove it, and they also put
all the excluded data back in the page. To remove only that name, edit `exclude` in the
`garmin-settings` block of the file. The file holds only the chosen languages and the CSS of the
chosen themes. A page without English (`["it"]`) opens in Italian for every reader; English stays in
the file only for a text that has no translation. With one language or one theme, the page has no
menu to choose it.

Each page keeps its own settings, so a personal page and a page for your coach can be two files, for
example `garmin-dashboard.html` and `garmin-dashboard-coach.html`. In the `dashboard-setup`
questions, you can type any file name or path, for example `~/Desktop/coach.html`. A name or
relative path is in the data folder. An update without `settings` keeps the settings of the page. To
update a page with another file name, give its file to the prompt:
`/mcp__garmin-personal__training-dashboard-update garmin-dashboard-coach.html`. The prompt
`dashboard-language` takes the file in the same way. New settings replace all the old settings, and
the server keeps the old page as `.bak`.

`workouts` is for a training plan whose sessions have the same name, for example "Tempo Run" every
week. Garmin names a run "<place> - <workout>", and the place does not count: "Riverside - Drill
Workout" and "Hillview - Drill Workout" are one workout. Every prompt that makes a page asks about
it when your runs repeat a name. With `workouts`, the server also loads the laps of the last 8 runs
of each repeated name. It downloads the .FIT file of each of those runs once, so the first build
takes longer, and keeps it in the data folder. An older run whose file is already there keeps its
laps. The history grows with each update, but an update downloads at most 8 files for each workout.
The Workout trend widget compares those sessions: pace, HR, efficiency and running form, and for
intervals the work laps, the reps and the fade. Laps on target is the share of the laps with a
planned target that were inside it, on a run from a planned workout; a lap without a target does not
count, and its change against the first session is in points. Without `workouts`, the page has no
Workout trend widget.

`recoveryHistory` keeps the date, sleep hours, sleep score and resting HR of each day of the period
in the page. The Recovery trend widget draws them as weekly averages, and it follows the week window.
The widgets of the last 14 days do not change, and a custom widget can read the rows
from `ctx.data.recovery`. A year adds about 21 KB to the file. It is off by default, because a page
that you share then holds more health data. A page that excludes `recovery` holds none of it. The
first update of a 52-week page asks Garmin for up to 24 ranges, and a later update asks for 2.
Garmin has a rate limit of about 100 requests in a short time. One real first update of a 52-week
page sent 81 requests: 45 calls and 36 .FIT downloads. `workouts` can add up to 8 .FIT files for each
workout. If the limit stops the recovery data of an update, the next update goes on from what it saved.

`yearReview` adds the Year tab, with the recap that `getYearReview` gives: of the year of today, and
until 14 January of the year before. The week window and the activity names do not change the Year
tab. Each update, also an automatic one, reads it again from the cache, with no more requests to
Garmin. An update from 1 to 14 January adds the last days of December to the recap of the year that
ended. When it cannot read it, the page has no recap, and only the log of the server says so. A
custom widget can read it from `ctx.data.year`. It is off by default, because it holds data of days
before the period of the page, also on a page that you share. `sports` and `exclude` apply to it.

The first update from 15 January replaces the recap of the year that ended with the recap of the new
year. An update that changes only the data makes no `.bak` file. To keep the recap, update the page
from 1 to 14 January, and then copy the file to another name. Do not update the copy. It keeps the
recap on any later day, and an automatic refresh does not change it, because it updates only the
pages that you give it.

A page that has no answer about the Year tab gets the offer one time: `training-dashboard-update`
asks, and saves the answer. The other settings of the page stay as they are. The automatic refresh
and `refresh` ask nothing and do not add the tab. You can also ask your assistant, in your own
words, for example "add the Year tab to my dashboard and keep its other settings". The layout, the
widgets and the languages of the page stay, and the page from before is the `.bak` file. On a page
that started with empty boards, the Year tab is empty: add its widgets with **Edit layout**. A page
that you share gets no offer.

An update asks Garmin for the activities of the weeks of the page and of as many weeks before them,
so a 12-week page can lack the first months of the year. The Year tab then says so, and the recap
lists these days in `coverage.missing`. To add them, ask your assistant for a
[year review](year-review.md) and say yes in the form, then update the page. A client with
no form fetches none of them. A review fetches no HRV and no resting HR. An update can drop the days
that a review fetched: ask for the review again.

`since` is for a page that starts on a day, for example the first day of a training plan. The page
starts on the Monday of the week of that day, and each update adds the new week, up to 52 weeks.
After 52 weeks, the page shows the last 52 weeks. A day in the week of today gives 1 week and the
current week, the shortest page. The day cannot be in the future. The prompts ask for the period
with the choices "the last 12 weeks", "since 1 January" with the year of today, and "from a day I
choose". `since` is a fixed day: a page since 1 January 2026 does not start again in January 2027,
it keeps growing up to 52 weeks. You can give the day in your own words; the assistant tells you the
day with the weekday and the month as words and waits for your yes. A page with `since` refuses a
`weeks` argument when it writes or shows the page. To go back to the last weeks, give new settings
without `since`. A recent `since` also makes the first update cheaper: it asks Garmin only for the
weeks since that day.

Settings need a page from the template, or a page that the assistant designed (`freeform`) with a
`garmin-settings` block. The freeform prompt adds that block when the new page has settings: `workouts`,
`recoveryHistory` or `yearReview`, or the settings that it keeps from the page that it replaces.

## Keyboard and screen readers

- The first Tab gives **Skip to the board**.
- On the tabs, the arrow keys, Home and End select a board.
- The consistency calendar is one Tab stop: the arrow keys move one day (up and down) or one week
  (left and right). Up and down stop at the ends of a week, and down from Sunday goes to the active
  days of that week. Escape closes the day details.
- Each chart has its data as a table that screen readers read instead of the picture.
- In edit mode the grip and the right edge of a widget work from the keyboard too: see
  [Change the layout](#change-the-layout).

## How the page keeps your changes

The page keeps its state in blocks of the file. The blocks hold the data, the layout, the custom
widgets, the languages that you add and the [page settings](#page-settings). An update replaces
the data block and the block of the built-in languages. It changes the layout block only to add a new
preset widget to a board that you edited. It also adds the widgets of your widget
library (`widgets.json` in the data folder).

An update that writes new page code also saves a refresh record in the page: the server version that
wrote the page before, the version that wrote it now, and the preset widgets that the update added
to the boards that you edited. A data-only update and a change of page settings keep the record. A new layout
starts the page without it, and so does an update to an older version with other page code. The page uses the record to show what is new.

The browser saves the layout when you select **Done**, but only in that browser. To keep the layout
in the page, select **Copy layout** and give the text to your assistant. The assistant saves it with
`editDashboard`. The copied layout also has the record of the preset widgets that each board has
met. The page uses this record to add new preset widgets one time. When the assistant saves a layout, the page shows the new layout and asks which one
to use. **Keep mine** goes back to the layout of the browser. **Use the new one** deletes the layout
from the browser.

The choice of theme and language stays in the browser.
