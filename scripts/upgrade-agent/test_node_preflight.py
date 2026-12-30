#!/usr/bin/env python3
"""Offline tests of node_preflight.py (OpenProject #582).

fixtures/node-preflight-healthy.json holds the recorded answers of one healthy day for
talosm03. Each case changes one fact in a copy of them. The fake answers only the exact
commands that were recorded, so a changed command fails here until it is recorded again.
fixtures/node-preflight-talosctl-1.13.json holds the same four tables from a talosctl 1.13,
which shows addresses where 1.14 shows node names. Nothing here reaches a cluster.
"""

from __future__ import annotations

import contextlib
import copy
import importlib.util
import io
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
CLI = HERE / "node_preflight.py"
HEALTHY = json.loads((HERE / "fixtures" / "node-preflight-healthy.json").read_text(encoding="utf-8"))
NODE = HEALTHY["node"]
CLIENT_113 = json.loads((HERE / "fixtures" / "node-preflight-talosctl-1.13.json").read_text(encoding="utf-8"))["reads"]

spec = importlib.util.spec_from_file_location("node_preflight", CLI)
np = importlib.util.module_from_spec(spec)
spec.loader.exec_module(np)


def stamp(offset: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(time.time() + offset))


def healthy() -> dict:
    """The recorded answers, with the two ages that would grow with the calendar made fresh."""
    fx = copy.deepcopy(HEALTHY)
    fx["reads"]["ceph"]["answer"]["status"]["ceph"]["lastChecked"] = stamp(-30)
    fx["reads"]["omni-backup"]["answer"][0]["spec"]["lastbackuptime"]["seconds"] = int(time.time()) - 7200
    return fx


def healthy_113() -> dict:
    """The healthy day with the tables that talosctl 1.13.14 really printed."""
    fx = healthy()
    for read, rows in copy.deepcopy(CLIENT_113).items():
        fx["reads"][read]["answer"] = rows
    return fx


def show_addresses(fx: dict) -> None:
    """Rewrite the NODE column of the tables as talosctl 1.13 prints it, after a case has changed them."""
    address = {n["metadata"]["name"]: n["status"]["addresses"][0]["address"] for n in answer(fx, "nodes")["items"]}
    for read in CLIENT_113:
        rows = answer(fx, read)
        cut = re.match(r"NODE +", rows[0]).end()
        shown = [address.get(r[:cut].strip(), r[:cut].strip()) for r in rows]
        width = max(map(len, shown)) + 3
        rows[:] = [node.ljust(width) + r[cut:] for node, r in zip(shown, rows)]


def as_text(answer) -> str:
    if isinstance(answer, dict):
        return json.dumps(answer)
    return "\n".join(x if isinstance(x, str) else json.dumps(x, indent=2) for x in answer) + "\n"


# ── ways to change one fact ────────────────────────────────────────────────────────────

def answer(fx: dict, read: str):
    return fx["reads"][read]["answer"]


def item(fx: dict, read: str, name: str) -> dict:
    return next(i for i in answer(fx, read)["items"] if i["metadata"]["name"] == name)


def machine(fx: dict, name: str) -> dict:
    return next(m for m in answer(fx, "omni-machines")
                if m["metadata"]["labels"]["omni.sidero.dev/hostname"] == name)


def set_ready(thing: dict, status: str) -> None:
    thing["status"]["conditions"] = [{"type": "Ready", "status": status}]


def metric(fx: dict, read: str, **labels) -> dict:
    return next(s for s in answer(fx, read)["data"]["result"]
                if all(s["metric"].get(k) == v for k, v in labels.items()))


def ceph_warns(fx: dict, health: str, **details) -> None:
    status = answer(fx, "ceph")["status"]["ceph"]
    status["health"] = health
    status["details"].update({k: {"message": v, "severity": health} for k, v in details.items()})


def lines(fx: dict, read: str, keep) -> None:
    """Drop the table rows for which keep(columns) is false. The header stays."""
    rows = answer(fx, read)
    rows[1:] = [r for r in rows[1:] if keep(r.split())]


def replace(fx: dict, read: str, node: str, old: str, new: str) -> None:
    rows = answer(fx, read)
    hit = [i for i, r in enumerate(rows) if r.startswith(node + " ") and old in r]
    assert hit, (read, node, old)
    for i in hit:
        rows[i] = rows[i].replace(old, new)


def add_pod(fx: dict, name: str, owner: str | None, **pod_spec) -> None:
    namespace, short = name.split("/")
    meta = {"name": short, "namespace": namespace, "labels": pod_spec.pop("labels", {})}
    if owner:
        meta["ownerReferences"] = [{"apiVersion": "v1", "kind": owner, "name": "x"}]
    answer(fx, "pods")["items"].append(
        {"metadata": meta, "spec": {"nodeName": NODE, **pod_spec}, "status": {"phase": "Running", "conditions": []}})


