"""Prometheus metrics about updates, for the Grafana page "Updates" (OP594).

Reads two ConfigMaps that the nightly upgrade lane writes, and changes nothing:
  upgrade-agent/upgrade-ledger      every update and what became of it
  upgrade-agent/upgrade-lane-state  the lane's last run and its check of each merge
Their format: .agents/reference/upgrade-records.md.

A ConfigMap that is missing, refused or in a format this file does not know gives
upgrade_source_readable 0, and every number that needs it is left out. It is never 0.

Run it by hand, read-only:
  kubectl proxy --port 8001 &
  KUBE_API=http://127.0.0.1:8001 python3 exporter.py
  curl -s localhost:8080/metrics
"""

from collections import Counter
from datetime import datetime
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
import json
import os
import ssl
import threading
import time
import urllib.request

NAMESPACE = "upgrade-agent"
LEDGER = "upgrade-ledger"
LANE_STATE = "upgrade-lane-state"
KUBE_API = os.environ.get("KUBE_API", "https://kubernetes.default.svc")
IDENTITY = "/var/run/secrets/kubernetes.io/serviceaccount/"
PORT = 8080
# The lane writes every 15 minutes, and only at night. A failed read is not kept.
KEEP_SECONDS = 300
MAX_BYTES = 4 * 1024 * 1024
DAY = 86400

# Label values. Anything the record format adds later counts as "other" until it is
# named here, so the number of series stays bounded and nothing drops out of a total.
LANES = ("A-night", "B-agent", "B-owner", "excluded", "unknown")
MORE_LANES = ("auto", "hand", "none")
SOURCES = ("renovate-pr", "image-pin", "own-image")
MORE_SOURCES = ("renovate-pending", "platform", "ha-update", "unifi-firmware", "credential")
WAITING = ("needed", "held", "blocked", "unknown")
IN_FLIGHT = ("in_progress", "merge_unknown", "merged_unverified", "awaiting_pin", "failed",
             "reverting", "reverted_unverified", "escalated")
FINISHED = ("closed", "done", "reverted")
SIZES = ("major", "minor", "patch", "digest", "other")
AGES = (("under 1 week", 7), ("1 to 4 weeks", 28), ("over 4 weeks", float("inf")))
WINDOWS = (("7d", 7), ("30d", 30))
# Who made a merge, by the event's actor.
ACTORS = {"lane": "A-night", "renovate": "auto", "shepherd": "shepherd", "hand": "hand", "person": "person"}
MERGERS = (*ACTORS.values(), "unknown")
RESULTS = ("verified", "failed", "given_up", "waiting", "unchecked", "not_merged")
# What the lane's own events say about an attempt. The merges of others get their result
# from the lane's practice checks instead.
EVENT_RESULTS = {
    "merge-attempted": "waiting", "merge-unknown": "waiting", "awaiting-pin": "waiting",
    "merge-refused": "not_merged", "merge-failed": "not_merged",
    "verified": "verified", "escalated": "given_up",
    "verification-failed": "failed", "revert-opened": "failed", "revert-merged": "failed",
    "recovery-verified": "failed", "recovery-failed": "failed",
}
PRACTICE_RESULTS = {"verified": "verified", "failed": "failed", "given-up": "given_up", "replaced": "given_up"}

HELP = {
    "upgrade_items": "Updates that are not finished, by who acts next (lane), kind of update (source) and state.",
    "upgrade_item_age_days": "Days since the lane first saw the pull request of the oldest update in this group. The record starts on 2026-11-14, so this is at least the real age. No series for an empty group.",
    "upgrade_items_by_age": "The updates of upgrade_items with a known date, by days since the lane first saw the pull request and by size of the version step.",
    "upgrade_attempts_recent": "Merges in the last 7 or 30 days, by who merged (lane) and what the lane's check of the merge said (result). Not a counter: old entries leave the ledger.",
    "upgrade_lane_live": "1 when the night lane may merge, 0 in dry run.",
    "upgrade_lane_paused": "1 when the last run found the lane paused (data.pause), else 0. A paused lane runs, but takes up nothing new. No series when the last run failed before it could say.",
    "upgrade_renovate_pending_approval": "Updates that Renovate holds back until someone ticks its dashboard issue. They have no pull request and are not in upgrade_items. No series when unknown.",
    "upgrade_renovate_awaiting_schedule": "Updates that Renovate keeps for its schedule, as the last run of the night saw them. They have no pull request and are not in upgrade_items. No series when unknown.",
    "upgrade_renovate_issue_updated_timestamp_seconds": "When the Renovate dashboard issue behind these two numbers last changed. No series when unknown.",
    "upgrade_source_readable": "1 when the ConfigMap could be read and its format is known, else 0.",
    "upgrade_source_data_timestamp_seconds": "When the night lane last brought this ConfigMap up to date.",
}


def stamp(text):
    return datetime.fromisoformat(text).timestamp()


def known(value, *allowed):
    return value if value in allowed else "other"


def size_of(update_type):
    parts = str(update_type).split("+")
    return next((size for size in SIZES if size in parts), "other")


