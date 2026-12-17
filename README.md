# Reports Dashboard

A private, self-updating view of what each of your direct reports is doing on
GitHub, sprint by sprint. A GitHub Actions workflow pulls the GitHub Project
every night and commits a snapshot; the dashboard page reads that data through
the GitHub API with a token that never leaves your browser.

Source: [HHS Project 13](https://github.com/orgs/HHS/projects/13) (Simpler
Grants.gov), plus the pull requests in `HHS/simpler-grants-gov`. History starts at
the beginning of quad 7 (sprint 7.1, 2026-09-02). Smarter Grants Management
(Project 84) was tracked until 2026-12-16 and then removed from
`config/settings.json`; see *Tracking another board* below to add a project back.

```
.github/workflows/sync.yml   nightly sync (10:00 UTC) + manual "Run workflow"
sync/sync.py                 the sync: GraphQL -> data/ (standard library only)
sync/backfill_snapshot_times.py  one-time repair: exact sprint-change times for old snapshots, from git history
sync/tests/                  offline tests + the fake GitHub that generates demo data
config/settings.json         projects, quad start, time zone, holidays, status names, bots, flag thresholds
config/roster.json           your direct reports (editable from the Admin tab)
docs/index.html              the dashboard (plus app.js, metrics.js, styles.css)
docs/demo-data.js            synthetic data for ?demo=1 - fictional people, tickets, PRs and dates
data/latest.json             written by the sync; what the dashboard reads
data/snapshots/YYYY-MM-DD.json  one compact snapshot per sync day (status/sprint/points/assignees,
                             the sync time, and GitHub's timestamp for each Sprint and Status value)
data/snapshot_times.json     those timestamps for snapshots written before they were stored inline
data/timeline_events.json    per-issue project status history (authoritative)
data/assign_events.json      per-issue assigned/unassigned history (authoritative)
AUDIT.md                     the 2026-12-16 audit: every claim on the page, defended or fixed
```

## Setup (about 15 minutes)

### 1. Create the private repo and push this folder

```bash
cd reports-dashboard
git init -b main && git add . && git commit -m "Reports dashboard"
gh repo create reports-dashboard --private --source . --push      # or create it on github.com and push
```

### 2. Add the sync token as a repository secret

The sync needs a token that can read the org project. Projects (v2) data is
GraphQL-only and always needs a token, even for public projects.

1. github.com → Settings → Developer settings → Personal access tokens →
   **Tokens (classic)** → Generate new token.
2. Scope: **`read:project`** only. (The repos are public, so no repo scope is
   needed. If a run fails with a permissions error on pull requests, add
   `public_repo`.) If the HHS org enforces SAML SSO you may need to click
   *Configure SSO → Authorize* on the token for HHS.
3. In your new repo: Settings → Secrets and variables → Actions → New repository
   secret → name **`GH_PROJECTS_TOKEN`**, paste the token.

### 3. Run the first sync

Actions → **Sync dashboard data** → Run workflow. The first run backfills from
2026-09-02: it reads every item in the project, PRs updated since then, and the
project status timeline of every issue in the window. Expect 1–3 minutes and a
`data/` commit when it finishes. The run summary shows the counts and any
warnings. After this it runs by itself every day at 10:00 UTC.

### 4. Create the browser token

The dashboard reads `data/latest.json` and saves roster/settings changes through
the API, so it needs a token scoped to **this repo only**.

Settings → Developer settings → Personal access tokens → **Fine-grained tokens**
→ Generate new token:

* Repository access: *Only select repositories* → `reports-dashboard`
* Permissions → Repository: **Contents: Read and write**, **Actions: Read and
  write** (for the *Run sync now* button), Metadata: Read (added automatically)
* Expiration: up to a year; you'll re-enter it on the Admin tab when it expires.

### 5. Open the dashboard

Either:

