#!/usr/bin/env python3
"""Is it safe to reboot this node now? Read-only, for the cluster haynes-ops.

usage: node_preflight.py --node talosm01 [--json] [--own ID]... [--accept CHECK REASON]...

Runs nine checks and prints one line for each: nodes, ceph, etcd, backup, budgets,
pods, activity, plex, multus.

Exit 0: every check is green, or red/unknown but accepted.
Exit 1: at least one check is red.
Exit 2: no check is red, but at least one could not be read (also: wrong arguments).
Unknown is never green.

--accept CHECK REASON  go on although CHECK is not green. The reason is printed in the result.
--own ID               a declared activity, work order or change-lock holder that is yours.
"""
# OpenProject #582. Used before each node of a Talos or Kubernetes patch:
# .agents/runbooks/talos-version-upgrade.md, phase 0.
# Tests: scripts/upgrade-agent/test_node_preflight.py (recorded answers, no cluster).
#
# It only reads: kubectl get, omnictl get/talosconfig, talosctl etcd members/status and ls.
# It needs kubectl, talosctl (1.13 or 1.14) and omnictl, with an Omni account that may read
# (etcd, its backup and the CNI files on the nodes come through Omni). A read that fails or is
# refused is not tried again another way: its check is unknown.
#
# It does not check whether the other nodes have the free CPU, memory or GPU for the pods
# that move, nor whether a Job is running on the node.
import argparse
import calendar
import fnmatch
import json
import re
import subprocess
import sys
import tempfile
import time
from concurrent.futures import ThreadPoolExecutor
from contextlib import contextmanager
from pathlib import Path
from urllib.parse import quote

CLUSTER = "haynes-ops"
READ_SECONDS = 20  # limit for each read; the reads run side by side
CHECKS = ("nodes", "ceph", "etcd", "backup", "budgets", "pods", "activity", "plex", "multus")

# Ceph warnings that do not stop a reboot. The four AUTH_ codes are muted in git on purpose
# (known-noise-and-non-remediation.md). noout is what the runbook sets for node work.
CEPH_HARMLESS = {"AUTH_INSECURE_CLIENT_KEY_TYPE", "AUTH_INSECURE_KEYS_ALLOWED",
                 "AUTH_INSECURE_KEYS_CREATABLE", "AUTH_EMERGENCY_CIPHERS_SET"}
CEPH_NOOUT = "noout flag(s) set"
CEPH_STALE_SECONDS = 600  # Rook refreshes the status every minute

BACKUP_MAX_HOURS = 24
OMNI_RUNNING = 4  # ClusterMachineStatusSpec.Stage in Omni's omni.proto
OMNI_BACKUP_ERROR = 2  # EtcdBackupStatusSpec.Status

# Pods that can run on one node only, and are expected to: they stop with the node and come
# back with it. Any other pod that cannot move turns the check red. Add a new one here with
# what stops while its node is away.
STAYS_WITH_NODE = {
    "rook-ceph/rook-ceph-mon-*": "Ceph monitor, see the ceph check",
    "rook-ceph/rook-ceph-osd-*": "Ceph disk, see the ceph check",
    "rook-ceph/rook-ceph-crashcollector-*": "Ceph helper",
    "rook-ceph/rook-ceph-exporter-*": "Ceph helper",
    "database/postgres16-[0-9]*": "one of three copies of the main database",
    "database/postgres16-pgvecto-[0-9]*": "Immich's database, the only copy",
    "downloads/ytdrivarr-postgres16-[0-9]*": "ytdrivarr's database, the only copy",
    "observability/alertmanager-kube-prometheus-stack-[0-9]": "one of two",
    "observability/dns-canary-*": "DNS test",
    "ai/comfyui-0": "GPU app",
    "ai/kokoro-*": "GPU app",
    "ai/llama-server-*": "GPU app",
    "ai/ollama-assist02-*": "GPU app",
    "ai/speech-to-phrase-*": "voice app",
    "ai/studio-render-*": "GPU app",
    "ai/studio-worker-*": "GPU app",
    "ai/vexa-whisper-*": "GPU app",
    "ai/wan-video-*": "GPU app",
    "ai/whisper-*": "GPU app",
    "photos/immich-machine-learning-*": "GPU app",
}

# dev-env v1 keeps its declared activities in a file inside its pod, which only exec can read.
# A declaration lives 8 hours at most. When v1 did no work for 8 hours, there is none to miss.
# With no agent at work v1 stays below 0.026 cores (30 days to 2026-12-28).
V1_IDLE_CORES = 0.03

ORDERS_OPEN = {"pending", "claimed"}
ORDERS_CLOSED = {"done", "failed", "escalated", "session-died", "meta"}

# Tautulli logs the start and stop of every Plex stream. Which Tautulli watches which Plex:
TAUTULLI = {"tautulli": "plexops", "tautulli-k8plex": "plex"}
# A second look that does not depend on Tautulli: what the Plex pod sends out. Without a
# stream it stayed below 432 kB/s (5-minute mean, 14 days to 2026-12-28).
PLEX_STREAM_BYTES = 500_000
LOKI_LINES = 5000

