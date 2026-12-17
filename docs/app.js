/* app.js - loads data (GitHub API or demo), computes the model with metrics.js, renders the views,
   and handles the admin actions (roster/settings saves, run-sync). */
(function () {
  "use strict";
  const $ = (sel, el) => (el || document).querySelector(sel);
  const $$ = (sel, el) => Array.from((el || document).querySelectorAll(sel));
  const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const DAY = 86400000, HOUR = 3600000;
  const LS_KEY = "reports-dashboard.cfg";
  const DEFAULT_SPRINT_TEAMS = ["Apply", "Discovery & Ops"];
  const TEAM_COLORS = ["#2563eb", "#f59e0b"];
  const PALETTE = ["#2563eb", "#16a34a", "#f59e0b", "#dc2626", "#7c3aed", "#0891b2", "#db2777", "#65a30d", "#ea580c", "#475569", "#0d9488", "#9333ea"];

  const state = {
    cfg: { repo: "", token: "", branch: "" }, demo: false,
    latest: null, roster: null, settings: null, shas: {}, model: null,
    view: "overview", sprintKey: null, avg: false, person: null, charts: [], dirtyRoster: false,
  };

  // ------------------------------------------------------------------ formatting
  const toDate = (t) => {
    if (typeof t === "string" && /^\d{4}-\d{2}-\d{2}$/.test(t)) { const [y, m, d] = t.split("-").map(Number); return new Date(y, m - 1, d); } // date-only: no tz shift
    return new Date(typeof t === "number" ? t : Date.parse(t));
  };
  // Timestamps are shown in the same time zone the sprints are bucketed in (settings.timezone), so a
  // date in a table can never disagree with the sprint it is listed under. Date-only values (sprint
  // start/end, roster dates) are calendar dates and are never shifted.
  const isDateOnly = (t) => typeof t === "string" && /^\d{4}-\d{2}-\d{2}$/.test(t);
  const tzOpt = () => (state.model && state.model.timezone ? { timeZone: state.model.timezone } : {});
  const fmt = {
    date: (t) => (!t || t === -Infinity ? "—" : isDateOnly(t) ? toDate(t).toLocaleDateString(undefined, { month: "short", day: "numeric" }) : toDate(t).toLocaleDateString(undefined, { month: "short", day: "numeric", ...tzOpt() })),
    dateTime: (t) => (t ? new Date(typeof t === "number" ? t : Date.parse(t)).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit", ...tzOpt() }) : "—"),
    rel: (t) => {
      if (!t) return "never";
      const ms = Date.now() - (typeof t === "number" ? t : Date.parse(t));
      if (ms < HOUR) return `${Math.max(1, Math.round(ms / 60000))}m ago`;
      if (ms < DAY) return `${Math.round(ms / HOUR)}h ago`;
      return `${Math.round(ms / DAY)}d ago`;
    },
    days: (d) => (d == null || d < 0 ? "—" : d < 1 / 24 ? "<1h" : d < 1 ? `${Math.round(d * 24)}h` : `${d.toFixed(d < 10 ? 1 : 0)}d`),
    hours: (h) => (h == null ? "—" : h < 1 ? "<1h" : h < 48 ? `${Math.round(h)}h` : `${(h / 24).toFixed(1)}d`),
    pct: (x) => (x == null ? "—" : `${Math.round(x * 100)}%`),
    num: (n) => (n == null ? "—" : typeof n !== "number" ? String(n) : Number.isInteger(n) ? String(n) : n.toFixed(1)),
    int: (n) => (n == null ? "—" : String(Math.round(n))),
  };
  const sprintLabel = (key) => `Sprint ${key}`;
  const personColor = (login) => {
    const i = state.model.people.findIndex((p) => p.login === login);
    return PALETTE[(i < 0 ? 0 : i) % PALETTE.length];
  };
  const statusClass = (s) => {
    const S = state.settings.statuses || {};
    if ((S.done || []).includes(s)) return "done";
    if ((S.blocked || []).includes(s)) return "blocked";
    if ((S.in_progress || []).includes(s)) return "prog";
    if ((S.in_flight || []).includes(s)) return "review";
    return "";
  };
  const projBadge = (n) => `<span class="badge p${n}">P${n}</span>`;
  const itemLink = (it) => `<a href="${esc(it.url)}" target="_blank" rel="noopener" title="${esc(it.repo || "")}">#${esc(it.number)}</a>`;
  const prLink = (pr) => `<a href="${esc(pr.url)}" target="_blank" rel="noopener" title="${esc(pr.repo)}">#${esc(pr.number)}</a>`;
  function toast(msg, ms) {
    const el = document.createElement("div");
    el.className = "toast";
    el.textContent = msg;
    document.body.appendChild(el);
    setTimeout(() => el.remove(), ms || 2600);
  }

  // ------------------------------------------------------------------ config
  function loadCfg() {
    try {
      const raw = localStorage.getItem(LS_KEY);
      if (raw) Object.assign(state.cfg, JSON.parse(raw));
    } catch (e) { /* storage unavailable */ }
    if (!state.cfg.repo) state.cfg.repo = inferRepo();
  }
  function saveCfg() {
    try { localStorage.setItem(LS_KEY, JSON.stringify(state.cfg)); } catch (e) { /* ignore */ }
  }
  function inferRepo() {
    const m = location.hostname.match(/^([^.]+)\.github\.io$/i);
    const seg = location.pathname.split("/").filter(Boolean)[0];
    return m && seg ? `${m[1]}/${seg}` : "";
  }

  // ------------------------------------------------------------------ GitHub API
  async function gh(path, opts) {
    opts = opts || {};
    const headers = {
      Authorization: `Bearer ${state.cfg.token}`,
      Accept: opts.raw ? "application/vnd.github.raw+json" : "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
    };
    if (opts.body) headers["Content-Type"] = "application/json";
    const res = await fetch(`https://api.github.com${path}`, { method: opts.method || "GET", headers, body: opts.body ? JSON.stringify(opts.body) : undefined });
    if (res.status === 204) return null;
    const text = await res.text();
    if (!res.ok) {
      let msg = text;
      try { msg = JSON.parse(text).message || text; } catch (e) { /* raw */ }
      const err = new Error(`${res.status}: ${msg}`);
      err.status = res.status;
      throw err;
    }
    return opts.raw ? text : JSON.parse(text);
  }
  const b64enc = (s) => btoa(unescape(encodeURIComponent(s)));
  const b64dec = (s) => decodeURIComponent(escape(atob(s.replace(/\n/g, ""))));
  const contentsPath = (p) => `/repos/${state.cfg.repo}/contents/${p}?ref=${encodeURIComponent(state.cfg.branch)}`;

  async function loadLive() {
    const repo = await gh(`/repos/${state.cfg.repo}`);
    if (!state.cfg.branch) { state.cfg.branch = repo.default_branch || "main"; saveCfg(); }
    const [roster, settings] = await Promise.all([gh(contentsPath("config/roster.json")), gh(contentsPath("config/settings.json"))]);
    state.roster = JSON.parse(b64dec(roster.content));
    state.settings = JSON.parse(b64dec(settings.content));
    state.shas = { roster: roster.sha, settings: settings.sha };
    try {
      state.latest = JSON.parse(await gh(contentsPath("data/latest.json"), { raw: true }));
    } catch (e) {
      if (e.status === 404) { state.latest = null; return; }
      throw e;
    }
  }
  function loadDemo() {
    return new Promise((resolve, reject) => {
      if (window.DEMO_DATA) {  // already inlined (e.g. a self-contained preview build)
        const d = window.DEMO_DATA;
        state.latest = d.latest; state.roster = d.roster; state.settings = d.settings;
        return resolve();
      }
      const s = document.createElement("script");
      s.src = "demo-data.js";
      s.onload = () => {
        const d = window.DEMO_DATA;
        state.latest = d.latest; state.roster = d.roster; state.settings = d.settings;
        resolve();
      };
      s.onerror = () => reject(new Error("demo-data.js could not be loaded"));
      document.head.appendChild(s);
    });
  }
  async function putJson(path, obj, shaKey, message) {
    const body = { message, content: b64enc(JSON.stringify(obj, null, 2) + "\n"), branch: state.cfg.branch };
    if (state.shas[shaKey]) body.sha = state.shas[shaKey];
    const res = await gh(`/repos/${state.cfg.repo}/contents/${path}`, { method: "PUT", body });
    state.shas[shaKey] = res.content.sha;
  }
  async function dispatchSync(full) {
    await gh(`/repos/${state.cfg.repo}/actions/workflows/sync.yml/dispatches`, { method: "POST", body: { ref: state.cfg.branch, inputs: { full: full ? "true" : "false" } } });
  }
  async function latestRuns() {
    const r = await gh(`/repos/${state.cfg.repo}/actions/workflows/sync.yml/runs?per_page=5`);
    return r.workflow_runs || [];
  }

  // ------------------------------------------------------------------ boot
  async function boot() {
    const params = new URLSearchParams(location.search);
    state.demo = params.get("demo") === "1" || window.FORCE_DEMO === true;
    $("#tabs").addEventListener("click", (e) => { const b = e.target.closest("button[data-view]"); if (b) showView(b.dataset.view); });
    $("#connectBtn").addEventListener("click", onConnect);
    $("#tokenInput").addEventListener("keydown", (e) => { if (e.key === "Enter") onConnect(); });
    loadCfg();
    if (state.demo) {
      try { await loadDemo(); } catch (e) { return showSetup(e.message); }
    } else {
      if (!state.cfg.repo || !state.cfg.token) return showSetup();
      try { await loadLive(); } catch (e) { return showSetup(describeError(e)); }
    }
    start();
  }
  function describeError(e) {
    if (e.status === 401) return "GitHub rejected the token (401). Create a new fine-grained token and try again.";
    if (e.status === 403) return "Forbidden (403). The token needs Contents read access to this repository.";
    if (e.status === 404) return `Not found (404). Check the repository name, and that config/roster.json exists on the ${state.cfg.branch || "default"} branch.`;
    return e.message;
  }
  function showSetup(err) {
    $("#loading").classList.add("hidden");
    $("#app").classList.add("hidden");
    $("#setup").classList.remove("hidden");
    $("#repoInput").value = state.cfg.repo || "";
    $("#tokenInput").value = state.cfg.token || "";
    const box = $("#setupError");
    box.classList.toggle("hidden", !err);
    box.textContent = err || "";
  }
  async function onConnect() {
    state.cfg.repo = $("#repoInput").value.trim().replace(/^https?:\/\/github\.com\//, "").replace(/\/+$/, "");
    state.cfg.token = $("#tokenInput").value.trim();
    state.cfg.branch = "";
    if (!/^[\w.-]+\/[\w.-]+$/.test(state.cfg.repo)) return showSetup("Repository must look like owner/name.");
    if (!state.cfg.token) return showSetup("Token is required.");
    $("#connectBtn").disabled = true;
    try {
      await loadLive();
      saveCfg();
      $("#setup").classList.add("hidden");
      start();
    } catch (e) {
      showSetup(describeError(e));
    } finally {
      $("#connectBtn").disabled = false;
    }
  }
  function start() {
    $("#loading").classList.add("hidden");
    $("#setup").classList.add("hidden");
    $("#app").classList.remove("hidden");
    if (!state.latest) { state.view = "admin"; }
    compute();
    render();
  }
  function compute() {
    if (!state.latest) { state.model = null; return; }
    if (!Array.isArray(state.settings.sprint_teams)) state.settings.sprint_teams = DEFAULT_SPRINT_TEAMS.slice();
    state.model = Metrics.compute(state.latest, state.roster, state.settings);
    const m = state.model;
    if (!state.sprintKey || !m.sprints.some((s) => s.key === state.sprintKey)) state.sprintKey = m.currentSprint ? m.currentSprint.key : (m.sprints[m.sprints.length - 1] || {}).key;
    if (!state.person || !(state.person === Metrics.BASELINE || m.people.some((p) => p.login === state.person))) state.person = (m.people.find((p) => p.active) || m.people[0] || {}).login || null;
  }

  // ------------------------------------------------------------------ render
  function render() {
    renderTopbar();
    renderSprintBar();
    renderView();
  }
  function showView(v) {
    state.view = v;
    render();
  }
  function renderTopbar() {
    $$("#tabs button").forEach((b) => b.classList.toggle("active", b.dataset.view === state.view));
    const m = state.model;
    const labelSprint = m && (m.currentSprint || m.sprints[m.sprints.length - 1]);
    $("#quadLabel").textContent = labelSprint ? `Quad ${String(labelSprint.key).split(".")[0]}` : "";
    const pill = $("#syncPill");
    if (!m) {
      pill.innerHTML = `<span class="dot bad"></span> No data yet`;
      return;
    }
    const s = m.sync;
    const cls = s.stale ? "stale" : "";
    pill.innerHTML = `<span class="dot ${cls}"></span> Synced ${esc(fmt.rel(s.generatedAt))}${state.demo ? " · <b>demo data</b>" : ""} <button class="link-btn small" data-view="admin">details</button>`;
    pill.querySelector("button").addEventListener("click", () => showView("admin"));
  }
  function renderSprintBar() {
    const m = state.model;
    const chips = $("#sprintChips");
    const prog = $("#sprintProgress");
    if (!m) { chips.innerHTML = ""; prog.innerHTML = ""; return; }
    // In the People view the first chip is "Average": every ended sprint taken together, per person.
    const avgOn = state.view === "person" && state.avg;
    chips.innerHTML = (state.view === "person" ? `<button class="chip ${avgOn ? "active" : ""}" data-avg="1" title="Every ended sprint, taken together">Average</button>` : "") + m.sprints.map((s) => {
      const cur = m.currentSprint && s.key === m.currentSprint.key;
      return `<button class="chip ${!avgOn && s.key === state.sprintKey ? "active" : ""}" data-key="${esc(s.key)}" title="${esc(s.start)} → ${esc(s.end)}">${esc(sprintLabel(s.key))}${cur ? '<span class="live" title="in progress"></span>' : ""}</button>`;
    }).join("");
    $$("button", chips).forEach((b) => b.addEventListener("click", () => { if (b.dataset.avg) state.avg = true; else { state.avg = false; state.sprintKey = b.dataset.key; } render(); }));
    const sel = m.sprints.find((s) => s.key === state.sprintKey);
    if (avgOn) {
      const ended = m.pastSprints;
      prog.innerHTML = ended.length ? `<span>every ended sprint, ${esc(fmt.date(ended[0].start))} – ${esc(fmt.date(ended[ended.length - 1].end))} · each person from their first full sprint</span>` : `<span>no sprint has ended yet</span>`;
    } else if (sel && m.currentSprint && sel.key === m.currentSprint.key && m.progress) {
      prog.innerHTML = `<span>${esc(fmt.date(sel.start))} – ${esc(fmt.date(sel.end))} · day ${m.progress.elapsedDays + 1} of ${m.progress.totalDays}</span><div class="bar"><i style="width:${Math.round(m.progress.pct * 100)}%"></i></div>`;
    } else if (sel) {
      prog.innerHTML = `<span>${esc(fmt.date(sel.start))} – ${esc(fmt.date(sel.end))} · ended</span>`;
    } else prog.innerHTML = "";
  }
  function renderView() {
    $$(".view").forEach((v) => v.classList.add("hidden"));
    destroyCharts();
    const el = $(`#view-${state.view}`);
    el.classList.remove("hidden");
    if (!state.model && state.view !== "admin") {
      el.innerHTML = `<div class="card"><h2>No data yet</h2><p class="muted">The sync workflow hasn't produced <code>data/latest.json</code> yet. Open the Admin tab to run it.</p></div>`;
      return;
    }
    ({ overview: renderOverview, person: renderPerson, record: renderRecord, admin: renderAdmin })[state.view]();
  }
  function destroyCharts() {
    for (const c of state.charts) { try { c.destroy(); } catch (e) { /* ignore */ } }
    state.charts = [];
  }
  function chart(canvas, config) {
    if (typeof Chart === "undefined") { canvas.parentElement.innerHTML = `<p class="empty">Charts need Chart.js (cdnjs) — offline?</p>`; return; }
    const css = getComputedStyle(document.documentElement);
    Chart.defaults.color = css.getPropertyValue("--muted").trim();
    Chart.defaults.borderColor = css.getPropertyValue("--line").trim();
    Chart.defaults.font.family = css.getPropertyValue("--font");
    Chart.defaults.font.size = 11.5;
    const c = new Chart(canvas, config);
    state.charts.push(c);
    return c;
  }

  // ------------------------------------------------------------------ overview
  function flagsHtml(flags, withLinks) {
    if (!flags.length) return `<div class="flags"><span class="flag ok">No flags</span></div>`;
    return `<div class="flags">${flags.map((f) => `<span class="flag ${esc(f.level)}" title="${esc(f.text)}">${withLinks && f.url ? `<a href="${esc(f.url)}" target="_blank" rel="noopener">${esc(flagLabel(f))}</a>` : esc(flagLabel(f))}</span>`).join("")}</div>`;
  }
  const FLAG_LABELS = { quiet: "Quiet", overloaded: "Overloaded", overcommitted: "Over-committed", blocked: "Blocked", stale_pr: "Stale PR", review_backlog: "Review backlog", carryover: "High carry-over" };
  const flagLabel = (f) => FLAG_LABELS[f.type] || f.type;
  const approxMark = (n) => (n ? "~" : "");
  const kpiHtml = (k) => `<div class="kpi"${k.t ? ` title="${esc(k.t)}"` : ""}><div class="v">${esc(fmt.num(k.v))}${k.s ? `<small>${esc(k.s)}</small>` : ""}</div><div class="l">${esc(k.l)}</div>${k.d ? `<div class="d">${esc(k.d)}</div>` : ""}</div>`;

  // What the page can and cannot vouch for in this sprint. Shown wherever sprint numbers are.
  function qualityNote(key) {
    const m = state.model, q = m.quality, sq = q.sprints[key] || { reasons: [] };
    const s = m.sprints.find((y) => y.key === key);
    const notes = [];
    if (sq.reasons.includes("gap")) {
      for (const g of q.gaps.filter((x) => s && x.from < s.t1 && x.to > s.t0)) {
        const from = Math.max(g.from, s.t0), to = Math.min(g.to, s.t1);
        notes.push(`No sync ran from ${fmt.date(g.fromDate || g.from)} to ${fmt.date(g.toDate || g.to)}, so ${fmt.date(from)}–${fmt.date(to)} of this sprint was not observed. ${q.legacy ? "Sprint and assignee changes in that stretch are treated as unknown." : "Sprint moves in that stretch are rebuilt from GitHub's own change timestamps and the board's rollover job."}`);
      }
    }
    if (sq.reasons.includes("pre_snapshot")) notes.push(`This sprint started before the dashboard began recording (first snapshot ${fmt.date(q.firstSnapshotDate || q.firstSnapshotAt)}).${q.exactAssignees ? "" : " Who was assigned before then is assumed from that first snapshot."}`);
    if (q.legacy) notes.push(`This data was written by the previous version of the sync, which only knew the day a Sprint or assignee change was noticed, so anything that happened within a day of a sprint boundary cannot be placed. Push the updated sync and run a full re-sync to replace that with exact times.`);
    else if (sq.reasons.includes("day_granular")) notes.push(`Some snapshots in this sprint have no recorded sync time (see Admin → warnings), so changes seen in them are known to the day only.`);
    if (!notes.length) return "";
    return `<div class="notice quality"><b>~ means not fully observed.</b> ${notes.map(esc).join(" ")} Plan numbers for this sprint carry a ~ because an item could be missing or misplaced; rows that were reconstructed say so.</div>`;
  }
  function teamKpis(t, cur, isCurrent) {
    const tp = approxMark(t.approxPlan), tc = approxMark(t.approxCompleted);
    const live = t.finishedCount + t.notFinishedCount + t.openCount;
    return [
      { v: `${tc}${t.completedCount}`, s: `${fmt.num(t.completedPoints)} pts`, l: "Completed", d: t.creditedCount > t.completedCount ? `${t.creditedCount} per-person credits · shared items count once` : "", t: "Unique items completed in the sprint by anyone on this team. A shared item is one item." },
      { v: `${tp}${t.plannedCount}`, s: `${fmt.num(t.plannedPoints)} pts`, l: isCurrent ? "Planned this sprint" : "Planned", d: [t.inferredCount ? `${t.inferredCount} reconstructed` : "", t.plannedCount > live ? `${t.plannedCount - live} dropped or handed off` : ""].filter(Boolean).join(" · "), t: "Unique sprint items that were assigned to someone on this team at the end of day 1 or at the end of the sprint." },
      isCurrent ? { v: t.openCount, l: "Planned, still open", d: `${cur.wip} in flight now · ${cur.blocked} blocked` } : { v: `${tp}${t.notFinishedCount}`, s: `${fmt.num(t.notFinishedPoints)} pts`, l: "Not finished", d: `${t.carriedCount} carried over` },
      { v: `${tp}${fmt.pct(t.finishRate)}`, l: isCurrent ? "Planned work finished so far" : "Planned work finished", d: `${t.finishedCount} of ${live} planned items` },
      { v: t.prsMerged, l: "PRs merged" },
      { v: t.reviewsCount, l: "Reviews given" },
      { v: fmt.days(t.cycleMedianDays), l: "Median cycle time", d: "first In Progress → Done · working days" },
      { v: cur.openPrs, l: "Open PRs now", d: `${cur.pendingReviews} reviews waiting` },
    ];
  }

  function renderOverview() {
    const m = state.model, key = state.sprintKey;
    const isCurrent = !!m.currentSprint && key === m.currentSprint.key;
    const t = m.team.perSprint[key] || {};
    const people = m.people.filter((p) => p.active);
    const attn = m.team.current.flags.slice().sort((a, b) => ({ alert: 0, warn: 1, info: 2 }[a.level] - { alert: 0, warn: 1, info: 2 }[b.level]));
    const byPerson = new Map();
    for (const f of attn) { if (!byPerson.has(f.login)) byPerson.set(f.login, []); byPerson.get(f.login).push(f); }

    $("#view-overview").innerHTML = `
      ${qualityNote(key)}
      <div class="grid cols-2">
        <div class="card">
          <h2>${esc(sprintLabel(key))} · team of ${t.people == null ? people.length : t.people}${isCurrent ? ' <span class="badge">in progress</span>' : ""}</h2>
          <div class="kpis">${teamKpis(t, m.team.current, isCurrent).map(kpiHtml).join("")}</div>
        </div>
        <div class="card">
          <h2>Needs attention <span class="faint small">as of last sync</span></h2>
          ${byPerson.size ? `<div class="attn">${[...byPerson.entries()].map(([login, fs]) => `<div class="attn-row"><div class="who"><a href="#" data-person="${esc(login)}">${esc(fs[0].name)}</a></div><div>${fs.map((f) => `<div><span class="flag ${esc(f.level)}">${esc(flagLabel(f))}</span> <span class="small">${f.url ? `<a href="${esc(f.url)}" target="_blank" rel="noopener">${esc(f.text)}</a>` : esc(f.text)}</span></div>`).join("")}</div></div>`).join("")}</div>` : `<p class="empty">Nothing flagged. Thresholds are in Admin.</p>`}
        </div>
      </div>
      ${m.teams.length ? `<div class="section-title">Sprint teams · ${esc(sprintLabel(key))}</div>
      <div class="grid cols-2">${m.teams.map((tm) => teamCard(tm, key, isCurrent)).join("")}</div>
      <div class="card" style="margin-top:14px"><h2>Sprint teams: completed points and items, by sprint</h2><div class="chart-wrap"><canvas id="chTeams"></canvas></div></div>` : ""}
      <div class="section-title">People · ${esc(sprintLabel(key))}</div>
      <div class="grid cards">${people.map((p) => personCard(p, key, isCurrent)).join("")}</div>
      <div class="grid cols-2" style="margin-top:14px">
        <div class="card"><h2>Story points completed, by sprint <span class="faint small">per person; a shared item counts for each assignee</span></h2><div class="chart-wrap"><canvas id="chPoints"></canvas></div></div>
        <div class="card"><h2>Reviews given, by sprint</h2><div class="chart-wrap"><canvas id="chReviews"></canvas></div></div>
      </div>
      <div class="card" style="margin-top:14px"><h2>Team: planned vs completed items, and median cycle time</h2><div class="chart-wrap"><canvas id="chTeam"></canvas></div></div>
      <p class="faint small" style="margin-top:12px">Days are calendar days in ${esc(m.timezone)}; cycle time counts working days only. Team totals count each item once; per-person numbers credit every assignee. ~ marks numbers from a sprint that was not fully observed.</p>`;
    $$("[data-person]", $("#view-overview")).forEach((a) => a.addEventListener("click", (e) => { e.preventDefault(); state.person = a.dataset.person; state.avg = false; showView("person"); }));
    $$(".pcard", $("#view-overview")).forEach((c) => c.addEventListener("click", () => { state.person = c.dataset.login; state.avg = false; showView("person"); }));

    const labels = m.sprints.map((s) => sprintLabel(s.key));
    chart($("#chPoints"), {
      type: "bar",
      data: { labels, datasets: people.map((p) => ({ label: p.name, data: m.sprints.map((s) => p.perSprint[s.key].active ? p.perSprint[s.key].completedPoints : null), backgroundColor: personColor(p.login), stack: "a" })) },
      options: { responsive: true, maintainAspectRatio: false, scales: { x: { stacked: true }, y: { stacked: true, beginAtZero: true } }, plugins: { legend: { position: "bottom" } } },
    });
    chart($("#chReviews"), {
      type: "bar",
      data: { labels, datasets: people.map((p) => ({ label: p.name, data: m.sprints.map((s) => p.perSprint[s.key].active ? p.perSprint[s.key].reviewsCount : null), backgroundColor: personColor(p.login), stack: "a" })) },
      options: { responsive: true, maintainAspectRatio: false, scales: { x: { stacked: true }, y: { stacked: true, beginAtZero: true } }, plugins: { legend: { position: "bottom" } } },
    });
    if (m.teams.length) chart($("#chTeams"), {
      data: {
        labels,
        datasets: m.teams.flatMap((tm, i) => [
          { type: "bar", label: `${tm.name} · points`, data: m.sprints.map((s) => tm.perSprint[s.key].completedPoints), backgroundColor: TEAM_COLORS[i % TEAM_COLORS.length], yAxisID: "y" },
          { type: "line", label: `${tm.name} · items`, data: m.sprints.map((s) => tm.perSprint[s.key].completedCount), borderColor: TEAM_COLORS[i % TEAM_COLORS.length], backgroundColor: TEAM_COLORS[i % TEAM_COLORS.length], borderDash: [4, 3], yAxisID: "y2", cubicInterpolationMode: "monotone" },
        ]),
      },
      options: { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true, position: "left", title: { display: true, text: "points" } }, y2: { beginAtZero: true, position: "right", grid: { drawOnChartArea: false }, title: { display: true, text: "items" } } }, plugins: { legend: { position: "bottom" } } },
    });
    chart($("#chTeam"), {
      data: {
        labels,
        datasets: [
          { type: "bar", label: "Planned items", data: m.sprints.map((s) => m.team.perSprint[s.key].plannedCount), backgroundColor: "rgba(37,99,235,.35)", yAxisID: "y" },
          { type: "bar", label: "Completed items", data: m.sprints.map((s) => m.team.perSprint[s.key].completedCount), backgroundColor: "#16a34a", yAxisID: "y" },
          { type: "line", label: "Median cycle time (days)", data: m.sprints.map((s) => m.team.perSprint[s.key].cycleMedianDays), borderColor: "#f59e0b", backgroundColor: "#f59e0b", yAxisID: "y2", cubicInterpolationMode: "monotone" },
        ],
      },
      options: { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true, position: "left", title: { display: true, text: "items" } }, y2: { beginAtZero: true, position: "right", grid: { drawOnChartArea: false }, title: { display: true, text: "days" } } }, plugins: { legend: { position: "bottom" } } },
    });
  }
  function teamCard(tm, key, isCurrent) {
    const t = tm.perSprint[key] || {};
    return `<div class="card">
      <h2>${esc(tm.name)} · ${tm.members.length} ${tm.members.length === 1 ? "person" : "people"}</h2>
      ${tm.members.length ? `<div class="kpis">${teamKpis(t, tm.current, isCurrent).map(kpiHtml).join("")}</div>
      <p class="small muted" style="margin:10px 0 0">${tm.members.map((p) => `<a href="#" data-person="${esc(p.login)}">${esc(p.name)}</a>`).join(", ")}</p>`
      : `<p class="empty">No one on this team yet. Assign people in Admin → Roster.</p>`}
    </div>`;
  }
  function personCard(p, key, isCurrent) {
    const r = p.perSprint[key];
    const inactive = !r || !r.active;
    const tilde = r && r.approxPlan ? '<small class="faint">~</small>' : "";
    const stats = inactive ? [] : [
      { v: `${r.completedCount}${r.approxCompleted ? '<small class="faint">~</small>' : ""}<small class="muted"> · ${fmt.num(r.completedPoints)}p</small>`, l: "done" },
      { v: `${r.plannedCount}${tilde}<small class="muted"> · ${fmt.num(r.plannedPoints)}p</small>`, l: "planned" },
      isCurrent ? { v: r.openCount, l: "still open" } : { v: `${r.notFinishedCount}${tilde}`, l: "not finished" },
      { v: `${fmt.pct(r.finishRate)}${tilde}`, l: "plan finished" },
      { v: r.prsMerged.length, l: "PRs merged" },
      { v: r.reviewsCount, l: "reviews" },
    ];
    return `<div class="card pcard ${inactive ? "inactive" : ""}" data-login="${esc(p.login)}">
      <div class="who"><span class="name">${esc(p.name)}</span><span class="handle">@${esc(p.login)}</span><span style="margin-left:auto">${p.projects.map(projBadge).join(" ")}</span></div>
      ${inactive ? `<p class="empty">Joins ${esc(fmt.date(p.since))}</p>` : `<div class="stats">${stats.map((s) => `<div class="stat"><div class="v">${s.v}</div><div class="l">${esc(s.l)}</div></div>`).join("")}</div>${flagsHtml(p.flags)}`}
    </div>`;
  }

  // ------------------------------------------------------------------ person
  const OUTCOME_ORDER = { not_finished: 0, open: 0, finished: 1, dropped: 2, handed_off: 3 };
  const statusLabel = (f) => {
    const it = f.item;
    if (it.type === "issue" && it.state === "CLOSED" && it.state_reason === "DUPLICATE") return "Closed: duplicate";
    if (it.type === "issue" && it.state === "CLOSED" && it.state_reason === "NOT_PLANNED") return "Closed: not planned";
    if (it.type === "pr" && it.state === "CLOSED" && !it.merged_at) return "Closed unmerged";
    return it.status || it.state || "";
  };
  const sharedBadge = (f, login) => {
    const others = (f.item.assignees || []).filter((a) => a.toLowerCase() !== String(login).toLowerCase());
    return others.length ? ` <span class="tag" title="Also assigned: ${esc(others.join(", "))}. Each assignee is credited with the whole item.">+${others.length}</span>` : "";
  };

  // The pieces of a person's page. The sprint page and the Average page are both built from these,
  // so a table looks and counts the same wherever it appears. `hint` is a short note after a table's
  // title saying which sprint it is when that is not the one selected in the sprint bar.
  function personParts(m, p) {
    const now = m.now;
    const hintHtml = (hint) => (hint ? ` <span class="faint" style="text-transform:none;font-weight:400">· ${esc(hint)}</span>` : "");
    const cells = (f) => `<td>${itemLink(f.item)} ${projBadge(f.item.project)}</td><td>${esc(f.item.title)}${sharedBadge(f, p.login)}</td>`;
    const statusCell = (f) => `<td><span class="status ${f.isDropped ? "" : statusClass(f.item.status)}">${esc(statusLabel(f))}</span></td>`;
    const ptsCell = (f) => `<td class="num">${esc(f.item.points == null ? "—" : f.item.points)}</td>`;

    const header = () => `
      <div class="card">
        <div class="row spread">
          <div class="row">
            ${personPicker(m, p.login)}
            <span class="muted">@${esc(p.login)} ${p.projects.map(projBadge).join(" ")}${p.since ? ` · on team since ${esc(fmt.date(p.since))}` : ""}${p.notes ? ` · ${esc(p.notes)}` : ""}</span>
          </div>
          <div class="row"><span class="small muted">Last activity ${esc(p.current.lastActivity ? fmt.date(p.current.lastActivity) : "never")}</span>${flagsHtml(p.flags, true)}</div>
        </div>
      </div>`;

    const rightNow = (note) => {
      const inFlightAll = [...p.current.blocked, ...p.current.inFlight.slice().sort((a, b) => (a.statusSince || 0) - (b.statusSince || 0))];
      return `
        <div class="card">
          <h2>Right now <span class="faint small">${esc(note)}</span></h2>
          <div class="section-title">In flight now (${inFlightAll.length})</div>
          ${inFlightAll.length ? `<div class="tbl-wrap"><table><thead><tr><th>Item</th><th>Title</th><th>Status</th><th class="num">Pts</th><th>In this status</th><th>First started</th></tr></thead><tbody>
            ${inFlightAll.map((f) => `<tr>${cells(f)}${statusCell(f)}${ptsCell(f)}<td class="nowrap">${f.statusSince ? esc(fmt.days((now - f.statusSince) / DAY)) : "—"}${f.currentKey ? ` <span class="tag">${esc(f.currentKey)}</span>` : ""}</td><td class="nowrap">${f.startedAt ? `${esc(fmt.date(f.startedAt))} <span class="faint">(${esc(fmt.days((now - f.startedAt) / DAY))} ago)</span>` : "—"}</td></tr>`).join("")}
          </tbody></table></div>` : `<p class="empty">Nothing in flight.</p>`}
          <div class="section-title">Open PRs authored (${p.current.openPrs.length})</div>
          ${p.current.openPrs.length ? `<div class="tbl-wrap"><table><thead><tr><th>PR</th><th>Title</th><th>Review</th><th class="num">Age</th><th class="num">Idle</th></tr></thead><tbody>
            ${p.current.openPrs.slice().sort((a, b) => b.idleDays - a.idleDays).map((o) => `<tr><td>${prLink(o.pr)}</td><td>${esc(o.pr.title)}${o.pr.is_draft ? ' <span class="tag">draft</span>' : ""}</td><td class="small">${esc(o.decision ? o.decision.replace(/_/g, " ").toLowerCase() : "no reviews")}${o.pending.length ? `<br><span class="faint">waiting on ${esc(o.pending.join(", "))}</span>` : ""}</td><td class="num">${esc(fmt.days(o.ageDays))}</td><td class="num">${esc(fmt.days(o.idleDays))}</td></tr>`).join("")}
          </tbody></table></div>` : `<p class="empty">No open PRs.</p>`}
          <div class="section-title">Waiting on their review (${p.current.pendingReviews.length})</div>
          ${p.current.pendingReviews.length ? `<div class="tbl-wrap"><table><thead><tr><th>PR</th><th>Title</th><th>Author</th><th class="num">Waiting</th></tr></thead><tbody>
            ${p.current.pendingReviews.map((q) => `<tr><td>${prLink(q.pr)}</td><td>${esc(q.pr.title)}</td><td>${esc(q.pr.author)}</td><td class="num">${esc(fmt.days(q.waitingDays))}</td></tr>`).join("")}
          </tbody></table></div>` : `<p class="empty">No review requests from teammates are waiting.</p>`}
          ${p.current.pendingBotReviews.length ? `<p class="faint small" style="margin:6px 0 0">Not counted: ${p.current.pendingBotReviews.length} bot-opened PR${p.current.pendingBotReviews.length === 1 ? "" : "s"} that auto-requested their review (${p.current.pendingBotReviews.map((q) => `${prLink(q.pr)} ${esc(q.pr.author)}, ${esc(fmt.days(q.waitingDays))}`).join("; ")}).</p>` : ""}
        </div>`;
    };

    // every planned item of one sprint, with what became of it
    const planned = (key, hint) => {
      const r = p.perSprint[key];
      const isCurrent = !!m.currentSprint && key === m.currentSprint.key;
      const outcomeText = (e) => {
        const f = e.f;
        if (e.outcome === "finished") return `<b class="ok">finished</b> ${esc(fmt.date(f.completedAt))}${e.early ? " (before the sprint began)" : ""}`;
        if (e.outcome === "dropped") return `dropped ${esc(fmt.date(f.droppedAt))}`;
        if (e.outcome === "handed_off") return `handed off <span class="faint">(no longer theirs at sprint end)</span>`;
        const cmp = f.currentKey ? Metrics.compareKeys(f.currentKey, key) : null;
        const where = cmp == null ? "no sprint now" : cmp > 0 ? `carried to ${esc(f.currentKey)}` : cmp < 0 ? `moved back to ${esc(f.currentKey)}` : isCurrent ? "" : `still in ${esc(key)}`;
        const then = f.isDone ? `done ${esc(fmt.date(f.completedAt))}` : f.isDropped ? `dropped ${esc(fmt.date(f.droppedAt))}` : f.startedAt ? "" : "not started";
        if (e.outcome === "open") return ["open", then].filter(Boolean).join(" · ");
        return [`<b class="warn">not finished</b>`, where, then].filter(Boolean).join(" · ");
      };
      const sinceText = (e) => e.how === "inferred" ? "—" : e.how === "start" ? "day 1" : e.since == null || e.since === -Infinity ? "—" : esc(fmt.date(e.since));
      // one badge per earlier sprint the ticket was carried out of; amber when it was this person's unfinished
      // item in that sprint, grey when the ticket was carried over but belonged to someone else then
      const carryBadges = (e) => (e.carriedFrom || []).map((c) => `<br><span class="tag carry ${c.mine ? "late" : ""}" title="${esc(`In ${sprintLabel(c.key)}'s plan and not finished when it ended. ${c.mine ? "It was theirs then." : "It was not theirs at the end of that sprint."}${c.approx ? " Reconstructed, not directly observed." : ""}`)}">carry-over from ${c.approx ? "~" : ""}${esc(c.key)}</span>`).join("");
      const rows = r.planned.slice().sort((a, b) => OUTCOME_ORDER[a.outcome] - OUTCOME_ORDER[b.outcome] || (a.f.item.number - b.f.item.number))
        .map((e) => `<tr>${cells(e.f)}${statusCell(e.f)}${ptsCell(e.f)}<td class="nowrap">${sinceText(e)}${carryBadges(e)}</td><td>${outcomeText(e)}${e.approx ? '<span class="tag inferred" title="Not directly observed: reconstructed from the board\'s rollover job, the first snapshot, or the item\'s start date.">~ reconstructed</span>' : ""}</td></tr>`);
      const sumLine = [`${r.finishedCount} finished`, isCurrent ? `${r.openCount} still open` : `${r.notFinishedCount} not finished`, r.droppedCount ? `${r.droppedCount} dropped` : "", r.handedOffCount ? `${r.handedOffCount} handed off` : ""].filter(Boolean).join(" + ");
      return `<div class="section-title">Planned for ${esc(sprintLabel(key))} (${r.plannedCount}) <span class="faint" style="text-transform:none;font-weight:400">= ${esc(sumLine)}</span>${hintHtml(hint)}</div>
          ${rows.length ? `<div class="tbl-wrap"><table><thead><tr><th>Item</th><th>Title</th><th>Status now</th><th class="num">Pts</th><th>Theirs since</th><th>Outcome in sprint</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>` : `<p class="empty">Nothing in this sprint was assigned to them.</p>`}`;
    };

    const completed = (key, hint) => {
      const r = p.perSprint[key];
      const isCurrent = !!m.currentSprint && key === m.currentSprint.key;
      const rows = r.completed.slice().sort((a, b) => b.completedAt - a.completedAt).map((f) => {
        const tag = r.completedTag.get(f.item.id);
        const k = f.sprintAt(f.completedAt);
        const label = tag === "planned" ? "planned" : tag === "unplanned" ? "unplanned (no sprint)" : `${tag} (sprint ${esc(k === undefined ? f.currentKey : k)})`;
        return `<tr>${cells(f)}${ptsCell(f)}<td class="nowrap">${esc(fmt.date(f.completedAt))}</td><td class="num"${f.cycleCalendarDays != null ? ` title="${esc(fmt.days(f.cycleCalendarDays))} on the calendar"` : ""}>${esc(fmt.days(f.cycleDays))}</td><td><span class="tag ${tag === "planned" ? "" : "late"}">${label}</span>${f.creditOf(p.login.toLowerCase()).approx ? '<span class="tag inferred" title="Who was assigned when this was completed was not directly observed.">~ credit</span>' : ""}</td></tr>`;
      });
      return `<div class="section-title">Completed in ${esc(sprintLabel(key))} (${r.completed.length})${hintHtml(hint)}</div>
          ${rows.length ? `<div class="tbl-wrap"><table><thead><tr><th>Item</th><th>Title</th><th class="num">Pts</th><th>Done</th><th class="num" title="Working days from first In Progress to done">Cycle</th><th>Against the plan</th></tr></thead><tbody>${rows.join("")}</tbody></table></div>` : `<p class="empty">Nothing completed${isCurrent ? " yet" : ""}.</p>`}`;
    };

    const merged = (key, hint) => {
      const r = p.perSprint[key];
      return `<div class="section-title">PRs merged in ${esc(sprintLabel(key))} (${r.prsMerged.length})${hintHtml(hint)}</div>
          ${r.prsMerged.length ? `<div class="tbl-wrap"><table><thead><tr><th>PR</th><th>Title</th><th>Merged</th><th class="num">Open for</th></tr></thead><tbody>${r.prsMerged.slice().sort((a, b) => Date.parse(b.merged_at) - Date.parse(a.merged_at)).map((x) => `<tr><td>${prLink(x)}</td><td>${esc(x.title)}</td><td>${esc(fmt.date(x.merged_at))}</td><td class="num">${esc(fmt.days((Date.parse(x.merged_at) - Date.parse(x.created_at)) / DAY))}</td></tr>`).join("")}</tbody></table></div>` : `<p class="empty">No PRs merged.</p>`}`;
    };

    const reviews = (key, hint) => {
      const r = p.perSprint[key];
      return `<div class="section-title">Reviews given in ${esc(sprintLabel(key))} (${r.reviewsCount})${hintHtml(hint)}</div>
          ${r.reviews.length ? `<div class="tbl-wrap"><table><thead><tr><th>PR</th><th>Title</th><th>Author</th><th>Review</th><th>When</th></tr></thead><tbody>${r.reviews.slice().sort((a, b) => b.at - a.at).map((v) => `<tr><td>${prLink(v.pr)}</td><td>${esc(v.pr.title)}</td><td>${esc(v.pr.author)}</td><td class="small">${esc(v.state.replace(/_/g, " ").toLowerCase())}</td><td>${esc(fmt.date(v.at))}</td></tr>`).join("")}</tbody></table></div>` : `<p class="empty">No reviews.</p>`}`;
    };

    const footnote = () => `<p class="faint small" style="margin-top:12px">Days are calendar days in ${esc(m.timezone)}. Cycle time and review turnaround count working days only; ages ("in this status", PR age, waiting) are calendar time. Every count above is the number of rows in the table beneath it. Points are today's estimates; a shared item (+n) counts in full for each assignee.</p>`;

    // call after the page's HTML is in place: wires the person picker and draws the trend chart
    const wire = () => {
      $("#personSelect").addEventListener("change", (e) => { state.person = e.target.value; render(); });
      const labels = m.sprints.map((s) => sprintLabel(s.key));
      chart($("#chPerson"), {
        data: {
          labels,
          datasets: [
            { type: "bar", label: "Planned pts", data: m.sprints.map((s) => p.perSprint[s.key].active ? p.perSprint[s.key].plannedPoints : null), backgroundColor: "rgba(37,99,235,.3)", yAxisID: "y" },
            { type: "bar", label: "Completed pts", data: m.sprints.map((s) => p.perSprint[s.key].active ? p.perSprint[s.key].completedPoints : null), backgroundColor: personColor(p.login), yAxisID: "y" },
            { type: "line", label: "Items completed", data: m.sprints.map((s) => p.perSprint[s.key].active ? p.perSprint[s.key].completedCount : null), borderColor: "#16a34a", backgroundColor: "#16a34a", yAxisID: "y2", cubicInterpolationMode: "monotone" },
            { type: "line", label: "Reviews given", data: m.sprints.map((s) => p.perSprint[s.key].active ? p.perSprint[s.key].reviewsCount : null), borderColor: "#f59e0b", backgroundColor: "#f59e0b", yAxisID: "y2", cubicInterpolationMode: "monotone", borderDash: [4, 3] },
          ],
        },
        options: { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true, title: { display: true, text: "points" } }, y2: { beginAtZero: true, position: "right", grid: { drawOnChartArea: false }, title: { display: true, text: "count" } } }, plugins: { legend: { position: "bottom" } } },
      });
    };
    const trendCard = () => `<div class="card"><h2>Trend across sprints</h2><div class="chart-wrap"><canvas id="chPerson"></canvas></div></div>`;
    return { header, rightNow, planned, completed, merged, reviews, footnote, wire, trendCard };
  }

  function renderPerson() {
    const m = state.model, key = state.sprintKey;
    if (state.person === Metrics.BASELINE) return state.avg ? renderBaselineAverage(m) : renderBaselineSprint(m, key);
    const p = m.people.find((x) => x.login === state.person) || m.people[0];
    if (!p) { $("#view-person").innerHTML = `<div class="card"><p class="empty">No people on the roster. Add them in Admin.</p></div>`; return; }
    if (state.avg) return renderPersonAverage(m, p);
    const parts = personParts(m, p);
    const isCurrent = !!m.currentSprint && key === m.currentSprint.key;
    const r = p.perSprint[key];
    const sprint = m.sprints.find((s) => s.key === key);
    const tilde = approxMark(r.approxPlan), ctilde = approxMark(r.approxCompleted);
    const completedBits = [r.onPlanCount ? `${r.onPlanCount} planned` : "", r.lateCount ? `${r.lateCount} late` : "", r.earlyCount ? `${r.earlyCount} early` : "", r.unplannedCount ? `${r.unplannedCount} unplanned` : "", r.unpointedCompleted ? `${r.unpointedCompleted} unpointed` : ""].filter(Boolean);
    const sideBits = [r.droppedCount ? `${r.droppedCount} dropped` : "", r.handedOffCount ? `${r.handedOffCount} handed off` : ""].filter(Boolean);
    const kpis = [
      { v: `${ctilde}${r.completedCount}`, s: `${fmt.num(r.completedPoints)} pts`, l: "Completed", d: completedBits.join(" · "), t: "Items that became Done (or were closed as completed / merged) during the sprint, credited to whoever was assigned when that happened. The breakdown says how each relates to this sprint's plan." },
      { v: `${tilde}${r.plannedCount}`, s: `${fmt.num(r.plannedPoints)} pts`, l: isCurrent ? "Planned this sprint" : "Planned", d: [r.plannedCount ? `${r.plannedAtStart} from day 1 · ${r.plannedCount - r.plannedAtStart} picked up later` : "", r.inferredCount ? `${r.inferredCount} reconstructed` : "", r.uncertainCount ? `${r.uncertainCount} more could not be placed` : ""].filter(Boolean).join(" · "), t: "Sprint items that were theirs: in this sprint and assigned to them at the end of day 1, or at the end of the sprint. Listed in full below." },
      isCurrent
        ? { v: r.openCount, s: `${fmt.num(r.openPoints)} pts`, l: "Planned, still open", d: [`${p.current.wip} in flight now`, `${p.current.blocked.length} blocked`, ...sideBits].join(" · ") }
        : { v: `${tilde}${r.notFinishedCount}`, s: `${fmt.num(r.notFinishedPoints)} pts`, l: "Not finished", d: [`${r.carriedCount} carried over`, ...sideBits].join(" · "), t: "Planned items that were still theirs and not done when the sprint ended." },
      { v: `${tilde}${fmt.pct(r.finishRate)}`, l: isCurrent ? "Planned work finished so far" : "Planned work finished", d: r.liveCount ? `${r.finishedCount} of ${r.liveCount} planned items · ${fmt.num(r.finishedPoints)} of ${fmt.num(r.livePoints)} pts` : "nothing planned", t: "Finished ÷ (finished + not finished). Dropped and handed-off items are left out of both sides." },
      { v: r.prsMerged.length, l: "PRs merged", d: `${r.prsOpened.length} opened` },
      { v: r.reviewsCount, l: "Reviews given", d: `on ${r.reviewedPrCount} PR${r.reviewedPrCount === 1 ? "" : "s"} · ${r.changesRequested} changes requested` },
      { v: fmt.days(r.cycleMedianDays), l: "Median cycle time", d: r.completedCount ? `working days, In Progress → Done · ${r.cycleSample} of ${r.completedCount} completed` : "nothing completed", t: "Working time (Monday-Friday, minus any holidays in settings) from an item's first move to In Progress until it was done. Items that never passed through In Progress have no cycle time." },
      { v: fmt.hours(r.reviewTurnaroundMedianH), l: "Review turnaround", d: r.reviewTurnaroundSample ? `median of ${r.reviewTurnaroundSample} requested review${r.reviewTurnaroundSample === 1 ? "" : "s"} · working days` : "no requested reviews answered", t: "From a review request addressed to them until their first review after it, counting working days only (nights count, weekends and holidays do not)." },
    ];
    $("#view-person").innerHTML = `
      ${parts.header()}
      ${qualityNote(key)}
      <div class="grid cols-2" style="margin-top:14px">
        <div class="card"><h2>${esc(sprintLabel(key))} <span class="faint small">${esc(fmt.date(sprint.start))} – ${esc(fmt.date(sprint.end))}</span>${isCurrent ? ' <span class="badge">in progress</span>' : ""}${!r.active ? ' <span class="badge">before start date</span>' : ""}</h2><div class="kpis">${kpis.map(kpiHtml).join("")}</div></div>
        ${parts.trendCard()}
      </div>
      <div class="grid cols-2" style="margin-top:14px">
        ${parts.rightNow(`as of the last sync · not specific to ${sprintLabel(key)}`)}
        <div class="card">
          ${parts.planned(key)}
          ${parts.completed(key)}
          ${parts.merged(key)}
          ${parts.reviews(key)}
        </div>
      </div>
      ${parts.footnote()}`;
    parts.wire();
  }

  // The "Average" chip: every ended sprint this person was on the team for, taken together. The cards are
  // per-sprint averages (and two overall medians); the table under them shows each sprint, the total and
  // the average, so every card can be reproduced from the rows. Then the usual "right now", the plan for
  // the sprint in progress, and what the previous sprint delivered.
  function renderPersonAverage(m, p) {
    const parts = personParts(m, p), o = p.overall, T = o.total, a = o.perSprint;
    const cur = m.currentSprint, prev = m.pastSprints[m.pastSprints.length - 1] || null;
    const n = o.sprints;
    const range = n === 0 ? "" : n === 1 ? sprintLabel(o.sprintKeys[0]) : `Sprints ${o.sprintKeys[0]}–${o.sprintKeys[n - 1]}`;
    const tilde = approxMark(o.approxPlan), ctilde = approxMark(o.approxCompleted);
    const inN = `in ${n} sprint${n === 1 ? "" : "s"}`;
    const kpis = n ? [
      { v: `${ctilde}${fmt.num(a.completedCount)}`, s: `${fmt.num(a.completedPoints)} pts`, l: "Completed per sprint", d: `${T.completedCount} item${T.completedCount === 1 ? "" : "s"} · ${fmt.num(T.completedPoints)} pts ${inN}`, t: "Total completed ÷ number of ended sprints." },
      { v: `${tilde}${fmt.num(a.plannedCount)}`, s: `${fmt.num(a.plannedPoints)} pts`, l: "Planned per sprint", d: `${T.plannedCount} planned · ${fmt.num(T.plannedPoints)} pts ${inN}`, t: "Total planned ÷ number of ended sprints. An item carried from one sprint into the next is part of both sprints' plans." },
      { v: `${tilde}${fmt.num(a.notFinishedCount)}`, s: `${fmt.num(a.notFinishedPoints)} pts`, l: "Not finished per sprint", d: [`${T.notFinishedCount} ${inN}`, `${T.carriedCount} carried over`, T.droppedCount ? `${T.droppedCount} dropped` : "", T.handedOffCount ? `${T.handedOffCount} handed off` : ""].filter(Boolean).join(" · ") },
      { v: `${tilde}${fmt.pct(o.finishRate)}`, l: "Planned work finished", d: o.liveCount ? `${T.finishedCount} of ${o.liveCount} planned items · ${fmt.num(T.finishedPoints)} of ${fmt.num(o.livePoints)} pts` : "nothing planned", t: "All ended sprints pooled: total finished ÷ total (finished + not finished). It is not the average of the per-sprint percentages, so a sprint with two items does not weigh as much as one with ten." },
      { v: fmt.num(a.prsMerged), l: "PRs merged per sprint", d: `${T.prsMerged} merged · ${T.prsOpened} opened ${inN}` },
      { v: fmt.num(a.reviewsCount), l: "Reviews given per sprint", d: `${T.reviewsCount} on ${o.reviewedPrCount} PR${o.reviewedPrCount === 1 ? "" : "s"} · ${T.changesRequested} changes requested` },
      { v: fmt.days(o.cycleMedianDays), l: "Median cycle time", d: T.completedCount ? `working days, In Progress → Done · ${o.cycleSample} of ${T.completedCount} completed` : "nothing completed", t: "The median over every item completed in these sprints, not the average of the per-sprint medians." },
      { v: fmt.hours(o.reviewTurnaroundMedianH), l: "Review turnaround", d: o.reviewTurnaroundSample ? `median of ${o.reviewTurnaroundSample} requested review${o.reviewTurnaroundSample === 1 ? "" : "s"} · working days` : "no requested reviews answered", t: "The median over every answered review request in these sprints." },
    ] : [];
    const num = (x) => `<td class="num">${x}</td>`;
    const rateCell = (r) => num(`${approxMark(r.approxPlan)}${esc(fmt.pct(r.finishRate))}`);
    const sprintRows = o.sprintKeys.map((k) => {
      const r = p.perSprint[k], s = m.sprints.find((x) => x.key === k), t = approxMark(r.approxPlan);
      return `<tr><td class="nowrap"><a href="#" data-sprint="${esc(k)}" title="Open this sprint">${esc(sprintLabel(k))}</a> <span class="faint small">${esc(fmt.date(s.start))}–${esc(fmt.date(s.end))}</span></td>${num(`${approxMark(r.approxCompleted)}${r.completedCount}`)}${num(esc(fmt.num(r.completedPoints)))}${num(`${t}${r.plannedCount}`)}${num(esc(fmt.num(r.plannedPoints)))}${num(`${t}${r.finishedCount}`)}${num(`${t}${r.notFinishedCount}`)}${rateCell(r)}${num(r.prsMerged.length)}${num(r.reviewsCount)}${num(esc(fmt.days(r.cycleMedianDays)))}</tr>`;
    });
    const totalRow = n ? `<tr class="sum"><td>Total</td>${num(`${ctilde}${T.completedCount}`)}${num(esc(fmt.num(T.completedPoints)))}${num(`${tilde}${T.plannedCount}`)}${num(esc(fmt.num(T.plannedPoints)))}${num(`${tilde}${T.finishedCount}`)}${num(`${tilde}${T.notFinishedCount}`)}${num(`${tilde}${esc(fmt.pct(o.finishRate))}`)}${num(T.prsMerged)}${num(T.reviewsCount)}${num(esc(fmt.days(o.cycleMedianDays)))}</tr>
      <tr class="sum"><td>Average per sprint</td>${num(`${ctilde}${esc(fmt.num(a.completedCount))}`)}${num(esc(fmt.num(a.completedPoints)))}${num(`${tilde}${esc(fmt.num(a.plannedCount))}`)}${num(esc(fmt.num(a.plannedPoints)))}${num(`${tilde}${esc(fmt.num(a.finishedCount))}`)}${num(`${tilde}${esc(fmt.num(a.notFinishedCount))}`)}${num("")}${num(esc(fmt.num(a.prsMerged)))}${num(esc(fmt.num(a.reviewsCount)))}${num("")}</tr>` : "";
    // sprints they joined part-way through are listed under the table but are not part of any average
    const sinceNote = p.since && n && (o.partialKeys.length || o.sprintKeys[0] !== m.sprints[0].key) ? ` · on the team since ${esc(fmt.date(p.since))}` : "";
    const partialRows = o.partialKeys.map((k) => {
      const r = p.perSprint[k], s = m.sprints.find((x) => x.key === k);
      return `<tr class="inactive"><td class="nowrap"><a href="#" data-sprint="${esc(k)}" title="Open this sprint">${esc(sprintLabel(k))}</a> <span class="faint small">${esc(fmt.date(s.start))}–${esc(fmt.date(s.end))} · joined ${esc(fmt.date(p.since))}, not averaged</span></td>${num(r.completedCount)}${num(esc(fmt.num(r.completedPoints)))}${num(r.plannedCount)}${num(esc(fmt.num(r.plannedPoints)))}${num(r.finishedCount)}${num(r.notFinishedCount)}${rateCell(r)}${num(r.prsMerged.length)}${num(r.reviewsCount)}${num(esc(fmt.days(r.cycleMedianDays)))}</tr>`;
    });
    const note = o.approxPlan ? `<div class="notice quality"><b>~ means not fully observed.</b> ${esc(o.approxSprints.length === n ? "Every sprint" : `${o.approxSprints.length} of the ${n} sprints`)} in this average (${esc(o.approxSprints.join(", "))}) ${o.approxSprints.length === 1 || o.approxSprints.length === n ? "was" : "were"} not fully observed, so the plan numbers built from ${o.approxSprints.length === 1 ? "it" : "them"} carry a ~ too. Open a sprint to see why.${o.approxCompleted ? "" : " Completed, PR, review and cycle-time numbers rest on direct observation."}</div>` : "";
    $("#view-person").innerHTML = `
      ${parts.header()}
      ${note}
      <div class="grid cols-2" style="margin-top:14px">
        <div class="card"><h2>Average per sprint${n ? ` <span class="faint small">${esc(range)} · ${n} ended sprint${n === 1 ? "" : "s"}${sinceNote}</span>` : ""}</h2>
          ${n ? `<div class="kpis">${kpis.map(kpiHtml).join("")}</div>` : `<p class="empty">No sprint they were on the team for from its first day has ended yet, so there is nothing to average.</p>`}
        </div>
        ${parts.trendCard()}
      </div>
      ${n ? `<div class="card" style="margin-top:14px">
        <div class="section-title">Sprint by sprint (${n}) <span class="faint" style="text-transform:none;font-weight:400">what the averages are made of · the sprint in progress${o.partialKeys.length ? " and the sprint they joined part-way through are" : " is"} not included</span></div>
        <div class="tbl-wrap"><table><thead><tr><th>Sprint</th><th class="num">Completed</th><th class="num">Pts</th><th class="num">Planned</th><th class="num">Pts</th><th class="num">Finished</th><th class="num">Not finished</th><th class="num">Plan finished</th><th class="num">PRs merged</th><th class="num">Reviews</th><th class="num" title="Median working days, first In Progress to done">Cycle</th></tr></thead>
        <tbody id="avgRows">${sprintRows.join("")}</tbody><tbody id="avgTotals">${totalRow}</tbody>${partialRows.length ? `<tbody id="avgPartial">${partialRows.join("")}</tbody>` : ""}</table></div>
        <p class="faint small" style="margin:8px 0 0">Planned work finished is pooled over all the sprints (total finished ÷ total finished + not finished); cycle time and review turnaround are medians over every item and every answered request. The other cards are the Total row divided by ${n}.</p>
      </div>` : ""}
      <div class="grid cols-2" style="margin-top:14px">
        ${parts.rightNow("as of the last sync")}
        <div class="card">
          ${cur ? parts.planned(cur.key, "sprint in progress") : `<div class="section-title">Planned</div><p class="empty">No sprint is in progress.</p>`}
          ${prev ? `${parts.completed(prev.key, "previous sprint")}${parts.merged(prev.key, "previous sprint")}${parts.reviews(prev.key, "previous sprint")}` : `<div class="section-title">Previous sprint</div><p class="empty">No sprint has ended yet.</p>`}
        </div>
      </div>
      ${parts.footnote()}`;
    parts.wire();
    $$("[data-sprint]", $("#view-person")).forEach((el) => el.addEventListener("click", (e) => { e.preventDefault(); state.avg = false; state.sprintKey = el.dataset.sprint; render(); }));
  }

  // ------------------------------------------------------------------ the average engineer (baseline)
  // Not a person: the mean of the people, computed in metrics.js (m.baseline). It is listed in the person
  // picker so that the People view can show what an average engineer on the team delivers, and each
  // engineer against that. There is no "right now", plan or work list for it, because nobody does that work.
  const BASELINE = Metrics.BASELINE;
  const personPicker = (m, selected) => `<select id="personSelect"><option value="${esc(BASELINE)}" ${selected === BASELINE ? "selected" : ""}>Average engineer (team baseline)</option>${m.people.map((x) => `<option value="${esc(x.login)}" ${x.login === selected ? "selected" : ""}>${esc(x.name)}${x.active ? "" : " (inactive)"}</option>`).join("")}</select>`;
  // ▲ / ▼ against the baseline. `better`: +1 when more is better, -1 when less is better, 0 when neither.
  const versus = (v, base, better, show) => {
    if (v == null || base == null) return "";
    if (show(v) === show(base)) return ` <span class="vs" title="at the baseline (${esc(show(base))})">=</span>`;
    const up = v > base, good = better === 0 ? "" : (up ? better > 0 : better < 0) ? "good" : "bad";
    return ` <span class="vs ${good}" title="${up ? "above" : "below"} the baseline of ${esc(show(base))}">${up ? "▲" : "▼"}</span>`;
  };
  // the columns in which each engineer is set against the baseline: [heading, value from a row, better, format, plan number?]
  const VS_COLS = (ended) => [
    ["Completed", (x) => x.completedCount, 1, (v) => fmt.num(v), false],
    ["Pts", (x) => x.completedPoints, 1, (v) => fmt.num(v), false],
    ["Planned", (x) => x.plannedCount, 0, (v) => fmt.num(v), true],
    ["Finished", (x) => x.finishedCount, 1, (v) => fmt.num(v), true],
    ended ? ["Not finished", (x) => x.notFinishedCount, -1, (v) => fmt.num(v), true] : ["Still open", (x) => x.openCount, 0, (v) => fmt.num(v), false],
    ["Plan finished", (x) => x.finishRate, 1, (v) => fmt.pct(v), true],
    ["PRs merged", (x) => x.prsMerged, 1, (v) => fmt.num(v), false],
    ["Reviews", (x) => x.reviewsCount, 1, (v) => fmt.num(v), false],
    ["Cycle", (x) => x.cycleMedianDays, -1, (v) => fmt.days(v), false],
  ];
  // rows: [{ login, name, values (same shape as base), approxPlan, note }]; a row with a note is shown but not compared
  function versusTable(title, cols, base, baseLabel, rows) {
    const cell = (c, x, cmp, tilde) => { const v = c[1](x); return `<td class="num">${v == null ? "—" : `${tilde}${esc(c[3](v))}`}${cmp ? versus(v, c[1](base), c[2], c[3]) : ""}</td>`; };
    return `<div class="card" style="margin-top:14px">
        <div class="section-title">${esc(title)} (${rows.length}) <span class="faint" style="text-transform:none;font-weight:400">▲ above the baseline · ▼ below · green and amber mark the better and the worse side · planned is neither</span></div>
        <div class="tbl-wrap"><table><thead><tr><th>Engineer</th>${cols.map((c) => `<th class="num">${esc(c[0])}</th>`).join("")}</tr></thead>
        <tbody id="vsBase"><tr class="sum"><td>${esc(baseLabel)}</td>${cols.map((c) => cell(c, base, false, c[4] ? approxMark(base.approxPlan) : "")).join("")}</tr></tbody>
        <tbody id="vsRows">${rows.map((r) => `<tr class="${r.note ? "inactive" : ""}" data-login="${esc(r.login)}"><td class="nowrap"><a href="#" data-pick="${esc(r.login)}" title="Open this person">${esc(r.name)}</a>${r.tail ? ` <span class="faint small">${esc(r.tail)}</span>` : ""}${r.note ? ` <span class="faint small">${esc(r.note)}</span>` : ""}</td>${r.values ? cols.map((c) => cell(c, r.values, !r.note, c[4] ? approxMark(r.approxPlan) : "")).join("") : cols.map(() => `<td class="num">—</td>`).join("")}</tr>`).join("")}</tbody></table></div>
        <p class="faint small" style="margin:8px 0 0">An arrow says which side of the baseline a number is on, nothing more: a sprint on one hard ticket, a sprint of reviews and a sprint with a week of leave all sit below it for different reasons. Click a name to open that person.</p>
      </div>`;
  }
  const baselineHeader = (m, sub) => `
      <div class="card">
        <div class="row spread">
          <div class="row">${personPicker(m, BASELINE)}<span class="muted">not a person · ${esc(sub)}</span></div>
          <div class="row"><span class="small muted">a baseline to read the people against</span></div>
        </div>
      </div>`;
  const baselineEmpty = () => `<div class="card" style="margin-top:14px"><p class="empty" style="margin:0">Right now, Planned for, Completed in, PRs merged and Reviews given are left out here: the average engineer is a calculation, and no work is its own to list.</p></div>`;
  function baselineWire(m) {
    const B = m.baseline;
    $("#personSelect").addEventListener("change", (e) => { state.person = e.target.value; render(); });
    $$("[data-pick]", $("#view-person")).forEach((el) => el.addEventListener("click", (e) => { e.preventDefault(); state.person = el.dataset.pick; render(); }));
    $$("[data-sprint]", $("#view-person")).forEach((el) => el.addEventListener("click", (e) => { e.preventDefault(); state.avg = false; state.sprintKey = el.dataset.sprint; render(); }));
    const labels = m.sprints.map((s) => sprintLabel(s.key));
    const val = (pick) => m.sprints.map((s) => (B.perSprint[s.key].people ? pick(B.perSprint[s.key]) : null));
    chart($("#chPerson"), {
      data: {
        labels,
        datasets: [
          { type: "bar", label: "Planned pts", data: val((b) => b.plannedPoints), backgroundColor: "rgba(37,99,235,.3)", yAxisID: "y" },
          { type: "bar", label: "Completed pts", data: val((b) => b.completedPoints), backgroundColor: "#475569", yAxisID: "y" },
          { type: "line", label: "Items completed", data: val((b) => b.completedCount), borderColor: "#16a34a", backgroundColor: "#16a34a", yAxisID: "y2", cubicInterpolationMode: "monotone" },
          { type: "line", label: "Reviews given", data: val((b) => b.reviewsCount), borderColor: "#f59e0b", backgroundColor: "#f59e0b", yAxisID: "y2", cubicInterpolationMode: "monotone", borderDash: [4, 3] },
        ],
      },
      options: { responsive: true, maintainAspectRatio: false, scales: { y: { beginAtZero: true, title: { display: true, text: "points per engineer" } }, y2: { beginAtZero: true, position: "right", grid: { drawOnChartArea: false }, title: { display: true, text: "count per engineer" } } }, plugins: { legend: { position: "bottom" } } },
    });
  }
  const trendCardBaseline = () => `<div class="card"><h2>Trend across sprints <span class="faint small">per engineer</span></h2><div class="chart-wrap"><canvas id="chPerson"></canvas></div></div>`;

  // one sprint: the mean of the engineers who were on the team for all of it, and each of them against it
  function renderBaselineSprint(m, key) {
    const b = m.baseline.perSprint[key], sprint = m.sprints.find((s) => s.key === key);
    const isCurrent = !!m.currentSprint && key === m.currentSprint.key;
    const tilde = approxMark(b.approxPlan), ctilde = approxMark(b.approxCompleted);
    const n = b.people, eng = `${n} engineer${n === 1 ? "" : "s"}`;
    const kpis = n ? [
      { v: `${ctilde}${fmt.num(b.completedCount)}`, s: `${fmt.num(b.completedPoints)} pts`, l: "Completed per engineer", d: `${b.completedCredits} completion${b.completedCredits === 1 ? "" : "s"} among ${eng}`, t: "The mean of each engineer's Completed. A shared item counts for each of its assignees, as it does on their own pages." },
      { v: `${tilde}${fmt.num(b.plannedCount)}`, s: `${fmt.num(b.plannedPoints)} pts`, l: isCurrent ? "Planned per engineer this sprint" : "Planned per engineer", d: `${fmt.num(b.plannedAtStart)} from day 1 · ${fmt.num(b.plannedCount - b.plannedAtStart)} picked up later` },
      isCurrent
        ? { v: fmt.num(b.openCount), s: `${fmt.num(b.openPoints)} pts`, l: "Planned, still open per engineer", d: "" }
        : { v: `${tilde}${fmt.num(b.notFinishedCount)}`, s: `${fmt.num(b.notFinishedPoints)} pts`, l: "Not finished per engineer", d: `${fmt.num(b.carriedCount)} carried over` },
      { v: `${tilde}${fmt.pct(b.finishRate)}`, l: isCurrent ? "Planned work finished so far" : "Planned work finished", d: b.liveCount ? `${fmt.num(b.finishedCount)} of ${fmt.num(b.liveCount)} planned items · ${fmt.num(b.finishedPoints)} of ${fmt.num(b.livePoints)} pts` : "nothing planned", t: "Pooled over the engineers: everything they finished ÷ everything they planned and kept. Not the average of their percentages." },
      { v: fmt.num(b.prsMerged), l: "PRs merged per engineer", d: `${fmt.num(b.prsOpened)} opened` },
      { v: fmt.num(b.reviewsCount), l: "Reviews given per engineer", d: `on ${fmt.num(b.reviewedPrCount)} PRs · ${fmt.num(b.changesRequested)} changes requested` },
      { v: fmt.days(b.cycleMedianDays), l: "Median cycle time", d: b.completedCredits ? `working days, In Progress → Done · ${b.cycleSample} of ${b.completedCredits} completions` : "nothing completed", t: "The median over every item these engineers completed in the sprint." },
      { v: fmt.hours(b.reviewTurnaroundMedianH), l: "Review turnaround", d: b.reviewTurnaroundSample ? `median of ${b.reviewTurnaroundSample} requested review${b.reviewTurnaroundSample === 1 ? "" : "s"} · working days` : "no requested reviews answered", t: "The median over every review request these engineers answered in the sprint." },
    ] : [];
    const flat = (r) => ({ completedCount: r.completedCount, completedPoints: r.completedPoints, plannedCount: r.plannedCount, finishedCount: r.finishedCount, notFinishedCount: r.notFinishedCount, openCount: r.openCount, finishRate: r.finishRate, prsMerged: Array.isArray(r.prsMerged) ? r.prsMerged.length : r.prsMerged, reviewsCount: r.reviewsCount, cycleMedianDays: r.cycleMedianDays, approxPlan: r.approxPlan });
    const rows = m.people.filter((p) => p.active && p.perSprint[key].active).map((p) => { const r = p.perSprint[key]; return { login: p.login, name: p.name, values: flat(r), approxPlan: r.approxPlan, note: r.full ? "" : `joined ${fmt.date(p.since)} · not in the baseline` }; });
    $("#view-person").innerHTML = `
      ${baselineHeader(m, `the mean of the ${eng} who were on the team for the whole of ${sprintLabel(key)}`)}
      ${qualityNote(key)}
      <div class="grid cols-2" style="margin-top:14px">
        <div class="card"><h2>${esc(sprintLabel(key))} <span class="faint small">${esc(fmt.date(sprint.start))} – ${esc(fmt.date(sprint.end))} · average of ${esc(eng)}</span>${isCurrent ? ' <span class="badge">in progress</span>' : ""}</h2>
          ${n ? `<div class="kpis">${kpis.map(kpiHtml).join("")}</div>` : `<p class="empty">Nobody on the roster was on the team for the whole of this sprint.</p>`}
        </div>
        ${trendCardBaseline()}
      </div>
      ${n ? versusTable(`Each engineer against the baseline in ${sprintLabel(key)}`, VS_COLS(!isCurrent), flat(b), `Average engineer (${n})`, rows) : ""}
      ${baselineEmpty()}
      <p class="faint small" style="margin-top:12px">Days are calendar days in ${esc(m.timezone)}. Per-engineer numbers are means of what each person's own page shows for this sprint; a shared item counts for each of its assignees. Someone who joined after the sprint's first day is listed but is not part of the baseline.</p>`;
    baselineWire(m);
  }

  // every ended sprint: the baseline sprint by sprint, their average, and each engineer's own average against it
  function renderBaselineAverage(m) {
    const B = m.baseline, o = B.overall, T = o.total, a = o.perSprint, n = o.sprints;
    const tilde = approxMark(o.approxPlan), ctilde = approxMark(o.approxCompleted);
    const range = n === 0 ? "" : n === 1 ? sprintLabel(o.sprintKeys[0]) : `Sprints ${o.sprintKeys[0]}–${o.sprintKeys[n - 1]}`;
    const inN = `in ${n} sprint${n === 1 ? "" : "s"}`;
    const kpis = n ? [
      { v: `${ctilde}${fmt.num(a.completedCount)}`, s: `${fmt.num(a.completedPoints)} pts`, l: "Completed per engineer per sprint", d: `${fmt.num(T.completedCount)} items · ${fmt.num(T.completedPoints)} pts ${inN}` },
      { v: `${tilde}${fmt.num(a.plannedCount)}`, s: `${fmt.num(a.plannedPoints)} pts`, l: "Planned per engineer per sprint", d: `${fmt.num(T.plannedCount)} planned · ${fmt.num(T.plannedPoints)} pts ${inN}` },
      { v: `${tilde}${fmt.num(a.notFinishedCount)}`, s: `${fmt.num(a.notFinishedPoints)} pts`, l: "Not finished per engineer per sprint", d: `${fmt.num(T.notFinishedCount)} ${inN} · ${fmt.num(T.carriedCount)} carried over` },
      { v: `${tilde}${fmt.pct(o.finishRate)}`, l: "Planned work finished", d: o.liveCount ? `${fmt.num(T.finishedCount)} of ${fmt.num(o.liveCount)} planned items · ${fmt.num(T.finishedPoints)} of ${fmt.num(o.livePoints)} pts` : "nothing planned", t: "Pooled over the sprints below: total finished ÷ total (finished + not finished)." },
      { v: fmt.num(a.prsMerged), l: "PRs merged per engineer per sprint", d: `${fmt.num(T.prsMerged)} merged · ${fmt.num(T.prsOpened)} opened ${inN}` },
      { v: fmt.num(a.reviewsCount), l: "Reviews given per engineer per sprint", d: `${fmt.num(T.reviewsCount)} ${inN} · ${fmt.num(T.changesRequested)} changes requested` },
      { v: fmt.days(o.cycleMedianDays), l: "Median cycle time", d: o.completedCredits ? `working days, In Progress → Done · ${o.cycleSample} of ${o.completedCredits} completions` : "nothing completed", t: "The median over every item completed by the engineers in each sprint's baseline." },
      { v: fmt.hours(o.reviewTurnaroundMedianH), l: "Review turnaround", d: o.reviewTurnaroundSample ? `median of ${o.reviewTurnaroundSample} requested review${o.reviewTurnaroundSample === 1 ? "" : "s"} · working days` : "no requested reviews answered" },
    ] : [];
    const num = (x) => `<td class="num">${x}</td>`;
    const sprintRows = o.sprintKeys.map((k) => {
      const b = B.perSprint[k], s = m.sprints.find((x) => x.key === k), t = approxMark(b.approxPlan);
      return `<tr><td class="nowrap"><a href="#" data-sprint="${esc(k)}" title="Open this sprint">${esc(sprintLabel(k))}</a> <span class="faint small">${esc(fmt.date(s.start))}–${esc(fmt.date(s.end))}</span></td>${num(b.people)}${num(`${approxMark(b.approxCompleted)}${esc(fmt.num(b.completedCount))}`)}${num(esc(fmt.num(b.completedPoints)))}${num(`${t}${esc(fmt.num(b.plannedCount))}`)}${num(esc(fmt.num(b.plannedPoints)))}${num(`${t}${esc(fmt.num(b.finishedCount))}`)}${num(`${t}${esc(fmt.num(b.notFinishedCount))}`)}${num(`${t}${esc(fmt.pct(b.finishRate))}`)}${num(esc(fmt.num(b.prsMerged)))}${num(esc(fmt.num(b.reviewsCount)))}${num(esc(fmt.days(b.cycleMedianDays)))}</tr>`;
    });
    const totalRow = n ? `<tr class="sum"><td>Total</td>${num("")}${num(`${ctilde}${esc(fmt.num(T.completedCount))}`)}${num(esc(fmt.num(T.completedPoints)))}${num(`${tilde}${esc(fmt.num(T.plannedCount))}`)}${num(esc(fmt.num(T.plannedPoints)))}${num(`${tilde}${esc(fmt.num(T.finishedCount))}`)}${num(`${tilde}${esc(fmt.num(T.notFinishedCount))}`)}${num(`${tilde}${esc(fmt.pct(o.finishRate))}`)}${num(esc(fmt.num(T.prsMerged)))}${num(esc(fmt.num(T.reviewsCount)))}${num(esc(fmt.days(o.cycleMedianDays)))}</tr>
      <tr class="sum"><td>Average per sprint</td>${num("")}${num(`${ctilde}${esc(fmt.num(a.completedCount))}`)}${num(esc(fmt.num(a.completedPoints)))}${num(`${tilde}${esc(fmt.num(a.plannedCount))}`)}${num(esc(fmt.num(a.plannedPoints)))}${num(`${tilde}${esc(fmt.num(a.finishedCount))}`)}${num(`${tilde}${esc(fmt.num(a.notFinishedCount))}`)}${num("")}${num(esc(fmt.num(a.prsMerged)))}${num(esc(fmt.num(a.reviewsCount)))}${num("")}</tr>` : "";
    const note = o.approxPlan ? `<div class="notice quality"><b>~ means not fully observed.</b> ${esc(o.approxSprints.length === n ? "Every sprint" : `${o.approxSprints.length} of the ${n} sprints`)} in this baseline (${esc(o.approxSprints.join(", "))}) ${o.approxSprints.length === 1 || o.approxSprints.length === n ? "was" : "were"} not fully observed, so the plan numbers built from ${o.approxSprints.length === 1 ? "it" : "them"} carry a ~ too.${o.approxCompleted ? "" : " Completed, PR, review and cycle-time numbers rest on direct observation."}</div>` : "";
    // each engineer's own per-sprint average (the numbers on their Average page) against the baseline's
    const own = (p) => { const po = p.overall, pa = po.perSprint; return { completedCount: pa.completedCount, completedPoints: pa.completedPoints, plannedCount: pa.plannedCount, finishedCount: pa.finishedCount, notFinishedCount: pa.notFinishedCount, finishRate: po.finishRate, prsMerged: pa.prsMerged, reviewsCount: pa.reviewsCount, cycleMedianDays: po.cycleMedianDays }; };
    const base = n ? { completedCount: a.completedCount, completedPoints: a.completedPoints, plannedCount: a.plannedCount, finishedCount: a.finishedCount, notFinishedCount: a.notFinishedCount, finishRate: o.finishRate, prsMerged: a.prsMerged, reviewsCount: a.reviewsCount, cycleMedianDays: o.cycleMedianDays, approxPlan: o.approxPlan } : null;
    const rows = m.people.filter((p) => p.active).map((p) => (p.overall.sprints
      ? { login: p.login, name: p.name, values: own(p), approxPlan: p.overall.approxPlan, note: "", tail: p.overall.sprints === n ? "" : `over ${p.overall.sprints} sprint${p.overall.sprints === 1 ? "" : "s"}` }
      : { login: p.login, name: p.name, values: null, note: "no full sprint has ended yet" }));
    $("#view-person").innerHTML = `
      ${baselineHeader(m, "the mean of the engineers on the roster, sprint by sprint")}
      ${note}
      <div class="grid cols-2" style="margin-top:14px">
        <div class="card"><h2>Average per engineer per sprint${n ? ` <span class="faint small">${esc(range)} · ${n} ended sprint${n === 1 ? "" : "s"}</span>` : ""}</h2>
          ${n ? `<div class="kpis">${kpis.map(kpiHtml).join("")}</div>` : `<p class="empty">No sprint has ended yet, so there is nothing to average.</p>`}
        </div>
        ${trendCardBaseline()}
      </div>
      ${n ? `<div class="card" style="margin-top:14px">
        <div class="section-title">Sprint by sprint (${n}) <span class="faint" style="text-transform:none;font-weight:400">the average engineer in each ended sprint · the sprint in progress is not included</span></div>
        <div class="tbl-wrap"><table><thead><tr><th>Sprint</th><th class="num" title="Engineers on the team for the whole sprint">Engineers</th><th class="num">Completed</th><th class="num">Pts</th><th class="num">Planned</th><th class="num">Pts</th><th class="num">Finished</th><th class="num">Not finished</th><th class="num">Plan finished</th><th class="num">PRs merged</th><th class="num">Reviews</th><th class="num" title="Median working days, first In Progress to done">Cycle</th></tr></thead>
        <tbody id="avgRows">${sprintRows.join("")}</tbody><tbody id="avgTotals">${totalRow}</tbody></table></div>
        <p class="faint small" style="margin:8px 0 0">Each row is the mean of the engineers who were on the team for that whole sprint. The cards are the Total row divided by ${n}, except planned work finished (pooled over the rows) and the two medians (over every item and every answered request).</p>
      </div>
      ${versusTable("Each engineer's own average against the baseline", VS_COLS(true), base, "Average engineer", rows)}` : ""}
      ${baselineEmpty()}
      <p class="faint small" style="margin-top:12px">Days are calendar days in ${esc(m.timezone)}. Each engineer's row is their own Average page: the sprints they were on the team for from day one. Newer engineers are averaged over fewer sprints than the baseline, as their row says.</p>`;
    baselineWire(m);
  }

  // ------------------------------------------------------------------ trailing record
  function recordRows() {
    const m = state.model;
    const rows = [];
    for (const p of m.people) for (const s of m.sprints) {
      const r = p.perSprint[s.key];
      rows.push({
        person: p.name, login: p.login, sprint: s.key, start: s.start, end: s.end, active: r.active, in_progress: r.isCurrent,
        completed_items: r.completedCount, completed_points: r.completedPoints,
        completed_planned: r.onPlanCount, completed_late: r.lateCount, completed_early: r.earlyCount, completed_unplanned: r.unplannedCount,
        planned_items: r.plannedCount, planned_points: r.plannedPoints, planned_from_day_1: r.plannedAtStart, planned_reconstructed: r.inferredCount,
        planned_finished: r.finishedCount, planned_finished_points: r.finishedPoints,
        planned_not_finished: r.notFinishedCount, planned_not_finished_points: r.notFinishedPoints, carried_over: r.carriedCount,
        planned_still_open: r.openCount, planned_dropped: r.droppedCount, planned_handed_off: r.handedOffCount,
        planned_finished_pct: r.finishRate == null ? "" : +(r.finishRate * 100).toFixed(1),
        prs_opened: r.prsOpened.length, prs_merged: r.prsMerged.length, reviews_given: r.reviewsCount, prs_reviewed: r.reviewedPrCount,
        changes_requested: r.changesRequested, median_cycle_working_days: r.cycleMedianDays == null ? "" : +r.cycleMedianDays.toFixed(2), cycle_items: r.cycleSample,
        median_review_turnaround_working_hours: r.reviewTurnaroundMedianH == null ? "" : +r.reviewTurnaroundMedianH.toFixed(1), review_turnaround_samples: r.reviewTurnaroundSample,
        plan_numbers: r.approxPlan ? "not fully observed (~)" : "observed", planned_could_not_place: r.uncertainCount,
      });
    }
    return rows;
  }
  function renderRecord() {
    const m = state.model;
    const people = m.people;
    const cell = (r) => !r.active ? `<span class="faint">—</span>` : `<div class="cell"><b>${r.completedCount}</b> done · ${fmt.num(r.completedPoints)}p<br><span class="muted">${approxMark(r.approxPlan)}${r.plannedCount} planned · ${r.finishedCount} fin${r.isCurrent ? ` · ${r.openCount} open` : ` · ${r.notFinishedCount} nf${r.carriedCount ? ` (${r.carriedCount} c/o)` : ""}`}</span><br><span class="muted">${r.prsMerged.length} PR · ${r.reviewsCount} rev · cyc ${fmt.days(r.cycleMedianDays)}</span></div>`;
    $("#view-record").innerHTML = `
      <div class="card">
        <div class="row spread"><h2>Trailing record · ${esc(people.length)} people × ${esc(m.sprints.length)} sprints</h2>
          <div class="row"><button class="btn small" id="csvBtn">Download CSV</button><button class="btn small" id="printBtn">Print</button></div></div>
        <div class="tbl-wrap"><table class="record"><thead><tr><th>Person</th>${m.sprints.map((s) => `<th>${esc(sprintLabel(s.key))}${m.currentSprint && s.key === m.currentSprint.key ? " ●" : ""}${m.quality.sprints[s.key].reconstructed ? ' <span title="Part of this sprint\'s history is reconstructed rather than observed">~</span>' : ""}<br><span class="faint" style="text-transform:none;font-weight:400">${esc(fmt.date(s.start))}–${esc(fmt.date(s.end))}</span></th>`).join("")}<th>Avg / sprint</th></tr></thead>
        <tbody>
          ${people.map((p) => `<tr class="${p.active ? "" : "inactive"}"><td><b>${esc(p.name)}</b><br><span class="faint small">@${esc(p.login)}</span></td>${m.sprints.map((s) => `<td>${cell(p.perSprint[s.key])}</td>`).join("")}<td class="cell">${p.trailingAvgItems == null ? "—" : `<b>${fmt.num(p.trailingAvgItems)}</b> items · ${fmt.num(p.trailingAvgPoints)}p<br><span class="faint small">completed, full ended sprints</span>`}</td></tr>`).join("")}
          <tr class="team"><td>Team (active)<br><span class="faint small">each item once</span></td>${m.sprints.map((s) => { const t = m.team.perSprint[s.key]; const cur = m.currentSprint && s.key === m.currentSprint.key; return `<td class="cell"><b>${t.completedCount}</b> done · ${fmt.num(t.completedPoints)}p<br><span class="muted">${approxMark(t.approxPlan)}${t.plannedCount} planned · ${t.finishedCount} fin${cur ? ` · ${t.openCount} open` : ` · ${t.notFinishedCount} nf`}</span><br><span class="muted">${t.prsMerged} PR · ${t.reviewsCount} rev · cyc ${fmt.days(t.cycleMedianDays)}</span></td>`; }).join("")}<td></td></tr>
        </tbody></table></div>
        <p class="faint small" style="margin:10px 0 0">done = completed during the sprint (Status → Done, issue closed as completed, or PR merged) · planned = sprint items that were theirs at the end of day 1 or at the end of the sprint · fin = planned and finished by sprint end · nf = planned, still theirs, not finished · c/o = now in a later sprint · ~ = sprint not fully observed, or includes reconstructed items · cyc = median first In Progress → Done in working days. Planned = fin + nf (+ open, dropped, handed off). Days are ${esc(m.timezone)} calendar days.</p>
      </div>`;
    $("#csvBtn").addEventListener("click", () => {
      const rows = recordRows();
      const cols = Object.keys(rows[0] || {});
      const csv = [cols.join(","), ...rows.map((r) => cols.map((c) => { const v = r[c]; const s = v == null ? "" : String(v); return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; }).join(","))].join("\n");
      const a = document.createElement("a");
      a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" }));
      a.download = `trailing-record-${new Date().toISOString().slice(0, 10)}.csv`;
      a.click();
    });
    $("#printBtn").addEventListener("click", () => window.print());
  }

  // ------------------------------------------------------------------ admin
  function renderAdmin() {
    const m = state.model;
    const meta = (state.latest && state.latest.meta) || {};
    const F = state.settings.flags || {};
    const thresholds = [
      ["quiet_working_days", "Quiet: no activity for N working days"], ["wip_threshold", "Overloaded: items in flight ≥"],
      ["overload_ratio", "Over-committed: planned pts > N × avg completed"], ["blocked_days", "Blocked: days blocked ≥"],
      ["stale_pr_days", "Stale PR: idle days ≥"], ["review_backlog_count", "Review backlog: pending reviews ≥"],
      ["review_backlog_days", "Review backlog: oldest pending (days) ≥"], ["carryover_ratio", "High carry-over: unfinished share ≥ (0–1)"],
      ["stale_sync_hours", "Sync considered stale after N hours"],
    ];
    const actionsUrl = `https://github.com/${state.cfg.repo}/actions/workflows/sync.yml`;
    const unrostered = m ? m.unrostered : [];
    $("#view-admin").innerHTML = `
      <div class="grid cols-2">
        <div class="card">
          <h2>Sync status</h2>
          ${state.latest ? `<div class="kpis">
            <div class="kpi"><div class="v">${esc(fmt.rel(meta.generated_at))}</div><div class="l">Last sync</div><div class="d">${esc(fmt.dateTime(meta.generated_at))}</div></div>
            <div class="kpi"><div class="v">${esc(fmt.num(meta.snapshot_count))}</div><div class="l">Daily snapshots</div><div class="d">since ${esc(fmt.date(meta.first_snapshot))}</div></div>
            <div class="kpi"><div class="v">${esc(fmt.num(meta.items))}</div><div class="l">Items in window</div><div class="d">${esc(fmt.num(meta.prs))} PRs · ${esc(fmt.num(meta.history_events))} events</div></div>
            <div class="kpi"><div class="v">${esc(fmt.num(meta.duration_s))}s</div><div class="l">Run time</div><div class="d">${esc(fmt.num(meta.graphql_cost))} API points · ${esc(fmt.num(meta.rate_remaining))} left</div></div>
          </div>
          ${m && m.sync.stale ? `<div class="error" style="margin-top:10px">Data is ${esc(Math.round(m.sync.staleHours))} hours old. Check the <a href="${esc(actionsUrl)}" target="_blank" rel="noopener">workflow runs</a>.</div>` : ""}
          ${m && m.quality.gaps.length ? `<div class="notice" style="margin-top:10px"><b>Missed syncs</b><ul style="margin:6px 0 0 18px">${m.quality.gaps.map((g) => `<li class="small">No snapshot between ${esc(g.fromDate ? fmt.date(g.fromDate) : fmt.dateTime(g.from))} and ${esc(g.toDate ? fmt.date(g.toDate) : fmt.dateTime(g.to))} (${esc(Math.round((g.to - g.from) / DAY))} days). Sprint and assignee changes in that stretch are reconstructed, not observed.</li>`).join("")}</ul></div>` : ""}
          ${m && m.quality.legacy ? `<div class="notice" style="margin-top:10px"><b>History precision:</b> <span class="small">this data was written by the previous sync, which dated each Sprint change to the day it was noticed. Push the updated <code>sync/</code> folder, <code>data/snapshot_times.json</code> and workflow, then run the sync once.</span></div>` : ""}
          ${m && !m.quality.legacy && !m.quality.exactAssignees ? `<div class="notice" style="margin-top:10px"><b>Assignee history:</b> <span class="small">from daily snapshots (the exact assigned/unassigned events have not been fetched yet, or GitHub rejected the query — see warnings).</span></div>` : ""}
          ${(meta.warnings || []).length ? `<div class="notice" style="margin-top:10px"><b>Warnings from the last run</b><ul style="margin:6px 0 0 18px">${meta.warnings.map((w) => `<li class="small">${esc(w)}</li>`).join("")}</ul></div>` : ""}`
          : `<div class="notice">No <code>data/latest.json</code> yet. Run the sync once from the Actions tab (or the button below); the first run backfills from ${esc(state.settings.quad_start)}.</div>`}
          <div class="row" style="margin-top:12px">
            <button class="btn primary" id="runSyncBtn" ${state.demo ? "disabled" : ""}>Run sync now</button>
            <button class="btn" id="runFullBtn" ${state.demo ? "disabled" : ""}>Full re-sync</button>
            ${state.demo ? `<span class="faint small">disabled in demo mode</span>` : `<a class="small" href="${esc(actionsUrl)}" target="_blank" rel="noopener">Workflow runs ↗</a>`}
            <span id="runStatus" class="small muted"></span>
          </div>
          <p class="faint small" style="margin:10px 0 0">The workflow runs every day at 10:00 UTC. Nothing to do unless this panel goes stale.</p>
        </div>
        <div class="card">
          <h2>Connection</h2>
          <div class="field"><label>Repository</label><input type="text" id="cfgRepo" value="${esc(state.cfg.repo)}" ${state.demo ? "disabled" : ""}></div>
          <div class="field"><label>Branch</label><input type="text" id="cfgBranch" value="${esc(state.cfg.branch)}" placeholder="auto (default branch)" ${state.demo ? "disabled" : ""}></div>
          <div class="field"><label>Token (stored only in this browser)</label><input type="password" id="cfgToken" value="${esc(state.cfg.token)}" ${state.demo ? "disabled" : ""}></div>
          <div class="row"><button class="btn" id="cfgSave" ${state.demo ? "disabled" : ""}>Save &amp; reload</button><button class="btn danger" id="cfgClear">Sign out</button>${state.demo ? `<a class="small" href="index.html">Leave demo mode</a>` : ""}</div>
        </div>
      </div>
      <div class="card" style="margin-top:14px">
        <div class="row spread"><h2>Roster</h2><div class="row"><button class="btn small" id="addPersonBtn">+ Add person</button><button class="btn primary small" id="saveRosterBtn" ${state.demo ? "disabled" : ""}>Save roster to repo</button></div></div>
        <div class="tbl-wrap" style="max-height:none"><table class="roster-table"><thead><tr><th>Name</th><th>GitHub handle</th><th>On team since</th><th>Sprint team</th><th>Active</th><th>Notes</th><th></th></tr></thead><tbody id="rosterBody"></tbody></table></div>
        ${unrostered.length ? `<div class="section-title">Seen in the data but not on the roster</div><div class="chips pills" id="unrostered">${unrostered.map((u) => `<button class="chip" data-login="${esc(u.login)}" title="${esc(u.items)} items, ${esc(u.prs)} PRs">+ ${esc(u.login)} <span class="faint">(${esc(u.items)}i · ${esc(u.prs)}pr)</span></button>`).join("")}</div>` : ""}
        <p class="faint small" style="margin:10px 0 0">Metrics before a person's start date are shown as "—". Removing someone deletes their row only; the synced data keeps everyone, so adding them back restores history. People assigned together on one item are both credited.</p>
      </div>
      <div class="card" style="margin-top:14px">
        <div class="row spread"><h2>Flag thresholds</h2><button class="btn primary small" id="saveSettingsBtn" ${state.demo ? "disabled" : ""}>Save settings to repo</button></div>
        <div class="thresholds">${thresholds.map(([k, label]) => `<div class="field"><label>${esc(label)}</label><input type="number" step="any" data-flag="${esc(k)}" value="${esc(F[k] == null ? "" : F[k])}"></div>`).join("")}</div>
        <p class="faint small" style="margin:10px 0 0">Edits apply immediately in this view; saving writes <code>config/settings.json</code> so they persist and the next sync picks them up.</p>
      </div>
      <div class="card" style="margin-top:14px">
        <details><summary>How the numbers are defined</summary>
          <ul class="defs">
            <li><b>Days</b> are calendar days in <code>${esc(m ? m.timezone : (state.settings.timezone || "America/New_York"))}</code> (<code>timezone</code> in settings). A sprint runs from 00:00 on its first day to the end of its last day; every date on the page is shown in the same zone.</li>
            <li><b>Completed</b>: Status became Done (timed by GitHub's own timestamp on the Status value), or the issue was closed as completed, or the PR was merged — credited to the sprint in which that happened, in full to everyone assigned at that moment (or first seen on it by the next sync, or added within two days). Being added to finished work later than that earns no credit. Issues closed as <i>not planned</i> or <i>duplicate</i>, PRs closed unmerged, and items in an ignored status are <b>dropped</b>, never completed, even though the board flips their Status to Done.</li>
            <li><b>Planned</b> (for a person): items that were in the sprint <i>and assigned to them</i> at the end of the sprint's first day (after the board's 1 am rollover job and sprint planning) or at the end of the sprint; plus anything they completed during the sprint while it was in the sprint. "From day 1" vs "picked up later" says which. An item someone was assigned only after the sprint ended is not part of their plan for it.</li>
            <li><b>Outcome</b> of every planned item, exactly one of: <b>finished</b> (done by sprint end), <b>not finished</b> (still theirs, not done), <b>dropped</b>, <b>handed off</b> (theirs on day 1, someone else's by the end), or <b>still open</b> while the sprint is running. Planned = the sum of these. <b>Carried over</b> = not finished and now in a later sprint.</li>
            <li><b>Planned work finished</b> = finished ÷ (finished + not finished [+ still open]). This replaces "Done in planned sprint", which divided by completed items and so read 100% whenever nothing unplanned was finished.</li>
            <li><b>Against the plan</b> (completed items): <i>planned</i> (in this sprint's plan), <i>late</i> (its Sprint field still pointed at an earlier sprint), <i>early</i> (planned for a later sprint), <i>unplanned</i> (no sprint). Completed = the sum of these.</li>
            <li><b>Sprint and assignee history</b>: GitHub keeps no history of the Sprint field, but stamps each value with the time it was set. Every sync stores that stamp, so a move is dated exactly. Assignments come from the issue's assigned/unassigned events when available, otherwise from the daily snapshots, where a change is only known to lie between two syncs.</li>
            <li><b>~</b> means not fully observed: the sprint includes days no sync was watching (before the first snapshot, or a missed stretch), or a row was reconstructed (from GitHub's stamps and the rollover job), or a change fell between two syncs either side of a sprint boundary and the item could not be placed. A number without ~ is backed by direct observation.</li>
            <li><b>Cycle time</b>: first Status → In Progress to completion, counting working days only (Monday–Friday in the dashboard's time zone, minus <code>holidays</code> in settings). Items that never passed through In Progress have none and are left out of the median (the card says how many were included).</li>
            <li><b>Reviews given</b>: reviews submitted on PRs they did not author, each submission counted. <b>Review turnaround</b>: from a request addressed to them personally until their first review after it, counting working days only; one sample per answered request. Team requests can't be attributed. PRs opened by bots (renovate, github-actions, dependabot) are left out of turnaround and of "waiting on their review" — their requests are automatic — but a review given on one still counts.</li>
            <li><b>Average</b> (People view): every ended sprint the person was on the team for from its first day, taken together. The sprint in progress, and a sprint they joined part-way through, are shown but not averaged. "Per sprint" cards are the total divided by the number of sprints; <b>Planned work finished</b> is pooled (total finished ÷ total finished + not finished), not an average of percentages; cycle time and review turnaround are medians over every item and every answered request. The sprint-by-sprint table under the cards shows what went in.</li>
            <li><b>Average engineer</b> (first entry in the person picker): not a person but the mean of the engineers on the roster, to read the people against. For one sprint it is the mean of those who were on the team from that sprint's first day; someone who joined later is listed beside it but is not part of it. Counts are means of what each person's own page shows, so a shared item counts for each assignee; planned work finished is pooled; cycle time and turnaround are medians over all of those engineers' items and answered requests. Under <b>Average</b> it is the mean of the ended sprints' baselines. The table lists each engineer with ▲ or ▼ for the side of the baseline they are on; green and amber mark the better and worse side, and Planned is neither.</li>
            <li><b>Carry-over from …</b> (in the "Theirs since" column): one badge for each earlier sprint the ticket was carried out of, meaning it was in that sprint's plan and still not done when that sprint ended. Amber when it was this person's unfinished item in that sprint; grey when the ticket was carried over but belonged to someone else then. A ~ in the badge means that sprint's part of the history is reconstructed.</li>
            <li><b>Team totals</b> count each item once. Per-person numbers credit every assignee in full, so they add up to more than the team total when work is shared.</li>
            <li><b>Quiet</b>: no PRs opened/merged, reviews submitted, or status changes on their items in the last N working days (as of the last sync). Comments and commits are not synced, so a quiet flag is a prompt to look, not a verdict.</li>
            <li><b>Not included</b>, by design: commit counts, lines of code, PRs in repositories that are not in settings, work outside the project board${(state.settings.projects || []).length === 1 ? ` (HHS Project ${esc(state.settings.projects[0].number)})` : "s listed in settings"}.</li>
          </ul>
        </details>
      </div>`;
    renderRosterRows();
    $("#addPersonBtn").addEventListener("click", () => { state.roster.people.push({ name: "", login: "", since: new Date().toISOString().slice(0, 10), team: "", active: true, notes: "" }); state.dirtyRoster = true; renderRosterRows(); });
    $("#saveRosterBtn").addEventListener("click", saveRoster);
    $("#saveSettingsBtn").addEventListener("click", saveSettings);
    $$("#unrostered .chip").forEach((b) => b.addEventListener("click", () => { state.roster.people.push({ name: b.dataset.login, login: b.dataset.login, since: state.settings.quad_start, team: "", active: true, notes: "" }); state.dirtyRoster = true; recomputeFromRoster(); renderAdmin(); }));
    $$("[data-flag]").forEach((inp) => inp.addEventListener("change", () => { const v = parseFloat(inp.value); if (!isNaN(v)) { state.settings.flags[inp.dataset.flag] = v; compute(); } }));
    $("#runSyncBtn").addEventListener("click", () => runSync(false));
    $("#runFullBtn").addEventListener("click", () => runSync(true));
    $("#cfgSave").addEventListener("click", () => { state.cfg.repo = $("#cfgRepo").value.trim(); state.cfg.branch = $("#cfgBranch").value.trim(); state.cfg.token = $("#cfgToken").value.trim(); saveCfg(); location.reload(); });
    $("#cfgClear").addEventListener("click", () => { try { localStorage.removeItem(LS_KEY); } catch (e) { /* ignore */ } location.href = location.pathname; });
  }
  function renderRosterRows() {
    const body = $("#rosterBody");
    body.innerHTML = state.roster.people.map((p, i) => `<tr>
      <td><input type="text" data-i="${i}" data-k="name" value="${esc(p.name)}" placeholder="Full name"></td>
      <td><input type="text" data-i="${i}" data-k="login" value="${esc(p.login)}" placeholder="github-handle" class="mono"></td>
      <td><input type="date" data-i="${i}" data-k="since" value="${esc(p.since || "")}"></td>
      <td><select data-i="${i}" data-k="team"><option value="">— none —</option>${state.settings.sprint_teams.map((t) => `<option value="${esc(t)}" ${p.team === t ? "selected" : ""}>${esc(t)}</option>`).join("")}${p.team && !state.settings.sprint_teams.includes(p.team) ? `<option value="${esc(p.team)}" selected>${esc(p.team)} (unknown)</option>` : ""}</select></td>
      <td><input type="checkbox" data-i="${i}" data-k="active" ${p.active !== false ? "checked" : ""}></td>
      <td><input type="text" data-i="${i}" data-k="notes" value="${esc(p.notes || "")}" placeholder="optional"></td>
      <td><button class="btn small danger" data-remove="${i}">Remove</button></td></tr>`).join("");
    $$("input, select", body).forEach((inp) => inp.addEventListener("change", () => {
      const p = state.roster.people[+inp.dataset.i];
      p[inp.dataset.k] = inp.type === "checkbox" ? inp.checked : inp.value.trim();
      state.dirtyRoster = true;
      recomputeFromRoster();
    }));
    $$("[data-remove]", body).forEach((b) => b.addEventListener("click", () => { state.roster.people.splice(+b.dataset.remove, 1); state.dirtyRoster = true; recomputeFromRoster(); renderAdmin(); }));
  }
  function recomputeFromRoster() { compute(); renderTopbar(); }
  async function saveRoster() {
    const bad = state.roster.people.find((p) => !p.login || !/^[A-Za-z0-9-]+$/.test(p.login));
    if (bad) return toast("Every person needs a valid GitHub handle.");
    const seen = new Set();
    for (const p of state.roster.people) { const k = p.login.toLowerCase(); if (seen.has(k)) return toast(`Duplicate handle: ${p.login}`); seen.add(k); }
    try {
      await putJson("config/roster.json", state.roster, "roster", "roster: update from dashboard");
      state.dirtyRoster = false;
      toast("Roster saved.");
    } catch (e) { toast(`Save failed: ${e.message}`, 5000); }
  }
  async function saveSettings() {
    try {
      await putJson("config/settings.json", state.settings, "settings", "settings: update thresholds from dashboard");
      toast("Settings saved.");
    } catch (e) { toast(`Save failed: ${e.message}`, 5000); }
  }
  async function runSync(full) {
    const status = $("#runStatus");
    try {
      status.textContent = "Starting…";
      await dispatchSync(full);
      const startedAt = Date.now();
      status.textContent = "Queued. Watching for completion…";
      const poll = async () => {
        const runs = await latestRuns();
        const run = runs.find((r) => Date.parse(r.created_at) >= startedAt - 60000);
        if (!run) { status.textContent = "Queued…"; return setTimeout(poll, 10000); }
        if (run.status !== "completed") { status.innerHTML = `${esc(run.status)}… <a href="${esc(run.html_url)}" target="_blank" rel="noopener">view</a>`; return setTimeout(poll, 15000); }
        if (run.conclusion === "success") { status.textContent = "Done. Reloading data…"; await loadLive(); compute(); render(); toast("Data refreshed."); }
        else status.innerHTML = `Run ${esc(run.conclusion)} — <a href="${esc(run.html_url)}" target="_blank" rel="noopener">see the log</a>`;
      };
      setTimeout(poll, 8000);
    } catch (e) {
      status.textContent = "";
      toast(`Could not start the workflow: ${e.message}`, 6000);
    }
  }

  window.addEventListener("beforeunload", (e) => { if (state.dirtyRoster && !state.demo) { e.preventDefault(); e.returnValue = ""; } });
  boot();
})();