def add_activity(fx: dict, expires: str) -> None:
    answer(fx, "activities")["items"].append(
        {"metadata": {"name": "act-1", "namespace": "dev-env-system"},
         "spec": {"declaredBy": "session/other", "description": "restart mosquitto", "scope": ["database"],
                  "expiresAt": expires}})


def set_order(fx: dict, status: str) -> None:
    answer(fx, "work-orders")["data"]["wo-1"] = json.dumps({"status": status})


def hold_lock(fx: dict, **data) -> None:
    answer(fx, "change-lock")["data"].update({"holder": "upgrade-night/x", "phase": "merging", **data})


def plex_event(fx: dict, app: str, session: int, what: str, second: int = 0) -> None:
    ns = str((int(time.time()) - 60 + second) * 10**9)
    answer(fx, "plex-sessions")["data"]["result"].append(
        {"stream": {"app": app}, "values": [[ns, f"x - INFO :: Tautulli ActivityHandler :: Session {session} {what}"]]})


def plex_restarted(fx: dict, *sent: str) -> None:
    """Two pods of plex in the traffic numbers, in this order."""
    data = answer(fx, "plex-traffic")["data"]
    data["result"] = [s for s in data["result"] if s["metric"]["pod"].startswith("plexops-")] + [
        {"metric": {"pod": f"plex-6d6c9d6568-{n}aaaa"}, "value": [0, v]} for n, v in enumerate(sent)]


def v1_busy(fx: dict) -> None:
    answer(fx, "v1-cpu")["data"]["result"][0]["value"][1] = "0.4"


def budget(fx: dict, name: str, **status) -> None:
    item(fx, "budgets", name)["status"].update(status)


def database(fx: dict, **status) -> None:
    item(fx, "databases", "postgres16")["status"].update(status)


def not_receiving(fx: dict, *pods: str) -> None:
    for pod in pods:
        metric(fx, "database-streams", pod=pod)["value"][1] = "0"


def node_of(fx: dict, name: str) -> dict:
    return item(fx, "nodes", name)


def cordon(fx: dict, *names: str) -> None:
    for name in names:
        node_of(fx, name)["spec"] = {"unschedulable": True, "taints": [
            {"key": "node.kubernetes.io/unschedulable", "effect": "NoSchedule"}]}


PIN = {"nodeSelector": {"kubernetes.io/hostname": NODE}}
LOCAL = {"volumes": [{"persistentVolumeClaim": {"claimName": "postgres16-1"}}]}