# What a node needs to give a pod its extra network: the shim, and the plugins our
# NetworkAttachmentDefinitions name.
MULTUS_BINARIES = ("multus-shim", "macvlan", "static")


class Unreadable(Exception):
    """A source could not be read, or its answer makes no sense."""


def run_command(argv, seconds):
    """Run one read. Returns (exit code, stdout, stderr)."""
    try:
        p = subprocess.run(argv, capture_output=True, text=True, timeout=seconds, check=False,
                           stdin=subprocess.DEVNULL)
        return p.returncode, p.stdout, p.stderr
    except subprocess.TimeoutExpired:
        return 124, "", f"no answer in {seconds} s"
    except OSError as e:
        return 127, "", str(e)


# ── the reads ──────────────────────────────────────────────────────────────────────────

def prometheus(query):
    return ["kubectl", "get", "--raw", "/api/v1/namespaces/observability/services/"
            f"kube-prometheus-stack-prometheus:9090/proxy/api/v1/query?query={quote(query, safe='')}"]


def loki(path, query, params=""):
    return ["kubectl", "get", "--raw", "/api/v1/namespaces/observability/services/loki:3100/"
            f"proxy/loki/api/v1/{path}?{params}query={quote(query, safe='')}"]


def reads(node, names, control_planes, talosconfig):
    """Every read after the node list: name -> argv."""
    kube = ["kubectl", "get", "-o", "json"]
    talos = ["talosctl", "--talosconfig", talosconfig, "-n"]
    apps = '{app=~"' + "|".join(sorted(TAUTULLI)) + '"}'
    return {
        "omni-machines": ["omnictl", "get", "clustermachinestatus", "-o", "json",
                          "-l", f"omni.sidero.dev/cluster={CLUSTER}"],
        "omni-backup": ["omnictl", "get", "etcdbackupstatus", CLUSTER, "-o", "json"],
        "etcd-members": [*talos, ",".join(control_planes), "etcd", "members"],
        "etcd-status": [*talos, ",".join(control_planes), "etcd", "status"],
        "cni-bin": [*talos, ",".join(names), "ls", "-l", "/opt/cni/bin"],
        "cni-conf": [*talos, ",".join(names), "ls", "-l", "/etc/cni/net.d"],
        "ceph": [*kube, "cephclusters.ceph.rook.io", "-n", "rook-ceph", "rook-ceph"],
        "ceph-metrics": prometheus(
            '{__name__=~"ceph_pg_total|ceph_pg_active|ceph_pg_clean|ceph_osd_up|ceph_osd_metadata'
            '|ceph_mon_quorum_status|ceph_mon_metadata",namespace="rook-ceph"}'),
        "pods": [*kube, "pods", "-A", "--field-selector", f"spec.nodeName={node}"],
        "volumes": [*kube, "persistentvolumes"],
        "budgets": [*kube, "poddisruptionbudgets", "-A"],
        "databases": [*kube, "clusters.postgresql.cnpg.io", "-A"],
        "database-pods": [*kube, "pods", "-A", "-l", "cnpg.io/podRole=instance"],
        "database-streams": prometheus("cnpg_pg_replication_is_wal_receiver_up"),
        "activities": [*kube, "activities.dev-env.haynesops.com", "-A"],
        "work-orders": [*kube, "configmap", "-n", "upgrade-agent", "upgrade-work-orders"],
        "change-lock": [*kube, "configmap", "-n", "upgrade-agent", "upgrade-change-lock"],
        "v1-pods": [*kube, "pods", "-n", "dev", "-l", "app.kubernetes.io/name=dev-env"],
        "v1-cpu": prometheus(
            'max(max_over_time(rate(container_cpu_usage_seconds_total{namespace="dev",'
            'pod=~"dev-env-[a-z0-9]+-[a-z0-9]{5}",container="app"}[10m])[8h:10m]))'),
        "plex-sessions": loki("query_range", apps + ' |= "ActivityHandler" |~ "Session [0-9]+ (started|stopped)"',
                              f"since=24h&direction=forward&limit={LOKI_LINES}&"),
        "plex-watcher": loki("query_range", apps + ' |= "WebSocket ::"', "since=720h&limit=200&"),
        "plex-events": loki("query", f'sum by (app)(count_over_time({apps} |~ "TimelineHandler|ActivityHandler"[24h]))'),
        "plex-traffic": prometheus(
            'max by (pod)(max_over_time(rate(container_network_transmit_bytes_total{namespace="media",'
            'interface="eth0",pod=~"plex(ops)?-[a-z0-9]+-[a-z0-9]{5}"}[5m])[10m:1m]))'),
        "multus-pods": [*kube, "pods", "-n", "network", "-l", "app.kubernetes.io/name=multus"],
    }


