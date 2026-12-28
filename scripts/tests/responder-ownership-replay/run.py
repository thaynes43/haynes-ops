#!/usr/bin/env python3
"""Run the actual responder with a controlled clock and local command fakes."""
import argparse
from collections import Counter
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
RESPONDER = Path("kubernetes/main/apps/upgrade-agent/alert-responder/app/resources/respond.sh")
BASELINE = "df7cff4b8aca80dc96ca1b4a0d06020731e2654a"
# The first held candidate (OP1301). `--expect candidate` describes this script;
# the working tree now holds the corrected one (OP1546).
CANDIDATE = "fb18e111c7d3bd93323762b82daf7738040daeec"
START = datetime(2026, 12, 14, 8, 12, tzinfo=timezone.utc)
FIRST = START + timedelta(minutes=8)
STEP = timedelta(minutes=10)
RECHECK = 6 * STEP
LIDARR = "lidarr-5b899b4856-cnvdh"
STATE_NAME = "alert-responder-state"
FAKES = ("kubectl", "curl", "claude", "date", "git", "bash")
LOCAL_TOOLS = ("awk", "cut", "grep", "head", "jq", "mktemp", "rm", "sed",
               "sha256sum", "timeout", "tr")
# The corrected-candidate contract (OP1546, `--expect corrected`). A new start
# time for a workload is a new problem and is diagnosed at its first cycle, at
# most NEW_START_CAP times per workload per cooldown window after the first
# diagnosis. Each diagnosed start time that stays investigate earns one re-read,
# at most REREAD_CAP per workload per window. A receipt that schedules nothing
# more names why in `terminal`.
NEW_START_CAP = 3
REREAD_CAP = 3
TERMINAL_SPENT = "reread-spent"          # this start time's one re-read is used
TERMINAL_REREAD_CAP = "reread-cap"       # REREAD_CAP re-reads used in this window
TERMINAL_NEW_START_CAP = "new-start-cap"  # NEW_START_CAP new starts used in this window
COOLDOWN = timedelta(hours=6)            # RESPONDER_COOLDOWN_HOURS, unset in the HelmRelease
STATE_TTL = timedelta(hours=168)         # RESPONDER_STATE_TTL_HOURS, unset in the HelmRelease


def utc(when):
    return when.strftime("%Y-%m-%dT%H:%M:%SZ")


def configmap(name, data=None):
    return {"apiVersion": "v1", "kind": "ConfigMap",
            "metadata": {"name": name, "namespace": "upgrade-agent"},
            "data": {} if data is None else data}


def container_alert(*, pod=LIDARR, container="exportarr", fp="0000000000000001",
                    starts=START, restarts=2, recent=2):
    # A changing cumulative count is fixture evidence. The real rule's summary
    # describes OOM kills in the last ten minutes.
    return {
        "fingerprint": fp, "startsAt": utc(starts),
        "labels": {"alertname": "OOMKilled", "severity": "critical",
                   "namespace": "media", "pod": pod, "container": container},
        "annotations": {
            "summary": f"Container {container} in pod media/{pod} has been OOMKilled "
                       f"{recent} times in the last 10 minutes.",
            "fixture_restart_count": str(restarts),
        },
        "status": {"state": "active"},
    }


def flux_alert(namespace, name, kind, fp, *, starts=START):
    return {
        "fingerprint": fp, "startsAt": utc(starts),
        "labels": {"alertname": "FluxReconciliationFailure", "severity": "critical",
                   "exported_namespace": namespace, "name": name, "customresource_kind": kind},
        "annotations": {"summary": f"{kind} {namespace}/{name} reconciliation failing"},
        "status": {"state": "active"},
    }


def incident_key(alert):
    # The public state format uses the first 12 hex characters of this digest.
    # Used only to check persisted keys; eligibility is decided by respond.sh.
    identity = f'{alert["fingerprint"]}|{alert["startsAt"]}'
    return hashlib.sha256(identity.encode()).hexdigest()[:12]


def claim(alertname, when):
    return {"alertname": alertname, "attempted": "1", "first_seen": str(int(when.timestamp()))}


class Replay:
    def __init__(self, world, source):
        self.world = world
        self.bin = world / "bin"
        self.bin.mkdir()
        (world / "home").mkdir()
        (world / "events.jsonl").touch()
        # Only local computation tools are exposed. No inherited PATH suffix
        # exists, so a missing fake cannot fall through to a real client.
        for name in LOCAL_TOOLS:
            path = shutil.which(name)
            if path is None:
                raise RuntimeError(f"missing local tool {name}")
            (self.bin / name).symlink_to(Path(path).resolve())
        (self.bin / "python3").symlink_to(Path(sys.executable).resolve())
        for name in FAKES:
            target = self.bin / name
            shutil.copyfile(HERE / "fake.py", target)
            target.chmod(0o755)
        self.script = world / "respond.sh"
        self.script.write_bytes(source)
        self.state_path = world / "state.json"
        self.state_path.write_text(json.dumps(configmap(STATE_NAME)))
        self.orders_path = world / "orders.json"
        self.orders_path.write_text(json.dumps(configmap("upgrade-work-orders")))
        remediate = world / "remediate.sh"
        remediate.write_text("#!/bin/bash\nexit 99\n")
        remediate.chmod(0o755)
        # Build a fresh environment (including an isolated child HOME, because
        # respond.sh removes HOME/repo). No auth or Kubernetes variables from
        # the caller can survive, even in a logged-in session pod.
        self.env = {
            "PATH": str(self.bin), "HOME": str(world / "home"), "TMPDIR": str(world),
            "LC_ALL": "C", "TZ": "UTC", "REPLAY_WORLD": str(world),
            "CLAUDE_CODE_OAUTH_TOKEN": "offline-fixture",
            "PUSHOVER_TOKEN": "offline-fixture", "PUSHOVER_USER_KEY": "offline-fixture",
            "ALERTMANAGER_URL": "http://alertmanager.invalid",
            "RESPONDER_REPO_URL": "https://repo.invalid/fixture.git",
            "RESPONDER_REMEDIATE_SH": str(remediate), "RESPONDER_REMEDIATION_ENABLED": "1",
            "DEV_ENV_API_REACHED": "1",
            "DEV_ENV_API_CLIENT": str(world / "absent-client"),
            "DEV_ENV_API_TOKEN_FILE": str(world / "absent-token"),
        }
        assert not any(k == "KUBECONFIG" or k.startswith("KUBERNETES_") for k in self.env)
        # Check the resolution the actual script's interpreter will use.
        resolved = subprocess.check_output(
            ["/bin/bash", "-c", "command -v kubectl"], env=self.env, text=True).strip()
        assert resolved == str(self.bin / "kubectl")
        assert shutil.which("kubectl", path=self.env["PATH"]) == resolved
        self.cycles = 0

    @property
    def events(self):
        return [json.loads(line) for line in (self.world / "events.jsonl").read_text().splitlines()]

    @property
    def counts(self):
        return Counter(event["kind"] for event in self.events)

    @property
    def state(self):
        if not self.state_path.exists():
            return None
        return {key: json.loads(value)
                for key, value in json.loads(self.state_path.read_text())["data"].items()}

    @property
    def orders(self):
        return json.loads(self.orders_path.read_text())["data"]

    def cycle(self, now, alerts, *, read="ok", write_fail=False, action="investigate"):
        (self.world / "alerts.json").write_text(json.dumps(alerts))
        start = len(self.events)
        env = dict(self.env, REPLAY_NOW=str(int(now.timestamp())), REPLAY_READ=read,
                   REPLAY_WRITE_FAIL=str(int(write_fail)), REPLAY_ACTION=action)
        outcome = subprocess.run(["/bin/bash", str(self.script)], cwd=self.world,
                                 env=env, text=True, capture_output=True, timeout=30)
        self.cycles += 1
        events = self.events[start:]
        # Never print raw subprocess logs. A broken fake or unexpected command
        # must fail the replay even if respond.sh deliberately ignores its rc.
        assert not any(e["kind"] == "unexpected" for e in events), "unexpected fake invocation"
        assert outcome.returncode == 0, f"responder exited {outcome.returncode}"
        assert "command not found" not in outcome.stderr, "command missing from offline PATH"
        assert sum(e["kind"] == "poll" for e in events) == 1, "missing fake Alertmanager poll"
        assert any(e["kind"] == "kubectl" for e in events), "fake kubectl was not called"
        return outcome.stderr


