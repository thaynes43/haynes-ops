#!/usr/bin/env python3
"""Print the update state of every repository of an owner. Read-only.

usage: fleet_report.py [--owner LOGIN]... [--json] [--verbose]

Asks GitHub for the repositories of each owner (default: thaynes43), so a new one shows
up without an edit. A private repository the token has no access to is not in GitHub's
answer, so it cannot be in the report. Per repository: open Renovate and Dependabot PRs,
the oldest one, how many fail their checks, the last merged one and who merged it,
lockfile age, rulesets and required checks, and the last deploy or build on the default
branch.

A read that fails prints "unreadable", never zero or "none"; --verbose gives the reasons.
"Updates itself" means that the bot merged one of its own PRs in the last 30 days. A
failing check is any failing check on the PR, advisory ones included.

The report names private repositories. Keep it out of public PRs and workflow logs.

Exit codes: 0 report printed, 2 wrong arguments, 3 GitHub quota low, 4 no repository list.
"""
# Story OP625. Tests: scripts/upgrade-agent/test_fleet_report.py.
# Three GitHub traps this file works around, all seen live on 2026-12-28:
#  - One forbidden field empties the whole `repository` object it sits in, and a search in
#    a repository without access answers 0 with no error. So each permission has its own
#    alias in the query, and the search counts only if the PR list was readable.
#  - The runs list with a `status` filter can miss the newest runs. So it is not used.
#  - GitHub changes `updated_at` of old runs months later. So a run's start time is used.
from __future__ import annotations

import argparse
import json
import re
import subprocess
import sys
import time
from concurrent.futures import ThreadPoolExecutor
from dataclasses import dataclass
from datetime import datetime, timezone
from urllib.parse import quote

OWNERS = ["thaynes43"]
WORKERS = 6  # calls to GitHub at the same time
CALL_TIMEOUT_S = 60
# The token's hourly quota is shared with other sessions. One run needs about 220 and 60.
QUOTA_FLOOR = {"core": 1000, "graphql": 500}
SELF_MERGE_DAYS = 30
OLD_PR_DAYS = 30
UPDATE_BOTS = {"renovate", "dependabot"}
# A workflow that merges for Dependabot shows up as github-actions.
SELF_MERGERS = UPDATE_BOTS | {"github-actions"}

BOT_CONFIG = {
    "renovate": re.compile(r"(\.github/|\.gitlab/)?renovate\.json5?|\.renovaterc(\.json5?)?"),
    "dependabot": re.compile(r"\.github/dependabot\.ya?ml"),
}
SKIPPED_DIRS = re.compile(r"(^|/)(node_modules|vendor|testdata|fixtures|archive)/")
LOCKFILE = re.compile(
    r"(.*/)?(package-lock\.json|npm-shrinkwrap\.json|pnpm-lock\.yaml|yarn\.lock|bun\.lockb?"
    r"|uv\.lock|poetry\.lock|pdm\.lock|Pipfile\.lock|[^/]*requirements[^/]*\.lock|go\.sum"
    r"|Cargo\.lock|Gemfile\.lock|composer\.lock|packages\.lock\.json|\.terraform\.lock\.hcl)"
)
MANIFEST = re.compile(
    r"(.*/)?(package\.json|pyproject\.toml|[^/]*requirements[^/]*\.(txt|in)|Pipfile|go\.mod"
    r"|Cargo\.toml|Gemfile|composer\.json|[^/]*\.csproj|packages\.config|pom\.xml"
    r"|build\.gradle(\.kts)?|(docker-)?compose[^/]*\.ya?ml|([^/]*\.)?Dockerfile(?!\.dockerignore)[^/]*|Containerfile)"
)
HACS_MANIFEST = re.compile(r"custom_components/[^/]+/manifest\.json")
DELIVERY = re.compile(r"deploy|publish|release|build|image|pages", re.I)
NOT_DELIVERY = re.compile(r"claude|^dynamic/dependabot/", re.I)
FAILED_RUN = {"failure", "timed_out", "startup_failure"}

