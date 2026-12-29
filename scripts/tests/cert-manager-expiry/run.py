#!/usr/bin/env python3
"""Unit tests for the certificate expiry alerts, run with promtool."""

import csv
from datetime import datetime
import json
import os
from pathlib import Path
import shutil
import subprocess
import tempfile
import xml.etree.ElementTree as ET


HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[2]
MANIFEST = ROOT / "kubernetes/main/apps/cert-manager/cert-manager/app/prometheusrule.yaml"
METRIC = "certmanager_certificate_{}_timestamp_seconds"

# As deployed: rules every 30 s, one scrape a minute.
EVAL_SECONDS = 30
MINUTE, HOUR, DAY = 60, 3600, 86400
START = 1_800_000_000  # 2027-01-15T08:00:00Z, the first evaluation of every case

SOON = "CertificateExpiringSoon"
PAGE = "CertificateExpiryImminent"
OVERDUE = "CertificateRenewalOverdue"
ABSENT = "CertificateMetricsAbsent"
SEVERITY = {SOON: "warning", PAGE: "critical", OVERDUE: "warning", ABSENT: "warning"}
WILDCARD = ("cert-manager", "certificate-haynesnetwork", "letsencrypt-prod")
STAGING = ("cert-manager", "certificate-haynesnetwork-staging", "letsencrypt-staging")

CHILD_ENV = {
    key: value for key, value in os.environ.items()
    if key != "KUBECONFIG" and not key.startswith("KUBERNETES_")
}
CHILD_ENV["GOMAXPROCS"] = "2"


def scrapes(steps, minutes):
    """One sample a minute. steps: {minute: value}; None marks the series as gone."""
    values, current = [], "_"
    for minute in range(minutes + 1):
        gone = minute in steps and steps[minute] is None
        if minute in steps:
            current = "_" if gone else str(steps[minute])
        values.append("stale" if gone else current)
    return " ".join(values)


def series(cert, expiry, renewal, minutes, pod="cert-manager-a"):
    namespace, name, issuer = cert
    labels = f'namespace="{namespace}",name="{name}",issuer_name="{issuer}",job="cert-manager",pod="{pod}"'
    return [
        {"series": f"{METRIC.format(kind)}{{{labels}}}", "values": scrapes(steps, minutes)}
        for kind, steps in (("expiration", expiry), ("renewal", renewal)) if steps
    ]


