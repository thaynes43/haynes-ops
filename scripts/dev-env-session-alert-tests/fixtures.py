"""Offline promtool scenarios for the dev-env session warnings (OP1480).

python3 -I -B fixtures.py behavior     > tests.yaml       (rules without annotations)
python3 -I -B fixtures.py annotations  > annotations.yaml (the real rules)

Timing follows the live cluster: cAdvisor every 15s, kube-state-metrics and the kubelet
volume stats every 60s, rules every 30s. Each group uses a 15s series interval; a 60s
series repeats its value, which these expressions cannot tell apart.
"""
import json
import sys

GI = 1024 ** 3
MEM = "DevEnvSessionMemoryHigh"
SPACE = "DevEnvSessionHomeSpaceLow"
INODES = "DevEnvSessionHomeInodesLow"
STEPS_PER_MIN = 4  # 15s series interval


def ws(pod, values, namespace="dev-agents", container="agent", cid="c1", node="talosw02"):
    return dict(series=(
        f'container_memory_working_set_bytes{{namespace="{namespace}",container="{container}",'
        f'pod="{pod}",id="/kubepods/burstable/pod-{pod}/{cid}",name="{cid}",node="{node}",'
        f'job="kubelet",metrics_path="/metrics/cadvisor"}}'), values=values)


def limit(pod, values, namespace="dev-agents", container="agent", uid="u1", node="talosw02"):
    return dict(series=(
        f'kube_pod_container_resource_limits{{namespace="{namespace}",container="{container}",'
        f'pod="{pod}",uid="{uid}",node="{node}",resource="memory",unit="byte",'
        f'job="kube-state-metrics"}}'), values=values)


def vol(metric, claim, values, namespace="dev-agents", node="talosw02"):
    return dict(series=(
        f'{metric}{{namespace="{namespace}",persistentvolumeclaim="{claim}",node="{node}",'
        f'instance="{node}:10250",job="kubelet",metrics_path="/metrics"}}'), values=values)


def const(value, minutes=60):
    if value == "NaN":  # the series notation has no NaN repeat
        return " ".join(["NaN"] * (minutes * STEPS_PER_MIN + 1))
    return f"{value}x{minutes * STEPS_PER_MIN}"


def alerts(alertname, *sessions, annotations=None):
    found = []
    for session in sessions:
        found.append(dict(
            exp_labels=dict(session=session, severity="warning", namespace="dev-agents"),
            exp_annotations=annotations or {}))
    return found


def check(when, alertname, *sessions, annotations=None):
    return dict(eval_time=when, alertname=alertname,
                exp_alerts=alerts(alertname, *sessions, annotations=annotations))


def group(name, series, checks, expr_tests=()):
    out = dict(name=name, interval="15s", input_series=series, alert_rule_test=checks)
    if expr_tests:
        out["promql_expr_test"] = list(expr_tests)
    return out


def home(kind, claim, free, total=100, **kw):
    metrics = {
        "space": ("kubelet_volume_stats_available_bytes", "kubelet_volume_stats_capacity_bytes"),
        "inodes": ("kubelet_volume_stats_inodes_free", "kubelet_volume_stats_inodes"),
    }[kind]
    return [vol(metrics[0], claim, const(free), **kw), vol(metrics[1], claim, const(total), **kw)]


S = "dev-env-1228-174853"
T = "haynesnetwork-1228-174752"
# One 15s sample at 3m (index 12) at 90% of an 8Gi limit; 50% otherwise.
PEAK = f"{4 * GI}x11 {0.9 * 8 * GI} {4 * GI}x220"


