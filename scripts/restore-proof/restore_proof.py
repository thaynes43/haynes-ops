#!/usr/bin/env python3
"""Reads the result of the OP560 practice restore.

  restore_proof.py status     state and duration of both restores
  restore_proof.py volume     read-only Job on the restored volume, then the same counts live
  restore_proof.py database   rows per table, restored and live
  restore_proof.py leftovers  anything of the practice restore that still exists

The only object it creates is the check Job (unprivileged, no Secret, no ServiceAccount
token, restored volume mounted read-only). Everything else is a read.
"""
import datetime
import json
import pathlib
import subprocess
import sys
import time

HA_NS, HA_LIVE, HA_TEST = "home-automation", "home-assistant", "home-assistant-restore-test"
DB_NS, DB_LIVE, DB_TEST = "downloads", "ytdrivarr-postgres16", "ytdrivarr-postgres16-restore-test"
JOB = f"{HA_TEST}-check"
IMAGE = ("docker.io/library/python:3.15-alpine"
         "@sha256:13776e2caf0d34b5e76aedb7cec8682d4912b694e2cfda15ec7391124c1d211b")
SCRIPT = pathlib.Path(__file__).with_name("check_volume.py")
COUNT_ROWS = """
select schemaname || '.' || relname,
       (xpath('/row/c/text()', query_to_xml(format('select count(*) as c from %I.%I', schemaname, relname),
                                            false, true, '')))[1]::text
from pg_stat_user_tables order by 1"""


def kubectl(*args, stdin=None, check=True):
    done = subprocess.run(["kubectl", *args], input=stdin, capture_output=True, text=True)
    if check and done.returncode:
        sys.exit(f"kubectl {' '.join(args[:4])}: {done.stderr.strip()[:400]}")
    return done.stdout


def get(kind, name, namespace):
    text = kubectl("get", kind, name, "-n", namespace, "-o", "json", "--ignore-not-found")
    return json.loads(text) if text.strip() else None


def when(text):
    return datetime.datetime.fromisoformat(text.replace("Z", "+00:00"))


def backup_start():
    """Start of the newest backup of the live volume, from its ReplicationSource."""
    status = get("replicationsource", f"{HA_LIVE}-aws", HA_NS)["status"]
    seconds, number = 0.0, ""
    for char in status["lastSyncDuration"]:
        if char.isdigit() or char == ".":
            number += char
        else:
            seconds += float(number) * {"h": 3600, "m": 60, "s": 1}[char]
            number = ""
    return when(status["lastSyncTime"]).timestamp() - seconds


def status():
    rd = get("replicationdestination", HA_TEST, HA_NS)
    if not rd:
        print("volume: no ReplicationDestination")
    else:
        state = rd.get("status", {})
        condition = (state.get("conditions") or [{}])[0]
        print("volume restore:", state.get("latestMoverStatus", {}).get("result", "running"),
              "| duration", state.get("lastSyncDuration"), "| ended", state.get("lastSyncTime"),
              "|", condition.get("reason"), condition.get("message"))
        for line in state.get("latestMoverStatus", {}).get("logs", "").splitlines():
            print("   ", line)
        claim = get("pvc", HA_TEST, HA_NS)
        print("restored claim:", claim["status"]["phase"] if claim else "absent")
    cluster = get("cluster.postgresql.cnpg.io", DB_TEST, DB_NS)
    if not cluster:
        print("database: no Cluster")
        return
    ready = next((c for c in cluster.get("status", {}).get("conditions", []) if c["type"] == "Ready"), {})
    print("database recovery:", cluster.get("status", {}).get("phase"), "| Ready", ready.get("status"))
    if ready.get("status") == "True":
        print("    seconds from creation to Ready:", int(
            (when(ready["lastTransitionTime"]) - when(cluster["metadata"]["creationTimestamp"])).total_seconds()))
    print("    backup section (must be absent):", "PRESENT" if cluster["spec"].get("backup") else "absent")


def job(before):
    return {
        "apiVersion": "batch/v1", "kind": "Job",
        "metadata": {"name": JOB, "namespace": HA_NS, "labels": {"app.kubernetes.io/name": JOB}},
        "spec": {
            "backoffLimit": 0, "activeDeadlineSeconds": 1500, "ttlSecondsAfterFinished": 3600,
            "template": {"metadata": {"labels": {"app.kubernetes.io/name": JOB}}, "spec": {
                "restartPolicy": "Never", "automountServiceAccountToken": False, "enableServiceLinks": False,
                # uid 0 because the volume's files belong to root. No fsGroup: it would
                # change ownership on the volume. Not privileged, volume read-only.
                "securityContext": {"runAsUser": 0, "runAsGroup": 0, "seccompProfile": {"type": "RuntimeDefault"}},
                "containers": [{
                    "name": "check", "image": IMAGE,
                    "command": ["python3", "-I", "-c", SCRIPT.read_text(), "/restored", str(before), "/scratch"],
                    "resources": {"requests": {"cpu": "250m", "memory": "256Mi"},
                                  "limits": {"cpu": "2", "memory": "1Gi"}},
                    "securityContext": {"allowPrivilegeEscalation": False, "readOnlyRootFilesystem": True,
                                        "capabilities": {"drop": ["ALL"], "add": ["DAC_OVERRIDE"]}},
                    "volumeMounts": [{"name": "restored", "mountPath": "/restored", "readOnly": True},
                                     {"name": "scratch", "mountPath": "/scratch"}],
                }],
                "volumes": [
                    {"name": "restored", "persistentVolumeClaim": {"claimName": HA_TEST, "readOnly": True}},
                    {"name": "scratch", "emptyDir": {"sizeLimit": "16Gi"}}],
            }},
        },
    }


