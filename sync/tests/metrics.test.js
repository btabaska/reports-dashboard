/* Unit tests for docs/metrics.js against small hand-built datasets.
   Run from the repo root:  node sync/tests/metrics.test.js */
const assert = require("assert");
const path = require("path");
const M = require(path.join(__dirname, "..", "..", "docs", "metrics.js"));
const { checkInvariants } = require("./invariants.js");

const settings = {
  quad_start: "2026-09-02", timezone: "America/New_York",
  statuses: { done: ["Done"], in_progress: ["In Progress"], in_flight: ["In Progress", "In Review"], blocked: ["Blocked"], ignored: ["Closed - OUTDATED"] },
  flags: { quiet_working_days: 5, wip_threshold: 4, overload_ratio: 1.5, blocked_days: 2, stale_pr_days: 5, review_backlog_count: 3, review_backlog_days: 3, carryover_ratio: 0.5, stale_sync_hours: 36 },
  bots: ["renovate[bot]"],
};
const sprints = [
  { key: "7.1", title: "Sprint 7.1", start: "2026-09-02", end: "2026-09-15", days: 14 },
  { key: "7.2", title: "Sprint 7.2", start: "2026-09-16", end: "2026-09-29", days: 14 },
  { key: "7.3", title: "Sprint 7.3", start: "2026-09-30", end: "2026-10-13", days: 14 },
  { key: "7.4", title: "Sprint 7.4", start: "2026-10-14", end: "2026-10-27", days: 14 },
];
const NOW = Date.parse("2026-10-07T12:00:00Z");
const item = (o) => Object.assign({ id: o.id, content_id: "C" + o.id, project: 13, type: "issue", archived: false, number: +o.id.slice(1), repo: "HHS/simpler-grants-gov",
  title: "t" + o.id, url: "u", state: "OPEN", state_reason: null, created_at: "2026-08-20T00:00:00Z", updated_at: "2026-10-01T00:00:00Z", closed_at: null, merged_at: null,
  assignees: ["Alice"], labels: [], status: "Todo", status_updated_at: null, sprint: null, sprint_updated_at: null, points: 3 }, o);
const sp = (key) => { const s = sprints.find((x) => x.key === key); return { key, title: "Sprint " + key, start: s.start, end: s.end, native: true }; };

// =====================================================================================================
// 1. Data written by the previous sync (day-granular snapshot events, no per-item timelines)
// =====================================================================================================
const items = [
  // done inside 7.1; In Progress Fri Sep 4 -> Done Mon Sep 7 = 3 calendar days, 1 working day; pre-planned for 7.1 on Aug 25
  item({ id: "I1", status: "Done", state: "CLOSED", state_reason: "COMPLETED", closed_at: "2026-09-10T00:00:00Z", sprint: sp("7.1"), sprint_updated_at: "2026-08-25T00:00:00Z", points: 5 }),
  // in 7.1 at its end, moved to 7.2 on Sep 17 (seen by the Sep 18 snapshot), done in 7.2 -> not finished in 7.1, planned + finished in 7.2
  item({ id: "I2", status: "Done", state: "CLOSED", state_reason: "COMPLETED", closed_at: "2026-09-20T00:00:00Z", sprint: sp("7.2"), sprint_updated_at: "2026-09-17T15:00:00Z", points: 2 }),
  // started in 7.1, now in 7.3, still open, and nothing recorded for 7.1 -> reconstructed carry-over from 7.1
  item({ id: "I3", status: "In Progress", status_updated_at: "2026-09-10T09:00:00Z", sprint: sp("7.3"), sprint_updated_at: "2026-09-30T06:22:00Z", points: 8 }),
  // blocked for 4 days in 7.3
  item({ id: "I4", status: "Blocked", status_updated_at: "2026-10-03T12:00:00Z", sprint: sp("7.3"), sprint_updated_at: "2026-09-29T15:00:00Z", points: 1 }),
  // closed as not planned -> dropped, never completed
  item({ id: "I5", status: "Todo", state: "CLOSED", state_reason: "NOT_PLANNED", closed_at: "2026-09-12T00:00:00Z", sprint: sp("7.1"), sprint_updated_at: "2026-08-25T00:00:00Z" }),
  // Bob's: done in 7.3 with no sprint -> unplanned
  item({ id: "I6", assignees: ["bob"], status: "Done", state: "CLOSED", state_reason: "COMPLETED", closed_at: "2026-10-02T00:00:00Z", points: 3 }),
];
const history = [
  { at: "2026-09-04T09:00:00Z", item: "I1", f: "status", from: "Todo", to: "In Progress", src: "timeline" },
  { at: "2026-09-07T09:00:00Z", item: "I1", f: "status", from: "In Progress", to: "Done", src: "timeline" },
  { at: "2026-09-18T00:00:00Z", item: "I2", f: "sprint", from: "7.1", to: "7.2", src: "snapshot" },
  { at: "2026-09-19T09:00:00Z", item: "I2", f: "status", from: "In Progress", to: "Done", src: "timeline" },
  { at: "2026-09-10T09:00:00Z", item: "I3", f: "status", from: "Todo", to: "In Progress", src: "timeline" },
  { at: "2026-10-03T12:00:00Z", item: "I4", f: "status", from: "In Progress", to: "Blocked", src: "timeline" },
  { at: "2026-10-01T10:00:00Z", item: "I6", f: "status", from: "In Progress", to: "Done", src: "timeline" },
];
const prs = [
  { id: "P1", repo: "HHS/simpler-grants-gov", number: 500, title: "p1", url: "u", state: "MERGED", is_draft: false, author: "alice", created_at: "2026-09-05T00:00:00Z", updated_at: "2026-09-06T00:00:00Z", merged_at: "2026-09-06T00:00:00Z",
    pending_reviewers: [], review_requests: [{ reviewer: "bob", at: "2026-09-05T01:00:00Z", removed_at: null }], reviews: [{ author: "bob", state: "APPROVED", at: "2026-09-05T05:00:00Z" }], linked_issues: [] },
  { id: "P2", repo: "HHS/simpler-grants-gov", number: 501, title: "p2", url: "u", state: "OPEN", is_draft: false, author: "alice", created_at: "2026-09-25T00:00:00Z", updated_at: "2026-09-26T00:00:00Z", merged_at: null,
    pending_reviewers: ["bob", "team:core"], review_requests: [{ reviewer: "bob", at: "2026-09-25T01:00:00Z", removed_at: null }, { reviewer: "team:core", at: "2026-09-25T01:00:00Z", removed_at: null }], reviews: [], linked_issues: [] },
  // GraphQL reports the bot as "renovate"; settings say "renovate[bot]" - they must still match
  { id: "P3", repo: "HHS/simpler-grants-gov", number: 502, title: "bot", url: "u", state: "OPEN", is_draft: false, author: "renovate", created_at: "2026-10-06T00:00:00Z", updated_at: "2026-10-06T00:00:00Z", merged_at: null,
    pending_reviewers: ["alice"], review_requests: [{ reviewer: "bob", at: "2026-10-06T00:00:00Z", removed_at: null }], reviews: [{ author: "bob", state: "APPROVED", at: "2026-10-06T08:00:00Z" }], linked_issues: [] },
];
const latest = { meta: { generated_at: "2026-10-07T11:00:00Z", first_snapshot: "2026-09-16" }, quad_start: "2026-09-02", sprints, projects: [], items, prs, history };
const roster = { people: [{ name: "Alice", login: "alice", since: "2026-09-02", active: true }, { name: "Bob", login: "bob", since: "2026-09-02", active: true }, { name: "New", login: "newbie", since: "2026-10-16", active: true }] };