# check -> [(what is wrong, change, words in the reason)]. Each turns exactly that check red.
RED = {
    "nodes": [
        ("a node is not Ready", lambda f: set_ready(node_of(f, "talosm05"), "Unknown"), "talosm05 is not Ready"),
        ("a node is cordoned", lambda f: cordon(f, "talosm05"), "talosm05 is cordoned"),
        ("Talos is stuck in booting", lambda f: machine(f, "talosm04")["spec"].update(stage=1),
         "talosm04 is not up in Omni (stage 1"),
        ("Omni says not ready", lambda f: machine(f, "talosm04")["spec"].update(ready=False),
         "talosm04 is not up in Omni (stage 4, ready False)"),
        ("a machine has no node", lambda f: answer(f, "omni-machines").append(
            {"metadata": {"labels": {"omni.sidero.dev/hostname": "talosw05"}}, "spec": {"ready": True, "stage": 4}}),
         "talosw05 is in Omni but not in Kubernetes"),
        ("a node has no machine", lambda f: answer(f, "omni-machines").remove(machine(f, "talosw02")),
         "talosw02 is in Kubernetes but not in Omni"),
    ],
    "ceph": [
        ("a warning that is not listed", lambda f: ceph_warns(f, "HEALTH_WARN", RECENT_CRASH="1 daemon crashed"),
         "HEALTH_WARN: RECENT_CRASH (1 daemon crashed)"),
        ("an error", lambda f: ceph_warns(f, "HEALTH_ERR", OSD_FULL="1 full osd"), "HEALTH_ERR: OSD_FULL"),
        ("an error without a detail", lambda f: ceph_warns(f, "HEALTH_ERR"), "HEALTH_ERR: no detail given"),
        ("a flag besides noout", lambda f: ceph_warns(f, "HEALTH_WARN", OSDMAP_FLAGS="noout,norecover flag(s) set"),
         "OSDMAP_FLAGS (noout,norecover flag(s) set)"),
        ("placement groups are not clean", lambda f: metric(f, "ceph-metrics", __name__="ceph_pg_clean", pool_id="1")
         .update(value=[0, "125"]), "3 of 265 placement groups are not active and clean"),
        ("placement groups are not active", lambda f: metric(f, "ceph-metrics", __name__="ceph_pg_active", pool_id="1")
         .update(value=[0, "127"]), "1 of 265 placement groups are not active and clean"),
        ("a disk of another node is down", lambda f: metric(f, "ceph-metrics", __name__="ceph_osd_up", ceph_daemon="osd.7")
         .update(value=[0, "0"]), "osd.7 on talosm05 is down"),
        ("a monitor of another node is down", lambda f: metric(
            f, "ceph-metrics", __name__="ceph_mon_quorum_status", ceph_daemon="mon.b").update(value=[0, "0"]),
         "mon.b on talosm02 is down"),
        ("a monitor is gone", lambda f: answer(f, "ceph-metrics")["data"]["result"].remove(metric(
            f, "ceph-metrics", __name__="ceph_mon_quorum_status", ceph_daemon="mon.b")), "only 4 of 5 monitors exist"),
    ],
    "etcd": [
        ("a member is gone", lambda f: (lines(f, "etcd-members", lambda r: r[2] != "talosm02"),
                                        lines(f, "etcd-status", lambda r: r[0] != "talosm02")),
         "talosm02 is not an etcd member"),
        ("a member is left over", lambda f: answer(f, "etcd-members").append(
            answer(f, "etcd-members")[1].replace("0c40e2f3b237be6c   talosm05", "0c40e2f3b237be6d   talosm06")),
         "member talosm06 is not a control-plane node"),
        ("a member does not answer", lambda f: lines(f, "etcd-status", lambda r: r[0] != "talosm02"),
         "member talosm02 does not answer"),
        ("a member reports an error", lambda f: replace(f, "etcd-status", "talosm02", "3.6.0     ", "3.6.0     NOSPACE"),
         "member talosm02 is not healthy (NOSPACE)"),
        ("a member is a learner", lambda f: replace(f, "etcd-status", "talosm02", "false", "true "),
         "member talosm02 is not healthy (learner)"),
        ("two leaders", lambda f: replace(f, "etcd-status", "talosm02", "ee9acfc4fbce3d79", "c3ba6a785416f2c1"),
         "do not agree on one leader (2 answers)"),
        ("no leader", lambda f: [replace(f, "etcd-status", n, ")   ee9acfc4fbce3d79", ")   0000000000000000")
                                 for n in ("talosm01", "talosm02", "talosm03", "talosm04", "talosm05")],
         "do not agree on one leader (1 answers)"),
        ("no quorum without the node", lambda f: lines(f, "etcd-status", lambda r: r[0] in (NODE, "talosm04", "talosm05")),
         f"no quorum without {NODE}: 2 members left, 3 needed"),
    ],
    "backup": [
        ("the backup is old", lambda f: answer(f, "omni-backup")[0]["spec"]["lastbackuptime"].update(
            seconds=int(time.time()) - 25 * 3600), "older than 24 hours"),
        ("the last attempt failed", lambda f: answer(f, "omni-backup")[0]["spec"].update(error="no route to S3"),
         "attempt failed: no route to S3"),
        ("the last attempt has the state error", lambda f: answer(f, "omni-backup")[0]["spec"].update(status=2),
         "attempt failed: no detail given"),
    ],
    "budgets": [
        ("a budget allows nothing", lambda f: budget(f, "dev-env-operator", disruptionsAllowed=0, currentHealthy=1),
         "budget dev-env-system/dev-env-operator allows 0 disruptions for dev-env-operator-"),
        ("a database copy is not ready", lambda f: database(f, readyInstances=2), "postgres16 has 2 of 3 copies ready"),
        ("the primary is already moving", lambda f: database(f, targetPrimary="postgres16-7"),
         "already moving its primary to postgres16-7"),
        ("no replica is streaming", lambda f: not_receiving(f, "postgres16-7", "postgres16-11"),
         "no healthy, streaming replica on another node"),
        ("the only streaming replica is not Ready", lambda f: (
            not_receiving(f, "postgres16-7"), set_ready(item(f, "database-pods", "postgres16-11"), "False")),
         "no healthy, streaming replica on another node"),
        ("a replica is on this node too", lambda f: item(f, "database-pods", "postgres16-7")["spec"].update(nodeName=NODE),
         "only 1 of 2 replicas on other nodes"),
    ],
    "pods": [
        ("a dev-env session", lambda f: add_pod(f, "dev-agents/some-session", "AgentSession"),
         "dev-env sessions here (1): dev-agents/some-session"),
        ("a pod without a controller", lambda f: add_pod(f, "ai/bare", None), "ai/bare has no controller"),
        ("a pod pinned by node name", lambda f: add_pod(f, "ai/new-app", "ReplicaSet", **PIN),
         "ai/new-app can run on no other node"),
        ("a pod pinned by affinity", lambda f: add_pod(f, "ai/new-app", "ReplicaSet", affinity={"nodeAffinity": {
            "requiredDuringSchedulingIgnoredDuringExecution": {"nodeSelectorTerms": [{"matchExpressions": [
                {"key": "kubernetes.io/hostname", "operator": "In", "values": [NODE]}]}]}}}),
         "ai/new-app can run on no other node"),
        ("a pod whose other node has a taint", lambda f: add_pod(f, "ai/new-app", "ReplicaSet", affinity={"nodeAffinity": {
            "requiredDuringSchedulingIgnoredDuringExecution": {"nodeSelectorTerms": [{"matchExpressions": [
                {"key": "kubernetes.io/hostname", "operator": "In", "values": [NODE, "talosw04"]}]}]}}}),
         "ai/new-app can run on no other node"),
        ("a pod with a local volume", lambda f: add_pod(f, "database/new-db-1", "Cluster", **LOCAL),
         "database/new-db-1 can run on no other node (local volume)"),
    ],
    "activity": [
        ("a declared activity", lambda f: add_activity(f, stamp(600)), "declared activity act-1 by session/other"),
        ("a claimed work order", lambda f: set_order(f, "claimed"), "work order wo-1 is claimed"),
        ("a pending work order", lambda f: set_order(f, "pending"), "work order wo-1 is pending"),
        ("the change lock is held", lambda f: hold_lock(f, expires_at=stamp(600)), "change lock is held by upgrade-night/x"),
    ],
    "plex": [
        ("a stream on plexops", lambda f: plex_event(f, "tautulli", 58, "started by user x"), "open streams on plexops: 1"),
        ("a stream on plex", lambda f: plex_event(f, "tautulli-k8plex", 3, "started by user x"), "open streams on plex: 1"),
        ("the same number stopped on the other server", lambda f: (
            plex_event(f, "tautulli", 58, "started by user x"), plex_event(f, "tautulli-k8plex", 58, "stopped.", 5)),
         "open streams on plexops: 1"),
        ("traffic that Tautulli did not log", lambda f: answer(f, "plex-traffic")["data"]["result"][0].update(
            value=[0, "900000"]), "sends 900 kB/s"),
        ("the old pod of a restarted Plex was busy", lambda f: plex_restarted(f, "900000", "10"), "plex sends 900 kB/s"),
        ("the new pod of a restarted Plex is busy", lambda f: plex_restarted(f, "10", "900000"), "plex sends 900 kB/s"),
    ],
    "multus": [
        ("the shim is gone", lambda f: lines(f, "cni-bin", lambda r: (r[0], r[-1]) != ("talosm01", "multus-shim")),
         "talosm01 lacks multus-shim"),
        ("the shim is empty", lambda f: replace(f, "cni-bin", "talosm01", "52318892   Dec 28 22:15:05   "
                                                "system_u:object_r:cni_plugin_t:s0   multus-shim",
                                                "0          Dec 28 22:15:05   "
                                                "system_u:object_r:cni_plugin_t:s0   multus-shim"),
         "talosm01 lacks multus-shim"),
        ("a plugin is gone", lambda f: lines(f, "cni-bin", lambda r: (r[0], r[-1]) != (NODE, "macvlan")),
         f"{NODE} lacks macvlan"),
        ("the config is gone", lambda f: lines(f, "cni-conf", lambda r: (r[0], r[-1]) != ("talosm02", "00-multus.conf")),
         "talosm02 does not use multus: the first file in /etc/cni/net.d is 05-cilium.conflist"),
        ("the pod is not Ready", lambda f: set_ready(answer(f, "multus-pods")["items"][0], "False"), "has no Ready multus pod"),
        ("a node has no pod", lambda f: answer(f, "multus-pods")["items"].pop(0), "has no Ready multus pod"),
    ],
}

