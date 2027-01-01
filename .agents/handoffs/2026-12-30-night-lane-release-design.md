# Design: release a held night lane through git

Written on 2026-12-30 for [OP1604](https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/1604), **built on 2026-12-31**
(PR 5681). **It exists in dry run only; a live run writes no release.** Section 11 names what was built differently from sections 1 to 10,
which stay as they were designed; only the words in section 8 are the built ones. The steps for a session are in the
[runbook](../runbooks/upgrade-night-lane.md#what-releases-the-lane). Line numbers are those of `2dc16bd41`. Files without a path are in
`kubernetes/main/apps/upgrade-agent/shepherd/app/resources/`. **(ran)** = I ran the lane's own modules on made-up histories, or read the
live system. The rest I only read.

## 1. Recommendation

**One small file in git, `night-release.json`, names one held merge. The lane reads it, checks the app again by itself, and writes the
`resolved` event. From the next run it may merge again.** A session writes the file, a second agent reviews it, the session merges it. Tom does
nothing. The lane stays the only writer of its history. Nobody gets new access.

**Best argument against it:** it has never been needed (the live history holds one merge of the lane, and it is `done`; ran), and the last
word is an agent's. A fault that the lane's facts do not show, such as lost data, would pass. My answer: without it, one unclear merge stops
the live lane, and the only way back is a hand edit by Tom that can break the history.

## 2. What it settles (a)

The gate is `pilotHistoryRefusal` (`upgrade-history.mjs` 326-362).

| State of the lane's merge | Settled here? |
| --- | --- |
| `escalated`, every class: `cannot-tell-which-change`, `replaced`, `revert-time-box`, `revert-pr-closed`, `revert-write-denied`, and those of `recovery-failed` | **Yes, always `resolved` to `done`** (ran, six cases: held before, open after) |
| `reverted`, `needed`, `closed`, a cleared drill | No. To `reverted` or `closed`, the lane stays held (ran). Out of `reverted`, the format allows only a person (`upgrade-states.v1.json` 170). |
| `merge_unknown`, or a pilot slot still `reserved` | No. That is a fact to read from the PR, not a decision. |

**A gap this must close.** After an escalated revert, someone may take the update back by hand. If the item then goes to `done`, the lane
forgets that the version was bad and may pick it again (ran). So when main no longer names the update, and the class is not `replaced`, the event
gets the class `taken-back`, and one new line in `track()` (228) keeps the version blocked (ran in a scratch copy).

## 3. The ways compared (b)

| | **1. File in git** | 2. Comment or label on the PR | 3. One-shot Job | 4. Documented hand edit |
| --- | --- | --- | --- | --- |
| Cost | about 200 lines and tests | about the same | more: a second writer, and the lane counts an unknown Job as one that may merge (`night-merge.mjs` 1015) | text only, but only Tom can do it |
| Forged | same route as the lane's own code, so no new power; the app check still applies | any session can write or edit it, with no diff or review | as 1 | no check |
| Stale | refused: time, attempt, state or age | same, but the text can change later | runs again if Flux recreates it | not noticed |
| Repeated | refused: already `done` | same | same, if it checks | the history no longer replays |
| Mistyped | nothing written, the log says why | same | failed Job | **one bad line stops the lane** |
| Half applied | one ConfigMap, replaced as a whole | not possible | Job there, script not | possible |

## 4. The decision (c)

```json
{ "schema": "haynes.upgrade-release/v1",
  "release": { "item": "renovate-pr:<24 hex>", "pr": 9001, "merge_commit": "<40 hex>", "attempt": 1,
    "class": "replaced", "escalated_at": "2027-01-04T06:45:00.000Z",
    "runs": [{ "name": "ghcr.io/example/app", "version": "1.2.0" }],
    "reason": "a later update replaced it; the app is healthy", "evidence": "https://<tracker note>" } }
```

It ships as `"release": null`. One entry is enough: the first held merge stops all later ones.

- **Only one merge fits.** The first six fields must equal the history. The time is the item's `observed_at`, which survives rotation (ran).
  From and to are not fields: always `escalated` to `done`.
- **Used once.** Afterwards the state is `done`, and a later escalation has another time. An old entry only gives a log line.
- **Expires** 7 days after its commit reached main. That is no field, so nobody can set it too far. The real limit is the facts, read at use.
- **The item moved on:** refused, nothing written, and the log names its state now.
- **Little typing.** Each run logs a filled-in entry for the held item. The session adds `runs`, `reason` and `evidence`.

## 5. Who may decide (d)

A session (`hand`), for an `escalated` item; the format allows that today. The lane proves who it was: it reads the newest commit on main that
changed the file, checks that the mounted copy has the same git blob hash (ran: works for three live files), and reads who merged its PR.
`actorOf` (`upgrade-history.mjs` 105) makes `hand` or `person` of the login. The lane's own login, Renovate and unknown bots are refused.

**Left out: releasing a remembered version.** Only a person may, and today that cannot be proved: the lane reads no approval, and a
record written by an agent is not consent (OP547 note 6922, OP556). It waits for the dev-env approval framework.

## 6. Evidence, and the lane's own check (e)

| The session proves, in its tracker note | The lane reads again (`night-verify.mjs` 337-859) |
| --- | --- |
| Why it escalated, and the version main names now | the file is the merged one, and the item fits |
| The app runs that version | `factImage` passes for exactly `runs` |
| Flux applied main, the release and rollout are complete | `factApplied` (with the decision's own commit), `factHelmReleases`, `factRollout`, `factPods` |
| The app answers, no critical alert, no open revert PR | `factAppCheck`, `factAlerts`, the revert PR |

**Every fact must be `pass` or `not-applicable`, and `factImage` must be `pass`.** Otherwise nothing is written and the next run reads again.
The file cannot excuse a failing fact. The event goes through `planHistory` and `historyPhase` as they are (ran: accepted for the six cases).
The gate uses the history from the start of a run (`run-night.mjs` 1314), so the same run never merges, and a release in the night of the merge
allows no second merge that night (ran).

**It is also written in dry run.** Nothing can merge there. If only live mode wrote it, the morning message would keep asking for it.

## 7. How the file is guarded (f)

- **Night lane:** never merges it. The path is `EXCLUDED` (`upgrade-rules.json` 33), and only PRs by Renovate count (ran for four authors).
- **Renovate:** none of its file patterns here reads this JSON.
- **Shepherd:** its own PR fails the required `Diff Scope` check. If it merged another PR, the lane refuses the file.

No new exclusion is needed; one test keeps it so. **The weak point:** the required checks do not judge the content, the selftests are advisory,
and the GitHub rules I could read force no review. A session can merge its own PR. So the runbook asks for a second agent's review, named in the PR, and a green
`Upgrade Agent Selftests`, which will check the file's form.

## 8. Words (g)

| Where | Text |
| --- | --- |
| Morning message | `lane held; needs release file` (today `resolve to done`, `night-summary.mjs` 329), or `release refused`, or `release waits` |
| Log, refused | `release: PR 9001 REFUSED: the file says attempt 1, the history has 2; nothing written` |
| Log, not yet | `release: PR 9001 NOT YET: app-check: unreadable (...); nothing written; read again next run, until <time>` |
| Log, bad file | `release: FILE UNREADABLE: <why>; nothing written` |
| Log, done | `release: PR 9001 written: done, by hand through PR 9100; it no longer holds the lane from the next run` |
| Runbook, "What releases the lane" | five steps: copy the logged entry, check the app, write the note, reviewed PR, read the next run's log |

## 9. Tests, rollback, size (h)

| Suite (exists) | Must work | Must be refused |
| --- | --- | --- |
| `lane-history-selftest.mjs` | each class: event legal, gate open; `taken-back` blocks the version, also after rotation | each of the six fields wrong; moved on; used twice; `reverted` item; unknown field; bad JSON |
| `lane-verify-selftest.mjs` | healthy on the new, the old and a later version | each fact failing, waiting, unreadable; another version than `runs`; revert PR open |
| `lane-night-dryrun-selftest.mjs` | file, event, open gate over two runs, in both modes | merged by the lane's login; mounted copy differs; over 7 days; write conflict; no `--write-state` |
| `lane-summary-selftest.mjs` | the three texts; no line once released | |

**Rollback:** set `release` to `null`, or revert the PR. Written events stay legal. But code without the `taken-back` line forgets that memory, so
keep the line or first hold the version in `.renovate/holds.json5`.

**Size (estimate):** 200 lines of code, 220 of tests, 50 of text; 12 to 13 files, one new module. The scripts' ConfigMap has 134 KB left (ran).

## 10. The `closed` gap (i) and open questions (j)

A `closed` item is dropped once its events rotate out, and the gate then opens with no decision (ran). **Leave it.** This design never writes
`closed`. Keeping such items is one line, but then nothing could ever release them. It belongs to the later work in section 5.

**Questions for Tom: none.** The format and the story's note 16020 already let a session settle an escalated item. One thing to tidy before the
build: the story's constraint field still says "No release without a person's decision on record", which contradicts that note.

## 11. As built: the differences

The code is `night-release.mjs` (new), one question at the end of `verifyPhase`, one line in `track()`, one condition in `planHistory` and
the wiring in `run-night.mjs`.

| Designed | Built | Why |
| --- | --- | --- |
| Written in dry run and in live | **Dry run only.** A live run checks the file and says that it writes nothing. No rule or variable changes that. | The story's note 16028: no way to change a live lane before Tom says yes. |
| `not-applicable` is enough for the app check | An app without its own check waits, unless the file says `"app_check": "none"`. Then the log line and the event say that the lane did not check that the app answers. | "Not checked" is not a pass (OP1601), and a silent release would hide it. A plain refusal would hold the lane for good. The reviewer sees the field in the diff. |
| The seven facts | Two more: the pods are Ready for 600 seconds, and no three other apps fail together (OP1605). | A verdict needs two reads 10 minutes apart. This is one read. |
| Nothing said about CronJobs | Each CronJob of the image names the version in `runs`, and its newest finished Job of that version, made after the held merge, succeeded. Failed, suspended, unreadable and not yet run all hold the release. `"app_check": "none"` does not excuse it. | From the review: a healthy Deployment hid a CronJob that failed three times. The rarest active CronJob runs weekly, so a run comes inside the 7 days. Counting from the held merge keeps an old success of the old version from passing after a revert. |
| The facts as the verifier reads them | Nothing counts as "broken before the merge", and a failure seen once does not pass. | The verifier asks who is to blame. A release asks if the app is well. |
| Mounted copy differs from main: refused | It waits. | Flux needs some minutes to bring the file, so the next run can be right. |
| `planHistory` unchanged | One condition: a revert by hand that merged before the decision is not recorded after the event. | Otherwise the freed item would become `reverted_unverified` in the same run or the next, and hold the lane again. |
| The event has the time of the run | `at` is when the decision was merged, `recorded_at` is the time of the run. A revert merged between the two is recorded, except for `taken-back`. The lane's own revert pull request, merged after the decision, refuses the file, with the same exception. | From the review: Flux may not have applied that revert when the lane read the app. Its version would have been forgotten. |
| `taken-back` for every class but `replaced` | One rule for every class. Not newer than the update: `taken-back`. Newer: the file must say `replaced`, and nothing is remembered. Digests have no order: the old one is `taken-back`, any other needs `replaced`. Never for a drill. | Who replaced a version by a later one did not judge it. The reviewer sees the word in the diff. |
| `class` is the history's class | The file may also say `replaced`, but only when the app runs another version than the update's. | Otherwise nobody could follow the rule above for a merge that escalated for another reason. |
| `runs` takes any version | For an update of a digest it takes only a digest. | The image fact accepts every digest under a tag. |
| Nothing said about the other kinds of item | The file takes all three: `renovate-pr`, `image-pin` (an update of a digest) and `own-image` (an update inside one of our own images). For the last one the facts are those of the build that main pins, found by the verifier's own search for the pin. The versions inside the image are the word of the file, and the event says so. | From the second look: the lane logged an entry for such a merge and then refused it. |
| One version is one text | `18.7` and `18.7.0` are one version. Nothing else was loosened: `1.2.0-ls5` and `1.2.0-ls6` stay different. | From the second look: #4872 and #5002 list one image with both, and a healthy version would have been marked as bad. |
| Nothing said about tags without an order | The refusal says that the order is not readable, and that `replaced` is right only after a later merge. | From the second look: the old text advised `replaced` even when the app ran an older version. The bad version would have been forgotten. |
| Nothing said about a pause | A paused lane reads and writes nothing of this. | A pause stops all other writes too. |
| `class` always known | It is `unknown` once rotation has dropped the event that escalated the merge. The logged entry says so. | The item itself does not keep the class. |

**Left as it is.** An app that was removed from git cannot be released, and neither can one of our own images that no automatic pin brings to the
cluster (`"cluster_effect": "none"`). Both stay held, which is the safe side. An update that lists one name with two really different versions
(#4378, #5355) does not fit the file, because `runs` has one version for each name: the lane refuses it, or counts a healthy version as taken
back. For a merge that changes two of our own images the lane follows the first pin it finds, as in its verdicts. An open revert pull request
holds the release only when the lane recorded it, not when somebody opened it by hand. After a chart update no Jobs of its CronJobs are read, as
in the lane's verdicts; the log line and the event say so. In a group update one package that went back marks the whole update as taken back,
and no event of the history can clear that mark.

**Size.** The scripts' ConfigMap grows by 22,890 bytes, to 968,472 of the 1,048,576 it can hold. That includes four small repairs of
[OP1631](https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/1631), which are their own commit.
