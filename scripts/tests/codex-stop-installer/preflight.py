"""Classify the tested Git trees without downloading tools or dependencies."""

import argparse
import json
import os
import re
import subprocess
import sys
from pathlib import Path

MINIMUM = ".github/codex-stop-installer-minimum.json"
INSTALLER = "scripts/tests/codex-stop-installer/"
STABLE_VERSION = re.compile(r"v?(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)")
WORKFLOW = ".github/workflows/flux-local.yaml"
DIFF_SCOPE_WORKFLOW = ".github/workflows/diff-scope.yml"


def git(*args):
    return subprocess.check_output(
        ["git", *args], env={**os.environ, "GIT_NO_LAZY_FETCH": "1"},
    )


def paths(output):
    return [os.fsdecode(path) for path in output.split(b"\0") if path]


def export_tree(revision, destination):
    # Use committed bytes, independent of .gitattributes, export-ignore, and
    # checkout filters. Flux builds the Git artifact rather than a checkout.
    entries = git("ls-tree", "-rz", revision, "--", "kubernetes").split(b"\0")
    with subprocess.Popen(["git", "cat-file", "--batch"], stdin=subprocess.PIPE, stdout=subprocess.PIPE) as blobs:
        try:
            for entry in filter(None, entries):
                metadata, name = entry.split(b"\t", 1)
                mode, kind, oid = metadata.split()
                if kind != b"blob":
                    raise ValueError("cannot render a Kubernetes tree containing a Git submodule")
                target = destination / os.fsdecode(name)
                target.parent.mkdir(parents=True, exist_ok=True)
                blobs.stdin.write(oid + b"\n")
                blobs.stdin.flush()
                header = blobs.stdout.readline().split()
                if len(header) != 3 or header[:2] != [oid, b"blob"]:
                    raise ValueError("cannot read a committed Kubernetes blob")
                length = int(header[2])
                data = blobs.stdout.read(length)
                if len(data) != length or blobs.stdout.read(1) != b"\n":
                    raise ValueError("committed Kubernetes blob was truncated")
                if mode == b"120000":
                    target.symlink_to(os.fsdecode(data))
                else:
                    target.write_bytes(data)
        finally:
            blobs.stdin.close()
        if blobs.wait():
            raise ValueError("cannot export the committed Kubernetes tree")


def minimum_file(revision):
    return read_file(revision, MINIMUM)


def read_file(revision, path):
    if not git("ls-tree", "-z", revision, "--", path):
        return None
    return git("show", f"{revision}:{path}")


def installer_workflow_steps(revision):
    workflow = read_file(revision, WORKFLOW)
    if not workflow:
        return None
    # The Ubuntu runner ships yq. Compare the committed steps, including any
    # YAML aliases, without installing dependencies or running workflow code.
    output = subprocess.check_output(
        ["yq", "-o=json", "-I=0", '.jobs."codex-stop-installer".steps', "-"],
        input=workflow,
    )
    return json.loads(output)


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


def classify(base, head, merged):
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
    if before_raw is not None and minimum_changed and changed != {MINIMUM}:
        raise ValueError("an installer minimum update must ship alone")

    installer_sources_changed = any(path.startswith(INSTALLER) for path in changed)
    workflow_changed = WORKFLOW in changed
    diff_scope_changed = DIFF_SCOPE_WORKFLOW in changed
    installer_steps_changed = workflow_changed and installer_workflow_steps(base) != installer_workflow_steps(merged)
    fixed_evidence_changed = installer_sources_changed or minimum_changed or installer_steps_changed
    installer_code_changed = installer_sources_changed or workflow_changed or diff_scope_changed
    installer_changed = installer_code_changed or minimum_changed
    return {
        "applicable": fixed_evidence_changed or diff_scope_changed or any(path.startswith("kubernetes/") for path in changed),
        "minimum": minimum,
        "minimum_changed": minimum_changed,
        "installer_changed": installer_changed,
        "installer_code_changed": installer_code_changed,
        "fixed_evidence_changed": fixed_evidence_changed,
    }


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("actions", "export", "plan", "minimum"))
    parser.add_argument("revisions", nargs="+")
    args = parser.parse_args()
    try:
        os.chdir(os.fsdecode(git("rev-parse", "--show-toplevel").rstrip(b"\n")))
        if args.mode == "export":
            if len(args.revisions) != 2:
                parser.error("export requires a Git revision and destination directory")
            revision, destination = args.revisions
            export_tree(revision, Path(destination))
            return 0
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
            Path(os.environ["J44_PLAN"]).write_text(json.dumps(plan))
            with Path(os.environ["GITHUB_OUTPUT"]).open("a") as output:
                for field in ("applicable", "installer_changed", "fixed_evidence_changed"):
                    print(f"{field}={str(plan[field]).lower()}", file=output)
            if not plan["applicable"]:
                print("Codex stop installer: not applicable (fast path)")
    except (ValueError, subprocess.CalledProcessError) as err:
        print(f"Codex stop installer refused: {err}", file=sys.stderr)
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
