# /// script
# requires-python = ">=3.12"
# dependencies = ["PyYAML==6.0.3"]
# ///
"""Replay synthetic alerts against the release binary and a loopback webhook."""

from contextlib import contextmanager
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from http.client import HTTPConnection
from http.server import BaseHTTPRequestHandler, HTTPServer
import json
from pathlib import Path
import re
import subprocess
from tempfile import TemporaryDirectory
from threading import Condition, Thread
from time import monotonic, sleep

import yaml

from common import Checks, CRASH_LOOP, RESCUE, child_env, release_tool, rendered_pair


SCALE = 3000
RETENTION = "120h"
HOUR = 3600
GROUP_WAIT = 60 / SCALE
GROUP_INTERVAL = 600 / SCALE
# The notification log is written after a send, and dedup is evaluated on
# group ticks. Allow for those ticks to slip beyond a nominal end boundary.
WINDOW_SLACK = 10 * GROUP_INTERVAL


def scaled_duration(duration):
    match = re.fullmatch(r"(\d+)([smh])", duration)
    if not match:
        raise ValueError(f"unsupported source duration {duration!r}")
    value, unit = match.groups()
    milliseconds, remainder = divmod(int(value) * {"s": 1, "m": 60, "h": HOUR}[unit] * 1000, SCALE)
    if remainder:
        raise ValueError(f"{duration} cannot be scaled to a whole millisecond")
    return f"{milliseconds}ms"


def scaled_route(route):
    scaled = dict(route)
    for key in ("group_wait", "group_interval", "repeat_interval"):
        if key in route:
            scaled[key] = scaled_duration(route[key])
    if "routes" in route:
        scaled["routes"] = [scaled_route(child) for child in route["routes"]]
    return scaled


def replay_config(config, sink_port):
    # Build from an allowlist. No production integrations, templates, URLs, or
    # global HTTP settings are copied into a config passed to the server.
    receivers = []
    for receiver in config["receivers"]:
        name = receiver["name"]
        integration = receiver.get("pushover_configs") or receiver.get("webhook_configs") or [{}]
        receivers.append({
            "name": name,
            "webhook_configs": [{
                "url": f"http://127.0.0.1:{sink_port}/{name}",
                "send_resolved": integration[0].get("send_resolved", False),
            }],
        })
    return {
        "global": {"resolve_timeout": scaled_duration(config["global"]["resolve_timeout"])},
        "route": scaled_route(config["route"]),
        "receivers": receivers,
        "inhibit_rules": config["inhibit_rules"],
        "time_intervals": config["time_intervals"],
    }


@dataclass(frozen=True)
class Notification:
    time: float
    receiver: str
    status: str
    group_key: str
    group_labels: dict
    sessions: frozenset


class WebhookHandler(BaseHTTPRequestHandler):
    def do_POST(self):
        received = monotonic()
        payload = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        if self.path != f"/{payload['receiver']}":
            self.send_error(400)
            return
        self.send_response(204)
        self.end_headers()
        self.server.record(Notification(
            received, payload["receiver"], payload["status"], payload["groupKey"],
            payload["groupLabels"],
            frozenset(alert["labels"].get("session") for alert in payload["alerts"]),
        ))

    def log_message(self, *_args):
        pass


class WebhookSink(HTTPServer):
    def __init__(self):
        super().__init__(("127.0.0.1", 0), WebhookHandler)
        self.events = []
        self.updated = Condition()

    def record(self, notification):
        with self.updated:
            self.events.append(notification)
            self.updated.notify_all()

    def wait_for(self, predicate):
        def match():
            return next((event for event in self.events if predicate(event)), None)

        with self.updated:
            event = self.updated.wait_for(match, timeout=3)
        if event is None:
            raise RuntimeError("timed out waiting for a fixture notification")
        return event

    def for_alert(self, alertname, through):
        with self.updated:
            return [
                event for event in self.events
                if event.group_labels.get("alertname") == alertname and event.time <= through
            ]