# Not a fault: the check stays green, and so does the result.
GREEN = [
    ("noout is set for the node work", lambda f: ceph_warns(f, "HEALTH_WARN", OSDMAP_FLAGS="noout flag(s) set")),
    ("only the muted Ceph warnings", lambda f: ceph_warns(f, "HEALTH_WARN")),
    ("a budget without a pod here allows nothing", lambda f: budget(f, "outline", disruptionsAllowed=0)),
    ("one of two replicas does not stream", lambda f: not_receiving(f, "postgres16-7")),
    ("an expired activity", lambda f: add_activity(f, stamp(-60))),
    ("an expired change lock", lambda f: hold_lock(f, expires_at=stamp(-60))),
    ("a work order that is done", lambda f: set_order(f, "done")),
    ("a stream that stopped", lambda f: (plex_event(f, "tautulli", 58, "started by user x"),
                                         plex_event(f, "tautulli", 58, "stopped.", 5))),
    ("a pod that can move", lambda f: add_pod(f, "ai/new-app", "ReplicaSet", nodeSelector={
        "topology.kubernetes.io/zone": "m"})),
    ("a finished session", lambda f: (add_pod(f, "dev-agents/done", "AgentSession"),
                                      answer(f, "pods")["items"][-1]["status"].update(phase="Succeeded"))),
    ("no v1 pod at all", lambda f: (v1_busy(f), answer(f, "v1-pods").update(items=[]))),
    ("no WebSocket line in 30 days", lambda f: answer(f, "plex-watcher")["data"].update(result=[])),
]

