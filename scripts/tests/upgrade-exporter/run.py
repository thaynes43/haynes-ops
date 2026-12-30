#!/usr/bin/env python3
"""Test the upgrade exporter, its alerts and the Grafana page "Updates".

    PROMTOOL=/path/to/promtool scripts/tests/upgrade-exporter/run.py

1. test_exporter.py: the numbers, on two recorded ConfigMaps.
2. alert-tests.yaml: the alert rules, read from the GitOps manifest.
3. Every query of the dashboard, on the exporter's numbers for the recorded ConfigMaps and
   on made-up UniFi, certificate and login data. Also with a source gone: then a number has
   to disappear or say "Unknown", not turn into 0.
4. The access: two ConfigMaps by name, read only.

Needs yq and promtool, taken from the Prometheus release that matches the live server
(3.16.0 when written) and checked against its sha256sums.txt. No cluster access. CI runs it
in .github/workflows/upgrade-agent-selftests.yml, which pins that promtool.
"""

import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

import test_exporter as T

HERE = Path(__file__).resolve().parent
APPS = HERE.parents[2] / "kubernetes/main/apps/observability"
RULES = APPS / "upgrade-exporter/app/prometheusrule.yaml"
DASHBOARD = APPS / "grafana/app/dashboards/updates.json"
UNIFI_JOB = APPS.parent / "upgrade-agent/unifi/app/cronjob.yaml"
PROMTOOL = os.environ.get("PROMTOOL") or shutil.which("promtool") or str(Path.home() / ".local/bin/promtool")

DAY = 86400
NAN = "NaN"
AT = 13 * 3600  # the queries run 13 hours after the lane's last run
AREAS = ("haynes-ops: apps and charts", "UniFi firmware", "Certificates", "Logins, keys and domains",
         "Home Assistant and its devices", "Talos and Kubernetes", "Proxmox hosts", "Other repositories")
OTHERS = {
    # A sample is 5 minutes. The attic had an offer, took it at 2:00 and has the next one since
    # 4:00. The garage went offline at 2:00.
    "unifi": {'unpoller_device_upgradable{name="Attic AP",type="uap"}': "1x23 0x23 1x152", 'unpoller_device_upgradable{name="Desk switch",type="usw"}': 1,
              'unpoller_device_upgradable{name="Garage AP",type="uap"}': 0,
              'unpoller_device_upgradable{name="Gateway",type="udm"}': 0, 'unpoller_device_upgradable{name="Rack switch",type="usw"}': 0,
              'unpoller_device_info{name="Attic AP",type="uap",version="8.8.14"}': 1, 'unpoller_device_info{name="Desk switch",type="usw",version="2.1.8"}': 1,
              'unpoller_device_info{name="Garage AP",type="uap",version="8.6.11"}': 1, 'unpoller_device_info{name="Gateway",type="udm",version="6.1.13.7"}': 1,
              'unpoller_device_uptime_seconds{name="Attic AP",type="uap"}': 900, 'unpoller_device_uptime_seconds{name="Desk switch",type="usw"}': 900,
              'unpoller_device_uptime_seconds{name="Garage AP",type="uap"}': "900x23 0x176",
              'unpoller_controller_info{hostname="Gateway-host",console_version="6.1.13"}': 1,
              'unpoller_console_info{name="Gateway",version="6.1.13"}': 1, 'unpoller_console_info{name="Gateway-host",version="6.1.13"}': 1,
              'unpoller_console_info{name="Gateway-host",version="6.0.19"}': 1, 'unpoller_console_info{name="Recorder",version="6.1.7"}': 1,
              'unpoller_prometheus_cache_age_seconds{}': 20},
    "certificates": {'certmanager_certificate_expiration_timestamp_seconds{namespace="a",name="web"}': AT + 40 * DAY,
                     'certmanager_certificate_expiration_timestamp_seconds{namespace="b",name="old"}': AT + 5 * DAY,
                     'certmanager_certificate_ready_status{namespace="a",name="web",condition="True"}': 1,
                     'certmanager_certificate_ready_status{namespace="b",name="old",condition="True"}': 0,
                     'certmanager_certificate_ready_status{namespace="b",name="old",condition="False"}': 1},
    "logins": {'credential_expiry_timestamp_seconds{credential="login"}': AT + 19 * DAY, 'credential_expiry_unknown{credential="key"}': 1},
}


