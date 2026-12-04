#!/usr/bin/env python3
"""Boot an isolated Prometheus from the 2026-11-26 rescue restart trace."""

from datetime import datetime
import json
import os
from pathlib import Path
import socket
import subprocess
import sys
import tempfile
import time
from urllib.parse import urlencode
from urllib.request import urlopen

from run import BASELINE, RESCUE, render_rules

# Two existing alert identities, anonymized. Both had the same ActiveAt and
# timeline. Each input gauge had value 1 on both replicas whenever sampled.
ACTIVE_AT = "2026-11-12T14:27:13.000Z"
LAST_FIRING = "2026-11-26T17:19:13.218Z"
FIRST_FIRING_AFTER_BOOT = "2026-11-26T17:24:13.218Z"
SOURCE_SAMPLES = (
    ("2026-11-26T17:17:57.712Z", "2026-11-26T17:20:56.867Z", "2026-11-26T17:23:57.713Z"),
    ("2026-11-26T17:17:48.640Z", "2026-11-26T17:18:48.640Z", "2026-11-26T17:23:48.639Z"),
)
SESSIONS = ("example-a", "example-b")


def unix(timestamp):
    return datetime.fromisoformat(timestamp.replace("Z", "+00:00")).timestamp()


def replay(work, promtool, prometheus):
    anchor = int(time.time())
    shift = anchor - unix(FIRST_FIRING_AFTER_BOOT)
    active_at = int(unix(ACTIVE_AT) + shift)
    last_firing = round(unix(LAST_FIRING) + shift, 3)
    history = []
    for session in SESSIONS:
        labels = f'alertname="{RESCUE}",namespace="dev-agents",session="{session}",severity="critical"'
        history.append(f"ALERTS_FOR_STATE{{{labels}}} {active_at} {last_firing:.3f}")
        history.append(f'ALERTS{{{labels},alertstate="firing"}} 1 {last_firing:.3f}')
        for replica, timestamps in enumerate(SOURCE_SAMPLES):
            for ts in timestamps:
                history.append(
                    f'dev_env_session_rescue_failed{{session="{session}",replica="{replica}"}} '
                    f'1 {unix(ts) + shift:.3f}'
                )
    fixture = work / "history.om"
    fixture.write_text("\n".join([*history, "# EOF", ""]))
    storage = work / "tsdb"
    env = {
        key: value for key, value in os.environ.items()
        if key != "KUBECONFIG" and not key.startswith("KUBERNETES_")
    }
    env["GOMAXPROCS"] = "2"
    subprocess.run(
        [promtool, "tsdb", "create-blocks-from", "openmetrics", "--quiet", str(fixture), str(storage)],
        check=True, env=env,
    )
    config = work / "prometheus.yml"
    config.write_text(json.dumps({
        "global": {"evaluation_interval": "1s"},
        "rule_files": [str(work / "rules.yml")],
        "alerting": {"alertmanagers": []},
        "scrape_configs": [],
    }))
    with socket.socket() as listener:
        listener.bind(("127.0.0.1", 0))
        port = listener.getsockname()[1]
    with subprocess.Popen(
        [prometheus, f"--config.file={config}", f"--storage.tsdb.path={storage}",
         f"--web.listen-address=127.0.0.1:{port}"],
        stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env,
    ) as process:
        try:
            # Restoration runs after the second evaluation. Allow startup time
            # and query once, with no target scrapes or configured notifiers.
            time.sleep(6)
            query = urlencode({"query": f'ALERTS_FOR_STATE{{alertname="{RESCUE}"}}[10m]'})
            with urlopen(f"http://127.0.0.1:{port}/api/v1/query?{query}", timeout=5) as response:
                restored = json.load(response)["data"]["result"]
            query = urlencode({"query": f'ALERTS{{alertname="{RESCUE}"}}[10m]'})
            with urlopen(f"http://127.0.0.1:{port}/api/v1/query?{query}", timeout=5) as response:
                alerts = json.load(response)["data"]["result"]
        finally:
            process.terminate()
            process.wait(timeout=10)

    states = {item["metric"]["session"]: item["values"] for item in restored}
    firings = {item["metric"]["session"]: item["values"] for item in alerts
               if item["metric"]["alertstate"] == "firing"}
    failures = 0
    for session in SESSIONS:
        state = states.get(session, [])
        firing = firings.get(session, [])
        passed = (
            len(state) >= 2 and len(firing) >= 2 and
            all(int(value) == active_at for _, value in state) and
            state[0][0] == last_firing and state[-1][0] > anchor and
            firing[0][0] == last_firing and firing[1][0] > anchor and
            firing[1][0] - firing[0][0] > 240
        )
        failures += not passed
    print(f"{RESCUE} / 2026-11-26 persisted-state replay: {len(SESSIONS) - failures} passed, {failures} failed")
    return int(bool(failures))


def main():
    if len(sys.argv) != 2 or sys.argv[1] not in {"baseline", "candidate"}:
        raise SystemExit(f"Usage: {sys.argv[0]} baseline|candidate")
    bin_dir = Path.home() / ".local/bin"
    promtool = os.environ.get("PROMTOOL", str(bin_dir / "promtool"))
    prometheus = os.environ.get("PROMETHEUS", str(bin_dir / "prometheus"))
    with tempfile.TemporaryDirectory(prefix="alert-gap-restart-") as directory:
        work = Path(directory)
        rules = render_rules(work, BASELINE if sys.argv[1] == "baseline" else None)
        (work / "rules.yml").write_text(json.dumps(rules))
        return replay(work, promtool, prometheus)


if __name__ == "__main__":
    raise SystemExit(main())