class Answers:
    """The answers of the reads. A failed read raises Unreadable, never an empty answer."""

    def __init__(self):
        self.futures = {}

    def start(self, pool, name, argv):
        self.futures[name] = pool.submit(run_command, argv, READ_SECONDS)

    def text(self, name, partial=False):
        """partial: talosctl exits 1 when one of several nodes fails; its rows still count."""
        code, out, err = self.futures[name].result()
        if code == 0 or (partial and out.strip()):
            return out
        lines = [s.strip() for s in err.splitlines() if s.strip() and not s.startswith("[WARN]")]
        raise Unreadable(f"could not read {name}: {(lines or [f'exit {code}'])[0][:160]}")

    def json(self, name):
        try:
            return json.loads(self.text(name))
        except ValueError:
            raise Unreadable(f"could not read {name}: the answer is not JSON") from None

    def items(self, name):
        return self.json(name)["items"]

    def omni(self, name):
        """omnictl prints one JSON object after the other, not a list."""
        text, at, out = self.text(name), 0, []
        while (at := text.find("{", at)) >= 0:
            try:
                item, at = json.JSONDecoder().raw_decode(text, at)
            except ValueError:
                raise Unreadable(f"could not read {name}: the answer is not JSON") from None
            out.append(item)
        if not out:
            raise Unreadable(f"could not read {name}: the answer is empty")
        return out

    def query(self, name):
        answer = self.json(name)
        if answer.get("status") != "success":
            raise Unreadable(f"could not read {name}: status {answer.get('status')}")
        return answer["data"]["result"]

    def table(self, name, ctx):
        """The rows of a talosctl table, by column name. NODE is always the node's name."""
        rows, columns = [], []
        for line in self.text(name, partial=True).splitlines():
            if line.startswith("NODE "):
                columns = [(m.group(), m.start()) for m in re.finditer(r"\S+(?: \S+)*", line)]
            elif columns and line.strip():
                ends = [start for _, start in columns[1:]] + [None]
                rows.append({title: line[start:end].strip()
                             for (title, start), end in zip(columns, ends)})
        if not rows:
            raise Unreadable(f"could not read {name}: the answer is empty")
        for row in rows:
            row["NODE"] = ctx.node_name(name, row["NODE"])
        return rows


class Check:
    def __init__(self, name):
        self.name, self.red, self.unknown, self.facts, self.value = name, [], [], [], {}
        self.accepted = None

    @contextmanager
    def source(self):
        """An unreadable source makes the check unknown and lets its other sources count."""
        try:
            yield
        except Unreadable as e:
            self.unknown.append(str(e))
        except (KeyError, TypeError, ValueError, IndexError, AttributeError) as e:
            self.unknown.append(f"answer not understood: {type(e).__name__} {e}")

    @property
    def state(self):
        return "red" if self.red else "unknown" if self.unknown else "green"

    @property
    def reason(self):
        return "; ".join(self.red + self.unknown + self.facts)


# ── small helpers ──────────────────────────────────────────────────────────────────────

def epoch(stamp):
    """2026-12-28T20:45:19Z or with fractions, always UTC here."""
    m = re.fullmatch(r"(\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d)(?:\.\d+)?Z", stamp or "")
    if not m:
        raise ValueError(f"time {stamp!r}")
    return calendar.timegm(time.strptime(m.group(1), "%Y-%m-%dT%H:%M:%S"))


def full_name(item):
    return f"{item['metadata']['namespace']}/{item['metadata']['name']}"


def is_ready(item):
    return any(c["type"] == "Ready" and c["status"] == "True"
               for c in item["status"].get("conditions", []))


def is_active(pod):
    return pod["status"]["phase"] not in ("Succeeded", "Failed")


def owners(item):
    return item["metadata"].get("ownerReferences", [])


def labels(item):
    return item["metadata"].get("labels", {})


def expressions_match(expressions, have):
    for e in expressions or []:
        key, values = e["key"], e.get("values", [])
        ok = {"In": have.get(key) in values, "NotIn": have.get(key) not in values,
              "Exists": key in have, "DoesNotExist": key not in have}.get(e["operator"])
        if ok is None:
            raise ValueError(f"operator {e['operator']}")
        if not ok:
            return False
    return True


def selector_matches(selector, have):
    if selector is None:
        return False
    return (all(have.get(k) == v for k, v in selector.get("matchLabels", {}).items())
            and expressions_match(selector.get("matchExpressions"), have))


def affinity_allows(required, node):
    if not required:
        return True
    return any(expressions_match(term.get("matchExpressions"), labels(node))
               and expressions_match(term.get("matchFields"), {"metadata.name": node["metadata"]["name"]})
               for term in required["nodeSelectorTerms"])


def tolerates(pod, taint):
    for t in pod["spec"].get("tolerations", []):
        if t.get("effect") not in (None, "", taint["effect"]):
            continue
        if t.get("operator") == "Exists" and t.get("key") in (None, "", taint["key"]):
            return True
        if t.get("key") == taint["key"] and t.get("value", "") == taint.get("value", ""):
            return True
    return False