const m = M.compute(latest, roster, settings, NOW, NOW);
checkInvariants(m, "legacy fixture");
assert.strictEqual(m.quality.legacy, true, "no per-item timelines -> legacy mode");
assert.deepStrictEqual(m.sprints.map((s) => s.key), ["7.1", "7.2", "7.3"], "future sprints excluded");
assert.strictEqual(m.currentSprint.key, "7.3");
const alice = m.people.find((p) => p.login === "alice");
const a71 = alice.perSprint["7.1"], a72 = alice.perSprint["7.2"], a73 = alice.perSprint["7.3"];
const ids = (arr) => arr.map((e) => (e.f || e).item.id).sort();

// completion & attribution
assert.strictEqual(a71.completedCount, 1, "I1 completed in 7.1 (I5 closed as not planned must not count)");
assert.strictEqual(a71.completedPoints, 5);
assert.strictEqual(a71.cycleMedianDays, 1, "cycle time counts working days: Friday 09:00 to Monday 09:00 is one day, not three");
assert.strictEqual(a71.completed[0].cycleCalendarDays, 3, "the calendar span is kept for the tooltip");
assert.strictEqual(a72.completedCount, 1, "I2 completed in 7.2");
assert.strictEqual(a72.onPlanCount, 1, "I2 was in 7.2 when it was finished and at the sprint's end: planned");
assert.strictEqual(a72.lateCount, 0);
// planning & outcomes
assert.deepStrictEqual(ids(a71.planned), ["I1", "I2", "I3", "I5"], "I1, I2 (in 7.1 at its end), I5 (dropped) and I3 (reconstructed)");
assert.deepStrictEqual(ids(a71.finished), ["I1"]);
assert.deepStrictEqual(ids(a71.notFinished), ["I2", "I3"], "I2 and I3 not finished in 7.1");
assert.deepStrictEqual(ids(a71.dropped), ["I5"], "closed as not planned during the sprint: dropped, not 'not finished'");
assert.deepStrictEqual(ids(a71.carried), ["I2", "I3"], "both now sit in later sprints");
assert.strictEqual(a71.planned.find((e) => e.f.item.id === "I3").how, "inferred");
assert.strictEqual(a71.planned.find((e) => e.f.item.id === "I1").approx, false, "I1: exact");
assert.strictEqual(a71.finishRate, 1 / 3, "planned work finished = finished / (finished + not finished); dropped left out");
assert.deepStrictEqual(ids(a72.planned), ["I2"]);
assert.strictEqual(a72.planned[0].how, "added", "I2 joined 7.2 on its second day");
assert.strictEqual(a72.finishRate, 1);
assert.deepStrictEqual(ids(a73.planned), ["I3", "I4"], "I3 and I4 planned in 7.3 (running)");
assert.strictEqual(a73.notFinishedCount, 0, "a running sprint has nothing 'not finished' yet");
assert.strictEqual(a73.openCount, 2);
assert.strictEqual(a73.finishRate, 0);
// now
assert.strictEqual(alice.current.wip, 2, "I3 in progress + I4 blocked");
assert.strictEqual(alice.current.blocked.length, 1);
assert.ok(alice.current.blocked[0].blockedDays > 3.9 && alice.current.blocked[0].blockedDays < 4.1, "blocked ~4 days");
assert.strictEqual(alice.current.openPrs.length, 1, "P2 open");
assert.deepStrictEqual(alice.current.openPrs[0].pending, ["bob"], "team requests are not attributed");
assert.strictEqual(alice.current.pendingReviews.length, 0, "a bot PR auto-requesting alice's review is not a waiting review");
assert.strictEqual(alice.current.pendingBotReviews.length, 1, "...but it is reported separately, not hidden");
// flags
const types = alice.flags.map((f) => f.type).sort();
// not quiet: I4 changed status on Oct 3, inside the 5-working-day window; over-committed: 9 pts planned vs 3.5 avg
assert.deepStrictEqual(types, ["blocked", "overcommitted", "stale_pr"], `alice flags: ${types}`);
// a week later with no new activity she is quiet
const later = M.compute(latest, roster, settings, Date.parse("2026-10-13T12:00:00Z"));
assert.ok(later.people.find((p) => p.login === "alice").flags.some((f) => f.type === "quiet"), "quiet after a week of silence");
assert.strictEqual(later.people.find((p) => p.login === "alice").current.activeDates.length, 0);
// bob: reviews & turnaround
const bob = m.people.find((p) => p.login === "bob");
assert.strictEqual(bob.perSprint["7.1"].reviewsCount, 1);
assert.strictEqual(bob.perSprint["7.1"].reviewTurnaroundMedianH, 3, "requested Fri 21:00 Eastern, reviewed Sat 01:00 Eastern: only the three Friday hours count");
assert.strictEqual(bob.perSprint["7.3"].reviewsCount, 1, "a review given on a bot PR is still a review given");
assert.strictEqual(bob.perSprint["7.3"].reviewTurnaroundSample, 0, "...but bot PRs do not feed turnaround");
assert.strictEqual(bob.current.pendingReviews.length, 1, "P2 waiting on bob");
assert.ok(bob.current.pendingReviews[0].waitingDays > 12, "waiting since Sep 25");
assert.ok(bob.flags.some((f) => f.type === "review_backlog"), "oldest pending > 3 days");
assert.strictEqual(bob.perSprint["7.3"].completedCount, 1);
assert.strictEqual(bob.perSprint["7.3"].unplannedCount, 1, "I6 had no sprint");
// roster start date
const newbie = m.people.find((p) => p.login === "newbie");
assert.strictEqual(newbie.perSprint["7.3"].active, false, "not on the team before 10/16");
assert.strictEqual(newbie.flags.length, 0, "no flags before start date");
// team & unrostered
assert.strictEqual(m.team.perSprint["7.1"].completedCount, 1);
assert.strictEqual(m.team.perSprint["7.1"].people, 2, "newbie excluded from 7.1 roll-up");
assert.deepStrictEqual(m.unrostered, [], "no unrostered humans (the bot is not a person)");
assert.strictEqual(m.progress.elapsedDays, 7);
assert.strictEqual(m.sync.stale, false);
assert.strictEqual(M.compute(latest, roster, settings, NOW, NOW + 40 * M.HOUR).sync.stale, true, "stale after 36h without a sync");
// sprint teams
const teamRoster = { people: roster.people.map((p) => ({ ...p, team: p.login === "bob" ? "Discovery & Ops" : p.login === "alice" ? "Apply" : "" })) };
const tm = M.compute(latest, teamRoster, { ...settings, sprint_teams: ["Apply", "Discovery & Ops"] }, NOW, NOW);
assert.deepStrictEqual(tm.teams.map((t) => t.name), ["Apply", "Discovery & Ops"]);
assert.deepStrictEqual(tm.teams[0].members.map((x) => x.login), ["alice"], "only Alice on Apply");
assert.deepStrictEqual(tm.teams[1].members.map((x) => x.login), ["bob"], "newbie has no team");
for (const s of tm.sprints) {
  const a = tm.teams[0].perSprint[s.key], b = tm.teams[1].perSprint[s.key], all = tm.team.perSprint[s.key];
  assert.strictEqual(a.completedCount, tm.people.find((p) => p.login === "alice").perSprint[s.key].completedCount);
  assert.strictEqual(b.reviewsCount, tm.people.find((p) => p.login === "bob").perSprint[s.key].reviewsCount);
  assert.ok(a.completedPoints + b.completedPoints <= all.completedPoints, "teams never exceed the whole-team total");
}
assert.strictEqual(tm.teams[1].current.pendingReviews, 1, "bob's pending review rolls up to his team");
assert.deepStrictEqual(m.teams, [], "no sprint_teams setting → no team roll-ups");
// case-insensitive assignee matching
assert.strictEqual(alice.itemCount, 5, "Alice matched case-insensitively");