def areas(*watched):
    return {name: int(name in watched) for name in AREAS}


def gateway(which, version, offered="None"):
    return f'{{gateway="{which}",version="{version}",available_version="{offered}"}}'


# What each query gives: a number, {label value or all labels: number}, or None for nothing at all.
# "Unknown" for haynes-ops in number 5 is a NaN on purpose.
EXPECTED = {
    "Merged automatically, last 30 days": [8 / 11, 11],
    "Night lane": [AT, 0, None, None],
    "1. Updates waiting": [8],
    "2. Done in the last 7 days": [7, 6],
    "3. Failed in the last 30 days": [2],
    "4. Success rate (practice), 30 days": [0.8, 10, 1],
    "5. Out of date": [0.4, 13 / 24, NAN],
    "6. Areas watched": [4],
    "What they wait for": [2, 1, 2, 1, 1, 1, 0],
    "How long they have waited": [4, 3, 1],
    "How big the step is": None,  # see below
    "Oldest": [41.25],
    "Not opened by Renovate yet": [4, 7, None],
    "Waiting, day by day": [8, 4],
    "Who merged": [6, 2, 0, 3, 0, 0],
    "What the check after the merge said": [8, 2, 1, 0, 0],
    "UniFi devices with newer firmware": [1, 1],
    "UniFi gateways": [{gateway("Active", "6.1.13"): 0, gateway("Standby", "6.0.19"): 1}],
    "Home Assistant updates waiting": [None],
    # From the last full hour without this offer: 3:00. The desk switch had it in the whole record.
    "UniFi firmware to install": [{'{name="Attic AP",version="8.8.14"}': 10 / 24, '{name="Desk switch",version="2.1.8"}': 13 / 24}],
    "UniFi devices that are offline": [{'{name="Garage AP",version="8.6.11"}': 12 / 24}],
    "Failed or running out": [1, 2, 1],
    "What runs out next": [{"old": 5, "login": 19, "web": 40}],
    "Is anyone watching?": [areas(*AREAS[:4])],
}
LANE = ("Merged automatically, last 30 days", "Night lane", "1. Updates waiting", "2. Done in the last 7 days",
        "3. Failed in the last 30 days", "4. Success rate (practice), 30 days", "What they wait for", "How long they have waited",
        "How big the step is", "Oldest", "Not opened by Renovate yet", "Waiting, day by day", "Who merged", "What the check after the merge said")


def exporter_series():
    """The exporter's numbers for the recorded ConfigMaps, with the lane's last run at minute 0."""
    found = {}
    parsed = T.X.parse_ledger(T.recorded(T.X.LEDGER)), T.X.parse_lane_state(T.with_morning(**T.RENOVATE))
    for name, labels, value in T.X.metrics(*parsed, T.NOW):
        series = name + "{" + ",".join(f'{key}="{label}"' for key, label in labels.items()) + "}"
        found[series] = round(value - T.LAST_RUN) if name.endswith("_timestamp_seconds") else value
    return found


def question(title, expr, want):
    if want == NAN:  # promtool cannot compare it; only NaN differs from itself
        expr, want = f"({expr}) != bool ({expr})", 1
    return {"expr": expr, "eval_time": "13h", "exp_samples": expectation(title, want)}


def expectation(title, want):
    if want is None:
        return []
    if not isinstance(want, dict):
        return [{"labels": "{}", "value": want}]
    if all(name.startswith("{") for name in want):
        return [{"labels": name, "value": value} for name, value in want.items()]
    if title == "Is anyone watching?":
        return [{"labels": f'{{area="{name}"}}', "value": value} for name, value in want.items()]
    return [{"labels": {"old": '{what="old",name="old",namespace="b"}', "web": '{what="web",name="web",namespace="a"}',
                        "login": '{what="login",credential="login"}'}[name], "value": value} for name, value in want.items()]