def request(port, method, path, body=None):
    # Connect directly, without proxy configuration or redirect handling.
    connection = HTTPConnection("127.0.0.1", port, timeout=2)
    try:
        connection.request(method, path, body, {"Content-Type": "application/json"})
        response = connection.getresponse()
        response.read()
        return response.status
    finally:
        connection.close()


def wait_ready(process, log):
    deadline = monotonic() + 5
    while process.poll() is None and monotonic() < deadline:
        listening = re.search(r'\bmsg="Listening on" address=127\.0\.0\.1:(\d+)', log.read_text())
        if listening:
            port = int(listening[1])
            try:
                if request(port, "GET", "/-/ready") == 200:
                    return port
            except OSError:
                pass
        sleep(0.05)
    raise RuntimeError("loopback Alertmanager did not become ready")


@contextmanager
def alertmanager(binary, config, directory):
    directory.mkdir()
    with WebhookSink() as sink:
        thread = Thread(target=sink.serve_forever, kwargs={"poll_interval": 0.05})
        thread.start()
        try:
            config_path = directory / "alertmanager.yaml"
            config_path.write_text(yaml.safe_dump(replay_config(config, sink.server_port)))
            log = directory / "server.log"
            with log.open("w") as output, subprocess.Popen(
                [
                    binary, f"--config.file={config_path}",
                    f"--storage.path={directory / 'data'}",
                    f"--data.retention={scaled_duration(RETENTION)}",
                    f"--data.maintenance-interval={scaled_duration('15m')}",
                    f"--alerts.gc-interval={scaled_duration('30m')}",
                    f"--dispatch.maintenance-interval={scaled_duration('30s')}",
                    "--web.listen-address=127.0.0.1:0",
                    "--cluster.listen-address=",
                ],
                env=child_env(), stdout=output, stderr=subprocess.STDOUT,
            ) as process:
                try:
                    yield wait_ready(process, log), sink
                finally:
                    if process.poll() is None:
                        process.terminate()
                        try:
                            process.wait(timeout=3)
                        except subprocess.TimeoutExpired:
                            process.kill()
        finally:
            sink.shutdown()
            thread.join()


@dataclass(frozen=True)
class Alert:
    labels: dict
    starts_at: datetime = field(default_factory=lambda: datetime.now(UTC))

    def payload(self, resolved):
        now = datetime.now(UTC)
        # Keep the synthetic alert firing throughout the longest (8d) window.
        end = now if resolved else now + timedelta(seconds=10 * 24 * HOUR / SCALE)
        return {"labels": self.labels, "startsAt": self.starts_at.isoformat(), "endsAt": end.isoformat()}


def rescue(session):
    return Alert({
        "alertname": RESCUE, "severity": "critical", "namespace": "dev-agents", "session": session,
    })


def publish(port, *alerts, resolved=False):
    body = json.dumps([alert.payload(resolved) for alert in alerts])
    sent = monotonic()
    if request(port, "POST", "/api/v2/alerts", body) != 200:
        raise RuntimeError("Alertmanager rejected a synthetic alert")
    return sent


def session_notification(sink, session, since, status="firing"):
    return sink.wait_for(lambda event: (
        event.time >= since and event.group_labels.get("alertname") == RESCUE
        and session in event.sessions and event.status == status
    ))


def near_group_wait(elapsed):
    return GROUP_WAIT - 0.003 <= elapsed <= GROUP_WAIT + GROUP_INTERVAL / 2