# The answer came, but it does not settle the question.
UNKNOWN = {
    "ceph": [
        ("the status is old", lambda f: answer(f, "ceph")["status"]["ceph"].update(lastChecked=stamp(-3600)),
         "the Ceph status is 60 minutes old"),
        ("no metrics", lambda f: answer(f, "ceph-metrics")["data"].update(result=[]), "answer not understood"),
    ],
    "etcd": [("no rows", lambda f: lines(f, "etcd-status", lambda r: False), "could not read etcd-status: the answer is empty")],
    "backup": [("no backup yet", lambda f: answer(f, "omni-backup")[0]["spec"]["lastbackuptime"].update(seconds=0),
                "the backup time makes no sense")],
    "budgets": [
        ("a budget is not up to date", lambda f: budget(f, "dev-env-operator", observedGeneration=0),
         "budget dev-env-system/dev-env-operator is not up to date"),
        ("no streaming numbers", lambda f: answer(f, "database-streams")["data"].update(result=[]),
         "no streaming numbers for the replicas of postgres16"),
        ("the database is not listed", lambda f: answer(f, "databases").update(items=[]), "answer not understood")],
    "activity": [
        ("dev-env v1 worked today", v1_busy, "its declarations need exec to read"),
        ("no v1 numbers", lambda f: answer(f, "v1-cpu")["data"].update(result=[]), "no CPU numbers for the dev-env v1 pod"),
        ("a new work order status", lambda f: set_order(f, "thinking"), "unknown status 'thinking'"),
        ("a lock without an end", lambda f: hold_lock(f), "answer not understood"),
    ],
    "plex": [
        ("Tautulli is silent", lambda f: answer(f, "plex-events")["data"]["result"].pop(0), "for 24 hours, so its streams"),
        ("Tautulli lost Plex", lambda f: answer(f, "plex-watcher")["data"]["result"].append(
            {"stream": {"app": "tautulli"}, "values": [[str(time.time_ns()), "x Tautulli WebSocket :: Connection has closed."]]}),
         "tautulli is not connected to plexops"),
        ("no traffic numbers", lambda f: answer(f, "plex-traffic")["data"]["result"].pop(0), "no network numbers for"),
    ],
    "multus": [("one node did not answer", lambda f: lines(f, "cni-conf", lambda r: r[0] != "talosw02"),
                "could not read the network files of talosw02")],
}

# read -> the checks that are unknown without it.
NEEDED_BY = {
    "nodes": set(np.CHECKS), "talosconfig": {"etcd", "multus"},
    "omni-machines": {"nodes"}, "omni-backup": {"backup"},
    "etcd-members": {"etcd"}, "etcd-status": {"etcd"},
    "ceph": {"ceph"}, "ceph-metrics": {"ceph"},
    "pods": {"budgets", "pods"}, "volumes": {"pods"}, "budgets": {"budgets"},
    "databases": {"budgets"}, "database-pods": {"budgets"}, "database-streams": {"budgets"},
    "activities": {"activity"}, "work-orders": {"activity"}, "change-lock": {"activity"},
    "v1-pods": {"activity"}, "v1-cpu": {"activity"},
    "plex-sessions": {"plex"}, "plex-watcher": {"plex"}, "plex-events": {"plex"}, "plex-traffic": {"plex"},
    "multus-pods": {"multus"}, "cni-bin": {"multus"}, "cni-conf": {"multus"},
}


