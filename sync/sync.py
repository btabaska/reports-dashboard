#!/usr/bin/env python3
"""
Nightly sync for the Direct Reports Dashboard.

Pulls GitHub Projects (v2) items, pull requests, and issue status timelines for
the projects/repos in config/settings.json, then writes:

  data/snapshots/YYYY-MM-DD.json  compact daily snapshot (status / sprint / points / assignees per item,
                                  plus the exact time each Sprint/Status value was set and the sync time)
  data/snapshot_times.json        the same exact times for snapshots written before they were stored inline
                                  (generated once from git history by sync/backfill_snapshot_times.py)
  data/timeline_events.json       per-item status-change events from the issue timeline (authoritative)
  data/assign_events.json         per-item assigned/unassigned events from the issue timeline (authoritative)
  data/latest.json                everything the dashboard reads: sprints, items (each with its Sprint and
                                  assignee timeline), prs, history, meta

Only work from `quad_start` onward is kept. Standard library only (no pip).

Environment:
  GH_TOKEN   token that can read the org projects. A classic PAT with `read:project`
             is the safe choice; the repos are public so no repo scope is needed.

Usage:
  python sync/sync.py                 # incremental (timelines refreshed only for recently-updated issues)
  python sync/sync.py --full          # refetch every timeline (first run does this automatically)
  python sync/sync.py --dry-run       # fetch and report, write nothing
  python sync/sync.py --rebuild       # no network: re-derive history/timelines in data/latest.json from the
                                      # snapshots and timeline files already on disk (no GH_TOKEN needed)
"""
from __future__ import annotations

import argparse
import datetime as dt
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from collections import defaultdict
from pathlib import Path

API = "https://api.github.com/graphql"
UTC = dt.timezone.utc

# ----------------------------------------------------------------------------- helpers


def log(msg: str) -> None:
    print(f"[{dt.datetime.now(UTC).strftime('%H:%M:%S')}] {msg}", flush=True)


def parse_dt(s: str | None) -> dt.datetime | None:
    if not s:
        return None
    return dt.datetime.fromisoformat(s.replace("Z", "+00:00"))


def parse_date(s: str) -> dt.date:
    return dt.date.fromisoformat(s[:10])


def utcnow() -> dt.datetime:
    """The sync's clock (one place, so tests and the demo data can pin it)."""
    return dt.datetime.now(UTC)


RETRY_WAIT_S = 20   # pause before re-fetching a project whose item list came back short


class RateLimited(Exception):
    pass


class GitHub:
    """Tiny GraphQL client with retries and rate-limit awareness."""

    def __init__(self, token: str):
        self.token = token
        self.cost_used = 0
        self.remaining = None
        self.reset_at = None
        self.calls = 0

    def gql(self, query: str, variables: dict | None = None, *, allow_partial: bool = True,
            max_wait: int | None = None) -> dict:
        """max_wait: give up (raise) instead of sleeping longer than this many seconds on a rate limit -
        used for optional requests so they can never stall the run."""
        body = json.dumps({"query": query, "variables": variables or {}}).encode()
        last_err: Exception | None = None
        for attempt in range(6):
            req = urllib.request.Request(
                API,
                data=body,
                headers={
                    "Authorization": f"Bearer {self.token}",
                    "Content-Type": "application/json",
                    "User-Agent": "reports-dashboard-sync",
                    "GraphQL-Features": "sub_issues,issue_types",
                },
            )
            try:
                with urllib.request.urlopen(req, timeout=120) as resp:
                    payload = json.load(resp)
                self.calls += 1
                rl = (payload.get("data") or {}).get("rateLimit")
                if rl:
                    self.cost_used += rl.get("cost", 0)
                    self.remaining = rl.get("remaining")
                    self.reset_at = rl.get("resetAt")
                    if self.remaining is not None and self.remaining < 150 and max_wait is None:
                        self._sleep_until_reset()
                errors = payload.get("errors") or []
                if errors:
                    types = {e.get("type") for e in errors}
                    if "RATE_LIMITED" in types:
                        if max_wait is not None:
                            raise RuntimeError("rate limited (GraphQL RATE_LIMITED)")
                        self._sleep_until_reset()
                        continue
                    if payload.get("data") is None or not allow_partial:
                        raise RuntimeError(f"GraphQL errors: {json.dumps(errors)[:2000]}")
                    # Partial data (e.g. a FORBIDDEN node) - log once, keep going.
                    log(f"  warning: {len(errors)} GraphQL error(s), continuing with partial data: "
                        f"{errors[0].get('message', '')[:200]}")
                return payload["data"]
            except urllib.error.HTTPError as e:  # noqa: PERF203
                last_err = e
                if e.code in (401,):
                    raise RuntimeError("GitHub rejected the token (401). Check the GH_TOKEN secret.") from e
                if e.code in (403, 429):
                    reset = e.headers.get("x-ratelimit-reset")
                    retry_after = e.headers.get("retry-after")
                    if retry_after:
                        wait = int(retry_after)
                    elif reset:
                        wait = max(5, int(reset) - int(time.time()) + 5)
                    else:
                        wait = 60 * (attempt + 1)
                    if max_wait is not None and wait > max_wait:
                        raise RuntimeError(f"rate limited (HTTP {e.code}, retry in {wait}s)") from e
                    log(f"  HTTP {e.code}; sleeping {wait}s")
                    time.sleep(min(wait, 3600))
                    continue
                if e.code >= 500:
                    wait = 10 * (attempt + 1)
                    log(f"  HTTP {e.code}; retrying in {wait}s")
                    time.sleep(wait)
                    continue
                raise
            except (urllib.error.URLError, TimeoutError, ConnectionError) as e:
                last_err = e
                wait = 10 * (attempt + 1)
                log(f"  network error {e}; retrying in {wait}s")
                time.sleep(wait)
        raise RuntimeError(f"GraphQL request failed after retries: {last_err}")

    def _sleep_until_reset(self) -> None:
        reset = parse_dt(self.reset_at) if self.reset_at else None
        wait = 60
        if reset:
            wait = max(5, int((reset - dt.datetime.now(UTC)).total_seconds()) + 5)
        log(f"  rate limit low ({self.remaining}); sleeping {wait}s until reset")
        time.sleep(min(wait, 3700))


RATE = "rateLimit { cost remaining resetAt }"

# ----------------------------------------------------------------------------- queries

PROJECT_META_Q = """
query($org: String!, $number: Int!) {
  organization(login: $org) {
    projectV2(number: $number) {
      id title url closed
      fields(first: 60) {
        nodes {
          __typename
          ... on ProjectV2Field { id name dataType }
          ... on ProjectV2SingleSelectField { id name dataType options { id name } }
          ... on ProjectV2IterationField {
            id name dataType
            configuration {
              iterations { id title startDate duration }
              completedIterations { id title startDate duration }
            }
          }
        }
      }
    }
  }
  %s
}
""" % RATE