LIST_QUERY = """query FleetList($owner:String!,$after:String){
  viewer{login}
  repositoryOwner(login:$owner){repositories(first:100,after:$after,ownerAffiliations:OWNER,
    orderBy:{field:NAME,direction:ASC}){
    totalCount pageInfo{hasNextPage endCursor}
    nodes{name nameWithOwner visibility isArchived isFork}}}
}"""
PULLS = """pullRequests(states:OPEN,first:50,after:$after,orderBy:{field:CREATED_AT,direction:ASC}){
    pageInfo{hasNextPage endCursor}
    nodes{number createdAt author{__typename login} statusCheckRollup{state}}}"""
REPO_QUERY = """query FleetRepo($owner:String!,$name:String!,$search:String!,$after:String){
  meta:repository(owner:$owner,name:$name){isEmpty defaultBranchRef{name}}
  settings:repository(owner:$owner,name:$name){autoMergeAllowed}
  rulesets:repository(owner:$owner,name:$name){rulesets(first:50,includeParents:true){
    nodes{name enforcement}}}
  protection:repository(owner:$owner,name:$name){branchProtectionRules(first:1){totalCount}}
  pulls:repository(owner:$owner,name:$name){%s}
  merged:search(type:ISSUE,first:50,query:$search){
    nodes{... on PullRequest{number mergedAt mergedBy{login}}}}
}""" % PULLS
PULLS_QUERY = """query FleetPulls($owner:String!,$name:String!,$after:String){
  pulls:repository(owner:$owner,name:$name){%s}
}""" % PULLS


@dataclass(frozen=True)
class Unreadable:
    """The value of a field that could not be read. It is never equal to 0, [] or None."""

    reason: str

    def __bool__(self) -> bool:
        raise TypeError("an unreadable value has no truth value; test it with readable()")


def readable(*values: object) -> bool:
    return not any(isinstance(value, Unreadable) for value in values)


class Refused(Exception):
    """GitHub answered no, or gave no usable answer. The field becomes unreadable."""


class Stop(Exception):
    def __init__(self, message: str, code: int) -> None:
        super().__init__(message)
        self.code = code


def call_gh(args: list[str], stdin: str | None = None) -> tuple[object, str]:
    """Run one gh call and return (JSON or None, error text). Only a non-answer is retried."""
    for attempt in (1, 2):
        try:
            done = subprocess.run(
                ["gh", "api", *args], input=stdin if stdin is not None else "",
                capture_output=True, text=True, timeout=CALL_TIMEOUT_S, check=False,
            )
        except subprocess.TimeoutExpired:
            body, error, done_text = None, f"no answer in {CALL_TIMEOUT_S} seconds", ""
        except OSError as exc:
            raise Stop(f"gh could not be started: {exc.strerror}", 4) from exc
        else:
            try:
                body = json.loads(done.stdout)
            except ValueError:
                body = None
            done_text = done.stderr
            lines = done_text.strip().splitlines()
            error = "" if done.returncode == 0 else (lines or ["gh failed"])[-1].removeprefix("gh: ")
            if done.returncode == 0 and body is None:
                error = "the answer is not JSON"
        if error and "rate limit" in done_text.lower():
            raise Stop(f"GitHub refused for quota: {error[:200]} No report. Try again later.", 3)
        refused = re.search(r"\(HTTP 4\d\d\)", error)
        if not error or refused or isinstance(body, dict) and ("data" in body or "errors" in body):
            return body, error
        if attempt == 1:
            time.sleep(1)
    return None, error


def rest(path: str) -> object:
    body, error = call_gh([path])
    if error:
        raise Refused(error)
    return body


def graphql(query: str, **variables: object) -> tuple[dict, list[dict]]:
    body, error = call_gh(["graphql", "--input", "-"], json.dumps({"query": query, "variables": variables}))
    if not isinstance(body, dict):
        raise Refused(error or "the answer is not JSON")
    errors = body.get("errors") or []
    if any("rate limit" in f"{item.get('type')} {item.get('message')}".lower().replace("_", " ") for item in errors):
        raise Stop("GitHub refused for quota: GraphQL. No report. Try again later.", 3)
    data = body.get("data")
    if not isinstance(data, dict):
        raise Refused(errors[0].get("message", "no data") if errors else error or "no data")
    return data, errors


