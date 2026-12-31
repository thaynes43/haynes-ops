#!/usr/bin/env python3
"""Local-only command fakes for the responder replay. Never forward a call."""
from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import sys

COMMAND = Path(sys.argv[0]).name
ARGS = sys.argv[1:]
WORLD = Path(os.environ["REPLAY_WORLD"])
STATE = WORLD / "state.json"
ORDERS = WORLD / "orders.json"


def event(kind, **fields):
    with (WORLD / "events.jsonl").open("a") as stream:
        stream.write(json.dumps({"kind": kind, **fields}) + "\n")


def read(path):
    return json.loads(path.read_text())


def write(path, value):
    temporary = path.with_suffix(".tmp")
    temporary.write_text(json.dumps(value))
    temporary.replace(path)


def emit(value):
    print(json.dumps(value))


def kubectl():
    # All calls, including failed reads/writes, reach this fake.
    event("kubectl")
    assert ARGS[:2] == ["-n", "upgrade-agent"]
    verb, *rest = ARGS[2:]
    if verb == "get":
        assert rest[0] in ("configmap", "cm")
        name = rest[1]
        if name == "alert-responder-state":
            assert rest[2:] in ([], ["-o", "json"])
            event("state-read")
            mode = os.environ["REPLAY_READ"]
            if mode == "forbidden":
                print("Error from server (Forbidden): fixture state read denied", file=sys.stderr)
                return 1
            if not STATE.exists():
                print("Error from server (NotFound): fixture state absent", file=sys.stderr)
                return 1
            if mode == "malformed":
                print("{malformed")
            else:
                print(STATE.read_text())
        elif name == "upgrade-work-orders":
            assert rest[2:] == ["-o", "json"]
            print(ORDERS.read_text())
        elif name in ("upgrade-lane-state", "upgrade-remediation-state"):
            assert rest[2:] == ["-o", "json", "--request-timeout=10s"]
            emit({"data": {}})
        else:
            raise AssertionError("unexpected ConfigMap read")
    elif verb in ("create", "replace"):
        assert rest == ["-f", "-"]
        obj = json.load(sys.stdin)
        assert obj["kind"] == "ConfigMap"
        assert obj["metadata"] == {"name": "alert-responder-state", "namespace": "upgrade-agent"}
        assert all(re.fullmatch(r"[-._a-zA-Z0-9]+", key) and isinstance(value, str)
                   for key, value in obj["data"].items())
        assert STATE.exists() == (verb == "replace")
        if os.environ["REPLAY_WRITE_FAIL"] == "1":
            event("state-write-failed", verb=verb)
            return 1
        write(STATE, obj)
        event("state-write", verb=verb)
    else:
        raise AssertionError("unexpected kubectl verb")
    return 0


def curl():
    # A fixed local fixture supplies both the poll and post-diagnosis recheck.
    base = os.environ["ALERTMANAGER_URL"] + "/api/v2/alerts?"
    if ARGS == ["-sf", "--max-time", "15", base + "active=true&silenced=false&inhibited=false"]:
        event("poll")
        print((WORLD / "alerts.json").read_text())
    elif ARGS == ["-sf", "--max-time", "10", base + "active=true&silenced=false"]:
        event("firing-recheck")
        print((WORLD / "alerts.json").read_text())
    elif ARGS[:4] == ["-sf", "--max-time", "10", "https://api.pushover.net/1/messages.json"]:
        # Count the invocation; discard the page title, body and form values.
        assert ARGS[4::2] == ["--form-string"] * 5
        assert [arg.split("=", 1)[0] for arg in ARGS[5::2]] == [
            "token", "user", "title", "message", "priority"]
        event("page")
        emit({"status": 1})
    else:
        raise AssertionError("unexpected curl request")


def diagnose():
    prompt = ARGS[ARGS.index("-p") + 1]
    storm = "ALERT STORM:" in prompt
    prefix = "Representative alert: " if storm else "Alert: "
    alert, _ = json.JSONDecoder().raw_decode(prompt.split(prefix, 1)[1])
    # Record only identity and fixture measurements, never the prompt/report.
    event("diagnosis", storm=storm, labels=alert["labels"],
          startsAt=alert["startsAt"],
          restarts=alert["annotations"].get("fixture_restart_count"),
          now=int(os.environ["REPLAY_NOW"]))
    emit({"result": f"ACTION: {os.environ['REPLAY_ACTION']} | CAUSE: fixture | FIX: fixture"})


def main():
    assert not any(key == "KUBECONFIG" or key.startswith("KUBERNETES_") for key in os.environ)
    assert os.environ["PATH"] == str(WORLD / "bin")
    if COMMAND == "kubectl":
        return kubectl()
    if COMMAND == "curl":
        curl()
    elif COMMAND == "claude":
        diagnose()
    elif COMMAND == "date":
        assert ARGS[0] == "-u" and len(ARGS) == 2
        now = datetime.fromtimestamp(int(os.environ["REPLAY_NOW"]), timezone.utc)
        if ARGS[1] == "+%s":
            print(int(now.timestamp()))
        else:
            assert ARGS[1] in ("+%FT%TZ", "+%Y-%m-%d-%H", "+%Y-%m")
            print(now.strftime(ARGS[1][1:]))
    elif COMMAND == "git":
        assert ARGS == ["clone", "--depth", "1", "--quiet",
                        os.environ["RESPONDER_REPO_URL"], str(WORLD / "home" / "repo")]
        (WORLD / "home" / "repo").mkdir()
    elif COMMAND == "bash":
        # The top-level interpreter is explicitly selected by run.py. Nested
        # shell invocations cannot run any installed coordination script.
        assert ARGS[0] == os.environ["RESPONDER_REMEDIATE_SH"]
        event("order")
        orders = read(ORDERS)
        orders["data"]["rem-fixture"] = json.dumps({"status": "pending"})
        write(ORDERS, orders)
    else:
        raise AssertionError("unexpected command")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception:
        # Do not dump arguments or environment, even on a stub mismatch.
        event("unexpected", command=COMMAND)
        print(f"offline fake rejected {COMMAND}", file=sys.stderr)
        sys.exit(99)