def build_items_query(field_aliases: dict[str, str]) -> str:
    """field_aliases: alias -> exact project field name (only fields that exist)."""
    parts = []
    for alias, name in field_aliases.items():
        safe = json.dumps(name)
        parts.append(
            f"""{alias}: fieldValueByName(name: {safe}) {{
              __typename
              ... on ProjectV2ItemFieldSingleSelectValue {{ name updatedAt }}
              ... on ProjectV2ItemFieldIterationValue {{ title startDate duration iterationId updatedAt }}
              ... on ProjectV2ItemFieldNumberValue {{ number updatedAt }}
              ... on ProjectV2ItemFieldDateValue {{ date updatedAt }}
              ... on ProjectV2ItemFieldTextValue {{ text updatedAt }}
            }}"""
        )
    fields_block = "\n".join(parts)
    return f"""
query($org: String!, $number: Int!, $cursor: String) {{
  organization(login: $org) {{
    projectV2(number: $number) {{
      items(first: 100, after: $cursor, archivedStates: [ARCHIVED, NOT_ARCHIVED]) {{
        pageInfo {{ hasNextPage endCursor }}
        totalCount
        nodes {{
          id type isArchived createdAt updatedAt
          {fields_block}
          content {{
            __typename
            ... on Issue {{
              id number title url state stateReason createdAt updatedAt closedAt
              repository {{ nameWithOwner }}
              assignees(first: 20) {{ nodes {{ login }} }}
              labels(first: 8) {{ nodes {{ name }} }}
              issueType {{ name }}
              milestone {{ title }}
              parent {{ number title }}
            }}
            ... on PullRequest {{
              id number title url prState: state isDraft createdAt updatedAt closedAt mergedAt
              repository {{ nameWithOwner }}
              author {{ login }}
              assignees(first: 20) {{ nodes {{ login }} }}
              labels(first: 8) {{ nodes {{ name }} }}
            }}
            ... on DraftIssue {{
              id title createdAt updatedAt
              assignees(first: 20) {{ nodes {{ login }} }}
            }}
          }}
        }}
      }}
    }}
  }}
  {RATE}
}}
"""


PRS_Q = """
query($owner: String!, $name: String!, $cursor: String) {
  repository(owner: $owner, name: $name) {
    pullRequests(first: 40, after: $cursor, orderBy: {field: UPDATED_AT, direction: DESC}) {
      pageInfo { hasNextPage endCursor }
      nodes {
        id number title url state isDraft createdAt updatedAt closedAt mergedAt
        baseRefName headRefName reviewDecision
        author { login }
        mergedBy { login }
        assignees(first: 6) { nodes { login } }
        labels(first: 8) { nodes { name } }
        closingIssuesReferences(first: 6) { nodes { number repository { nameWithOwner } } }
        reviewRequests(first: 10) {
          nodes { requestedReviewer { __typename ... on User { login } ... on Team { slug } } }
        }
        reviews(first: 100) {
          nodes { author { login } state submittedAt }
        }
        timelineItems(first: 100, itemTypes: [REVIEW_REQUESTED_EVENT, REVIEW_REQUEST_REMOVED_EVENT, READY_FOR_REVIEW_EVENT]) {
          nodes {
            __typename
            ... on ReviewRequestedEvent { createdAt requestedReviewer { __typename ... on User { login } ... on Team { slug } } }
            ... on ReviewRequestRemovedEvent { createdAt requestedReviewer { __typename ... on User { login } ... on Team { slug } } }
            ... on ReadyForReviewEvent { createdAt }
          }
        }
      }
    }
  }
  %s
}
""" % RATE


TIMELINE_Q = """
query($ids: [ID!]!) {
  nodes(ids: $ids) {
    __typename
    ... on Issue {
      id
      timelineItems(first: 80, itemTypes: [PROJECT_V2_ITEM_STATUS_CHANGED_EVENT, ADDED_TO_PROJECT_V2_EVENT, REMOVED_FROM_PROJECT_V2_EVENT]) {
        nodes {
          __typename
          ... on ProjectV2ItemStatusChangedEvent { createdAt status previousStatus project { number } }
          ... on AddedToProjectV2Event { createdAt project { number } }
          ... on RemovedFromProjectV2Event { createdAt project { number } }
        }
      }
    }
    ... on PullRequest {
      id
      timelineItems(first: 80, itemTypes: [PROJECT_V2_ITEM_STATUS_CHANGED_EVENT, ADDED_TO_PROJECT_V2_EVENT, REMOVED_FROM_PROJECT_V2_EVENT]) {
        nodes {
          __typename
          ... on ProjectV2ItemStatusChangedEvent { createdAt status previousStatus project { number } }
          ... on AddedToProjectV2Event { createdAt project { number } }
          ... on RemovedFromProjectV2Event { createdAt project { number } }
        }
      }
    }
  }
  %s
}
""" % RATE

ASSIGN_Q = """
query($ids: [ID!]!) {
  nodes(ids: $ids) {
    __typename
    ... on Issue {
      id
      timelineItems(first: 100, itemTypes: [ASSIGNED_EVENT, UNASSIGNED_EVENT]) {
        pageInfo { hasNextPage }
        nodes {
          __typename
          ... on AssignedEvent { createdAt assignee { __typename ... on User { login } ... on Bot { login } ... on Mannequin { login } } }
          ... on UnassignedEvent { createdAt assignee { __typename ... on User { login } ... on Bot { login } ... on Mannequin { login } } }
        }
      }
    }
    ... on PullRequest {
      id
      timelineItems(first: 100, itemTypes: [ASSIGNED_EVENT, UNASSIGNED_EVENT]) {
        pageInfo { hasNextPage }
        nodes {
          __typename
          ... on AssignedEvent { createdAt assignee { __typename ... on User { login } ... on Bot { login } ... on Mannequin { login } } }
          ... on UnassignedEvent { createdAt assignee { __typename ... on User { login } ... on Bot { login } ... on Mannequin { login } } }
        }
      }
    }
  }
  %s
}
""" % RATE

# ----------------------------------------------------------------------------- fetchers


def fetch_project_meta(gh: GitHub, org: str, number: int) -> dict:
    data = gh.gql(PROJECT_META_Q, {"org": org, "number": number}, allow_partial=False)
    proj = (data.get("organization") or {}).get("projectV2")
    if not proj:
        raise RuntimeError(f"Project {org}/{number} not found or token cannot read it "
                           f"(classic PAT needs the read:project scope).")
    return proj


def resolve_field_names(meta: dict, wanted: dict[str, str]) -> dict[str, str]:
    """Map alias -> exact field name present in the project (case/whitespace-insensitive)."""
    present = {}
    for f in meta["fields"]["nodes"]:
        name = f.get("name")
        if name:
            present[re.sub(r"\s+", " ", name).strip().casefold()] = name
    out = {}
    for alias, name in wanted.items():
        key = re.sub(r"\s+", " ", name).strip().casefold()
        if key in present:
            out[alias] = present[key]
    return out