// =====================================================================================================
// 2. Data from the current sync: exact Sprint and assignee timelines on every item
//    (the cases the 2026-12 audit found wrong on the live board)
// =====================================================================================================
const NOW2 = Date.parse("2026-12-16T05:00:00Z");
const sprints2 = [
  { key: "7.6", title: "Sprint 7.6", start: "2026-11-11", end: "2026-11-24", days: 14 },
  { key: "7.7", title: "Sprint 7.7", start: "2026-11-25", end: "2026-12-08", days: 14 },
  { key: "7.8", title: "Sprint 7.8", start: "2026-12-09", end: "2026-12-22", days: 14 },
  { key: "7.9", title: "Sprint 7.9", start: "2026-12-23", end: "2027-01-05", days: 14 },
];
const s2 = (key) => { const s = sprints2.find((x) => x.key === key); return { key, title: "Sprint " + key, start: s.start, end: s.end, native: true }; };
const it2 = (o) => item(Object.assign({ created_at: "2026-10-30T00:00:00Z", updated_at: "2026-12-15T00:00:00Z", assignees: ["my"] }, o));
const items2 = [
  // A. in 7.7 since the rollover, hers since Nov 17, done Dec 2 -> planned from day 1, finished
  it2({ id: "J1", points: 2, status: "Done", status_updated_at: "2026-12-02T14:57:00Z", state: "CLOSED", state_reason: "COMPLETED", closed_at: "2026-12-02T14:41:00Z", sprint: s2("7.7"),
        sprint_tl: [["2026-10-27T16:57:08Z", "7.6", "x"], ["2026-11-25T06:13:46Z", "7.7", "x"]], assignee_tl: [["2026-10-30T00:00:00Z", [], "x"], ["2026-11-17T15:00:00Z", ["my"], "x"]] }),
  // B. created and finished mid-sprint -> planned (picked up later), finished
  it2({ id: "J2", points: 3, status: "Done", status_updated_at: "2026-12-03T19:58:00Z", state: "CLOSED", state_reason: "COMPLETED", closed_at: "2026-12-03T19:58:00Z", sprint: s2("7.7"), created_at: "2026-12-01T17:15:00Z",
        sprint_tl: [["2026-12-01T17:15:07Z", "7.7", "x"]], assignee_tl: [["2026-12-01T17:15:00Z", ["my"], "x"]] }),
  // C. in 7.7 all sprint, but she was only assigned on Dec 11, after it ended -> NOT part of her 7.7 (the #7586 case)
  it2({ id: "J3", points: 5, status: "In Review", status_updated_at: "2026-12-11T12:00:00Z", sprint: s2("7.8"), assignees: ["mq", "my"],
        sprint_tl: [["2026-11-13T19:36:39Z", "7.7", "x"], ["2026-12-09T06:16:07Z", "7.8", "x"]], assignee_tl: [["2026-10-30T00:00:00Z", [], "x"], ["2026-11-30T20:00:00Z", ["mq"], "x"], ["2026-12-11T10:00:00Z", ["mq", "my"], "x"]] }),
  // D. hers, but its Sprint field said 7.8 then 7.9 for the whole of 7.7 -> NOT planned in 7.7 (the #13091 case)
  it2({ id: "J4", points: 5, status: "In Progress", status_updated_at: "2026-12-10T15:00:00Z", sprint: s2("7.8"),
        sprint_tl: [["2026-11-05T17:09:42Z", "7.7", "x"], ["2026-11-06T17:17:28Z", "7.7", "u"], ["2026-11-19T19:56:24Z", "7.8", "x"], ["2026-12-03T20:01:34Z", "7.9", "x"], ["2026-12-09T05:25:00Z", "7.8", "x"]],
        assignee_tl: [["2026-10-30T00:00:00Z", [], "x"], ["2026-11-20T00:00:00Z", ["my"], "x"]] }),
  // E. in 7.7, picked up on its last day, rolled to 7.8, done Dec 10 -> planned (picked up later), not finished, carried over
  it2({ id: "J5", points: 3, status: "Done", status_updated_at: "2026-12-10T18:53:00Z", state: "CLOSED", state_reason: "COMPLETED", closed_at: "2026-12-10T18:53:00Z", sprint: s2("7.8"),
        sprint_tl: [["2026-11-02T21:09:46Z", "7.7", "x"], ["2026-12-09T06:16:07Z", "7.8", "x"]], assignee_tl: [["2026-10-30T00:00:00Z", [], "x"], ["2026-12-08T17:54:00Z", ["my"], "x"]] }),
  // F. finished at 8:39 pm Eastern on the last day of 7.6 (01:39 UTC the next day) -> belongs to 7.6, not 7.7
  it2({ id: "J6", points: 3, status: "Done", status_updated_at: "2026-11-25T01:39:00Z", state: "CLOSED", state_reason: "COMPLETED", closed_at: "2026-11-25T01:39:00Z", sprint: s2("7.6"),
        sprint_tl: [["2026-11-17T21:27:09Z", "7.6", "x"]], assignee_tl: [["2026-10-30T00:00:00Z", ["my"], "x"]] }),
  // G. closed as a duplicate; the board flipped its Status to Done -> dropped, not completed
  it2({ id: "J7", points: 8, status: "Done", status_updated_at: "2026-12-04T10:00:00Z", state: "CLOSED", state_reason: "DUPLICATE", closed_at: "2026-12-04T10:00:00Z", sprint: s2("7.7"),
        sprint_tl: [["2026-11-20T00:00:00Z", "7.7", "x"]], assignee_tl: [["2026-10-30T00:00:00Z", ["my"], "x"]] }),
  // H. hers on day 1 of 7.7, reassigned to someone else mid-sprint -> handed off (neither finished nor not finished)
  it2({ id: "J8", points: 2, status: "In Progress", status_updated_at: "2026-12-05T10:00:00Z", sprint: s2("7.8"), assignees: ["mq"],
        sprint_tl: [["2026-11-20T00:00:00Z", "7.7", "x"], ["2026-12-09T06:16:07Z", "7.8", "x"]], assignee_tl: [["2026-10-30T00:00:00Z", ["my"], "x"], ["2026-12-01T10:00:00Z", ["mq"], "x"]] }),
  // I. shared by two rostered people, done in 7.7 -> each is credited, the team counts it once
  it2({ id: "J9", points: 5, status: "Done", status_updated_at: "2026-12-05T10:00:00Z", state: "CLOSED", state_reason: "COMPLETED", closed_at: "2026-12-05T10:00:00Z", sprint: s2("7.7"), assignees: ["my", "kk"],
        sprint_tl: [["2026-11-25T06:13:46Z", "7.7", "x"]], assignee_tl: [["2026-10-30T00:00:00Z", ["kk", "my"], "x"]] }),
  // K. done in 7.7 while its Sprint field still said 7.6 -> completed late
  it2({ id: "J10", points: 1, status: "Done", status_updated_at: "2026-11-27T10:00:00Z", state: "CLOSED", state_reason: "COMPLETED", closed_at: "2026-11-27T10:00:00Z", sprint: s2("7.6"), assignees: ["kk"],
        sprint_tl: [["2026-11-11T06:13:00Z", "7.6", "x"]], assignee_tl: [["2026-10-30T00:00:00Z", ["kk"], "x"]] }),
  // L. seen in 7.6 before a three-week stretch with no syncs, rolled out of 7.6 after it -> in 7.6 at its end (inferred ~)
  it2({ id: "J11", points: 3, status: "Done", status_updated_at: "2026-12-01T10:00:00Z", state: "CLOSED", state_reason: "COMPLETED", closed_at: "2026-12-01T10:00:00Z", sprint: s2("7.7"), assignees: ["kk"],
        sprint_tl: [["2026-10-28T11:45:28Z", "7.6", "x"], ["2026-11-06T17:17:28Z", "7.6", "i"], ["2026-11-25T06:13:46Z", "7.7", "x"]], assignee_tl: [["2026-10-30T00:00:00Z", ["kk"], "x"]] }),
];
const history2 = [
  { at: "2026-11-17T15:38:00Z", item: "J1", f: "status", from: "Todo", to: "In Progress", src: "timeline" },
  { at: "2026-12-01T17:15:00Z", item: "J2", f: "status", from: "Todo", to: "In Progress", src: "timeline" },
  { at: "2026-11-10T17:05:00Z", item: "J4", f: "status", from: "Todo", to: "In Progress", src: "timeline" },
];
const prs2 = [
  // asked twice before she reviewed: one turnaround sample, measured from the second request
  { id: "Q1", repo: "r", number: 900, title: "q1", url: "u", state: "MERGED", is_draft: false, author: "kk", created_at: "2026-11-26T00:00:00Z", updated_at: "2026-11-30T00:00:00Z", merged_at: "2026-11-30T12:00:00Z", pending_reviewers: [],
    review_requests: [{ reviewer: "my", at: "2026-11-26T10:00:00Z", removed_at: null }, { reviewer: "my", at: "2026-11-27T10:00:00Z", removed_at: null }], reviews: [{ author: "my", state: "CHANGES_REQUESTED", at: "2026-11-27T16:00:00Z" }, { author: "my", state: "APPROVED", at: "2026-11-28T16:00:00Z" }], linked_issues: [] },
];
const latest2 = { meta: { generated_at: "2026-12-16T04:46:00Z", first_snapshot: "2026-10-07", schema_version: 2, assignee_history_exact: 11,
    snapshots: [{ date: "2026-11-05", at: "2026-11-05T17:55:00Z" }, { date: "2026-11-06", at: "2026-11-06T17:17:27Z" }, { date: "2026-11-30", at: "2026-11-30T23:14:26Z" }, { date: "2026-12-02", at: "2026-12-02T07:46:00Z" }] },
  quad_start: "2026-09-02", sprints: sprints2, projects: [], items: items2, prs: prs2, history: history2 };
