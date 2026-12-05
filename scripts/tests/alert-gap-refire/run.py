#!/usr/bin/env python3
"""Run the story 1004 cases against the rendered Prometheus rules."""

import argparse
import json
import os
from pathlib import Path
import subprocess
import tempfile
import xml.etree.ElementTree as ET

ROOT = Path(__file__).resolve().parents[3]
BASELINE = "b7358da8ff75466940597987c228024159bdd33b"
RULESETS = {
    "baseline": BASELINE,
    "hold-60": "9b17b82645a889e5ac22816b8631bf8715a15c99",
    "candidate": None,
}
ROOK = "kubernetes/main/apps/storage/rook-ceph/rook-ceph/cluster"
OPERATOR = "kubernetes/main/apps/dev-env-system/operator/app/prometheusrule.yaml"

CEPH = "CephDaemonCrash"
RESCUE = "DevEnvRescueFailed"
CEPH_INPUT = 'ceph_health_detail{name="RECENT_CRASH",job="rook-ceph-mgr"}'
RESCUE_INPUT = 'dev_env_session_rescue_failed{session="example"}'
CEPH_UP = 'up{job="rook-ceph-mgr"}'
OPERATOR_SESSIONS = "dev_env_sessions"
EVALUATION = 30


def prometheus_env():
    env = {
        key: value for key, value in os.environ.items()
        if key != "KUBECONFIG" and not key.startswith("KUBERNETES_")
    }
    env["GOMAXPROCS"] = "2"
    return env


def output(*command, data=None):
    return subprocess.check_output(command, input=data, text=True, cwd=ROOT)


def source(path, ref):
    return output("git", "show", f"{ref}:{path}") if ref else (ROOT / path).read_text()


def select_yaml(document, expression, out="json"):
    return output("yq", "-o", out, expression, "-", data=document)


def post_render(work, release, manifest):
    (work / "rook.yaml").write_text(manifest)
    patches = json.loads(select_yaml(release, ".spec.postRenderers[0].kustomize.patches"))
    (work / "kustomization.yaml").write_text(json.dumps({
        "apiVersion": "kustomize.config.k8s.io/v1beta1",
        "kind": "Kustomization",
        "resources": ["rook.yaml"],
        "patches": patches,
    }))
    return subprocess.run(
        ["kustomize", "build", str(work)], cwd=ROOT, capture_output=True, text=True, check=False,
    )


def render_rules(work, ref):
    chart = source(f"{ROOK}/ocirepository.yaml", ref)
    url = select_yaml(chart, ".spec.url", "yaml").strip()
    version = select_yaml(chart, ".spec.ref.tag", "yaml").strip()
    release = source(f"{ROOK}/helmrelease.yaml", ref)
    values = work / "values.yaml"
    values.write_text(select_yaml(release, ".spec.values", "yaml"))
    manifest = output(
        "helm", "template", "rook-ceph-cluster", url,
        "--version", version, "--namespace", "rook-ceph", "--values", str(values),
        "--show-only", "templates/prometheusrules.yaml",
    )
    rook = post_render(work, release, manifest)
    rook.check_returncode()

    groups = []
    for rendered, names in [
        (rook.stdout, {CEPH, "PrometheusJobMissing", "CephMgrPrometheusModuleInactive"}),
        (source(OPERATOR, ref), {RESCUE, "DevEnvOperatorMetricsAbsent"}),
    ]:
        for group in json.loads(select_yaml(rendered, ".spec.groups")):
            selected = [rule for rule in group["rules"] if rule.get("alert") in names]
            if selected:
                # The test checks rule state. Notification text stays out of test output.
                for rule in selected:
                    rule.pop("annotations", None)
                groups.append({**group, "rules": selected})
    return {"groups": groups}


def samples(metric, values):
    return {"series": metric, "values": values}


def mgr_samples(metric, end, *gaps):
    """Use 10s scrapes, at +2s on the whole-second replay grid."""
    values = ["_"] * (end + 1)
    values[0] = "1"  # Warm up the first evaluation.
    values[2::10] = ["1"] * len(values[2::10])
    for first_stale, resume in gaps:
        values[first_stale:resume] = ["_"] * (resume - first_stale)
        values[first_stale] = "stale"
    return samples(metric, " ".join(values))


def spans(*intervals):
    """A list of [start, end) ranges in seconds on the evaluation grid."""
    return {t for start, end in intervals for t in range(start, end, EVALUATION)}


def alert_checks(alert, firing, pending, end):
    checks = []
    for state, expected in [("firing", firing), ("pending", pending)]:
        for t in range(0, end + 1, EVALUATION):
            checks.append({
                "expr": f'count(ALERTS{{alertname="{alert}",alertstate="{state}"}}) or vector(0)',
                "eval_time": f"{t}s",
                "exp_samples": [{"labels": "{}", "value": int(t in expected)}],
            })
    return checks


def case(name, alert, inputs, firing, pending, end, sample_interval="30s"):
    return {
        "name": name,
        "interval": sample_interval,
        "input_series": inputs,
        "promql_expr_test": alert_checks(alert, spans(*firing), spans(*pending), end),
    }


