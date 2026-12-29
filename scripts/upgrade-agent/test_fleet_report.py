#!/usr/bin/env python3
"""Offline tests for fleet_report.py (story OP625).

A fake gh on PATH replays recorded GitHub answers (fixtures/fleet-report.json, invented
names) and records each call. Nothing here reaches GitHub. Each case runs the shipped
script as a process; a case that needs another answer edits the recorded one first.
"""

from __future__ import annotations

import copy
import json
import os
import stat
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

CLI = Path(__file__).resolve().with_name("fleet_report.py")
RECORDED = json.loads((CLI.parent / "fixtures" / "fleet-report.json").read_text(encoding="utf-8"))
NOW = "2026-12-28T22:30:00+00:00"
FORBIDDEN = "Resource not accessible by integration"
RUNS = "actions/workflows/{}/runs?branch=main&exclude_pull_requests=true&per_page={}"

FAKE_GH = '''#!{python}
import json, os, re, sys
args, stdin = sys.argv[1:], sys.stdin.read()
state = json.load(open(os.environ["FLEET_FAKE_STATE"], encoding="utf-8"))
call = {{"args": args, "known": True}}
def reply(answer, graphql=False):
    with open(os.environ["FLEET_FAKE_LOG"], "a", encoding="utf-8") as log:
        log.write(json.dumps(call) + "\\n")
    sys.stdout.write(answer.get("raw") or json.dumps(answer["body"]))
    if answer["code"]:
        body = answer.get("body") or {{}}
        text = body["errors"][0]["message"] if graphql else f"{{body.get('message')}} (HTTP {{body.get('status')}})"
        sys.stderr.write(f"gh: {{text}}\\n")
    sys.exit(answer["code"])
if args[1] == "graphql":
    asked = json.loads(stdin)
    call["query"] = asked["query"]
    name = re.match(r"query (\\w+)", asked["query"])[1]
    if name == "FleetList":
        nodes = state["repositories"]
        reply({{"code": 0, "body": {{"data": {{"viewer": {{"login": "example-bot[bot]"}}, "repositoryOwner": {{
            "repositories": {{"totalCount": len(nodes), "nodes": nodes,
                             "pageInfo": {{"hasNextPage": False, "endCursor": None}}}}}}}}}}}})
    after = asked["variables"].get("after")
    key, repo = name + (f" {{after}}" if after else ""), asked["variables"]["name"]
elif args[1] == "rate_limit":
    reply({{"code": 0, "body": state["rate_limit"]}})
else:
    repo, key = re.match(r"repos/example-owner/([^/]+)/(.*)", args[1]).groups()
answer = state["answers"].get(repo, {{}}).get(key)
call["known"] = answer is not None
reply(answer or {{"code": 1, "body": {{"message": "not in the fixture: " + key, "status": "400",
                                     "errors": [{{"message": "not in the fixture: " + key}}]}}}}, args[1] == "graphql")
'''


