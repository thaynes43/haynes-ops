# Proposal: a daily review lane for dependency updates in dev-env

Written on 2026-12-29 for [OP1587](https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/1587), part of
[OP619](https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/619). **This is a proposal only. Nothing was switched on or
changed.** Read at haynes-ops `823b73c0` and [dev-env](https://github.com/thaynes43/dev-env) `e8e705c8`. Times are UTC.

**Goal:** dev-env has no green, compatible, non-major update that is older than 7 days. Tom does not start the work and does not approve
routine pull requests. No new rights, tokens or merge rules.

## 1. Recommendation

**Let the running upgrade coordinator session start one review run per day in dev-env, with a written contract.** The run uses the identity
and the merge rules that sessions use there today, and the merge script that already exists.

| Step | What | Needs Tom? |
| --- | --- | --- |
| **1. First run (smallest step)** | The coordinator starts **one** run by hand, under its own story: `agent-run dev-env --prompt-file <contract> --timeout 2h`, or a subagent. It handles the five candidates in section 9. | **No.** Section 3 shows the proof. |
| 2. The number | The shepherd job also counts dev-env, read only. The Updates dashboard shows the number. | No new access expected. One test is open (section 10). |
| 3. Every day | The coordinator session starts the run each day with its own session timer. | **Decide first.** See the gate below. |
| 4. Without a coordinator session | The platform starts the run. | **Yes.** It is off today, and turning it on is a new unattended write. |

**The gate in step 3.** The timer needs no new right: the skill `timer-checkin` allows it. But from then on, merges happen on days when no
person asked for them. That can be read as a new unattended write, which is Tom's to decide. My reading: his words "your job is to unblock
the upgrades and get them done" cover it. The coordinator and Meatball should confirm this in the review of this design. If they are not
sure, it is one question to Tom. Until then, the coordinator starts each run by hand.

**The weak point of steps 1 to 3:** they stop when the coordinator session stops, and its timer must be set again every 7 days. So the
number in step 2 must not depend on that session.

## 2. The ways compared

| | A. Curation order to dev-env-ops | B. Upgrade-shepherd reads one more repository | C1. Session started by the coordinator | C2. Session started by the platform |
| --- | --- | --- | --- | --- |
| Who starts it | CronJob, daily 10:15 ET (`ua/dev-env-ops/app/helmrelease.yaml:191-194`) | CronJob, every 4 hours (`ua/shepherd/app/helmrelease.yaml:36`) | The coordinator session | `agent-run schedule`, or a CronJob that summons a session |
| Who merges | haynes-ops-bot | haynes-ops-bot | haynes-dev-bot | Schedule: haynes-dev-bot. Summoned: haynes-ops-bot |
| **Can it merge in dev-env today?** | **No** | **No** | **Yes** | **No**, both starters are off |
| What stops it | Suspend the CronJob | Suspend the CronJob | A pause to the coordinator, or a freeze issue (section 5) | Suspend the schedule or the CronJob |
| Must be built | Access for the bot, network rules, a contract, a second repository in its scripts | Access for the bot, a second repository in the script, the merge guard and the prompt | A contract (text) | A flag, a policy or template, a contract; for summoning also access for the bot |
| Side effect | A change of its scripts restarts dev-env-ops and ends its sessions | One more job in the script that also guards the cluster | None | Turns on a new platform function |
| Cost per day | 1 session of 12 to 70 minutes (seen for curation) | Inside the cap of $5 per run and $50 per month | Quiet day: a few reads. Work day: 1 session, up to 2 hours, plus 1 reviewer | Like C1 |
| Who decides | **Tom** (new access) | **Tom** (new access) | The coordinator | **Tom** (new unattended write) |

A and B look like the short way, because they run already. They are not: their bot cannot write in dev-env.

**CI cost is the same for all ways.** One pull request takes 22 minutes (median of 35 green runs, range 18 to 35) and about 70 job minutes.
The same run follows on main after the merge. The repository is public, so the cost is waiting time.

**Model use:** the work by hand on 2026-12-29 handled 15 updates in 87 minutes: 106 model calls, 123,000 output tokens, 1.5 million tokens
written to the cache and 23 million read from it (Opus 5.6, without the coordinator's review). I expect less for a normal day.

**What can a wrong merge break?** The main branch of dev-env, and the next images. It does not reach a running session by itself:

- The agent image is built only at a release. The other images get a `sha-` tag (dev-env `CLAUDE.md`, "CI and releases").
- haynes-ops pins the images. Renovate never merges the agent image pin by itself (`.renovate/autoMerge.json5:233-236`), and agents made the
  last 8 changes to the operator's file.
- **Way back:** a normal revert pull request, about 25 minutes of CI. If an image is already pinned, also pin the old one again.

## 3. Proof

`ua/` means `kubernetes/main/apps/upgrade-agent/` and `des/` means `kubernetes/main/apps/dev-env-system/`. The DESIGN files are in dev-env,
in `.agents/sagas/distributed-dev-env/designs/`.

| Claim | Where |
| --- | --- |
| A and B: the ops bot reaches only haynes-ops and cigar-journal | `ua/dev-env-ops/app/resources/publish-report.sh:23-24` (tested 2026-08-31); `des/keeper/app/helmrelease.yaml:169` |
| A and B: a longer repository list is a question for Tom | DESIGN-064, lines 1939 and 5011 (T-1) |
| A: no network path to npm, Docker Hub, the Go proxy or dl.k8s.io | `ua/dev-env-ops/app/networkpolicy.yaml:18-116`. It could not compare checksums with the source. |
| B: one fixed repository, and the prompt stays in `kubernetes/**` | `ua/shepherd/app/resources/run-shepherd.sh:50` and `:799`; `ua/shepherd/app/helmrelease.yaml:221-222`; `night-merge.mjs:73` |
| C1: a normal session gets the haynes-dev-bot token. It may write contents and pull requests, and only read checks and actions. | `des/templates/app/templates.yaml:381-428` (default profile `full`); dev-env `internal/keeper/github.go:51-58` |
| C1: this works in practice | dev-env pull requests 1189, 1261, 1281, 1292, 1401, 1405, 1408 and 1409, all merged by haynes-dev-bot on 2026-12-29 with `gh pr merge --squash --match-head-commit`, **not** with the merge script |
| C1: agents merge green pull requests, and a normal source merge needs no second human approval after review of the exact head | `des/session-config/app/config/claude/CLAUDE.md:93-94`; dev-env `CLAUDE.md:156`; `.agents/runbooks/renovate-upgrade-batches.md:64`. **Limit:** the text says "agent-opened"; Renovate's are bot-opened. Meatball accepted such merges in OP622 (notes 15502 and 15536). The runbook should say so. |
| C1: the merge script knows dev-env, needs `CI - Success`, and refuses admin, force and auto | `scripts/upgrade-agent/deliver_reviewed_pr.py:14`, `:40`, `:184-187`; wrapper: dev-env `scripts/delivery/deliver_dev_env_pr.py` |
| C1: GitHub asks for `CI - Success` and no approval, and the bot cannot bypass it | dev-env ruleset "Protect Main", read by API |
| C1: session timer allowed; ends with the session and after 7 days | dev-env `.agents/skills/timer-checkin/SKILL.md:18` |
| C2: `agent-run schedule` is off; turning it on and the first real run need Tom | It answers 404; dev-env `cmd/dev-env-operator/main.go:321-322`; DESIGN-054, lines 921-922 |
| C2: no summoned session can be created, and it could only use the ops bot (profile `ops`) | `des/operator/app/helmrelease.yaml:1012-1014`; DESIGN-064, line 2060 |

## 4. Which updates the lane takes

First it reads **all** open updates, page by page, and compares its count with GitHub's total. This matters: the list used on 2026-12-29 had
20 updates, but 34 were open (section 9). **An update is ready when every line is true:**

| Check | Rule | If not |
| --- | --- | --- |
| Green, mergeable | `CI - Success` at the exact head, and the run is at most 7 days old | Older: bring the branch up to date and wait for the new run. Do this only on the day of the merge, because Renovate stops updating a branch with a foreign commit. Conflict: wait for Renovate's rebase. |
| Not major | Renovate does not call it major, **and** the real version step is not major for us. Python 3.13 to 3.15 counts as major. | Hold for its own story |
| Not held | No hold (section 6), and no other owner (section 5) | Leave it |
| Old enough | The offered version was released at least 3 days ago | Wait. For a security fix that affects us, the coordinator may shorten this, not the lane. |
| Source is right | Digest or checksum is the same as at the official source; release notes read | Hold, or red |
| Compatible | The table below | Hold with the condition |

**Minor steps of tools** are allowed after reading the release notes. For `0.x` tools a minor step can break things, so the review must name
what we use of the tool. **Floating tags:** a "digest" update can hide a new version. The lane opens both images and writes the real
versions into the review. Example: 951 says "digest", but it is Node 24.22.2 to 24.24.0.

| Tool | Read this fact | Rule | On 2026-12-29 |
| --- | --- | --- | --- |
| kubectl, Kubernetes modules | `kubectl version` | kubectl at most one minor away from the server | Server 1.35.5, so up to 1.36. Renovate has this limit since 1409. |
| talosctl | Talos version of the nodes | Must follow the cluster | Cluster 1.13.9, image already 1.14.2. **1.15.0 is held.** |
| omnictl | Version of the hosted Omni | Not newer than the service | Not read. Held until it is. |
| CloudNativePG plugin | Version of the operator | Not newer than the operator's minor | Operator 1.30.2. **1.31.0 is held.** |
| flux | `flux version` | Same minor as the controllers | Both 2.10.2 |
| All other tools | Release notes | No removed option that we use | No cluster limit found |
| claude-code, codex | - | **Not in this lane.** They have their own procedure (dev-env `docs/cli-model-upgrades.md`). | The lane only counts them |

**Fast tools need one more Renovate rule.** claude-code had 33 versions in 61 days, so the newest one is almost never 3 days old. A 3-day
waiting rule in Renovate offers the newest version that is old enough. It is part of draft
[1406](https://github.com/thaynes43/dev-env/pull/1406). I suggest taking only this rule out of it. It merges nothing by itself.

## 5. How a run works

1. **Read, without a model where possible:** updates, runs on main, freeze, holds, claims. Nothing ready: write the numbers and stop.
2. **Group.** All ready updates in `images/agent/Dockerfile` go into **one** common pull request, because each image build takes about 20
   minutes. The Go toolchain and the Go image go together. Everything else stays in Renovate's own pull request.
3. **Review** each update at the exact head. Write one comment with the head, what changed, the source check, what CI covers and what was
   not checked.
4. **Second reviewer for a common pull request.** The lane wrote it, so the lane cannot be its only reviewer. The coordinator, or a fresh
   subagent that gets only the diff and the sources, reviews the exact head. A new commit needs a new review. The Claude reviewer in GitHub
   is extra: it skips Renovate's pull requests.
5. **Merge one at a time** with the merge script and the exact head. Before **each** merge, do the freeze check again.
6. **Report:** what was merged, held or red, and the number before and after.

**Limits:** one run per day, 2 hours, one common pull request and two single ones, one reviewer. The replay (section 9) never needed more:
66 updates in 59 days (omnictl counted as allowed), at most 4 per day, about 47 merges after grouping. A backlog takes a few days.

**One owner per update**

| Question | Answer |
| --- | --- |
| How does the lane claim? | One comment per pull request, with a fixed first line: session, story, head, state, next look |
| How does it see another agent? | Another claim; a commit on the branch that is not from Renovate; another open pull request that changes the same line; an open story that names the update. **Any of these: leave it and report it.** |
| When does a claim end? | When the update is merged or closed, or the owning session has ended (`agent-run show`). Not by a clock. A comment is not a lock, so the coordinator starts a run only when the last one has ended. |

**Freeze.** On 2026-12-29 another agent asked for no merges until its runs on main had finished. The note was in the tracker at 22:02. Two
merges followed at 22:23 and 22:31, because the merging agent had not read it. No run was lost, but only by luck: GitHub keeps one waiting
run per group, and a new merge replaces it (dev-env `publish.yml:72`). It cancelled five CI runs and two Publish runs on main that day.

Before each merge the lane reads the real state:

- **Runs on main:** no CI or Publish run on main is waiting or running. This alone would have stopped both merges.
- **Freeze issue:** no open issue in dev-env with the title `freeze: main`. It names the owner, the commit and a condition that can be
  checked, for example "CI and Publish of `<commit>` have finished". When it is true, the freeze is over, also if nobody closed the issue.
- **Notes:** no newer request in the lane's story.

After its own merge the lane also waits for main, about 25 minutes. Three merges fit into two hours, but not more. If main is busy, the lane
reviews other updates first. If main is still busy at the end, the reviewed update waits until the next day. Agents must learn about the
freeze issue: one line in dev-env `CLAUDE.md`.

## 6. Red, held, and stop

| Red update | What the lane does | Story |
| --- | --- | --- |
| Main is red in the same job | Nothing on the update. Report main. | For the dev-env owner, if none exists |
| Flaky test: the same head was green before, or the failure has nothing to do with the update | Bring the branch up to date **once**; that starts a new run. The bot's token cannot restart a run. | A story to repair the test, at the second time. Example: 1118, repaired by 1408. |
| Real break, or it needs a code change | Write the failing job and line on the pull request. Hold. The lane does not write code. | For the dev-env owner, with the evidence, on the same day. Example: 1333 waits for controller-runtime. |

**Held updates.** The reason stands in one of two places, so nothing is held forever:

| Kind | Place | Next look |
| --- | --- | --- |
| A version we must not take yet | A rule in dev-env `.github/renovate.json5`, in the form of `.renovate/holds.json5` here: held, reason, issue, resume, recorded | The lane checks the resume condition **every day** (for example "cluster runs 1.36") |
| Everything else: major, red, unclear | The claim comment on the pull request, with reason and date | At most 30 days. After that date it counts as not handled, and the number shows it. |

**Stop and failure**

| Case | What happens |
| --- | --- |
| Stop everything, or one update | Tell the coordinator to pause, or open a `freeze: main` issue: a run stops at its next merge check. For one update: write a hold on it. |
| No model credits, or the login fails | No run. The number keeps counting, because it uses no model. |
| GitHub is away, or an answer is not complete | No merge. "Could not read" is never "ready". If the result of a merge is unknown, read the pull request before anything else. |
| Main is red after a merge | No more merges. Revert if the update is the cause. |
| Something is refused | Stop and report. Never try another identity. |

## 7. The number

**Main number: green, non-major updates that have been open for more than 7 days and have no valid hold.** The target is 0. It counts from
the day the pull request was opened. Counting from the newest version would hide a problem: pnpm (956) had eight version changes in 53 days.
The count cannot judge "compatible", so an update without a hold always counts. That is the safe side.

| Part | Proposal |
| --- | --- |
| Who counts | The shepherd job, every 4 hours, without a model. It already counts this for haynes-ops (`run-shepherd.sh:229`, ConfigMap `upgrade-orphan-report`). Not the lane itself. |
| Also shown | Open, held, hold date passed, red, major, younger than 7 days. The parts must add up to GitHub's total; if not, the count is marked as not valid. |
| Where a person sees it | The Updates dashboard, through the upgrade-exporter. It needs a metric, a panel and one more ConfigMap name in its Role (`observability/upgrade-exporter/app/rbac.yaml:19`). |
| When it warns | The number is above 0 for 3 days, or the count is older than 12 hours |
| Who gets the warning | A Prometheus warning is only visible in the UI here (`observability/prometheus-pve-exporter/app/prometheusrule.yaml:97-98`). So the health gate should send it, as it does for haynes-ops today (`ua/health-gate/app/resources/gate.sh:502-505`, at most once per week). |

## 8. Decisions

| Who | Decision | My proposal |
| --- | --- | --- |
| Coordinator | First run by hand, under its own story, with the rules of sections 4 to 6 as contract | Yes, now |
| Coordinator | Limits: 1 run, 3 merges, 2 hours per day; take the 3-day waiting rule out of 1406 | Yes |
| Coordinator | Story for the number (section 7) | Yes, before step 3 |
| Coordinator | Freeze issue, and the words "or Renovate" in the runbook line | Yes, small documentation changes |
| Coordinator and Meatball | Is the daily session timer covered by Tom's order? | I read it as yes. In doubt, ask Tom once. |
| **Tom** | Let the platform start the run (C2) | Not now. Ask after about two weeks of C1, with the results. |
| **Tom** | Give haynes-ops-bot access to dev-env (A, B, or summoned C2) | No. C1 does not need it. |
| **Tom** | Automatic merges by Renovate (1406) | Separate question. The lane works without it. In its replay it merged only 1 of 60 more. |

**Later:** other repositories with Renovate, for example hass-sandbox, haynesnetwork or cigar-journal, could use the same contract. Each
needs one required check and an entry in the merge script, which refuses every other repository today. That is not designed here.

## 9. Replay

A script replayed one run per day at 11:30 with the real history: last CI run green, offered version at least 3 days old. "First day" is the
first day the lane could have merged the update, with the version of that day. "Final version" is the first day for the version of
2026-12-29.

| PR | Update | Opened | First day (version) | Final version | The lane | By hand on 2026-12-29 |
| --- | --- | --- | --- | --- | --- | --- |
| 956 | pnpm 12.31.0 | 11-06 | 11-08 (12.18.0) | 12-28 | Common PR | Common PR 1401 |
| 1044, 1246 | Python 3.15, Postgres 19 | 11-10, 11-20 | - | - | Hold: major for us | Held |
| 1066, 1067 | Go toolchain and Go image 1.27.5 | 11-11 | 11-14 (1.27.4) | 12-12 | One common PR for the pair | Common PR 1405 |
| 1118 | gh 2.108.0 | 11-13 | 11-16 (2.104.0) | Red since 12-17 | Common PR; later red, flaky test | Test repaired (1408), then 1409 |
| 1129 | helm 4.3.3 | 11-13 | 11-16 (4.3.2) | 12-10 | Common PR | Common PR 1401 |
| 1189 | setup-envtest 0.25.3 | 11-17 | 11-18 | 11-18 | Single merge | Single merge |
| 1200 | CloudNativePG plugin 1.31.0 | 11-18 | 11-21 (1.30.2) | - | 1.30.2 yes, then hold 1.31.0 | Held |
| 1245 | restic 0.20.0 | 11-20 | 11-23 | 11-23 | Common PR | Common PR 1401 |
| 1247 | Dockerfile frontend, digest | 11-20 | 11-23 | 11-23 | Common PR; really 1.27.1 to 1.29.0 | Common PR 1401 |
| 1250 | flux 2.10.2 | 11-21 | 11-24 (2.10.1) | 12-14 | Common PR | Common PR 1401 |
| 1261 | Python 3.13, digest | 11-24 | 11-28 | 12-23 | Single merge | Single merge |
| 1270 | kubectl 1.38.0 | 11-26 | - | - | Hold: too new for the cluster; propose the limit | Limit and 1.36.8 in 1409 |
| 1278, 1279 | age 1.4.0, task 3.55.0 | 12-02 | 12-05 | 12-05 | Common PR | Common PR 1401 |
| 1281 | k8s.io/utils, digest | 12-04 | 12-07 | 12-31 | Single merge | Single merge, digest one day old |
| 1292 | golangci-lint 2.16.0 | 12-10 | 12-13 | 12-13 | Single merge | Single merge |
| 1311 | tsx 4.23.18 | 12-13 | - | 2027-01-02 | Red until 12-29, then too young | Held until 2027-01-02 |
| 1333 | Kubernetes modules 0.38 | 12-17 | - | - | Red: story, waits for controller-runtime | Held |

**Result:** the lane could have merged 15 of the 20 in some version by 2026-12-13 (1200 only if the operator fitted then). By hand they
waited until 2026-12-29.

**The list of 20 was not complete.** At 20:49 that day 34 updates were open. The list of 20 starts at 956; the 14 with lower numbers are
missing from it. All 14 are older than 7 days:

| PR | Update | State at 22:41 | First day (version) | What the lane would do |
| --- | --- | --- | --- | --- |
| **803** | distroless base image, digest | Green, run from 11-23 | 11-04 | **Candidate.** Single merge |
| **804** | @playwright/mcp 0.0.88 | Green | 11-04 (0.0.84) | **Candidate.** Common PR |
| **876** | uv 0.14.0 | Green | 11-06 (0.13.7) | **Candidate.** Common PR; `0.x`, read the notes |
| **951** | Node 24 image, digest | Green | 11-09 | **Candidate.** Common PR |
| **953** | yq 4.55.1 | Green | 11-12 (4.54.3) | **Candidate.** Common PR |
| 343 | talosctl 1.15.0 | Green | - | Hold: cluster runs 1.13.9 |
| 640 | omnictl 1.15.2 | Green | 11-06 (1.13.2), if Omni allows it | Hold until the Omni version is read |
| 698, 955 | claude-code 2.1.358, codex 0.180.0 | Green, red | - | Not this lane |
| 930 | opentofu 1.13.14 | Red | 11-09 (1.13.9) | Probably the flaky test that 1408 repaired. New run first. |
| 344 | controller-tools 0.23.0 | Red since 10-16 | - | Story for the dev-env owner |
| 280, 595 | Ubuntu 26, Node 26 | Red, green | - | Hold: major |

Renovate closed the last one, 929, at 21:54. So [OP622](https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/622) is not
finished: **five candidates are green, not major and older than 7 days, and I found no cluster limit for them.** They are the right content
for the first run. Their CI runs are all older than 7 days, so each needs a new run. Source and release notes are not checked yet.

## 10. Not proven

- **Replay:** for digests I used the day Renovate offered them as the release day. I did not check which cluster and operator versions ran
  on the earlier days, and I do not know what a reviewer would have found in the release notes.
- **Shepherd token:** it belongs to haynes-ops. Reading public dev-env with it should work, but I did not test it for the checks.
- **Merge script:** I found no merge of a Renovate pull request in dev-env with it. The first run is its test. If it refuses, the run stops
  and reports.
- **Causes:** why the list of 20 was cut, and the failing line in 930 and 1311. For 930 the flaky test is likely, not certain.
- **Model use** of a normal day (the first run must measure it), and which omnictl version fits the hosted Omni.
- **A second starter:** Meatball may start task sessions with profile `dev` (`des/frontdoor/app/callerpolicy.yaml`). Every day by itself?
