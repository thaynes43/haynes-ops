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
ROOK = "kubernetes/main/apps/storage/rook-ceph/rook-ceph/cluster"
OPERATOR = "kubernetes/main/apps/dev-env-system/operator/app/prometheusrule.yaml"

CEPH = "CephDaemonCrash"
RESCUE = "DevEnvRescueFailed"
CEPH_INPUT = 'ceph_health_detail{name="RECENT_CRASH",job="rook-ceph-mgr"}'
RESCUE_INPUT = 'dev_env_session_rescue_failed{session="example"}'
EVALUATION = 30


def output(*command, data=None):
    return subprocess.check_output(command, input=data, text=True, cwd=ROOT)


def source(path, ref):
    return output("git", "show", f"{ref}:{path}") if ref else (ROOT / path).read_text()


def select_yaml(document, expression, out="json"):
    return output("yq", "-o", out, expression, "-", data=document)


def render_rules(work, ref):
    chart = source(f"{ROOK}/ocirepository.yaml", ref)
    url = select_yaml(chart, ".spec.url", "yaml").strip()
    version = select_yaml(chart, ".spec.ref.tag", "yaml").strip()
    release = source(f"{ROOK}/helmrelease.yaml", ref)
    values = work / "values.yaml"
    values.write_text(select_yaml(release, ".spec.values", "yaml"))
    (work / "rook.yaml").write_text(output(
        "helm", "template", "rook-ceph-cluster", url,
        "--version", version, "--namespace", "rook-ceph", "--values", str(values),
        "--show-only", "templates/prometheusrules.yaml",
    ))
    patches = json.loads(select_yaml(release, ".spec.postRenderers[0].kustomize.patches"))
    (work / "kustomization.yaml").write_text(json.dumps({
        "apiVersion": "kustomize.config.k8s.io/v1beta1",
        "kind": "Kustomization",
        "resources": ["rook.yaml"],
        "patches": patches,
    }))

    groups = []
    for rendered, names in [
        (output("kustomize", "build", str(work)), {CEPH, "PrometheusJobMissing", "CephMgrPrometheusModuleInactive"}),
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


def case(name, alert, inputs, firing, pending, end):
    return {
        "name": name,
        "interval": "30s",
        "input_series": inputs,
        "promql_expr_test": alert_checks(alert, spans(*firing), spans(*pending), end),
    }


def cases(held_ceph):
    tests = []
    for name, gap_ticks in [("short gap", 1), ("longer than for", 3), ("stale scrape restart", 2),
                            ("beyond the hold", 5)]:
        end = (5 + gap_ticks) * EVALUATION
        covered = held_ceph and gap_ticks < 5
        first_end = 210 if held_ceph else 90
        tests.append(case(
            f"{CEPH} / {name}", CEPH,
            [samples(CEPH_INPUT, "1x2 stale " + "_ " * (gap_ticks - 1) + "1x2")],
            [(60, end + EVALUATION)] if covered else [(60, first_end), (end, end + EVALUATION)],
            [(0, 60)] if covered else [(0, 60), (end - 60, end)], end,
        ))

    # OP995/11113. Each point projects the 10s samples onto the observed 30s
    # evaluation grid. Stale markers at the two empty evaluations are inferred.
    # t=0 aligns to 22:14:28.346Z; the first firing in the window was already active.
    tests.append(case(
        f"{CEPH} / 2026-12-04 replay", CEPH,
        [samples(CEPH_INPUT, "1x7 stale 1x1 stale 1x5")],
        [(60, 540)] if held_ceph else [(60, 240), (420, 540)],
        [(0, 60)] if held_ceph else [(0, 60), (270, 330), (360, 420)], 510,
    ))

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
    return tests


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("rules", choices=("baseline", "candidate"))
    parser.add_argument("expect", choices=("baseline", "candidate"))
    args = parser.parse_args()
    promtool = os.environ.get("PROMTOOL", str(Path.home() / ".local/bin/promtool"))
    with tempfile.TemporaryDirectory(prefix="alert-gap-refire-") as directory:
        work = Path(directory)
        rules = render_rules(work, BASELINE if args.rules == "baseline" else None)
        (work / "rules.yml").write_text(json.dumps(rules))
        (work / "tests.yml").write_text(json.dumps({
            "rule_files": ["rules.yml"],
            "evaluation_interval": "30s",
            "tests": cases(args.expect == "candidate"),
        }))
        result = subprocess.run(
            [promtool, "test", "rules", "--junit=results.xml", "tests.yml"],
            cwd=work, env={**os.environ, "GOMAXPROCS": "2"}, check=False,
        )
        report = ET.parse(work / "results.xml")
        results = report.findall(".//testcase")
        failures = sum(test.find("failure") is not None or test.find("error") is not None for test in results)
        print(f"{args.rules} rules / {args.expect} expectations: {len(results) - failures} passed, {failures} failed")
        return result.returncode


if __name__ == "__main__":
    raise SystemExit(main())