class Checks:
    def __init__(self, name, expectation):
        self.name = name
        # The corrected set keeps the candidate's expectations wherever it does
        # not replace a case (A6), so it takes the candidate branches.
        self.candidate = expectation in ("candidate", "corrected")
        self.corrected = expectation == "corrected"
        self.passed = self.failed = 0

    def check(self, label, condition, detail=None):
        if condition:
            self.passed += 1
        else:
            self.failed += 1
        # A detail names only clock times, counts and state key kinds.
        suffix = f" [{detail}]" if detail is not None and not condition else ""
        print(f"{'PASS' if condition else 'FAIL'} {self.name}: {label}{suffix}", flush=True)

    def result(self):
        print(f"{self.name}: {self.passed} passed, {self.failed} failed", flush=True)


def initial_state(alert, when=FIRST):
    name = alert["labels"]["alertname"]
    hour = when.strftime("%Y-%m-%d-%H")
    return {
        incident_key(alert): claim(name, when),
        "cool.OOMKilled.media": claim(name, when),
        f"pages.{hour}": {"count": "1", "first_seen": str(int(when.timestamp()))},
    }


def receipt_for(state, alert):
    prefix = f"cool.{alert['labels']['alertname']}.workload."
    for key, entry in state.items():
        if key.startswith(prefix) and entry.get("initial_incident") == incident_key(alert):
            return key, entry
    return None, {}


def epoch(when):
    return str(int(when.timestamp()))


def check_receipt(checks, receipt, alert, when):
    expected = {
        **claim("OOMKilled", when),
        "schema": "haynes.responder-investigate/v1",
        "owner": "alert-responder", "initial_incident": incident_key(alert),
        "incident": incident_key(alert), "next_check": epoch(when + RECHECK),
        "reread_attempted": "0",
    }
    if checks.corrected:
        # A corrected receipt may add counters and a newer schema version; every
        # candidate field keeps its value and nothing is terminal yet.
        ok = (str(receipt.get("schema", "")).startswith("haynes.responder-investigate/")
              and all(receipt.get(k) == v for k, v in expected.items() if k != "schema")
              and not receipt.get("terminal"))
    else:
        ok = receipt == expected
    checks.check("durable responder ownership and pending next check", ok)


def workload_receipts(state, aname):
    prefix = f"cool.{aname}.workload."
    return {k: v for k, v in (state or {}).items()
            if k.startswith(prefix) and v.get("owner") == "alert-responder"}


def only_receipt(state, aname):
    receipts = workload_receipts(state, aname)
    return next(iter(receipts.values())) if len(receipts) == 1 else {}


def owned(receipt, current):
    # A3: a pending next check for the incident now firing, or a recorded reason.
    pending = (receipt.get("incident") == current and receipt.get("reread_attempted") == "0"
               and re.fullmatch(r"[1-9][0-9]*", str(receipt.get("next_check", ""))) is not None)
    return pending or bool(receipt.get("terminal"))


def diagnosed_keys(replay, fp, until):
    # Incident keys of every diagnosis (first or re-read) up to `until`.
    return {incident_key({"fingerprint": fp, "startsAt": e["startsAt"]})
            for e in replay.events if e["kind"] == "diagnosis" and e["now"] <= int(until.timestamp())}


def undiagnosed_claims(state, diagnosed):
    # A2: state_has reads any top-level incident key as handled, in main too.
    return sorted(k for k in (state or {}) if re.fullmatch(r"[a-f0-9]{12}", k) and k not in diagnosed)


def hm(when):
    return when.strftime("%H:%MZ")


def timeline(replay, plan, action="investigate"):
    """Run (time, alerts) cycles; per cycle keep the log, the (diagnoses, pages) delta and the state."""
    out = []
    for now, alerts in plan:
        before = replay.counts
        log = replay.cycle(now, alerts, action=action)
        after = replay.counts
        out.append((now, log, (after["diagnosis"] - before["diagnosis"], after["page"] - before["page"]),
                    replay.state))
    return out


