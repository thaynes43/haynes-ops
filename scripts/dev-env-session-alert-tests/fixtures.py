"""Offline promtool scenarios for the dev-env session warnings (OP1480, OP251).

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
TMP = "DevEnvSessionTmpHigh"
SPACE = "DevEnvSessionHomeSpaceLow"
INODES = "DevEnvSessionHomeInodesLow"
STEPS_PER_MIN = 4  # 15s series interval


# Pod uids in the shape cAdvisor carries them in its cgroup id.
U1 = "3f6c1a0e-8d2b-4c7e-9a51-0b2d4e6f8a11"
U2 = "3f6c1a0e-8d2b-4c7e-9a51-0b2d4e6f8a22"


def ws(pod, values, namespace="dev-agents", container="agent", cid="c1", node="talosw02",
       uid=U1):
    return dict(series=(
        f'container_memory_working_set_bytes{{namespace="{namespace}",container="{container}",'
        f'pod="{pod}",id="/kubepods/burstable/pod{uid}/{cid}",name="{cid}",node="{node}",'
        f'job="kubelet",metrics_path="/metrics/cadvisor"}}'), values=values)


def limit(pod, values, namespace="dev-agents", container="agent", uid=U1, node="talosw02",
          resource="memory", unit="byte", instance="10.0.0.1:8080"):
    return dict(series=(
        f'kube_pod_container_resource_limits{{namespace="{namespace}",container="{container}",'
        f'pod="{pod}",uid="{uid}",node="{node}",resource="{resource}",unit="{unit}",'
        f'instance="{instance}",job="kube-state-metrics"}}'), values=values)


def vol(metric, claim, values, namespace="dev-agents", node="talosw02"):
    return dict(series=(
        f'{metric}{{namespace="{namespace}",persistentvolumeclaim="{claim}",node="{node}",'
        f'instance="{node}:10250",job="kubelet",metrics_path="/metrics"}}'), values=values)


def tmp_metric(kind, session, values, replica=1):
    return dict(series=(
        f'dev_env_session_tmp_{kind}_bytes{{session="{session}",'
        f'instance="operator-{replica}:8080",pod="dev-env-operator-{replica}",'
        'namespace="dev-env-system",job="dev-env-operator"}'), values=values)


def tmp_usage(session, ratio, limit_gib, replica=1):
    limit_bytes = limit_gib * GI
    return [tmp_metric("used", session, const(ratio * limit_bytes), replica),
            tmp_metric("limit", session, const(limit_bytes), replica)]


def const(value, minutes=60):
    if value == "NaN":  # the series notation has no NaN repeat
        return " ".join(["NaN"] * (minutes * STEPS_PER_MIN + 1))
    return f"{value}x{minutes * STEPS_PER_MIN}"


def alerts(alertname, *sessions, annotations=None):
    """A session is a name or a (name, value) pair for the memory and /tmp rules.

    In the matrix, run.sh keeps one annotation on those rules, $value as a percentage.
    """
    found = []
    for session in sessions:
        ann = annotations or {}
        if isinstance(session, tuple):
            session, value = session
            ann = dict(value=value)
        found.append(dict(
            exp_labels=dict(session=session, severity="warning", namespace="dev-agents"),
            exp_annotations=ann))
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


def tmp_behavior():
    tests = []
    for limit_gib in (8, 16, 32):
        tests.extend([
            group(f"/tmp: 84% of {limit_gib}Gi stays silent", tmp_usage(S, 0.84, limit_gib),
                  [check("5m", TMP)]),
            group(f"/tmp: exactly 85% of {limit_gib}Gi stays silent", tmp_usage(S, 0.85, limit_gib),
                  [check("5m", TMP)]),
            group(f"/tmp: 86% of {limit_gib}Gi fires at the first evaluation",
                  tmp_usage(S, 0.86, limit_gib), [check("0s", TMP, (S, "86%"))]),
        ])
    tests.append(group(
        "/tmp: two replicas report the same reading and give one warning",
        [*tmp_usage(S, 0.86, 16), *tmp_usage(S, 0.86, 16, replica=2)],
        [check("1m", TMP, (S, "86%"))]))
    # The older reading has more used bytes but a lower ratio because its limit is larger.
    tests.append(group(
        "/tmp: an older lower ratio loses after division within each replica",
        [*tmp_usage(S, 0.86, 16), *tmp_usage(S, 0.60, 32, replica=2)],
        [check("1m", TMP, (S, "86%"))]))
    # Both gauges go stale at 2m30s, when the 30m hold starts.
    tests.append(group(
        "/tmp: both gauges disappear and the warning holds for 30m",
        [tmp_metric("used", S, f"{0.86 * 8 * GI}x9 stale"),
         tmp_metric("limit", S, f"{8 * GI}x9 stale")],
        [check("2m", TMP, (S, "86%")), check("2m30s", TMP, (S, "86%")),
         check("32m", TMP, (S, "86%")), check("32m30s", TMP)]))
    tests.append(group(
        "/tmp: a gauge missing its partner cannot use another session's gauge",
        [tmp_metric("used", S, const(15 * GI)), tmp_metric("limit", T, const(16 * GI))],
        [check("5m", TMP)]))
    tests.append(group(
        "/tmp: gauges from different replicas do not match",
        [tmp_metric("used", S, const(15 * GI)),
         tmp_metric("limit", S, const(16 * GI), replica=2)],
        [check("5m", TMP)]))
    tests.append(group(
        "/tmp: two sessions have readings and only one is above 85%",
        [*tmp_usage(S, 0.86, 32), *tmp_usage(T, 0.84, 8)],
        [check("1m", TMP, (S, "86%"))]))
    return tests


def behavior():
    tests = []
    hi = (S, "90%")
    tests.append(group(
        "memory: one 15s peak above 85% fires at once, names the session, keeps firing 30m",
        [ws(S, PEAK), limit(S, const(8 * GI))],
        [check("2m30s", MEM), check("3m", MEM, hi), check("4m", MEM, hi),
         check("10m", MEM, hi), check("37m", MEM, hi), check("40m", MEM)]))
    # The 15s readings of dev-env-1228-211116 on 2026-12-28, 0m = 21:24:00Z, up to the last
    # one before the kill at 6m10s. This replays the threshold only: here an evaluation
    # falls on the first high sample; live it came 13s later. With "for: 1m" the same
    # readings first fire at 4m.
    tests.append(group(
        "memory: the readings before the kill of 2026-12-28 fire at the first one above 85%",
        [ws(S, f"{1.67 * GI}x10 {2.82 * GI} {3.58 * GI} {3.98 * GI}x11 stale"),
         limit(S, const(4 * GI))],
        [check("2m30s", MEM), check("3m", MEM, (S, "89.5%")),
         check("3m30s", MEM, (S, "99.5%")), check("6m", MEM, (S, "99.5%"))]))
    # The next three fire only because the rule has no "for": the join holds under a minute.
    # A real peak at 3m, the pod ends at 3m30s, and a resume starts a new pod at 5m.
    tests.append(group(
        "memory: a peak just before a pod ends fires, and still shows after a resume",
        [ws(S, f"{4 * GI}x11 {0.9 * 8 * GI}x1 stale"), limit(S, f"{8 * GI}x13 stale"),
         ws(S, f"_x20 {1 * GI}x200", cid="c2", uid=U2),
         limit(S, f"_x20 {8 * GI}x200", uid=U2)],
        [check("2m30s", MEM), check("3m", MEM, hi), check("10m", MEM, hi),
         check("32m", MEM, hi), check("34m", MEM)]))
    # One pod. Its limit is there until 2m and memory is at 50%. The limit goes missing,
    # the peak comes at 3m, and the limit is back from 5m to 5m15s only.
    tests.append(group(
        "memory: an old peak fires when the pod's missing limit comes back for a moment",
        [ws(S, PEAK), limit(S, f"{8 * GI}x7 stale _x11 {8 * GI}x1 stale")],
        [check("1m30s", MEM), check("4m30s", MEM), check("5m", MEM, hi),
         check("34m", MEM, hi), check("36m", MEM)],
        [dict(expr=f'kube_pod_container_resource_limits{{pod="{S}"}}', eval_time=when,
              exp_samples=[dict(labels=limit(S, "")["series"], value=8 * GI)] if there else [])
         for when, there in (("1m45s", True), ("2m", False), ("4m45s", False), ("5m", True),
                             ("5m15s", True), ("5m30s", False))]))
    # Raised in place from 8Gi to 24Gi; memory is at 12Gi while the old limit still shows.
    tests.append(group(
        "memory: a jump right after a raise in place gives the known false warning",
        [ws(S, f"{4 * GI}x11 {12 * GI}x220"), limit(S, f"{8 * GI}x13 {24 * GI}x220")],
        [check("2m30s", MEM), check("3m", MEM, (S, "150%")), check("10m", MEM, (S, "150%")),
         check("34m", MEM)]))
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
        [check("5m", MEM, hi), check("39m", MEM, hi), check("41m", MEM)],
        [dict(expr=(
            'kube_pod_container_resource_limits{namespace="dev-agents",container="agent",'
            'resource="memory"}'), eval_time="11m",
            exp_samples=[dict(labels=(
                f'kube_pod_container_resource_limits{{namespace="dev-agents",container="agent",'
                f'pod="{S}",uid="{U1}",node="talosw02",resource="memory",unit="byte",'
                f'instance="10.0.0.1:8080",job="kube-state-metrics"}}'), value=24 * GI)])]))
    # The container restarts at 5m: the old id goes stale, a new id in the same pod takes
    # over. Both are in the 5 minute window until 10m.
    tests.append(group(
        "memory: a container restart with a new id gives one alert with the right value",
        [ws(S, f"{0.9 * 8 * GI}x19 stale", cid="old"),
         ws(S, f"_x20 {0.9 * 8 * GI}x200", cid="new"),
         limit(S, const(8 * GI))],
        [check("3m", MEM, hi), check("5m", MEM, hi), check("6m", MEM, hi),
         check("12m", MEM, hi)]))
    tests.append(group(
        "memory: a container restart at 50% stays silent (the two ids are not added)",
        [ws(S, f"{0.5 * 8 * GI}x19 stale", cid="old"),
         ws(S, f"_x20 {0.5 * 8 * GI}x200", cid="new"),
         limit(S, const(8 * GI))],
        [check("6m", MEM), check("9m", MEM)]))
    # The rescue hold pod: the session pod (uid U1, 8Gi) goes at 10m15s, and a pod with
    # the same name (uid U2, 4Gi) starts at 11m. Without the uid join the old pod's
    # peak is divided by the new limit.
    hold_limits = [limit(S, f"{8 * GI}x40 stale"),
                   limit(S, f"_x44 {4 * GI}x200", uid=U2)]
    tests.append(group(
        "memory: a pod replaced by a smaller one, 75% of 8Gi then 5% of 4Gi, stays silent",
        [ws(S, f"{0.75 * 8 * GI}x40 stale"),
         ws(S, f"_x44 {0.05 * 4 * GI}x200", cid="c2", uid=U2), *hold_limits],
        [check("9m", MEM), check("13m", MEM), check("40m", MEM)]))
    tests.append(group(
        "memory: a pod replaced by a smaller one at 90% gives one alert at 90%, not 180%",
        [ws(S, f"{0.9 * 8 * GI}x40 stale"),
         ws(S, f"_x44 {0.05 * 4 * GI}x200", cid="c2", uid=U2), *hold_limits],
        [check("5m", MEM, hi), check("13m", MEM, hi), check("39m", MEM, hi),
         check("41m", MEM)]))
    # kube-state-metrics can serve the old and the new pod uid side by side for a while,
    # and two of its replicas can serve one pod.
    tests.append(group(
        "memory: limits of an old and a new pod uid give one alert, on the running pod",
        [ws(S, const(0.9 * 8 * GI), uid=U2), limit(S, const(8 * GI)),
         limit(S, const(8 * GI), uid=U2)],
        [check("5m", MEM, hi)]))
    tests.append(group(
        "memory: two kube-state-metrics series for one pod give one alert, no matching error",
        [ws(S, const(0.9 * 8 * GI)), limit(S, const(8 * GI)),
         limit(S, const(8 * GI), instance="10.0.0.2:8080")],
        [check("5m", MEM, hi)]))
    tests.append(group(
        "memory: one replica still on 8Gi after a raise to 24Gi takes the higher limit",
        [ws(S, const(0.9 * 8 * GI)), limit(S, const(24 * GI)),
         limit(S, const(8 * GI), instance="10.0.0.2:8080")],
        [check("5m", MEM), check("20m", MEM)]))
    tests.append(group(
        "memory: another container's or resource's limit in the pod is not the agent's",
        [ws(S, const(0.9 * 8 * GI)), limit(S, const(8 * GI)),
         limit(S, const(32 * GI), container="sidecar"),
         limit(S, const(32 * GI), resource="ephemeral_storage")],
        [check("5m", MEM, hi)]))
    # A pod uid is unique, so this cannot happen live; it pins the namespace filter.
    tests.append(group(
        "memory: a limit series from another namespace is never used",
        [ws(S, const(0.9 * 8 * GI)), limit(S, const(8 * GI)),
         limit(S, const(32 * GI), namespace="dev-tools")],
        [check("5m", MEM, hi)]))
    tests.append(group(
        "memory: another namespace or container never fires",
        [ws(S, const(0.95 * 8 * GI), namespace="dev-tools"),
         limit(S, const(8 * GI), namespace="dev-tools"),
         ws(T, const(0.95 * 8 * GI), container="portal", uid=U2),
         limit(T, const(8 * GI), container="portal", uid=U2),
         ws(T, const(0.1 * 8 * GI), uid=U2), limit(T, const(8 * GI), uid=U2)],
        [check("5m", MEM), check("20m", MEM)]))
    tests.append(group(
        "memory: two sessions high give two alerts",
        [ws(S, const(0.9 * 8 * GI)), limit(S, const(8 * GI)),
         ws(T, const(0.95 * 24 * GI), node="talosw03", uid=U2),
         limit(T, const(24 * GI), node="talosw03", uid=U2)],
        [check("5m", MEM, hi, (T, "95%"))]))
    tests.append(group(
        "memory: no memory limit gives no alert, and a cpu limit is not used",
        [ws(S, const(0.99 * 8 * GI)), limit(S, const(4), resource="cpu", unit="core")],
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
        "space: exactly 15% free stays silent",
        home("space", f"home-{S}", 15),
        [check("20m", SPACE)]))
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
        "inodes: dropping to 9% at 10m fires at 25m, recovery keeps firing 30m",
        [vol("kubelet_volume_stats_inodes_free", f"home-{S}", "50x39 9x80 50x200"),
         vol("kubelet_volume_stats_inodes", f"home-{S}", const(100, 80))],
        [check("24m30s", INODES), check("25m", INODES, S), check("45m", INODES, S),
         check("59m", INODES, S), check("61m", INODES)]))
    tests.append(group(
        "inodes: HOME at 11% inodes stays silent",
        home("inodes", f"home-{S}", 11),
        [check("20m", INODES)]))
    tests.append(group(
        "dev-env-shared, another claim and NaN never fire",
        [*home("space", "dev-env-shared", 5),
         *home("space", f"cache-{S}", 5), *home("inodes", f"cache-{S}", 5),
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
        "space and inodes: a claim reported by two nodes gives one alert on the lower value",
        [*home("space", f"home-{S}", 14), *home("space", f"home-{S}", 16, node="talosw03"),
         *home("inodes", f"home-{S}", 9), *home("inodes", f"home-{S}", 11, node="talosw03")],
        [check("16m", SPACE, S), check("16m", INODES, S)]))
    tests.append(group(
        "space and inodes: two sessions low give two alerts each",
        [*home("space", f"home-{S}", 10), *home("space", f"home-{T}", 12),
         *home("inodes", f"home-{S}", 5), *home("inodes", f"home-{T}", 8)],
        [check("16m", SPACE, S, T), check("16m", INODES, S, T)]))
    tests.extend(tmp_behavior())
    return dict(rule_files=["rules-noann.yaml"], evaluation_interval="30s", tests=tests)


PAGES = (
    "This warning pages nobody and nothing acts on it. It shows in Alertmanager, Grafana "
    "and the Pages view of the dev-env portal.")
AFTER = "The warning stays up to 30 minutes after a fix."
# The 5 minute peak window adds to the 30 minute hold.
MEM_AFTER = "The warning stays up to 35 minutes after a fix."
MEM_TAIL = f"{PAGES} A sudden runaway can still be killed before this fires. {MEM_AFTER}"
HOME_TAIL = f"{PAGES} A sudden burst of writes can still fill HOME before this fires. {AFTER}"
HOME_CARE = (
    "should clear its own caches (Go build cache, npm cache, browser downloads) and push "
    "its work. HOME growth is not enabled yet. Never delete another session's files.")


def annotations():
    mem = dict(
        summary=f"dev-env session {S} used 90% of its memory limit in the last 5 minutes.",
        description=(
            f"At its limit the kernel kills a process in the session, often the agent. "
            f"Run fewer browsers or tests at once in {S}. Or raise it at a quiet moment. "
            f"Suspend stops the agent and everything it is running, and a headless task does "
            f"not carry on after a resume, so let it finish first. With agent-run 2.119.0 "
            f"or later, in this order: `agent-run suspend {S}`, wait for its pod to go, "
            f"`agent-run resize {S} --size L` (or `--memory <size>`, up to the configured "
            f"maximum), then `agent-run resume {S}`. Only Tom, a trusted client, a workbench "
            f"session or the session's "
            f"own parent may resize. Some sessions refuse a resize; they resume unchanged. "
            f"The conversation and HOME are kept. If the session is already at the maximum, "
            f"only less parallel work helps. {MEM_TAIL}"))
    tmp = dict(
        summary=f"dev-env session {S} used 86% of its /tmp limit.",
        description=(
            "At the limit, Kubernetes ends the pod and its /tmp is lost. "
            "HOME and the conversation stay, but the session is down until someone runs "
            f"`agent-run suspend {S}`, waits for its pod to go, and runs "
            f"`agent-run resume {S}`. A headless task does not carry on after that, and a "
            "summoned session cannot be resumed. So act before the limit. "
            "Remove the session's own large files in /tmp or move them to HOME. "
            "Never delete another session's files. "
            f"The reading can be too low when a folder is very large. {PAGES} {AFTER}"))
    space = dict(
        summary=f"dev-env session {S} has 14% of its HOME space free.",
        description=(
            f"Session {S} {HOME_CARE} {HOME_TAIL}"))
    inodes = dict(
        summary=f"dev-env session {S} has 9% of its HOME inodes free.",
        description=(
            f"Many small files fill the inodes, often caches. Session {S} {HOME_CARE} "
            f"{HOME_TAIL}"))
    tests = [
        group("rendered memory text", [ws(S, PEAK), limit(S, const(8 * GI))],
              [check("5m", MEM, S, annotations=mem)]),
        group("rendered /tmp text", tmp_usage(S, 0.86, 32),
              [check("1m", TMP, S, annotations=tmp)]),
        group("rendered HOME space text", home("space", f"home-{S}", 14),
              [check("16m", SPACE, S, annotations=space)]),
        group("rendered HOME inodes text", home("inodes", f"home-{S}", 9),
              [check("16m", INODES, S, annotations=inodes)]),
    ]
    return dict(rule_files=["rules.yaml"], evaluation_interval="30s", tests=tests)


if __name__ == "__main__":
    which = sys.argv[1] if len(sys.argv) > 1 else "behavior"
    print(json.dumps({"behavior": behavior, "annotations": annotations}[which](), indent=2))