const roster2 = { people: [{ name: "My", login: "My", since: "2026-09-02", active: true }, { name: "Kk", login: "kk", since: "2026-09-02", active: true }] };
const m2 = M.compute(latest2, roster2, settings, NOW2, NOW2);
checkInvariants(m2, "exact-timeline fixture");
assert.strictEqual(m2.quality.legacy, false);
assert.strictEqual(m2.timezone, "America/New_York");
const my = m2.people.find((p) => p.login === "My"), kk = m2.people.find((p) => p.login === "kk");
const r77 = my.perSprint["7.7"], r76 = my.perSprint["7.6"];
const entry = (r, id) => r.planned.find((e) => e.f.item.id === id);
assert.deepStrictEqual(ids(r77.planned), ["J1", "J2", "J5", "J7", "J8", "J9"], "J3 (assigned after the sprint) and J4 (in other sprints throughout) are not part of her 7.7");
assert.deepStrictEqual(ids(r77.finished), ["J1", "J2", "J9"]);
assert.deepStrictEqual(ids(r77.notFinished), ["J5"]);
assert.deepStrictEqual(ids(r77.carried), ["J5"]);
assert.deepStrictEqual(ids(r77.dropped), ["J7"], "closed as duplicate: dropped even though Status reads Done");
assert.deepStrictEqual(ids(r77.handedOff), ["J8"]);
assert.strictEqual(r77.finishRate, 3 / 4, "3 finished of 4 that stayed hers (dropped and handed-off left out)");
assert.strictEqual(r77.plannedPoints, 2 + 3 + 3 + 8 + 2 + 5);
assert.strictEqual(entry(r77, "J1").how, "start", "in the sprint and hers at the end of day 1");
assert.strictEqual(entry(r77, "J2").how, "added");
assert.strictEqual(entry(r77, "J5").how, "added", "picked up on the last day");
assert.strictEqual(entry(r77, "J5").since, Date.parse("2026-12-08T17:54:00Z"), "theirs since the assignment");
assert.strictEqual(r77.inferredCount, 0, "everything in 7.7 was directly observed");
assert.deepStrictEqual(ids(r77.completed), ["J1", "J2", "J9"], "J6 was finished on the evening of Nov 24 Eastern: not a 7.7 completion; J7 is a duplicate: never completed");
assert.strictEqual(r77.completedPoints, 10);
assert.strictEqual(r77.onPlanCount, 3);
assert.deepStrictEqual(ids(r76.completed), ["J6"], "J6 belongs to 7.6");
assert.strictEqual(r76.completedTag.get("J6"), "planned");
assert.strictEqual(r77.reviewsCount, 2, "both review submissions count");
assert.strictEqual(r77.reviewedPrCount, 1);
assert.strictEqual(r77.changesRequested, 1);
assert.strictEqual(r77.reviewTurnaroundSample, 1, "two requests answered by one review = one sample");
assert.strictEqual(r77.reviewTurnaroundMedianH, 6, "measured from the latest request before the review");
assert.strictEqual(my.perSprint["7.8"].planned.find((e) => e.f.item.id === "J4").outcome, "open", "J4 is planned in the running sprint");
assert.ok(ids(my.perSprint["7.8"].planned).includes("J3"), "J3 is hers in 7.8");
assert.strictEqual(my.current.inFlight.length, 2, "J3 and J4 in flight (J8 is no longer hers)");
// Kk
const k77 = kk.perSprint["7.7"], k76 = kk.perSprint["7.6"];
assert.strictEqual(k77.completedTag.get("J10"), "late", "done in 7.7 with the Sprint field still on 7.6");
assert.strictEqual(k77.lateCount, 1);
assert.deepStrictEqual(ids(k76.notFinished), ["J10", "J11"], "both were in 7.6 at its end and not done");
assert.strictEqual(entry(k76, "J11").approx, true, "J11's place in 7.6 across the unobserved stretch is inferred (~)");
assert.strictEqual(entry(k76, "J10").approx, false);
assert.strictEqual(k76.inferredCount, 1);
assert.strictEqual(m2.quality.sprints["7.6"].reconstructed, true, "7.6 overlaps a stretch with no syncs");
assert.deepStrictEqual(m2.quality.sprints["7.6"].reasons, ["gap"]);
assert.strictEqual(m2.quality.sprints["7.8"].reconstructed, false);
// team: the shared item is one item
const t77 = m2.team.perSprint["7.7"];
assert.strictEqual(t77.completedCount, 5, "J1, J2, J9, J10, J11 - J9 once");
assert.strictEqual(t77.creditedCount, 6, "six per-person credits for five items");
assert.strictEqual(t77.completedPoints, 2 + 3 + 5 + 1 + 3);
// a Pacific-time dashboard draws the day boundary three hours later
const pac = M.compute(latest2, roster2, { ...settings, timezone: "America/Los_Angeles" }, NOW2, NOW2);
assert.deepStrictEqual(ids(pac.people[0].perSprint["7.6"].completed), ["J6"]);
assert.strictEqual(M.makeClock("America/New_York").dayStart("2026-11-25"), Date.parse("2026-11-25T05:00:00Z"), "EST midnight");
assert.strictEqual(M.makeClock("America/New_York").dayStart("2026-09-02"), Date.parse("2026-09-02T04:00:00Z"), "EDT midnight");
assert.strictEqual(M.makeClock("America/New_York").dayEnd("2026-11-01"), Date.parse("2026-11-02T04:59:59.999Z"), "the 25-hour day when clocks go back");
assert.strictEqual(M.botKey("Renovate[bot]"), "renovate");