def attempt(read, *args):
    """The value of a read, or Unreadable with the reason."""
    try:
        return read(*args)
    except Refused as exc:
        return Unreadable(str(exc))
    except (KeyError, TypeError, AttributeError, IndexError, ValueError) as exc:
        return Unreadable(f"unexpected answer from GitHub ({type(exc).__name__}: {exc})")


def part(data: dict, errors: list[dict], alias: str) -> dict:
    """One alias of a GraphQL answer. Any error inside it refuses the whole part."""
    for item in errors:
        path = item.get("path") or [alias]
        if path[0] == alias:
            raise Refused(f"{item.get('message')} ({item.get('type') or 'no type'})")
    if data.get(alias) is None:
        raise Refused("GitHub gave no data and no reason")
    return data[alias]


def check_quota() -> None:
    try:
        resources = rest("rate_limit")["resources"]
        left = {name: resources[name]["remaining"] for name in QUOTA_FLOOR}
        resets = {name: resources[name]["reset"] for name in QUOTA_FLOOR}
    except (Refused, KeyError, TypeError) as exc:
        raise Stop(f"the GitHub quota could not be read: {exc}", 3) from exc
    for name, floor in QUOTA_FLOOR.items():
        if left[name] < floor:
            when = datetime.fromtimestamp(resets[name], timezone.utc).strftime("%H:%MZ")
            raise Stop(f"GitHub quota is low: {left[name]} {name} calls left, {floor} needed. "
                       f"No report. It resets at {when}.", 3)


def list_repositories(owner: str) -> tuple[str, list[dict]]:
    nodes, after = [], None
    while True:
        try:
            data, errors = graphql(LIST_QUERY, owner=owner, after=after)
        except Refused as exc:
            raise Stop(f"the repositories of {owner} could not be listed: {exc}", 4) from exc
        found = (data.get("repositoryOwner") or {}).get("repositories")
        if errors or not found or None in found["nodes"]:
            why = errors[0].get("message") if errors else "no such account, or an incomplete list"
            raise Stop(f"the repositories of {owner} could not be listed: {why}", 4)
        nodes += found["nodes"]
        if not found["pageInfo"]["hasNextPage"]:
            return data["viewer"]["login"], nodes
        after = found["pageInfo"]["endCursor"]


# --- one repository ---------------------------------------------------------------------


def open_update_prs(owner: str, name: str, data: dict, errors: list[dict]) -> list[dict]:
    pulls = []
    while True:
        # A refusal on the checks alone still leaves the PR list readable.
        checks = [e for e in errors if "statusCheckRollup" in (e.get("path") or [])]
        page = part(data, [e for e in errors if e not in checks], "pulls")["pullRequests"]
        blind = {tuple(e["path"][:4]) for e in checks}
        for index, node in enumerate(page["nodes"]):
            author = node["author"] or {}
            if author.get("__typename") != "Bot" or author.get("login") not in UPDATE_BOTS:
                continue
            hidden = ("pulls", "pullRequests", "nodes", index) in blind
            state = (node["statusCheckRollup"] or {}).get("state")
            pulls.append({"number": node["number"], "created": node["createdAt"],
                          "failing": Unreadable(checks[0]["message"]) if hidden
                          else state in ("FAILURE", "ERROR")})
        if not page["pageInfo"]["hasNextPage"]:
            return pulls
        data, errors = graphql(PULLS_QUERY, owner=owner, name=name, after=page["pageInfo"]["endCursor"])


def merged_update_prs(data: dict, errors: list[dict]) -> list[dict]:
    """Merged update PRs, newest first, out of the 50 touched last."""
    nodes = part(data, errors, "merged")["nodes"]
    pulls = [{"number": n["number"], "merged_at": n["mergedAt"],
              "merged_by": (n["mergedBy"] or {}).get("login") or "unknown"} for n in nodes]
    return sorted(pulls, key=lambda pull: pull["merged_at"], reverse=True)


