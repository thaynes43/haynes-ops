"""Classify the tested Git trees without downloading tools or dependencies."""

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

ROOT = "kubernetes/main/apps/dev-env-system"
OPERATOR = f"{ROOT}/operator/app/helmrelease.yaml"
TEMPLATES = f"{ROOT}/templates/app/templates.yaml"
SHARED_CHART = "kubernetes/shared/components/common/repos/app-template/"
MINIMUM = ".github/codex-stop-installer-minimum.json"
INSTALLER = "scripts/tests/codex-stop-installer/"
STABLE_VERSION = re.compile(r"v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)")
DEPLOYMENT_INPUTS = {OPERATOR, TEMPLATES}
YAML_ESCAPES = r"\\(x[0-9a-fA-F]{2}|u[0-9a-fA-F]{4}|U[0-9a-fA-F]{8})"
STOP_FLAG = "codex-remote-stop-hosts"


def git(*args, empty_ok=False):
    result = subprocess.run(
        ["git", *args],
        check=False,
        stdout=subprocess.PIPE,
        env={**os.environ, "GIT_NO_LAZY_FETCH": "1"},
    )
    if empty_ok and result.returncode == 1:
        return b""
    result.check_returncode()
    return result.stdout


def paths(output):
    return [os.fsdecode(path) for path in output.split(b"\0") if path]


def minimum_file(revision):
    if not git("ls-tree", "-z", revision, "--", MINIMUM):
        return None
    return git("show", f"{revision}:{MINIMUM}")


def unique_object(pairs):
    result = dict(pairs)
    if len(result) != len(pairs):
        raise ValueError("installer minimum contains a duplicate field")
    return result


def release_tuple(version):
    match = STABLE_VERSION.fullmatch(version)
    if not match:
        raise ValueError("installer minimum must be a released semver")
    return tuple(map(int, match.groups()))


def read_minimum(raw):
    if raw is None:
        return ""
    value = json.loads(raw, object_pairs_hook=unique_object)
    if type(value) is not dict or set(value) != {"minimum", "source"}:
        raise ValueError("installer minimum requires exactly the minimum and source fields")
    minimum, source = value["minimum"], value["source"]
    if type(minimum) is not str or type(source) is not str or not source.strip():
        raise ValueError("installer minimum and its nonempty source must be strings")
    if minimum:
        release_tuple(minimum)
    return minimum


def decode_ascii_escape(match):
    value = int(match[1][1:], 16)
    return chr(value) if value < 128 else match[0]


def stop_references(revisions):
    # Ignore standalone documentation comments. Look past YAML's ASCII
    # escapes so an alternate workload cannot hide a literal flag from grep.
    matches = paths(git(
        "grep", "-l", "-z", "-I", "-E",
        rf"^[[:space:]]*([^[:space:]#].*)?{STOP_FLAG}|{YAML_ESCAPES}",
        *dict.fromkeys(revisions), "--", "kubernetes",
        ":(exclude,icase,glob)**/*.md", empty_ok=True,
    ))
    found = set()
    for reference in matches:
        _, path = reference.split(":", 1)
        if path in found:
            continue
        data = os.fsdecode(git("show", reference))
        for line in data.splitlines():
            if line.lstrip().startswith("#"):
                continue
            if STOP_FLAG in re.sub(YAML_ESCAPES, decode_ascii_escape, line):
                found.add(path)
                break
    return found


def changes_external_template_lookup(base, merged):
    diff = git(
        "diff", "--no-ext-diff", "--no-textconv", "--no-renames", "--unified=0",
        base, merged, "--", "kubernetes", f":(exclude,top){OPERATOR}",
        ":(exclude,icase,glob)**/*.md",
    )
    return bool(re.search(rb"^[+-](?![+-]).*--?templates-(?:name|namespace)\b", diff, re.MULTILINE))


def is_wiring_path(path):
    return path.startswith((
        f"{ROOT}/operator/",
        f"{ROOT}/templates/",
        SHARED_CHART,
        "kubernetes/main/flux/",
    )) or path in {
        f"{ROOT}/kustomization.yaml",
        "kubernetes/main/apps/kustomization.yaml",
        "kubernetes/main/apps/kustomization.yml",
        "kubernetes/main/apps/Kustomization",
    }


def classify(base, head, merged):
    revisions = (base, head, merged)
    changed = set(paths(git("diff", "--no-renames", "--name-only", "-z", base, merged, "--")))
    before_raw, after_raw = minimum_file(base), minimum_file(merged)
    before, minimum = read_minimum(before_raw), read_minimum(after_raw)
    minimum_changed = before_raw != after_raw
    if before and (not minimum or release_tuple(minimum) < release_tuple(before)):
        raise ValueError("installer minimum cannot decrease")
    if minimum_changed and after_raw is None:
        raise ValueError("installer minimum configuration cannot be removed")
    if minimum_changed and minimum_file(head) != after_raw:
        raise ValueError("merge would apply a different installer minimum file from the PR head")

    references = stop_references(revisions)
    unsupported = sorted(references - {OPERATOR})
    if unsupported:
        raise ValueError(f"cannot resolve Codex remote stop hosts outside the supported operator: {unsupported[0]}")

    wiring = sorted(path for path in changed - DEPLOYMENT_INPUTS if is_wiring_path(path))
    # A minimum edit cannot be combined with an unresolved change to how the
    # templates are selected, even while the operator has no names.
    if references or minimum_changed:
        if wiring:
            raise ValueError(f"cannot resolve Codex stop installer wiring change: {wiring[0]}")
        if changes_external_template_lookup(base, merged):
            raise ValueError("cannot resolve an external templates-name or templates-namespace change")

    return {
        "applicable": bool(changed & DEPLOYMENT_INPUTS),
        "wiring": wiring,
        "minimum": minimum,
        "minimum_changed": minimum_changed,
        "installer_changed": any(
            path == MINIMUM or path.startswith(INSTALLER)
            for path in changed
        ),
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("actions", "plan", "minimum"))
    parser.add_argument("revisions", nargs="+")
    args = parser.parse_args()
    try:
        os.chdir(os.fsdecode(git("rev-parse", "--show-toplevel").rstrip(b"\n")))
        if args.mode == "minimum":
            if len(args.revisions) != 1:
                parser.error("minimum requires one Git revision")
            print(read_minimum(minimum_file(args.revisions[0])))
            return 0
        if len(args.revisions) != 3:
            parser.error("actions and plan require base, head, and merged Git revisions")
        plan = classify(*args.revisions)
        if args.mode == "plan":
            print(json.dumps(plan))
        else:
            with Path(os.environ["GITHUB_OUTPUT"]).open("a") as output:
                for field in ("applicable", "installer_changed"):
                    print(f"{field}={str(plan[field]).lower()}", file=output)
            if not plan["applicable"]:
                print("Codex stop installer: not applicable (fast path)")
    except (ValueError, subprocess.CalledProcessError) as err:
        print(f"Codex stop installer refused: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
