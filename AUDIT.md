# Audit of the People view — 2026-12-16

Trigger: a Sprint 7.7 page that read "100% Done in planned sprint" above a table of
five items "planned but not finished". The brief was to check every claim the page
makes and either defend it or fix it.

**Result.** The 100% was a mislabelled ratio, but it was the smallest problem on that
page. Two of the five "not finished" items were not that person's planned work in 7.7
at all, and across the quad the planned / not-finished numbers were wrong in 42 of the
67 person-sprints that have any data. Completed counts, PR counts, review counts and
cycle times held up, with small corrections. Everything found is fixed, and the full
re-sync that completed the repair ran the same day (see *After the full re-sync*). No
per-person numbers are in this file because the repository is publicly readable
(finding 0).

The page now also says how sure it is. A number with `~` in front comes from a sprint
that was not fully observed; a number without one rests on direct observation only.

## The screenshot, line by line

| On the page | Verdict | What is true |
|---|---|---|
| Completed 2 · 5 pts | Defended | #13617 (Dec 3) and #12713 (Dec 2). |
| Planned 7 · 23 pts | **Wrong** | 5 · 13 pts. #13091 was never in 7.7 while 7.7 ran: its Sprint field was changed to 7.8 on Nov 19, to 7.9 on Dec 3, and back to 7.8 on Dec 9. The dashboard missed that because no sync ran Nov 7–29 and it dated the first move to Nov 30. #7586 was in 7.7, but this person was first assigned to it between Dec 10 and Dec 12; during the sprint it belonged to someone else. |
| Not finished 5 · 5 carried over | **Wrong** | 3 (#13113, #13632, #12861), all three carried into 7.8. |
| 100% Done in planned sprint | **Misleading** | The figure was (completed items whose Sprint field matched) ÷ (completed items) = 2 ÷ 2. It never looked at the plan. The honest number is planned work finished: 2 of 5 = 40% (5 of 13 pts). |
| PRs merged 2 · 2 opened | Defended | #13618, #13455 merged; #13657, #13618 opened. |
| Reviews given 2 · 2 PRs · 0 changes req. | Defended | #13436 (approved) and #13542 (later dismissed), both Nov 30. |
| Median cycle time 8.5d · 2 items | Correct as defined, definition changed | 2.1 and 15.0 calendar days. Cycle time now counts working days only: 2.1 and 11.0, median 6.5d. |
| Review turnaround 6.9d · median of 1 | Correct as defined, definition changed | Requested Mon Nov 23, reviewed Mon Nov 30: 164.5 hours on the clock, 116.5 working hours (4.9d). Thanksgiving still counts until it is listed under `holidays`. |
| In flight: #13091 "35d in progress" | **Misleading** | First moved to In Progress on Nov 10, went back to Todo, and has been In Progress again for 5 days. Now two columns: time in the current status, and date first started. |
| Waiting on their review (3), oldest 114d, and the "Review backlog" flag | **Wrong** | All three are Renovate dependency PRs that auto-request reviewers. Bots were meant to be ignored, but the setting said `renovate[bot]` and GraphQL reports `renovate`, so the filter never matched. No teammate is waiting on a review. |
| Planned-but-not-finished rows "done Dec 10 / Dec 11" | Defended, clarified | True, and those items were also carried to 7.8; the old column showed one fact or the other. Now "not finished · carried to 7.8 · done Dec 10". |

Before the re-sync the fixed page showed this sprint as ~5 planned, ~3 not finished,
~40%, with the `~` there because no sync ran during its first six days (Nov 25–30): an
item that was theirs on day 1 and gone by Nov 30 could not have been seen. There was
one. With GitHub's exact assignment history the page now shows ~6 planned: the same
five rows plus #13188, which was theirs on day 1 and reassigned on Nov 30 (outcome:
handed off). Not finished stays 3 and planned work finished stays 40%, because a
handed-off item counts on neither side.

## Findings

0. **The repository is public.** `git clone https://github.com/btabaska/reports-dashboard.git`
   works with no credentials, so the roster and every number on the dashboard are
   readable by anyone. The README describes it as private. Not changed here: visibility
   is your call (Settings → General → Danger zone), and Pages on a private repo needs Pro.