def check_sessions(checks, side, port, sink):
    per_session = side == "after"
    alpha = rescue("fixture-alpha")
    sent = publish(port, alpha)
    first = session_notification(sink, "fixture-alpha", sent)
    delay = first.time - sent
    checks.check(
        f"{side} {RESCUE} initial firing",
        near_group_wait(delay) and first.receiver == "pushover"
        and first.sessions == {"fixture-alpha"}
        and first.group_labels.get("session") == ("fixture-alpha" if per_session else None),
        f"delay={delay:.3f}s (scaled wait={GROUP_WAIT:.3f}s)",
    )

    beta = rescue("fixture-beta")
    sent = publish(port, beta)
    second = session_notification(sink, "fixture-beta", sent)
    delay = second.time - sent
    if per_session:
        grouped_as_expected = (
            second.sessions == {"fixture-beta"} and second.group_key != first.group_key
            and second.group_labels.get("session") == "fixture-beta" and near_group_wait(delay)
        )
    else:
        grouped_as_expected = (
            second.sessions == {"fixture-alpha", "fixture-beta"}
            and second.group_key == first.group_key
            and GROUP_INTERVAL - 0.05 <= second.time - first.time <= GROUP_INTERVAL + 0.1
        )
    checks.check(
        f"{side} second session", grouped_as_expected and second.receiver == "pushover",
        f"notification contained {len(second.sessions)} session(s), delay={delay:.3f}s",
    )

    sent = publish(port, alpha, beta, resolved=True)
    cleared = session_notification(sink, "fixture-alpha", sent, status="resolved")
    session_notification(sink, "fixture-beta", sent, status="resolved")
    sent = publish(port, rescue("fixture-alpha"))
    refired = session_notification(sink, "fixture-alpha", sent)
    checks.check(
        f"{side} {RESCUE} resolve then refire",
        cleared.receiver == refired.receiver == "pushover"
        and cleared.group_key == refired.group_key == first.group_key
        and refired.sessions == {"fixture-alpha"} and refired.time - sent < 2 * GROUP_INTERVAL,
    )


def check_reminders(checks, side, sink, alertname, first, window_hours, repeat_hours, expected):
    through = first.time + window_hours * HOUR / SCALE + WINDOW_SLACK
    sleep(max(0, through - monotonic()))
    events = sink.for_alert(alertname, through)
    repeat = repeat_hours * HOUR / SCALE
    gaps = [later.time - earlier.time for earlier, later in zip(events, events[1:])]
    checks.check(
        f"{side} {alertname} over {window_hours}h",
        len(events) == 1 + expected
        and all(
            event.receiver == "pushover" and event.status == "firing"
            and event.group_key == first.group_key and event.sessions == first.sessions
            for event in events
        )
        and all(repeat - 0.01 <= gap <= repeat + WINDOW_SLACK for gap in gaps),
        f"{len(events) - 1} reminder(s), expected {expected}",
    )


def check_standing(checks, side, port, sink):
    sent = publish(port, rescue("fixture-standing"), Alert({
        "alertname": CRASH_LOOP, "severity": "critical", "job": "kube-state-metrics",
    }))
    first_rescue = session_notification(sink, "fixture-standing", sent)
    first_crash = sink.wait_for(lambda event: event.group_labels.get("alertname") == CRASH_LOOP)
    repeat = 96 if side == "after" else 12
    check_reminders(checks, side, sink, RESCUE, first_rescue, 48, repeat, 48 // repeat)
    check_reminders(checks, side, sink, CRASH_LOOP, first_crash, 48, 12, 4)
    if side == "after":
        check_reminders(checks, side, sink, RESCUE, first_rescue, 192, repeat, 2)


def main():
    checks = Checks()
    try:
        binary = release_tool("alertmanager")
        with TemporaryDirectory(prefix="rescue-replay-") as tmp:
            tmp = Path(tmp)
            for side, rendered in rendered_pair(tmp).items():
                config = yaml.safe_load(rendered)
                with alertmanager(binary, config, tmp / f"{side}-sessions") as (port, sink):
                    check_sessions(checks, side, port, sink)
                with alertmanager(binary, config, tmp / f"{side}-standing") as (port, sink):
                    check_standing(checks, side, port, sink)
    except (OSError, RuntimeError, ValueError, subprocess.SubprocessError) as error:
        checks.check("replay setup or notification wait", False, str(error))
    return checks.finish()


if __name__ == "__main__":
    raise SystemExit(main())