def hard_taints(node):
    return [t for t in node["spec"].get("taints", []) if t["effect"] != "PreferNoSchedule"]


def takes_new_pods(node):
    return is_ready(node) and not node["spec"].get("unschedulable")


def names_list(names, limit=12):
    names = sorted(names)
    more = f" and {len(names) - limit} more" if len(names) > limit else ""
    return ", ".join(names[:limit]) + more


# ── the checks ─────────────────────────────────────────────────────────────────────────

def check_nodes(c, a, ctx):
    ready = [n for n in ctx.nodes if is_ready(ctx.nodes[n])]
    cordoned = [n for n in ctx.nodes if ctx.nodes[n]["spec"].get("unschedulable")]
    c.value = {"nodes": len(ctx.nodes), "ready": len(ready), "cordoned": cordoned}
    c.facts.append(f"{len(ready)} of {len(ctx.nodes)} Ready, {len(cordoned)} cordoned")
    c.red += [f"{n} is not Ready" for n in ctx.nodes if n not in ready]
    c.red += [f"{n} is cordoned" for n in cordoned]
    # A node can be Ready while Talos is stuck in "booting" and reboots it every 70 minutes
    # (talos-omni-gotchas.md, section 7). Only Omni shows that.
    with c.source():
        machines = {labels(m)["omni.sidero.dev/hostname"]: m["spec"] for m in a.omni("omni-machines")}
        good = [n for n, spec in machines.items() if spec["ready"] and spec["stage"] == OMNI_RUNNING]
        c.value["omni_running"] = len(good)
        c.facts.append(f"Omni: {len(good)} of {len(machines)} running")
        c.red += [f"{n} is not up in Omni (stage {machines[n]['stage']}, ready {machines[n]['ready']})"
                  for n in sorted(machines) if n not in good]
        c.red += [f"{n} is in Omni but not in Kubernetes" for n in sorted(set(machines) - set(ctx.nodes))]
        c.red += [f"{n} is in Kubernetes but not in Omni" for n in sorted(set(ctx.nodes) - set(machines))]


def check_ceph(c, a, ctx):
    monitors = None
    with c.source():
        cluster = a.json("ceph")
        status = cluster["status"]["ceph"]
        monitors = cluster["spec"]["mon"]["count"]
        age = ctx.now - epoch(status["lastChecked"])
        if age > CEPH_STALE_SECONDS:
            raise Unreadable(f"the Ceph status is {age // 60} minutes old")
        c.value["health"] = status["health"]
        c.facts.append(status["health"])
        bad = [f"{code} ({d['message']})" for code, d in sorted(status.get("details", {}).items())
               if code not in CEPH_HARMLESS and d["message"] != CEPH_NOOUT]
        if status["health"] == "HEALTH_WARN" and status.get("details") and not bad:
            c.facts.append("only listed warnings: " + ", ".join(sorted(status["details"])))
        elif status["health"] != "HEALTH_OK":
            c.red.append(f"{status['health']}: {'; '.join(bad) or 'no detail given'}")
    with c.source():
        metrics = {}
        for s in a.query("ceph-metrics"):
            metrics.setdefault(s["metric"]["__name__"], []).append((s["metric"], float(s["value"][1])))
        total, active, clean = (int(sum(v for _, v in metrics[f"ceph_pg_{k}"]))
                                for k in ("total", "active", "clean"))
        c.value.update(pgs=total, pgs_active=active, pgs_clean=clean)
        c.facts.append(f"{clean} of {total} placement groups clean")
        if not total == active == clean:
            c.red.append(f"{total - min(active, clean)} of {total} placement groups are not active and clean")
        for kind, metric, meta in (("disk", "ceph_osd_up", "ceph_osd_metadata"),
                                   ("monitor", "ceph_mon_quorum_status", "ceph_mon_metadata")):
            host = {m["ceph_daemon"]: m.get("hostname", "unknown host") for m, _ in metrics[meta]}
            down = [m["ceph_daemon"] for m, v in metrics[metric] if v != 1]
            count = len(metrics[metric])
            c.value.update({f"{kind}s": count, f"{kind}s_down": down})
            c.facts.append(f"{count - len(down)} of {count} {kind}s up")
            c.red += [f"{d} on {host.get(d, 'unknown host')} is down" for d in down]
            if kind == "monitor" and monitors is not None and count < monitors:
                c.red.append(f"only {count} of {monitors} monitors exist")


