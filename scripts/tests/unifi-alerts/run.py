#!/usr/bin/env python3
"""Test the UniFi alert rules with promtool.

    PROMTOOL=/path/to/promtool scripts/tests/unifi-alerts/run.py

Reads the rules from the GitOps manifest, so the tests always run on what Flux
applies. Needs yq and promtool, taken from the Prometheus release that matches
the live server (3.16.0 when written) and checked against its sha256sums.txt.
No cluster and no UniFi access.
"""

import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile

HERE = Path(__file__).resolve().parent
RULES = HERE.parents[2] / "kubernetes/main/apps/observability/unpoller/app/prometheusrule.yaml"
PROMTOOL = os.environ.get("PROMTOOL") or shutil.which("promtool") or str(Path.home() / ".local/bin/promtool")


def main():
    spec = json.loads(subprocess.check_output(["yq", "-o=json", ".spec", str(RULES)]))
    with tempfile.TemporaryDirectory(prefix="unifi-alerts-") as directory:
        work = Path(directory)
        (work / "full.yaml").write_text(json.dumps(spec))
        # The tests pin the summary, which names the device, and not the long text.
        for group in spec["groups"]:
            for rule in group["rules"]:
                del rule["annotations"]["description"]
        (work / "rules.yaml").write_text(json.dumps(spec))
        tests = [shutil.copy(HERE / name, work) for name in ("offline-tests.yaml", "firmware-tests.yaml")]
        env = {**os.environ, "GOMAXPROCS": "2"}
        subprocess.run([PROMTOOL, "check", "rules", "full.yaml"], cwd=work, env=env, check=True)
        return subprocess.run([PROMTOOL, "test", "rules", *tests], cwd=work, env=env).returncode


if __name__ == "__main__":
    raise SystemExit(main())