def read_files(repo: str, branch: str) -> list[str]:
    tree = rest(f"repos/{repo}/git/trees/{branch}?recursive=1")
    if tree["truncated"]:
        raise Refused("GitHub cut the file list short")
    return [entry["path"] for entry in tree["tree"] if entry["type"] == "blob"]


def dependency_files(files: list[str]) -> tuple[str | None, list[str]]:
    files = [path for path in files if not SKIPPED_DIRS.search(path)]
    locks = [path for path in files if LOCKFILE.fullmatch(path)]
    if locks:
        return "lockfile", locks
    manifests = [path for path in files if MANIFEST.fullmatch(path)
                 or "hacs.json" in files and HACS_MANIFEST.fullmatch(path)]
    return ("manifest", manifests) if manifests else (None, [])


def last_changes(owner: str, name: str, paths: list[str]) -> list[dict]:
    """The last commit date of each path, oldest first."""
    changes = []
    for start in range(0, len(paths), 40):
        chunk = paths[start:start + 40]
        declared = "".join(f",$p{i}:String!" for i in range(len(chunk)))
        fields = " ".join(f"p{i}:history(first:1,path:$p{i}){{nodes{{committedDate}}}}" for i in range(len(chunk)))
        data, errors = graphql(
            f"query FleetFiles($owner:String!,$name:String!{declared}){{"
            "files:repository(owner:$owner,name:$name){defaultBranchRef{target{... on Commit{"
            f"{fields}}}}}}}}}}}",
            owner=owner, name=name, **{f"p{i}": path for i, path in enumerate(chunk)})
        commit = part(data, errors, "files")["defaultBranchRef"]["target"]
        changes += [{"path": path, "changed": commit[f"p{i}"]["nodes"][0]["committedDate"]}
                    for i, path in enumerate(chunk)]
    return sorted(changes, key=lambda change: change["changed"])


def required_checks(repo: str, branch: str) -> list[str]:
    """From rulesets and from the public summary of classic protection. Both must be readable."""
    names = []
    for rule in rest(f"repos/{repo}/rules/branches/{branch}?per_page=100"):
        if rule["type"] == "required_status_checks":
            names += [check["context"] for check in rule["parameters"]["required_status_checks"]]
    names += rest(f"repos/{repo}/branches/{branch}")["protection"]["required_status_checks"]["contexts"]
    return list(dict.fromkeys(names))


def last_delivery(repo: str, branch: str) -> dict | None:
    """The last finished run of the deploy and build workflows on the default branch.

    With no such workflow, or none that ran there, the other workflows count. A failed one
    wins over a later success of another. Skipped and cancelled runs do not count.
    """
    listed = rest(f"repos/{repo}/actions/workflows?per_page=100")
    if listed["total_count"] > len(listed["workflows"]):
        raise Refused("more than 100 workflows, not all were read")
    active = [w for w in listed["workflows"] if w["state"] == "active" and not NOT_DELIVERY.search(w["path"])]
    delivery = [w for w in active if DELIVERY.search(w["name"]) or DELIVERY.search(w["path"].split("/")[-1])]
    for group in (delivery, [w for w in active if w not in delivery]):
        results = [result for result in (last_run(repo, branch, w) for w in group) if result]
        if results:
            return max(results, key=lambda r: (r["result"] == "failed", r["started"]))
    return None


def last_run(repo: str, branch: str, workflow: dict) -> dict | None:
    url = f"repos/{repo}/actions/workflows/{workflow['id']}/runs?branch={branch}&exclude_pull_requests=true"
    for size in (20, 100):
        page = rest(f"{url}&per_page={size}")["workflow_runs"]
        runs = [run for run in page if run["conclusion"] == "success" or run["conclusion"] in FAILED_RUN]
        good = next((run["run_started_at"] for run in runs if run["conclusion"] == "success"), None)
        if good or len(page) < size:
            break
    if not runs:
        return None
    return {"result": "ok" if runs[0]["conclusion"] == "success" else "failed",
            "workflow": workflow["name"], "started": runs[0]["run_started_at"], "last_success": good}