def check_etcd(c, a, ctx):
    with c.source():
        members = {r["HOSTNAME"]: r["ID"] for r in a.table("etcd-members", ctx)}
        status = {r["NODE"]: r for r in a.table("etcd-status", ctx)}
        healthy = [n for n, r in status.items() if not r["ERRORS"] and r["LEARNER"] == "false"]
        leaders = {r["LEADER"] for r in status.values()}
        leader = [n for n, member in members.items() if {member} == leaders]
        left = len([n for n in healthy if n in members and n != ctx.node])
        quorum = len(members) // 2 + 1
        c.value = {"members": len(members), "healthy": len(healthy), "leader": leader[0] if leader else None,
                   "left_without_node": left, "quorum": quorum}
        c.facts.append(f"{len(healthy)} of {len(members)} members healthy, leader {leader[0] if leader else 'none'}, "
                       f"{left} left without {ctx.node}, quorum is {quorum}")
        c.red += [f"{n} is not an etcd member" for n in ctx.control_planes if n not in members]
        c.red += [f"member {n} is not a control-plane node" for n in members if n not in ctx.control_planes]
        c.red += [f"member {n} does not answer" for n in members if n not in status]
        c.red += [f"member {n} is not healthy ({r['ERRORS'] or 'learner'})"
                  for n, r in status.items() if n not in healthy]
        if not leader:
            c.red.append(f"the members do not agree on one leader ({len(leaders)} answers)")
        if left < quorum:
            c.red.append(f"no quorum without {ctx.node}: {left} members left, {quorum} needed")


def check_backup(c, a, ctx):
    with c.source():
        spec = a.omni("omni-backup")[0]["spec"]
        last = int(spec["lastbackuptime"]["seconds"])
        hours = (ctx.now - last) / 3600
        if last <= 0 or hours < -0.1:
            raise Unreadable(f"the backup time makes no sense ({last})")
        c.value = {"hours": round(hours, 1), "last": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(last))}
        c.facts.append(f"last etcd backup {hours:.1f} hours ago ({c.value['last']})")
        if hours >= BACKUP_MAX_HOURS:
            c.red.append(f"the last etcd backup is older than {BACKUP_MAX_HOURS} hours")
        if spec["error"] or spec["status"] == OMNI_BACKUP_ERROR:
            c.red.append("the last etcd backup attempt failed: " + (spec["error"][:120] or "no detail given"))


def primary_moves(a, ctx, budget):
    """Can CloudNativePG move this primary by itself when the node is cordoned?

    The budget <cluster>-primary always allows 0: it holds the primary until the operator has
    moved it. These are the conditions of the operator, version 1.30.2, in
    internal/controller/replicas.go, setPrimaryOnSchedulableNode. It then switches over to the
    first replica that is on another schedulable node, Ready and receiving from the primary.
    Returns (problem or None, replicas that can take over)."""
    namespace, name = budget["metadata"]["namespace"], owners(budget)[0]["name"]
    db = [d for d in a.items("databases") if full_name(d) == f"{namespace}/{name}"][0]
    want, status = db["spec"]["instances"], db["status"]
    primary = status["currentPrimary"]
    others = [p for p in a.items("database-pods")
              if p["metadata"]["namespace"] == namespace and labels(p).get("cnpg.io/cluster") == name
              and p["metadata"]["name"] != primary and is_active(p)
              and p["spec"].get("nodeName") not in (None, ctx.node)]
    receiving = {s["metric"]["pod"]: float(s["value"][1]) for s in a.query("database-streams")
                 if s["metric"]["namespace"] == namespace}
    if others and not any(p["metadata"]["name"] in receiving for p in others):
        raise Unreadable(f"no streaming numbers for the replicas of {name}")
    able = [p["metadata"]["name"] for p in others
            if is_ready(p) and takes_new_pods(ctx.nodes[p["spec"]["nodeName"]])
            and receiving.get(p["metadata"]["name"]) == 1]
    if status["targetPrimary"] != primary:
        return f"{name} is already moving its primary to {status['targetPrimary']}", able
    if status.get("readyInstances", 0) != want:
        return f"{name} has {status.get('readyInstances', 0)} of {want} copies ready", able
    if len(others) < want - 1:
        return f"{name} has only {len(others)} of {want - 1} replicas on other nodes", able
    if not able:
        return f"{name} has no healthy, streaming replica on another node", able
    return None, able


def check_budgets(c, a, ctx):
    with c.source():
        pods = [p for p in a.items("pods") if is_active(p)]
        covering, blocked = 0, []
        for b in a.items("budgets"):
            held = [p["metadata"]["name"] for p in pods
                    if p["metadata"]["namespace"] == b["metadata"]["namespace"]
                    and selector_matches(b["spec"].get("selector"), labels(p))]
            if not held:
                continue
            covering += 1
            with c.source():
                status = b["status"]
                if status.get("observedGeneration") != b["metadata"]["generation"]:
                    raise Unreadable(f"budget {full_name(b)} is not up to date")
                if status["disruptionsAllowed"] >= 1:
                    continue
                database = (owners(b) and owners(b)[0]["apiVersion"].startswith("postgresql.cnpg.io/")
                            and b["metadata"]["name"] == owners(b)[0]["name"] + "-primary")
                if not database:
                    blocked.append(full_name(b))
                    c.red.append(f"budget {full_name(b)} allows 0 disruptions for {names_list(held)} "
                                 f"({status['currentHealthy']} healthy, {status['desiredHealthy']} needed)")
                    continue
                problem, able = primary_moves(a, ctx, b)
                c.value["primary_can_move_to"] = able
                if problem:
                    blocked.append(full_name(b))
                    c.red.append(f"budget {full_name(b)}: {problem}")
                else:
                    c.facts.append(f"{held[0]} is the primary here; the operator can move it to {names_list(able)}")
        c.value.update(covering=covering, blocked=blocked)
        c.facts.insert(0, f"budgets that cover pods here: {covering}, blocking: {len(blocked)}")


