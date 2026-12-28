"""Render the repository's Alertmanager configuration with synthetic values."""

import io
import os
from pathlib import Path
import re
import subprocess
import tarfile

import yaml


ROOT = Path(__file__).resolve().parents[3]
APP = Path("kubernetes/main/apps/observability/kube-prometheus-stack/app")
BASE = "d7b340c70f82f9ab76c08a5717b6aaf4617aa286"
RESCUE = "DevEnvRescueFailed"
CRASH_LOOP = "KubePodCrashLooping"
VERSION = "0.35.1"
DUMMY_VALUES = {
    "ALERTMANAGER_CLUSTER_MAIN_HEARTBEAT_URL": "http://127.0.0.1:1/unused",
    "ALERTMANAGER_PUSHOVER_TOKEN": "synthetic-token",
    "PUSHOVER_USER_KEY": "synthetic-user",
}


def child_env():
    names = ("PATH", "HOME", "TMPDIR")
    env = {name: os.environ[name] for name in names if name in os.environ}
    env["GOMAXPROCS"] = "2"
    return env


def command(*args, check=True):
    result = subprocess.run(
        args, cwd=ROOT, env=child_env(), capture_output=True, timeout=30,
    )
    if check and result.returncode:
        raise RuntimeError(f"{Path(args[0]).name} exited {result.returncode}")
    return result


def release_tool(name):
    binary = os.environ.get(name.upper(), name)
    version = command(binary, "--version").stdout.decode().splitlines()[0]
    if f"version {VERSION} " not in version:
        raise RuntimeError(f"{name} must be v{VERSION}")
    return binary


def render(repository):
    rendered = command("kustomize", "build", repository / APP).stdout
    secret = next(
        doc for doc in yaml.safe_load_all(rendered)
        if doc["kind"] == "ExternalSecret" and doc["metadata"]["name"] == "alertmanager"
    )
    template = secret["spec"]["target"]["template"]["data"]["alertmanager.yaml"]
    # Apply the same literal unescaping and dummy substitution as the existing
    # sigoalumni route test. Alertmanager's own receiver templates survive.
    return re.sub(
        r'\{\{ (?:"(\{\{-?|\}\})"|\.([A-Z_]+)) \}\}',
        lambda match: match[1] if match[1] is not None else DUMMY_VALUES[match[2]],
        template,
    )


def rendered_pair(tmp):
    archive = command("git", "archive", BASE, APP).stdout
    with tarfile.open(fileobj=io.BytesIO(archive)) as source:
        source.extractall(tmp / "base-source", filter="data")
    return {
        "before": render(tmp / "base-source"),
        "after": render(ROOT),
    }


class Checks:
    def __init__(self):
        self.passed = self.failed = 0

    def check(self, label, success, detail=""):
        if success:
            self.passed += 1
        else:
            self.failed += 1
        print(f"{'PASS' if success else 'FAIL'} {label} {detail}".rstrip(), flush=True)

    def finish(self):
        print(f"{self.passed} passed, {self.failed} failed", flush=True)
        return int(self.failed > 0)
