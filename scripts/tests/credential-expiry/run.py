#!/usr/bin/env python3
"""Check the credential register and test its alerts with promtool.

    PROMTOOL=/path/to/promtool scripts/tests/credential-expiry/run.py

Run it after each change to credential-expiry.yaml. No CI workflow runs it. It first
compares every Unix time with the date in the comment behind it. Then it takes each entry
through its own dates, and a made-up entry through the edge cases.

Needs yq v4 and promtool, taken from the Prometheus release that matches the live server
(3.16.0 when written) and checked against its sha256sums.txt. No cluster access.
"""

from datetime import datetime, timezone
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import tempfile

APP = Path(__file__).resolve().parents[3] / "kubernetes/main/apps/observability/kube-prometheus-stack/app"
REGISTER = APP / "credential-expiry.yaml"
PROMTOOL = os.environ.get("PROMTOOL") or shutil.which("promtool") or str(Path.home() / ".local/bin/promtool")

DATE, UNKNOWN = "credential_expiry_timestamp_seconds", "credential_expiry_unknown"
SOON, PAGE = "CredentialExpiringSoon", "CredentialExpiryImminent"
NO_LIVE, NO_REGISTER = "CredentialLiveDateMissing", "CredentialRegisterMissing"
MINUTE, HOUR, DAY = 60, 3600, 86400
WARN = {"30d": 30 * DAY, "14d": 14 * DAY}
LABELS = {
    DATE: {"credential", "owner", "steps", "basis", "warn", "paged_by"},
    UNKNOWN: {"credential", "owner", "steps", "checked"},
}
ALLOWED = {
    "basis": {"live", "recorded", "estimate"},
    "warn": set(WARN),
    "paged_by": {"register", "keeper", "dev-env-ops", "cloudflare-mail"},
}
KEEPER = "claude-login-keeper"
EARLY = 1_577_836_800  # 2020-01-01, long before every date in the register


def load(path):
    text = subprocess.check_output(["yq", "-o=json", "-I=0", ".", str(path)], text=True)
    return [group for line in text.splitlines() for group in json.loads(line)["spec"]["groups"]]


def check_register(rules):
    """The mistakes that promtool cannot see."""
    errors, seen = [], set()
    for rule in rules:
        labels, name = rule["labels"], rule["labels"].get("credential")
        if set(labels) != LABELS[rule["record"]]:
            errors.append(f"{name}: labels {sorted(labels)}")
        errors += [f"{name}: {key}={labels[key]}" for key, values in ALLOWED.items()
                   if key in labels and labels[key] not in values]
        if name in seen:
            errors.append(f"{name}: listed twice")
        seen.add(name)
    lines = [line for line in REGISTER.read_text().splitlines() if re.search(r"expr: vector\(\d{2,}\)", line)]
    fixed = [r for r in rules if r["record"] == DATE and r["labels"].get("basis") != "live"]
    if len(lines) != len(fixed):
        errors.append(f"{len(fixed)} fixed dates, but {len(lines)} vector(<Unix time>) lines")
    for line in lines:
        match = re.search(r"vector\((\d+)\) # (\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ)$", line)
        if not match:
            errors.append(f"no UTC date behind: {line.strip()}")
        elif int(match[1]) != datetime.fromisoformat(match[2]).timestamp():
            errors.append(f"the Unix time and the date differ: {line.strip()}")
    return errors


def firing(alert, credential):
    who = f',credential="{credential}"' if credential else ""
    return f'count(ALERTS{{alertstate="firing",alertname="{alert}"{who}}}) or vector(0)'


def case(name, start, checks, series=(), texts=(), every=1):
    """checks: (alert, credential or "" for all, second, firing or not)."""
    return {
        "name": name,
        "start_timestamp": datetime.fromtimestamp(start, timezone.utc).isoformat(),
        "interval": f"{every}m",
        "input_series": [{"series": labels, "values": values} for labels, values in series],
        "promql_expr_test": [{
            "expr": firing(alert, credential),
            "eval_time": f"{second}s",
            "exp_samples": [{"labels": "{}", "value": int(expected)}],
        } for alert, credential, second, expected in checks],
        "alert_rule_test": list(texts),
    }


def text(alert, second, labels, summary, description):
    severity = "critical" if alert == PAGE else "warning"
    return {"alertname": alert, "eval_time": f"{second}s", "exp_alerts": [{
        "exp_labels": {**labels, "severity": severity, "scope": "host"},
        "exp_annotations": {"summary": summary, "description": description},
    }]}