1. **"Done in planned sprint" answered a different question.** Denominator was completed
   items, not planned items, so it read 100% for anyone who finished nothing unplanned.
   It also dropped items finished ahead of their sprint from every bucket, so the
   breakdown did not add up. Replaced by *Planned work finished* and a four-way split of
   completed items (planned / late / early / unplanned) that sums to Completed.

2. **Planned work was charged to whoever is assigned today.** In the three ended
   sprints that have a snapshot from their last day (7.3, 7.4, 7.7), 19 of the 65
   planned-but-not-finished rows (29%) were charged to someone who was not assigned to
   the item when the sprint ended. On this board people assign themselves when they pick
   an item up, so this was systematic, not an edge case. An item now counts toward a
   person's sprint only if it was in the sprint *and theirs* at the end of day 1 or at
   the end of the sprint. Completions follow the same principle: credit goes to whoever
   was assigned when the item was completed (or first seen on it by the next sync, or
   added within two days), not to whoever is assigned today.

3. **Sprint moves were dated to the sync that noticed them, and there were holes.**
   GitHub has no history for the Sprint field, so the sync diffed consecutive daily
   snapshots and stamped each change with that day's date. No sync ran from Nov 6 to
   Nov 30 (24 days), so every move made in that stretch was dated Nov 30, which
   scrambled sprints 7.5–7.7. Dec 1 and Dec 9 have no snapshot either. Fix: GitHub
   stamps every Sprint value with the time it was set; every committed
   `data/latest.json` carried that stamp, so `sync/backfill_snapshot_times.py` recovered
   3,763 exact timestamps from git history (0 mismatches against 82,901 snapshot rows)
   and the sync now stores them going forward. In all 789 observed sprint changes the
   stamp fell inside the window in which the change was observed.

4. **A truncated fetch was published as the truth.** On Oct 22 GitHub ended the item
   list early: 1,500 of 7,750 items in project 13. The sync wrote it anyway. That day the
   dashboard ran on 38% of the board, and the 436 "sprint: none → X" events it left
   behind on Oct 23 hid where 282 items had been before that date. The sync now
   compares what it received with the count the API reports, retries, and refuses to
   write a partial board. History is rebuilt by comparing each item with the last
   snapshot it appeared in.

5. **"Planned at sprint start" was taken before the sprint was planned.** The check ran
   at 00:00 UTC on day 1, six hours before the board's rollover job (about 06:15 UTC)
   moves unfinished work into the new sprint. It only worked by accident, when a sync
   ran later that same day. Now taken at the end of day 1.

6. **Sprints were cut at midnight UTC, dates were shown in local time.** Work finished
   on the last evening of a sprint was credited to the next one while the table showed
   the previous day's date. Seven events were affected, including three completions
   credited to 7.1 that happened on Sep 1. Days are now calendar days in one configured
   zone (`timezone`, default America/New_York) for both bucketing and display.

7. **Closed-as-not-planned and duplicate issues counted as completed.** The board flips
   Status to Done on any close; 105 such items exist, 2 had been credited to people on
   the roster. They are now *dropped*: never completed, and not counted against the plan.

8. **Team totals double-counted shared work.** The roll-up summed per-person numbers.
   Sprint 7.6 showed 40 items / 127 pts completed for 27 distinct items / 89 pts. Team
   cards now count each item once and say how many per-person credits that represents.
   An issue that sits on both project boards (48 exist, none on the roster today) is
   likewise one piece of work.

9. **Bot filter never matched** (see the screenshot table). Four of ten people carried a
   false "Review backlog — oldest 114d" flag. Bot PRs are now excluded from waiting
   reviews and turnaround and listed separately in small print; reviews actually given
   on them still count, as before.

10. **Completion time could come from a stale timeline event.** 99 of 1,811 Done
    transitions (5.5%) never appear in the issue timeline, and for 7 items the time the
    dashboard used differed from the Status value's timestamp. Completion is now timed
    by the Status value's own timestamp, with the timeline as fallback. No completion
    moved sprint.

11. **Cycle time and review turnaround counted weekends.** Both were plain elapsed time.
    They now count working days only: Monday–Friday in the dashboard's time zone, minus
    any dates under `holidays` in settings (empty by default). Ages (in this status, PR
    age, waiting, blocked) remain calendar time and are labelled so.