* **GitHub Pages** – Settings → Pages → Source: *Deploy from a branch* → `main`,
  folder **`/docs`**. Pages on a private repo needs GitHub Pro (or Team/
  Enterprise if you move it to an org). The published page contains no data –
  it is an empty shell until you enter the token – so the URL being reachable
  is fine. Your URL will be `https://<you>.github.io/reports-dashboard/`.
* **Or just open `docs/index.html`** from your clone in a browser. It works the
  same way (the API allows requests from a local file).

Enter `owner/reports-dashboard` and the fine-grained token → Connect. The token
is kept in that browser's localStorage; *Sign out* on the Admin tab clears it.

Try it before setup: open `docs/index.html?demo=1` (or the Pages URL with
`?demo=1`) to explore the dashboard on synthetic data.

## Day to day

Nothing. The green dot in the top-right means the data is fresh; it turns amber
after 36 hours without a sync (threshold in Admin). GitHub emails you when a
scheduled run fails. *Run sync now* on the Admin tab triggers the workflow and
reloads when it finishes.

**Adding people (e.g. the 10/16 cohort):** Admin → Roster → *+ Add person*, or
click their handle under *Seen in the data but not on the roster* (the sync
keeps everyone assigned on the projects, so new reports show up there as soon as
they have an item). Set *On team since* so sprints before their start show as
"—". *Save roster to repo* commits `config/roster.json`; metrics recompute
immediately because the data already includes them.

**Removing people:** Remove → Save. Their data stays in `data/`, so re-adding
restores their history. Untick *Active* instead to keep them in the People view
but out of the team roll-up.

**Thresholds** for the flags live on the Admin tab and in
`config/settings.json`.

## What the numbers mean

Every count on the page is the number of rows in a table on the same page, and the
tests fail if a card and its table can ever disagree (`sync/tests/invariants.js`).

* **Days** are calendar days in `timezone` (settings, default `America/New_York`). A
  sprint runs from 00:00 on its first day to the end of its last day, and every date
  on the page is shown in that same zone. (Bucketing in UTC put work finished on the
  last evening of a sprint into the next one.)
* **Completed** – Status became *Done* (timed by GitHub's own timestamp on the Status
  value; the issue timeline is the fallback), the issue was closed as completed, or the
  PR was merged. Credited to the sprint in which that happened, in full to everyone who
  was assigned at that moment – or first seen on it by the next sync, or added within
  two days. Someone added to finished work later than that gets no credit for it.
  Issues closed as *not planned* or *duplicate*, PRs closed unmerged and items in an
  ignored status are **dropped**, never completed – the board flips their Status to
  *Done*, but nothing was delivered. An issue that sits on both boards counts once.
* **Planned** (for a person) – items that were in the sprint *and assigned to them* at
  the end of the sprint's first day (after the board's ~1 am rollover job and sprint
  planning) or at the end of the sprint, plus anything they completed during the sprint
  while it was in the sprint. *From day 1* / *picked up later* says which. An item they
  were assigned only after the sprint ended is not part of their plan for it.
* **Outcome** – every planned item has exactly one: **finished** (done by sprint end),
  **not finished** (still theirs, not done), **dropped**, **handed off** (theirs on day
  1, someone else's by the end), or **still open** while the sprint is running.
  *Planned = the sum of these.* **Carried over** = not finished and now in a later
  sprint.
* **Carry-over from …** – in the planned table's *Theirs since* column, one badge for
  each earlier sprint the ticket was carried out of: it was in that sprint's plan (in
  the sprint at the end of its first day or at its end) and was still neither done nor
  dropped when that sprint ended. Amber when it was this person's unfinished item in
  that sprint, grey when the ticket was carried over but belonged to someone else
  then; a `~` in the badge means that part of the history is reconstructed.
* **Planned work finished** – finished ÷ (finished + not finished [+ still open]).
  This replaced "Done in planned sprint", which divided on-plan completions by *all
  completions* and therefore read 100% for anyone who finished nothing unplanned, no
  matter how much of the plan was left.