def entry_cases(rule):
    """One entry of the register, an hour before each of its limits until 2 hours after."""
    labels = rule["labels"]
    name, lead, pages = labels["credential"], WARN[labels["warn"]], labels["paged_by"] == "register"
    if labels["basis"] == "live":
        expiry = 1_900_000_000
        series = [(f'dev_env_keeper_login_lapse_timestamp_seconds{{provider="claude",pod="{pod}"}}', f"{value}x180")
                  for pod, value in (("old", expiry - 1), ("new", expiry))]
    else:
        expiry, series = int(re.fullmatch(r"vector\((\d+)\)", rule["expr"])[1]), []
    # A limit is crossed 1 minute after the hour, and `for` is 15 minutes.
    before, after = HOUR + 15 * MINUTE, HOUR + 16 * MINUTE
    return [
        case(f"{name}: warns at {labels['warn']}", expiry - lead - HOUR,
             [(SOON, name, before, False), (SOON, name, after, True), (SOON, name, 3 * HOUR, True),
              (PAGE, name, 3 * HOUR, False)], series),
        case(f"{name}: {'pages' if pages else 'does not page'} at 7 days", expiry - 7 * DAY - HOUR,
             [(SOON, name, before, True), (PAGE, name, before, False), (PAGE, name, after, pages),
              (PAGE, name, 3 * HOUR, pages)], series),
        case(f"{name}: goes on after the date", expiry - HOUR,
             [(SOON, name, 3 * HOUR, True), (PAGE, name, 3 * HOUR, pages)], series),
    ]


def made_up_cases():
    """An entry that is not in the register."""
    def entry(**changes):
        labels = {"credential": "test", "owner": "tom", "steps": "the test steps", "basis": "recorded",
                  "warn": "30d", "paged_by": "register", **changes}
        return labels, DATE + "{" + ",".join(f'{key}="{value}"' for key, value in labels.items()) + "}"

    labels, series = entry()
    change = (" Renewal steps: the test steps. If it is renewed already, change the date in credential-expiry.yaml"
              " (haynes-ops, kube-prometheus-stack). Only that clears this alert.")
    # 31 days before the date until 1 day after it, one sample each 5 minutes.
    expiry, minutes, limit = EARLY + 31 * DAY, 32 * DAY // MINUTE, 20 * MINUTE
    tests = [case(
        "test entry: warning from 30 days, critical from 7 days, both after the date", EARLY,
        [(SOON, "test", DAY + limit - 5 * MINUTE, False), (SOON, "test", DAY + limit, True),
         (PAGE, "test", 23 * DAY, False), (PAGE, "test", 24 * DAY + limit - 5 * MINUTE, False),
         (PAGE, "test", 24 * DAY + limit, True), (SOON, "test", 25 * DAY, True),
         (SOON, "test", 32 * DAY, True), (PAGE, "test", 32 * DAY, True)],
        [(series, f"{expiry}x{minutes // 5}")],
        [text(SOON, 2 * DAY, labels, "test expires in under 30d.", "test expires in 29d 0h 0m 0s." + change),
         text(PAGE, 25 * DAY, labels, "test expires in under 7 days.", "test expires in 6d 0h 0m 0s." + change),
         *(text(alert, 32 * DAY, labels, "test is past its expiry date.",
                "The expiry date of test has passed. It has expired, or it was renewed and the date in the register"
                " was not changed." + change) for alert in (SOON, PAGE))],
        every=5)]

    # A minute per sample from here. The date changes at minute 60.
    expiry = EARLY + 5 * DAY
    tests.append(case("the date is changed after a renewal: the page ends at once, the warning in an hour",
                      EARLY,
                      [(SOON, "test", HOUR - MINUTE, True), (PAGE, "test", HOUR - MINUTE, True),
                       (PAGE, "test", HOUR, False), (SOON, "test", 2 * HOUR, False)],
                      [(series, f"{expiry}x59 {expiry + 365 * DAY}x120")]))

    labels, series = entry(basis="estimate")
    tests.append(case("an estimate says that it is one", EARLY, [], [(series, f"{expiry}x60")],
                      [text(PAGE, HOUR, labels, "test expires in under 7 days.",
                            "test expires in 4d 23h 0m 0s. The date is an estimate." + change)]))

    # Only entries that something else pages for stay off the phone.
    labels, series = entry(paged_by="keeper")
    tests.append(case("paged elsewhere: no page, also after the date", EARLY,
                      [(SOON, "test", HOUR, True), (PAGE, "test", HOUR, False)], [(series, f"{EARLY - DAY}x60")]))
    return tests