def v1_is_idle(a):
    """True or False for a running dev-env v1 pod."""
    result = a.query("v1-cpu")
    if not result:
        raise Unreadable("no CPU numbers for the dev-env v1 pod")
    return float(result[0]["value"][1]) < V1_IDLE_CORES


def check_pods(c, a, ctx):
    with c.source():
        pods = [p for p in a.items("pods") if is_active(p)]
        pinned_volumes = {(v["spec"]["claimRef"]["namespace"], v["spec"]["claimRef"]["name"]):
                          v["spec"]["nodeAffinity"]["required"]
                          for v in a.items("volumes")
                          if v["spec"].get("claimRef") and v["spec"].get("nodeAffinity")}
        sessions, stays, stuck = [], [], []
        for p in pods:
            kinds = {o["kind"] for o in owners(p)}
            if kinds & {"DaemonSet", "Node"}:
                continue
            name = full_name(p)
            if "AgentSession" in kinds:
                sessions.append(name)
                continue
            if name.startswith("dev/") and labels(p).get("app.kubernetes.io/name") == "dev-env":
                with c.source():
                    if v1_is_idle(a):
                        c.facts.append("the dev-env v1 pod is here and idle")
                    else:
                        sessions.append(name)
                continue
            if not kinds:
                stuck.append(name)
                c.red.append(f"{name} has no controller, so nothing starts it again")
                continue
            claims = [pinned_volumes.get((p["metadata"]["namespace"], v["persistentVolumeClaim"]["claimName"]))
                      for v in p["spec"].get("volumes", []) if v.get("persistentVolumeClaim")]
            required = ((p["spec"].get("affinity") or {}).get("nodeAffinity") or {}).get(
                "requiredDuringSchedulingIgnoredDuringExecution")
            selector = {"matchLabels": p["spec"].get("nodeSelector") or {}}
            if any(selector_matches(selector, labels(n)) and affinity_allows(required, n)
                   and all(affinity_allows(claim, n) for claim in claims)
                   and all(tolerates(p, t) for t in hard_taints(n))
                   for other, n in ctx.nodes.items() if other != ctx.node):
                continue
            why = next((w for pattern, w in STAYS_WITH_NODE.items() if fnmatch.fnmatchcase(name, pattern)), None)
            if why:
                stays.append(name)
            else:
                stuck.append(name)
                c.red.append(f"{name} can run on no other node" + (" (local volume)" if any(claims) else ""))
        if sessions:
            c.red.insert(0, f"dev-env sessions here ({len(sessions)}): {names_list(sessions)}")
        c.value = {"pods": len(pods), "sessions": sorted(sessions), "stuck": sorted(stuck), "stays": sorted(stays)}
        c.facts.insert(0, f"pods: {len(pods)}, sessions: {len(sessions)}, unlisted pods that cannot move: {len(stuck)}")
        if stays:
            c.facts.append(f"listed pods that stop with the node and come back with it ({len(stays)}): "
                           + names_list(stays, 20))


def check_activity(c, a, ctx):
    with c.source():
        live = [x for x in a.items("activities")
                if epoch(x["spec"]["expiresAt"]) > ctx.now and x["metadata"]["name"] not in ctx.own]
        c.value["activities"] = [x["metadata"]["name"] for x in live]
        c.facts.append(f"declared activities: {len(live)}")
        # Any declaration counts, whatever its scope: a reboot moves pods of every namespace.
        c.red += [f"declared activity {x['metadata']['name']} by {x['spec']['declaredBy']}, "
                  f"scope {','.join(x['spec']['scope'])}: {x['spec']['description'][:80]}" for x in live]
    with c.source():
        found = []
        for key, raw in sorted(a.json("work-orders")["data"].items()):
            status = json.loads(raw)["status"]
            if status in ORDERS_OPEN and key not in ctx.own:
                found.append(key)
                c.red.append(f"work order {key} is {status}")
            elif status not in ORDERS_OPEN | ORDERS_CLOSED:
                c.unknown.append(f"work order {key} has the unknown status {status!r}")
        c.value["work_orders"] = found
        c.facts.append(f"open work orders: {len(found)}")
    with c.source():
        lock = a.json("change-lock").get("data", {})
        holder = lock.get("holder", "")
        held = bool(holder) and holder not in ctx.own and epoch(lock.get("expires_at")) > ctx.now
        c.value["change_lock"] = holder if held else None
        c.facts.append("change lock held" if held else "change lock free")
        if held:
            c.red.append(f"the upgrade change lock is held by {holder} until {lock['expires_at']}")
    with c.source():
        if [p for p in a.items("v1-pods") if is_active(p)]:
            if not v1_is_idle(a):
                raise Unreadable("dev-env v1 worked in the last 8 hours and its declarations need exec to read")
            c.facts.append("dev-env v1 idle for 8 hours")