* **Against the plan** (completed items) – *planned* (in this sprint's plan), *late*
  (its Sprint field still pointed at an earlier sprint), *early* (planned for a later
  one), *unplanned* (no sprint). *Completed = the sum of these.*
* **Sprint and assignee history** – GitHub's API has no history for the Sprint field,
  but it stamps each value with the moment it was set. Every sync stores that stamp, so
  each move is dated to the second rather than "some time before that night's sync".
  Assignments come from the issue's assigned/unassigned events (exact); the daily
  snapshots are the fallback, and there a change is only known to lie between two syncs.
* **`~`** means *not fully observed*. A number carries it when the sprint includes days
  nobody was watching (before the first snapshot on 2026-10-07, or a stretch with no
  syncs), when a row behind it was reconstructed (from GitHub's stamps and the rollover
  job: an item the job moved into sprint N was in N-1 until then), or when a change fell
  between two syncs either side of a sprint boundary so an item could not be placed. A
  note on the page says which. A number without `~` rests on direct observation only.
* **Cycle time** – first *In Progress* to completion, counting **working days only**:
  Monday–Friday in the dashboard's time zone, minus any dates listed under `holidays`
  in settings (empty by default). Friday 3 pm to Monday 10 am is 19 hours. Items that
  skipped *In Progress* have no cycle time and are excluded; the card says how many of
  the completed items are in the median.
* **Reviews given / turnaround** – reviews submitted on PRs they did not author, each
  submission counted. Turnaround is from a request addressed to them personally until
  their first review after it, counting working days only (as for cycle time), one
  sample per answered request. Requests addressed to a team can't be attributed. PRs
  opened by bots (`bots` in settings; GraphQL logins, e.g. `renovate`) are left out of
  turnaround and of *waiting on their review* – those requests are automatic – and are
  listed separately instead; a review given on one still counts.
* **Average** (the first chip in the People view) – every ended sprint the person was
  on the team for from its first day, taken together. The sprint in progress, and a
  sprint they joined part-way through, are listed but not averaged. *Per sprint* cards
  are the total divided by the number of sprints. *Planned work finished* is pooled
  (total finished ÷ total finished + not finished) rather than an average of
  percentages, so a two-item sprint does not weigh as much as a ten-item one. Cycle
  time and review turnaround are medians over every item and every answered request.
  The sprint-by-sprint table under the cards holds every number that went in, with a
  Total and an Average row; below it are *Right now*, the plan for the sprint in
  progress, and what the previous sprint delivered. The Trailing record's *Avg /
  sprint* column uses the same sprints.
* **Average engineer** (the first entry in the People view's person picker) – not a
  person but a baseline: the mean of the engineers on the roster. For one sprint it is
  the mean over those who were on the team from that sprint's first day; someone who
  joined later is listed next to it but is not part of it. Counts and points are means
  of what each person's own page shows, so a shared item counts for each assignee.
  *Planned work finished* is pooled over those engineers, and cycle time and review
  turnaround are medians over all of their items and answered requests. Under the
  *Average* chip it is the mean of the ended sprints' baselines, built from its own
  sprint-by-sprint table the way a person's average is. Below the cards a table sets
  each engineer against the baseline with ▲ or ▼; green and amber mark the better and
  the worse side, and *Planned* is neither. There is no "right now", plan or work list
  for it, and it does not appear in the Overview, the Trailing record or the CSV.
* **Team totals** count each item once. Per-person numbers credit every assignee in
  full, so they sum to more than the team total when work is shared.
* **Flags** – *Quiet* (no PRs opened/merged, reviews, or status changes on their
  items for N working days, as of the last sync), *Overloaded* (items in flight ≥ N),
  *Over-committed* (planned points > N × their average completed points), *Blocked*
  (an item blocked ≥ N days), *Stale PR* (open non-draft PR idle ≥ N days), *Review
  backlog* (≥ N pending requests from people, or oldest ≥ N days), *High carry-over*
  (≥ N of last sprint's planned items not finished). Flags are prompts to look, not
  verdicts – comments and commits aren't synced.
* **Ages** ("in this status", PR age and idle time, waiting, blocked) are plain calendar
  time.
* **Deliberately not included:** commit counts, lines of code, PRs in repositories
  not listed in settings, anything outside the project(s) listed in settings. An item
  removed from a board disappears from past sprints too: the dashboard only knows
  items that are on the board today.

## Changing the window

`config/settings.json` → `quad_start`. The sync keeps items whose sprint starts
on/after that date, or that were updated/closed/merged after it, or that are
still in flight. Leave it at `2026-09-02` and the dashboard keeps showing every
sprint since; move it forward when you want to trim the view (older snapshots
stay in `data/snapshots/`). Sprint keys come from the Project 13 Sprint field
(`Sprint 7.3` → `7.3`), so quad 8 appears automatically.

## Tracking another board

The dashboard tracks whatever is listed under `projects` in `config/settings.json`;
today that is Project 13 only. To add a board, append an entry with its `number`,
a `name`, the `repos` whose pull requests should be synced, and
`"canonical_sprints": false`. Exactly one project (Project 13) has
`"canonical_sprints": true` and defines the sprints; a second board's iterations can
be named anything and are mapped onto the canonical sprint that contains their
midpoint. An issue that sits on two boards counts once. Removing an entry stops the
sync fetching that board: at the next run its items, and any credit people had for
them, leave the dashboard, past sprints included.

## Troubleshooting

* **Run fails with "Project … not found or token cannot read it"** – the
  classic token is missing `read:project`, or needs SSO authorization for HHS.
* **"GitHub rejected the token (401)"** in the dashboard – the fine-grained
  token expired or was pasted wrong. Admin → Connection → re-enter.
* **Data stale, no failed runs** – GitHub disables scheduled workflows after 60
  days without repository activity on *public* repos; private repos are not
  affected, but a manual run re-enables it either way.
* **Pages shows 404** – Pages needs GitHub Pro on a private repo; open
  `docs/index.html` locally instead.
* **Rate limits** – a full run costs roughly 1,500–3,000 GraphQL points of the
  5,000/hour budget; the script sleeps until the reset if it gets low. The run
  summary prints the cost.
* **Run fails with "refusing to publish a partial board"** – GitHub ended the item
  list early three times in a row (it happened silently on 2026-10-22: 1,500 of 7,750
  items). Nothing was written; the previous data stays up. Re-run the workflow.
* **A `~` next to a number** – see *`~`* above. Admin → Sync status lists every stretch
  with no syncs.
* **Warning "N snapshot(s) have no recorded sync time"** – `data/snapshot_times.json`
  is missing or does not cover them. Run `python3 sync/backfill_snapshot_times.py` in a
  full clone and commit the file; until then those sprints are marked `~`.
* **Warning "assignment events could not be fetched"** – the sync carried on with
  assignee history from the daily snapshots; the message has GitHub's reason.
* **A field was renamed in the project** – update `config/settings.json`
  (`fields`), then *Full re-sync*. Field names are matched ignoring case and
  surrounding whitespace.

## Tests

```bash
python3 sync/tests/test_sync.py            # offline end-to-end test of the sync with a fake GitHub
python3 sync/tests/test_sync.py --write-demo   # also regenerates docs/demo-data.js
node sync/tests/metrics.test.js            # unit tests for the metric definitions (incl. the audit's cases)
node sync/tests/invariants.js              # card-vs-table arithmetic on the demo data
node sync/tests/invariants.js .            # ...and on the real data in ./data (run from the repo root)
python3 sync/sync.py --rebuild             # no network: re-derive history in data/latest.json from data/
GH_TOKEN=... python3 sync/sync.py --dry-run    # real fetch, writes nothing
```

The status-history, items and pull-request queries have run nightly against the live
API since 2026-10-07. The assigned/unassigned query added in the 2026-12 audit was
written against GitHub's published schema and has not yet run live; it is isolated so
that if GitHub rejects it the sync still succeeds, records a warning, and falls back to
the daily snapshots. If a run fails, the log line that starts with `FAILED:` says why.