def live_cases():
    """The keeper's date: a renewal, a restart, a loss, and the text."""
    series = 'dev_env_keeper_login_lapse_timestamp_seconds{provider="claude",pod="a"}'
    codex = 'dev_env_keeper_login_lapse_timestamp_seconds{provider="codex",pod="a"}'
    expiry = EARLY + 10 * DAY
    labels = {"credential": KEEPER, "owner": "dev-env", "basis": "live", "warn": "14d", "paged_by": "keeper",
              "steps": "dev-env docs/v2-quickstart.md, Renew the keeper login from v2"}
    return [
        case("keeper renewed: the warning clears without an edit", EARLY,
             [(SOON, KEEPER, HOUR, True), (SOON, KEEPER, 3 * HOUR, False), (NO_LIVE, "", 4 * HOUR, False)],
             [(series, f"{expiry}x60 {EARLY + 29 * DAY}x180")]),
        case("keeper restart for 20 minutes: the warning stays on, no missing alert", EARLY,
             [(SOON, KEEPER, minute * MINUTE, True) for minute in (60, 61, 70, 80, 81, 240)]
             + [(NO_LIVE, "", minute * MINUTE, False) for minute in (80, 240)],
             [(series, f"{expiry}x60 stale _x19 {expiry}x160")]),
        case("keeper date gone: missing alert after an hour, and the register is still there", EARLY,
             [(NO_LIVE, "", 2 * HOUR, False), (NO_LIVE, "", 2 * HOUR + MINUTE, True), (NO_LIVE, "", 4 * HOUR, True),
              (NO_REGISTER, "", 4 * HOUR, False)],
             [(series, f"{expiry}x60 stale"), (codex, f"{expiry}x240")]),
        case("keeper login: the text asks for no edit", EARLY, [], [(series, f"{expiry}x60")],
             [text(SOON, HOUR, labels, f"{KEEPER} expires in under 14d.",
                   f"{KEEPER} expires in 9d 23h 0m 0s. Renewal steps: {labels['steps']}.")]),
        case("keeper login past its date", EARLY, [], [(series, f"{EARLY}x60")],
             [text(SOON, HOUR, labels, f"{KEEPER} is past its expiry date.",
                   f"{KEEPER} has expired. Renewal steps: {labels['steps']}.")]),
    ]


def marker_case(unknown):
    """Each unknown date shows in Prometheus, and nothing alerts on it."""
    test = case("unknown dates: a marker for each, no alert", EARLY,
                [(alert, "", 3 * HOUR, False) for alert in (SOON, PAGE, NO_REGISTER)])
    test["promql_expr_test"].append({
        "expr": UNKNOWN, "eval_time": "3h",
        "exp_samples": [{"labels": UNKNOWN + "{" + ",".join(f'{k}="{v}"' for k, v in rule["labels"].items()) + "}",
                         "value": 1} for rule in unknown]})
    return test


def promtool(directory, name, groups, tests):
    (directory / f"{name}-rules.yaml").write_text(json.dumps({"groups": groups}))
    (directory / f"{name}-tests.yaml").write_text(json.dumps(
        {"rule_files": [f"{name}-rules.yaml"], "evaluation_interval": "1m", "tests": tests}))
    env = {**os.environ, "GOMAXPROCS": "2"}
    for command in (["check", "rules", f"{name}-rules.yaml"], ["test", "rules", f"{name}-tests.yaml"]):
        if subprocess.run([PROMTOOL, *command], cwd=directory, env=env).returncode:
            return 1
    return 0


def main():
    register = load(REGISTER)
    watch = [g for g in load(APP / "prometheusrule.yaml") if g["name"] == "credential-register"]
    entries = [r for g in register for r in g["rules"] if "record" in r]
    errors = check_register(entries)
    if errors:
        print("The register is wrong:", *errors, sep="\n  ")
        return 1
    dated = [r for r in entries if r["record"] == DATE]
    unknown = [r for r in entries if r["record"] == UNKNOWN]
    tests = [t for r in dated for t in entry_cases(r)] + made_up_cases() + live_cases() + [marker_case(unknown)]
    gone = [case("the register file is gone", EARLY,
                 [(NO_REGISTER, "", 14 * MINUTE, False), (NO_REGISTER, "", 15 * MINUTE, True)])]
    with tempfile.TemporaryDirectory(prefix="credential-expiry-") as directory:
        failed = promtool(Path(directory), "register", register + watch, tests)
        failed |= promtool(Path(directory), "gone", watch, gone)
    print(f"{len(dated)} dates and {len(unknown)} unknown, {len(tests) + len(gone)} cases:", "FAILED" if failed else "ok")
    return failed


if __name__ == "__main__":
    sys.exit(main())