def cases(ruleset):
    tests = []
    held_ceph = ruleset == "hold-60"
    bridges_gap = ruleset != "baseline"
    ceph_clear = 150 if bridges_gap else 90
    early_clear = 120 if ruleset == "candidate" else ceph_clear
    recurrence_clear = 150 if held_ceph else 90
    # In the replay, scrapes are about 1.5s after each 10s boundary. Test
    # a failure just after the last matching evaluation and two scrapes
    # later, when the last good sample is inside the missing interval.
    tests.extend(ceph_gap_cases(62, "early scrape failure", early_clear))
    tests.extend(ceph_gap_cases(82, "late scrape failure", ceph_clear))

    # OP995/11113. t=0 aligns to 22:14:28.346Z. Recreate both pairs of
    # failed scrapes at 1s precision and infer a stale marker at each first
    # failure. The first firing in the window was already active.
    tests.append(case(
        f"{CEPH} / 2026-12-04 replay", CEPH,
        [mgr_samples(CEPH_INPUT, 510, (222, 242), (312, 332))],
        [(60, 540)] if bridges_gap else [(60, 240), (420, 540)],
        [(0, 60)] if bridges_gap else [(0, 60), (270, 330), (360, 420)], 510,
        sample_interval="1s",
    ))

    # The fixture counter represents a second crash record at 90s. The deployed
    # rule observes only RECENT_CRASH, which stays at 1 across that arrival.
    unseen_crash = case(
        f"{CEPH} / new crash record while RECENT_CRASH stays high", CEPH,
        [samples(CEPH_INPUT, "1x6"), samples("test_ceph_crash_records", "1x2 2x3")],
        [(60, 210)], [(0, 60)], 180,
    )
    unseen_crash["promql_expr_test"].append({
        "expr": "test_ceph_crash_records - test_ceph_crash_records offset 30s",
        "eval_time": "90s",
        "exp_samples": [{"labels": "{}", "value": 1}],
    })
    tests.append(unseen_crash)

    # The distinct critical alert becomes due at the first missed Ceph
    # evaluation. Assert its usual pending and firing times in all rulesets.
    distinct_alert = case(
        f"{RESCUE} / first firing during a Ceph gap", RESCUE,
        [samples(CEPH_INPUT, "0x36 1x2 stale 1x2"), samples(RESCUE_INPUT, "1x43")],
        [(1200, 1320)], [(0, 1200)], 1290,
    )
    distinct_alert["alert_rule_test"] = [{
        "eval_time": "1200s",
        "alertname": RESCUE,
        "exp_alerts": [{"exp_labels": {"namespace": "dev-agents", "session": "example", "severity": "critical"}}],
    }]
    distinct_alert["promql_expr_test"] += alert_checks(
        CEPH,
        spans((1170, 1320)) if bridges_gap else spans((1170, 1200), (1290, 1320)),
        spans((1110, 1170)) if bridges_gap else spans((1110, 1170), (1230, 1290)),
        1290,
    )
    tests.append(distinct_alert)

    for name, gap_ticks in [("short gap", 2), ("longer than for", 42), ("stale scrape restart", 6),
                            ("beyond the existing hold", 62)]:
        first_stale = 1230
        resume = first_stale + gap_ticks * EVALUATION
        end = resume + 1200
        expired = gap_ticks > 60
        tests.append(case(
            f"{RESCUE} / {name}", RESCUE,
            [samples(RESCUE_INPUT, "1x40 stale " + "_ " * (gap_ticks - 1) + "1x40")],
            [(1200, 3030), (end, end + EVALUATION)] if expired else [(1200, end + EVALUATION)],
            [(0, 1200), (resume, end)] if expired else [(0, 1200)], end,
        ))

    # A cold start and a new failure after a completed recovery both wait exactly
    # the deployed 'for'. Recovery begins at t=120s / t=1260s.
    tests.append(case(
        f"{CEPH} / new alerts and real recovery", CEPH,
        [samples(CEPH_INPUT, "0 1x2 0x5 1x3"), samples(CEPH_UP, "1x13")],
        [(90, 180 if held_ceph else 120), (360, 420)], [(30, 90), (300, 360)], 390,
    ))
    tests.append(case(
        f"{RESCUE} / new alerts and real recovery", RESCUE,
        [samples(RESCUE_INPUT, "0 1x40 0x61 1x40"), samples(OPERATOR_SESSIONS, "1x144")],
        [(1230, 3060), (4320, 4350)], [(30, 1230), (3120, 4320)], 4320,
    ))
    pending_survives_gap = ruleset == "candidate"
    tests.append(case(
        f"{CEPH} / gap while pending", CEPH,
        [mgr_samples(CEPH_INPUT, 150, (52, 82))],
        [(60, 180)] if pending_survives_gap else [(150, 180)],
        [(0, 60)] if pending_survives_gap else [(0, 60), (90, 150)],
        150, sample_interval="1s",
    ))
    # One 1 at t=29 starts pending at t=30. Scrapes fail from t=39
    # until a 0 at t=99. At t=90 the 1 is 61s old and cannot fire,
    # though the previous 70s expression would still see it.
    tests.append(case(
        f"{CEPH} / one positive scrape before a 60s scrape outage", CEPH,
        [samples(CEPH_INPUT, "_x28 1 _x8 stale _x58 0")],
        [], [(30, 90 if pending_survives_gap else 60)], 120, sample_interval="1s",
    ))
    # With healthy telemetry, explicit zeros model real clearance. Test a
    # return inside the hold, exactly at expiry, and one evaluation later.
    for clear_ticks in (1, 2, 3):
        clearance = clear_ticks * EVALUATION
        resume = 90 + clearance
        end = resume + 60
        bridged = held_ceph and clear_ticks <= 2
        tests.append(case(
            f"{CEPH} / same-label recurrence after {clearance}s of real clearance", CEPH,
            [samples(CEPH_INPUT, f"1x2 0x{clear_ticks - 1} 1x2"),
             samples(CEPH_UP, f"1x{end // EVALUATION}")],
            [(60, end + EVALUATION)] if bridged else [(60, recurrence_clear), (end, end + EVALUATION)],
            [(0, 60)] if bridged else [(0, 60), (resume, end)], end,
        ))

    ceph_missing = case(
        f"{CEPH} / telemetry missing with target absent", CEPH,
        [mgr_samples(CEPH_INPUT, 240, (82, 241)), mgr_samples(CEPH_UP, 240, (82, 241))],
        [(60, ceph_clear)], [(0, 60)], 240, sample_interval="1s",
    )
    ceph_missing["promql_expr_test"] += alert_checks(
        "PrometheusJobMissing", spans((120, 270)), spans((90, 120)), 240,
    )
    tests.append(ceph_missing)

    ceph_partial = case(
        f"{CEPH} / telemetry missing with healthy target", CEPH,
        [mgr_samples(CEPH_INPUT, 1800, (62, 1801)), mgr_samples(CEPH_UP, 1800)],
        [(60, early_clear)], [(0, 60)], 1800, sample_interval="1s",
    )
    ceph_partial["promql_expr_test"] += alert_checks("PrometheusJobMissing", set(), set(), 1800)
    ceph_partial["promql_expr_test"] += alert_checks("CephMgrPrometheusModuleInactive", set(), set(), 1800)
    tests.append(ceph_partial)

    rescue_missing = case(
        f"{RESCUE} / operator metrics missing", RESCUE,
        [samples(RESCUE_INPUT, "1x40 stale"), samples(OPERATOR_SESSIONS, "1x40 stale")],
        [(1200, 3030)], [(0, 1200)], 3060,
    )
    rescue_missing["promql_expr_test"] += alert_checks(
        "DevEnvOperatorMetricsAbsent", spans((2130, 3090)), spans((1230, 2130)), 3060,
    )
    tests.append(rescue_missing)

    rescue_partial = case(
        f"{RESCUE} / one failure series missing with operator metrics present", RESCUE,
        [samples(RESCUE_INPUT, "1x40 stale"), samples(OPERATOR_SESSIONS, "1x102")],
        [(1200, 3030)], [(0, 1200)], 3060,
    )
    rescue_partial["promql_expr_test"] += alert_checks("DevEnvOperatorMetricsAbsent", set(), set(), 3060)
    tests.append(rescue_partial)
    return tests