// =====================================================================================================
// 3. Cases an independent review used to break the first version of the rewrite
// =====================================================================================================
const mk = (itemsX, extra) => M.compute(Object.assign({ meta: { generated_at: "2026-12-16T04:46:00Z", first_snapshot: "2026-10-07", schema_version: 2, assignee_history_exact: 1,
  snapshots: [{ date: "2026-12-08", at: "2026-12-08T21:50:00Z" }, { date: "2026-12-10", at: "2026-12-10T00:43:00Z" }] }, quad_start: "2026-09-02", sprints: sprints2, projects: [], items: itemsX, prs: [], history: [] }, extra || {}),
  { people: [{ name: "Al", login: "al", active: true }, { name: "Bo", login: "bo", active: true }] }, settings, NOW2, NOW2);
const done77 = { status: "Done", status_updated_at: "2026-12-05T15:00:00Z", state: "CLOSED", state_reason: "COMPLETED", closed_at: "2026-12-05T15:00:00Z", sprint: s2("7.7"), sprint_tl: [["2026-11-13T19:00:00Z", "7.7", "x"]] };
// (a) added to finished work six days later: no credit, not part of their plan
let x = mk([it2(Object.assign({ id: "K1", assignees: ["bo", "al"], assignee_tl: [["2026-10-30T00:00:00Z", ["bo"], "x"], ["2026-12-11T10:00:00Z", ["al", "bo"], "x"]] }, done77))]);
checkInvariants(x, "late assignee");
assert.strictEqual(x.people[0].perSprint["7.7"].completedCount, 0, "Al was added six days after it was done: not his completion");
assert.strictEqual(x.people[0].perSprint["7.7"].plannedCount, 0);
assert.strictEqual(x.people[1].perSprint["7.7"].completedCount, 1, "Bo did it");
// (b) ...but added within two days (prompt attribution), or first seen by the sync after completion, is credited
x = mk([it2(Object.assign({ id: "K2", assignees: ["al"], assignee_tl: [["2026-10-30T00:00:00Z", [], "x"], ["2026-12-06T10:00:00Z", ["al"], "x"]] }, done77)),
        it2(Object.assign({ id: "K3", assignees: ["al"], assignee_tl: [[null, [], "a"], ["2026-12-04T18:00:00Z", [], "o"], ["2026-12-05T19:00:00Z", ["al"], "o", "2026-12-04T18:00:00Z"]] }, done77))]);