def life(cert, days, left, minutes, *, renewed_after=None, pod="cert-manager-a", gone=None, appears=0):
    """A certificate with `left` seconds to go at START, due for renewal at two thirds
    of its life. renewed_after: seconds from the due time to the new certificate."""
    length = days * DAY
    expiry, renewal = START + left, START + left - length // 3
    steps = {appears: (expiry, renewal)}
    if renewed_after is not None:
        minute = (renewal - START + renewed_after) // MINUTE
        issued = START + minute * MINUTE
        steps[minute] = (issued + length, issued + length - length // 3)
    if gone is not None:
        steps[gone] = (None, None)
    return series(cert, {m: s[0] for m, s in steps.items()}, {m: s[1] for m, s in steps.items()}, minutes, pod)


def case(name, minutes, samples, *, firing=(), pending=None, start=START, every=EVAL_SECONDS, alerts=()):
    """firing: (alert, cert or None, first second, last second). Every other alert must
    stay silent. pending: the alerts allowed to be pending; None skips that check."""
    checks = []

    def expect(expr, second, value):
        checks.append({"expr": f"count({expr}) or vector(0)", "eval_time": f"{second}s",
                       "exp_samples": [{"labels": "{}", "value": value}]})

    for second in range(0, minutes * MINUTE + 1, every):
        active = [f for f in firing if f[2] <= second <= f[3]]
        expect('ALERTS{alertstate="firing"}', second, len(active))
        for alert, cert, *_ in active:
            who = f',namespace="{cert[0]}",name="{cert[1]}"' if cert else ',namespace="cert-manager"'
            expect(f'ALERTS{{alertstate="firing",alertname="{alert}",severity="{SEVERITY[alert]}"{who}}}', second, 1)
        if pending is not None:
            allowed = "|".join(pending) or "none"
            expect(f'ALERTS{{alertstate="pending",alertname!~"{allowed}"}}', second, 0)
    return {
        "name": name,
        "start_timestamp": datetime.fromtimestamp(start).astimezone().isoformat(),
        "interval": "1m",
        "input_series": samples,
        "promql_expr_test": checks,
        "alert_rule_test": list(alerts),
    }


def text(alert, second, cert, summary, description):
    labels = {"severity": SEVERITY[alert], "namespace": cert[0], "name": cert[1]}
    return {"alertname": alert, "eval_time": f"{second}s", "exp_alerts": [
        {"exp_labels": labels, "exp_annotations": {"summary": summary, "description": description}}]}


def look(cert):
    return f"Look at `kubectl describe certificate {cert[1]} -n {cert[0]}` and the cert-manager logs."


def healthy():
    with (HERE / "certificates.csv").open(newline="") as fixture:
        rows = list(csv.DictReader(fixture))
    assert len(rows) == 15
    stamp = lambda value: int(datetime.fromisoformat(value).timestamp())
    now, minutes, samples = stamp("2026-12-28T22:05:00Z"), 24 * 60, []
    for row in rows:
        samples += series((row["namespace"], row["name"], row["issuer"]),
                          {0: stamp(row["not_after"])}, {0: stamp(row["renewal"])}, minutes)
    return case("healthy: the 15 live certificates of 2026-12-28, one day", minutes, samples,
                start=now, pending=[], every=5 * MINUTE)


def cases():
    end = lambda minutes: minutes * MINUTE
    due64, due45 = 64 * DAY // 3, 15 * DAY
    tests = [healthy()]

    # Normal renewals. The slowest one on record took under 4 minutes.
    tests += [
        case("64-day staging certificate renews normally: never even pending", 12 * 60,
             life(STAGING, 64, due64 + HOUR, 12 * 60, renewed_after=4 * MINUTE), pending=[]),
        case("64-day production certificate (2027-02-10) renews normally", 12 * 60,
             life(WILDCARD, 64, due64 + HOUR, 12 * 60, renewed_after=4 * MINUTE), pending=[]),
        case("64-day certificate renews at the fourth try, 7 h late: never even pending", 12 * 60,
             life(STAGING, 64, due64 + HOUR, 12 * 60, renewed_after=7 * HOUR + 4 * MINUTE), pending=[]),
        case("45-day certificate (2028-02-16) renews normally at 15 days left", 6 * 60,
             life(WILDCARD, 45, due45 + HOUR, 6 * 60, renewed_after=4 * MINUTE), pending=[SOON]),
        case("90-day certificate renews normally at 30 days left", 6 * 60,
             life(WILDCARD, 90, 30 * DAY + HOUR, 6 * 60, renewed_after=4 * MINUTE), pending=[]),
        case("new certificate waits 10 minutes for its first issue", 60,
             series(WILDCARD, {0: 0, 10: START + 90 * DAY}, {0: 0, 10: START + 60 * DAY}, 60), pending=[OVERDUE]),
    ]

    # Failed renewals. A limit is crossed at the first evaluation that sees less than it.
    limit = HOUR + EVAL_SECONDS
    minutes = 6 * 60
    tests += [
        # At 21 days left the 90-day certificate is 9 days overdue, so that warning is on from 1 h.
        case("21 days: 90-day certificate warns 1 h after the limit", minutes,
             life(WILDCARD, 90, 21 * DAY + HOUR, minutes),
             firing=[(OVERDUE, WILDCARD, HOUR, end(minutes)), (SOON, WILDCARD, limit + HOUR, end(minutes))],
             alerts=[text(SOON, 3 * HOUR, WILDCARD,
                          "Certificate cert-manager/certificate-haynesnetwork has under 21 days left and was not renewed.",
                          "Certificate cert-manager/certificate-haynesnetwork has 20d 22h 0m 0s left, and its renewal "
                          f"is due. {look(WILDCARD)}")]),
        case("21 days: 64-day certificate that never renews warns 1 h after the limit", 12 * 60,
             life(STAGING, 64, 21 * DAY + HOUR, 12 * 60), pending=[SOON],
             firing=[(SOON, STAGING, limit + HOUR, end(12 * 60))]),
        case("45-day certificate that never renews warns 1 h after the due time", minutes,
             life(WILDCARD, 45, due45 + HOUR, minutes), pending=[SOON],
             firing=[(SOON, WILDCARD, HOUR + HOUR, end(minutes))]),
        case("overdue: warns one day and 1 h after the due time", minutes,
             life(WILDCARD, 90, 29 * DAY + HOUR, minutes), pending=[OVERDUE],
             firing=[(OVERDUE, WILDCARD, limit + HOUR, end(minutes))],
             alerts=[text(OVERDUE, 3 * HOUR, WILDCARD,
                          "Certificate cert-manager/certificate-haynesnetwork is not renewed.",
                          "Certificate cert-manager/certificate-haynesnetwork should have been renewed 1d 2h 0m 0s "
                          f"ago. {look(WILDCARD)}")]),
        case("never issued, or Secret gone: overdue warning, no page", minutes,
             series(WILDCARD, {0: 0}, {0: 0}, minutes), pending=[OVERDUE],
             firing=[(OVERDUE, WILDCARD, HOUR, end(minutes))],
             alerts=[text(OVERDUE, 3 * HOUR, WILDCARD,
                          "Certificate cert-manager/certificate-haynesnetwork is not renewed.",
                          "Certificate cert-manager/certificate-haynesnetwork has no renewal date: it was never "
                          f"issued, or its Secret is gone. {look(WILDCARD)}")]),
    ]

    # The page. Both warnings are on as well, from 1 h.
    warnings = lambda cert: [(SOON, cert, HOUR, end(minutes)), (OVERDUE, cert, HOUR, end(minutes))]
    page_text = lambda state: (
        "Certificate cert-manager/certificate-haynesnetwork has under 7 days left.",
        f"Certificate cert-manager/certificate-haynesnetwork {state}. cert-manager should have renewed it at least "
        f"a week ago. What uses it fails when it expires. {look(WILDCARD)}")
    for days in (90, 64, 45):
        tests.append(case(
            f"7 days: {days}-day certificate pages 15 min after the limit", minutes,
            life(WILDCARD, days, 7 * DAY + HOUR, minutes),
            firing=[*warnings(WILDCARD), (PAGE, WILDCARD, limit + 15 * MINUTE, end(minutes))],
            alerts=[text(PAGE, 3 * HOUR, WILDCARD, *page_text("expires in 6d 22h 0m 0s"))]))
    tests.append(case(
        "expired certificate keeps paging and says so", minutes, life(WILDCARD, 90, 2 * HOUR, minutes),
        firing=[*warnings(WILDCARD), (PAGE, WILDCARD, 15 * MINUTE, end(minutes))],
        alerts=[text(PAGE, 3 * HOUR, WILDCARD, *page_text("has expired"))]))
    for cert in (STAGING, ("cert-manager", "certificate-hayneslab", "letsencrypt-prod")):
        tests.append(case(f"{cert[1]} at 2 days left warns and never pages", minutes,
                          life(cert, 64, 2 * DAY, minutes), firing=warnings(cert), pending=[SOON, OVERDUE]))
    renewed = 2 * 60
    tests.append(case(
        "a late renewal ends the page after 30 min", minutes,
        series(WILDCARD, {0: START + 5 * DAY, renewed: START + 90 * DAY},
               {0: START - 25 * DAY, renewed: START + 60 * DAY}, minutes),
        firing=[(a, WILDCARD, first, renewed * MINUTE + 30 * MINUTE - EVAL_SECONDS)
                for a, first in ((SOON, HOUR), (OVERDUE, HOUR), (PAGE, 15 * MINUTE))]))

    # Two certificates with one name. This is why the ServiceMonitor honours labels.
    twin = ("other", WILDCARD[1], "letsencrypt-prod")
    tests.append(case("same name in two namespaces: only the expiring one pages", minutes,
                      life(WILDCARD, 90, 80 * DAY, minutes) + life(twin, 90, 5 * DAY, minutes),
                      firing=[*warnings(twin), (PAGE, twin, 15 * MINUTE, end(minutes))]))

    # Leader change: pod a stops serving, pod b starts 5 minutes later.
    def handover(days, left, gap=5):
        return (life(WILDCARD, days, left, minutes, gone=120)
                + life(WILDCARD, days, left, minutes, pod="cert-manager-b", appears=120 + gap))
    tests += [
        case("leader change with healthy certificates: silent", minutes, handover(90, 80 * DAY), pending=[ABSENT]),
        case("leader change while paging: one unbroken alert", minutes, handover(90, 5 * DAY),
             firing=[*warnings(WILDCARD), (PAGE, WILDCARD, 15 * MINUTE, end(minutes))]),
        case("two pods serve at once, one with the old dates: silent", minutes,
             life(WILDCARD, 90, 5 * DAY, minutes) + life(WILDCARD, 90, 89 * DAY, minutes, pod="cert-manager-b"),
             pending=[]),
    ]

    # Metric missing.
    expiry_only = life(WILDCARD, 90, 20 * DAY, minutes)[:1]
    tests += [
        case("first scrape comes 3 minutes after the rule: silent", 60, life(WILDCARD, 90, 80 * DAY, 60, appears=3),
             pending=[ABSENT]),
        case("metric missing: warns after 15 min", 60, [], firing=[(ABSENT, None, 15 * MINUTE, end(60))]),
        case("metric disappears: warns after 15 min", minutes, life(WILDCARD, 90, 80 * DAY, minutes, gone=60),
             firing=[(ABSENT, None, 75 * MINUTE, end(minutes))]),
        case("only the renewal metric missing: warns, and the 21-day warning still works", minutes, expiry_only,
             firing=[(ABSENT, None, 15 * MINUTE, end(minutes)), (SOON, WILDCARD, HOUR, end(minutes))]),
    ]
    return tests


def main():
    rules = subprocess.check_output(["yq", "-o=json", ".spec", MANIFEST], env=CHILD_ENV)
    promtool = Path(os.environ.get("PROMTOOL") or shutil.which("promtool") or "promtool")
    with tempfile.TemporaryDirectory(prefix="cert-manager-expiry-") as directory:
        work = Path(directory)
        (work / "rules.yml").write_bytes(rules)
        (work / "tests.yml").write_text(json.dumps({
            "rule_files": ["rules.yml"], "evaluation_interval": f"{EVAL_SECONDS}s", "tests": cases()}))
        result = subprocess.run([promtool, "test", "rules", "--junit=results.xml", "tests.yml"],
                                cwd=work, env=CHILD_ENV, capture_output=True, text=True)
        report = work / "results.xml"
        if not report.exists():
            raise SystemExit(f"promtool reported no cases (exit {result.returncode})\n{result.stderr[:1500]}")
        tests = ET.parse(report).findall(".//testcase")
    failed = 0
    for test in tests:
        bad = test.find("failure") is not None or test.find("error") is not None
        failed += bad
        print("FAIL" if bad else "ok  ", test.get("name"))
    if result.returncode:
        print((result.stderr or result.stdout)[:3000])
    print(f"{len(tests) - failed} passed, {failed} failed")
    return result.returncode


if __name__ == "__main__":
    raise SystemExit(main())
