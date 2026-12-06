# /// script
# requires-python = ">=3.12"
# dependencies = ["PyYAML==6.0.3"]
# ///
"""Check receiver parity and the exact rendered route-tree change."""

from pathlib import Path
import subprocess
from tempfile import TemporaryDirectory

import yaml

from common import Checks, CRASH_LOOP, RESCUE, command, release_tool, rendered_pair


def check_tree(checks, configs):
    before, after = (yaml.safe_load(configs[side]) for side in ("before", "after"))
    parent = after["route"]["routes"][-1]
    child_routes = parent.pop("routes", None)
    checks.check(
        "only the critical route gains one rescue child",
        before == after
        and parent == {"receiver": "pushover", "matchers": ['severity = "critical"']}
        and child_routes == [{
            "receiver": "pushover",
            "matchers": [f'alertname = "{RESCUE}"'],
            "group_by": ["alertname", "session"],
            "repeat_interval": "96h",
        }],
    )


def check_routes(checks, tmp):
    amtool = release_tool("amtool")
    configs = rendered_pair(tmp)
    paths = {}
    for side, config in configs.items():
        path = tmp / f"{side}.yaml"
        path.write_text(config)
        paths[side] = path
        valid = command(amtool, "check-config", path, check=False).returncode == 0
        checks.check(f"{side} rendered configuration validates", valid)

    check_tree(checks, configs)
    for alert, severity, receiver in (
        (RESCUE, "critical", "pushover"),
        (RESCUE, "warning", "null"),
        (RESCUE, None, "null"),
        (CRASH_LOOP, "critical", "pushover"),
        ("DevEnvTaskCleanupOverdue", "warning", "null"),
        ("SigoalumniServiceEndpointsEmptyObserved", "critical", "pushover"),
    ):
        labels = [f"alertname={alert}"]
        if severity:
            labels.append(f"severity={severity}")
        results = {
            side: command(
                amtool, "config", "routes", "test", f"--config.file={path}",
                f"--verify.receivers={receiver}", *labels, check=False,
            )
            for side, path in paths.items()
        }
        checks.check(
            f"{alert} {severity or 'without severity'}",
            all(
                result.returncode == 0 and result.stdout.decode().split() == [receiver]
                for result in results.values()
            ),
            f"before={receiver} after={receiver} (expected)",
        )


def main():
    checks = Checks()
    try:
        with TemporaryDirectory(prefix="rescue-routing-") as tmp:
            check_routes(checks, Path(tmp))
    except (OSError, RuntimeError, subprocess.SubprocessError) as error:
        checks.check("routing setup", False, str(error))
    return checks.finish()


if __name__ == "__main__":
    raise SystemExit(main())