checkInvariants(x, "prompt attribution");
assert.deepStrictEqual(ids(x.people[0].perSprint["7.7"].completed), ["K2", "K3"]);
assert.strictEqual(x.people[0].perSprint["7.7"].approxCompleted, false, "both rules are definite: no ~");
// (c) removed from an item after finishing it: still finished, still credited
x = mk([it2(Object.assign({ id: "K4", assignees: ["bo"], assignee_tl: [["2026-10-30T00:00:00Z", ["al"], "x"], ["2026-12-12T10:00:00Z", ["bo"], "x"]] }, done77))]);
checkInvariants(x, "removed after finishing");
assert.deepStrictEqual(ids(x.people[0].perSprint["7.7"].finished), ["K4"], "Al finished it while it was his");
assert.strictEqual(x.people[0].perSprint["7.7"].completedCount, 1);
assert.strictEqual(x.people[0].perSprint["7.7"].notFinishedCount, 0);
assert.strictEqual(x.people[1].perSprint["7.7"].completedCount, 0, "Bo inherited a finished item");
// (d) handed over some time between the last sync of the sprint (4:50 pm) and the next one (two days on):
//     nobody saw which side of midnight it happened, so Al's row is marked ~ and Bo's cell says one item could not be placed
const open77 = { status: "In Progress", status_updated_at: "2026-12-02T15:00:00Z", sprint: s2("7.8"), sprint_tl: [["2026-11-13T19:00:00Z", "7.7", "x"], ["2026-12-09T06:16:07Z", "7.8", "x"]] };
x = mk([it2(Object.assign({ id: "K5", assignees: ["bo"], assignee_tl: [[null, ["al"], "a"], ["2026-11-30T23:14:00Z", ["al"], "o"], ["2026-12-10T00:43:00Z", ["bo"], "o", "2026-12-08T21:50:00Z"]] }, open77))], { meta: { generated_at: "2026-12-16T04:46:00Z", first_snapshot: "2026-10-07", schema_version: 2, snapshots: [{ date: "2026-11-30", at: "2026-11-30T23:14:00Z" }, { date: "2026-12-08", at: "2026-12-08T21:50:00Z" }, { date: "2026-12-10", at: "2026-12-10T00:43:00Z" }] } });
checkInvariants(x, "handoff between syncs");
const al77 = x.people[0].perSprint["7.7"], bo77 = x.people[1].perSprint["7.7"];
assert.deepStrictEqual(ids(al77.notFinished), ["K5"], "as far as anything recorded goes it was still Al's at the end");
assert.strictEqual(al77.notFinished[0].approx, true, "...but that is not certain, and the row says so");
assert.strictEqual(al77.approxPlan, true);
assert.strictEqual(bo77.plannedCount, 0);
assert.strictEqual(bo77.uncertainCount, 1, "it may already have been Bo's");
assert.strictEqual(bo77.approxPlan, true, "so Bo's plan numbers carry a ~ too");
// (e) one issue on two project boards is one piece of work
x = mk([it2(Object.assign({ id: "K6", content_id: "SAME", assignees: ["al"], assignee_tl: [["2026-10-30T00:00:00Z", ["al"], "x"]] }, done77)),
        it2(Object.assign({ id: "K7", content_id: "SAME", project: 84, assignees: ["al"], assignee_tl: [["2026-10-30T00:00:00Z", ["al"], "x"]] }, done77, { sprint: null, sprint_tl: [["2026-10-30T00:00:00Z", null, "o"]] }))]);
