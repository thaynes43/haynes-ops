#!/usr/bin/env python3
"""Replay CNPGBackupStale with promtool and compare the Kustomize renders."""

import argparse
import csv
from dataclasses import dataclass
from datetime import datetime
import io
import json
from math import ceil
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
END = 5700

# All offsets are relative to the observed evaluation at 04:01:18.609 UTC.
PENDING = 30  # 04:01:48.609 UTC at the observed five-hour offset
FOR_SECONDS = {"baseline": 3600, "candidate": 5400}
MISSING = 5551  # Stale markers after both versions have fired
OBSERVED_OFFSET_HOURS = 5
REPORTED_OFFSETS = (OBSERVED_OFFSET_HOURS, 4, 0)

CHILD_ENV = {
    key: value for key, value in os.environ.items()
    if key != "KUBECONFIG" and not key.startswith("KUBERNETES_")
}
CHILD_ENV["GOMAXPROCS"] = "2"


@dataclass(frozen=True)
class Night:
    previous: datetime
    reported: datetime
    first_scrape: datetime

    @property
    def origin(self):
        return self.first_scrape.replace(hour=4, minute=1, second=18, microsecond=609000)


def output(*command, data=None):
    return subprocess.check_output(command, input=data, cwd=ROOT, env=CHILD_ENV)


def read_rule(manifest):
    query = (
        'select(.kind == "PrometheusRule" and .metadata.name == "cloudnative-pg")'
        f' | .spec.groups[] | .rules[] | select(.alert == "{ALERT}")'
    )
    return json.loads(output("yq", "-o=json", query, "-", data=manifest))


def series(pod, previous, scrape_offset, *, end, update=None, disappears=None):
    values = ["_"] * (end + 1)
    # Warm up at t=0, then use the recorded 1m scrape phase on the input grid.
    values[0] = str(previous)
    for t in range(scrape_offset % 60, disappears or end + 1, 60):
        values[t] = str(update if update is not None and t >= scrape_offset else previous)
    if disappears is not None:
        values[disappears] = "stale"
    return {
        "series": f'{METRIC}{{namespace="database",job="{JOB}",pod="{pod}"}}',
        "values": " ".join(values),
    }


def inputs(previous, scrape_offset, *, end=END, update=None, disappears=None):
    return [
        series("postgres16-1", previous, scrape_offset, end=end, update=update, disappears=disappears),
        series("postgres16-7", 0, 17, end=end, disappears=disappears),
    ]


def case(name, origin, samples, *, end=END, pending=None, firing=None):
    checks = []
    for state, span in [("pending", pending), ("firing", firing)]:
        expr = f'count(ALERTS{{alertname="{ALERT}",alertstate="{state}",job="{JOB}",severity="critical"}}) or vector(0)'
        for t in range(0, end + 1, EVAL_INTERVAL):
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


def evaluation_at_or_after(offset):
    return ceil(offset / EVAL_INTERVAL) * EVAL_INTERVAL


def normal_backup(night, version, reported_offset, *, late=0):
    # Shift only the reported times to model another clock offset. A later
    # backup moves both its reported completion and the scrape that first sees it.
    shift_seconds = (OBSERVED_OFFSET_HOURS - reported_offset) * 3600
    pending = PENDING + shift_seconds
    fire = pending + FOR_SECONDS[version]
    end = END + shift_seconds
    previous = int(night.previous.timestamp()) + shift_seconds
    reported = int(night.reported.timestamp()) + shift_seconds + late
    # Round up on the 1s input grid so a scrape never moves before an evaluation.
    scrape_offset = ceil((night.first_scrape - night.origin).total_seconds()) + late
    clear = evaluation_at_or_after(scrape_offset)
    minutes, seconds = divmod(late, 60)
    label = f"backup {minutes}m{seconds:02}s late" if late else "normal backup"
    return case(
        f"{night.first_scrape.date()} {label}, {reported_offset}h timestamp offset",
        night.origin,
        inputs(previous, scrape_offset, end=end, update=reported),
        end=end,
        pending=(pending, min(fire, clear)),
        firing=(fire, clear),
    )


def cases(version):
    with (HERE / "nights.csv").open(newline="") as fixture:
        nights = [Night(
            previous=datetime.fromisoformat(row["previous_reported_backup_utc"]),
            reported=datetime.fromisoformat(row["reported_backup_utc"]),
            first_scrape=datetime.fromisoformat(row["first_new_sample_utc"]),
        ) for row in csv.DictReader(fixture)]

    tests = []
    last_night = nights[-1]
    latest_scrape = max(nights, key=lambda night: night.first_scrape.time())
    last_scrape_offset = ceil((last_night.first_scrape - last_night.origin).total_seconds())
    previous = int(last_night.previous.timestamp())

    for reported_offset in REPORTED_OFFSETS:
        tests.extend(normal_backup(night, version, reported_offset) for night in nights)
        shift = (OBSERVED_OFFSET_HOURS - reported_offset) * 3600
        pending = PENDING + shift
        fire = pending + FOR_SECONDS[version]
        end = END + shift
        tests.append(case(
            f"2026-12-08 backup never completes, {reported_offset}h timestamp offset",
            last_night.origin,
            inputs(previous + shift, last_scrape_offset, end=end),
            end=end, pending=(pending, fire), firing=(fire, end + 1),
        ))

    for night in (last_night, latest_scrape):
        for minutes in (5, 15, 25):
            tests.append(normal_backup(night, version, OBSERVED_OFFSET_HOURS, late=minutes * 60))
    # Bracket both first firing and the evaluation one minute later.
    for late in (29 * 60 + 19, 29 * 60 + 20, 30 * 60 + 19, 30 * 60 + 20):
        tests.append(normal_backup(latest_scrape, version, OBSERVED_OFFSET_HOURS, late=late))

    fire = PENDING + FOR_SECONDS[version]
    tests.extend([
        case("backup metric absent throughout", last_night.origin, []),
        case("all backup series disappear while firing", last_night.origin,
             inputs(previous, last_scrape_offset, disappears=MISSING),
             pending=(PENDING, fire), firing=(fire, evaluation_at_or_after(MISSING))),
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
            or changed != [(b"for: 1h\n", b"for: 1h30m\n")]
            or before_rule.get("for") != "1h"
            or after_rule != {**before_rule, "for": "1h30m"}):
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
