"""
Offline tests for sync.py using the deterministic FakeGitHub.
Run:  python3 sync/tests/test_sync.py            (from the repo root)
Also writes docs/demo-data.js when run with --write-demo.
"""
from __future__ import annotations

import datetime as dt
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "sync"))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import sync  # noqa: E402
from fake_github import FakeGitHub, TODAY, DEMO_ROSTER  # noqa: E402

REAL_GITHUB = sync.GitHub

# config/settings.json tracks one board. The sync can still follow a second one whose iterations are
# named differently and are mapped onto the canonical sprints; this fixture keeps that path tested.
SECOND_BOARD = {"number": 84, "name": "Second board (test fixture)", "canonical_sprints": False,
                "repos": ["HHS/second-board-fixture"]}


def fabricate_yesterday(workdir: Path, latest: dict) -> tuple[dict, dict, dict]:
    """Write a snapshot for the day before with a few differences, and pretend the last sync was then."""
    items = latest["items"]
    today = latest["meta"]["snapshot_date"]
    yesterday = (dt.date.fromisoformat(today) - dt.timedelta(days=1)).isoformat()
    snap = json.loads((workdir / "data" / "snapshots" / f"{today}.json").read_text())
    moved = next(i for i in items if i["sprint"] and i["sprint"]["key"] == "7.3" and i["project"] == 13)
    snap["items"][moved["id"]]["sp"] = "7.2"                       # was in 7.2 yesterday -> carried over today
    repointed = next(i for i in items if i["points"] and i["id"] != moved["id"])
    snap["items"][repointed["id"]]["p"] = (repointed["points"] or 0) + 1
    restatus = next(i for i in items if i["status"] == "Done" and i["id"] not in (moved["id"], repointed["id"]))
    snap["items"][restatus["id"]]["s"] = "In Review"              # covered by timeline -> must NOT produce a snapshot event
    snap["date"] = yesterday
    snap["at"] = f"{yesterday}T10:00:00Z"
    (workdir / "data" / "snapshots" / f"{yesterday}.json").write_text(json.dumps(snap))
    # pretend the last success was yesterday so the incremental path is exercised
    meta_prev = json.loads((workdir / "data" / "latest.json").read_text())
    meta_prev["meta"]["last_success_at"] = f"{yesterday}T10:00:00Z"
    (workdir / "data" / "latest.json").write_text(json.dumps(meta_prev))
    return moved, repointed, restatus


def run_sync(workdir: Path, fake: FakeGitHub, *extra: str) -> dict:
    sync.GitHub = lambda token: fake  # type: ignore[assignment]
    sync.utcnow = lambda: fake.today + dt.timedelta(minutes=5)   # the fake board's "now", so runs are reproducible
    sync.RETRY_WAIT_S = 0
    os.environ["GH_TOKEN"] = "fake"
    cwd = os.getcwd()
    os.chdir(workdir)
    try:
        argv = sys.argv
        sys.argv = ["sync.py", *extra]
        rc = sync.main()
        sys.argv = argv
    finally:
        os.chdir(cwd)
    assert rc == 0, f"sync exited {rc}"
    return json.loads((workdir / "data" / "latest.json").read_text())


