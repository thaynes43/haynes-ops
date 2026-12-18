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

    def cycle(self, now, alerts, *, read="ok", write_fail=False):
        (self.world / "alerts.json").write_text(json.dumps(alerts))
        start = len(self.events)
        env = dict(self.env, REPLAY_NOW=str(int(now.timestamp())), REPLAY_READ=read,
                   REPLAY_WRITE_FAIL=str(int(write_fail)))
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
    def __init__(self, name):
        self.name = name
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


def unresolved(replay, checks):
    alert = container_alert()
    replay.cycle(FIRST, [alert])
    checks.check("initial claim and cooldown and page counter persisted", replay.state == initial_state(alert))
    skips = []
    for cycle in range(1, 31):
        restarts = 2 + cycle * 7 // 6
        current = container_alert(restarts=restarts, recent=restarts - (2 + (cycle - 1) * 7 // 6))
        log = replay.cycle(FIRST + cycle * STEP, [current])
        skips.append(f"incident {incident_key(alert)} (OOMKilled) already handled" in log
                     and "handled=0" in log)
    counts = replay.counts
    checks.check("31 polls including 30 ten-minute followups through 13:20Z", counts["poll"] == 31)
    checks.check("all 30 later cycles skipped the same incident", all(skips))
    checks.check("one diagnosis, one follow-up page", (counts["diagnosis"], counts["page"]) == (1, 1))
    checks.check("one post-diagnosis firing recheck", counts["firing-recheck"] == 1)
    checks.check("no order", counts["order"] == 0 and replay.orders == {})
    checks.check("no durable owner or next check; state unchanged after claim/page",
                 replay.state == initial_state(alert) and counts["state-write"] == 2)
    checks.check("only initial restart count reached diagnosis",
                 [e["restarts"] for e in replay.events if e["kind"] == "diagnosis"] == ["2"])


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


CASES = {
    "1-unresolved": unresolved,
    "2-refire": refire,
    "3-distinct": distinct,
    "4-storm": storm,
    "5-unreadable": unreadable,
    "6-claim-failure": claim_failure,
}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--source", choices=("baseline", "working"), default="baseline",
                        help="pinned main script or the working-tree script")
    args = parser.parse_args()
    if args.source == "baseline":
        source = subprocess.check_output(["git", "show", f"{BASELINE}:{RESPONDER}"], cwd=ROOT)
    else:
        source = (ROOT / RESPONDER).read_bytes()
    print(f"Source {args.source}, sha256 {hashlib.sha256(source).hexdigest()}", flush=True)
    passed = failed = 0
    for name, case in CASES.items():
        checks = Checks(name)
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
