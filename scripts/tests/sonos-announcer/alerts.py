#!/usr/bin/env python3
"""Test the alert rules of the Sonos announcer with promtool.

    PROMTOOL=/path/to/promtool scripts/tests/sonos-announcer/alerts.py

Reads the rules from the GitOps manifest. Needs yq and promtool. No cluster.
"""

import os
from pathlib import Path
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
RULES = HERE.parents[2] / "kubernetes/main/apps/home-automation/sonos-announcer/app/prometheusrule.yaml"
PROMTOOL = os.environ.get("PROMTOOL") or shutil.which("promtool") or str(Path.home() / ".local/bin/promtool")


def main():
    with tempfile.TemporaryDirectory(prefix="sonos-alerts-") as directory:
        rules = subprocess.check_output(["yq", "-o=json", ".spec", str(RULES)])
        (Path(directory) / "rules.yaml").write_bytes(rules)
        shutil.copy(HERE / "alert-tests.yaml", directory)
        env = {**os.environ, "GOMAXPROCS": "2"}
        subprocess.run([PROMTOOL, "check", "rules", "rules.yaml"], cwd=directory, env=env, check=True)
        return subprocess.run([PROMTOOL, "test", "rules", "alert-tests.yaml"], cwd=directory, env=env).returncode


if __name__ == "__main__":
    raise SystemExit(main())