def behavior():
    tests = []
    tests.append(group(
        "memory: one 15s peak above 85% fires for 1m, names the session, keeps firing 30m",
        [ws(S, PEAK), limit(S, const(8 * GI))],
        [check("2m30s", MEM), check("3m30s", MEM), check("4m", MEM, S),
         check("10m", MEM, S), check("37m", MEM, S), check("40m", MEM)]))
    tests.append(group(
        "memory: 80% held for 20m stays silent",
        [ws(S, const(0.8 * 8 * GI)), limit(S, const(8 * GI))],
        [check("5m", MEM), check("20m", MEM)]))
    tests.append(group(
        "memory: exactly 85% stays silent",
        [ws(S, const(0.85 * 8 * GI)), limit(S, const(8 * GI))],
        [check("10m", MEM)]))
    # Limit raised in place from 8Gi to 24Gi at 10m; usage stays 7.2Gi (30% of 24Gi).
    tests.append(group(
        "memory: limit raised in place 8Gi to 24Gi clears after keep_firing_for",
        [ws(S, const(0.9 * 8 * GI)), limit(S, f"{8 * GI}x39 {24 * GI}x220")],
        [check("5m", MEM, S), check("39m", MEM, S), check("41m", MEM)],
        [dict(expr=(
            'kube_pod_container_resource_limits{namespace="dev-agents",container="agent",'
            'resource="memory"}'), eval_time="11m",
            exp_samples=[dict(labels=(
                f'kube_pod_container_resource_limits{{namespace="dev-agents",container="agent",'
                f'pod="{S}",uid="u1",node="talosw02",resource="memory",unit="byte",'
                f'job="kube-state-metrics"}}'), value=24 * GI)])]))
    # The container restarts at 5m: the old id goes stale, a new id takes over.
    tests.append(group(
        "memory: a container restart with a new id gives one alert",
        [ws(S, f"{0.9 * 8 * GI}x19 stale", cid="old"),
         ws(S, f"_x20 {0.9 * 8 * GI}x200", cid="new"),
         limit(S, const(8 * GI))],
        [check("3m", MEM, S), check("5m", MEM, S), check("6m", MEM, S), check("12m", MEM, S)]))
    # kube-state-metrics can serve the old and the new pod uid side by side for a while.
    tests.append(group(
        "memory: two limit series for one pod give one alert, not a matching error",
        [ws(S, const(0.9 * 8 * GI)), limit(S, const(8 * GI), uid="old"),
         limit(S, const(8 * GI), uid="new")],
        [check("5m", MEM, S)]))
    tests.append(group(
        "memory: another namespace or container never fires",
        [ws(S, const(0.95 * 8 * GI), namespace="dev-tools"),
         limit(S, const(8 * GI), namespace="dev-tools"),
         ws(T, const(0.95 * 8 * GI), container="portal"),
         limit(T, const(8 * GI), container="portal"),
         ws(T, const(0.1 * 8 * GI)), limit(T, const(8 * GI))],
        [check("5m", MEM), check("20m", MEM)]))
    tests.append(group(
        "memory: two sessions high give two alerts",
        [ws(S, const(0.9 * 8 * GI)), limit(S, const(8 * GI)),
         ws(T, const(0.9 * 24 * GI), node="talosw03"), limit(T, const(24 * GI), node="talosw03")],
        [check("5m", MEM, S, T)]))
    tests.append(group(
        "memory: no limit series gives no alert",
        [ws(S, const(0.99 * 8 * GI))],
        [check("5m", MEM), check("20m", MEM)]))

    tests.append(group(
        "space: HOME at 14% for 15m fires, not before",
        home("space", f"home-{S}", 14),
        [check("14m30s", SPACE), check("15m", SPACE, S), check("30m", SPACE, S)]))
    tests.append(group(
        "space: HOME at 16% stays silent",
        home("space", f"home-{S}", 16),
        [check("20m", SPACE), check("40m", SPACE)]))
    tests.append(group(
        "space: dropping to 14% at 10m fires at 25m, recovery keeps firing 30m",
        [vol("kubelet_volume_stats_available_bytes", f"home-{S}", "50x39 14x80 50x200"),
         vol("kubelet_volume_stats_capacity_bytes", f"home-{S}", const(100, 80))],
        [check("24m30s", SPACE), check("25m", SPACE, S), check("59m", SPACE, S),
         check("61m", SPACE)]))
    tests.append(group(
        "inodes: HOME at 9% inodes for 15m fires",
        home("inodes", f"home-{S}", 9),
        [check("14m30s", INODES), check("15m", INODES, S)]))
    tests.append(group(
        "inodes: HOME at 11% inodes stays silent",
        home("inodes", f"home-{S}", 11),
        [check("20m", INODES)]))
    tests.append(group(
        "dev-env-shared never fires, NaN never fires",
        [*home("space", "dev-env-shared", 5),
         *home("inodes", "dev-env-shared", "NaN", total="NaN"),
         *home("inodes", f"home-{T}", "NaN", total="NaN"),
         *home("space", f"home-{T}", 50)],
        [check("20m", SPACE), check("20m", INODES)]))
    tests.append(group(
        "space and inodes: another namespace's home- claim never fires",
        [*home("space", f"home-{S}", 5, namespace="dev-tools"),
         *home("inodes", f"home-{S}", 5, namespace="dev-tools")],
        [check("20m", SPACE), check("20m", INODES)]))
    tests.append(group(
        "space and inodes: a claim reported by two nodes gives one alert",
        [*home("space", f"home-{S}", 14), *home("space", f"home-{S}", 14, node="talosw03"),
         *home("inodes", f"home-{S}", 9), *home("inodes", f"home-{S}", 9, node="talosw03")],
        [check("16m", SPACE, S), check("16m", INODES, S)]))
    tests.append(group(
        "space and inodes: two sessions low give two alerts each",
        [*home("space", f"home-{S}", 10), *home("space", f"home-{T}", 12),
         *home("inodes", f"home-{S}", 5), *home("inodes", f"home-{T}", 8)],
        [check("16m", SPACE, S, T), check("16m", INODES, S, T)]))
    return dict(rule_files=["rules-noann.yaml"], evaluation_interval="30s", tests=tests)


