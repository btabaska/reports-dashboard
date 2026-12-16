/* The arithmetic the dashboard promises, checked for every person x sprint of a computed model.
   Used by metrics.test.js, and runnable on its own against any data:

     node sync/tests/invariants.js                  # the synthetic demo data in docs/demo-data.js
     node sync/tests/invariants.js .                # the real data in ./data and ./config (repo root)

   If a number on the page can't be reconciled with the rows under it, one of these fails. */
const assert = require("assert");
const path = require("path");
const fs = require("fs");

function checkInvariants(m, label) {
  let n = 0;
  const ok = (cond, msg) => { n++; assert.ok(cond, `${label}: ${msg}`); };
  const pts = (it) => (typeof it.points === "number" ? it.points : 0);
  const sumPts = (arr) => arr.reduce((a, e) => a + pts((e.f || e).item), 0);
  const idset = (arr) => new Set(arr.map((e) => (e.f || e).item.id));
  for (const p of m.people) {
    for (const s of m.sprints) {
      const r = p.perSprint[s.key], at = `${p.login} ${s.key}`;
      // every planned item has exactly one outcome
      ok(r.plannedCount === r.planned.length && r.planned.length === idset(r.planned).size, `${at} planned list has duplicates`);
      ok(r.finishedCount + r.notFinishedCount + r.openCount + r.droppedCount + r.handedOffCount === r.plannedCount, `${at} planned (${r.plannedCount}) != finished+notFinished+open+dropped+handedOff`);
      ok(Math.abs(sumPts(r.planned) - r.plannedPoints) < 1e-9, `${at} planned points`);
      ok(Math.abs(sumPts(r.finished) - r.finishedPoints) < 1e-9 && Math.abs(sumPts(r.notFinished) - r.notFinishedPoints) < 1e-9, `${at} outcome points`);
      ok(r.isCurrent ? r.notFinishedCount === 0 : r.openCount === 0, `${at} a running sprint has no "not finished", an ended one no "open"`);
      ok(r.carriedCount <= r.notFinishedCount, `${at} carried over is part of not finished`);
      ok(r.plannedAtStart + r.plannedAdded + r.planned.filter((e) => e.how === "inferred").length === r.plannedCount, `${at} from-day-1 + picked-up-later + reconstructed != planned`);
      const live = r.finishedCount + r.notFinishedCount + r.openCount;
      ok(r.liveCount === live && (live ? Math.abs(r.finishRate - r.finishedCount / live) < 1e-12 : r.finishRate === null), `${at} planned-work-finished rate`);
      ok(r.finishRate === null || (r.finishRate >= 0 && r.finishRate <= 1), `${at} rate out of range`);
      // nothing can be both finished and not finished; a finished item is really done by sprint end
      for (const e of r.finished) ok(e.f.completedAt != null && e.f.completedAt <= Math.min(s.t1, m.now) && !e.f.isDropped, `${at} #${e.f.item.number} listed finished but not done by sprint end`);
      for (const e of [...r.notFinished, ...r.open]) ok(!(e.f.completedAt != null && e.f.completedAt <= Math.min(s.t1, m.now)), `${at} #${e.f.item.number} listed unfinished but was done in time`);
      for (const e of r.notFinished) ok(e.f.assignedAt(p.login.toLowerCase(), s.t1).is, `${at} #${e.f.item.number} counted as not finished for someone who was not assigned at sprint end`);
      // every completed item has exactly one relation to the plan, and was completed inside the sprint
      ok(r.completedCount === r.completed.length && r.completed.length === idset(r.completed).size, `${at} completed list has duplicates`);
      ok(r.onPlanCount + r.lateCount + r.earlyCount + r.unplannedCount === r.completedCount, `${at} completed (${r.completedCount}) != planned+late+early+unplanned`);
      ok(Math.abs(sumPts(r.completed) - r.completedPoints) < 1e-9, `${at} completed points`);
      for (const f of r.completed) ok(f.completedAt >= s.t0 && f.completedAt <= s.t1 && f.isDone && !f.isDropped, `${at} #${f.item.number} completed outside the sprint or not really done`);
      // "completed, planned" and "planned, finished in the sprint" are the same items
      const a = [...idset(r.completed)].filter((id) => r.completedTag.get(id) === "planned").sort().join();
      const b = r.finished.filter((e) => !e.early).map((e) => e.f.item.id).sort().join();
      ok(a === b, `${at} completed-as-planned and planned-finished disagree`);
      ok(r.cycleSample <= r.completedCount && r.reviewedPrCount <= r.reviewsCount && r.changesRequested + r.approvals <= r.reviewsCount, `${at} sample sizes`);
      // credit only for work that was theirs when it was done; one issue is one piece of work even on two boards
      for (const f of r.completed) ok(f.creditOf(p.login.toLowerCase()).is && !f.shadowOf, `${at} #${f.item.number} credited without having held it at completion`);
      const cids = [...r.completed, ...r.planned.map((e) => e.f)].map((f) => f.item.content_id).filter(Boolean);
      ok(new Set(r.completed.map((f) => f.item.content_id || f.item.id)).size === r.completed.length, `${at} the same issue completed twice (two boards)`);
      // a number is only shown without "~" when nothing behind it is reconstructed or unplaceable
      ok(r.approxPlan || (!r.quality.reconstructed && r.uncertainCount === 0 && r.planned.every((e) => !e.approx)), `${at} plan numbers shown as exact but rest on reconstruction`);
      ok(r.approxCompleted || r.completed.every((f) => !f.creditOf(p.login.toLowerCase()).approx), `${at} completed shown as exact but a credit is uncertain`);
      for (const f of r.completed) ok(f.cycleDays == null || (f.cycleDays >= 0 && f.cycleDays <= f.cycleCalendarDays + 1e-9), `${at} #${f.item.number} working-day cycle exceeds the calendar span`);
      for (const x of r.prsMerged) ok(x.author.toLowerCase() === p.login.toLowerCase(), `${at} merged PR not theirs`);
      for (const v of r.reviews) ok(v.pr.author.toLowerCase() !== p.login.toLowerCase(), `${at} review on own PR counted`);
    }
    // an item is completed in at most one sprint
    const seen = new Map();
    for (const s of m.sprints) for (const f of p.perSprint[s.key].completed) { ok(!seen.has(f.item.id), `${p.login} #${f.item.number} completed in both ${seen.get(f.item.id)} and ${s.key}`); seen.set(f.item.id, s.key); }
    for (const f of [...p.current.inFlight, ...p.current.blocked]) ok(!f.isDone && !f.isDropped && f.item.state !== "CLOSED", `${p.login} #${f.item.number} in flight but done/closed`);
    ok(p.current.wip === p.current.inFlight.length + p.current.blocked.length, `${p.login} wip`);
  }
  // team totals count each item once and never exceed the sum of their members'
  for (const t of [m.team, ...m.teams]) for (const s of m.sprints) {
    const r = t.perSprint[s.key], at = `team ${t.name || "all"} ${s.key}`;
    ok(r.completedCount <= r.creditedCount, `${at} unique completed exceeds per-person credits`);
    ok(r.finishedCount + r.notFinishedCount + r.openCount <= r.plannedCount, `${at} outcomes exceed planned`);
  }
  return n;
}

module.exports = { checkInvariants };

if (require.main === module) {
  const M = require(path.join(__dirname, "..", "..", "docs", "metrics.js"));
  const root = process.argv[2];
  let latest, roster, settings;
  if (root) {
    const J = (p) => JSON.parse(fs.readFileSync(path.join(root, p), "utf8"));
    latest = J("data/latest.json"); roster = J("config/roster.json"); settings = J("config/settings.json");
  } else {
    const w = {};
    new Function("window", fs.readFileSync(path.join(__dirname, "..", "..", "docs", "demo-data.js"), "utf8"))(w);
    ({ latest, roster, settings } = w.DEMO_DATA);
  }
  const m = M.compute(latest, roster, settings);
  const n = checkInvariants(m, root ? "real data" : "demo data");
  console.log(`INVARIANTS HOLD: ${n} checks over ${m.people.length} people x ${m.sprints.length} sprints (${m.quality.legacy ? "legacy" : "exact-timeline"} data, ${m.timezone})`);
}
