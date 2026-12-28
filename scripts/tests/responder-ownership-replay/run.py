#!/usr/bin/env python3
"""Run the actual responder with a controlled clock and local command fakes."""
import argparse
from collections import Counter
from datetime import datetime, timedelta, timezone
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
RESPONDER = Path("kubernetes/main/apps/upgrade-agent/alert-responder/app/resources/respond.sh")
BASELINE = "740cdee0d10490c0ace08ec1003a459bade3f36c"
START = datetime(2026, 12, 14, 8, 12, tzinfo=timezone.utc)
FIRST = START + timedelta(minutes=8)
STEP = timedelta(minutes=10)
RECHECK = 6 * STEP
LIDARR = "lidarr-5b899b4856-cnvdh"
STATE_NAME = "alert-responder-state"
FAKES = ("kubectl", "curl", "claude", "date", "git", "bash")
LOCAL_TOOLS = ("awk", "cut", "grep", "head", "jq", "mktemp", "rm", "sed",
               "sha256sum", "timeout", "tr")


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


def flux_alert(namespace, name, kind, fp):
    return {
        "fingerprint": fp, "startsAt": utc(START),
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
        self.candidate = expectation == "candidate"
        self.passed = self.failed = 0

    def check(self, label, condition):
        if condition:
            self.passed += 1
        else:
            self.failed += 1
        print(f"{'PASS' if condition else 'FAIL'} {self.name}: {label}", flush=True)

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
    checks.check("durable responder ownership and pending next check",
                 receipt == {
                     **claim("OOMKilled", when),
                     "schema": "haynes.responder-investigate/v1",
                     "owner": "alert-responder", "initial_incident": incident_key(alert),
                     "incident": incident_key(alert), "next_check": epoch(when + RECHECK),
                     "reread_attempted": "0",
                 })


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
    if checks.candidate:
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


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", choices=("baseline", "working"), default="baseline",
                        help="pinned main script or the working-tree script")
    parser.add_argument("--expect", choices=("baseline", "candidate"), default="baseline",
                        help="which version's behavior to assert")
    args = parser.parse_args()
    if args.source == "baseline":
        source = subprocess.check_output(["git", "show", f"{BASELINE}:{RESPONDER}"], cwd=ROOT)
    else:
        source = (ROOT / RESPONDER).read_bytes()
    print(f"Source {args.source}, expectations {args.expect}, sha256 {hashlib.sha256(source).hexdigest()}", flush=True)
    passed = failed = 0
    cases = dict(CASES)
    if args.expect == "candidate":
        cases["8-urgent-reread"] = urgent_reread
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