def dashboard_tests(panels):
    sizes = [sum(value for series, value in exporter_series().items() if series.startswith("upgrade_items_by_age") and any(f'size="{size}"' in series for size in group))
             for group in (("major",), ("minor", "patch"), ("digest", "other"))]
    expected = {**EXPECTED, "How big the step is": sizes}
    nothing = {title: [None] * len(expected[title]) for title in expected}
    nothing["Not opened by Renovate yet"] = [NAN, NAN, None]  # it says "Unknown"
    everything = {**exporter_series(), **{series: value for group in OTHERS.values() for series, value in group.items()}}

    def without(*prefixes):
        return {series: value for series, value in everything.items() if not series.startswith(prefixes)}

    cases = {
        "all sources there": (everything, expected),
        "the exporter is gone": (without("upgrade_"), {**expected, **{title: nothing[title] for title in LANE},
                                                       "6. Areas watched": [3], "Is anyone watching?": [areas(*AREAS[1:4])]}),
        "UniFi is gone": (without("unpoller_"), {**expected, "5. Out of date": [None, None, NAN], "6. Areas watched": [3],
                                                 "UniFi devices with newer firmware": [None, None], "UniFi firmware to install": [None],
                                                 "UniFi gateways": [None], "UniFi devices that are offline": [None],
                                                 "Is anyone watching?": [areas(AREAS[0], *AREAS[2:4])]}),
        "certificates and logins are gone": (without("certmanager_", "credential_"), {
            **expected, "Failed or running out": [None] * 3, "What runs out next": [None],
            "6. Areas watched": [2], "Is anyone watching?": [areas(*AREAS[:2])]}),
    }
    stale = {series: AT - 26 * 3600 if series.startswith("upgrade_source_data_") else value for series, value in everything.items()}
    cases["the night lane has not run for 26 hours"] = (stale, {**expected, "Night lane": [26 * 3600, 0, None, None], "6. Areas watched": [3],
                                                                "Is anyone watching?": [areas(*AREAS[1:4])]})
    cases["the lane state is from before OP595, or Awaiting Schedule is unknown"] = (
        without("upgrade_renovate_awaiting", "upgrade_renovate_issue"), {**expected, "Not opened by Renovate yet": [4, NAN, None]})
    # "Paused since" is the last time the page saw no pause, in milliseconds. A sample is 5 minutes,
    # and the page looks at every third one: the lane says it anew every 15 minutes.
    for name, samples, since, before in (
            ("the lane is paused", "0x36 1x160", 36, None),
            ("the lane was paused twice", "0x21 1x40 0x2 1x130", 63, None),
            ("the lane is paused, and one run in between did not say", "0x36 1x10 _x5 1x140", 36, None),
            ("the lane has been paused for longer than the record", "_x12 1x180", None, 12)):
        cases[name] = ({**everything, "upgrade_lane_paused{}": samples}, {
            **expected, "Night lane": [AT, 2, *(at if at is None else at * 300_000 for at in (since, before))]})
    cases["the lane was paused, and no longer is"] = ({**everything, "upgrade_lane_paused{}": "0x20 1x40 0x130"}, expected)
    cases["the last run failed and did not say whether the lane is paused"] = (without("upgrade_lane_paused"), expected)
    for hours, shown in ((47, None), (49, 49 * 3600)):
        cases[f"the Renovate issue last changed {hours} hours ago"] = (
            {**everything, "upgrade_renovate_issue_updated_timestamp_seconds{}": AT - hours * 3600},
            {**expected, "Not opened by Renovate yet": [4, 7, shown]})
    cases["the UniFi data is 2 hours old"] = ({**everything, "unpoller_prometheus_cache_age_seconds{}": 7200}, {
        **expected, "6. Areas watched": [3], "Is anyone watching?": [areas(AREAS[0], *AREAS[2:4])]})
    cases["no UniFi device has an offer"] = (
        {series: 0 if series.startswith("unpoller_device_upgradable") else value for series, value in everything.items()},
        {**expected, "5. Out of date": [0, 0, NAN], "UniFi devices with newer firmware": [0, 0], "UniFi firmware to install": [None]})
    cases["an access point was offline in the whole record"] = (
        {**everything, 'unpoller_device_uptime_seconds{name="Garage AP",type="uap"}': 0},
        {**expected, "UniFi devices that are offline": [{'{name="Garage AP",version="8.6.11"}': 13 / 24}]})
    cases["both gateways run the same version"] = (without('unpoller_console_info{name="Gateway-host",version="6.0.19"}'), {
        **expected, "UniFi gateways": [{gateway("Active", "6.1.13"): 0, gateway("Standby", "Same or unknown"): 0}]})
    cases["the active gateway has an offer"] = (
        {**without('unpoller_console_info{name="Gateway",', 'unpoller_console_info{name="Gateway-host",version="6.1.13"}'),
         'unpoller_console_info{name="Gateway",version="6.0.19",available_version="6.1.13"}': 1},
        {**expected, "UniFi gateways": [{gateway("Active", "6.0.19", "6.1.13"): 0, gateway("Standby", "Same or unknown"): 0}]})
    for name, (series, wanted) in cases.items():
        yield {"name": name, "interval": "5m",
               "input_series": [{"series": key, "values": value if isinstance(value, str) else f"{value}x200"} for key, value in series.items()],
               "promql_expr_test": [question(panel["title"], target["expr"], want)
                                    for panel in panels for target, want in zip(panel["targets"], wanted[panel["title"]], strict=True)]}


