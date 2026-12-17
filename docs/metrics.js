/* metrics.js - pure functions that turn data/latest.json + roster + settings into the
   per-person, per-sprint model the dashboard renders. No DOM, no fetch; testable under Node.

   Every number on the dashboard comes from here, and every count is the length of a list the
   page also shows, so a card can always be reconciled against its table. The definitions are
   in README.md ("What the numbers mean"); the invariants are enforced by sync/tests. */
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.Metrics = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";
  const DAY = 86400000;
  const HOUR = 3600000;
  const DEFAULT_TZ = "America/New_York";
  const DEFAULT_BOTS = ["github-actions", "renovate", "dependabot", "copilot-pull-request-reviewer", "copilot-swe-agent"];
  const UNKNOWN = "\u0000unknown";
  const BASELINE = "~average-engineer";   // the synthetic "person"; "~" cannot occur in a GitHub handle
  const ts = (s) => (s ? Date.parse(s) : null);
  const lower = (s) => (s || "").toLowerCase();
  const sum = (arr, f) => arr.reduce((a, x) => a + (f ? f(x) : x), 0);
  const pts = (it) => (typeof it.points === "number" ? it.points : 0);
  const median = (arr) => {
    if (!arr.length) return null;
    const a = [...arr].sort((x, y) => x - y);
    const m = Math.floor(a.length / 2);
    return a.length % 2 ? a[m] : (a[m - 1] + a[m]) / 2;
  };
  const compareKeys = (a, b) => {
    // "7.10" > "7.9"; also tolerates non-numeric keys
    const pa = String(a).split(".").map(Number), pb = String(b).split(".").map(Number);
    if (pa.some(isNaN) || pb.some(isNaN)) return String(a).localeCompare(String(b));
    for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
      const d = (pa[i] || 0) - (pb[i] || 0);
      if (d) return d;
    }
    return 0;
  };
  function workingDaysAgo(now, n) {
    // timestamp n working days (Mon-Fri) before now
    let d = new Date(now);
    let left = n;
    while (left > 0) {
      d = new Date(d.getTime() - DAY);
      const wd = d.getUTCDay();
      if (wd !== 0 && wd !== 6) left--;
    }
    return d.getTime();
  }

  // ------------------------------------------------------------------ calendar days in the team's time zone
  // A sprint is a run of calendar days. "Dec 8" has to mean the same day in the sprint boundary,
  // in the Done column and in the reader's head, so every day boundary is taken in one time zone
  // (settings.timezone) instead of UTC - otherwise work finished on the last evening of a sprint
  // lands in the next one.
  const dtfCache = new Map();
  function tzParts(tz, ms) {
    let f = dtfCache.get(tz);
    if (!f) {
      f = new Intl.DateTimeFormat("en-US", { timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit" });
      dtfCache.set(tz, f);
    }
    const o = {};
    for (const p of f.formatToParts(new Date(ms))) if (p.type !== "literal") o[p.type] = +p.value;
    return o;
  }
  function tzOffset(tz, ms) {
    const p = tzParts(tz, ms);
    return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(ms / 1000) * 1000;
  }
  function zonedTime(dateStr, tz, endOfDay) {
    const [y, m, d] = dateStr.slice(0, 10).split("-").map(Number);
    const wall = endOfDay ? Date.UTC(y, m - 1, d, 23, 59, 59, 999) : Date.UTC(y, m - 1, d, 0, 0, 0, 0);
    let t = wall - tzOffset(tz, wall);
    const again = wall - tzOffset(tz, t);   // settle across a DST change
    if (again !== t) t = again;
    return t;
  }
  function makeClock(tz, holidayList) {
    try { tzParts(tz, 0); } catch (e) { tz = DEFAULT_TZ; }
    const pad = (n) => String(n).padStart(2, "0");
    const holidays = new Set(holidayList || []);
    const cache = new Map();
    const bounds = (day) => {
      let b = cache.get(day);
      if (!b) { b = [zonedTime(day, tz, false), zonedTime(day, tz, true)]; cache.set(day, b); }
      return b;
    };
    const dateKey = (ms) => { const p = tzParts(tz, ms); return `${p.year}-${pad(p.month)}-${pad(p.day)}`; };
    const nextDay = (day) => new Date(Date.parse(day + "T12:00:00Z") + DAY).toISOString().slice(0, 10);
    const isWorkingDay = (day) => { const wd = new Date(day + "T12:00:00Z").getUTCDay(); return wd !== 0 && wd !== 6 && !holidays.has(day); };
    // Time between two instants that falls on working days: Monday-Friday in this time zone, minus
    // settings.holidays. Friday 3 pm to Monday 10 am is 19 hours, not 67.
    const workingMs = (a, b) => {
      if (a == null || b == null || b <= a) return 0;
      let total = 0;
      for (let day = dateKey(a), guard = 0; guard < 4000; day = nextDay(day), guard++) {
        const [d0, d1] = bounds(day);
        if (isWorkingDay(day)) total += Math.max(0, Math.min(b, d1 + 1) - Math.max(a, d0));
        if (d1 + 1 >= b) break;
      }
      return total;
    };
    return { tz, dayStart: (iso) => bounds(iso.slice(0, 10))[0], dayEnd: (iso) => bounds(iso.slice(0, 10))[1], dateKey, isWorkingDay, workingMs };
  }

  // ------------------------------------------------------------------ bots
  // GraphQL reports a bot's login without the "[bot]" suffix that REST and the UI show
  // ("renovate", not "renovate[bot]"), so compare with the suffix stripped on both sides.
  const botKey = (s) => lower(s).replace(/\[bot\]$/, "");
  const botSet = (settings) => new Set([...DEFAULT_BOTS, ...((settings && settings.bots) || [])].map(botKey));

  // ------------------------------------------------------------------ timelines (step functions over time)
  // [[since, value, quality]] from the sync: x exact, o observed, a assumed, u unobserved, i inferred.
  // An "o" entry also says when the previous sync ran (`after`): the change happened somewhere in
  // (after, t], so a moment inside that window is uncertain - it may already have had the new value.
  const parseTl = (tl) => (tl || []).map((e) => ({ t: e[0] == null ? -Infinity : Date.parse(e[0]), v: e[1], q: e[2], after: e[3] ? Date.parse(e[3]) : null }));
  // -> { e: the entry in force at t (or null), next: the following change if t lies inside its window }
  function lookup(tl, t) {
    let e = null, next = null;
    for (const x of tl) {
      if (x.t <= t) e = x;
      else { if (x.q === "o" && x.after != null && x.after < t) next = x; break; }
    }
    return { e, next };
  }
  const tlAt = (tl, t) => lookup(tl, t).e;
  const normLogins = (a) => [...new Set((a || []).map(lower))].sort();

  // Data written before the sync kept exact timelines: rebuild the best timeline the day-granular
  // snapshot events allow. A change seen after a stretch with no syncs is *unknown* for that stretch,
  // and the current value is pinned to GitHub's own timestamp for it.
  // Legacy snapshot events only know the UTC date D a change was noticed on. The snapshot was taken some
  // time that day and the previous one some time on day P, so the change happened in (P 00:00Z, D 24:00Z].
  // Treat it exactly like that: the new value from the end of D, with everything since the start of P
  // uncertain. Nothing is asserted that day-granular data cannot support.
  const legacyEntry = (e, v, prev) => { const day = ts(e.at); return { t: day + DAY - 1, v, q: "o", after: prev != null ? prev : day - DAY }; };
  function legacySprintTl(it, sprintEv, prevSnapDay, firstSnapT) {
    const cur = it.sprint ? it.sprint.key : null;
    const spu = ts(it.sprint_updated_at);
    // "a" = the value in the first snapshot, assumed to reach back before it; observed from then on
    const assumed = (v, until) => (firstSnapT != null && firstSnapT < until ? [{ t: -Infinity, v, q: "a" }, { t: firstSnapT, v, q: "o" }] : [{ t: -Infinity, v, q: "a" }]);
    if (!sprintEv.length) {
      if (cur && spu) return [{ t: spu, v: cur, q: "x" }];
      return assumed(cur, Infinity);
    }
    const tl = [];
    const e0 = sprintEv[0];
    if (e0.from != null) tl.push(...assumed(e0.from, ts(e0.at)));
    else if (it.created_at && ts(e0.at) - ts(it.created_at) < 2 * DAY) tl.push({ t: ts(it.created_at), v: null, q: "o" });
    for (const e of sprintEv) {
      const day = ts(e.at), prev = prevSnapDay(day);
      const gap = prev != null && day - prev > 3 * DAY;
      if (gap) tl.push({ t: prev + DAY, v: UNKNOWN, q: "u" });   // nobody was watching: unknown, not assumed
      const x = legacyEntry(e, e.to, prev);
      if (gap) x.after = null;
      tl.push(x);
    }
    // the value it has now is pinned to GitHub's own timestamp for it
    const last = tl[tl.length - 1];
    if (cur && spu && last.v === cur) {
      const before = tl.length > 1 ? tl[tl.length - 2].t : -Infinity;
      if (spu > before && spu <= last.t) { last.t = spu; last.q = "x"; last.after = null; }
    }
    return tl;
  }
  function legacyAssigneeTl(it, asgEv, prevSnapDay, firstSnapT, startedAt) {
    const cur = normLogins(it.assignees);
    const first = asgEv.length ? normLogins(asgEv[0].from) : cur;
    const tl = [{ t: -Infinity, v: first, q: "a" }];
    if (firstSnapT != null) tl.push({ t: firstSnapT, v: first, q: "o" });
    for (const e of asgEv) {
      const day = ts(e.at), prev = prevSnapDay(day);
      const x = legacyEntry(e, normLogins(e.to), prev);
      if (prev != null && day - prev > 3 * DAY) {
        tl.push({ t: prev + DAY, v: normLogins(e.from), q: "u" });
        // work started while nobody was watching: the people found on it afterwards were on it from then
        if (startedAt != null && startedAt > prev + DAY && startedAt < x.t) tl.push({ t: startedAt, v: normLogins(e.to), q: "i" });
        x.after = null;
      }
      tl.push(x);
    }
    return tl;
  }

  // ------------------------------------------------------------------ per-item facts
  function buildItemFacts(latest, settings, now, clockArg) {
    const clock = clockArg || makeClock(settings.timezone || DEFAULT_TZ, settings.holidays);
    const S = settings.statuses || {};
    const doneSet = new Set(S.done || ["Done"]);
    const progressSet = new Set(S.in_progress || ["In Progress"]);
    const blockedSet = new Set(S.blocked || ["Blocked"]);
    const flightSet = new Set(S.in_flight || []);
    const ignoredSet = new Set(S.ignored || []);
    const meta = latest.meta || {};
    const byItem = new Map();
    for (const e of latest.history || []) {
      if (!byItem.has(e.item)) byItem.set(e.item, []);
      byItem.get(e.item).push(e);
    }
    for (const arr of byItem.values()) arr.sort((a, b) => ts(a.at) - ts(b.at));

    // legacy data only: which days had a snapshot (to spot stretches with no syncs)
    const snapDays = [...new Set([
      ...(meta.snapshots || []).map((s) => s.date),
      ...(latest.history || []).filter((e) => e.src === "snapshot").map((e) => e.at.slice(0, 10)),
      meta.first_snapshot, meta.snapshot_date,
    ].filter(Boolean))].sort().map((d) => Date.parse(d + "T00:00:00Z"));
    const prevSnapDay = (t) => { let hit = null; for (const d of snapDays) { if (d < t) hit = d; else break; } return hit; };
    const firstSnapT = snapDays.length ? snapDays[0] : null;

    const facts = new Map();
    for (const it of latest.items || []) {
      const ev = byItem.get(it.id) || [];
      const statusEv = ev.filter((e) => e.f === "status");

      // Dropped is not done: an issue closed as "not planned" or "duplicate" (the board still flips its
      // Status to Done), a PR closed without merging, or an item parked in an ignored status.
      const closedIssue = it.type === "issue" && it.state === "CLOSED";
      const isDropped = (closedIssue && (it.state_reason === "NOT_PLANNED" || it.state_reason === "DUPLICATE")) ||
        (it.type === "pr" && it.state === "CLOSED" && !it.merged_at) || ignoredSet.has(it.status);
      const droppedAt = isDropped ? (ts(it.closed_at) || ts(it.status_updated_at) || ts(it.updated_at)) : null;
      const isDone = !isDropped && (doneSet.has(it.status) || closedIssue || (it.type === "pr" && !!it.merged_at));
      let completedAt = null;
      if (isDone) {
        const lastDone = [...statusEv].reverse().find((e) => doneSet.has(e.to));
        // When Status is Done, the Status value's own timestamp is exactly when it (last) became Done.
        // The issue timeline is the fallback: about 1 in 20 Done transitions never appear in it.
        if (doneSet.has(it.status)) completedAt = ts(it.status_updated_at) || (lastDone ? ts(lastDone.at) : null) || ts(it.closed_at);
        else completedAt = ts(it.merged_at) || ts(it.closed_at) || (lastDone ? ts(lastDone.at) : null);
        if (completedAt == null) completedAt = ts(it.updated_at);
      }
      const firstStart = statusEv.find((e) => progressSet.has(e.to));
      const startedAt = firstStart ? ts(firstStart.at) : ts(it.actual_start ? it.actual_start + "T12:00:00Z" : null);
      const isOpen = !isDone && !isDropped && it.state !== "CLOSED";
      const isBlocked = isOpen && blockedSet.has(it.status);
      let blockedSince = null;
      if (isBlocked) {
        const lastBlocked = [...statusEv].reverse().find((e) => blockedSet.has(e.to));
        blockedSince = ts(it.status_updated_at) || (lastBlocked ? ts(lastBlocked.at) : null) || ts(it.updated_at);
      }
      const inFlight = isOpen && (flightSet.has(it.status) || isBlocked);
      const currentKey = it.sprint ? it.sprint.key : null;
      const hasExactTl = Array.isArray(it.sprint_tl);
      const sprintTl = hasExactTl ? parseTl(it.sprint_tl) : legacySprintTl(it, ev.filter((e) => e.f === "sprint"), prevSnapDay, firstSnapT);
      const assigneeTl = Array.isArray(it.assignee_tl) ? parseTl(it.assignee_tl).map((e) => ({ ...e, v: normLogins(e.v) }))
        : legacyAssigneeTl(it, ev.filter((e) => e.f === "assignees"), prevSnapDay, firstSnapT, startedAt);
      const assigneesNow = new Set(normLogins(it.assignees));
      const everAssigned = new Set(assigneesNow);
      for (const e of assigneeTl) for (const a of e.v) everAssigned.add(a);
      const activity = ev.filter((e) => e.src === "timeline").map((e) => ts(e.at));
      const f = {
        item: it,
        isDone, isDropped, droppedAt, completedAt, startedAt, isOpen, isBlocked, blockedSince, inFlight,
        statusSince: ts(it.status_updated_at),
        currentKey, sprintTl, assigneeTl, assigneesNow, everAssigned,
        // working time only: weekends (and settings.holidays) do not count
        cycleDays: completedAt != null && startedAt != null && completedAt >= startedAt ? clock.workingMs(startedAt, completedAt) / DAY : null,
        cycleCalendarDays: completedAt != null && startedAt != null && completedAt >= startedAt ? (completedAt - startedAt) / DAY : null,
        leadDays: completedAt != null && it.created_at ? (completedAt - ts(it.created_at)) / DAY : null,
        lastActivity: Math.max(ts(it.updated_at) || 0, ...activity),
        activity,
      };
      // "yes" | "approx" (inferred, unobserved, or inside the window of a change) | "no" | "unknown"
      f.inSprintAt = (key, t) => {
        const { e, next } = lookup(sprintTl, t);
        let m;
        if (!e || e.v === UNKNOWN) m = "unknown";
        else if (e.q === "a") m = e.v === key ? "approx" : "unknown";   // assumed backwards from the first snapshot
        else if (e.v !== key) m = "no";
        else m = e.q === "i" || e.q === "u" ? "approx" : "yes";
        if (next) {                         // the change to next.v may already have happened by t
          if (m === "yes") m = "approx";
          else if (next.v === key) m = "approx";
        }
        return m;
      };
      f.sprintAt = (t) => { const e = tlAt(sprintTl, t); return !e || e.v === UNKNOWN ? undefined : e.v; };
      // since when (ms, or -Infinity = further back than the records go) the value in force at t has held
      const runStart = (tl, t, same) => {
        let i = -1;
        for (let k = 0; k < tl.length; k++) { if (tl[k].t <= t) i = k; else break; }
        if (i < 0 || !same(tl[i])) return null;
        while (i > 0 && same(tl[i - 1])) i--;
        return tl[i].t;
      };
      f.inSprintSince = (key, t) => runStart(sprintTl, t, (e) => e.v === key);
      f.assignedSince = (login, t) => runStart(assigneeTl, t, (e) => e.v.includes(login));
      // is: per the last thing recorded at or before t. approx: assumed, unobserved, inferred, or t lies in
      // the window of a change. maybe: not theirs as far as recorded, but the next sync found them on it.
      f.assignedAt = (login, t) => {
        const { e, next } = lookup(assigneeTl, t);
        if (!e) return { is: assigneesNow.has(login), approx: true, maybe: false };
        const is = e.v.includes(login);
        const flips = !!next && next.v.includes(login) !== is;
        return { is, approx: e.q === "a" || e.q === "u" || e.q === "i" || flips, maybe: flips && !is };
      };
      // Who completed it: whoever was assigned at that moment; or first seen on it by the sync after it
      // (snapshot history lags by up to a day), or added within two days (prompt attribution after the
      // fact). Being added to finished work later than that earns no credit for it.
      const credits = new Map();
      f.creditOf = (login) => {
        if (credits.has(login)) return credits.get(login);
        const c = completedAt;
        let out = { is: false, approx: false };
        if (c != null) {
          const { e, next } = lookup(assigneeTl, c);
          const soft = (q) => q === "a" || q === "u" || q === "i";
          if (!e) out = { is: assigneesNow.has(login), approx: true };
          else if (e.v.includes(login)) out = { is: true, approx: soft(e.q) || (!!next && !next.v.includes(login)) };
          else {
            const later = assigneeTl.filter((x) => x.t > c && x.v.includes(login));
            const lag = later.find((x) => x.q === "o" && x.after != null && x.after < c);            // assigned some time between the syncs either side of completion
            const prompt = later.find((x) => x.t <= c + 2 * DAY);
            if (lag) out = { is: true, approx: lag.t - c > 2 * DAY };
            else if (prompt) out = { is: true, approx: soft(prompt.q) };
            else if (soft(e.q)) {                                                                    // nobody was watching then: go by who was found on it next
              const seen = assigneeTl.find((x) => x.t > c && (x.q === "o" || x.q === "x"));
              if (seen && seen.v.includes(login)) out = { is: true, approx: true };
            }
          }
        }
        credits.set(login, out);
        return out;
      };
      facts.set(it.id, f);
    }
    // An issue that sits on two boards is one piece of work. Keep the copy on the board whose sprints are
    // canonical (else the one that has a sprint) and shadow the rest, so it can never be counted twice.
    const canon = new Set(((settings && settings.projects) || []).filter((p) => p.canonical_sprints).map((p) => p.number));
    const byContent = new Map();
    for (const f of facts.values()) {
      const c = f.item.content_id;
      if (!c) continue;
      if (!byContent.has(c)) byContent.set(c, []);
      byContent.get(c).push(f);
    }
    for (const group of byContent.values()) {
      if (group.length < 2) continue;
      group.sort((x, y) => (canon.has(y.item.project) ? 1 : 0) - (canon.has(x.item.project) ? 1 : 0) || (y.currentKey ? 1 : 0) - (x.currentKey ? 1 : 0) || x.item.project - y.item.project);
      for (const f of group.slice(1)) f.shadowOf = group[0].item.id;
    }
    return facts;
  }

  // ------------------------------------------------------------------ PR helpers
  function prFacts(latest, settings) {
    const bots = botSet(settings);
    const isBot = (login) => bots.has(botKey(login));
    const prs = (latest.prs || []).filter((p) => p.author);
    // One turnaround sample per answered request: the reviewer's first review after the request,
    // unless they were asked again first (then the later request owns that review) or the request
    // was withdrawn before they reviewed. Requests on bot PRs are auto-generated and ignored.
    const requests = [];
    for (const p of prs) {
      if (isBot(p.author)) continue;
      const reviewsBy = new Map();
      for (const r of p.reviews || []) {
        if (!r.author) continue;
        const k = lower(r.author);
        if (!reviewsBy.has(k)) reviewsBy.set(k, []);
        reviewsBy.get(k).push({ at: ts(r.at), state: r.state });
      }
      const byReviewer = new Map();
      for (const rq of p.review_requests || []) {
        if (!rq.reviewer || rq.reviewer.startsWith("team:")) continue;
        const k = lower(rq.reviewer);
        if (!byReviewer.has(k)) byReviewer.set(k, []);
        byReviewer.get(k).push({ at: ts(rq.at), removedAt: ts(rq.removed_at) });
      }
      for (const [k, rqs] of byReviewer) {
        rqs.sort((a, b) => a.at - b.at);
        const revs = (reviewsBy.get(k) || []).slice().sort((a, b) => a.at - b.at);
        rqs.forEach((rq, i) => {
          const next = rqs[i + 1];
          const first = revs.find((r) => r.at >= rq.at);
          const answered = first && !(next && next.at <= first.at) && !(rq.removedAt && rq.removedAt < first.at);
          requests.push({ pr: p, reviewer: k, requestedAt: rq.at, removedAt: rq.removedAt, reviewedAt: answered ? first.at : null, state: answered ? first.state : null });
        });
      }
    }
    return { prs, requests, isBot };
  }

  // ------------------------------------------------------------------ main
  function compute(latest, roster, settings, nowArg, wallClockArg) {
    const meta = latest.meta || {};
    const now = nowArg != null ? nowArg : ts(meta.generated_at) || Date.now();
    const F = settings.flags || {};
    const clock = makeClock(settings.timezone || DEFAULT_TZ, settings.holidays);
    const sprintsAll = [...(latest.sprints || [])].sort((a, b) => compareKeys(a.key, b.key)).map((s) => ({
      ...s, t0: clock.dayStart(s.start), t1: clock.dayEnd(s.end),
      commit: clock.dayEnd(s.start),   // end of day 1: after the board's rollover job and sprint planning
    }));
    const inSprint = (t, s) => t != null && t >= s.t0 && t <= s.t1;
    const sprints = sprintsAll.filter((s) => s.t0 <= now);
    const currentSprint = sprints.find((s) => inSprint(now, s)) || null;
    const pastSprints = sprints.filter((s) => !currentSprint || s.key !== currentSprint.key);
    const facts = buildItemFacts(latest, settings, now, clock);
    const { prs, requests, isBot } = prFacts(latest, settings);
    const people = (roster.people || []).filter((p) => p.login);
    const allFacts = [...facts.values()].filter((f) => !f.shadowOf);

    // ---- how much of the history is observed rather than reconstructed
    const legacy = !(latest.items || []).some((it) => Array.isArray(it.sprint_tl));
    const snapTimes = (meta.snapshots || []).map((s) => (s.at ? ts(s.at) : Date.parse(s.date + "T00:00:00Z")));
    if (!snapTimes.length) {
      const days = new Set((latest.history || []).filter((e) => e.src === "snapshot").map((e) => e.at.slice(0, 10)));
      for (const d of [meta.first_snapshot, meta.snapshot_date]) if (d) days.add(d);
      for (const d of [...days].sort()) snapTimes.push(Date.parse(d + "T00:00:00Z"));
    }
    const firstSnapshotAt = snapTimes.length ? snapTimes[0] : null;
    const gaps = [];
    const exactSnapTimes = (meta.snapshots || []).length > 0;
    const gapLimit = exactSnapTimes ? 2 * DAY : 3.5 * DAY;   // legacy data only knows days with a change
    const isoDay = (t) => new Date(t).toISOString().slice(0, 10);
    for (let i = 1; i < snapTimes.length; i++) if (snapTimes[i] - snapTimes[i - 1] > gapLimit)
      gaps.push({ from: snapTimes[i - 1], to: snapTimes[i], fromDate: exactSnapTimes ? null : isoDay(snapTimes[i - 1]), toDate: exactSnapTimes ? null : isoDay(snapTimes[i]) });
    const exactAssignees = (meta.assignee_history_exact || 0) > 0;
    // snapshots that never recorded when they were taken: changes seen in them are known to the day only
    const undated = (meta.snapshots || []).filter((x) => !x.at).map((x) => Date.parse(x.date + "T00:00:00Z"));
    const sprintQuality = {};
    for (const s of sprints) {
      const reasons = [];
      if (firstSnapshotAt == null || s.commit < firstSnapshotAt) reasons.push("pre_snapshot");
      for (const g of gaps) if (g.from < s.t1 && g.to > s.t0) reasons.push("gap");
      if (legacy || undated.some((d) => d + DAY > s.t0 - DAY && d < s.t1 + 2 * DAY)) reasons.push("day_granular");
      sprintQuality[s.key] = { reconstructed: reasons.length > 0, reasons: [...new Set(reasons)] };
    }

    function personModel(p) {
      const login = lower(p.login);
      const ever = allFacts.filter((f) => f.everAssigned.has(login));
      const mine = ever.filter((f) => f.assigneesNow.has(login));
      const authored = prs.filter((x) => lower(x.author) === login);
      const myRequests = requests.filter((r) => r.reviewer === login);
      const sinceT = p.since ? clock.dayStart(p.since) : null;
      const activeInSprint = (s) => sinceT == null || s.t1 >= sinceT;
      const credit = (f) => f.creditOf(login);

      const perSprint = {};
      for (const s of sprints) {
        const isCurrent = !!currentSprint && s.key === currentSprint.key;
        const eT = Math.min(s.t1, now);
        const yes = (m) => m === "yes" || m === "approx";

        // ---- planned: in the sprint, and theirs, at the end of day 1 or at the end of the sprint
        const planned = [];
        let uncertain = 0;   // items that may belong here but could not be placed (a change straddles a boundary)
        for (const f of ever) {
          const cur = f.assigneesNow.has(login);
          const cr = credit(f);
          const mA = f.inSprintAt(s.key, s.commit);
          const mB = isCurrent ? (f.currentKey === s.key ? "yes" : "no") : f.inSprintAt(s.key, eT);
          const aC = f.assignedAt(login, s.commit);
          const aE = isCurrent ? { is: cur, approx: false, maybe: false } : f.assignedAt(login, eT);
          const doneIn = cr.is && f.completedAt >= s.t0 && f.completedAt <= eT;
          let mC = "no";
          if (doneIn) {
            mC = f.inSprintAt(s.key, f.completedAt);
            if (mC === "unknown" && f.currentKey === s.key) mC = "approx";
          }
          const A = yes(mA) && aC.is, B = yes(mB) && aE.is, C = doneIn && yes(mC);
          let how = A ? "start" : B || C ? "added" : null;
          let approx = !((A && mA === "yes" && !aC.approx) || (B && mB === "yes" && !aE.approx) || (C && mC === "yes" && !cr.approx));
          if (!how && !isCurrent && cur && aE.is && mB === "unknown" && mA !== "yes" && f.startedAt != null && inSprint(f.startedAt, s) &&
              f.currentKey && compareKeys(f.currentKey, s.key) > 0 && !(f.completedAt != null && f.completedAt <= s.t1)) {
            // Nothing recorded for this sprint, but the item was started in it, is not done, and now
            // sits in a later sprint: it was almost certainly carried over from here.
            how = "inferred";
            approx = true;
          }
          const doneBy = f.completedAt != null && f.completedAt <= eT;
          let outcome = null;
          if (how) {
            if (doneBy) outcome = cr.is ? "finished" : A ? "handed_off" : null;   // done by others before it was theirs: not their plan
            else if (f.droppedAt != null && f.droppedAt <= eT) outcome = "dropped";
            else if (!aE.is) outcome = "handed_off";
            else outcome = isCurrent ? "open" : "not_finished";
          }
          if (!outcome) {
            if ((yes(mA) && aC.maybe) || (yes(mB) && aE.maybe)) uncertain++;
            continue;
          }
          // when it became theirs in this sprint: the later of "entered the sprint" and "assigned to them"
          const ref = A ? s.commit : B ? eT : f.completedAt;
          const a1 = how === "inferred" ? null : f.inSprintSince(s.key, ref), a2 = how === "inferred" ? null : f.assignedSince(login, ref);
          const since = a1 == null && a2 == null ? null : Math.max(a1 == null ? -Infinity : a1, a2 == null ? -Infinity : a2);
          // Which earlier sprints this ticket was carried out of: it was in that sprint's plan (in the sprint at
          // the end of its day 1 or at its end) and was still neither done nor dropped when that sprint ended -
          // or it is listed as this person's unfinished item there (which includes the rows reconstructed
          // for sprints nobody recorded). `mine` says whether it was theirs in that sprint or someone else's.
          const carriedFrom = [];
          for (const x of sprints) {
            if (x.t0 >= s.t0) break;
            const m1 = f.inSprintAt(x.key, x.commit), m2 = f.inSprintAt(x.key, x.t1);
            const inPlan = yes(m1) || yes(m2);
            const then = perSprint[x.key].planned.find((e) => e.f === f);
            const mine = !!then && then.outcome === "not_finished";
            if (!inPlan && !mine) continue;
            if (!mine && ((f.completedAt != null && f.completedAt <= x.t1) || (f.droppedAt != null && f.droppedAt <= x.t1))) continue;
            carriedFrom.push({ key: x.key, approx: inPlan ? m1 !== "yes" && m2 !== "yes" : true, mine });
          }
          planned.push({ f, how, approx, outcome, since, carriedFrom, early: outcome === "finished" && f.completedAt < s.t0 });
        }
        const plannedIds = new Set(planned.map((e) => e.f.item.id));
        const by = (o) => planned.filter((e) => e.outcome === o);
        const finished = by("finished"), notFinished = by("not_finished"), open = by("open"), dropped = by("dropped"), handedOff = by("handed_off");
        const carried = notFinished.filter((e) => e.f.currentKey && compareKeys(e.f.currentKey, s.key) > 0);
        const live = finished.length + notFinished.length + open.length;   // planned work that stayed theirs and was not dropped

        // ---- completed in the sprint, and how each one relates to the plan
        const completed = ever.filter((f) => f.completedAt != null && f.completedAt >= s.t0 && f.completedAt <= eT && credit(f).is);
        const completedTag = new Map();
        for (const f of completed) {
          let tag = "planned";
          if (!plannedIds.has(f.item.id)) {
            let k = f.sprintAt(f.completedAt);
            if (k === undefined) k = f.currentKey;
            tag = k == null ? "unplanned" : compareKeys(k, s.key) < 0 ? "late" : compareKeys(k, s.key) > 0 ? "early" : "planned";
          }
          completedTag.set(f.item.id, tag);
        }
        const tagCount = (t) => completed.filter((f) => completedTag.get(f.item.id) === t).length;
        const cycle = completed.map((f) => f.cycleDays).filter((x) => x != null);

        // ---- pull requests and reviews
        const merged = authored.filter((x) => x.merged_at && inSprint(ts(x.merged_at), s));
        const opened = authored.filter((x) => inSprint(ts(x.created_at), s));
        const reviews = [];
        for (const x of prs) {
          if (lower(x.author) === login) continue;
          for (const r of x.reviews || []) if (lower(r.author) === login && inSprint(ts(r.at), s)) reviews.push({ pr: x, at: ts(r.at), state: r.state });
        }
        const reviewedPrs = new Set(reviews.map((r) => r.pr.id));
        // working time: a request made on Friday evening and answered Monday morning took hours, not days
        const turnaround = myRequests.filter((r) => r.reviewedAt != null && inSprint(r.reviewedAt, s)).map((r) => clock.workingMs(r.requestedAt, r.reviewedAt) / HOUR);
        const P = (arr) => sum(arr, (e) => pts(e.f.item));
        perSprint[s.key] = {
          key: s.key, isCurrent, active: activeInSprint(s), quality: sprintQuality[s.key],
          full: sinceT == null || sinceT <= s.commit,   // on the team from this sprint's first day
          planned, plannedCount: planned.length, plannedPoints: P(planned),
          plannedAtStart: planned.filter((e) => e.how === "start").length, plannedAdded: planned.filter((e) => e.how === "added").length,
          inferredCount: planned.filter((e) => e.approx).length, uncertainCount: uncertain,
          // "~" on the plan numbers: something here is reconstructed, or may be missing because it could not be placed
          approxPlan: sprintQuality[s.key].reconstructed || uncertain > 0 || planned.some((e) => e.approx),
          approxCompleted: completed.some((f) => credit(f).approx),
          finished, finishedCount: finished.length, finishedPoints: P(finished),
          notFinished, notFinishedCount: notFinished.length, notFinishedPoints: P(notFinished),
          open, openCount: open.length, openPoints: P(open),
          dropped, droppedCount: dropped.length, handedOff, handedOffCount: handedOff.length,
          carried, carriedCount: carried.length,
          liveCount: live, livePoints: P(finished) + P(notFinished) + P(open),
          finishRate: live ? finished.length / live : null,
          completed, completedCount: completed.length, completedPoints: sum(completed, (f) => pts(f.item)),
          unpointedCompleted: completed.filter((f) => typeof f.item.points !== "number").length,
          completedTag, onPlanCount: tagCount("planned"), lateCount: tagCount("late"), earlyCount: tagCount("early"), unplannedCount: tagCount("unplanned"),
          carryoverRatio: !isCurrent && finished.length + notFinished.length ? notFinished.length / (finished.length + notFinished.length) : null,
          cycleMedianDays: median(cycle), cycleSample: cycle.length, cycleDaysList: cycle,
          prsMerged: merged, prsOpened: opened,
          reviews, reviewsCount: reviews.length, reviewedPrCount: reviewedPrs.size,
          approvals: reviews.filter((r) => r.state === "APPROVED").length,
          changesRequested: reviews.filter((r) => r.state === "CHANGES_REQUESTED").length,
          reviewTurnaroundMedianH: median(turnaround), reviewTurnaroundSample: turnaround.length, reviewTurnaroundH: turnaround,
        };
      }

      // ---- now (as of the last sync; not tied to the selected sprint)
      const inFlight = mine.filter((f) => f.inFlight && !f.isBlocked);
      const blocked = mine.filter((f) => f.isBlocked).map((f) => ({ ...f, blockedDays: f.blockedSince ? (now - f.blockedSince) / DAY : null }));
      const openPrs = authored.filter((x) => x.state === "OPEN").map((x) => ({
        pr: x, ageDays: (now - ts(x.created_at)) / DAY, idleDays: (now - ts(x.updated_at)) / DAY,
        pending: (x.pending_reviewers || []).filter((r) => !r.startsWith("team:")),
        decision: x.review_decision,
      }));
      const pendingReviews = [], pendingBotReviews = [];
      for (const x of prs) {
        if (x.state !== "OPEN" || x.is_draft) continue;
        if (!(x.pending_reviewers || []).some((r) => lower(r) === login)) continue;
        const rq = (x.review_requests || []).filter((r) => lower(r.reviewer) === login && !r.removed_at).map((r) => ts(r.at)).sort((a, b) => b - a)[0];
        const since = rq || ts(x.created_at);
        (isBot(x.author) ? pendingBotReviews : pendingReviews).push({ pr: x, waitingDays: (now - since) / DAY, requestedAt: since });
      }
      pendingReviews.sort((a, b) => b.waitingDays - a.waitingDays);
      pendingBotReviews.sort((a, b) => b.waitingDays - a.waitingDays);

      // ---- activity (for "quiet"): only the person's own actions and status changes on their items
      const windowStart = workingDaysAgo(now, F.quiet_working_days || 5);
      const stamps = [];
      for (const f of mine) for (const t of f.activity) stamps.push(t);
      for (const x of authored) for (const t of [x.created_at, x.merged_at, x.ready_for_review_at]) if (t) stamps.push(ts(t));
      for (const x of prs) for (const r of x.reviews || []) if (lower(r.author) === login) stamps.push(ts(r.at));
      const activeDates = new Set(stamps.filter((t) => t >= windowStart && t <= now).map((t) => clock.dateKey(t)));
      const lastActivity = stamps.filter((t) => t <= now).reduce((a, t) => Math.max(a, t), 0);

      // ---- trailing & flags
      const pastActive = pastSprints.filter((s) => perSprint[s.key].active);
      // A per-sprint average only means something over sprints they were there for from the start. Someone
      // who joined on day 13 of a sprint did not have a zero sprint, so a sprint they joined after its
      // first day is shown but not averaged.
      const pastFull = pastActive.filter((s) => sinceT == null || sinceT <= s.commit);
      const trailingAvgPoints = pastFull.length ? sum(pastFull, (s) => perSprint[s.key].completedPoints) / pastFull.length : null;
      const trailingAvgItems = pastFull.length ? sum(pastFull, (s) => perSprint[s.key].completedCount) / pastFull.length : null;

      // ---- every ended sprint they were on the team for from its start, taken together (the "Average" tab).
      // Totals are plain sums of the per-sprint numbers and averages are total / sprints, so both can be
      // checked against the sprint-by-sprint table. The finish rate is pooled (total finished / total
      // planned-and-kept), not an average of percentages, and the two medians are taken over every item
      // and every answered review request, not over the per-sprint medians. The sprint in progress is left out.
      const ended = pastFull.map((s) => perSprint[s.key]);
      const SUMMED = ["completedCount", "completedPoints", "unpointedCompleted", "onPlanCount", "lateCount", "earlyCount", "unplannedCount",
        "plannedCount", "plannedPoints", "plannedAtStart", "finishedCount", "finishedPoints", "notFinishedCount", "notFinishedPoints",
        "carriedCount", "droppedCount", "handedOffCount", "inferredCount", "uncertainCount", "reviewsCount", "changesRequested", "approvals"];
      const totals = {};
      for (const k of SUMMED) totals[k] = sum(ended, (r) => r[k]);
      totals.prsMerged = sum(ended, (r) => r.prsMerged.length);
      totals.prsOpened = sum(ended, (r) => r.prsOpened.length);
      const cycleAll = ended.flatMap((r) => r.cycleDaysList), turnaroundAll = ended.flatMap((r) => r.reviewTurnaroundH);
      const keptCount = totals.finishedCount + totals.notFinishedCount, keptPoints = totals.finishedPoints + totals.notFinishedPoints;
      const overall = {
        sprintKeys: ended.map((r) => r.key), sprints: ended.length, total: totals,
        partialKeys: pastActive.filter((s) => !pastFull.includes(s)).map((s) => s.key),   // joined part-way through: shown, not averaged
        perSprint: ended.length ? Object.fromEntries(Object.keys(totals).map((k) => [k, totals[k] / ended.length])) : null,
        liveCount: keptCount, livePoints: keptPoints,
        finishRate: keptCount ? totals.finishedCount / keptCount : null,
        reviewedPrCount: new Set(ended.flatMap((r) => r.reviews.map((v) => v.pr.id))).size,
        cycleMedianDays: median(cycleAll), cycleSample: cycleAll.length,
        reviewTurnaroundMedianH: median(turnaroundAll), reviewTurnaroundSample: turnaroundAll.length,
        approxPlan: ended.some((r) => r.approxPlan), approxCompleted: ended.some((r) => r.approxCompleted),
        approxSprints: ended.filter((r) => r.approxPlan).map((r) => r.key),
      };
      const cur = currentSprint ? perSprint[currentSprint.key] : null;
      const lastPast = pastActive.length ? perSprint[pastActive[pastActive.length - 1].key] : null;
      const flags = [];
      const wip = inFlight.length + blocked.length;
      if (sinceT == null || sinceT <= now) {
        if (activeDates.size === 0) flags.push({ type: "quiet", level: "warn", text: `No GitHub activity in the last ${F.quiet_working_days || 5} working days` });
        if (wip >= (F.wip_threshold || 4)) flags.push({ type: "overloaded", level: "warn", text: `${wip} items in flight at once` });
        if (cur && trailingAvgPoints && cur.livePoints > (F.overload_ratio || 1.5) * trailingAvgPoints)
          flags.push({ type: "overcommitted", level: "info", text: `${cur.livePoints} pts planned vs ${trailingAvgPoints.toFixed(1)} avg completed` });
        for (const b of blocked) if (b.blockedDays != null && b.blockedDays >= (F.blocked_days || 2))
          flags.push({ type: "blocked", level: "alert", text: `Blocked ${Math.floor(b.blockedDays)}d: #${b.item.number} ${b.item.title}`, url: b.item.url });
        for (const o of openPrs) if (!o.pr.is_draft && o.idleDays >= (F.stale_pr_days || 5))
          flags.push({ type: "stale_pr", level: "warn", text: `PR idle ${Math.floor(o.idleDays)}d: #${o.pr.number} ${o.pr.title}`, url: o.pr.url });
        const oldest = pendingReviews[0];
        if (pendingReviews.length >= (F.review_backlog_count || 3) || (oldest && oldest.waitingDays >= (F.review_backlog_days || 3)))
          flags.push({ type: "review_backlog", level: "warn", text: `${pendingReviews.length} review${pendingReviews.length === 1 ? "" : "s"} waiting${oldest ? `, oldest ${Math.floor(oldest.waitingDays)}d` : ""}` });
        if (lastPast && lastPast.carryoverRatio != null && lastPast.carryoverRatio >= (F.carryover_ratio || 0.5) && lastPast.finishedCount + lastPast.notFinishedCount >= 2)
          flags.push({ type: "carryover", level: "info", text: `${lastPast.notFinishedCount} of ${lastPast.finishedCount + lastPast.notFinishedCount} planned items not finished in ${lastPast.key}` });
      }
      const projects = [...new Set(mine.map((f) => f.item.project))].sort();
      return {
        login: p.login, name: p.name || p.login, since: p.since || null, active: p.active !== false, notes: p.notes || "", team: p.team || "",
        projects, perSprint,
        current: { inFlight, blocked, openPrs, pendingReviews, pendingBotReviews, wip, activeDates: [...activeDates].sort(), lastActivity: lastActivity || null },
        trailingAvgPoints, trailingAvgItems, overall, flags, itemCount: mine.length,
      };
    }

    const models = people.map(personModel);
    const activeModels = models.filter((m) => m.active);

    // ---- team roll-up (whole roster, and each sprint team from roster.team).
    // An item two teammates share is one item for the team, with its points counted once.
    function rollup(members) {
      const out = { perSprint: {} };
      for (const s of sprints) {
        const rows = members.map((m) => m.perSprint[s.key]).filter((r) => r && r.active);
        const uniq = (pick) => { const m = new Map(); for (const r of rows) for (const x of pick(r)) m.set((x.f || x).item.id, x.f || x); return [...m.values()]; };
        const completed = uniq((r) => r.completed);
        const planned = uniq((r) => r.planned);
        const finished = uniq((r) => r.finished);
        const finishedIds = new Set(finished.map((f) => f.item.id));
        const notFinished = uniq((r) => r.notFinished).filter((f) => !finishedIds.has(f.item.id));
        const carried = uniq((r) => r.carried).filter((f) => !finishedIds.has(f.item.id));
        const open = uniq((r) => r.open).filter((f) => !finishedIds.has(f.item.id));
        const P = (arr) => sum(arr, (f) => pts(f.item));
        out.perSprint[s.key] = {
          key: s.key, quality: sprintQuality[s.key],
          plannedCount: planned.length, plannedPoints: P(planned),
          completedCount: completed.length, completedPoints: P(completed),
          finishedCount: finished.length, finishedPoints: P(finished),
          notFinishedCount: notFinished.length, notFinishedPoints: P(notFinished), carriedCount: carried.length,
          openCount: open.length,
          finishRate: finished.length + notFinished.length + open.length ? finished.length / (finished.length + notFinished.length + open.length) : null,
          inferredCount: uniq((r) => r.planned.filter((e) => e.approx)).length,
          approxPlan: rows.some((r) => r.approxPlan), approxCompleted: rows.some((r) => r.approxCompleted),
          creditedCount: sum(rows, (r) => r.completedCount),   // per-person credits; exceeds completedCount when items are shared
          prsMerged: sum(rows, (r) => r.prsMerged.length), reviewsCount: sum(rows, (r) => r.reviewsCount),
          cycleMedianDays: median(completed.map((f) => f.cycleDays).filter((x) => x != null)),
          people: rows.length,
        };
      }
      const wipIds = new Set(), blockedIds = new Set();
      for (const m of members) { for (const f of m.current.inFlight) wipIds.add(f.item.id); for (const f of m.current.blocked) { wipIds.add(f.item.id); blockedIds.add(f.item.id); } }
      out.current = {
        wip: wipIds.size, blocked: blockedIds.size,
        openPrs: sum(members, (m) => m.current.openPrs.length), pendingReviews: sum(members, (m) => m.current.pendingReviews.length),
        flags: members.flatMap((m) => m.flags.map((f) => ({ ...f, login: m.login, name: m.name }))),
      };
      return out;
    }
    const team = rollup(activeModels);
    const teamNames = settings.sprint_teams || [];
    const teams = teamNames.map((name) => {
      const members = activeModels.filter((m) => m.team === name);
      return { name, members: members.map((m) => ({ login: m.login, name: m.name })), ...rollup(members) };
    });
    // ---- the "average engineer": not a person, the mean of the people (the baseline in the People view).
    // For one sprint it is the mean over the active roster members who were on the team from that sprint's
    // first day, so someone who joined part-way through neither drags it down nor is measured against it
    // unfairly. Counts and points are means of what each person's own page shows (a shared item counts for
    // each assignee, as it does there). The finish rate is pooled across those people; the two medians are
    // taken over all of their items and all of their answered review requests.
    // Across sprints ("Average" chip) it is the mean of the ended sprints' baselines, built exactly like a
    // person's average is built from their sprints, so the same table-to-card arithmetic applies.
    const BASELINE_MEANS = ["completedCount", "completedPoints", "unpointedCompleted", "onPlanCount", "lateCount", "earlyCount", "unplannedCount",
      "plannedCount", "plannedPoints", "plannedAtStart", "finishedCount", "finishedPoints", "notFinishedCount", "notFinishedPoints",
      "openCount", "openPoints", "carriedCount", "droppedCount", "handedOffCount", "liveCount", "livePoints",
      "reviewsCount", "reviewedPrCount", "changesRequested", "approvals"];
    function baselineModel(members) {
      const perSprint = {};
      const rowsOf = (s) => members.map((m) => m.perSprint[s.key]).filter((r) => r.active && r.full);
      for (const s of sprints) {
        const rows = rowsOf(s), n = rows.length;
        const mean = (pick) => (n ? sum(rows, pick) / n : 0);
        const b = {
          key: s.key, isCurrent: !!currentSprint && s.key === currentSprint.key, quality: sprintQuality[s.key],
          people: n, logins: members.filter((m) => m.perSprint[s.key].active && m.perSprint[s.key].full).map((m) => m.login),
        };
        for (const k of BASELINE_MEANS) b[k] = mean((r) => r[k]);
        b.prsMerged = mean((r) => r.prsMerged.length);
        b.prsOpened = mean((r) => r.prsOpened.length);
        const fin = sum(rows, (r) => r.finishedCount), live = sum(rows, (r) => r.liveCount);
        b.finishRate = live ? fin / live : null;
        const cyc = rows.flatMap((r) => r.cycleDaysList), tat = rows.flatMap((r) => r.reviewTurnaroundH);
        b.cycleMedianDays = median(cyc); b.cycleSample = cyc.length; b.cycleDaysList = cyc;
        b.reviewTurnaroundMedianH = median(tat); b.reviewTurnaroundSample = tat.length; b.reviewTurnaroundH = tat;
        b.completedCredits = sum(rows, (r) => r.completedCount);
        b.approxPlan = rows.some((r) => r.approxPlan); b.approxCompleted = rows.some((r) => r.approxCompleted);
        perSprint[s.key] = b;
      }
      const ended = pastSprints.map((s) => perSprint[s.key]).filter((b) => b.people > 0);
      const keys = [...BASELINE_MEANS, "prsMerged", "prsOpened"];
      const totals = {};
      for (const k of keys) totals[k] = sum(ended, (b) => b[k]);
      const kept = totals.finishedCount + totals.notFinishedCount;
      const cycleAll = ended.flatMap((b) => b.cycleDaysList), turnaroundAll = ended.flatMap((b) => b.reviewTurnaroundH);
      const overall = {
        sprintKeys: ended.map((b) => b.key), sprints: ended.length, total: totals, partialKeys: [],
        perSprint: ended.length ? Object.fromEntries(keys.map((k) => [k, totals[k] / ended.length])) : null,
        liveCount: kept, livePoints: totals.finishedPoints + totals.notFinishedPoints,
        finishRate: kept ? totals.finishedCount / kept : null,
        cycleMedianDays: median(cycleAll), cycleSample: cycleAll.length,
        reviewTurnaroundMedianH: median(turnaroundAll), reviewTurnaroundSample: turnaroundAll.length,
        completedCredits: sum(ended, (b) => b.completedCredits),
        approxPlan: ended.some((b) => b.approxPlan), approxCompleted: ended.some((b) => b.approxCompleted),
        approxSprints: ended.filter((b) => b.approxPlan).map((b) => b.key),
      };
      return { login: BASELINE, name: "Average engineer", synthetic: true, members: members.map((m) => m.login), perSprint, overall };
    }
    const baseline = baselineModel(activeModels);

    let progress = null;
    if (currentSprint) {
      const total = (currentSprint.t1 + 1 - currentSprint.t0) / DAY;
      const elapsed = Math.min(total, Math.max(0, (now - currentSprint.t0) / DAY));
      progress = { elapsedDays: Math.floor(elapsed), totalDays: Math.round(total), pct: total ? elapsed / total : 0 };
    }

    // ---- assignees in the data who aren't rostered
    const rostered = new Set(people.map((p) => lower(p.login)));
    const seen = new Map();
    for (const it of latest.items || []) for (const a of it.assignees || []) {
      const k = lower(a);
      if (rostered.has(k) || isBot(k)) continue;
      if (!seen.has(k)) seen.set(k, { login: a, items: 0, prs: 0, projects: new Set() });
      seen.get(k).items++;
      seen.get(k).projects.add(it.project);
    }
    for (const x of prs) {
      const k = lower(x.author);
      if (rostered.has(k) || isBot(k)) continue;
      if (!seen.has(k)) seen.set(k, { login: x.author, items: 0, prs: 0, projects: new Set() });
      seen.get(k).prs++;
    }
    const unrostered = [...seen.values()].map((u) => ({ ...u, projects: [...u.projects] })).sort((a, b) => b.items + b.prs - (a.items + a.prs));

    const generatedAt = ts(meta.generated_at);
    const staleHours = generatedAt ? ((wallClockArg != null ? wallClockArg : Date.now()) - generatedAt) / HOUR : null;
    return {
      now, timezone: clock.tz, sprints, sprintsAll, currentSprint, pastSprints, progress, people: models, baseline, team, teams, unrostered,
      quality: { legacy, firstSnapshotAt, firstSnapshotDate: meta.first_snapshot || null, gaps, exactAssignees, sprints: sprintQuality },
      sync: { generatedAt, staleHours, stale: staleHours != null && staleHours > (F.stale_sync_hours || 36), meta },
    };
  }

  return { compute, buildItemFacts, prFacts, median, compareKeys, workingDaysAgo, makeClock, botKey, lookup, BASELINE, DAY, HOUR };
});