def security_alerts(repo: str) -> int | str:
    try:
        count = len(rest(f"repos/{repo}/dependabot/alerts?state=open&per_page=100"))
        return count if count < 100 else "100 or more"
    except Refused as exc:
        if re.search(r"alerts are (disabled|not available)", str(exc)):
            return "off"
        raise


def read_repository(node: dict, now: datetime) -> dict:
    repo, name = node["nameWithOwner"], node["name"]
    owner = repo.split("/")[0]
    search = f"repo:{repo} is:pr is:merged author:app/renovate author:app/dependabot sort:updated-desc"
    row = {"repository": repo, "visibility": node["visibility"].lower(),
           "archived": node["isArchived"], "fork": node["isFork"]}
    try:
        data, errors = graphql(REPO_QUERY, owner=owner, name=name, search=search, after=None)
    except Refused as exc:
        data, errors = {}, [{"message": str(exc), "path": None}]

    pulls = attempt(open_update_prs, owner, name, data, errors)
    merged = attempt(merged_update_prs, data, errors) if readable(pulls) else pulls
    row.update(pull_fields(pulls, merged, now))
    row["automerge_allowed"] = attempt(lambda: part(data, errors, "settings")["autoMergeAllowed"])
    row["rulesets"] = attempt(lambda: [
        r["name"] for r in part(data, errors, "rulesets")["rulesets"]["nodes"] if r["enforcement"] == "ACTIVE"])
    row["classic_protection_rules"] = attempt(
        lambda: part(data, errors, "protection")["branchProtectionRules"]["totalCount"])

    meta = attempt(part, data, errors, "meta")
    row["empty"] = meta["isEmpty"] if readable(meta) else meta
    branch = attempt(lambda: meta["defaultBranchRef"]["name"]) if readable(meta) else meta
    if readable(meta) and meta["isEmpty"]:
        files, row["required_checks"], row["delivery"] = [], [], None
    elif not readable(branch):
        files = row["required_checks"] = row["delivery"] = branch
    else:
        branch = quote(branch, safe="")
        files = attempt(read_files, repo, branch)
        row["required_checks"] = attempt(required_checks, repo, branch)
        row["delivery"] = attempt(last_delivery, repo, branch)
    row.update(file_fields(owner, name, files, now))
    if readable(row["delivery"]) and row["delivery"]:
        row["delivery"]["days"] = days_since(row["delivery"]["started"], now)
    row["security_alerts"] = attempt(security_alerts, repo)
    row["needs"] = needs(row, now)
    return row


def days_since(stamp: str, now: datetime) -> int:
    return max(0, (now - datetime.fromisoformat(stamp.replace("Z", "+00:00"))).days)


def pull_fields(pulls, merged, now: datetime) -> dict:
    if not readable(pulls):
        fields = dict.fromkeys(("open_update_prs", "oldest_update_pr", "failing_update_prs"), pulls)
    else:
        oldest = min(pulls, key=lambda pull: pull["created"], default=None)
        blind = [pull["failing"] for pull in pulls if not readable(pull["failing"])]
        fields = {
            "open_update_prs": len(pulls),
            "oldest_update_pr": oldest and {"number": oldest["number"], "created": oldest["created"],
                                            "days": days_since(oldest["created"], now)},
            "failing_update_prs": blind[0] if blind else sum(pull["failing"] for pull in pulls),
        }
    if not readable(merged):
        return fields | {"last_merged_update_pr": merged, "updates_itself": merged}
    for pull in merged:
        pull["days"] = days_since(pull["merged_at"], now)
    own = next((pull for pull in merged if pull["merged_by"] in SELF_MERGERS), None)
    fields["last_merged_update_pr"] = merged[0] if merged else None
    fields["updates_itself"] = "no" if not own else "yes" if own["days"] <= SELF_MERGE_DAYS else "stopped"
    return fields