12. **Pull requests from the second configured repository are missing, silently.**
    `HHS/smarter-grants-management` has returned no PRs since Oct 15 (116 before). The
    sync only logged it. It is now a warning in Admin. Nobody on the current roster
    authored or reviewed a PR there before it went quiet, so no number on the page
    changed, but it would for anyone added who works there. Closed on Dec 16 by
    removing Smarter Grants Management from the dashboard altogether (see *Smarter
    Grants Management removed* below).

## Claim ledger

| Claim | Verdict | Note |
|---|---|---|
| Completed (count, points) | Defended, corrections | Independent recount matched; corrections are findings 2, 6, 7, 10. |
| Who gets credit for a completion | Tightened | Was "everyone assigned today". All 285 current credits go to someone who was on the item when it was completed or at the first sync after it; the rule now says so, so a later reassignment can neither take credit away nor hand it to someone new. For completions during the November hole "the first sync after" was up to three weeks later, and those credits are marked `~`. Shared items show a +n badge. |
| Planned (count, points) | Fixed | Findings 2, 3, 4, 5. Now lists every planned item with its outcome. |
| Not finished / carried over | Fixed | Same. Dropped and handed-off items are separate outcomes. |
| Done in planned sprint | Replaced | Finding 1. |
| PRs merged / opened | Defended, one gap | All 93 merged PRs target `main`. Finding 12: one configured repo contributes nothing. |
| Reviews given, PRs reviewed, changes requested | Defended | Counts submissions. A changes-requested review that was later dismissed shows as dismissed. Reviews per PR are now fetched 100 at a time (was 50; one PR sat exactly at the cap). |
| Review turnaround | Changed | Working days (finding 11). One sample per answered request; bot PRs excluded. |
| Median cycle time | Changed | Working days (finding 11). First In Progress → done. 53 of 374 completed items skipped In Progress and have none; the card says how many are in the median. |
| In flight now | Defended, relabelled | Closed items can no longer appear; "Since" split into current-status age and first-started date. |
| Open PRs authored (age, idle) | Defended | Calendar time. |
| Waiting on their review | Fixed | Finding 9. |
| Trend chart | Fixed by inheritance | Plots the corrected planned/completed numbers. |
| Flags | Fixed by inheritance | Review backlog (finding 9), High carry-over (findings 2–3), Over-committed now ignores dropped and handed-off points. Quiet uses exact timestamps. |
| Overview team cards, charts | Fixed | Finding 8. |
| Trailing record and CSV | Fixed | Same numbers as the cards; CSV columns renamed to match. |
| "Synced N ago" | Defended | Admin now also lists every stretch with no syncs. |

## What `~` means, and how much of it there is

A plan number carries `~` when (a) the sprint includes days nobody was watching —
before the first snapshot on Oct 7, or Nov 7–29; (b) a row behind it was reconstructed;
or (c) a change fell between two syncs either side of a sprint boundary, so an item
could not be placed. The page says which in a note above the cards, and reconstructed
rows are tagged individually.

Reconstruction uses GitHub's exact last-change stamps plus one inference: an item the
rollover job moved into sprint N was in sprint N−1 until that moment. Where both could
be checked, that held in 284 of 286 cases. Who was assigned during an unobserved
stretch is taken from the nearest snapshot, or from the moment the item was first moved
to In Progress.

Before the re-sync, with assignment known only from daily snapshots, 51 of the 67
person-sprints carried `~` on their plan numbers and 161 of 408 planned rows were
tagged. After it, with exact assignment history, 45 of 409 rows are tagged and no item
is left unplaceable. 49 person-sprints still carry the sprint-level `~`: sprints
7.1–7.3 and 7.5–7.7 keep it permanently, because what the Sprint field said on days
nobody recorded cannot be recovered in full. 7.4 and 7.8 onward are fully observed.

## How this was verified

- An independent recomputation in Python, straight from the git history of every sync,
  sharing no code with the dashboard: all 80 person-sprints agree with `metrics.js` on
  every planned item (408), its outcome, whether it is marked `~`, and every
  completion (285). It mirrors the same definitions, so it checks the implementation
  and the data pipeline, not the definitions.
- The real page rendered headlessly for every person × sprint: 2,418 card-versus-table
  checks, 0 failures, on both the current data and the rebuilt data.
