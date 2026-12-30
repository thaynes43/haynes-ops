#!/usr/bin/env python3
"""Where the one-press Fix's four alerts go in Alertmanager, and whether two runs fit in one message.

AMTOOL=/path/to/amtool python3 scripts/episode-fix-alert-tests/phone.py
Needs yq; use the official amtool of the live Alertmanager's version. No network or cluster reads.
"""
import json
import os
import re
import subprocess
import tempfile
from pathlib import Path

repo = Path(__file__).resolve().parents[2]
apps = repo / "kubernetes/main/apps"
amtool = os.environ.get("AMTOOL", "amtool")
PUSHOVER_LIMIT = 1024


def load(document):
    return json.loads(subprocess.run(["yq", "-o=json", "."], input=document, check=True, capture_output=True, text=True).stdout)


secret = load((apps / "observability/kube-prometheus-stack/app/externalsecret.yaml").read_text())
text = secret["spec"]["target"]["template"]["data"]["alertmanager.yaml"]
for part in ("{{-", "{{", "}}"):
    text = text.replace('{{ "%s" }}' % part, part)
text = text.replace("{{ .ALERTMANAGER_CLUSTER_MAIN_HEARTBEAT_URL }}", "https://hc.example.invalid/ping")
text = re.sub(r"\{\{ \.([A-Z_]+) \}\}", r"dummy-\1", text)
config = load(text)

app = apps / "frontend/haynesnetwork/app"
groups = load((app / "lokirule.yaml").read_text())["groups"]
groups += load((app / "prometheusrule.yaml").read_text())["spec"]["groups"]
rules = {r["alert"]: r for g in groups for r in g["rules"] if r["alert"].startswith("EpisodeFix")}

DAY = "pushover-daytime"
WANT = {"EpisodeFixNeedsPerson": "pushover", "EpisodeFixToLookAt": DAY, "EpisodeFixScheduleDead": DAY, "EpisodeFixJobStuck": DAY}
assert set(rules) == set(WANT), sorted(rules)


def run(*args):
    return subprocess.run([amtool, "--no-version-check", *args], check=True, capture_output=True, text=True).stdout.strip()


def longest(match):
    """The longest branch of an if/else in a rule's own text."""
    return max(re.split(r"\{\{[^}]*\}\}", match[0]), key=len)


with tempfile.TemporaryDirectory() as tmp:
    tmp = Path(tmp)
    (tmp / "am.yaml").write_text(text)
    (tmp / "none.tmpl").write_text('{{ define "none" }}{{ end }}')
    for name, receiver in WANT.items():
        rule = rules[name]
        got = run("config", "routes", "test", f"--config.file={tmp / 'am.yaml'}", f"alertname={name}", f"severity={rule['labels']['severity']}")
        assert got == receiver, (name, got)
        summary = re.sub(r"\{\{ if .*?\{\{ end \}\}", longest, rule["annotations"]["summary"], flags=re.S).strip()
        assert "{{" not in summary, summary
        labels = {"alertname": name, **rule["labels"]}
        if "runId" in rule["expr"]:
            labels |= {"runId": "0f14451a-0000-4000-8000-000000000001", "why": "mark_left,needs_staff,old_file",
                       "show": "Alexander and the Terrible, Horrible, No Good Show (2026)", "episode": "S01E05 · A Long Title of an Episode's Second Part"}
            count = 2
        else:
            labels |= {"namespace": "frontend", "cronjob": "haynesnetwork-sync-episode-fix", "prometheus": "observability/kube-prometheus-stack"}
            count = 1
        data = {"receiver": receiver, "status": "firing", "alerts": [{"status": "firing", "labels": labels, "annotations": {"summary": summary}}] * count}
        (tmp / "data.json").write_text(json.dumps(data))
        message = next(r for r in config["receivers"] if r["name"] == receiver)["pushover_configs"][0]["message"]
        shown = run("template", "render", f"--template.glob={tmp / 'none.tmpl'}", f"--template.text={message}", f"--template.data={tmp / 'data.json'}", "--template.type=html")
        assert shown.count("Delete nothing") + shown.count("OPS-020") >= count, shown
        assert len(shown) <= PUSHOVER_LIMIT, (name, len(shown))
        print(f"{name}: {receiver}, {count} in one message = {len(shown)} of {PUSHOVER_LIMIT} characters")
