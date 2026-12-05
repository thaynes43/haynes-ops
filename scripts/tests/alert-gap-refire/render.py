#!/usr/bin/env python3
"""Verify the full pinned Rook chart diff and both upstream rule guards."""

import difflib
import io
from pathlib import Path
import subprocess
import tarfile
import tempfile

from run import BASELINE, CEPH, ROOK, ROOT, output, post_render, select_yaml

CHART_DIGEST = "sha256:c4e1a8533f3e3a3cc355aef8cfab8ade144926d29068f9977bf90a04e3c3b1b6"
RULE_PATH = "/spec/groups/12/rules/0"
UPSTREAM = 'expr: ceph_health_detail{name="RECENT_CRASH"} == 1'
CANDIDATE = 'expr: last_over_time(ceph_health_detail{name="RECENT_CRASH"}[60s]) == 1'


def rook_sources(directory):
    built = output("kustomize", "build", str(directory))
    release = select_yaml(built, 'select(.kind == "HelmRelease")', "yaml")
    chart = select_yaml(built, 'select(.kind == "OCIRepository") | .spec')
    return release, chart


def render_chart(work, archive, release):
    values = work / "values.yaml"
    values.write_text(select_yaml(release, ".spec.values", "yaml"))
    return output("helm", "template", "rook-ceph-cluster", str(archive),
                  "--namespace", "rook-ceph", "--values", str(values))


def replace_line(manifest, before, after):
    lines = manifest.splitlines(keepends=True)
    matches = [index for index, line in enumerate(lines) if line.strip() == before]
    if len(matches) != 1:
        raise SystemExit(f"Expected one line matching {before}")
    index = matches[0]
    lines[index] = lines[index].replace(before, after)
    return "".join(lines)


def check_guard(work, release, manifest, field):
    result = post_render(work, release, manifest)
    if result.returncode == 0 or result.stdout or f"testing value {RULE_PATH}/{field} failed" not in result.stderr:
        raise SystemExit(f"{field} guard failed: exit {result.returncode}, {len(result.stdout)} rendered bytes")
    print(f"{field} guard passed: drift rejected with exit {result.returncode}, {len(result.stdout)} rendered bytes")


def main():
    with tempfile.TemporaryDirectory(prefix="alert-gap-render-") as directory:
        work = Path(directory)
        tree = subprocess.check_output(["git", "archive", BASELINE, ROOK], cwd=ROOT)
        with tarfile.open(fileobj=io.BytesIO(tree)) as archive:
            archive.extractall(work)
        baseline_release, baseline_chart = rook_sources(work / ROOK)
        candidate_release, candidate_chart = rook_sources(ROOT / ROOK)
        if baseline_chart != candidate_chart:
            raise SystemExit("The OCIRepository chart pin changed")
        url = select_yaml(candidate_chart, ".url", "yaml").strip()
        version = select_yaml(candidate_chart, ".ref.tag", "yaml").strip()
        pulled = subprocess.run(
            ["helm", "pull", url, "--version", version, "--destination", str(work)],
            cwd=ROOT, capture_output=True, text=True, check=True,
        )
        if f"Digest: {CHART_DIGEST}" not in pulled.stdout + pulled.stderr:
            raise SystemExit("Pinned chart digest mismatch")
        print(f"Rook chart {version} digest matched {CHART_DIGEST}")
        chart = work / f"rook-ceph-cluster-{version}.tgz"

        baseline = post_render(work, baseline_release, render_chart(work, chart, baseline_release))
        upstream = render_chart(work, chart, candidate_release)
        candidate = post_render(work, candidate_release, upstream)
        baseline.check_returncode()
        candidate.check_returncode()
        if replace_line(baseline.stdout, UPSTREAM, CANDIDATE) != candidate.stdout:
            raise SystemExit("Complete chart diff changed more than the expected expression")
        diff = list(difflib.unified_diff(baseline.stdout.splitlines(), candidate.stdout.splitlines(),
                                         fromfile="baseline", tofile="candidate", lineterm=""))
        changes = [line for line in diff[2:] if line.startswith(("+", "-"))]
        print(f"Complete render diff: {len(diff)} lines, {len(changes)} changed lines")
        print(*changes, sep="\n")

        renamed = replace_line(upstream, f"- alert: {CEPH}", f"- alert: {CEPH}Renamed")
        check_guard(work, candidate_release, renamed, "alert")
        changed = replace_line(upstream, UPSTREAM, UPSTREAM.replace("== 1", "> 0"))
        check_guard(work, candidate_release, changed, "expr")
        print("Full render and upstream drift checks: 3 passed, 0 failed")


if __name__ == "__main__":
    main()