class IncompleteFetch(RuntimeError):
    pass


def _fetch_project_items_once(gh: GitHub, org: str, number: int, q: str) -> tuple[list[dict], int | None, int]:
    """-> (readable items, totalCount, nodes received including ones the token cannot read)"""
    cursor = None
    items: list[dict] = []
    total = None
    page = 0
    received = 0
    while True:
        data = gh.gql(q, {"org": org, "number": number, "cursor": cursor})
        conn = data["organization"]["projectV2"]["items"]
        total = conn.get("totalCount", total)
        received += len(conn["nodes"] or [])
        nodes = [n for n in (conn["nodes"] or []) if n]
        items.extend(nodes)
        page += 1
        if page % 10 == 0 or not conn["pageInfo"]["hasNextPage"]:
            log(f"  project {number}: {len(items)}/{total} items (rate remaining {gh.remaining})")
        if not conn["pageInfo"]["hasNextPage"]:
            break
        cursor = conn["pageInfo"]["endCursor"]
    return items, total, received


def fetch_project_items(gh: GitHub, org: str, number: int, aliases: dict[str, str],
                        warnings: list[str] | None = None) -> list[dict]:
    """Every item of the project. The API reports totalCount; if pagination ends early (it did on
    2026-10-22: 1,500 of 7,750 items) the run must fail instead of publishing a partial board."""
    q = build_items_query(aliases)
    last = (0, None)
    for attempt in range(3):
        items, total, received = _fetch_project_items_once(gh, org, number, q)
        slack = 5   # items can be added or removed while we page
        if total is None or received >= total - slack:
            if received > len(items) and warnings is not None:
                warnings.append(f"project {number}: {received - len(items)} of {received} items came back unreadable "
                                f"(no access) and are not in the data")
            return items
        last = (received, total)
        log(f"  project {number}: got {received} of {total} items - incomplete, retrying ({attempt + 1}/3)")
        time.sleep(RETRY_WAIT_S * (attempt + 1))
    raise IncompleteFetch(f"project {number}: GitHub returned {last[0]} of {last[1]} items three times; "
                          f"refusing to publish a partial board (nothing was written)")


def fetch_prs(gh: GitHub, repo: str, since: dt.datetime, warnings: list[str] | None = None) -> list[dict]:
    owner, name = repo.split("/", 1)
    cursor = None
    prs: list[dict] = []
    while True:
        data = gh.gql(PRS_Q, {"owner": owner, "name": name, "cursor": cursor})
        repo_data = data.get("repository")
        if not repo_data:
            log(f"  warning: repository {repo} not readable; skipping")
            if warnings is not None:
                warnings.append(f"repository {repo} could not be read (renamed, private, or the token lacks access): "
                                f"its pull requests and reviews are missing from every count")
            break
        conn = repo_data["pullRequests"]
        stop = False
        for pr in conn["nodes"]:
            if not pr:
                continue
            if parse_dt(pr["updatedAt"]) < since:
                stop = True
                break
            prs.append(pr)
        if stop or not conn["pageInfo"]["hasNextPage"]:
            break
        cursor = conn["pageInfo"]["endCursor"]
    log(f"  {repo}: {len(prs)} PRs updated since {since.date()} (rate remaining {gh.remaining})")
    return prs


def fetch_timelines(gh: GitHub, content_ids: list[str]) -> dict[str, list[dict]]:
    """content node id -> list of project status events."""
    out: dict[str, list[dict]] = {}
    for i in range(0, len(content_ids), 40):
        batch = content_ids[i:i + 40]
        data = gh.gql(TIMELINE_Q, {"ids": batch})
        for node in data.get("nodes") or []:
            if not node or "timelineItems" not in node:
                continue
            events = []
            for ev in node["timelineItems"]["nodes"] or []:
                if not ev:
                    continue
                proj = (ev.get("project") or {}).get("number")
                events.append({
                    "type": ev["__typename"],
                    "at": ev["createdAt"],
                    "project": proj,
                    "status": ev.get("status"),
                    "previous": ev.get("previousStatus"),
                })
            out[node["id"]] = events
    log(f"  timelines: {len(out)} items fetched (rate remaining {gh.remaining})")
    return out


def fetch_assign_events(gh: GitHub, content_ids: list[str]) -> dict[str, list[dict]]:
    """content node id -> [{at, type: assigned|unassigned, who}] (exact, from the issue timeline)."""
    out: dict[str, list[dict]] = {}
    for i in range(0, len(content_ids), 40):
        batch = content_ids[i:i + 40]
        data = gh.gql(ASSIGN_Q, {"ids": batch}, max_wait=60)
        for node in data.get("nodes") or []:
            if not node or "timelineItems" not in node:
                continue
            ti = node["timelineItems"]
            if (ti.get("pageInfo") or {}).get("hasNextPage"):
                continue  # more than 100 assignment events: leave it to the snapshot-based history
            events = []
            for ev in ti.get("nodes") or []:
                who = ((ev or {}).get("assignee") or {}).get("login")
                if not ev or not who:
                    continue
                events.append({"at": ev["createdAt"], "who": who,
                               "type": "assigned" if ev["__typename"] == "AssignedEvent" else "unassigned"})
            out[node["id"]] = events
    log(f"  assignment events: {len(out)} items fetched (rate remaining {gh.remaining})")
    return out

# ----------------------------------------------------------------------------- normalization


def sprint_key(title: str, regex: re.Pattern) -> str | None:
    m = regex.search(title or "")
    return m.group(1) if m else None


def build_sprints(meta: dict, sprint_field: str, quad_start: dt.date, regex: re.Pattern) -> list[dict]:
    sprints = []
    for f in meta["fields"]["nodes"]:
        if f.get("name") != sprint_field or "configuration" not in f:
            continue
        cfg = f["configuration"]
        for it in cfg.get("iterations", []) + cfg.get("completedIterations", []):
            start = parse_date(it["startDate"])
            if start < quad_start:
                continue
            end = start + dt.timedelta(days=int(it["duration"]) - 1)
            sprints.append({
                "key": sprint_key(it["title"], regex) or it["title"],
                "title": it["title"],
                "start": start.isoformat(),
                "end": end.isoformat(),
                "days": int(it["duration"]),
                "iteration_id": it["id"],
            })
    sprints.sort(key=lambda s: s["start"])
    return sprints