def unresolved(replay, checks):
    alert = container_alert()
    replay.cycle(FIRST, [alert])
    before = replay.state
    if checks.candidate:
        receipt_key, receipt = receipt_for(before, alert)
        check_receipt(checks, receipt, alert, FIRST)
        checks.check("initial incident claim and page counter persisted",
                     before.get(incident_key(alert)) == claim("OOMKilled", FIRST)
                     and before.get("pages.2026-12-14-08", {}).get("count") == "1")
    else:
        checks.check("initial claim and cooldown and page counter persisted", before == initial_state(alert))
    skips = []
    rereads = []
    for cycle in range(1, 31):
        restarts = 2 + cycle * 7 // 6
        current = container_alert(restarts=restarts, recent=restarts - (2 + (cycle - 1) * 7 // 6))
        log = replay.cycle(FIRST + cycle * STEP, [current])
        skips.append(f"incident {incident_key(alert)} (OOMKilled) already handled" in log
                     and "handled=0" in log)
        rereads.append("unit OOMKilled (reread n=1" in log and "handled=1" in log)
    counts = replay.counts
    checks.check("31 polls including 30 ten-minute followups through 13:20Z", counts["poll"] == 31)
    checks.check("no order", counts["order"] == 0 and replay.orders == {})
    diagnoses = [e for e in replay.events if e["kind"] == "diagnosis"]
    if checks.candidate:
        checks.check("only the due cycle re-read; 29 other cycles skipped",
                     rereads == [cycle == 6 for cycle in range(1, 31)]
                     and skips == [cycle != 6 for cycle in range(1, 31)])
        checks.check("two diagnoses, one follow-up page", (counts["diagnosis"], counts["page"]) == (2, 1))
        checks.check("two post-diagnosis firing rechecks", counts["firing-recheck"] == 2)
        checks.check("re-read observed rising restarts at 09:20Z",
                     [(e["now"], e["restarts"]) for e in diagnoses] ==
                     [(int(FIRST.timestamp()), "2"), (int((FIRST + RECHECK).timestamp()), "9")])
        consumed = dict(receipt, reread_attempted="1", reread_at=epoch(FIRST + RECHECK))
        checks.check("the durable re-read budget was consumed without extending cooldown",
                     replay.state == dict(before, **{receipt_key: consumed}) if receipt_key else False)
        checks.check("only claim, schedule, page and re-read state writes", counts["state-write"] == 4)
    else:
        checks.check("all 30 later cycles skipped the same incident", all(skips))
        checks.check("one diagnosis, one follow-up page", (counts["diagnosis"], counts["page"]) == (1, 1))
        checks.check("one post-diagnosis firing recheck", counts["firing-recheck"] == 1)
        checks.check("no durable owner or next check; state unchanged after claim/page",
                     replay.state == initial_state(alert) and counts["state-write"] == 2)
        checks.check("only initial restart count reached diagnosis",
                     [e["restarts"] for e in diagnoses] == ["2"])


def refire(replay, checks):
    first = container_alert()
    replay.cycle(FIRST, [first])
    before = replay.state
    resolved = replay.cycle(FIRST + STEP, [])
    second = container_alert(starts=FIRST + STEP + timedelta(minutes=5), restarts=4)
    log = replay.cycle(FIRST + 2 * STEP, [second])
    checks.check("resolved cycle observed", "no active critical alerts in scope" in resolved)
    checks.check("same fingerprint and different incident key",
                 first["fingerprint"] == second["fingerprint"] and incident_key(first) != incident_key(second))
    checks.check("refire skipped by cooldown", "inside the 6h cooldown" in log and "handled=0" in log)
    checks.check("no second diagnosis or page", (replay.counts["diagnosis"], replay.counts["page"]) == (1, 1))
    if checks.candidate:
        key, initial = receipt_for(before, first)
        attached = dict(initial, incident=incident_key(second), next_check=epoch(FIRST + 2 * STEP + RECHECK))
        checks.check("new incident attached to the first receipt",
                     key is not None and replay.state.get(incident_key(second)) ==
                     dict(claim("OOMKilled", FIRST + 2 * STEP), investigate_receipt=key))
        checks.check("original cooldown and re-read budget retained; due time moves to new episode",
                     key is not None and replay.state.get(key) == attached)
        replay.cycle(FIRST + RECHECK, [second])
        checks.check("old due time does not re-read the refire", replay.counts["diagnosis"] == 1)
        replay.cycle(FIRST + 2 * STEP + RECHECK, [second])
        checks.check("attached refire re-read once at its new due time without another page",
                     (replay.counts["diagnosis"], replay.counts["page"]) == (2, 1))
        third = container_alert(starts=FIRST + 9 * STEP, restarts=12)
        replay.cycle(FIRST + 9 * STEP, [third])
        replay.cycle(FIRST + 15 * STEP, [third])
        checks.check("another refire attaches without replenishing the spent re-read",
                     key is not None and replay.state.get(incident_key(third), {}).get("investigate_receipt") == key
                     and replay.state.get(key, {}).get("reread_attempted") == "1"
                     and (replay.counts["diagnosis"], replay.counts["page"]) == (2, 1))
    else:
        checks.check("refire not attached or claimed; original state untouched",
                     incident_key(second) not in replay.state and replay.state == before)
    checks.check("no order", replay.orders == {} and replay.counts["order"] == 0)


def unresolved_corrected(replay, checks):
    # Case 1 under the corrected contract. The fixture's start time never changes
    # (the real rule's startsAt changes only if the alert resolves), so A3 still
    # allows exactly one re-read; the spent receipt must then say so.
    alert = container_alert()
    key = incident_key(alert)
    plan = [(FIRST, [alert])]
    for cycle in range(1, 31):
        restarts = 2 + cycle * 7 // 6
        plan.append((FIRST + cycle * STEP, [container_alert(
            restarts=restarts, recent=restarts - (2 + (cycle - 1) * 7 // 6))]))
    runs = timeline(replay, plan)
    check_receipt(checks, only_receipt(runs[0][3], "OOMKilled"), alert, FIRST)
    counts = replay.counts
    diagnoses = [e for e in replay.events if e["kind"] == "diagnosis"]
    later = runs[1:]
    checks.check("31 polls including 30 ten-minute followups through 13:20Z", counts["poll"] == 31)
    checks.check("no order", counts["order"] == 0 and replay.orders == {})
    checks.check("A3: one start time, so exactly one re-read, at the sixth later cycle (09:20Z); 29 cycles skip",
                 [delta for _, _, delta, _ in later] == [(1, 0) if c == 6 else (0, 0) for c in range(1, 31)]
                 and all("handled=0" in log for c, (_, log, _, _) in enumerate(later, 1) if c != 6))
    checks.check("two diagnoses, one follow-up page", (counts["diagnosis"], counts["page"]) == (2, 1))
    checks.check("re-read observed rising restarts at 09:20Z",
                 [(e["now"], e["restarts"]) for e in diagnoses] ==
                 [(int(FIRST.timestamp()), "2"), (int((FIRST + RECHECK).timestamp()), "9")])
    unowned = [hm(now) for now, _, _, state in runs if not owned(only_receipt(state, "OOMKilled"), key)]
    checks.check("A3: after every cycle the receipt holds a pending next check or a terminal reason",
                 unowned == [], f"unowned after {unowned[0]} and {len(unowned) - 1} later cycles" if unowned else None)
    final = only_receipt(replay.state, "OOMKilled")
    checks.check(f"A3: after the spent re-read the receipt records terminal reason {TERMINAL_SPENT}",
                 final.get("reread_attempted") == "1" and final.get("terminal") == TERMINAL_SPENT,
                 f"terminal={final.get('terminal')!r}")
    checks.check("A2: no top-level claim for an incident that was never diagnosed",
                 undiagnosed_claims(replay.state, diagnosed_keys(replay, alert["fingerprint"], plan[-1][0])) == [])


def refire_corrected(replay, checks):
    # Case 2 under the corrected contract. Its refire follows an observed quiet
    # cycle, and its third firing replaces the refire between two cycles. The
    # flap rule (README) treats every new start time as a new problem.
    first = container_alert()
    second = container_alert(starts=FIRST + STEP + timedelta(minutes=5), restarts=4)
    third = container_alert(starts=FIRST + 9 * STEP, restarts=12)
    t_refire, t_old_due, t_due = FIRST + 2 * STEP, FIRST + RECHECK, FIRST + 2 * STEP + RECHECK
    t_third, t_third_due = FIRST + 9 * STEP, FIRST + 15 * STEP
    plan = [(FIRST, [first]), (FIRST + STEP, []), (t_refire, [second]), (t_old_due, [second]),
            (t_due, [second]), (t_third, [third]), (t_third_due, [third])]
    runs = timeline(replay, plan)
    delta = {now: d for now, _, d, _ in runs}
    diagnoses = [(e["now"], e["startsAt"]) for e in replay.events if e["kind"] == "diagnosis"]
    checks.check("resolved cycle observed", "no active critical alerts in scope" in runs[1][1])
    checks.check("same fingerprint and different incident key",
                 first["fingerprint"] == second["fingerprint"] and incident_key(first) != incident_key(second))
    checks.check("A1: the refire after the quiet cycle (new start 08:35Z) is diagnosed and paged at 08:40Z",
                 delta[t_refire] == (1, 1) and (int(t_refire.timestamp()), second["startsAt"]) in diagnoses,
                 f"08:40Z diagnoses, pages = {delta[t_refire]}")
    checks.check("A3: the refire earns its own re-read at 09:40Z without a page; the old 09:20Z due time re-reads nothing",
                 delta[t_old_due] == (0, 0) and delta[t_due] == (1, 0))
    checks.check("A1: the third start (09:50Z), replacing the refire between two cycles, is diagnosed and paged at once",
                 delta[t_third] == (1, 1))
    checks.check("A3: the third start's own re-read runs at 10:50Z without a page", delta[t_third_due] == (1, 0))
    checks.check("consequence for case 2: five diagnoses (three start times, two re-reads) and three pages",
                 diagnoses == [(int(t.timestamp()), a["startsAt"]) for t, a in
                               ((FIRST, first), (t_refire, second), (t_due, second),
                                (t_third, third), (t_third_due, third))]
                 and replay.counts["page"] == 3)
    current = {FIRST: first, t_refire: second, t_old_due: second, t_due: second, t_third: third, t_third_due: third}
    unowned = [hm(now) for now, _, _, state in runs
               if now in current and not owned(only_receipt(state, "OOMKilled"), incident_key(current[now]))]
    checks.check("A3: after every firing cycle the receipt holds a pending next check or a terminal reason",
                 unowned == [], f"unowned after {', '.join(unowned)}" if unowned else None)
    leaks = [hm(now) for now, _, _, state in runs
             if undiagnosed_claims(state, diagnosed_keys(replay, first["fingerprint"], now))]
    checks.check("A2: no cycle leaves a top-level claim for an incident that was never diagnosed",
                 leaks == [], f"undiagnosed claim after {', '.join(leaks)}" if leaks else None)
    checks.check("no order", replay.orders == {} and replay.counts["order"] == 0)


def distinct(replay, checks):
    first = container_alert()
    replay.cycle(FIRST, [first])
    before = replay.state
    second = container_alert(pod="sonarr-abcde", container="sonarr", fp="0000000000000002",
                             starts=FIRST + timedelta(minutes=5))
    log = replay.cycle(FIRST + STEP, [first, second])
    checks.check("both workload alerts in scope", "2 in-scope critical alert(s) active" in log)
    if checks.candidate:
        first_key, first_receipt = receipt_for(before, first)
        second_key, second_receipt = receipt_for(replay.state, second)
        checks.check("distinct incident diagnosed in its own unit", "handled=1" in log)
        checks.check("both workloads diagnosed",
                     [e["labels"]["pod"] for e in replay.events if e["kind"] == "diagnosis"] == [LIDARR, "sonarr-abcde"])
        checks.check("two diagnoses and pages", (replay.counts["diagnosis"], replay.counts["page"]) == (2, 2))
        checks.check("independent keys and first receipt untouched",
                     first_key is not None and second_key is not None and first_key != second_key
                     and replay.state.get(first_key) == first_receipt
                     and replay.state.get(incident_key(second)) == claim("OOMKilled", FIRST + STEP))
        check_receipt(checks, second_receipt, second, FIRST + STEP)
        # The same pod may have a separate failing application container.
        third = container_alert(container="lidarr", fp="0000000000000003", starts=FIRST + STEP)
        replay.cycle(FIRST + 2 * STEP, [first, second, third])
        third_key, third_receipt = receipt_for(replay.state, third)
        checks.check("same pod different container also independently tracked",
                     third_key is not None and third_key not in (first_key, second_key)
                     and third_receipt.get("owner") == "alert-responder"
                     and (replay.counts["diagnosis"], replay.counts["page"]) == (3, 3))
    else:
        checks.check("distinct incident skipped by namespace cooldown",
                     f"incident {incident_key(second)} (OOMKilled@media) inside the 6h cooldown" in log
                     and "handled=0" in log)
        checks.check("only Lidarr diagnosed",
                     [e["labels"]["pod"] for e in replay.events if e["kind"] == "diagnosis"] == [LIDARR])
        checks.check("one diagnosis and page overall", (replay.counts["diagnosis"], replay.counts["page"]) == (1, 1))
        checks.check("no second claim, no independent durable record", replay.state == before
                     and incident_key(second) not in replay.state)
    checks.check("no order", replay.orders == {} and replay.counts["order"] == 0)


def storm(replay, checks):
    name = "FluxReconciliationFailure"
    alerts = [
        flux_alert("rook-ceph", "rook-ceph-cluster", "HelmRelease", "0000000000000011"),
        flux_alert("media", "media", "Kustomization", "0000000000000012"),
        flux_alert("database", "database", "Kustomization", "0000000000000013"),
    ]
    log = replay.cycle(FIRST, alerts)
    checks.check("three incidents collapsed at default threshold", f"unit {name} (storm n=3" in log)
    checks.check("one storm diagnosis", [e["storm"] for e in replay.events if e["kind"] == "diagnosis"] == [True])
    checks.check("all three incident claims persisted",
                 all(replay.state.get(incident_key(a)) == claim(name, FIRST) for a in alerts))
    checks.check("alertname-wide cooldown persisted", replay.state.get(f"cool.{name}._all") == claim(name, FIRST))
    before = replay.state
    late = flux_alert("ai", "ai", "Kustomization", "0000000000000014")
    log = replay.cycle(FIRST + STEP, alerts + [late])
    checks.check("late member in a new namespace skipped by storm cooldown",
                 f"incident {incident_key(late)} ({name}@ai) inside the 6h cooldown" in log)
    replay.cycle(FIRST + RECHECK, alerts + [late])
    checks.check("one diagnosis and page after repeat and late join",
                 (replay.counts["diagnosis"], replay.counts["page"]) == (1, 1))
    checks.check("initial claims and page count unchanged; no late claim", replay.state == before
                 and replay.state[f"pages.{FIRST.strftime('%Y-%m-%d-%H')}"]["count"] == "1")
    checks.check("no order", replay.orders == {} and replay.counts["order"] == 0)


def unreadable(replay, checks):
    # Keep a readable-on-disk empty map; inject failures in the API response.
    alert = container_alert()
    for mode in ("forbidden", "malformed"):
        before = replay.counts
        log = replay.cycle(FIRST, [alert], read=mode)
        delta = replay.counts - before
        checks.check(f"{mode} state treated as already handled",
                     "already handled" in log and "handled=0" in log)
        checks.check(f"{mode}: no diagnosis, page, order or state write",
                     not any(delta[k] for k in ("diagnosis", "page", "order", "state-write", "state-write-failed")))
    checks.check("state and orders still empty", replay.state == {} and replay.orders == {})


def claim_failure(replay, checks):
    alert = container_alert()
    for verb in ("replace", "create"):
        if verb == "create":
            replay.state_path.unlink()
        before = replay.state
        counts = replay.counts
        log = replay.cycle(FIRST, [alert], write_fail=True)
        delta = replay.counts - counts
        checks.check(f"fake {verb} failed once", delta["state-write-failed"] == 1
                     and replay.events[-1] == {"kind": "state-write-failed", "verb": verb})
        checks.check(f"{verb}: claim failure logged and no incident handled",
                     "could NOT durably claim" in log and "handled=0" in log)
        checks.check(f"{verb}: no diagnosis, page, order or successful write",
                     not any(delta[k] for k in ("diagnosis", "page", "order", "state-write")))
        checks.check(f"{verb}: no durable state change", replay.state == before and replay.orders == {})
    if checks.candidate:
        replay.cycle(FIRST, [alert])
        before = replay.state
        log = replay.cycle(FIRST + RECHECK, [alert], write_fail=True)
        checks.check("failed re-read claim prevents diagnosis and does not consume the schedule",
                     "could NOT durably claim" in log and replay.state == before
                     and (replay.counts["diagnosis"], replay.counts["page"]) == (1, 1))
        replay.cycle(FIRST + RECHECK + STEP, [alert])
        checks.check("successful subsequent re-read claim consumes attempt once",
                     (replay.counts["diagnosis"], replay.counts["page"]) == (2, 1)
                     and receipt_for(replay.state, alert)[1].get("reread_attempted") == "1")


def legacy(replay, checks):
    first = container_alert()
    entries = {key: json.dumps(value) for key, value in initial_state(first).items()}
    replay.state_path.write_text(json.dumps(configmap(STATE_NAME, entries)))
    second = container_alert(starts=FIRST + STEP)
    replay.cycle(FIRST + 2 * STEP, [second])
    checks.check("active pre-change namespace cooldown still protects refire",
                 replay.state == initial_state(first)
                 and (replay.counts["diagnosis"], replay.counts["page"]) == (0, 0))
    # At the six-hour boundary the old marker no longer suppresses a new
    # incident. This also demonstrates the compatibility window is bounded.
    replay.cycle(FIRST + timedelta(hours=6), [second])
    checks.check("legacy cooldown expires at original boundary",
                 incident_key(second) in replay.state
                 and (replay.counts["diagnosis"], replay.counts["page"]) == (1, 1))


def urgent_reread(replay, checks):
    alert = container_alert()
    replay.cycle(FIRST, [alert])
    replay.cycle(FIRST + RECHECK, [alert], action="urgent")
    checks.check("urgent re-read uses existing remediation handoff",
                 (replay.counts["diagnosis"], replay.counts["page"], replay.counts["order"]) == (2, 1, 1)
                 and len(replay.orders) == 1)
    checks.check("re-read budget already consumed", receipt_for(replay.state, alert)[1].get("reread_attempted") == "1")


def flux_distinct(replay, checks):
    first = flux_alert("ai", "fixture-shared", "Kustomization", "0000000000000021")
    second = flux_alert("media", "fixture-shared", "Kustomization", "0000000000000022")
    second["startsAt"] = utc(FIRST + timedelta(minutes=5))
    # The exporter namespace can coexist with the object namespace. The Flux
    # object's identity must use its exported namespace.
    for alert in (first, second):
        alert["labels"]["namespace"] = "flux-system"
    replay.cycle(FIRST, [first])
    replay.cycle(FIRST + STEP, [first, second])
    if checks.candidate:
        first_key, first_receipt = receipt_for(replay.state, first)
        second_key, second_receipt = receipt_for(replay.state, second)
        checks.check("both Flux objects diagnosed despite the common exporter namespace",
                     (replay.counts["diagnosis"], replay.counts["page"]) == (2, 2))
        checks.check("separate receipts use object namespace",
                     first_key is not None and second_key is not None and first_key != second_key
                     and first_receipt.get("owner") == second_receipt.get("owner") == "alert-responder"
                     and all(incident_key(alert) in replay.state for alert in (first, second)))
    else:
        checks.check("exporter namespace cooldown suppresses the other object",
                     (replay.counts["diagnosis"], replay.counts["page"]) == (1, 1))
        checks.check("only first Flux object claimed",
                     incident_key(first) in replay.state and incident_key(second) not in replay.state)


# Case 10: the 2026-12-25 ImageGenQueueStuck incident (UTC). The first claim's
# first_seen is 10:40:03 (its log line reads 10:40:04); every later cycle runs
# at the same offset, exactly ten minutes apart.
XMAS = datetime(2026, 12, 25, tzinfo=timezone.utc)
IMAGEGEN_FP = "00000000000000a1"
IMAGEGEN_A = XMAS.replace(hour=10, minute=39, second=42)     # promoted to critical
IMAGEGEN_B = XMAS.replace(hour=11, minute=24, second=53)     # re-raised critical
IMAGEGEN_WARN = XMAS.replace(hour=12, minute=43, second=51)  # de-escalated to warning
IMAGEGEN_C = XMAS.replace(hour=12, minute=49, second=51)     # the real new failure
IMAGEGEN_FIRST = XMAS.replace(hour=10, minute=40, second=3)
IMAGEGEN_COOL_END = IMAGEGEN_FIRST + timedelta(hours=6)      # 16:40:03


def imagegen_alert(starts):
    # Assumed labels. The real AppDaemon label set was not captured; the alert
    # names no pod, container or controller of the failing workload.
    return {
        "fingerprint": IMAGEGEN_FP, "startsAt": utc(starts),
        "labels": {"alertname": "ImageGenQueueStuck", "severity": "critical",
                   "namespace": "ai", "service": "image-generation"},
        "annotations": {"summary": "The image generation queue is stuck."},
        "status": {"state": "active"},
    }


def imagegen_firing(now):
    # The warning interval 12:43:51-12:49:51 contains no cycle (asserted by
    # the case), so no fixture serves the warning label set.
    if now < IMAGEGEN_B:
        return [imagegen_alert(IMAGEGEN_A)]
    if now < IMAGEGEN_WARN:
        return [imagegen_alert(IMAGEGEN_B)]
    assert now >= IMAGEGEN_C, "cycle inside the warning interval"
    return [imagegen_alert(IMAGEGEN_C)]


def imagegen_new_failure(replay, checks):
    name = "ImageGenQueueStuck"
    a, b, c = (imagegen_alert(s) for s in (IMAGEGEN_A, IMAGEGEN_B, IMAGEGEN_C))
    ka, kb, kc = (incident_key(x) for x in (a, b, c))
    times = [IMAGEGEN_FIRST + n * STEP for n in range(38)]          # 10:40:03..16:50:03
    a_cycles = [t for t in times if t < IMAGEGEN_B]                 # 10:40..11:20
    b_cycles = [t for t in times if IMAGEGEN_B <= t < IMAGEGEN_WARN]  # 11:30..12:40
    c_cycles = [t for t in times if t >= IMAGEGEN_C]                # 12:50..16:50
    c_cooling = [t for t in c_cycles if t < IMAGEGEN_COOL_END]      # 12:50..16:30
    at = {(t.hour, t.minute): t for t in times}
    assert not any(IMAGEGEN_WARN <= t < IMAGEGEN_C for t in times)

    def run(r, now, action="investigate"):
        before = r.counts
        log = r.cycle(now, imagegen_firing(now), action=action)
        after = r.counts
        return log, (after["diagnosis"] - before["diagnosis"], after["page"] - before["page"])

    def cooling(log, key):
        return f"incident {key} ({name}@ai) inside the 6h cooldown" in log and "handled=0" in log

    def handled(log, key):
        return f"incident {key} ({name}) already handled" in log and "handled=0" in log

    def owners(state):
        return [k for k, v in (state or {}).items() if "owner" in v or "next_check" in v]

    logs, deltas, states, snapshots = {}, {}, {}, {}
    for now in times:
        if now in (at[(12, 50)], IMAGEGEN_COOL_END):
            snapshots[now] = (replay.state_path.read_text(), replay.orders_path.read_text())
        logs[now], deltas[now] = run(replay, now)
        states[now] = replay.state
    diagnoses = [(e["now"], e["startsAt"]) for e in replay.events if e["kind"] == "diagnosis"]
    counts = replay.counts

    def fork(directory, snapshot):
        other = Replay(Path(directory), replay.script.read_bytes())
        other.state_path.write_text(snapshot[0])
        other.orders_path.write_text(snapshot[1])
        return other

    with tempfile.TemporaryDirectory(prefix="responder-replay-") as d1, \
            tempfile.TemporaryDirectory(prefix="responder-replay-") as d2:
        # Boundary: the 16:40 run one second earlier than its constant offset.
        edge = fork(d1, snapshots[IMAGEGEN_COOL_END])
        edge_runs = [run(edge, t) for t in (IMAGEGEN_COOL_END - timedelta(seconds=1), at[(16, 50)])]
        edge_diagnoses = [(e["now"], e["startsAt"]) for e in edge.events if e["kind"] == "diagnosis"]
        # (c) Every diagnosis from 12:50:03 returns urgent. The run stops at the
        # first cycle after the cooldown: a later cycle would reach the stale
        # order watchdog, which this replay does not fake.
        urgent = fork(d2, snapshots[at[(12, 50)]])
        if checks.corrected:
            # A corrected script files its order at 12:50:03, so the next cycle
            # would already reach the watchdog. Run that one cycle only.
            urgent_runs = [run(urgent, at[(12, 50)], action="urgent")]
        else:
            urgent_runs = [run(urgent, t, action="urgent") for t in c_cycles if t <= IMAGEGEN_COOL_END]
        urgent_counts, urgent_orders = urgent.counts, urgent.orders
        forks_used_fake = all(r.counts["kubectl"] >= r.cycles for r in (edge, urgent))

    checks.check("38 polls, 10:40:03 through 16:50:03; no cycle inside the warning interval",
                 counts["poll"] == 38 and len(c_cycles) == 25 and len(c_cooling) == 23)
    checks.check("10:40:03 claims firing A: one diagnosis and one follow-up page",
                 deltas[IMAGEGEN_FIRST] == (1, 1) and diagnoses[:1] == [(int(IMAGEGEN_FIRST.timestamp()), utc(IMAGEGEN_A))])
    checks.check("A skipped as already handled 10:50:03 through 11:20:03",
                 all(handled(logs[t], ka) and deltas[t] == (0, 0) for t in a_cycles[1:]))
    checks.check("no order in the investigate timeline", counts["order"] == 0 and replay.orders == {})
    checks.check("boundary and urgent forks used the fake kubectl on every cycle", forks_used_fake)
    if checks.corrected:
        t1130, t1230, t1250, t1350 = at[(11, 30)], at[(12, 30)], at[(12, 50)], at[(13, 50)]

        def current(t):
            return ka if t < IMAGEGEN_B else kb if t < IMAGEGEN_WARN else kc

        checks.check("A1: C (12:49:51) is diagnosed at 12:50:03, its first cycle, and paged once (investigate)",
                     deltas[t1250] == (1, 1) and (int(t1250.timestamp()), utc(IMAGEGEN_C)) in diagnoses,
                     f"12:50:03 diagnoses, pages = {deltas[t1250]}; C first diagnosed at "
                     + next((datetime.fromtimestamp(n, timezone.utc).strftime("%H:%M:%S")
                             for n, s in diagnoses if s == utc(IMAGEGEN_C)), "never"))
        checks.check("A1: an urgent verdict at 12:50:03 hands C off as one remediation order and no page",
                     len(urgent_runs) == 1 and urgent_runs[0][1] == (1, 0)
                     and urgent_counts["order"] == 1 and len(urgent_orders) == 1,
                     f"diagnoses, pages, orders = {(urgent_counts['diagnosis'], urgent_counts['page'], urgent_counts['order'])}")
        checks.check("A1 flap rule: B (11:24:53), which also replaced the firing between two cycles, "
                     "is diagnosed and paged at 11:30:03",
                     deltas[t1130] == (1, 1), f"11:30:03 diagnoses, pages = {deltas[t1130]}")
        checks.check("A3: B is re-read once at 12:30:03 and C once at 13:50:03, an hour after each diagnosis, "
                     "without a page", deltas[t1230] == (1, 0) and deltas[t1350] == (1, 0),
                     f"12:30:03 {deltas[t1230]}, 13:50:03 {deltas[t1350]}")
        unowned = [t.strftime("%H:%M:%S") for t in times if not owned(only_receipt(states[t], name), current(t))]
        checks.check("A3: after every cycle 10:40:03 through 16:50:03 the receipt holds a pending next check "
                     "or a terminal reason", unowned == [],
                     f"unowned after {unowned[0]} and {len(unowned) - 1} later cycles" if unowned else None)
        final = only_receipt(replay.state, name)
        checks.check(f"A3: C still fires after its re-read; the receipt records terminal reason {TERMINAL_SPENT}",
                     final.get("incident") == kc and final.get("terminal") == TERMINAL_SPENT,
                     f"terminal={final.get('terminal')!r}")
        seen = {t: {incident_key(imagegen_alert(datetime.strptime(s, "%Y-%m-%dT%H:%M:%SZ").replace(
                    tzinfo=timezone.utc))) for n, s in diagnoses if n <= int(t.timestamp())} for t in times}
        leaks = [t.strftime("%H:%M:%S") for t in times if undiagnosed_claims(states[t], seen[t])]
        checks.check("A2: no cycle leaves a top-level claim for an incident that was never diagnosed",
                     leaks == [], f"undiagnosed claim after {leaks[0]} and {len(leaks) - 1} later cycles"
                     if leaks else None)
        checks.check("five diagnoses (A, B, B re-read, C, C re-read) and three pages; none after 13:50:03",
                     diagnoses == [(int(t.timestamp()), utc(s)) for t, s in
                                   ((IMAGEGEN_FIRST, IMAGEGEN_A), (t1130, IMAGEGEN_B), (t1230, IMAGEGEN_B),
                                    (t1250, IMAGEGEN_C), (t1350, IMAGEGEN_C))]
                     and counts["page"] == 3, f"{counts['diagnosis']} diagnoses, {counts['page']} pages")
        checks.check("boundary: 16:40:02 and 16:50:03 runs diagnose nothing more",
                     all(delta == (0, 0) for _, delta in edge_runs) and edge_diagnoses == [])
    elif checks.candidate:
        rkey, receipt = receipt_for(states[IMAGEGEN_FIRST], a)
        t1130, t1230 = at[(11, 30)], at[(12, 30)]
        attached = dict(receipt, incident=kb, next_check=epoch(t1130 + RECHECK))
        spent = dict(attached, reread_attempted="1", reread_at=epoch(t1230))
        checks.check("10:40:03 receipt: owner alert-responder, next check 11:40:03",
                     receipt == {**claim(name, IMAGEGEN_FIRST), "schema": "haynes.responder-investigate/v1",
                                 "owner": "alert-responder", "initial_incident": ka, "incident": ka,
                                 "next_check": epoch(IMAGEGEN_FIRST + RECHECK), "reread_attempted": "0"})
        checks.check("11:30:03 attaches refire B and moves the unspent re-read to 12:30:03",
                     rkey is not None and cooling(logs[t1130], kb) and deltas[t1130] == (0, 0)
                     and states[t1130].get(kb) == dict(claim(name, t1130), investigate_receipt=rkey)
                     and states[t1130].get(rkey) == attached)
        checks.check("(a) no re-read at 11:40:03: B skipped as already handled 11:40:03 through 12:20:03",
                     all(handled(logs[t], kb) and deltas[t] == (0, 0) for t in b_cycles if t1130 < t < t1230))
        checks.check("(a) 12:30:03 re-reads B once; investigate again sends no page and spends the attempt",
                     f"unit {name} (reread n=1" in logs[t1230] and deltas[t1230] == (1, 0)
                     and diagnoses[1:] == [(int(t1230.timestamp()), utc(IMAGEGEN_B))]
                     and f"PAGE-SUPPRESSED ({name}): persistence re-read still says ACTION=investigate" in logs[t1230]
                     and rkey is not None and states[t1230].get(rkey) == spent)
        checks.check("12:40:03 skips B as already handled", handled(logs[at[(12, 40)]], kb))
        checks.check("12:50:03 attaches C to the spent receipt; its next check 12:30:03 is already past",
                     rkey is not None and cooling(logs[at[(12, 50)]], kc)
                     and states[at[(12, 50)]].get(kc) == dict(claim(name, at[(12, 50)]), investigate_receipt=rkey)
                     and states[at[(12, 50)]].get(rkey) == dict(spent, incident=kc))
        checks.check("(b) C gets no diagnosis or page at all 25 cycles 12:50:03 through 16:50:03, also after the cooldown",
                     all(deltas[t] == (0, 0) for t in c_cycles)
                     and all(handled(logs[t], kc) for t in c_cycles[1:]))
        checks.check("two diagnoses and one page in the whole run; no state write after 12:50:03",
                     (counts["diagnosis"], counts["page"]) == (2, 1) and replay.state == states[at[(12, 50)]])
        checks.check("boundary: a 16:40:02 run changes nothing; no diagnosis at 16:40:02 or 16:50:03",
                     all(handled(log, kc) and delta == (0, 0) for log, delta in edge_runs) and edge_diagnoses == [])
        checks.check("(c) urgent verdicts from 12:50:03: still no diagnosis, page or order through 16:40:03",
                     len(urgent_runs) == 24 and (urgent_counts["diagnosis"], urgent_counts["page"],
                                                 urgent_counts["order"]) == (0, 0, 0) and urgent_orders == {})
    else:
        pre_end = states[IMAGEGEN_COOL_END - STEP]
        t1640, t1650 = IMAGEGEN_COOL_END, at[(16, 50)]
        initial = {ka: claim(name, IMAGEGEN_FIRST), "cool.ImageGenQueueStuck.ai": claim(name, IMAGEGEN_FIRST),
                   "pages.2026-12-25-10": {"count": "1", "first_seen": epoch(IMAGEGEN_FIRST)}}
        checks.check("10:40:03 state: incident claim, namespace cooldown and page counter only",
                     states[IMAGEGEN_FIRST] == initial)
        checks.check("B skipped on the cooldown at all 8 cycles 11:30:03 through 12:40:03",
                     len(b_cycles) == 8 and all(cooling(logs[t], kb) and deltas[t] == (0, 0) for t in b_cycles))
        checks.check("C skipped on the cooldown at all 23 cycles 12:50:03 through 16:30:03",
                     all(cooling(logs[t], kc) and deltas[t] == (0, 0) for t in c_cooling))
        checks.check("one diagnosis and one page before 16:40:03",
                     tuple(map(sum, zip(*(deltas[t] for t in times if t < t1640)))) == (1, 1))
        checks.check("no owner or next-check record; B and C unclaimed through 16:30:03",
                     pre_end == initial and kb not in pre_end and kc not in pre_end and owners(pre_end) == [])
        checks.check("16:40:03 (first_seen + 6 h, strict test) diagnoses C once and pages",
                     f"unit {name} (single n=1" in logs[t1640] and deltas[t1640] == (1, 1)
                     and diagnoses[1:] == [(int(t1640.timestamp()), utc(IMAGEGEN_C))])
        checks.check("16:50:03 skips C as already handled; C claimed, cooldown restarted, still no owner",
                     handled(logs[t1650], kc) and deltas[t1650] == (0, 0)
                     and replay.state.get(kc) == claim(name, t1640)
                     and replay.state.get("cool.ImageGenQueueStuck.ai") == claim(name, t1640)
                     and owners(replay.state) == [] and (counts["diagnosis"], counts["page"]) == (2, 2))
        checks.check("boundary: with the 16:40 run at 16:40:02, C still cools and is first diagnosed at 16:50:03",
                     cooling(edge_runs[0][0], kc) and edge_runs[0][1] == (0, 0) and edge_runs[1][1] == (1, 1)
                     and edge_diagnoses == [(int(t1650.timestamp()), utc(IMAGEGEN_C))])
        checks.check("(c) urgent verdicts: 16:40:03 hands C off as one order instead of paging",
                     len(urgent_runs) == 24 and all(delta == (0, 0) for _, delta in urgent_runs[:-1])
                     and (urgent_counts["diagnosis"], urgent_counts["page"], urgent_counts["order"]) == (1, 0, 1)
                     and len(urgent_orders) == 1)


def responder_source(which):
    pinned = {"baseline": BASELINE, "candidate": CANDIDATE}
    if which in pinned:
        return subprocess.check_output(["git", "show", f"{pinned[which]}:{RESPONDER}"], cwd=ROOT)
    return (ROOT / RESPONDER).read_bytes()


def flap_caps(replay, checks):
    # Case 11 (corrected only): one container fires five times inside one six-hour
    # window, each firing but the last for seven cycles, with a quiet cycle between.
    # Written for NEW_START_CAP = REREAD_CAP = 3.
    starts = [START] + [FIRST + (8 * i - 1) * STEP + timedelta(minutes=5) for i in range(1, 5)]
    firing = {n: i for i in range(5) for n in range(8 * i, (8 * i + 7) if i < 4 else 38)}
    plan = [(FIRST + n * STEP, [container_alert(starts=starts[firing[n]])] if n in firing else [])
            for n in range(38)]
    keys = [incident_key(container_alert(starts=s)) for s in starts]
    runs = timeline(replay, plan)
    delta = [d for _, _, d, _ in runs]
    state = [s for _, _, _, s in runs]
    window_end = FIRST + COOLDOWN
    diagnoses = [(e["now"], e["startsAt"]) for e in replay.events if e["kind"] == "diagnosis"]
    checks.check("38 polls 08:20Z through 14:30Z; the window that began at 08:20Z ends at 14:20Z",
                 replay.counts["poll"] == 38 and plan[36][0] == window_end and len(starts) == NEW_START_CAP + 2)
    checks.check(f"A1 cap: S1, S2 and S3 (new starts 1 to NEW_START_CAP={NEW_START_CAP}) are each diagnosed "
                 "and paged at their first cycle", [delta[n] for n in (8, 16, 24)] == [(1, 1)] * 3,
                 f"09:40Z, 11:00Z, 12:20Z = {[delta[n] for n in (8, 16, 24)]}")
    checks.check("A3: A, S1 and S2 each get one re-read an hour after their diagnosis, without a page",
                 [delta[n] for n in (6, 14, 22)] == [(1, 0)] * 3,
                 f"09:20Z, 10:40Z, 12:00Z = {[delta[n] for n in (6, 14, 22)]}")
    capped = [only_receipt(state[n], "OOMKilled").get("terminal") for n in range(24, 31)]
    checks.check(f"A3 cap: S3 gets no re-read (REREAD_CAP={REREAD_CAP} used); its receipt records "
                 f"{TERMINAL_REREAD_CAP} from 12:20Z", delta[30] == (0, 0) and capped == [TERMINAL_REREAD_CAP] * 7,
                 f"13:20Z {delta[30]}, terminal at 12:20Z {capped[0]!r}")
    at_cap = only_receipt(state[32], "OOMKilled").get("terminal")
    checks.check(f"A1 cap: S4, the fourth new start in the window, is not diagnosed; the receipt records "
                 f"{TERMINAL_NEW_START_CAP}", all(delta[n] == (0, 0) for n in range(32, 36))
                 and at_cap == TERMINAL_NEW_START_CAP, f"13:40Z {delta[32]}, terminal {at_cap!r}")
    checks.check("A2 state: S4's attachment leaves no top-level claim while it is undiagnosed (13:40Z to 14:10Z)",
                 all(keys[4] not in state[n] for n in range(32, 36)))
    checks.check("A2 behaviour: S4, never diagnosed in the window, is diagnosed and paged at 14:20Z, "
                 "the first cycle after it", delta[36] == (1, 1) and delta[37] == (0, 0)
                 and (int(window_end.timestamp()), utc(starts[4])) in diagnoses, f"14:20Z = {delta[36]}")
    unowned = [hm(now) for n, (now, _, _, s) in enumerate(runs)
               if n in firing and not owned(only_receipt(s, "OOMKilled"), keys[firing[n]])]
    checks.check("A3: after every firing cycle the receipt holds a pending next check or a terminal reason",
                 unowned == [], f"unowned after {unowned[0]} and {len(unowned) - 1} later cycles" if unowned else None)
    leaks = [hm(now) for now, _, _, s in runs if undiagnosed_claims(s, diagnosed_keys(replay, "0000000000000001", now))]
    checks.check("A2: no cycle leaves a top-level claim for an incident that was never diagnosed",
                 leaks == [], f"undiagnosed claim after {leaks[0]} and {len(leaks) - 1} later cycles" if leaks else None)
    expected = [(0, 0), (6, 0), (8, 1), (14, 1), (16, 2), (22, 2), (24, 3), (36, 4)]
    checks.check("eight diagnoses and five pages; no order",
                 diagnoses == [(int(plan[n][0].timestamp()), utc(starts[i])) for n, i in expected]
                 and replay.counts["page"] == 5 and replay.counts["order"] == 0,
                 f"{replay.counts['diagnosis']} diagnoses, {replay.counts['page']} pages")


IDENTITY_PROGRAM = '["fingerprint", .fingerprint]'   # marks the candidate's identity jq


def refuse_identity_jq(replay):
    # Fault seam (A4): no alert input makes the identity jq fail, so this jq
    # refuses only the identity program and logs an event; every other call
    # runs the real jq unchanged.
    real = (replay.bin / "jq").resolve()
    (replay.bin / "jq").unlink()
    wrapper = replay.bin / "jq"
    wrapper.write_text(
        "#!/bin/bash\n"
        "for arg in \"$@\"; do\n"
        f"  case \"$arg\" in *'{IDENTITY_PROGRAM}'*)\n"
        "    printf '%s\\n' '{\"kind\": \"identity-fault\"}' >> \"$REPLAY_WORLD/events.jsonl\"; exit 5 ;;\n"
        "  esac\n"
        "done\n"
        f"exec '{real}' \"$@\"\n")
    wrapper.chmod(0o755)


def underivable_identity(replay, checks):
    # Case 12 (corrected only), A4. (i) The closest reachable input: no namespace,
    # no workload label and an empty fingerprint. (ii) A fault seam that makes the
    # identity derivation itself fail on an ordinary container alert.
    name = "FixtureNoIdentity"
    bare = {"fingerprint": "", "startsAt": utc(START),
            "labels": {"alertname": name, "severity": "critical"},
            "annotations": {"summary": "Fixture alert without workload identity."},
            "status": {"state": "active"}}
    refire = dict(bare, startsAt=utc(FIRST + STEP + timedelta(minutes=5)))
    runs = timeline(replay, [(FIRST, [bare]), (FIRST + STEP, []), (FIRST + 2 * STEP, [refire])])
    first_log, first_delta, after_first = runs[0][1], runs[0][2], runs[0][3]
    checks.check("A4 closest input: diagnosed and paged at its first cycle, never skipped for identity",
                 first_delta == (1, 1) and "could not derive workload identity" not in first_log)
    workload_keys = sorted(k for k in after_first if k.startswith(f"cool.{name}.workload."))
    checks.check(f"A4 closest input: falls back to main's cooldown key cool.{name}.<namespace> with no workload entry",
                 after_first.get(f"cool.{name}.") == claim(name, FIRST) and workload_keys == [],
                 f"{len(workload_keys)} workload entries, namespace key {'present' if f'cool.{name}.' in after_first else 'absent'}")
    checks.check("A4 closest input: a refire inside 6 h is skipped on that cooldown, as main does, and not claimed",
                 runs[2][2] == (0, 0) and "inside the 6h cooldown" in runs[2][1]
                 and incident_key(refire) not in replay.state)
    with tempfile.TemporaryDirectory(prefix="responder-replay-") as directory:
        faulty = Replay(Path(directory), replay.script.read_bytes())
        refuse_identity_jq(faulty)
        alert = container_alert()
        (_, log, fault_delta, fault_state), = timeline(faulty, [(FIRST, [alert])])
        faults = faulty.counts["identity-fault"]
        used_fake = faulty.counts["kubectl"] >= faulty.cycles
    checks.check("A4 identity failure: the alert is diagnosed and paged at its first cycle, not skipped",
                 fault_delta == (1, 1) and "could not derive workload identity" not in log,
                 f"diagnoses, pages = {fault_delta}; skip logged = {'could not derive workload identity' in log}")
    checks.check("A4 identity failure: the fallback writes main's namespace cooldown cool.OOMKilled.media",
                 fault_state.get("cool.OOMKilled.media") == claim("OOMKilled", FIRST))
    checks.check("A4 seam precondition: the identity program ran and was refused; the fork used the fake kubectl",
                 faults >= 1 and used_fake, f"{faults} refusals")


MAIN_FIELDS = {"alertname", "attempted", "first_seen"}


def main_shaped(key, value):
    # An entry the script at main itself writes: an incident claim, a namespace or
    # storm cooldown, or an hourly page counter, with exactly main's fields.
    if key.startswith("pages."):
        return set(value) == {"count", "first_seen"}
    if ".workload." in key:
        return False
    return (re.fullmatch(r"[a-f0-9]{12}", key) is not None or key.startswith("cool.")) and set(value) == MAIN_FIELDS


def revert_to_main(replay, checks):
    # Case 13 (corrected only), A5. Phase 1 runs the source script on a container
    # that fires five times in 90 minutes; phase 2 switches the same state file to
    # the script at main and continues, then runs two cycles near the state TTL.
    main_source = responder_source("baseline")
    # A at 08:20Z; S1 to S4 start five minutes after each quiet cycle; S4 fires
    # 09:40Z to 10:10Z; S5 starts at 10:25Z, after the quiet 10:20Z cycle.
    starts = [START] + [FIRST + (2 * i - 1) * STEP + timedelta(minutes=5) for i in range(1, 5)]
    phase1 = [(FIRST + n * STEP, [container_alert(starts=starts[n // 2])] if n % 2 == 0 or n == 9 else [])
              for n in range(10)]
    before_ttl, past_ttl = FIRST + STATE_TTL - timedelta(hours=1), FIRST + STATE_TTL + timedelta(hours=6)
    s4 = [container_alert(starts=starts[4])]
    phase2 = [(FIRST + 10 * STEP, s4), (FIRST + 11 * STEP, s4), (FIRST + 12 * STEP, []),
              (FIRST + 13 * STEP, [container_alert(starts=FIRST + 12 * STEP + timedelta(minutes=5))]),
              (before_ttl, [container_alert(starts=before_ttl - timedelta(minutes=5))]),
              (past_ttl, [container_alert(starts=past_ttl - timedelta(minutes=5))])]
    timeline(replay, phase1)
    switch_state = replay.state
    snapshot = json.loads(replay.state_path.read_text())
    orders = replay.orders_path.read_text()
    source_only = sorted(k for k, v in switch_state.items() if not main_shaped(k, v))
    receipts = sorted(workload_receipts(switch_state, "OOMKilled"))
    replay.script.write_bytes(main_source)     # the revert: same state, script at main
    actual = timeline(replay, phase2)
    with tempfile.TemporaryDirectory(prefix="responder-replay-") as d1, \
            tempfile.TemporaryDirectory(prefix="responder-replay-") as d2:
        # Reference: main on only the main-shaped entries of the switch state.
        reference = Replay(Path(d1), main_source)
        snapshot["data"] = {k: v for k, v in snapshot["data"].items() if main_shaped(k, json.loads(v))}
        reference.state_path.write_text(json.dumps(snapshot))
        reference.orders_path.write_text(orders)
        reference_runs = timeline(reference, phase2)
        # Counterfactual: the whole timeline under main.
        all_main = Replay(Path(d2), main_source)
        all_main_runs = timeline(all_main, phase1 + phase2)[len(phase1):]
        forks_used_fake = all(r.counts["kubectl"] >= r.cycles for r in (reference, all_main))
    got = [d for _, _, d, _ in actual]
    checks.check("A5 precondition: phase 1 left a responder-owned workload receipt that main never writes",
                 receipts != [] and set(receipts) <= set(source_only), f"{len(receipts)} receipts")
    checks.check("A5: main runs every post-switch cycle without failing closed or failing a claim",
                 all("UNREADABLE" not in log and "could NOT durably claim" not in log for _, log, _, _ in actual)
                 and replay.counts["state-write-failed"] == 0 and forks_used_fake)
    checks.check("A5: main decides every post-switch cycle as it would on only its own kind of entries",
                 got == [d for _, _, d, _ in reference_runs],
                 f"after revert {got}, main-shaped state only {[d for _, _, d, _ in reference_runs]}")
    extra = [(hm(now) if now.day == FIRST.day else now.strftime("%m-%d %H:%MZ"), (a[0] - b[0], a[1] - b[1]))
             for (now, _, a, _), (_, _, b, _) in zip(actual, all_main_runs) if a != b]
    checks.check("A5 revert cost: main cannot see the workload cooldown, so it diagnoses and pages the undiagnosed "
                 "S4 once at 10:00Z; no other post-switch cycle differs from main throughout",
                 extra == [("10:00Z", (1, 1))], f"differences from main throughout: {extra}")
    kept = actual[4][3]
    checks.check("A5: at 08:20Z + 167 h main's write keeps the receipt (pruning is by TTL, not by kind)",
                 receipts != [] and all(k in kept for k in receipts))
    final = actual[5][3]
    stale = sorted(k for k in final if switch_state.get(k) == final[k])   # unchanged since the switch
    checks.check("A5: past STATE_TTL_HOURS (168 h) main's TTL prune leaves only main-shaped entries from after the TTL",
                 all(main_shaped(k, v) for k, v in final.items()) and stale == [] and actual[5][2] == (1, 1),
                 f"{len(stale)} switch-time entries remain")


def storm_interaction(replay, checks):
    mixed_at = FIRST + 2 * STEP
    late_at = mixed_at + STEP
    last_at = late_at + STEP
    first = flux_alert("media", "replay-a", "Kustomization", "0000000000000061")
    refire = dict(first, startsAt=utc(mixed_at - timedelta(minutes=1)))
    other = [
        flux_alert("media", "replay-b", "Kustomization", "0000000000000062",
                   starts=mixed_at - timedelta(minutes=3)),
        flux_alert("media", "replay-c", "Kustomization", "0000000000000063",
                   starts=mixed_at - timedelta(minutes=2)),
    ]
    late = flux_alert("ai", "replay-d", "Kustomization", "0000000000000064",
                      starts=late_at - timedelta(minutes=1))
    last = flux_alert("database", "replay-e", "Kustomization", "0000000000000065",
                      starts=last_at - timedelta(minutes=1))
    mixed = [refire, *other]
    # Main's media cooldown keeps the mixed cycle free. This lets the test
    # keep the one-unit limit and test storm suppression independently of
    # two eligible diagnoses competing for the same cycle.
    # The two first-time incidents clear before the later arrivals.
    plan = [(FIRST, [first]), (FIRST + STEP, []), (mixed_at, mixed),
            (late_at, [refire, late]), (last_at, [refire, late, last])]

    def identity(alert):
        labels = alert["labels"]
        return labels["exported_namespace"], labels["name"], alert["startsAt"]

    def singleton_times(run):
        times = {}
        for event in run.events:
            if event["kind"] == "diagnosis" and not event["storm"]:
                times.setdefault(identity(event), event["now"])
        return times

    def cycle_times(times):
        return [hm(datetime.fromtimestamp(at, timezone.utc)) for at in times.values()]

    runs = timeline(replay, plan)
    actual = singleton_times(replay)
    with tempfile.TemporaryDirectory(prefix="responder-replay-") as directory:
        reference = Replay(Path(directory), responder_source("baseline"))
        timeline(reference, plan)
        expected = singleton_times(reference)
        checks.check("A7 reference: main diagnoses at 08:20Z, 08:50Z and 09:00Z",
                     expected == {identity(a): int(at.timestamp())
                                  for a, at in [(first, FIRST), (late, late_at), (last, last_at)]}
                     and reference.counts["diagnosis"] == 3,
                     f"main single diagnoses at {cycle_times(expected)}")
    checks.check("A7: every main diagnosis happens at the same cycle or earlier",
                 all(key in actual and actual[key] <= at for key, at in expected.items()),
                 f"main single diagnoses at {cycle_times(expected)}; source at {cycle_times(actual)}")
    checks.check("A7: the new start gets its own diagnosis at 08:40Z",
                 actual.get(identity(refire)) == int(mixed_at.timestamp()),
                 f"source single diagnoses at {cycle_times(actual)}")
    mixed_state = runs[2][3]
    _, receipt = receipt_for(mixed_state, first)
    checks.check("A7: the mixed cycle claims the new start and schedules its re-read",
                 mixed_state.get(incident_key(refire)) == claim("FluxReconciliationFailure", mixed_at)
                 and receipt.get("incident") == incident_key(refire)
                 and receipt.get("new_starts") == "1"
                 and receipt.get("next_check") == epoch(mixed_at + RECHECK))
    storm_count = sum(event["storm"] for event in replay.events if event["kind"] == "diagnosis")
    checks.check("A7: the mixed timeline creates no storm or alertname-wide cooldown",
                 storm_count == 0 and "cool.FluxReconciliationFailure._all" not in replay.state,
                 f"{storm_count} storm diagnoses")


def first_time_storm(replay, checks):
    name = "FluxReconciliationFailure"
    alerts = [
        flux_alert("media", "replay-b", "Kustomization", "0000000000000062"),
        flux_alert("database", "replay-c", "Kustomization", "0000000000000063"),
        flux_alert("ai", "replay-d", "Kustomization", "0000000000000064"),
    ]
    late = flux_alert("downloads", "replay-e", "Kustomization", "0000000000000065")
    plan = [(FIRST, alerts), (FIRST + STEP, [*alerts, late])]
    actual = timeline(replay, plan)
    with tempfile.TemporaryDirectory(prefix="responder-replay-") as directory:
        reference = Replay(Path(directory), responder_source("baseline"))
        expected = timeline(reference, plan)
        checks.check("A7 neighbor: same per-cycle diagnoses and pages as main",
                     [d for _, _, d, _ in actual] == [d for _, _, d, _ in expected] == [(1, 1), (0, 0)])
        checks.check("A7 neighbor: same persisted state as main after both cycles",
                     [state for _, _, _, state in actual] == [state for _, _, _, state in expected])
    checks.check("A7 neighbor: three first-time incidents get one storm diagnosis",
                 [e["storm"] for e in replay.events if e["kind"] == "diagnosis"] == [True])
    checks.check("A7 neighbor: all three claims and the storm cooldown persist, with no late claim",
                 all(replay.state.get(incident_key(a)) == claim(name, FIRST) for a in alerts)
                 and replay.state.get(f"cool.{name}._all") == claim(name, FIRST)
                 and incident_key(late) not in replay.state)


CASES = {
    "1-unresolved": unresolved,
    "2-refire": refire,
    "3-distinct": distinct,
    "4-storm": storm,
    "5-unreadable": unreadable,
    "6-claim-failure": claim_failure,
    "7-legacy-cooldown": legacy,
    "9-flux-distinct": flux_distinct,
    "10-imagegen-new-failure": imagegen_new_failure,
}
# The corrected set replaces cases 1 and 2, branches inside case 10, keeps the
# candidate's expectations for 3 to 9 (A6) and adds cases 11 to 15.
CORRECTED_CASES = {
    "1-unresolved": unresolved_corrected,
    "2-refire": refire_corrected,
    "8-urgent-reread": urgent_reread,
    "11-flap-caps": flap_caps,
    "12-underivable-identity": underivable_identity,
    "13-revert-to-main": revert_to_main,
    "14-storm-interaction": storm_interaction,
    "15-first-time-storm": first_time_storm,
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", choices=("baseline", "candidate", "working"), default="baseline",
                        help="pinned main script, pinned first candidate, or the working-tree script")
    parser.add_argument("--expect", choices=("baseline", "candidate", "corrected"), default="baseline",
                        help="which version's behavior to assert")
    args = parser.parse_args()
    source = responder_source(args.source)
    print(f"Source {args.source}, expectations {args.expect}, sha256 {hashlib.sha256(source).hexdigest()}", flush=True)
    passed = failed = 0
    cases = dict(CASES)
    if args.expect == "candidate":
        cases["8-urgent-reread"] = urgent_reread
    elif args.expect == "corrected":
        cases.update(CORRECTED_CASES)
    for name, case in sorted(cases.items(), key=lambda item: int(item[0].split("-", 1)[0])):
        checks = Checks(name, args.expect)
        try:
            with tempfile.TemporaryDirectory(prefix="responder-replay-") as directory:
                replay = Replay(Path(directory), source)
                case(replay, checks)
                checks.check("fake kubectl used on every cycle; real kubectl absent from PATH",
                             replay.counts["kubectl"] >= replay.cycles
                             and shutil.which("kubectl", path=replay.env["PATH"]) == str(replay.bin / "kubectl"))
        except (AssertionError, RuntimeError, subprocess.SubprocessError, KeyError, ValueError, OSError) as error:
            # Emit a bounded summary, without subprocess arguments or output.
            checks.check(f"replay aborted ({type(error).__name__})", False)
        checks.result()
        passed += checks.passed
        failed += checks.failed
    print(f"{passed} passed, {failed} failed", flush=True)
    return int(failed != 0)


if __name__ == "__main__":
    raise SystemExit(main())
