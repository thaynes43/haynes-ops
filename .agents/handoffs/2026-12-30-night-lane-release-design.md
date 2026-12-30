# Design: release a held night lane through git

Written on 2026-12-30 for [OP1604](https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/1604). **A design only: no code,
switch or history was changed.** Line numbers are those of branch `agent/op1600-verifier` at `2dc16bd41` (PR 5679, still open; the build
waits for it). Files without a path are in `kubernetes/main/apps/upgrade-agent/shepherd/app/resources/`. **(ran)** = I ran the lane's own
modules on made-up histories, or read the live system. The rest I only read.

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
| Log, not yet | `release: PR 9001 NOT YET: app-check: unreadable (...); read again next run, until <time>` |
| Log, bad file | `release: FILE UNREADABLE: <why>; nothing written; the rest of the run goes on` |
| Log, done | `release: PR 9001 written: done, by hand through PR 9100; the lane may merge from the next run` |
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