def live_counts(before):
    return json.loads(kubectl("exec", "-i", "-n", HA_NS, f"deploy/{HA_LIVE}", "-c", "app", "--", "nice", "-n", "19",
                              "python3", "-I", "-", "/config", str(before), stdin=SCRIPT.read_text()))


def volume():
    before = int(backup_start()) - 600
    kubectl("create", "-f", "-", stdin=json.dumps(job(before)))
    print("Job", JOB, "created; waiting")
    for _ in range(160):
        state = get("job", JOB, HA_NS).get("status", {})
        if state.get("succeeded") or state.get("failed"):
            break
        time.sleep(10)
    lines = kubectl("logs", "-n", HA_NS, f"job/{JOB}", "-c", "check").strip().splitlines()
    if not state.get("succeeded"):
        sys.exit("check Job did not succeed: " + " / ".join(lines[-3:])[:600])
    show(json.loads(lines[-1]), live_counts(before))


def show(test, live):
    sides = [bytes.fromhex(side.pop("buckets")) for side in (test, live)]
    pairs = [(sides[0][i:i + 3], sides[1][i:i + 3]) for i in range(0, len(sides[0]), 3)]
    print(f"{'':34}{'restored':>24}{'live now':>24}")
    for key in sorted(set(test) | set(live)):
        if key not in ("groups", "exists", "recorder", "storage_json"):
            print(f"{key:34}{test.get(key)!s:>24}{live.get(key)!s:>24}")
    for key in ("exists", "recorder", "groups"):
        for name in sorted(set(test.get(key, {})) | set(live.get(key, {}))):
            print(f"{key + ' ' + name:34.34}{test.get(key, {}).get(name)!s:>24}{live.get(key, {}).get(name)!s:>24}")
    for side, data in (("restored", test), ("live", live)):
        print(f"storage_json {side}: {data['storage_json']['parsed']} parsed,",
              "not JSON:", data["storage_json"]["not_json"] or "none")
    print("files older than a week, compared in", len(pairs), "groups by name, size, time and content:",
          sum(a == b for a, b in pairs), "groups identical")


def rows(cluster):
    pod = get("cluster.postgresql.cnpg.io", cluster, DB_NS)["status"]["currentPrimary"]
    text = kubectl("exec", "-n", DB_NS, pod, "-c", "postgres", "--", "env", "PGOPTIONS=-c default_transaction_read_only=on",
                   "psql", "-U", "postgres", "-d", "ytdrivarr", "-XAt", "-F", " ", "-c", COUNT_ROWS)
    system = kubectl("exec", "-n", DB_NS, pod, "-c", "postgres", "--", "psql", "-U", "postgres", "-XAt", "-F", " ", "-c",
                     "select system_identifier, (select timeline_id from pg_control_checkpoint()) from pg_control_system()")
    return dict(line.split() for line in text.strip().splitlines()), system.split()


def database():
    (test, test_id), (live, live_id) = rows(DB_TEST), rows(DB_LIVE)
    print(f"{'table':34}{'restored':>12}{'live now':>12}")
    for name in sorted(set(test) | set(live)):
        print(f"{name:34}{test.get(name, '-'):>12}{live.get(name, '-'):>12}")
    print("same database system identifier:", test_id[0] == live_id[0], "| timeline", test_id[1], "and", live_id[1])
    conditions = get("cluster.postgresql.cnpg.io", DB_LIVE, DB_NS)["status"]["conditions"]
    print("live cluster:", {c["type"]: c["status"] for c in conditions if c["type"] in ("Ready", "ContinuousArchiving")})


def leftovers():
    found = 0
    for namespace, prefix in ((HA_NS, HA_TEST), (DB_NS, DB_TEST)):
        for kind in ("kustomization.kustomize.toolkit.fluxcd.io", "replicationdestination", "cluster.postgresql.cnpg.io",
                     "job", "pod", "pvc", "volumesnapshot", "service", "serviceaccount"):
            for item in json.loads(kubectl("get", kind, "-n", namespace, "-o", "json"))["items"]:
                name = item["metadata"]["name"]
                if prefix in name or name.startswith("vs-prime"):
                    found += 1
                    print(namespace, kind.split(".")[0], name)
    for item in json.loads(kubectl("get", "pv", "-o", "json"))["items"]:
        claim = item["spec"].get("claimRef", {}).get("name", "")
        if "restore-test" in claim:
            found += 1
            print("pv", item["metadata"]["name"], "of", claim, item["status"]["phase"])
    print("leftovers:", found)


if __name__ == "__main__":
    commands = {"status": status, "volume": volume, "database": database, "leftovers": leftovers}
    if len(sys.argv) != 2 or sys.argv[1] not in commands:
        sys.exit(__doc__)
    commands[sys.argv[1]]()