class NodePreflightTest(unittest.TestCase):
    maxDiff = None

    def setUp(self) -> None:
        self.real = np.run_command
        self.addCleanup(setattr, np, "run_command", self.real)

    def run_main(self, fx: dict, *args: str, fail: dict | None = None):
        """Returns (exit code, the --json result)."""
        fail, asked = fail or {}, []
        known = {tuple(r["argv"]): (name, r["answer"]) for name, r in fx["reads"].items()}

        def fake(argv, seconds):
            key = tuple("TALOSCONFIG" if a.endswith("/talosconfig") else a for a in argv)
            asked.append(key)
            self.assertIn(key, known, "this command was not recorded")
            name, recorded = known[key]
            return fail[name] if name in fail else (0, as_text(recorded), "")

        np.run_command = fake
        out = io.StringIO()
        with contextlib.redirect_stdout(out):
            code = np.main(["--node", NODE, "--json", *args])
        self.assertEqual(len(asked), len(set(asked)), "a command ran twice")
        return code, json.loads(out.getvalue())

    def states(self, result: dict) -> dict:
        return {c["name"]: c["state"] for c in result["checks"] if c["state"] != "green"}

    def reason(self, result: dict, check: str) -> str:
        return next(c["reason"] for c in result["checks"] if c["name"] == check)

    # exit 0

    def test_healthy_day_is_green(self) -> None:
        code, result = self.run_main(healthy())
        self.assertEqual(self.states(result), {})
        self.assertEqual((code, result["exit"], result["verdict"]), (0, 0, "green"))
        self.assertEqual([c["name"] for c in result["checks"]], list(np.CHECKS))
        value = {c["name"]: c["value"] for c in result["checks"]}
        self.assertEqual((value["nodes"]["ready"], value["nodes"]["omni_running"]), (9, 9))
        self.assertEqual((value["ceph"]["pgs"], value["ceph"]["pgs_clean"], value["ceph"]["disks"]), (265, 265, 10))
        self.assertEqual((value["etcd"]["healthy"], value["etcd"]["left_without_node"], value["etcd"]["quorum"]), (5, 4, 3))
        self.assertEqual((value["backup"]["hours"], value["budgets"]["covering"]), (2.0, 5))
        self.assertEqual(sorted(value["budgets"]["primary_can_move_to"]), ["postgres16-11", "postgres16-7"])
        self.assertIn("database/postgres16-1", value["pods"]["stays"])
        self.assertEqual(value["multus"], {"nodes": 8, "good": 8})

    def test_not_a_fault(self) -> None:
        for what, change in GREEN:
            with self.subTest(what):
                fx = healthy()
                change(fx)
                code, result = self.run_main(fx)
                self.assertEqual((code, self.states(result)), (0, {}))

    def test_talosctl_113_gives_the_same_result(self) -> None:
        code, result = self.run_main(healthy_113())
        self.assertEqual((code, self.states(result)), (0, {}))
        _, names = self.run_main(healthy())
        for check in ("etcd", "multus"):
            self.assertEqual(self.reason(result, check), self.reason(names, check))
        # The rewritten tables of the cases below look like the real ones.
        rewritten = healthy()
        show_addresses(rewritten)
        for read, rows in CLIENT_113.items():
            with self.subTest(read):
                self.assertEqual(rows[0].split(), answer(rewritten, read)[0].split())
                self.assertEqual({r[:16] for r in rows}, {r[:16] for r in answer(rewritten, read)})

    # exit 1

    def assert_red(self, check: str) -> None:
        for what, change, words in RED[check]:
            with self.subTest(what):
                fx = healthy()
                change(fx)
                code, result = self.run_main(fx)
                self.assertEqual(self.states(result), {check: "red"}, self.reason(result, check))
                self.assertEqual((code, result["verdict"]), (1, "red"))
                self.assertIn(words, self.reason(result, check))

    def test_nodes_red(self) -> None:
        self.assert_red("nodes")

    def test_ceph_red(self) -> None:
        self.assert_red("ceph")

    def test_etcd_red(self) -> None:
        self.assert_red("etcd")

    def test_backup_red(self) -> None:
        self.assert_red("backup")

    def test_budgets_red(self) -> None:
        self.assert_red("budgets")

    def test_pods_red(self) -> None:
        self.assert_red("pods")

    def test_activity_red(self) -> None:
        self.assert_red("activity")

    def test_plex_red(self) -> None:
        self.assert_red("plex")

    def test_multus_red(self) -> None:
        self.assert_red("multus")

    def test_talosctl_113_finds_the_same_faults(self) -> None:
        for check in ("etcd", "multus"):
            for what, change, _ in RED[check]:
                with self.subTest(f"{check}: {what}"):
                    fx = healthy()
                    change(fx)
                    _, names = self.run_main(fx)
                    show_addresses(fx)
                    code, result = self.run_main(fx)
                    self.assertEqual((code, self.states(result)), (1, {check: "red"}))
                    self.assertEqual(self.reason(result, check), self.reason(names, check))

    def test_every_check_has_a_red_case(self) -> None:
        self.assertEqual(set(RED), set(np.CHECKS))

    def test_replicas_on_cordoned_nodes_cannot_take_over(self) -> None:
        fx = healthy()
        cordon(fx, "talosw02", "talosw03")
        code, result = self.run_main(fx)
        self.assertEqual((code, self.states(result)), (1, {"nodes": "red", "budgets": "red"}))
        self.assertIn("no healthy, streaming replica on another node", self.reason(result, "budgets"))

    def test_a_working_v1_pod_on_this_node_is_a_session(self) -> None:
        fx = healthy()
        v1_busy(fx)
        add_pod(fx, "dev/dev-env-1", "ReplicaSet", labels={"app.kubernetes.io/name": "dev-env"})
        code, result = self.run_main(fx)
        self.assertEqual((code, self.states(result)), (1, {"pods": "red", "activity": "unknown"}))

    # exit 2

    def test_a_read_that_fails_makes_its_checks_unknown(self) -> None:
        self.assertEqual(set(NEEDED_BY), set(HEALTHY["reads"]))
        self.assertEqual(set().union(*(v for k, v in NEEDED_BY.items() if k != "nodes")), set(np.CHECKS))
        for read, checks in NEEDED_BY.items():
            for how, broken in (("refused", (1, "", "Error from server (Forbidden): no\n")),
                                ("no answer in time", (124, "", "no answer in 20 s")), ("empty", (0, "", ""))):
                if (read, how) in (("talosconfig", "empty"),):  # it prints nothing when it works
                    continue
                with self.subTest(f"{read}: {how}"):
                    code, result = self.run_main(healthy(), fail={read: broken})
                    self.assertEqual(self.states(result), dict.fromkeys(checks, "unknown"))
                    self.assertEqual((code, result["verdict"]), (2, "unknown"))
                    if how == "refused":
                        for check in checks:
                            self.assertIn("Error from server (Forbidden)", self.reason(result, check))

    def test_an_answer_that_does_not_settle_it_is_unknown(self) -> None:
        for check, cases in UNKNOWN.items():
            for what, change, words in cases:
                with self.subTest(f"{check}: {what}"):
                    fx = healthy()
                    change(fx)
                    code, result = self.run_main(fx)
                    self.assertEqual((code, self.states(result)), (2, {check: "unknown"}))
                    self.assertIn(words, self.reason(result, check))

    def test_a_row_of_no_known_node_is_unknown(self) -> None:
        """Whichever client: a NODE that is not exactly one node of the cluster is never counted."""
        checks = {"etcd-members": "etcd", "etcd-status": "etcd", "cni-bin": "multus", "cni-conf": "multus"}
        self.assertEqual(set(checks), set(CLIENT_113))
        for start, known, strange in ((healthy, "talosm02", "talosm99"), (healthy_113, "192.168.40.59", "192.0.2.99"),
                                      (healthy_113, "192.168.40.59", "")):
            for read, check in checks.items():
                with self.subTest(f"{read}: {strange or 'empty'}"):
                    fx = start()
                    rows = answer(fx, read)
                    row = next(i for i, r in enumerate(rows) if r.startswith(known + " "))
                    rows[row] = strange.ljust(len(known)) + rows[row][len(known):]
                    code, result = self.run_main(fx)
                    self.assertEqual((code, self.states(result)), (2, {check: "unknown"}))
                    self.assertIn(f"could not read {read}: {strange or 'an empty name'} in the NODE column belongs to no node",
                                  self.reason(result, check))

    def test_an_address_must_be_the_internal_ip_of_one_node(self) -> None:
        for what, change, words in (
                ("two nodes have it", lambda n: n[1]["status"].update(addresses=n[0]["status"]["addresses"]), "belongs to"),
                ("it is an external address", lambda n: n[1]["status"]["addresses"][0].update(type="ExternalIP"),
                 "192.168.40.59 in the NODE column belongs to no node"),
                ("the node has no address", lambda n: n[1]["status"].pop("addresses"),
                 "192.168.40.59 in the NODE column belongs to no node")):
            with self.subTest(what):
                fx = healthy_113()
                change(answer(fx, "nodes")["items"])
                code, result = self.run_main(fx)
                self.assertEqual((code, self.states(result)), (2, {"etcd": "unknown", "multus": "unknown"}))
                self.assertIn(words, self.reason(result, "etcd"))

    def test_red_wins_over_unknown(self) -> None:
        fx = healthy()
        cordon(fx, "talosm05")
        code, result = self.run_main(fx, fail={"omni-backup": (1, "", "no")})
        self.assertEqual((code, result["verdict"]), (1, "red"))
        self.assertEqual(self.states(result), {"nodes": "red", "backup": "unknown"})

    def test_an_unreadable_source_does_not_hide_a_red_one(self) -> None:
        fx = healthy()
        add_activity(fx, stamp(600))
        code, result = self.run_main(fx, fail={"work-orders": (1, "", "no")})
        self.assertEqual((code, self.states(result)), (1, {"activity": "red"}))
        self.assertIn("could not read work-orders", self.reason(result, "activity"))

    # --own and --accept

    def test_own_work_is_not_a_conflict(self) -> None:
        fx = healthy()
        add_activity(fx, stamp(600))
        set_order(fx, "claimed")
        hold_lock(fx, expires_at=stamp(600))
        code, result = self.run_main(fx, "--own", "act-1", "--own", "wo-1", "--own", "upgrade-night/x")
        self.assertEqual((code, self.states(result), result["own"]), (0, {}, ["act-1", "wo-1", "upgrade-night/x"]))

    def test_accept_covers_one_check_and_keeps_its_state(self) -> None:
        fx = healthy()
        add_pod(fx, "dev-agents/some-session", "AgentSession")
        code, result = self.run_main(fx, "--accept", "pods", "Tom closed it")
        self.assertEqual((code, result["verdict"], self.states(result)), (0, "green", {"pods": "red"}))
        self.assertEqual({c["name"]: c["accepted"] for c in result["checks"] if c["accepted"]}, {"pods": "Tom closed it"})
        cordon(fx, "talosm05")
        code, _ = self.run_main(fx, "--accept", "pods", "Tom closed it")
        self.assertEqual(code, 1)
        code, _ = self.run_main(healthy(), "--accept", "backup", "made one by hand", fail={"omni-backup": (1, "", "no")})
        self.assertEqual(code, 0)

    def test_wrong_arguments_stop_before_any_read(self) -> None:
        np.run_command = lambda *a: self.fail("a read ran")
        for args in ([], ["--node", NODE, "--accept", "pods"], ["--node", NODE, "--accept", "pods", " "],
                     ["--node", NODE, "--accept", "weather", "sunny"]):
            with self.subTest(args), contextlib.redirect_stderr(io.StringIO()), self.assertRaises(SystemExit) as stop:
                np.main(args)
            self.assertEqual(stop.exception.code, 2)

    def test_a_node_that_does_not_exist(self) -> None:
        known = healthy()["reads"]
        np.run_command = lambda argv, s: (0, as_text(known["nodes"]["answer"]) if argv[0] == "kubectl" else "", "")
        err = io.StringIO()
        with contextlib.redirect_stderr(err), self.assertRaises(SystemExit) as stop:
            np.main(["--node", "talosm99"])
        self.assertEqual(stop.exception.code, 2)
        self.assertIn("no node 'talosm99'", err.getvalue())

    # the commands

    def test_every_command_only_reads(self) -> None:
        for name, read in HEALTHY["reads"].items():
            with self.subTest(name):
                argv = read["argv"]
                if argv[0] == "kubectl":
                    self.assertEqual(argv[1], "get")
                    self.assertFalse([a for a in argv if "secret" in a.lower()])
                elif argv[0] == "omnictl":
                    self.assertIn(argv[1], ("get", "talosconfig"))
                else:
                    self.assertEqual(argv[:4], ["talosctl", "--talosconfig", "TALOSCONFIG", "-n"])
                    self.assertIn(argv[5:], (["etcd", "members"], ["etcd", "status"],
                                             ["ls", "-l", "/opt/cni/bin"], ["ls", "-l", "/etc/cni/net.d"]))

    def test_a_read_has_a_time_limit(self) -> None:
        started = time.monotonic()
        code, _, err = np.run_command(["sleep", "30"], 0.2)
        self.assertLess(time.monotonic() - started, 5)
        self.assertEqual((code, err), (124, "no answer in 0.2 s"))
        self.assertEqual(np.run_command(["no-such-program-582"], 1)[0], 127)