checkInvariants(x, "two boards");
assert.strictEqual(x.people[0].perSprint["7.7"].completedCount, 1, "counted once");
assert.strictEqual(x.people[0].perSprint["7.7"].completedPoints, 3);
assert.strictEqual(x.team.perSprint["7.7"].completedCount, 1);
// (f) snapshots that never recorded their time make the sprints they fall in day-granular (~), with no silent downgrade
x = mk([it2(Object.assign({ id: "K8", assignees: ["al"], assignee_tl: [["2026-10-30T00:00:00Z", ["al"], "x"]] }, done77))], { meta: { generated_at: "2026-12-16T04:46:00Z", first_snapshot: "2026-10-07", schema_version: 2, snapshots: [{ date: "2026-12-01", at: null }, { date: "2026-12-10", at: "2026-12-10T00:43:00Z" }] } });
assert.ok(x.quality.sprints["7.7"].reasons.includes("day_granular"));
assert.strictEqual(x.people[0].perSprint["7.7"].approxPlan, true);
// (g) between quads: no running sprint, nothing is "open", nothing crashes
x = M.compute({ meta: { generated_at: "2026-10-20T00:00:00Z" }, sprints: sprints.slice(0, 3), items, prs, history }, roster, settings, Date.parse("2026-10-20T12:00:00Z"), NOW);
checkInvariants(x, "no running sprint");
assert.strictEqual(x.currentSprint, null);
assert.strictEqual(x.progress, null);
assert.ok(x.people.every((p) => Object.values(p.perSprint).every((r) => r.openCount === 0 && !r.isCurrent)));
// (h) an empty roster is fine
assert.strictEqual(M.compute(latest2, { people: [] }, settings, NOW2, NOW2).people.length, 0);
// (j) carry-over badges: one per earlier sprint the ticket was carried out of, with whose it was then
const carry = (r, id) => entry(r, id).carriedFrom;
assert.deepStrictEqual(carry(my.perSprint["7.8"], "J5"), [{ key: "7.7", approx: false, mine: true }], "her unfinished item from 7.7");
assert.deepStrictEqual(carry(my.perSprint["7.8"], "J3"), [{ key: "7.7", approx: false, mine: false }], "the ticket was carried out of 7.7, but it was not hers then");
assert.deepStrictEqual(carry(my.perSprint["7.8"], "J4"), [], "never in 7.6 or 7.7 while they ran: nothing was carried over");
assert.deepStrictEqual(carry(r77, "J1"), [{ key: "7.6", approx: false, mine: true }]);
assert.deepStrictEqual(carry(r77, "J2"), [], "created in 7.7");
assert.deepStrictEqual(carry(k77, "J11"), [{ key: "7.6", approx: true, mine: true }], "carried out of 7.6 across the unobserved stretch: marked ~");
x = mk([it2({ id: "K9", assignees: ["al"], status: "In Progress", status_updated_at: "2026-11-12T15:00:00Z", sprint: s2("7.8"), assignee_tl: [["2026-10-30T00:00:00Z", ["al"], "x"]],
  sprint_tl: [["2026-11-11T06:13:00Z", "7.6", "x"], ["2026-11-25T06:13:46Z", "7.7", "x"], ["2026-12-09T06:16:07Z", "7.8", "x"]] })]);