def check_plex(c, a, ctx):
    with c.source():
        # Is each Tautulli connected to its Plex? Its handlers only log what Plex sends (30 events
        # or more in every 24 hours, 20 days to 2026-12-28), so an event proves it was connected.
        # A connection lost after that is a WebSocket line. No such line in 30 days: never lost.
        events = {s["metric"]["app"]: int(s["value"][1]) for s in a.query("plex-events")}
        for app in sorted(TAUTULLI):
            if not events.get(app):
                raise Unreadable(f"{app} heard nothing from {TAUTULLI[app]} for 24 hours, so its streams are not known")
        last = {}
        for stream in a.query("plex-watcher"):
            for stamp, line in stream["values"]:
                last[stream["stream"]["app"]] = max(last.get(stream["stream"]["app"], (0, "")), (int(stamp), line))
        for app, (_, line) in sorted(last.items()):
            if not line.rstrip().endswith("Ready"):
                raise Unreadable(f"{app} is not connected to {TAUTULLI[app]}")
        streams = []
        for stream in a.query("plex-sessions"):
            for stamp, line in stream["values"]:
                # The line also names the viewer. Only the number and the event are kept.
                m = re.search(r"Session (\d+) (started|stopped)", line)
                streams.append((int(stamp), stream["stream"]["app"], m.group(1), m.group(2)))
        if len(streams) >= LOKI_LINES:
            raise Unreadable("too many Plex events to read in one go")
        playing = set()
        for _, app, session, event in sorted(streams):
            (playing.add if event == "started" else playing.discard)((TAUTULLI[app], session))
        c.value["streams"] = {plex: sum(1 for p, _ in playing if p == plex) for plex in sorted(TAUTULLI.values())}
        c.facts.append(f"open streams: {len(playing)}")
        c.red += [f"open streams on {plex}: {n}" for plex, n in c.value["streams"].items() if n]
    with c.source():
        sent = {}
        for s in a.query("plex-traffic"):
            plex = s["metric"]["pod"].split("-")[0]
            sent[plex] = max(sent.get(plex, 0.0), float(s["value"][1]))  # two pods just after a restart
        for plex in sorted(TAUTULLI.values()):
            if plex not in sent:
                raise Unreadable(f"no network numbers for {plex}")
        c.value["kbytes_per_second"] = {plex: round(v / 1000, 1) for plex, v in sorted(sent.items())}
        c.facts.append("sending " + ", ".join(f"{plex} {v / 1000:.1f} kB/s" for plex, v in sorted(sent.items())))
        c.red += [f"{plex} sends {v / 1000:.0f} kB/s, as much as a stream"
                  for plex, v in sorted(sent.items()) if v >= PLEX_STREAM_BYTES]


def check_multus(c, a, ctx):
    """The files on every node that should have them, the target included. A Ready multus pod
    proves nothing: on 2026-12-28 two nodes had lost the files and nothing said so."""
    with c.source():
        pods = {p["spec"]["nodeName"]: p for p in a.items("multus-pods") if is_active(p)}
        expected = [n for n, node in ctx.nodes.items() if n in pods or all(
            t["key"].startswith("node.kubernetes.io/") for t in hard_taints(node))]
        listing = {}
        for name in ("cni-bin", "cni-conf"):
            for row in a.table(name, ctx):
                listing.setdefault((name, row["NODE"]), {})[row["NAME"]] = row
        good = []
        for n in expected:
            problems = []
            if n not in pods or not is_ready(pods[n]):
                problems.append(f"{n} has no Ready multus pod")
            if any("." not in listing.get((name, n), {}) for name in ("cni-bin", "cni-conf")):
                c.unknown.append(f"could not read the network files of {n}")
                c.red += problems
                continue
            binaries, configs = listing["cni-bin", n], listing["cni-conf", n]
            missing = [b for b in MULTUS_BINARIES if b not in binaries or binaries[b]["SIZE(B)"] == "0"]
            if missing:
                problems.append(f"{n} lacks {', '.join(missing)} in /opt/cni/bin")
            # The first file by name is the one the container runtime uses.
            first = min((f for f in configs if f != "."), default="")
            if "multus" not in first or configs[first]["SIZE(B)"] == "0":
                problems.append(f"{n} does not use multus: the first file in /etc/cni/net.d is {first or 'absent'}")
            c.red += problems
            if not problems:
                good.append(n)
        c.value = {"nodes": len(expected), "good": len(good)}
        c.facts.append(f"{len(good)} of {len(expected)} nodes can give extra networks")
        if ctx.node not in expected:
            c.facts.append(f"{ctx.node} has a taint that keeps multus off")