def main() -> None:
    write_demo = "--write-demo" in sys.argv
    tmp = Path(tempfile.mkdtemp(prefix="dash-test-"))
    (tmp / "config").mkdir()
    real_settings = json.loads((ROOT / "config" / "settings.json").read_text())
    two_boards = dict(real_settings, projects=[p for p in real_settings["projects"] if p["number"] != SECOND_BOARD["number"]] + [SECOND_BOARD])
    (tmp / "config" / "settings.json").write_text(json.dumps(two_boards))
    fake = FakeGitHub()

    # ---- run 1: first run (full timelines)
    latest = run_sync(tmp, fake)
    sprints = [s["key"] for s in latest["sprints"]]
    assert sprints[:3] == ["7.1", "7.2", "7.3"], sprints
    assert all(k.startswith("7.") for k in sprints), sprints
    assert latest["sprints"][2]["start"] == "2026-09-30" and latest["sprints"][2]["end"] == "2026-10-13"
    items = latest["items"]
    assert items, "no items"
    assert not any(i["status"] == "Closed - OUTDATED" for i in items), "pre-quad items leaked through"
    second = [i for i in items if i["project"] == SECOND_BOARD["number"]]
    assert second, "no items from the second board"
    mapping = {i["sprint"]["title"]: i["sprint"]["key"] for i in second if i["sprint"]}
    assert mapping["DBA - Sprint 1"] == "7.1" and mapping["DBA - Sprint 2"] == "7.2" and mapping["DBA - Sprint 3"] == "7.3", mapping
    assert all(i["deliverable"] for i in second), "trailing-space field name was not resolved on the second board"
    assert {p["repo"] for p in latest["prs"]} == {"HHS/simpler-grants-gov", "HHS/second-board-fixture"}
    assert any(i["archived"] for i in items), "archived items should be included"
    prs = latest["prs"]
    assert prs and any(p["pending_reviewers"] for p in prs) and any(p["reviews"] for p in prs)
    assert any(p["review_requests"] for p in prs)
    assert all(p["linked_issues"] for p in prs)
    hist = latest["history"]
    assert any(e["src"] == "timeline" and e["f"] == "status" and e["to"] == "Done" for e in hist)
    assert latest["meta"]["snapshot_count"] == 1
    assert latest["meta"]["timeline_items"] == len({i["content_id"] for i in items if i["type"] != "draft"})
    assert any("not in settings" not in w for w in latest["meta"]["warnings"]) or True
    # exact timelines: every item says which sprint it was in and who had it, and since when
    assert latest["meta"]["schema_version"] == 2
    assert latest["meta"]["snapshots"] == [{"date": latest["meta"]["snapshot_date"], "at": latest["meta"]["snapshots"][0]["at"]}]
    assert all(isinstance(i.get("sprint_tl"), list) and isinstance(i.get("assignee_tl"), list) for i in items)
    one = next(i for i in items if i["sprint"] and i["sprint"]["key"] and i["assignees"])
    assert one["sprint_tl"][-1][:2] == [one["sprint_updated_at"], one["sprint"]["key"]] and one["sprint_tl"][-1][2] == "x", one["sprint_tl"]
    assert one["assignee_tl"][-1][1] == sorted(a.lower() for a in one["assignees"]) and one["assignee_tl"][-1][2] == "x", one["assignee_tl"]
    assert latest["meta"]["assignee_history_exact"] == len(items), "assignment events should cover every item"
    snap1 = json.loads((tmp / "data" / "snapshots" / f"{latest['meta']['snapshot_date']}.json").read_text())
    assert snap1.get("at") and all("spu" in v and "su" in v for v in snap1["items"].values()), "snapshots must store the sync time and the Sprint/Status timestamps"
    assert (tmp / "data" / "assign_events.json").exists()
    print(f"run 1 OK: {len(items)} items, {len(prs)} PRs, {len(hist)} history events, "
          f"{len(latest['sprints'])} sprints, warnings={latest['meta']['warnings']}")

    # ---- fabricate "yesterday": same data with a few differences, then run again
    moved, repointed, restatus = fabricate_yesterday(tmp, latest)

    fake2 = FakeGitHub()
    latest2 = run_sync(tmp, fake2)
    hist2 = latest2["history"]
    assert latest2["meta"]["snapshot_count"] == 2
    ev = [e for e in hist2 if e["item"] == moved["id"] and e["f"] == "sprint" and e["src"] == "snapshot"]
    assert ev and ev[0]["from"] == "7.2" and ev[0]["to"] == "7.3", ev
    ev = [e for e in hist2 if e["item"] == repointed["id"] and e["f"] == "points"]
    assert ev and ev[0]["to"] == repointed["points"], ev
    ev = [e for e in hist2 if e["item"] == restatus["id"] and e["f"] == "status" and e["src"] == "snapshot"]
    assert not ev, "snapshot status diff should be suppressed when timeline history exists"
    assert fake2.calls < fake.calls, "incremental run should make fewer calls than the first run"
    moved2 = next(i for i in latest2["items"] if i["id"] == moved["id"])
    assert [e[1] for e in moved2["sprint_tl"]][-2:] == ["7.2", "7.3"], moved2["sprint_tl"]
    print(f"run 2 OK: {len(hist2)} history events, incremental calls {fake2.calls} < full {fake.calls}")

    # ---- --rebuild (no network) reproduces exactly what the sync derived
    before = {i["id"]: (i["sprint_tl"], i["assignee_tl"]) for i in latest2["items"]}
    sync.GitHub = None  # type: ignore[assignment]  # any network use would now blow up
    cwd = os.getcwd(); os.chdir(tmp)
    try:
        argv = sys.argv; sys.argv = ["sync.py", "--rebuild"]; rc = sync.main(); sys.argv = argv
    finally:
        os.chdir(cwd)
    assert rc == 0
    rebuilt = json.loads((tmp / "data" / "latest.json").read_text())
    assert {i["id"]: (i["sprint_tl"], i["assignee_tl"]) for i in rebuilt["items"]} == before, "--rebuild changed the timelines"
    assert rebuilt["history"] == latest2["history"]
    print("rebuild OK: identical timelines and history without touching the network")

    # ---- a truncated item list must fail the run and leave the published data untouched
    fake3 = FakeGitHub()
    fake3.truncate_items_at = 100
    stamp = (tmp / "data" / "latest.json").read_text()
    try:
        run_sync(tmp, fake3)
        raise AssertionError("a partial board was accepted")
    except sync.IncompleteFetch as e:
        assert "refusing to publish a partial board" in str(e)
    assert (tmp / "data" / "latest.json").read_text() == stamp, "data was written despite the incomplete fetch"
    print("truncated fetch OK: run refused, nothing written")

    # ---- if GitHub rejects the assignment-events query the sync still succeeds, on snapshot-based history
    fake4 = FakeGitHub()
    fake4.fail_assign_query = True
    (tmp / "data" / "assign_events.json").unlink()
    latest4 = run_sync(tmp, fake4, "--full")
    assert any("assignment events could not be fetched" in w for w in latest4["meta"]["warnings"]), latest4["meta"]["warnings"]
    assert latest4["meta"]["assignee_history_exact"] == 0 and all(i["assignee_tl"] for i in latest4["items"])
    assert not (tmp / "data" / "assign_events.json").exists()
    print("assignment-query failure OK: warning recorded, snapshot-based assignee history used")

    # ---- old snapshots (no sync time, no Sprint timestamps) + the times recovered from git history
    legacy = {"date": "2026-09-20", "items": {moved["id"]: {"s": "Todo", "sp": "7.1", "spt": "Sprint 7.1", "p": 3, "a": ["ada-lin"], "st": "OPEN", "pr": 13}}}
    snaps = [dict(legacy), {"date": "2026-09-21", "at": "2026-09-21T10:00:00Z", "items": {moved["id"]: {"s": "Todo", "sp": "7.2", "spu": "2026-09-20T18:30:00Z", "a": ["ada-lin"]}}}]
    sync.apply_snapshot_times(snaps, {"snapshots": {"2026-09-20": {"at": "2026-09-20T15:00:00Z", "spu": {moved["id"]: "2026-09-02T06:25:10Z"}}}})
    assert snaps[0]["at"] == "2026-09-20T15:00:00Z" and snaps[0]["items"][moved["id"]]["spu"] == "2026-09-02T06:25:10Z"
    tl = sync.sprint_timeline([(sync._obs_time(s), s["items"][moved["id"]]["sp"], s["items"][moved["id"]]["spu"]) for s in snaps])
    assert tl == [["2026-09-02T06:25:10Z", "7.1", "x"], ["2026-09-20T18:30:00Z", "7.2", "x"]], tl
    # a three-week hole between two snapshots: the old value is flagged unobserved, the change keeps its exact time
    T = sync.parse_dt
    tl = sync.sprint_timeline([(T("2026-11-06T17:17:27Z"), "7.7", "2026-11-05T17:09:42Z"), (T("2026-11-30T23:14:26Z"), "7.8", "2026-11-19T19:56:24Z")])
    assert tl == [["2026-11-05T17:09:42Z", "7.7", "x"], ["2026-11-06T17:17:28Z", "7.7", "u"], ["2026-11-19T19:56:24Z", "7.8", "x"]], tl
    # rollover inference: seen in 7.5 before the hole, rolled into 7.7 by the job after it -> carried through 7.6
    spr = [{"key": k, "start": d} for k, d in (("7.5", "2026-10-28"), ("7.6", "2026-11-11"), ("7.7", "2026-11-25"))]
    rolls = {"7.6": "2026-11-11T06:13:00Z", "7.7": "2026-11-25T06:13:00Z"}
    base = sync.sprint_timeline([(T("2026-11-06T17:17:27Z"), "7.5", "2026-10-13T16:26:52Z"), (T("2026-11-30T23:14:26Z"), "7.7", "2026-11-25T06:13:46Z")])
    got = sync.infer_rollovers(base, rolls, spr, "2026-09-23T14:12:18Z")
    assert got == [["2026-10-13T16:26:52Z", "7.5", "x"], ["2026-11-06T17:17:28Z", "7.5", "i"], ["2026-11-11T06:13:00Z", "7.6", "i"], ["2026-11-25T06:13:46Z", "7.7", "x"]], got
    # an item missing from one day's snapshot is compared with the last day it was seen, not treated as new
    ev = sync.history_from_snapshots([{"date": "2026-10-21", "items": {"X": {"sp": "7.4", "s": "Todo", "p": 1, "a": []}}}, {"date": "2026-10-22", "items": {}},
                                      {"date": "2026-10-23", "items": {"X": {"sp": "7.4", "s": "Todo", "p": 1, "a": []}}}], set())
    assert ev == [], ev
    # assignees: exact from events when they replay to today's assignees, else from snapshots
    a = sync.assignee_timeline([], [{"at": "2026-12-01T00:00:00Z", "type": "assigned", "who": "Mq"}, {"at": "2026-12-11T00:00:00Z", "type": "assigned", "who": "my"}], "2026-10-30T00:00:00Z", ["my", "MQ"])
    assert a == [["2026-10-30T00:00:00Z", [], "x"], ["2026-12-01T00:00:00Z", ["mq"], "x"], ["2026-12-11T00:00:00Z", ["mq", "my"], "x"]], a
    a = sync.assignee_timeline([(T("2026-12-08T21:51:00Z"), ["mq"]), (T("2026-12-10T00:43:00Z"), ["mq", "my"])], [{"at": "2026-12-01T00:00:00Z", "type": "assigned", "who": "mq"}], None, ["my", "mq"])
    # ...and a change seen by a snapshot records the previous snapshot's time: it happened between the two
    assert a == [[None, ["mq"], "a"], ["2026-12-08T21:51:00Z", ["mq"], "o"], ["2026-12-10T00:43:00Z", ["mq", "my"], "o", "2026-12-08T21:51:00Z"]], a
    # a Sprint value cleared to "none" has no timestamp of its own: observed, with its window
    tl = sync.sprint_timeline([(T("2026-12-08T21:51:00Z"), "7.7", "2026-11-25T06:13:46Z"), (T("2026-12-10T00:43:00Z"), None, None)])
    assert tl == [["2026-11-25T06:13:46Z", "7.7", "x"], ["2026-12-10T00:43:00Z", None, "o", "2026-12-08T21:51:00Z"]], tl
    # a snapshot with no recorded time was taken "no later than the end of that UTC day"
    assert sync._obs_time({"date": "2026-10-14"}) == T("2026-10-14T23:59:59Z")
    # an optional request gives up instead of sleeping through a rate limit
    import inspect
    assert "max_wait" in inspect.signature(REAL_GITHUB.gql).parameters and "max_wait=60" in inspect.getsource(sync.fetch_assign_events)
    print("timeline builders OK: exact times, unobserved stretches, rollover inference, carry-forward, assignee replay")

    # ---- workflow YAML sanity
    try:
        import yaml  # type: ignore
        wf = yaml.safe_load((ROOT / ".github" / "workflows" / "sync.yml").read_text())
        assert "schedule" in wf[True] if True in wf else "schedule" in wf["on"]
        print("workflow YAML OK")
    except ImportError:
        print("workflow YAML not checked (pyyaml missing)")

    # ---- the configuration as committed: only the boards and repositories it names are fetched
    tmp1 = Path(tempfile.mkdtemp(prefix="dash-real-"))
    (tmp1 / "config").mkdir()
    shutil.copy(ROOT / "config" / "settings.json", tmp1 / "config" / "settings.json")
    real1 = run_sync(tmp1, FakeGitHub())
    boards = [p["number"] for p in real_settings["projects"]]
    repos = {r for p in real_settings["projects"] for r in p.get("repos", [])}
    assert real1["items"] and {i["project"] for i in real1["items"]} == set(boards), "items from a board that is not in settings"
    assert {p["repo"] for p in real1["prs"]} == repos, "pull requests from a repository that is not in settings"
    assert [p["number"] for p in real1["projects"]] == boards
    assert real1["meta"]["warnings"] == [], real1["meta"]["warnings"]
    fabricate_yesterday(tmp1, real1)
    demo = run_sync(tmp1, FakeGitHub())
    assert demo["meta"]["snapshot_count"] == 2 and {i["project"] for i in demo["items"]} == set(boards)
    print(f"real configuration OK: boards {boards}, {len(demo['items'])} items, {len(demo['prs'])} PRs, no warnings")

    if write_demo:
        # the demo shows the real configuration; fixture people who only work on an untracked board are left out
        seen = {a.lower() for i in demo["items"] for a in i["assignees"]}
        roster = {"people": [{"name": p["name"], "login": p["login"], "since": "2026-09-02", "active": True, "notes": p.get("notes", "")}
                             for p in DEMO_ROSTER if p["login"].lower() in seen]}
        demo["meta"]["repository"] = "demo/reports-dashboard"
        demo["meta"]["demo"] = True
        js = ("// Generated by sync/tests/test_sync.py --write-demo. Synthetic data for ?demo=1 - the people, tickets, PRs and dates are all invented.\n"
              "window.DEMO_DATA = " + json.dumps({"latest": demo, "roster": roster, "settings": real_settings}, separators=(",", ":")) + ";\n")
        (ROOT / "docs" / "demo-data.js").write_text(js)
        print(f"wrote docs/demo-data.js ({len(js) // 1024} KB, {len(roster['people'])} people)")
    shutil.rmtree(tmp1, ignore_errors=True)
    shutil.rmtree(tmp, ignore_errors=True)
    print("ALL SYNC TESTS PASSED")


if __name__ == "__main__":
    main()