def canonical_sprint_for(start: dt.date, duration: int, sprints: list[dict]) -> dict | None:
    """Map an arbitrary iteration onto the canonical sprint containing its midpoint."""
    mid = start + dt.timedelta(days=max(0, duration // 2))
    for s in sprints:
        if parse_date(s["start"]) <= mid <= parse_date(s["end"]):
            return s
    return None


def fv(node: dict | None, key: str):
    return node.get(key) if node else None


def normalize_item(raw: dict, project: int, sprints: list[dict], regex: re.Pattern, canonical: bool) -> dict | None:
    content = raw.get("content") or {}
    ctype = content.get("__typename")
    if raw.get("type") == "REDACTED" or not ctype:
        return None
    sprint_raw = raw.get("sprint")
    sprint = None
    if sprint_raw and sprint_raw.get("startDate"):
        start = parse_date(sprint_raw["startDate"])
        duration = int(sprint_raw.get("duration") or 14)
        if canonical:
            key = sprint_key(sprint_raw["title"], regex) or sprint_raw["title"]
            sprint = {"key": key, "title": sprint_raw["title"], "start": start.isoformat(),
                      "end": (start + dt.timedelta(days=duration - 1)).isoformat(), "native": True}
        else:
            canon = canonical_sprint_for(start, duration, sprints)
            sprint = {"key": canon["key"] if canon else None, "title": sprint_raw["title"],
                      "start": start.isoformat(),
                      "end": (start + dt.timedelta(days=duration - 1)).isoformat(), "native": False}
    assignees = [a["login"] for a in (content.get("assignees") or {}).get("nodes", []) if a]
    labels = [l["name"] for l in (content.get("labels") or {}).get("nodes", []) if l]
    item = {
        "id": raw["id"],
        "content_id": content.get("id"),
        "project": project,
        "type": {"Issue": "issue", "PullRequest": "pr", "DraftIssue": "draft"}.get(ctype, ctype.lower()),
        "archived": bool(raw.get("isArchived")),
        "number": content.get("number"),
        "repo": (content.get("repository") or {}).get("nameWithOwner"),
        "title": content.get("title"),
        "url": content.get("url"),
        "state": content.get("state") or content.get("prState"),
        "state_reason": content.get("stateReason"),
        "created_at": content.get("createdAt") or raw.get("createdAt"),
        "updated_at": max(filter(None, [content.get("updatedAt"), raw.get("updatedAt")])),
        "closed_at": content.get("closedAt"),
        "merged_at": content.get("mergedAt"),
        "author": (content.get("author") or {}).get("login"),
        "assignees": assignees,
        "labels": labels,
        "issue_type": (content.get("issueType") or {}).get("name"),
        "milestone": (content.get("milestone") or {}).get("title"),
        "parent": content.get("parent"),
        "status": fv(raw.get("status"), "name"),
        "status_updated_at": fv(raw.get("status"), "updatedAt"),
        "sprint": sprint,
        "sprint_updated_at": fv(sprint_raw, "updatedAt"),
        "points": fv(raw.get("points"), "number"),
        "track": fv(raw.get("track"), "name"),
        "workstream": fv(raw.get("workstream"), "name"),
        "priority": fv(raw.get("priority"), "name"),
        "deliverable": fv(raw.get("deliverable"), "name"),
        "actual_start": fv(raw.get("actual_start"), "date"),
        "actual_end": fv(raw.get("actual_end"), "date"),
    }
    return item


def in_window(item: dict, quad_start: dt.date, flight_statuses: set[str]) -> bool:
    qs = dt.datetime.combine(quad_start, dt.time.min, tzinfo=UTC)
    if item["sprint"] and item["sprint"].get("start") and parse_date(item["sprint"]["start"]) >= quad_start:
        return True
    for k in ("updated_at", "closed_at", "merged_at"):
        d = parse_dt(item.get(k))
        if d and d >= qs:
            return True
    if item.get("status") in flight_statuses and item.get("state") in ("OPEN", None):
        return True
    return False


def reviewer_id(node: dict | None) -> str | None:
    if not node:
        return None
    if node.get("__typename") == "User":
        return node.get("login")
    if node.get("__typename") == "Team":
        return f"team:{node.get('slug')}"
    return None


def normalize_pr(raw: dict, repo: str) -> dict:
    requested_events: list[dict] = []
    ready_at = None
    for ev in (raw.get("timelineItems") or {}).get("nodes") or []:
        if not ev:
            continue
        t = ev["__typename"]
        if t == "ReadyForReviewEvent":
            ready_at = ev["createdAt"]
        elif t == "ReviewRequestedEvent":
            rid = reviewer_id(ev.get("requestedReviewer"))
            if rid:
                requested_events.append({"reviewer": rid, "at": ev["createdAt"], "removed_at": None})
        elif t == "ReviewRequestRemovedEvent":
            rid = reviewer_id(ev.get("requestedReviewer"))
            for e in reversed(requested_events):
                if e["reviewer"] == rid and e["removed_at"] is None:
                    e["removed_at"] = ev["createdAt"]
                    break
    reviews = []
    for r in (raw.get("reviews") or {}).get("nodes") or []:
        if not r or not r.get("submittedAt"):
            continue
        reviews.append({"author": (r.get("author") or {}).get("login"), "state": r["state"], "at": r["submittedAt"]})
    return {
        "id": raw["id"],
        "repo": repo,
        "number": raw["number"],
        "title": raw["title"],
        "url": raw["url"],
        "state": raw["state"],
        "is_draft": bool(raw.get("isDraft")),
        "author": (raw.get("author") or {}).get("login"),
        "merged_by": (raw.get("mergedBy") or {}).get("login"),
        "created_at": raw["createdAt"],
        "updated_at": raw["updatedAt"],
        "closed_at": raw.get("closedAt"),
        "merged_at": raw.get("mergedAt"),
        "ready_for_review_at": ready_at,
        "base": raw.get("baseRefName"),
        "head": raw.get("headRefName"),
        "review_decision": raw.get("reviewDecision"),
        "assignees": [a["login"] for a in (raw.get("assignees") or {}).get("nodes", []) if a],
        "labels": [l["name"] for l in (raw.get("labels") or {}).get("nodes", []) if l],
        "linked_issues": [{"repo": (n.get("repository") or {}).get("nameWithOwner"), "number": n.get("number")}
                          for n in (raw.get("closingIssuesReferences") or {}).get("nodes", []) if n],
        "pending_reviewers": [rid for rid in (reviewer_id(n.get("requestedReviewer"))
                                              for n in (raw.get("reviewRequests") or {}).get("nodes", []) if n) if rid],
        "review_requests": requested_events,
        "reviews": reviews,
    }

# ----------------------------------------------------------------------------- snapshots & history

# Two observations of an item further apart than this leave a stretch nobody watched (a missed sync).
SNAP_GAP = dt.timedelta(hours=48)


def iso(d: dt.datetime) -> str:
    return d.astimezone(UTC).strftime("%Y-%m-%dT%H:%M:%SZ")


def snapshot_of(items: list[dict]) -> dict:
    snap = {}
    for it in items:
        snap[it["id"]] = {
            "s": it.get("status"),
            "sp": (it.get("sprint") or {}).get("key"),
            "spt": (it.get("sprint") or {}).get("title"),
            "p": it.get("points"),
            "a": sorted(it.get("assignees") or []),
            "st": it.get("state"),
            "pr": it.get("project"),
            # GitHub stamps every project field value with the moment it was last set. Keeping it lets
            # the history say exactly when an item changed sprint instead of "some time before this sync".
            "spu": it.get("sprint_updated_at"),
            "su": it.get("status_updated_at"),
        }
    return snap


def load_snapshots(snap_dir: Path, times_path: Path | None = None) -> list[dict]:
    """[{date, at, items}] oldest first. `at` is when the snapshot was taken (None for old files
    that never recorded it and are not covered by data/snapshot_times.json)."""
    out = []
    for p in sorted(snap_dir.glob("*.json")):
        try:
            d = json.loads(p.read_text())
            out.append({"date": d["date"], "at": d.get("at"), "items": d["items"]})
        except Exception as e:  # noqa: BLE001
            log(f"  warning: could not read snapshot {p.name}: {e}")
    out.sort(key=lambda s: s["date"])
    if times_path and times_path.exists():
        try:
            apply_snapshot_times(out, json.loads(times_path.read_text()))
        except Exception as e:  # noqa: BLE001
            log(f"  warning: could not apply {times_path.name}: {e}")
    return out


def apply_snapshot_times(snaps: list[dict], sidecar: dict) -> None:
    """Merge exact times recovered from git history into snapshots that were written without them.
    The sidecar is delta-encoded: each date lists only the items whose Sprint value was set at a
    different time than on the previous date."""
    cur: dict[str, str | None] = {}
    by_date = {s["date"]: s for s in snaps}
    entries = sidecar.get("snapshots") or {}
    for date in sorted(entries):
        e = entries[date]
        cur.update(e.get("spu") or {})
        snap = by_date.get(date)
        if not snap:
            continue
        if not snap.get("at"):
            snap["at"] = e.get("at")
        for iid, v in snap["items"].items():
            if "spu" not in v:
                v["spu"] = cur.get(iid) if v.get("sp") else None


def _obs_time(snap: dict) -> dt.datetime:
    if snap.get("at"):
        return parse_dt(snap["at"])
    # Legacy snapshot with no recorded time: all we know is the UTC date it was taken on. Use the end of
    # that day - "no later than" - so nothing is claimed to have been seen earlier than it was.
    return dt.datetime.combine(parse_date(snap["date"]), dt.time(23, 59, 59), tzinfo=UTC)


def history_from_snapshots(snaps: list[dict], skip_status_for: set[str]) -> list[dict]:
    """Day-granular change events (kept for older copies of the dashboard). Each item is compared with
    the last snapshot it appeared in, so a day on which it was missing (a truncated fetch) no longer
    looks like 'removed, then re-added with no sprint'."""
    events: list[dict] = []
    last: dict[str, dict] = {}
    first = True
    for snap in snaps:
        at = f"{snap['date']}T00:00:00Z"
        for iid, now in snap["items"].items():
            before = last.get(iid)
            if before is None:
                if not first and now.get("sp"):
                    events.append({"at": at, "item": iid, "f": "sprint", "from": None, "to": now["sp"], "src": "snapshot", "first": True})
            else:
                if before.get("sp") != now.get("sp"):
                    events.append({"at": at, "item": iid, "f": "sprint", "from": before.get("sp"), "to": now.get("sp"), "src": "snapshot"})
                if before.get("s") != now.get("s") and iid not in skip_status_for:
                    events.append({"at": at, "item": iid, "f": "status", "from": before.get("s"), "to": now.get("s"), "src": "snapshot"})
                if before.get("p") != now.get("p"):
                    events.append({"at": at, "item": iid, "f": "points", "from": before.get("p"), "to": now.get("p"), "src": "snapshot"})
                if before.get("a") != now.get("a"):
                    events.append({"at": at, "item": iid, "f": "assignees", "from": before.get("a"), "to": now.get("a"), "src": "snapshot"})
            last[iid] = now
        first = False
    return events


# ----------------------------------------------------------------------------- exact timelines
#
# For every item the dashboard gets two step functions:
#   sprint_tl    [[since, sprint key or null, quality], ...]
#   assignee_tl  [[since, [logins, lower-case], quality], ...]
# "since" is an ISO time (null = as far back as we can say). Quality:
#   x  exact       GitHub's own timestamp for the change
#   o  observed    first seen in that sync; carries a 4th element, the time of the previous sync: the change
#                  happened somewhere between the two, so a moment in that window is uncertain
#   a  assumed     the value in the very first snapshot, with no information about when it was set
#   u  unobserved  the last value seen before a stretch with no syncs; it may have changed in between
#   i  inferred    reconstructed from the board's sprint-rollover job (see infer_rollovers)
# Before the first entry nothing is known.


def sprint_timeline(obs: list[tuple]) -> list[list]:
    """obs: [(T, sprint key, sprint value updatedAt)] oldest first -> timeline entries."""
    tl: list[list] = []
    prev = None
    for T, sp, spu in obs:
        spu_t = parse_dt(spu) if spu else None
        if prev is None:
            if sp and spu_t:
                tl.append([iso(spu_t), sp, "x"])            # in this sprint since exactly then; before: unknown
            elif sp:
                tl += [[None, sp, "a"], [iso(T), sp, "o"]]  # no timestamp: assume it was already there
            else:
                tl.append([iso(T), None, "o"])
        else:
            pT, psp, pspu = prev
            if sp != psp or (spu and pspu and spu != pspu):
                if T - pT > SNAP_GAP:
                    tl.append([iso(pT + dt.timedelta(seconds=1)), psp, "u"])
                if sp and spu_t and pT < spu_t <= T + dt.timedelta(minutes=10):
                    tl.append([iso(spu_t), sp, "x"])
                else:
                    tl.append([iso(T), sp, "o", iso(pT)])
        prev = (T, sp, spu)
    return tl


def detect_rollovers(tls: dict[str, list[list]], sprints: list[dict]) -> dict[str, str]:
    """The board runs a job at the start of every sprint that moves unfinished items from the sprint
    that just ended into the new one - dozens of items in the same minute. Find that minute per sprint."""
    start = {s["key"]: parse_date(s["start"]) for s in sprints}
    counts: dict[tuple[str, str], int] = defaultdict(int)
    for tl in tls.values():
        for t, key, q, *_ in tl:
            if q == "x" and t and key in start and abs((parse_dt(t).date() - start[key]).days) <= 1:
                counts[(key, t[:16])] += 1
    out = {}
    for key in start:
        best = max(((n, minute) for (k, minute), n in counts.items() if k == key), default=None)
        if best and best[0] >= 5:
            out[key] = best[1] + ":00Z"
    return out


def _in_roll_window(t: str, roll: str) -> bool:
    d, r = parse_dt(t), parse_dt(roll)
    return r - dt.timedelta(minutes=2) <= d <= r + dt.timedelta(minutes=5)


def infer_rollovers(tl: list[list], rolls: dict[str, str], sprints: list[dict], created_at: str | None) -> list[list]:
    """An item the rollover job moved into sprint N was in sprint N-1 until that moment. Where we did not
    see it there ourselves (before the first snapshot, or across a stretch with no syncs) add that as an
    inferred entry. In every case we could check (284 of 286) the inference matched what was observed."""
    keys = [s["key"] for s in sprints]
    start = {s["key"]: parse_date(s["start"]) for s in sprints}
    out: list[list] = []
    for e in tl:
        t, key, q = e[0], e[1], e[2]
        roll = rolls.get(key)
        if q == "x" and roll and key in keys and keys.index(key) > 0 and _in_roll_window(t, roll):
            want = keys[keys.index(key) - 1]
            last_day = (start[key] - dt.timedelta(days=1)).isoformat() + "T00:00:00Z"
            prev = out[-1] if out else None
            if prev is None:
                if not created_at or created_at < last_day:
                    out.append([last_day, want, "i"])
            elif prev[2] == "u":
                seen, seen_at = prev[1], prev[0]
                if seen == want:
                    prev[2] = "i"                      # seen in N-1 before the gap, rolled out of N-1 after it
                elif seen in keys and keys.index(seen) < keys.index(want):
                    chain, ok = [], True               # carried through every sprint in between
                    for k in keys[keys.index(seen) + 1: keys.index(key)]:
                        rt = rolls.get(k) or (start[k].isoformat() + "T06:15:00Z")
                        if rt <= seen_at:
                            ok = False
                            break
                        chain.append([rt, k, "i"])
                    if ok:
                        prev[2] = "i"
                        out.extend(chain)
                    elif last_day > seen_at:
                        out.append([last_day, want, "i"])
                elif last_day > seen_at:
                    out.append([last_day, want, "i"])
            # otherwise the previous value was observed less than 48h before the rollover: nothing to infer
        out.append(e)
    return out


def assignee_timeline(obs: list[tuple], events: list[dict] | None, created_at: str | None, current: list[str],
                      started_at: str | None = None) -> list[list]:
    """Exact from the issue's assigned/unassigned events when they replay to today's assignees;
    otherwise from what each snapshot saw. If the assignees changed during a stretch with no syncs and
    the item was first moved to In Progress in that stretch, the new people are taken to have been on it
    from that moment (inferred) - someone was assigned when the work started."""
    cur = sorted({a.casefold() for a in current or []})
    if events is not None:
        who: set[str] = set()
        tl: list[list] = [[created_at, [], "x"]]
        for ev in sorted(events, key=lambda e: e["at"]):
            (who.add if ev["type"] == "assigned" else who.discard)(ev["who"].casefold())
            if tl[-1][0] == ev["at"]:
                tl[-1][1] = sorted(who)
            else:
                tl.append([ev["at"], sorted(who), "x"])
        if sorted(who) == cur:
            out: list[list] = []
            for e in tl:
                if not out or out[-1][1] != e[1]:
                    out.append(e)
            return out
    tl = []
    prev = None
    for T, a in obs:
        a = sorted({x.casefold() for x in a or []})
        if prev is None:
            tl += [[None, a, "a"], [iso(T), a, "o"]]        # before the first snapshot: assume the same people
        elif a != prev[1]:
            if T - prev[0] > SNAP_GAP:
                tl.append([iso(prev[0] + dt.timedelta(seconds=1)), prev[1], "u"])
                if started_at and iso(prev[0]) < started_at < iso(T):
                    tl.append([started_at, a, "i"])
            tl.append([iso(T), a, "o", iso(prev[0])])
        prev = (T, a)
    return tl


def build_timelines(snaps: list[dict], items: list[dict], sprints: list[dict],
                    assign_events: dict[str, list[dict]] | None, started: dict[str, str] | None = None) -> dict:
    """Attach sprint_tl / assignee_tl to every item; return what was learned (rollovers, coverage)."""
    obs: dict[str, list[tuple]] = defaultdict(list)
    for snap in snaps:
        T = _obs_time(snap)
        for iid, v in snap["items"].items():
            obs[iid].append((T, v.get("sp"), v.get("spu"), v.get("a") or []))
    base = {it["id"]: sprint_timeline([(T, sp, spu) for T, sp, spu, _ in obs.get(it["id"], [])]) for it in items}
    rolls = detect_rollovers(base, sprints)
    exact_assign = 0
    for it in items:
        it["sprint_tl"] = infer_rollovers(base[it["id"]], rolls, sprints, it.get("created_at"))
        ev = (assign_events or {}).get(it.get("content_id")) if assign_events is not None else None
        tl = assignee_timeline([(T, a) for T, _, _, a in obs.get(it["id"], [])], ev, it.get("created_at"),
                               it.get("assignees") or [], (started or {}).get(it["id"]))
        it["assignee_tl"] = tl
        if tl and tl[0][2] == "x":
            exact_assign += 1
    return {"rollovers": rolls, "assignee_history_exact": exact_assign}


def history_from_timelines(items: list[dict], timelines: dict[str, list[dict]]) -> tuple[list[dict], set[str]]:
    """Convert content-level timeline events into item-level status history."""
    by_content: dict[tuple[str, int], str] = {}
    for it in items:
        if it.get("content_id"):
            by_content[(it["content_id"], it["project"])] = it["id"]
    events: list[dict] = []
    covered: set[str] = set()
    for cid, evs in timelines.items():
        for ev in evs:
            iid = by_content.get((cid, ev.get("project")))
            if not iid:
                continue
            covered.add(iid)
            if ev["type"] == "ProjectV2ItemStatusChangedEvent":
                events.append({"at": ev["at"], "item": iid, "f": "status", "from": ev.get("previous") or None,
                               "to": ev.get("status") or None, "src": "timeline"})
            elif ev["type"] == "AddedToProjectV2Event":
                events.append({"at": ev["at"], "item": iid, "f": "added", "from": None, "to": None, "src": "timeline"})
            elif ev["type"] == "RemovedFromProjectV2Event":
                events.append({"at": ev["at"], "item": iid, "f": "removed", "from": None, "to": None, "src": "timeline"})
    return events, covered

# ----------------------------------------------------------------------------- main


def snapshot_gaps(snaps: list[dict]) -> list[dict]:
    """Stretches between consecutive snapshots longer than SNAP_GAP (missed syncs)."""
    gaps = []
    for a, b in zip(snaps, snaps[1:]):
        ta, tb = _obs_time(a), _obs_time(b)
        if tb - ta > SNAP_GAP + dt.timedelta(hours=24 if not (a.get("at") and b.get("at")) else 0):  # undated snapshots: +1 day of doubt
            gaps.append({"from": iso(ta), "to": iso(tb), "days": round((tb - ta).total_seconds() / 86400, 1)})
    return gaps


def derive(all_items: list[dict], timelines: dict, assign_events: dict | None, snaps: list[dict],
           sprints: list[dict], in_progress: set[str]) -> tuple[list[dict], dict]:
    """Everything that is computed from stored observations rather than fetched: the status history,
    the day-granular snapshot events, and each item's exact Sprint / assignee timeline."""
    tl_events, covered = history_from_timelines(all_items, timelines)
    # old snapshots also hold items that are no longer tracked (removed from the board, or from a board
    # that was dropped from settings); their changes are of no use to anyone
    tracked = {it["id"] for it in all_items}
    snap_events = [e for e in history_from_snapshots(snaps, covered) if e["item"] in tracked]
    history = sorted(tl_events + snap_events, key=lambda e: (e["at"], e["item"]))
    started: dict[str, str] = {}
    for e in history:   # first time each item entered an in-progress status
        if e["f"] == "status" and e.get("to") in in_progress and e["item"] not in started:
            started[e["item"]] = e["at"]
    info = build_timelines(snaps, all_items, sprints, assign_events, started)
    info["snapshots"] = [{"date": s["date"], "at": s.get("at")} for s in snaps]
    info["gaps"] = snapshot_gaps(snaps)
    info["sprint_times_exact"] = sum(1 for s in snaps if s.get("at"))
    return history, info


def rebuild(args) -> int:
    """No network. Re-derive history and timelines in data/latest.json from the files on disk."""
    out_dir = Path(args.out)
    latest_path = out_dir / "latest.json"
    latest = json.loads(latest_path.read_text())
    tl_path = out_dir / "timeline_events.json"
    timelines = json.loads(tl_path.read_text()) if tl_path.exists() else {}
    ae_path = out_dir / "assign_events.json"
    assign_events = json.loads(ae_path.read_text()) if ae_path.exists() else None
    snaps = load_snapshots(out_dir / "snapshots", out_dir / "snapshot_times.json")
    if not snaps or snaps[-1]["date"] != latest["meta"].get("snapshot_date"):
        log("FAILED: the newest snapshot does not belong to data/latest.json; run a normal sync instead")
        return 1
    items = latest["items"]
    for it in items:
        it.pop("sprint_tl", None)
        it.pop("assignee_tl", None)
    settings = json.loads(Path(args.settings).read_text())
    history, info = derive(items, timelines, assign_events, snaps, latest["sprints"],
                           set(settings["statuses"].get("in_progress", ["In Progress"])))
    meta = latest["meta"]
    meta.update({
        "history_events": len(history), "snapshot_count": len(snaps), "first_snapshot": snaps[0]["date"],
        "snapshots": info["snapshots"], "gaps": info["gaps"], "rollovers": info["rollovers"],
        "sprint_times_exact": info["sprint_times_exact"], "assignee_history_exact": info["assignee_history_exact"],
        "schema_version": 2, "rebuilt_at": iso(utcnow()),
    })
    latest["history"] = history
    log(f"rebuilt: {len(items)} items, {len(history)} history events, {len(info['rollovers'])} rollovers, "
        f"{len(info['gaps'])} gap(s), exact sprint times in {info['sprint_times_exact']}/{len(snaps)} snapshots, "
        f"exact assignee history for {info['assignee_history_exact']} items")
    if args.dry_run:
        return 0
    latest_path.write_text(json.dumps(latest, separators=(",", ":")))
    (out_dir / "meta.json").write_text(json.dumps(meta, indent=2))
    return 0


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--settings", default="config/settings.json")
    ap.add_argument("--out", default="data")
    ap.add_argument("--full", action="store_true", help="refetch all issue timelines")
    ap.add_argument("--dry-run", action="store_true")
    ap.add_argument("--rebuild", action="store_true", help="no network: re-derive history from the files in data/")
    args = ap.parse_args()

    if args.rebuild:
        return rebuild(args)

    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    if not token:
        print("GH_TOKEN is not set", file=sys.stderr)
        return 2

    settings = json.loads(Path(args.settings).read_text())
    out_dir = Path(args.out)
    snap_dir = out_dir / "snapshots"
    quad_start = parse_date(settings["quad_start"])
    quad_start_dt = dt.datetime.combine(quad_start, dt.time.min, tzinfo=UTC)
    regex = re.compile(settings.get("sprint_key_regex", r"Sprint\s+(\d+\.\d+)"))
    flight = set(settings["statuses"].get("in_flight", [])) | set(settings["statuses"].get("blocked", []))
    started = utcnow()
    warnings: list[str] = []

    prev_meta = {}
    latest_path = out_dir / "latest.json"
    if latest_path.exists():
        try:
            prev_meta = json.loads(latest_path.read_text()).get("meta", {})
        except Exception:  # noqa: BLE001
            prev_meta = {}
    tl_path = out_dir / "timeline_events.json"
    timelines: dict[str, list[dict]] = {}
    if tl_path.exists() and not args.full:
        try:
            timelines = json.loads(tl_path.read_text())
        except Exception:  # noqa: BLE001
            timelines = {}
    ae_path = out_dir / "assign_events.json"
    assign_events: dict[str, list[dict]] = {}
    if ae_path.exists() and not args.full:
        try:
            assign_events = json.loads(ae_path.read_text())
        except Exception:  # noqa: BLE001
            assign_events = {}
    first_run = not timelines
    last_success = parse_dt(prev_meta.get("last_success_at"))

    gh = GitHub(token)
    org = settings["org"]

    # 1. Projects: metadata, sprints, items
    projects_out = []
    sprints: list[dict] = []
    all_items: list[dict] = []
    metas: dict[int, dict] = {}
    for p in settings["projects"]:
        log(f"project {p['number']}: metadata")
        meta = fetch_project_meta(gh, org, p["number"])
        metas[p["number"]] = meta
        if p.get("canonical_sprints"):
            sprint_field = resolve_field_names(meta, {"sprint": settings["fields"]["sprint"]}).get("sprint")
            if not sprint_field:
                raise RuntimeError(f"Sprint field '{settings['fields']['sprint']}' not found in project {p['number']}")
            sprints = build_sprints(meta, sprint_field, quad_start, regex)
            log(f"  canonical sprints since {quad_start}: {[s['key'] for s in sprints]}")
    if not sprints:
        raise RuntimeError("No canonical sprints found; set canonical_sprints=true on one project")

    for p in settings["projects"]:
        meta = metas[p["number"]]
        aliases = resolve_field_names(meta, settings["fields"])
        missing = set(settings["fields"]) - set(aliases)
        if missing:
            warnings.append(f"project {p['number']}: fields not found: {sorted(missing)}")
        log(f"project {p['number']}: items")
        raw_items = fetch_project_items(gh, org, p["number"], aliases, warnings)
        kept = 0
        repos_seen: set[str] = set()
        for raw in raw_items:
            it = normalize_item(raw, p["number"], sprints, regex, bool(p.get("canonical_sprints")))
            if not it:
                continue
            if it.get("repo"):
                repos_seen.add(it["repo"])
            if in_window(it, quad_start, flight):
                all_items.append(it)
                kept += 1
        status_field = next((f for f in meta["fields"]["nodes"] if f.get("name") == aliases.get("status")), None)
        projects_out.append({
            "number": p["number"],
            "title": meta["title"],
            "url": meta["url"],
            "repos": p.get("repos", []),
            "repos_seen": sorted(repos_seen),
            "status_options": [o["name"] for o in (status_field or {}).get("options", [])],
            "items_total": len(raw_items),
            "items_in_window": kept,
        })
        extra = sorted(r for r in repos_seen if r not in p.get("repos", []))
        if extra:
            warnings.append(f"project {p['number']}: items from repos not in settings (PRs there are not synced): {extra}")
        log(f"  kept {kept} of {len(raw_items)} items in window")

    # 2. Pull requests per configured repo
    prs: list[dict] = []
    seen_repos: set[str] = set()
    for p in settings["projects"]:
        for repo in p.get("repos", []):
            if repo in seen_repos:
                continue
            seen_repos.add(repo)
            log(f"pull requests: {repo}")
            got = fetch_prs(gh, repo, quad_start_dt, warnings)
            for raw in got:
                prs.append(normalize_pr(raw, repo))
            if not got and not any(repo in w for w in warnings):
                warnings.append(f"repository {repo} returned no pull requests since {quad_start}: if work happens there, "
                                f"its PRs and reviews are missing from every count")
            capped = [raw["number"] for raw in got if len((raw.get("reviews") or {}).get("nodes") or []) >= 100]
            if capped:
                warnings.append(f"{repo}: PRs with 100+ reviews, later reviews not counted: {capped[:10]}")

    # 3. Issue/PR timelines (authoritative status history)
    want: list[str] = []
    want_assign: list[str] = []
    cutoff = (last_success - dt.timedelta(days=2)) if (last_success and not first_run and not args.full) else None
    for it in all_items:
        cid = it.get("content_id")
        if not cid or it["type"] == "draft":
            continue
        recent = cutoff is None or (parse_dt(it["updated_at"]) or started) >= cutoff
        if recent or cid not in timelines:
            want.append(cid)
        if recent or cid not in assign_events:
            want_assign.append(cid)
    want = sorted(set(want))
    want_assign = sorted(set(want_assign))
    log(f"timelines: fetching {len(want)} of {len(all_items)} items ({'full' if cutoff is None else 'incremental'})")
    if want:
        fetched = fetch_timelines(gh, want)
        timelines.update(fetched)
    # prune timelines for items no longer in window
    live_ids = {it.get("content_id") for it in all_items}
    timelines = {k: v for k, v in timelines.items() if k in live_ids}

    # 3b. Who was assigned when (exact). Optional: if GitHub rejects the query the sync carries on and the
    # dashboard falls back to what the daily snapshots saw.
    assign_ok = True
    if want_assign:
        log(f"assignment events: fetching {len(want_assign)} of {len(all_items)} items")
        try:
            assign_events.update(fetch_assign_events(gh, want_assign))
        except Exception as e:  # noqa: BLE001
            assign_ok = False
            warnings.append(f"assignment events could not be fetched ({str(e)[:160]}); "
                            f"who-was-assigned-when falls back to daily snapshots")
            log(f"  warning: {warnings[-1]}")
    assign_events = {k: v for k, v in assign_events.items() if k in live_ids}

    # 4. Snapshot + history
    today = started.date().isoformat()
    snap = snapshot_of(all_items)
    snaps = [s for s in load_snapshots(snap_dir, out_dir / "snapshot_times.json") if s["date"] != today]
    snaps.append({"date": today, "at": iso(started), "items": snap})
    snaps.sort(key=lambda s: s["date"])
    history, info = derive(all_items, timelines, assign_events if (assign_events or assign_ok) else None, snaps, sprints,
                           set(settings["statuses"].get("in_progress", ["In Progress"])))
    undated = [s["date"] for s in snaps if not s.get("at")]
    if undated:
        warnings.append(f"{len(undated)} snapshot(s) have no recorded sync time ({undated[0]} .. {undated[-1]}): changes seen in them "
                        f"are dated to the day, not the second. Run sync/backfill_snapshot_times.py (needs git history).")
    for g in info["gaps"]:
        warnings.append(f"no sync between {g['from'][:10]} and {g['to'][:10]} ({g['days']} days): "
                        f"sprint and assignee changes in that stretch are reconstructed, not observed")

    finished = utcnow()
    meta = {
        "generated_at": finished.isoformat().replace("+00:00", "Z"),
        "last_success_at": finished.isoformat().replace("+00:00", "Z"),
        "duration_s": round((finished - started).total_seconds(), 1),
        "snapshot_date": today,
        "snapshot_count": len(snaps),
        "first_snapshot": snaps[0]["date"] if snaps else today,
        "snapshots": info["snapshots"],
        "gaps": info["gaps"],
        "rollovers": info["rollovers"],
        "sprint_times_exact": info["sprint_times_exact"],
        "assignee_history_exact": info["assignee_history_exact"],
        "graphql_calls": gh.calls,
        "graphql_cost": gh.cost_used,
        "rate_remaining": gh.remaining,
        "items": len(all_items),
        "prs": len(prs),
        "history_events": len(history),
        "timeline_items": len(timelines),
        "warnings": warnings,
        "repository": os.environ.get("GITHUB_REPOSITORY"),
        "run_id": os.environ.get("GITHUB_RUN_ID"),
        "schema_version": 2,
    }
    latest = {
        "meta": meta,
        "quad_start": quad_start.isoformat(),
        "sprints": sprints,
        "projects": projects_out,
        "items": all_items,
        "prs": prs,
        "history": history,
    }

    log(f"done: {len(all_items)} items, {len(prs)} PRs, {len(history)} history events, "
        f"{gh.calls} calls / {gh.cost_used} points in {meta['duration_s']}s")
    for w in warnings:
        log(f"warning: {w}")

    if args.dry_run:
        return 0
    snap_dir.mkdir(parents=True, exist_ok=True)
    (snap_dir / f"{today}.json").write_text(json.dumps({"date": today, "at": iso(started), "items": snap}, separators=(",", ":")))
    tl_path.write_text(json.dumps(timelines, separators=(",", ":")))
    if assign_events or assign_ok:
        ae_path.write_text(json.dumps(assign_events, separators=(",", ":")))
    latest_path.write_text(json.dumps(latest, separators=(",", ":")))
    (out_dir / "meta.json").write_text(json.dumps(meta, indent=2))
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:  # noqa: BLE001
        log(f"FAILED: {e}")
        sys.exit(1)