COMMON = (
    "This warning pages nobody and shows only in Alertmanager and Grafana. An automated "
    "responder reports it and changes nothing: it never suspends, resizes or restarts a "
    "session. A sudden runaway can still be killed before this fires.")
HOME_CARE = (
    "should clear its own caches (Go build cache, npm cache, browser downloads) and push "
    "its work. HOME growth is not enabled yet. Never delete another session's files.")


def annotations():
    mem = dict(
        summary=f"dev-env session {S} used 90% of its memory limit in the last 5 minutes.",
        description=(
            f"At its limit the kernel kills a process in the session, often the agent. "
            f"Run fewer browsers or tests at once in {S}. Or raise it at a quiet moment, in "
            f"this order: `agent-run suspend {S}`, wait for its pod to go, "
            f"`agent-run resize {S} --size L` (or `--memory`, up to the configured maximum), "
            f"then `agent-run resume {S}`. This needs agent-run 2.118.0 or later. Only Tom, "
            f"a trusted client, a workbench session or the session's own parent may do it. "
            f"The conversation and HOME are kept. If the session is already at the maximum, "
            f"only less parallel work helps. {COMMON}"))
    space = dict(
        summary=f"dev-env session {S} has 14% of its HOME space free.",
        description=(
            f"Session {S} {HOME_CARE} The cluster's KubePersistentVolumeFillingUp warning "
            f"also needs a forecast of full within 4 days, and its critical form starts "
            f"under 3%. {COMMON}"))
    inodes = dict(
        summary=f"dev-env session {S} has 9% of its HOME inodes free.",
        description=(
            f"Many small files fill the inodes, often caches. Session {S} {HOME_CARE} "
            f"The cluster's KubePersistentVolumeInodesFillingUp warning also needs a "
            f"forecast of full within 4 days, and its critical form starts under 3%. "
            f"{COMMON}"))
    tests = [
        group("rendered memory text", [ws(S, PEAK), limit(S, const(8 * GI))],
              [check("5m", MEM, S, annotations=mem)]),
        group("rendered HOME space text", home("space", f"home-{S}", 14),
              [check("16m", SPACE, S, annotations=space)]),
        group("rendered HOME inodes text", home("inodes", f"home-{S}", 9),
              [check("16m", INODES, S, annotations=inodes)]),
    ]
    return dict(rule_files=["rules.yaml"], evaluation_interval="30s", tests=tests)


if __name__ == "__main__":
    which = sys.argv[1] if len(sys.argv) > 1 else "behavior"
    print(json.dumps({"behavior": behavior, "annotations": annotations}[which](), indent=2))