def file_fields(owner: str, name: str, files, now: datetime) -> dict:
    if not readable(files):
        return dict.fromkeys(("update_bot", "dependency_files", "lockfiles"), files)
    kind, paths = dependency_files(files)
    changes = attempt(last_changes, owner, name, paths)
    lockfiles = changes
    if readable(changes):
        lockfiles = None
        if changes:
            newest, oldest = changes[-1], changes[0]
            lockfiles = {"kind": kind, "count": len(changes),
                         "newest": newest | {"days": days_since(newest["changed"], now)},
                         "oldest": oldest | {"days": days_since(oldest["changed"], now)}}
    return {"update_bot": [bot for bot, name_re in BOT_CONFIG.items() if any(map(name_re.fullmatch, files))],
            "dependency_files": bool(paths), "lockfiles": lockfiles}


def needs(row: dict, now: datetime) -> list[str]:
    """Why a person has to look."""
    if row["archived"]:
        return []
    found = []
    run, failing, oldest = row["delivery"], row["failing_update_prs"], row["oldest_update_pr"]
    if readable(run) and run and run["result"] == "failed":
        good = f"last success {days_since(run['last_success'], now)} d ago" if run["last_success"] else "no success found"
        found.append(f"{run['workflow']} failed, {good}")
    if readable(failing) and failing:
        found.append(f"{failing} failing PR{'s' if failing > 1 else ''}")
    if readable(oldest) and oldest and oldest["days"] > OLD_PR_DAYS:
        found.append(f"oldest PR {oldest['days']} d")
    if not readable(row["update_bot"], row["open_update_prs"], row["updates_itself"]):
        found.append("unreadable")
    else:
        if not row["update_bot"] and not row["open_update_prs"]:
            if row["dependency_files"]:
                found.append("no update bot")
        elif not row["open_update_prs"] and not row["last_merged_update_pr"]:
            found.append("update bot has never opened a PR")
        elif row["updates_itself"] == "stopped":
            found.append("updates stopped merging themselves")
        elif row["updates_itself"] == "no":
            found.append("updates do not merge themselves")
    return found


# --- output -----------------------------------------------------------------------------


def names(rows: list[dict]) -> str:
    return ", ".join(row["repository"].split("/")[1] for row in rows) or "none"


def summarize(rows: list[dict]) -> list[str]:
    live = [row for row in rows if not row["archived"]]
    blind = [row for row in live if not readable(row["open_update_prs"], row["update_bot"], row["updates_itself"])]
    plain = [row for row in live if row not in blind and not (row["dependency_files"] or row["update_bot"])]
    own = [row for row in live if row not in blind and row["updates_itself"] == "yes"]
    waiting = [row for row in live if row["needs"]]
    no_bot = [row for row in waiting if row["needs"] == ["no update bot"]]
    first = (f"Repositories: {len(rows)} ({len(rows) - len(live)} archived, {len(plain)} with no dependencies"
             f"{f', {len(blind)} unreadable: {names(blind)}' if blind else ''}).")
    return [
        first,
        f"Update themselves: {len(own)} of {len(live) - len(plain) - len(blind)} with dependencies: {names(own)}.",
        f"Need a person: {len(waiting)}. Look at: {names([r for r in waiting if r not in no_bot])}. "
        f"Only an update bot is missing: {names(no_bot)}.",
    ]


def cell(value, show=str) -> str:
    return "unreadable" if not readable(value) else "-" if value is None else show(value)