def read_configmap(name):
    request = urllib.request.Request(f"{KUBE_API}/api/v1/namespaces/{NAMESPACE}/configmaps/{name}")
    context = None
    if KUBE_API.startswith("https:"):
        with open(IDENTITY + "token", encoding="utf-8") as token:
            request.add_header("Authorization", "Bearer " + token.read().strip())
        context = ssl.create_default_context(cafile=IDENTITY + "ca.crt")
    with urllib.request.urlopen(request, timeout=10, context=context) as answer:
        body = answer.read(MAX_BYTES + 1)
    if len(body) > MAX_BYTES:
        raise ValueError("larger than a ConfigMap can be")
    return json.loads(body)["data"]


def parse_lane_state(data):
    summary, verify = json.loads(data["summary"]), json.loads(data["verify"])
    if verify["schema"] != "haynes.upgrade-verify/v1":
        raise ValueError("verify has a schema this exporter does not know")
    # A run that failed still writes "updated". The verifier's stamp is from the last good one.
    # A paused run that could not read the ledger says so in its summary only.
    failed = "error" in data or "error" in summary
    paused = (summary.get("owed_work") or {}).get("paused")
    # A paused run with nothing owed writes a short summary, without "history" (OP1558). It
    # did not bring the ledger up to date. Without a pause a missing "history" is a new format.
    idle = paused is True and "history" not in summary
    # Also "morning" from before OP595, which has the first of these three only.
    facts = json.loads(data.get("morning") or "{}").get("facts") or {}
    issue_at = facts.get("renovate_issue_updated_at")
    return {
        "at": stamp(verify["at"] if failed else data["updated"]),
        "live": {"dryrun": 0, "live": 1}[data["mode"]],
        "paused": None if paused is None else {False: 0, True: 1}[paused],
        "ledger_ok": not failed and not idle and summary["history"]["write"] in ("written", "not-needed"),
        "verdicts": {item: verdict.split(" ")[0] for item, verdict in verify["done"].items()},
        "checking": set(verify["items"]),
        "renovate": {
            "upgrade_renovate_pending_approval": (facts.get("renovate_pending_approval") or {}).get("count"),
            "upgrade_renovate_awaiting_schedule": (facts.get("renovate_awaiting_schedule") or {}).get("count"),
            "upgrade_renovate_issue_updated_timestamp_seconds": stamp(issue_at) if issue_at else None,
        },
    }


def parse_ledger(data):
    meta, described = json.loads(data["meta"]), json.loads(data["items"])
    if meta["schema"] != "haynes.upgrade-ledger/v1":
        raise ValueError("the ledger has a schema this exporter does not know")
    items, first_seen, times = {}, {}, []

    def item_of(key, about):
        base = about.get("base") or {}  # what it was when its oldest events left the ledger
        items[key] = {"state": base.get("state"), "lane": base.get("lane"), "by": base.get("by"),
                      "pr": base.get("pr") or about.get("pr"), "size": size_of(about.get("type")), "attempts": {}}
        if base:
            see(first_seen, key, items[key]["pr"], stamp(base.get("seen") or base["at"]))
        return items[key]

    for key, about in described.items():
        item_of(key, about)
    for line in filter(str.strip, data["events"].split("\n")):
        event = json.loads(line)
        item, at = items.get(event["item_id"]) or item_of(event["item_id"], {}), stamp(event["at"])
        times.append(at)
        item["state"] = event["to"]
        item["lane"] = event.get("lane") if event["type"] == "observed" else item["lane"]
        item["pr"] = (event.get("carrier") or {}).get("pr") or item["pr"]
        see(first_seen, event["item_id"], item["pr"], at)
        if event.get("attempt") is None or event.get("drill"):
            continue
        attempt = item["attempts"].setdefault(event["attempt"], {"at": at, "by": item["by"], "result": None})
        if event["type"] in ("merge-attempted", "merged"):
            attempt["by"] = item["by"] = event["actor"]["kind"]
        if event["type"] == "merged":
            attempt["at"], attempt["result"] = at, "waiting" if attempt["by"] == "lane" else None
        attempt["result"] = EVENT_RESULTS.get(event["type"], attempt["result"])
    for key, item in items.items():
        # None when the lane listed the item but its first event was refused.
        item["seen"] = min((first_seen[one] for one in (key, item["pr"]) if one in first_seen), default=None)
    return {"items": items, "oldest": min(times), "newest": max(times),
            "rotated": meta.get("rotation") is not None}


def see(first_seen, item_id, pr, at):
    """A newer version is a new item on the same pull request, and its wait goes on. Some items have no pull request."""
    for key in {item_id, pr} - {None}:
        first_seen[key] = min(at, first_seen.get(key, at))


def unfinished(item):
    """A merge that someone else made is finished; the lane still owes a check of its own."""
    if item["state"] == "merged_unverified":
        return item["by"] == "lane"
    return item["state"] not in FINISHED