FAKE = """#!{python} -IB
import json, os, sys
argv = [os.path.basename(sys.argv[0])] + ["TALOSCONFIG" if a.endswith("/talosconfig") else a for a in sys.argv[1:]]
for argv_, text in json.load(open(os.environ["NODE_PREFLIGHT_FAKE"], encoding="utf-8")):
    if argv_ == argv:
        sys.stdout.write(text)
        sys.exit(0)
sys.exit("not recorded")
"""


class ProcessTest(unittest.TestCase):
    """The shipped script as a process, with fake programs on PATH."""

    def run_cli(self, fx: dict, *args: str) -> subprocess.CompletedProcess[str]:
        with tempfile.TemporaryDirectory() as tmp:
            for name in ("kubectl", "omnictl", "talosctl"):
                program = Path(tmp) / name
                program.write_text(FAKE.format(python=sys.executable), encoding="utf-8")
                program.chmod(program.stat().st_mode | stat.S_IXUSR)
            answers = Path(tmp) / "answers.json"
            answers.write_text(json.dumps([[r["argv"], as_text(r["answer"])] for r in fx["reads"].values()]),
                               encoding="utf-8")
            env = {"PATH": f"{tmp}{os.pathsep}/usr/bin{os.pathsep}/bin", "HOME": tmp, "NODE_PREFLIGHT_FAKE": str(answers)}
            return subprocess.run([sys.executable, "-I", "-B", str(CLI), "--node", NODE, *args], env=env,
                                  capture_output=True, text=True, timeout=60, check=False)

    def test_green_with_talosctl_113(self) -> None:
        proc = self.run_cli(healthy_113())
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertTrue(proc.stdout.endswith(f"GREEN: safe to reboot {NODE} now\n"), proc.stdout)

    def test_green_red_unknown_and_accepted(self) -> None:
        proc = self.run_cli(healthy())
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertEqual(sum(line.startswith("GREEN ") for line in proc.stdout.splitlines()), 9, proc.stdout)
        self.assertTrue(proc.stdout.endswith(f"GREEN: safe to reboot {NODE} now\n"), proc.stdout)

        fx = healthy()
        add_pod(fx, "dev-agents/some-session", "AgentSession")
        proc = self.run_cli(fx)
        self.assertEqual(proc.returncode, 1, proc.stdout + proc.stderr)
        self.assertIn("RED      pods      dev-env sessions here (1)", proc.stdout)
        self.assertTrue(proc.stdout.endswith(f"RED: do not reboot {NODE} now\n"), proc.stdout)

        proc = self.run_cli(fx, "--accept", "pods", "Tom closed it")
        self.assertEqual(proc.returncode, 0, proc.stdout + proc.stderr)
        self.assertIn("RED      pods ", proc.stdout)
        self.assertIn("accepted: Tom closed it", proc.stdout)
        self.assertTrue(proc.stdout.endswith(f"GREEN: safe to reboot {NODE} now, with pods accepted\n"), proc.stdout)

        fx = healthy()
        del fx["reads"]["omni-backup"]
        proc = self.run_cli(fx)
        self.assertEqual(proc.returncode, 2, proc.stdout + proc.stderr)
        self.assertIn("UNKNOWN  backup    could not read omni-backup: not recorded", proc.stdout)
        self.assertIn(f"UNKNOWN: do not reboot {NODE}", proc.stdout)


if __name__ == "__main__":
    unittest.main()
