#!/usr/bin/env python3
"""Replay CNPGBackupStale with promtool and compare the Kustomize renders."""

import argparse
import csv
from datetime import datetime
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import tarfile
import tempfile
import xml.etree.ElementTree as ET


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
APP = Path("kubernetes/main/apps/database/cloudnative-pg/app")
MANIFEST = APP / "prometheusrule.yaml"
BASELINE = "d3d962df29d514601f01c65d6b01abf28154386f"
ALERT = "CNPGBackupStale"
JOB = "database/postgres16"
METRIC = "cnpg_collector_last_available_backup_timestamp"
EVAL_INTERVAL = 30
END = 4200

# All offsets are relative to the observed evaluation at 04:01:18.609 UTC.
PENDING = 30                     # 04:01:48.609 UTC
FIRING = {"baseline": 3630, "candidate": 3930}
CLEAR = 3690                     # 05:02:48.609 UTC on all 14 nights
MISSING = 4051                   # Stale markers after both versions have fired
MISSING_EVAL = 4080              # First evaluation after the stale markers

CHILD_ENV = {
    key: value for key, value in os.environ.items()
    if key != "KUBECONFIG" and not key.startswith("KUBERNETES_")
}
CHILD_ENV["GOMAXPROCS"] = "2"


def output(*command, data=None):
    return subprocess.check_output(command, input=data, cwd=ROOT, env=CHILD_ENV)


def read_rule(manifest):
    query = (
        'select(.kind == "PrometheusRule" and .metadata.name == "cloudnative-pg")'
        f' | .spec.groups[] | .rules[] | select(.alert == "{ALERT}")'
    )
    return json.loads(output("yq", "-o=json", query, "-", data=manifest))


def series(pod, previous, scrape_offset, *, update=None, disappears=None):
    values = ["_"] * (END + 1)
    # Warm up at t=0, then use the recorded 1m scrape phase rounded to seconds.
    values[0] = str(previous)
    for t in range(scrape_offset % 60, disappears or END + 1, 60):
        values[t] = str(update if update is not None and t >= scrape_offset else previous)
    if disappears is not None:
        values[disappears] = "stale"
    return {
        "series": f'{METRIC}{{namespace="database",job="{JOB}",pod="{pod}"}}',
        "values": " ".join(values),
    }


def inputs(previous, scrape_offset, *, update=None, disappears=None):
    return [
        series("postgres16-1", previous, scrape_offset, update=update, disappears=disappears),
        series("postgres16-7", 0, 17, disappears=disappears),
    ]


def case(name, origin, samples, pending=None, firing=None):
    checks = []
    for state, span in [("pending", pending), ("firing", firing)]:
        expr = f'count(ALERTS{{alertname="{ALERT}",alertstate="{state}",job="{JOB}",severity="critical"}}) or vector(0)'
        for t in range(0, END + 1, EVAL_INTERVAL):
            expected = span is not None and span[0] <= t < span[1]
            checks.append({
                "expr": expr,
                "eval_time": f"{t}s",
                "exp_samples": [{"labels": "{}", "value": int(expected)}],
            })
    return {
        "name": name,
        "start_timestamp": origin.isoformat(timespec="milliseconds"),
        "interval": "1s",
        "input_series": samples,
        "promql_expr_test": checks,
    }


def cases(version):
    fire = FIRING[version]
    tests = []
    with (HERE / "nights.csv").open(newline="") as fixture:
        for row in csv.DictReader(fixture):
            previous_at = datetime.fromisoformat(row["previous_reported_backup_utc"])
            completion_at = datetime.fromisoformat(row["reported_backup_utc"])
            collected_at = datetime.fromisoformat(row["first_new_sample_utc"])
            origin = collected_at.replace(hour=4, minute=1, second=18, microsecond=609000)
            previous = int(previous_at.timestamp())
            completion = int(completion_at.timestamp())
            scrape_offset = round((collected_at - origin).total_seconds())
            tests.append(case(
                f"{completion_at.date()} normal backup",
                origin,
                inputs(previous, scrape_offset, update=completion),
                pending=(PENDING, min(fire, CLEAR)),
                firing=(fire, CLEAR),
            ))
            if completion_at.date().isoformat() == "2026-12-08":
                tests.extend([
                    case("2026-12-08 backup never completes", origin,
                         inputs(previous, scrape_offset),
                         pending=(PENDING, fire), firing=(fire, END + 1)),
                    case("backup metric absent throughout", origin, []),
                    case("all backup series disappear while firing", origin,
                         inputs(previous, scrape_offset, disappears=MISSING),
                         pending=(PENDING, fire), firing=(fire, MISSING_EVAL)),
                ])
    return tests


def replay(version, work):
    manifest = (output("git", "show", f"{BASELINE}:{MANIFEST}") if version == "baseline"
                else (ROOT / MANIFEST).read_bytes())
    rule = read_rule(manifest)
    del rule["annotations"]  # Exercise alert state without notification text.
    (work / "rules.yml").write_text(json.dumps({"groups": [{"name": "cnpg.rules", "rules": [rule]}]}))
    (work / "tests.yml").write_text(json.dumps({
        "rule_files": ["rules.yml"],
        "evaluation_interval": f"{EVAL_INTERVAL}s",
        "tests": cases(version),
    }))
    default = shutil.which("promtool") or str(Path.home() / ".local/bin/promtool")
    promtool = Path(os.environ.get("PROMTOOL", default)).expanduser().resolve()
    result = subprocess.run(
        [promtool, "test", "rules", "--junit=results.xml", "tests.yml"],
        cwd=work, env=CHILD_ENV, check=False, capture_output=True, text=True,
    )
    if result.returncode:
        diagnostic_lines = (result.stderr or result.stdout).splitlines()
        print("\n".join(line for line in diagnostic_lines if line.strip())[:1500])
    report = work / "results.xml"
    if not report.exists():
        raise SystemExit(f"{version}: 0 cases reported by promtool (exit {result.returncode})")
    tests = ET.parse(report).findall(".//testcase")
    failed = sum(test.find("failure") is not None or test.find("error") is not None for test in tests)
    print(f"{version}: {len(tests) - failed} passed, {failed} failed")
    return result.returncode


def verify_render(work):
    pinned_app = output("git", "archive", BASELINE, str(APP))
    with tarfile.open(fileobj=io.BytesIO(pinned_app)) as tar:
        tar.extractall(work)
    before = output("kustomize", "build", str(work / APP))
    after = output("kustomize", "build", str(ROOT / APP))
    before_lines = before.splitlines(keepends=True)
    after_lines = after.splitlines(keepends=True)
    changed = [
        (old.lstrip(), new.lstrip())
        for old, new in zip(before_lines, after_lines) if old != new
    ]
    before_rule = read_rule(before)
    after_rule = read_rule(after)
    if (len(before_lines) != len(after_lines)
            or changed != [(b"for: 1h\n", b"for: 1h5m\n")]
            or before_rule.get("for") != "1h"
            or after_rule != {**before_rule, "for": "1h5m"}):
        raise SystemExit("render: 0 passed, 1 failed. Expected only CNPGBackupStale for to change")
    print("render: 1 passed, 0 failed. The other five rules are byte-identical")
    return 0


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("command", choices=["baseline", "candidate", "render"])
    args = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="cnpg-backup-stale-") as directory:
        work = Path(directory)
        return verify_render(work) if args.command == "render" else replay(args.command, work)


if __name__ == "__main__":
    raise SystemExit(main())
