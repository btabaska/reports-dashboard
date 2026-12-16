#!/usr/bin/env python3
"""
One-time repair: recover the exact time of every past Sprint change from this repo's git history.

Snapshots written before the 2026-12 audit only recorded *which* sprint an item was in on each sync,
so a move could only be dated "some time before that sync" - and after the 24-day stretch with no
syncs (Nov 7-29) that meant "some time in the last three weeks". But every committed
data/latest.json also carried GitHub's own timestamp for each item's Sprint value
(sprint_updated_at). This script walks `git log -- data/latest.json`, reads those timestamps and the
sync time of every past run, and writes data/snapshot_times.json, which sync.py merges into the old
snapshots. Snapshots written by the current sync.py store the same information inline.

Run from the repo root (needs full history: `git fetch --unshallow` on a shallow clone):

    python3 sync/backfill_snapshot_times.py              # writes data/snapshot_times.json
    python3 sync/backfill_snapshot_times.py --if-needed  # same, but exits at once when every snapshot already has its times
    python3 sync/sync.py --rebuild                   # optional: apply it to data/latest.json right away

Safe to re-run; it rewrites the file from scratch each time. Standard library only.
"""
from __future__ import annotations

import datetime as dt
import json
import subprocess
import sys
from pathlib import Path

UTC = dt.timezone.utc


def git(*args: str) -> bytes:
    return subprocess.check_output(["git", *args], stderr=subprocess.DEVNULL)


def main() -> int:
    out_dir = Path("data")
    snap_dir = out_dir / "snapshots"
    if not snap_dir.is_dir():
        print("run from the repo root (data/snapshots not found)", file=sys.stderr)
        return 2
    if "--if-needed" in sys.argv:
        have = set()
        side = out_dir / "snapshot_times.json"
        if side.exists():
            try:
                have = set((json.loads(side.read_text()).get("snapshots") or {}).keys())
            except Exception:  # noqa: BLE001
                have = set()
        missing = [p.name for p in sorted(snap_dir.glob("*.json")) if p.stem not in have and '"at"' not in p.read_text()[:200]]
        if not missing:
            print("every snapshot already has exact times; nothing to do")
            return 0
        print(f"{len(missing)} snapshot(s) without exact times: {missing[:5]}{' ...' if len(missing) > 5 else ''}")
    try:
        shallow = git("rev-parse", "--is-shallow-repository").decode().strip() == "true"
    except Exception:  # noqa: BLE001
        print("not a git repository; nothing to recover", file=sys.stderr)
        return 2
    if shallow:
        print("shallow clone: run `git fetch --unshallow` first", file=sys.stderr)
        return 2
    commits = git("log", "--reverse", "--format=%H", "--", "data/latest.json").decode().split()
    per_date: dict[str, dict] = {}
    for h in commits:
        try:
            d = json.loads(git("show", f"{h}:data/latest.json"))
        except Exception:  # noqa: BLE001
            continue
        meta = d.get("meta") or {}
        date, gen = meta.get("snapshot_date"), meta.get("generated_at")
        if not date or not gen:
            continue
        started = dt.datetime.fromisoformat(gen.replace("Z", "+00:00")) - dt.timedelta(seconds=float(meta.get("duration_s") or 0))
        per_date[date] = {  # the last sync of a day is the one whose snapshot was kept
            "at": started.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ"),
            "spu": {it["id"]: (it.get("sprint_updated_at") if (it.get("sprint") or {}).get("key") else None) for it in d.get("items", [])},
            "sp": {it["id"]: (it.get("sprint") or {}).get("key") for it in d.get("items", [])},
        }
    out: dict[str, dict] = {}
    cur: dict[str, str | None] = {}
    checked = mismatched = skipped = 0
    for date in sorted(per_date):
        f = snap_dir / f"{date}.json"
        if not f.exists():
            skipped += 1
            continue
        snap = json.loads(f.read_text())
        e = per_date[date]
        # sanity: the commit we matched must describe the same board as the snapshot file
        for iid, v in snap["items"].items():
            checked += 1
            if e["sp"].get(iid, "?") != v.get("sp"):
                mismatched += 1
        delta = {iid: spu for iid, spu in e["spu"].items() if iid in snap["items"] and cur.get(iid, "?") != spu}
        cur.update(delta)
        out[date] = {"at": e["at"], "spu": delta}
    if checked and mismatched / checked > 0.001:
        print(f"refusing to write: {mismatched} of {checked} snapshot rows disagree with git history", file=sys.stderr)
        return 1
    (out_dir / "snapshot_times.json").write_text(json.dumps({
        "version": 1,
        "about": "Exact sync times and Sprint-value timestamps for snapshots written before they stored them inline. "
                 "Generated from git history by sync/backfill_snapshot_times.py; read by sync/sync.py.",
        "snapshots": out,
    }, separators=(",", ":")))
    facts = sum(len(v["spu"]) for v in out.values())
    print(f"wrote data/snapshot_times.json: {len(out)} snapshots, {facts} timestamps "
          f"({checked} rows checked against git history, {mismatched} mismatches, {skipped} dates without a snapshot file)")
    return 0


if __name__ == "__main__":
    sys.exit(main())