checkInvariants(x, "carried twice");
assert.deepStrictEqual(x.people[0].perSprint["7.8"].planned[0].carriedFrom.map((c) => c.key), ["7.6", "7.7"], "carried from 7.6 into 7.7 and again into 7.8: two badges");
assert.deepStrictEqual(x.people[0].perSprint["7.7"].planned[0].carriedFrom.map((c) => c.key), ["7.6"]);
assert.deepStrictEqual(x.people[0].perSprint["7.6"].planned[0].carriedFrom, []);
// (k) the Average tab: ended sprints only, totals = sums, averages = total / sprints, the rate pooled, medians over everything
const ov = my.overall;
assert.deepStrictEqual(ov.sprintKeys, ["7.6", "7.7"], "the running sprint 7.8 is not in the average");
assert.strictEqual(ov.sprints, 2);
assert.strictEqual(ov.total.completedCount, r76.completedCount + r77.completedCount);
assert.strictEqual(ov.total.completedCount, 4);
assert.strictEqual(ov.total.completedPoints, 13);
assert.strictEqual(ov.perSprint.completedCount, 2);
assert.strictEqual(ov.perSprint.completedPoints, 6.5);
assert.strictEqual(ov.total.plannedCount, r76.plannedCount + r77.plannedCount);
assert.strictEqual(ov.total.finishedCount, 4, "J6 in 7.6; J1, J2, J9 in 7.7");
assert.strictEqual(ov.total.notFinishedCount, 2, "J1 in 7.6; J5 in 7.7");
assert.strictEqual(ov.finishRate, 4 / 6, "pooled: 4 finished of 6 kept, not the mean of 50% and 75%");
assert.notStrictEqual(ov.finishRate, (r76.finishRate + r77.finishRate) / 2);
assert.strictEqual(ov.total.reviewsCount, 2);
assert.strictEqual(ov.reviewedPrCount, 1);
assert.strictEqual(ov.reviewTurnaroundSample, 1);
assert.strictEqual(ov.reviewTurnaroundMedianH, 6);
assert.strictEqual(ov.cycleSample, 2, "J1 and J2 passed through In Progress");
assert.strictEqual(ov.cycleMedianDays, M.median([entry(r77, "J1").f.cycleDays, entry(r77, "J2").f.cycleDays]));
assert.strictEqual(my.trailingAvgItems, ov.perSprint.completedCount, "the Trailing record's average is the same number");
assert.strictEqual(ov.approxPlan, true, "7.6 and 7.7 overlap the unobserved stretch, so the averaged plan numbers carry a ~");
// someone who joined on day 10 of 7.6: that sprint is listed but not averaged
const late = M.compute(latest2, { people: [{ name: "My", login: "my", since: "2026-11-20", active: true }] }, settings, NOW2, NOW2).people[0];
assert.deepStrictEqual(late.overall.sprintKeys, ["7.7"]);
assert.deepStrictEqual(late.overall.partialKeys, ["7.6"]);
assert.strictEqual(late.overall.perSprint.completedCount, 3);
// nobody has an average before a full sprint of theirs has ended
const fresh = M.compute(latest2, { people: [{ name: "My", login: "my", since: "2026-12-01", active: true }] }, settings, NOW2, NOW2).people[0];
assert.strictEqual(fresh.overall.sprints, 0);
assert.strictEqual(fresh.overall.perSprint, null);
assert.strictEqual(fresh.overall.finishRate, null);
assert.strictEqual(fresh.trailingAvgItems, null);
// (l) the average engineer: the mean of the people, never one of them
const base = m2.baseline;
assert.strictEqual(base.login, M.BASELINE);
assert.ok(!m2.people.some((p) => p.login === M.BASELINE), "the baseline is not on the roster");
const b77 = base.perSprint["7.7"];
assert.strictEqual(b77.people, 2);
assert.strictEqual(b77.completedCount, (r77.completedCount + k77.completedCount) / 2, "mean of what each person's page shows");
assert.strictEqual(b77.completedPoints, (r77.completedPoints + k77.completedPoints) / 2, "the shared item J9 counts for both, as on their pages");
assert.strictEqual(b77.plannedCount, (r77.plannedCount + k77.plannedCount) / 2);
assert.strictEqual(b77.finishRate, (r77.finishedCount + k77.finishedCount) / (r77.liveCount + k77.liveCount), "pooled, not the mean of the two percentages");
assert.strictEqual(b77.reviewsCount, 1, "My gave two reviews, Kk none");
assert.strictEqual(b77.cycleSample, r77.cycleSample + k77.cycleSample);
assert.deepStrictEqual(base.overall.sprintKeys, ["7.6", "7.7"], "ended sprints only");
assert.strictEqual(base.overall.perSprint.completedCount, (base.perSprint["7.6"].completedCount + b77.completedCount) / 2, "the mean of its own sprint rows");
assert.strictEqual(base.perSprint["7.8"].isCurrent, true);
// someone who joined on day 4 of 7.7 is not part of that sprint's baseline (and is not measured against it)
const lateKk = M.compute(latest2, { people: [roster2.people[0], { name: "Kk", login: "kk", since: "2026-11-28", active: true }] }, settings, NOW2, NOW2);
assert.deepStrictEqual(lateKk.baseline.perSprint["7.7"].logins, ["My"]);
assert.strictEqual(lateKk.baseline.perSprint["7.7"].completedCount, lateKk.people[0].perSprint["7.7"].completedCount);
assert.strictEqual(lateKk.people[1].perSprint["7.7"].full, false);
assert.strictEqual(lateKk.baseline.perSprint["7.8"].people, 2, "from the next sprint on they are in it");
// an inactive roster entry is left out, and an empty roster still computes
assert.strictEqual(M.compute(latest2, { people: [roster2.people[0], { name: "Kk", login: "kk", active: false }] }, settings, NOW2, NOW2).baseline.perSprint["7.7"].people, 1);
const none = M.compute(latest2, { people: [] }, settings, NOW2, NOW2).baseline;
assert.strictEqual(none.perSprint["7.7"].people, 0);
assert.strictEqual(none.overall.sprints, 0);
assert.strictEqual(none.overall.perSprint, null);
checkInvariants(lateKk, "late joiner baseline");
// (i) working time
const ck = M.makeClock("America/New_York", ["2026-11-26"]);
const wh = (a, b) => ck.workingMs(Date.parse(a), Date.parse(b)) / M.HOUR;
assert.strictEqual(wh("2026-12-04T20:00:00Z", "2026-12-07T15:00:00Z"), 19, "Friday 3 pm to Monday 10 am Eastern");
assert.strictEqual(wh("2026-12-05T15:00:00Z", "2026-12-06T15:00:00Z"), 0, "a weekend is no time at all");
assert.strictEqual(wh("2026-12-01T15:00:00Z", "2026-12-15T15:00:00Z"), 240, "two calendar weeks are ten working days");
assert.strictEqual(wh("2026-10-30T16:00:00Z", "2026-11-02T17:00:00Z"), 24, "unchanged by the clocks going back on Nov 1");
assert.strictEqual(wh("2026-11-25T17:00:00Z", "2026-11-27T17:00:00Z"), 24, "a holiday listed in settings does not count");
console.log("ALL METRICS TESTS PASSED");