def ceph_gap_cases(first_stale, phase, ceph_clear):
    for missed in (1, 2, 3):
        resume = 90 + missed * EVALUATION
        end = resume + 60
        bridged = resume <= ceph_clear
        yield case(
            f"{CEPH} / {missed} missed evaluation(s), {phase}", CEPH,
            [mgr_samples(CEPH_INPUT, end, (first_stale, resume - 8))],
            [(60, end + EVALUATION)] if bridged else [(60, ceph_clear), (end, end + EVALUATION)],
            [(0, 60)] if bridged else [(0, 60), (resume, end)],
            end, sample_interval="1s",
        )


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rules", choices=RULESETS)
    parser.add_argument("expect", choices=RULESETS)
    args = parser.parse_args()
    promtool = os.environ.get("PROMTOOL", str(Path.home() / ".local/bin/promtool"))
    with tempfile.TemporaryDirectory(prefix="alert-gap-refire-") as directory:
        work = Path(directory)
        rules = render_rules(work, RULESETS[args.rules])
        (work / "rules.yml").write_text(json.dumps(rules))
        (work / "tests.yml").write_text(json.dumps({
            "rule_files": ["rules.yml"],
            "evaluation_interval": "30s",
            "tests": cases(args.expect),
        }))
        result = subprocess.run(
            [promtool, "test", "rules", "--junit=results.xml", "tests.yml"],
            cwd=work, env=prometheus_env(), check=False,
        )
        report = ET.parse(work / "results.xml")
        results = report.findall(".//testcase")
        failures = sum(test.find("failure") is not None or test.find("error") is not None for test in results)
        print(f"{args.rules} rules / {args.expect} expectations: {len(results) - failures} passed, {failures} failed")
        return result.returncode


if __name__ == "__main__":
    raise SystemExit(main())