- `sync/tests/invariants.js`: 3,498 arithmetic checks on the real data (planned = sum of
  outcomes, completed = sum of plan relations, nobody charged for an item they did not
  hold at sprint end, no credit without holding the item at completion, nothing shown
  as exact that rests on reconstruction, nothing completed twice, team ≤ sum of people).
- A second reviewer was asked to break the first version of this rewrite and did, in
  nine places: credit by today's assignee, a finished item flipping to "not finished"
  when its assignee was later removed, changes between two syncs treated as exact,
  reconstructed sprints shown without `~`, a missing timestamp file degrading silently,
  double-counting across boards, and three sync robustness gaps. Each is fixed and
  pinned by a test in `sync/tests/metrics.test.js` or `sync/tests/test_sync.py`.
- Not verified: the boards on GitHub directly. "Truth" here means every sync ever
  committed to this repository, plus (after the re-sync) GitHub's own assigned /
  unassigned events for every issue.
- The new assigned/unassigned query had not run live when this was written. It has now;
  see the next section. It stays isolated: if GitHub ever rejects or rate-limits it,
  the sync succeeds with a warning and uses the daily snapshots.

## Known limits

- An item removed from a project board disappears from past sprints too. The dashboard
  only knows items that are on the boards today.
- With snapshot-based assignment, someone assigned between the last sync of a sprint and
  midnight is not counted for that sprint; their cell says one item "could not be
  placed". Exact assignment events remove this.
- The "started in this sprint, now in a later one" inference, used only where nothing
  else is recorded, was wrong in 17 of the 127 cases where it could be checked. Rows
  that rest on it are tagged. On the rebuilt data that is 3 rows.

## After the full re-sync (2026-12-16, 18:27 UTC)

The changes were pushed and a full re-sync ran on the new code (workflow run 74, 428
seconds, 224 API calls).

- **The assignment query worked first time.** 2,434 of 2,435 items have exact assignee
  history from GitHub's events, replayed and matched against today's assignees. The
  one exception is a draft item, which has no events.
- **All 46 snapshots have exact times.** No warnings other than the known ones: the
  November hole, and `HHS/smarter-grants-management` unreadable (finding 12).
- **The `~` did its job.** After the re-sync the plan rows of 36 ended person-sprints
  differ from the snapshot-based version, nearly all because of the exact assignment
  history. Every one of them had been marked `~`. None of the person-sprints shown
  without `~` changed.
- **Re-verified on the live data:** the independent recomputation (now replaying
  GitHub's assignment events itself) agrees on all 80 person-sprints, 409 planned rows
  and 287 completions; 3,505 invariant checks hold; 2,418 card-versus-table checks on
  the rendered page, 0 failures.

**Why no sync ran Nov 7–29.** The schedule did fire every day. The runs failed: the
ones sampled (Nov 7 and Nov 23–27) all failed, and on Nov 7 the fetch step died within
a second. The last success was Nov 6, thirty days after the first sync on Oct 7, which
is what a 30-day access token expiring looks like. The token itself cannot be seen
from outside. Separately, the scheduled runs start between about 4 and 22 hours after
the 10:00 UTC cron time, which is why the sync times wander.

## Smarter Grants Management removed (2026-12-16)

At the owner's request the dashboard no longer tracks Smarter Grants Management:
Project 84 and `HHS/smarter-grants-management` are gone from `config/settings.json`,
so from the next sync the board is not fetched and its 166 items leave the data.

- Checked before removing: none of those items is assigned to anyone on the roster and
  no pull request from that repository is in the data, so every per-person number,
  flag, team total and sprint-team total is identical with and without it. The only
  visible changes are two warnings fewer in Admin and one handle fewer in the "not on
  the roster" list.
- The sync can still follow a second board (README, *Tracking another board*). That
  path is kept under test with a fixture, and the demo data now shows Project 13 only.
- Old snapshots still contain the Project 84 rows. They are ignored.

## Still open

1. Check the expiry date of the `GH_PROJECTS_TOKEN` secret. If the token created on
   Nov 30 is also a 30-day token, the sync will start failing again around Dec 30, and
   the only signs are GitHub's failure emails and the amber "Synced N ago" dot.
2. Finding 0: the repository is public.