class FleetReportTest(unittest.TestCase):
    def setUp(self) -> None:
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.root = Path(tmp.name)
        gh = self.root / "gh"
        gh.write_text(FAKE_GH.format(python=sys.executable), encoding="utf-8")
        gh.chmod(gh.stat().st_mode | stat.S_IXUSR)
        self.state = copy.deepcopy(RECORDED)

    def keep(self, *repos: str) -> None:
        self.state["repositories"] = [r for r in self.state["repositories"] if r["name"] in repos]

    def answer(self, repo: str, key: str) -> dict:
        return self.state["answers"][repo][key]["body"]

    def run_cli(self, *args: str) -> subprocess.CompletedProcess[str]:
        (self.root / "state.json").write_text(json.dumps(self.state), encoding="utf-8")
        env = {"PATH": f"{self.root}{os.pathsep}/usr/bin{os.pathsep}/bin", "HOME": str(self.root),
               "FLEET_FAKE_STATE": str(self.root / "state.json"), "FLEET_FAKE_LOG": str(self.root / "log")}
        return subprocess.run([sys.executable, "-I", "-B", str(CLI), "--now", NOW, *args], env=env,
                              capture_output=True, text=True, timeout=120, check=False)

    def calls(self) -> list[dict]:
        return [json.loads(line) for line in (self.root / "log").read_text(encoding="utf-8").splitlines()]

    def report(self) -> dict[str, dict]:
        done = self.run_cli("--json")
        self.assertEqual(done.returncode, 0, done.stderr)
        self.assertEqual([c for c in self.calls() if not c["known"]], [])
        self.data = json.loads(done.stdout)
        return {row["repository"].split("/")[1]: row for row in self.data["repositories"]}

    def test_no_access_is_unreadable_and_never_zero(self) -> None:
        # GitHub's search answers "nothing merged" here with no error of its own.
        self.assertEqual(self.answer("locked-vault", "FleetRepo")["data"]["merged"], {"nodes": []})
        row = self.report()["locked-vault"]
        known = {"repository", "visibility", "archived", "fork", "needs", "unreadable"}
        for field in row.keys() - known:
            self.assertEqual(row[field], "unreadable", field)
            self.assertTrue(row["unreadable"][field], field)
        self.assertEqual(row["needs"], ["unreadable"])
        self.assertIn("1 unreadable: locked-vault", self.data["summary"][0])

        text = self.run_cli("--verbose").stdout
        line = next(line for line in text.splitlines() if line.startswith("locked-vault"))
        self.assertEqual(line.split(), ["locked-vault", "private", *["unreadable"] * 10])
        self.assertIn("open_update_prs: unreadable: Could not resolve to a Repository", text)

    def test_refused_pull_requests_do_not_hide_behind_an_empty_search(self) -> None:
        self.keep("quiet-app")
        body = self.answer("quiet-app", "FleetRepo")
        body["data"]["pulls"] = None
        body["errors"].append({"type": "FORBIDDEN", "path": ["pulls", "pullRequests"], "message": FORBIDDEN})
        row = self.report()["quiet-app"]
        for field in ("open_update_prs", "oldest_update_pr", "failing_update_prs", "last_merged_update_pr",
                      "updates_itself"):
            self.assertEqual(row[field], "unreadable", field)
            self.assertIn(FORBIDDEN, row["unreadable"][field])
        self.assertEqual(row["automerge_allowed"], False)
        self.assertEqual(row["delivery"]["result"], "ok")

    def test_refused_checks_leave_the_pr_count_readable(self) -> None:
        self.keep("busy-app")
        body = self.answer("busy-app", "FleetRepo")
        body["data"]["pulls"]["pullRequests"]["nodes"][1]["statusCheckRollup"] = None
        body["errors"].append({"type": "FORBIDDEN", "message": FORBIDDEN,
                               "path": ["pulls", "pullRequests", "nodes", 1, "statusCheckRollup"]})
        row = self.report()["busy-app"]
        self.assertEqual((row["open_update_prs"], row["failing_update_prs"]), (2, "unreadable"))

    def test_each_refused_rest_read_is_unreadable(self) -> None:
        self.keep("quiet-app")
        refused = {"code": 1, "body": {"message": FORBIDDEN, "status": "403"}}
        fields = {"git/trees/main?recursive=1": ("lockfiles", "update_bot", "dependency_files"),
                  "rules/branches/main?per_page=100": ("required_checks",),
                  "branches/main": ("required_checks",),
                  "actions/workflows?per_page=100": ("delivery",),
                  "dependabot/alerts?state=open&per_page=100": ("security_alerts",)}
        recorded = self.state["answers"]["quiet-app"]
        for key, names in fields.items():
            with self.subTest(key):
                self.state["answers"]["quiet-app"] = recorded | {key: refused}
                row = self.report()["quiet-app"]
                self.assertEqual(set(row["unreadable"]), {*names, "classic_protection_rules"})
                self.assertEqual({row[name] for name in names}, {"unreadable"})

    def test_a_cut_file_list_or_an_odd_answer_is_unreadable(self) -> None:
        self.keep("quiet-app")
        self.answer("quiet-app", "git/trees/main?recursive=1")["truncated"] = True
        self.state["answers"]["quiet-app"]["branches/main"]["body"] = {}
        row = self.report()["quiet-app"]
        self.assertEqual(row["lockfiles"], "unreadable")
        self.assertEqual(row["required_checks"], "unreadable")

    def test_empty_repository(self) -> None:
        row = self.report()["empty-box"]
        self.assertEqual((row["empty"], row["open_update_prs"], row["dependency_files"]), (True, 0, False))
        self.assertEqual((row["lockfiles"], row["delivery"], row["required_checks"]), (None, None, []))
        self.assertEqual(set(row["unreadable"]), {"classic_protection_rules"})
        self.assertEqual(row["needs"], [])

    def test_archived_repository_needs_nobody(self) -> None:
        body = self.answer("old-pages", "FleetRepo")
        body["data"]["pulls"]["pullRequests"]["nodes"] = [
            self.pull(7, "2024-01-01T00:00:00Z", "FAILURE")]
        rows = self.report()
        self.assertTrue(rows["old-pages"]["archived"])
        self.assertEqual(rows["old-pages"]["failing_update_prs"], 1)
        self.assertEqual(rows["old-pages"]["needs"], [])
        self.assertIn("1 archived", self.data["summary"][0])
        self.assertNotIn("old-pages", " ".join(self.data["summary"]))
        self.assertEqual(self.data["repositories"][-1]["repository"], "example-owner/old-pages")

    def test_more_than_100_prs_are_all_counted(self) -> None:
        self.keep("busy-app")
        pulls = [self.pull(1000 + i, f"2026-11-01T00:{i // 60:02}:{i % 60:02}Z", "FAILURE" if i % 10 == 0 else "SUCCESS")
                 for i in range(120)]
        first = self.answer("busy-app", "FleetRepo")
        protection = first["errors"]
        for page, cursor in enumerate((None, "c1", "c2")):
            nodes = pulls[page * 50:page * 50 + 50]
            found = {"nodes": nodes, "pageInfo": {"hasNextPage": page < 2, "endCursor": f"c{page + 1}"}}
            if cursor is None:
                first["data"]["pulls"]["pullRequests"] = found
            else:
                self.state["answers"]["busy-app"][f"FleetPulls {cursor}"] = {
                    "code": 0, "body": {"data": {"pulls": {"pullRequests": found}}}}
        self.assertEqual(len(protection), 1)
        row = self.report()["busy-app"]
        self.assertEqual((row["open_update_prs"], row["failing_update_prs"]), (120, 12))
        self.assertEqual((row["oldest_update_pr"]["number"], row["oldest_update_pr"]["days"]), (1000, 57))

        # A page that is refused half way makes the count unreadable, not 50.
        self.state["answers"]["busy-app"]["FleetPulls c1"] = {
            "code": 1, "body": {"data": {"pulls": None}, "errors": [
                {"type": "FORBIDDEN", "path": ["pulls", "pullRequests"], "message": FORBIDDEN}]}}
        self.assertEqual(self.report()["busy-app"]["open_update_prs"], "unreadable")

    def test_repository_that_updates_itself(self) -> None:
        row = self.report()["busy-app"]
        self.assertEqual((row["update_bot"], row["updates_itself"]), (["renovate"], "yes"))
        self.assertEqual((row["open_update_prs"], row["failing_update_prs"]), (2, 1))  # not the agent's PR
        self.assertEqual(row["oldest_update_pr"], {"number": 280, "created": "2026-10-14T04:29:10Z", "days": 75})
        self.assertEqual(row["last_merged_update_pr"]["merged_by"], "renovate")
        self.assertEqual(row["required_checks"], ["CI - Success"])
        self.assertEqual((row["lockfiles"]["kind"], row["lockfiles"]["count"]), ("lockfile", 2))
        self.assertEqual((row["lockfiles"]["newest"]["days"], row["lockfiles"]["oldest"]["days"]), (0, 76))
        self.assertEqual(row["delivery"]["workflow"], "Publish")
        self.assertEqual(self.data["summary"][1], "Update themselves: 1 of 2 with dependencies: busy-app.")

    def test_who_merged_decides_whether_it_updates_itself(self) -> None:
        self.keep("busy-app")
        merged = self.answer("busy-app", "FleetRepo")["data"]["merged"]["nodes"]
        merged[0]["mergedBy"] = {"login": "example-person"}
        row = self.report()["busy-app"]
        self.assertEqual((row["last_merged_update_pr"]["merged_by"], row["updates_itself"]), ("example-person", "yes"))
        merged[1]["mergedAt"] = "2026-11-01T00:00:00Z"
        self.assertEqual(self.report()["busy-app"]["updates_itself"], "stopped")
        merged[1]["mergedBy"] = None
        row = self.report()["busy-app"]
        self.assertEqual(row["updates_itself"], "no")
        self.assertIn("updates do not merge themselves", row["needs"])

    def test_repository_without_a_bot(self) -> None:
        row = self.report()["quiet-app"]
        self.assertEqual((row["update_bot"], row["open_update_prs"], row["last_merged_update_pr"]), ([], 0, None))
        self.assertEqual((row["lockfiles"]["kind"], row["lockfiles"]["count"]), ("manifest", 3))
        self.assertEqual((row["security_alerts"], row["needs"]), ("off", ["no update bot"]))

    def test_failed_deploy_shows_the_last_success(self) -> None:
        self.keep("quiet-app")
        recorded = self.state["answers"]["quiet-app"]
        key = next(key for key in recorded if "/runs?" in key)
        workflow, good = key.split("/")[2], self.answer("quiet-app", key)["workflow_runs"][0]
        failed = [good | {"conclusion": "skipped"}] * 25 + [
            good | {"conclusion": "failure", "run_started_at": "2026-12-28T20:00:00Z"}] * 30
        for size in (20, 100):
            recorded[RUNS.format(workflow, size)] = {
                "code": 0, "body": {"workflow_runs": [*failed, good | {"run_started_at": "2026-11-20T07:00:00Z"}][:size]}}
        row = self.report()["quiet-app"]
        self.assertEqual((row["delivery"]["result"], row["delivery"]["last_success"]), ("failed", "2026-11-20T07:00:00Z"))
        self.assertIn("failed, last success 38 d ago", row["needs"][0])

    def test_low_quota_stops_before_any_other_call(self) -> None:
        self.state["rate_limit"]["resources"]["core"]["remaining"] = 999
        done = self.run_cli()
        self.assertEqual((done.returncode, done.stdout), (3, ""))
        self.assertIn("quota is low: 999 core calls left", done.stderr)
        self.assertEqual([call["args"] for call in self.calls()], [["api", "rate_limit"]])

    def test_quota_refusal_half_way_gives_no_report(self) -> None:
        self.state["answers"]["quiet-app"]["branches/main"] = {
            "code": 1, "body": {"message": "API rate limit exceeded for installation.", "status": "403"}}
        done = self.run_cli()
        self.assertEqual((done.returncode, done.stdout), (3, ""))
        self.assertIn("refused for quota", done.stderr)

    def test_an_incomplete_list_is_no_report(self) -> None:
        self.state["repositories"].append(None)
        done = self.run_cli()
        self.assertEqual((done.returncode, done.stdout), (4, ""))

    def test_a_server_error_is_tried_twice_and_a_refusal_once(self) -> None:
        self.keep("quiet-app")
        self.state["answers"]["quiet-app"]["branches/main"] = {
            "code": 1, "raw": "<html>", "body": {"message": "Bad Gateway", "status": "502"}}
        self.state["answers"]["quiet-app"]["rules/branches/main?per_page=100"]["body"] = []
        self.assertEqual(self.report()["quiet-app"]["required_checks"], "unreadable")
        asked = [call["args"][1] for call in self.calls()]
        self.assertEqual(asked.count("repos/example-owner/quiet-app/branches/main"), 2)
        self.assertEqual(asked.count("repos/example-owner/quiet-app/dependabot/alerts?state=open&per_page=100"), 1)

    def test_every_call_is_a_read(self) -> None:
        self.report()
        for call in self.calls():
            if call["args"][1] == "graphql":
                self.assertEqual(call["args"], ["api", "graphql", "--input", "-"])
                self.assertTrue(call["query"].startswith("query "))
                self.assertNotIn("mutation", call["query"])
            else:
                self.assertEqual(len(call["args"]), 2)  # no method, no fields: a GET

    @staticmethod
    def pull(number: int, created: str, state: str) -> dict:
        return {"number": number, "createdAt": created, "author": {"__typename": "Bot", "login": "renovate"},
                "statusCheckRollup": {"state": state}}


if __name__ == "__main__":
    unittest.main()