def item_metrics(ledger, now):
    count = Counter({(lane, source, state): 0 for lane in LANES for source in SOURCES for state in WAITING})
    ages = Counter({(age, size): 0 for age, _ in AGES for size in SIZES})
    oldest = {}
    for key, item in ledger["items"].items():
        if not unfinished(item):
            continue
        group = (known(item["lane"] or "unknown", *LANES, *MORE_LANES), known(key.split(":")[0], *SOURCES, *MORE_SOURCES),
                 known(item["state"] or "unknown", *WAITING, *IN_FLIGHT))
        count[group] += 1
        if item["seen"] is None:
            continue
        days = max(0, now - item["seen"]) / DAY
        ages[next(name for name, limit in AGES if days < limit), item["size"]] += 1
        oldest[group] = max(days, oldest.get(group, 0))
    for (lane, source, state), value in sorted(count.items()):
        yield "upgrade_items", {"lane": lane, "source": source, "state": state}, value
    for (lane, source, state), value in sorted(oldest.items()):
        yield "upgrade_item_age_days", {"lane": lane, "source": source, "state": state}, round(value, 3)
    for (age, size), value in sorted(ages.items()):
        yield "upgrade_items_by_age", {"age": age, "size": size}, value


def attempt_metrics(ledger, lane_state, now):
    for window, days in WINDOWS:
        since = now - days * DAY
        if ledger["rotated"] and ledger["oldest"] > since:
            continue  # part of the window has left the ledger
        count = Counter({(lane, result): 0 for lane in MERGERS for result in RESULTS})
        for key, item in ledger["items"].items():
            for attempt in item["attempts"].values():
                if attempt["at"] < since:
                    continue
                result = attempt["result"] or PRACTICE_RESULTS.get(lane_state["verdicts"].get(key))
                if result is None:
                    result = "waiting" if key in lane_state["checking"] else "unchecked"
                count[ACTORS.get(attempt["by"], "unknown"), result] += 1
        for (lane, result), value in sorted(count.items()):
            yield "upgrade_attempts_recent", {"lane": lane, "result": result, "window": window}, value


def metrics(ledger, lane_state, now):
    """ledger and lane_state are parsed ConfigMaps, or None for one that cannot be read."""
    for name, source in ((LEDGER, ledger), (LANE_STATE, lane_state)):
        yield "upgrade_source_readable", {"configmap": name}, int(source is not None)
    if lane_state:
        yield "upgrade_source_data_timestamp_seconds", {"configmap": LANE_STATE}, lane_state["at"]
        yield "upgrade_lane_live", {}, lane_state["live"]
        if lane_state["paused"] is not None:
            yield "upgrade_lane_paused", {}, lane_state["paused"]
        for name, value in lane_state["renovate"].items():
            if value is not None:
                yield name, {}, value
    if ledger:
        # The lane rewrites the ledger only when something changed, but reads it on every run.
        confirmed = lane_state["at"] if lane_state and lane_state["ledger_ok"] else ledger["newest"]
        yield "upgrade_source_data_timestamp_seconds", {"configmap": LEDGER}, confirmed
        yield from item_metrics(ledger, now)
    if ledger and lane_state:
        yield from attempt_metrics(ledger, lane_state, now)


def render(samples):
    lines, last = [], None
    for name, labels, value in sorted(samples, key=lambda sample: sample[0]):
        if name != last:
            lines += [f"# HELP {name} {HELP[name]}", f"# TYPE {name} gauge"]
            last = name
        text = ",".join(f'{key}="{label}"' for key, label in labels.items())
        lines.append(f"{name}{{{text}}} {value}" if text else f"{name} {value}")
    return "\n".join(lines) + "\n"


class Source:
    """One ConfigMap. Reads it again after KEEP_SECONDS, or at once after a failure."""

    def __init__(self, name, parse, read=read_configmap):
        self.name, self.parse, self.read = name, parse, read
        self.value, self.read_at, self.problem = None, 0, None

    def get(self):
        if self.value is None or time.monotonic() - self.read_at > KEEP_SECONDS:
            problem = None
            try:
                self.value, self.read_at = self.parse(self.read(self.name)), time.monotonic()
            except Exception as error:  # whatever is wrong, the page must say "unreadable"
                self.value, problem = None, f"{type(error).__name__}: {str(error)[:200]}"
            if problem != self.problem:
                print(f"{self.name}: {problem or 'readable'}", flush=True)
                self.problem = problem
        return self.value


SOURCES_READ = (Source(LEDGER, parse_ledger), Source(LANE_STATE, parse_lane_state))
LOCK = threading.Lock()


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if self.path == "/healthz":
            body = b"ok\n"
        elif self.path == "/metrics":
            with LOCK:
                ledger, lane_state = (source.get() for source in SOURCES_READ)
            body = render(metrics(ledger, lane_state, time.time())).encode()
        else:
            return self.send_error(404)
        self.send_response(200)
        self.send_header("Content-Type", "text/plain; version=0.0.4; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, *args):
        """No line for each scrape."""


if __name__ == "__main__":
    print(f"serving /metrics on port {PORT}", flush=True)
    ThreadingHTTPServer(("", PORT), Handler).serve_forever()