def table(rows: list[dict]) -> list[str]:
    head = ["REPOSITORY", "ACCESS", "BOT", "OPEN", "OLDEST", "FAILING", "LAST MERGED", "ITSELF",
            "LOCKFILE", "REQUIRED", "DEPLOY/BUILD", "NEEDS A PERSON"]
    lines = [head]
    for row in rows:
        lines.append([
            row["repository"].split("/")[1],
            row["visibility"],
            cell(row["update_bot"], lambda bots: "+".join(bots) or "none"),
            cell(row["open_update_prs"]),
            cell(row["oldest_update_pr"], lambda pull: f"{pull['days']} d"),
            cell(row["failing_update_prs"]),
            cell(row["last_merged_update_pr"], lambda pull: f"{pull['days']} d, {pull['merged_by']}"),
            cell(row["updates_itself"]),
            cell(row["lockfiles"], lambda f: f"{f['newest']['days']}-{f['oldest']['days']} d"
                                             f"{' (m)' if f['kind'] == 'manifest' else ''}"),
            cell(row["required_checks"], lambda checks: str(len(checks)) if checks else "none"),
            cell(row["delivery"], lambda run: f"{run['result']}, {run['days']} d"),
            "archived" if row["archived"] else "; ".join(row["needs"]) or "-",
        ])
    widths = [max(len(line[i]) for line in lines) for i in range(len(head))]
    return ["  ".join(text.ljust(width) for text, width in zip(line, widths)).rstrip() for line in lines]


def details(row: dict) -> list[str]:
    lines = [row["repository"]]
    for field, value in row.items():
        if field in ("repository", "visibility", "needs"):
            continue
        text = f"unreadable: {value.reason}" if not readable(value) else json.dumps(value)
        lines.append(f"  {field}: {text}")
    return lines


def as_json(rows: list[dict]) -> list[dict]:
    return [{field: value if readable(value) else "unreadable" for field, value in row.items()}
            | {"unreadable": {field: value.reason for field, value in row.items() if not readable(value)}}
            for row in rows]


def main(argv: list[str]) -> int:
    parser = argparse.ArgumentParser(description=__doc__, usage=argparse.SUPPRESS,
                                     formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--owner", action="append", metavar="LOGIN", help="account to cover; repeat for more")
    parser.add_argument("--json", action="store_true", help="print JSON instead of the table")
    parser.add_argument("--verbose", action="store_true", help="also print every field and why it is unreadable")
    parser.add_argument("--now", type=datetime.fromisoformat, help=argparse.SUPPRESS)  # for the tests
    args = parser.parse_args(argv)
    now = args.now or datetime.now(timezone.utc)
    owners = args.owner or OWNERS
    try:
        check_quota()
        nodes = []
        for owner in owners:
            reader, found = list_repositories(owner)
            nodes += found
        with ThreadPoolExecutor(max_workers=WORKERS) as pool:
            jobs = [pool.submit(read_repository, node, now) for node in nodes]
            try:
                rows = [job.result() for job in jobs]
            except BaseException:
                pool.shutdown(cancel_futures=True)
                raise
    except Stop as exc:
        print(f"fleet-report: {exc}", file=sys.stderr)
        return exc.code
    rows.sort(key=lambda row: (row["archived"], row["repository"].lower()))
    summary = summarize(rows)
    stamp = now.strftime("%Y-%m-%dT%H:%M:%SZ")
    if args.json:
        print(json.dumps({"schema": "haynes.fleet-report/v1", "generated_at": stamp, "owners": owners,
                          "read_as": reader, "summary": summary, "repositories": as_json(rows)}, indent=2))
        return 0
    print("\n".join([*summary, "", *table(rows), ""]))
    print("LOCKFILE: days since the newest and the oldest one changed; (m) = no lockfile, so manifests.")
    print("ITSELF: yes = the bot merged one of its own PRs in the last 30 days. REQUIRED: required checks.")
    blind: dict[str, int] = {}
    for row in rows:
        for field, value in row.items():
            blind[field] = blind.get(field, 0) + (not readable(value))
    blind_text = ", ".join(f"{field} in {count}" for field, count in blind.items() if count) or "nothing"
    print(f"Unreadable: {blind_text} (reasons: --verbose).")
    print(f"Accounts: {', '.join(owners)}, read as {reader} at {stamp}. A private repository it cannot see is not listed.")
    if args.verbose:
        for row in rows:
            print("\n" + "\n".join(details(row)))
    return 0


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