def check_dashboard():
    text = DASHBOARD.read_text()
    board = json.loads(text)
    assert "$" not in text, "Flux would replace a $ in the dashboard"
    assert board["uid"] == DASHBOARD.stem
    panels = [panel for panel in board["panels"] if panel["type"] not in ("row", "text")]
    assert {panel["title"] for panel in panels} == set(EXPECTED), "a panel has no expected numbers in this test"
    for panel in panels:
        about = panel["description"]
        assert "Covers" in about and "Not covered: " in about, f"{panel['title']}: say what it covers and what not"
        assert panel["gridPos"]["w"] in (8, 12, 24)
    # The page cannot read the mode of the UniFi job, so it says it in words. They must stay true.
    [job] = read_yaml(UNIFI_JOB)
    [mode] = [env["value"] for env in job["spec"]["jobTemplate"]["spec"]["template"]["spec"]["containers"][0]["env"] if env["name"] == "UNIFI_LIVE_MODE"]
    [note] = [panel["options"]["content"] for panel in board["panels"] if panel["type"] == "text" and "nightly job" in panel["options"]["content"]]
    assert ("practice mode" in note) == (mode == "false"), f"UNIFI_LIVE_MODE is {mode}: correct the text above the UniFi numbers"
    return panels


def read_yaml(path):
    return [json.loads(line) for line in subprocess.check_output(["yq", "-o=json", "-I=0", ".", str(path)], text=True).splitlines()]


def check_access():
    """It may read two ConfigMaps, and nothing of it but that permission is in upgrade-agent."""
    objects = [found for path in sorted((APPS / "upgrade-exporter/app").glob("*.yaml")) if path.name != "kustomization.yaml" for found in read_yaml(path)]
    rules = [found["rules"] for found in objects if "rules" in found]
    assert rules == [[{"apiGroups": [""], "resources": ["configmaps"], "resourceNames": [T.X.LANE_STATE, T.X.LEDGER], "verbs": ["get"]}]], rules
    places = {found["kind"]: found["metadata"]["namespace"] for found in objects}
    assert not [kind for kind in places if kind.startswith("Cluster")]
    assert {kind for kind, namespace in places.items() if namespace != "observability"} == {"Role", "RoleBinding"}, places
    assert places["Role"] == places["RoleBinding"] == T.X.NAMESPACE
    [flux] = read_yaml(APPS / "upgrade-exporter/ks.yaml")
    assert "targetNamespace" not in flux["spec"], "it would move the Role out of upgrade-agent"


def main():
    subprocess.run([sys.executable, str(HERE / "test_exporter.py")], check=True)
    check_access()
    panels = check_dashboard()
    [spec] = [found["spec"] for found in read_yaml(RULES)]
    with tempfile.TemporaryDirectory(prefix="upgrade-exporter-") as directory:
        work = Path(directory)
        (work / "full.yaml").write_text(json.dumps(spec))
        for group in spec["groups"]:
            for rule in group["rules"]:
                assert rule["labels"] == {"severity": "warning", "scope": "host"}, rule["alert"]
                del rule["annotations"]["description"]  # the tests pin the summary only
        (work / "rules.yaml").write_text(json.dumps(spec))
        shutil.copy(HERE / "alert-tests.yaml", work)
        (work / "dashboard-tests.yaml").write_text(json.dumps({"evaluation_interval": "5m", "fuzzy_compare": True, "tests": list(dashboard_tests(panels))}))
        env = {**os.environ, "GOMAXPROCS": "2"}
        subprocess.run([PROMTOOL, "check", "rules", "full.yaml"], cwd=work, env=env, check=True)
        return subprocess.run([PROMTOOL, "test", "rules", "alert-tests.yaml", "dashboard-tests.yaml"], cwd=work, env=env).returncode


if __name__ == "__main__":
    raise SystemExit(main())