RUN = {"nodes": check_nodes, "ceph": check_ceph, "etcd": check_etcd, "backup": check_backup,
       "budgets": check_budgets, "pods": check_pods, "activity": check_activity,
       "plex": check_plex, "multus": check_multus}


class Context:
    def __init__(self, node, nodes, own):
        self.node, self.own, self.now = node, set(own), int(time.time())
        self.nodes = {n["metadata"]["name"]: n for n in nodes}
        self.control_planes = sorted(n for n in self.nodes
                                     if "node-role.kubernetes.io/control-plane" in labels(self.nodes[n]))

    def node_name(self, read, shown):
        """The node behind the NODE column of a talosctl table.

        Asked for node names, talosctl 1.14 shows the names and talosctl 1.13 shows the addresses
        (seen with 1.14.2 and 1.13.14). An address must be the InternalIP of exactly one node.
        Anything else could be the answer of a machine we do not know, so the read counts as
        failed."""
        if shown in self.nodes:
            return shown
        found = [n for n, node in self.nodes.items() for a in node["status"].get("addresses", [])
                 if a["type"] == "InternalIP" and a["address"] == shown]
        if len(found) != 1:
            raise Unreadable(f"could not read {read}: {shown or 'an empty name'} in the NODE column belongs to "
                             + (f"{len(found)} nodes" if found else "no node"))
        return found[0]


def run_checks(node, own):
    """Returns the nine checks. Raises SystemExit(2) for a node that does not exist."""
    checks = [Check(name) for name in CHECKS]
    a = Answers()
    with tempfile.TemporaryDirectory(prefix="node-preflight-") as tmp, ThreadPoolExecutor(16) as pool:
        talosconfig = str(Path(tmp) / "talosconfig")
        a.start(pool, "nodes", ["kubectl", "get", "-o", "json", "nodes"])
        a.start(pool, "talosconfig", ["omnictl", "talosconfig", talosconfig, "-c", CLUSTER])
        try:
            ctx = Context(node, a.items("nodes"), own)
        except Unreadable as e:  # without the node list no check can be done
            for c in checks:
                c.unknown.append(str(e))
            return checks
        if node not in ctx.nodes:
            print(f"node_preflight: no node {node!r}; there are {', '.join(sorted(ctx.nodes))}", file=sys.stderr)
            raise SystemExit(2)
        no_talos = a.futures["talosconfig"].result()[0] != 0
        for name, argv in reads(node, sorted(ctx.nodes), ctx.control_planes, talosconfig).items():
            if no_talos and argv[0] == "talosctl":
                a.futures[name] = a.futures["talosconfig"]  # the same failure, with its reason
            else:
                a.start(pool, name, argv)
        for c in checks:
            with c.source():
                RUN[c.name](c, a, ctx)
    return checks


def main(argv=None):
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--node", required=True, metavar="NAME")
    parser.add_argument("--json", action="store_true")
    parser.add_argument("--own", action="append", default=[], metavar="ID")
    parser.add_argument("--accept", action="append", default=[], nargs=2, metavar=("CHECK", "REASON"))
    args = parser.parse_args(argv)
    accept = {}
    for name, reason in args.accept:
        if name not in CHECKS:
            parser.error(f"--accept: no check {name!r}; there are {', '.join(CHECKS)}")
        if not reason.strip():
            parser.error(f"--accept {name}: give a reason")
        accept[name] = reason.strip()

    started = time.time()
    checks = run_checks(args.node, args.own)
    for c in checks:
        c.accepted = accept.get(c.name)
    open_states = {c.state for c in checks if c.state != "green" and not c.accepted}
    verdict, code = ("red", 1) if "red" in open_states else ("unknown", 2) if open_states else ("green", 0)
    seconds = round(time.time() - started, 1)
    at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(started))

    if args.json:
        print(json.dumps({"node": args.node, "time": at, "seconds": seconds, "verdict": verdict, "exit": code,
                          "own": args.own,
                          "checks": [{"name": c.name, "state": c.state, "reason": c.reason, "value": c.value,
                                      "accepted": c.accepted} for c in checks]}, indent=2))
        return code
    print(f"Pre-flight for a reboot of {args.node}, {at}, {seconds} s")
    for c in checks:
        print(f"{c.state.upper():8} {c.name:9} {c.reason}")
        if c.accepted:
            used = "accepted" if c.state != "green" else "accepted, but it is green"
            print(f"{'':8} {'':9} {used}: {c.accepted}")
    if args.own:
        print(f"Counted as yours: {', '.join(args.own)}")
    taken = [c.name for c in checks if c.accepted and c.state != "green"]
    print({"green": f"GREEN: safe to reboot {args.node} now" + (f", with {', '.join(taken)} accepted" if taken else ""),
           "red": f"RED: do not reboot {args.node} now",
           "unknown": f"UNKNOWN: do not reboot {args.node}, not everything could be read"}[verdict])
    return code


if __name__ == "__main__":
    sys.exit(main())
