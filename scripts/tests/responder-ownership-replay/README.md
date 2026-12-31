# Alert responder ownership replay (OP1301)

This offline replay characterizes the checked-in responder
([respond.sh](../../../kubernetes/main/apps/upgrade-agent/alert-responder/app/resources/respond.sh))
at main commit `df7cff4b8aca80dc96ca1b4a0d06020731e2654a` and exercises
a candidate in the held draft. It follows OP1138 comments 12234 and 12909
and OP1123 comment 12191. The recorded Lidarr Exportarr incident received
an investigate verdict at 08:20Z on December 14, 2026. Its restart count
continued rising and subsequent cycles skipped the alert. The
FluxReconciliationFailure incident for ai/open-webui also persisted
through a cooldown.

## Reproduce

Use Python 3, Bash, jq and standard Linux coreutils. Run from the
repository root with the pinned main and candidate commits in local
Git history.

```sh
python3 scripts/tests/responder-ownership-replay/run.py
python3 scripts/tests/responder-ownership-replay/run.py --source candidate --expect candidate
python3 scripts/tests/responder-ownership-replay/run.py --expect candidate
python3 scripts/tests/responder-ownership-replay/run.py --source working --expect corrected
python3 scripts/tests/responder-ownership-replay/run.py --expect corrected
python3 scripts/tests/responder-ownership-replay/run.py --source candidate --expect corrected
```

`--source` picks the script. `baseline`, the default, is respond.sh at
main commit `df7cff4b`. `candidate` is the first held candidate, pinned
at commit `fb18e111` (OP1301). `working` is the working tree, which
holds the corrected candidate since OP1546. Before OP1546 the working
tree held the first candidate, and the second command read
`--source working --expect candidate`. That command now checks the
first candidate's expectations against the corrected script and exits
1, as it should: the corrected script does not do what the first
candidate did. On 2026-12-28 it gave 56/11. Case 10 aborts there: in
the first candidate's 24-cycle urgent fork the corrected script files
an order at 12:50:03, and the 13:00:03 cycle reaches the stale-order
watchdog, which the replay does not fake.

The first, second and fourth commands exit 0 when their expectations
hold. The third, fifth and sixth exit 1 on purpose. The third shows
that the candidate's assertions detect the ownership gap on main. The
fifth and sixth show that the corrected contract
([below](#corrected-expectation-set-op1546)) detects the gaps in main
and in the first candidate. No CI workflow runs this replay; keep the
red modes out of required checks.

The runner executes the complete responder script, using its unmodified
bytes from a pinned Git object or the working tree. Assertions check the
actual persisted ConfigMap data, fake diagnosis and page call counts,
and skip decisions. Each case starts with fresh state and all
invocations within a case share that state's file. The runner exits
nonzero on a failed assertion or unexpected fake invocation.

The child environment is built from scratch. No KUBECONFIG, KUBERNETES_*
variables or inherited credentials reach the responder. A temporary
child home protects the caller's checkout from the responder's clone
cleanup. PATH consists solely of local fakes and a short allowlist of
computation tools. The harness verifies that Bash resolves kubectl to
the fake and that every cycle calls it. There is no real kubectl, curl,
git, Claude or nested Bash on that PATH. Unexpected calls fail and are
counted even when the responder ignores the command's exit code. The
operator API reach is disabled and the remediation entry point is a
fixture. The fake pager counts calls without keeping form values. The
matched suites were also run with synthetic KUBECONFIG and
KUBERNETES_* variables deliberately set in the parent environment. No
network service is needed.

The clock starts on December 14, 2026 at 08:20Z and advances in ten-minute
steps without sleeping for the persistence replay. Case 10 uses its own
clock, described below. The script's default
six-hour cooldown, three-incident storm threshold, one-unit-per-run
limit and page cap are used, matching the checked-in HelmRelease.
Remediation is enabled and the fake work-order ConfigMap starts empty.
The fake diagnosis returns investigate (except in the urgent handoff
check) and the fake Alertmanager serves the cycle's fixture for both
the initial poll and the post-diagnosis firing check.

## Results

The first, baseline-only commit passed 47 checks with 0 failures. The
expanded replay with cases 1 to 9 passed 53 checks with 0 failures on
main, and 66 checks with 0 failures on the candidate. With candidate
expectations, main passed 43 checks and failed 23, as expected.

With case 10 added (OP1541), the replay passes 68 checks with 0
failures on main and 82 checks with 0 failures on the candidate. With
candidate expectations, main passes 49 checks and fails 33, as
expected; cases 1 to 9 keep their earlier counts.

Since OP1546 the candidate column comes from `--source candidate
--expect candidate`, the first candidate pinned at `fb18e111`. Its
counts are unchanged.

Page counts below cover **responder follow-ups**. Alertmanager's own
notifications are outside the replay.

| Case | Current main behavior | Held candidate behavior | Main pass/fail | Candidate pass/fail | Main with candidate expectations pass/fail |
| --- | --- | --- | ---: | ---: | ---: |
| 1. Unresolved investigate | OOMKilled media/lidarr-5b899b4856-cnvdh exportarr. One diagnosis and page, zero orders. Incident claim, namespace cooldown and hourly page counter persist. No owner or next-check entry. All 30 later cycles skip. | Durable responder-owned receipt with due time 09:20Z. Two diagnoses, one page, zero orders. Exactly one re-read at the sixth later cycle; 29 other cycles skip. Re-read attempt durably consumed. | 9/0 | 11/0 | 4/7 |
| 2. Same-container refire | A quiet cycle observes resolution. Same fingerprint, new start time. Cooldown skips the new incident. No attachment, diagnosis or page. | The new incident attaches to the same receipt without an immediate diagnosis or extra page. The pending re-read moves to one hour after the refire is observed. A later refire does not replenish the consumed attempt. | 7/0 | 11/0 | 7/4 |
| 3. Distinct workload | OOMKilled media/sonarr-abcde sonarr shares the namespace cooldown and is skipped. No independent diagnosis, page or claim. | Sonarr is diagnosed and paged independently; its receipt and next check are separate. A third fixture for the Lidarr app container in the original pod also gets its own receipt. | 7/0 | 9/0 | 3/6 |
| 4. Storm | Three synthetic FluxReconciliationFailure victims across namespaces get one diagnosis and page. All three incident keys claimed. A late fourth victim in ai is skipped by the alertname-wide cooldown. | Same result, including at the one-hour follow-up boundary. | 9/0 | 9/0 | 9/0 |
| 5. State unreadable | Forbidden read and malformed JSON response each yield zero diagnoses, pages, orders or writes. | Same fail-closed result. | 6/0 | 6/0 | 6/0 |
| 6. Claim write fails | Both existing-state replace and absent-state create fail closed. Zero diagnoses, pages, orders or durable state changes. | Same. A failed re-read claim also prevents diagnosis; a later successful claim consumes the attempt once. | 9/0 | 11/0 | 9/2 |
| 7. Legacy cooldown | Existing namespace cooldown suppresses a refire until its six-hour boundary. | Same compatibility window for pre-change state. | 3/0 | 3/0 | 3/0 |
| 8. Urgent re-read | No re-read during cooldown. | The scripted urgent verdict on the re-read takes the existing remediation handoff branch, for one fake order and one initial page. | — | 3/0 | 1/2 |
| 9. Distinct Flux objects | Two synthetic Kustomizations with the same name, different exported namespaces and a common exporter namespace share a cooldown. Only the first is claimed. | Both object namespaces receive separate receipts, diagnoses and pages. | 3/0 | 3/0 | 1/2 |
| 10. ImageGen new failure (2026-12-25) | One diagnosis and page at 10:40:03. The 12:49:51 firing is skipped on the namespace cooldown at all 23 cycles from 12:50:03 to 16:30:03, with no owner or next-check record. The 16:40:03 cycle, exactly six hours after the cooldown began, diagnoses and pages it. | The 11:24:53 refire moves the re-read from 11:40:03 to 12:30:03, where it is spent on that refire, with no page. The 12:49:51 firing attaches to the spent receipt and gets no diagnosis, page or order at any of 25 cycles to 16:50:03, also after the cooldown ends. An urgent verdict changes nothing. | 15/0 | 16/0 | 6/10 |
| **Total** | | | **68/0** | **82/0** | **49/33** |

Case 1 holds fingerprint and start time constant for 31 invocations from
08:20Z through 13:20Z, inclusive. The synthetic cumulative Exportarr
restart count grows from 2 to 37, approximately seven per hour. On main
only the initial count reaches the diagnosis. The responder polls
Alertmanager each cycle and performs one post-diagnosis firing check.
Its durable incident and cooldown entries each contain only
`alertname`, `attempted` and `first_seen`. The page counter contains
`count` and `first_seen`. The work-order ConfigMap stays empty. In the
candidate the re-read sees the count of 9 at 09:20Z.

Case 2 isolates the effect of a new start time. Case 3 isolates the
namespace-wide suppression of a different workload using a synthetic
second incident. This reproduces the suppression mechanism described in
OP1138, without claiming that a second workload was missed in production.
The storm fixture models shared Ceph dependency failures at the exact
threshold. It exercises grouping, claiming and late-joiner suppression.
The real diagnosis would have to establish shared causality.

### Case 10: ImageGenQueueStuck, 2026-12-25 (OP1541)

Case 10 replays the timeline of the ImageGenQueueStuck incident of
December 25, 2026. All times are UTC.

| Time | Event |
| --- | --- |
| 10:39:42 | Alert promoted to critical (firing A, starts 10:39:42). |
| 10:40:03 | Responder cycle claims A. The claim's `first_seen` is 10:40:03; the log line reads 10:40:04. Diagnosis returns `ACTION: investigate`; one follow-up page. |
| 11:24:53 | Re-raised critical (firing B): new start time, same fingerprint. |
| 12:43:51 | De-escalated to warning; the critical alert leaves the responder's scope. |
| 12:49:51 | Critical again (firing C): the real new failure, a pod stuck in termination with the service down. It needed an owner. |
| 16:40:03 | The six-hour cooldown that began at 10:40:03 ends. |

The replay runs 38 cycles from 10:40:03 to 16:50:03, exactly ten
minutes apart at the same seconds offset. A is active through the
11:20:03 cycle, B from 11:30:03 to 12:40:03, and C from 12:50:03 to the
end. No cycle falls in the six-minute warning interval, so the
responder sees B replaced by C between two cycles. The case asserts
this and serves no warning fixture. The fake diagnosis returns
investigate unless a variant says otherwise.

**Assumed labels.** The real label set was not captured. The fixture
uses `alertname=ImageGenQueueStuck`, `severity=critical`,
`namespace=ai` and `service=image-generation`, a fixed fingerprint
`00000000000000a1` for all three critical firings, and a summary
annotation. The alert comes from AppDaemon and Home Assistant about the
image generation queue. It carries no `pod`, `container`, `deployment`,
`statefulset`, `daemonset` or `cronjob` label of the failing workload.
The candidate therefore keys its cooldown on the fingerprint. Main
keys it on `cool.ImageGenQueueStuck.ai`. Neither result depends on the
namespace value as long as it stays constant across firings.

Main behavior:

- One diagnosis and one page before 16:40:03, for A only.
- B is skipped on the namespace cooldown at all 8 cycles from 11:30:03
  to 12:40:03.
- C is skipped on the cooldown at all 23 cycles from 12:50:03 to
  16:30:03. The state holds only A's claim, the namespace cooldown and
  the page counter: no owner, no next check, and no claim for B or C.
- The 16:40:03 cycle lands exactly six hours after `first_seen`. The
  cooldown test is strict (`first_seen > now - 6h`), so the cooldown has
  expired. That cycle claims C, diagnoses it and pages. The 16:50:03
  cycle skips C as already handled. C waited 3 h 50 min for its first
  diagnosis.
- Boundary: the result hangs on one second of Job start delay. In a
  fork from the 16:30:03 state, a 16:40:02 run still skips C on the
  cooldown, and the first diagnosis and page move to 16:50:03.
- With urgent verdicts from 12:50:03, the 16:40:03 diagnosis hands C off
  as one fake remediation order instead of paging.

Candidate behavior:

- 10:40:03: one diagnosis and page; a receipt (owner
  `alert-responder`) schedules the re-read for 11:40:03.
- (a) The re-read does **not** run at 11:40:03. The 11:30:03 cycle sees
  B, attaches it to the receipt and moves the unspent re-read to one
  hour after that cycle, 12:30:03. Cycles from 11:40:03 to 12:20:03
  skip B as already handled. At 12:30:03 B is still firing and gets the
  one re-read. The fake returns investigate again, so no page is sent
  and the attempt is spent.
- (b) C is **still unowned**. At 12:50:03 it attaches to the spent
  receipt. The receipt names C as its current incident, but the
  re-read is spent and its next check (12:30:03) is already past, so
  nothing is scheduled. C gets no diagnosis, page or order at any of
  the 25 cycles from 12:50:03 to 16:50:03. The attachment wrote a claim
  for C, so after the cooldown ends at 16:40:03 C is skipped as
  already handled. Main, which never claimed C, diagnoses it at
  16:40:03. The candidate does not. A 16:40:02 boundary run changes
  nothing. Read from the script, not replayed: C stays skipped while
  it fires, and 24 hours after its start (`RESPONDER_MAX_AGE_HOURS`) it
  leaves the responder's scope. Only a new start time makes a new
  incident.
- (c) With urgent verdicts from 12:50:03 through 16:40:03, nothing
  changes. No diagnosis runs for C, so its verdict is never asked. The
  run stops at 16:40:03 because a later cycle would reach the stale
  order watchdog, which the replay does not fake. An urgent verdict on
  the 12:30:03 re-read of B would follow case 8's handoff path; this
  case does not replay it.

This is a gap the candidate does **not** close. It makes the outcome
worse than main for a real new failure behind an investigate receipt.
One re-read is spent on the earlier refire, and the attachment claim
removes the post-cooldown diagnosis that main still gives.

## Corrected expectation set (OP1546)

`--expect corrected` describes what a corrected candidate must do. The
set itself changes nothing in respond.sh; the script that meets it is
described [below](#corrected-candidate-op1546). The `baseline` and
`candidate` sets and their counts are unchanged. The set replaces cases 1 and 2, adds a
corrected branch to case 10, keeps the candidate's expectations for
cases 3 to 9, and adds cases 11 to 15. Each assertion's label starts
with the rule it encodes. A failed check prints a short bracketed
detail of clock times and counts.

### Contract

The constants are in `run.py`. `NEW_START_CAP` is 3 and `REREAD_CAP`
is 3. The cooldown window is the existing six hours, counted from the
workload's first diagnosis. Later diagnoses do not restart it.

- **A1, new problem.** A firing with a new start time for a workload is
  a new problem. It is diagnosed at the first cycle that sees it, even
  when a receipt or workload cooldown exists for an earlier firing. At
  most `NEW_START_CAP` such diagnoses happen per workload per window,
  after the first diagnosis. A storm cooldown still suppresses it, and
  so does a legacy namespace cooldown from pre-change state (case 7).
- **A2, attach never suppresses.** Recording an undiagnosed incident on
  a receipt must not write a top-level incident claim. `state_has`
  reads any top-level incident key as handled, in main too. Such an
  incident is diagnosed at the first cycle after the window ends.
- **A3, ownership continues.** Each diagnosed start time that stays
  investigate and keeps firing gets one re-read an hour later, at most
  `REREAD_CAP` per workload per window. After every firing cycle the
  receipt has either a pending check for the incident now firing
  (`reread_attempted` "0" and an epoch `next_check`) or a `terminal`
  reason: `reread-spent` (this start time's re-read is used),
  `reread-cap` or `new-start-cap`.
- **A4, underivable identity.** An alert with no workload identity is
  handled as main handles it: diagnosed at once, with main's
  `cool.<alertname>.<namespace>` cooldown, never skipped with "could
  not derive workload identity".
- **A5, revert safety.** After a switch to the script at main on the
  same state, main does not fail closed. It decides as it would on its
  own kind of entries. It costs exactly one extra diagnosis and page.
  Its TTL prune removes the new entries after 168 hours.
- **A6, no regressions.** Storm collapse (case 4), fail-closed state
  reads and claim writes (5, 6), the legacy cooldown (7), the distinct
  workload (3), the urgent re-read (8) and distinct Flux objects (9)
  keep the candidate's expectations. A receipt may carry more fields
  and a newer schema version.
- **A7, storm threshold.** Only incidents outside an open workload
  window count toward the storm threshold. New starts inside that
  window remain eligible for a singleton diagnosis below the
  threshold. A storm of three first-time incidents gets one
  diagnosis and the alertname-wide cooldown.

### Flap or new problem

The responder sees only Alertmanager's active alerts, once per
ten-minute cycle. The fixtures show the work order's premise reversed.
Case 2's refire follows a cycle that saw no alert. Case 10's C follows
no such cycle: B was active at 12:40:03 and C at 12:50:03. That is the
same picture as B replacing A between 11:20:03 and 11:30:03. The
fingerprint and labels are also equal. A rule of "absent for at least
one cycle" would call case 2 new and C a flap, and C would stay
undiagnosed. Only the gap between the last sighting and the new start
differs: 4 min 50 s for B and 9 min 48 s for C. That gap mostly
measures where the cycle fell, not how long the alert was gone.

The corrected set therefore treats every new start time as a new
problem, as the work order prefers when unsure. Two caps bound it. The
caps are separate because one shared cap of 3 would let flap B spend
two of them in case 10 and cost C its re-read. The consequences are:

- Case 2: the 08:35Z refire and the 09:50Z third start are each
  diagnosed and paged at once and re-read an hour later. That makes
  five diagnoses and three pages; the candidate has two and one.
- Case 10: B is also diagnosed and paged at 11:30:03, then re-read at
  12:30:03. C is diagnosed and paged at 12:50:03, or handed off as one
  order on an urgent verdict, and re-read at 13:50:03. That makes five
  diagnoses and three pages.
- A container that flaps all day gets at most one plus three new-start
  diagnoses and three re-reads per six hours. That is up to four pages
  per window from this path, under the global three-per-hour cap.

Case 1's fixture never changes its start time, so it still gets
exactly one re-read. The real `OOMKilled` rule has no `for` or
`keep_firing_for`. It fires while the container restarted in the last
ten minutes after an OOM kill. A gap of more than ten minutes between
restarts resolves it, and the next kill fires a new start time. The
recorded Lidarr incident's start times were not captured.

### New cases

- **11. Flap caps.** One container fires five times in one window
  (A, then S1 to S4, each after a quiet cycle). A, S1 and S2 get their
  re-reads. S3 is diagnosed, but `reread-cap` blocks its re-read. S4
  is the fourth new start and records `new-start-cap`. It has no
  top-level claim and is diagnosed at 14:20Z, the first cycle after
  the window.
- **12. Underivable identity.** No alert input makes the candidate's
  `workload_cool_key` jq fail. Missing, null, numeric, object and NUL
  labels or fingerprints all derive a key; only a failed tool reaches
  the skip branch. The case uses two fixtures. The closest reachable
  input has no namespace, no workload label and an empty fingerprint.
  A fault seam on the second fixture swaps in a `jq` that refuses only
  the identity program, marked by `["fingerprint", .fingerprint]`; a
  corrected script that renames that program must update the seam.
  That describes the first candidate. In the corrected script an alert
  with no workload label and an empty or missing fingerprint has no
  identity, so the closest input takes the fallback directly. The
  corrected identity program keeps the marker, and the seam is unchanged.
- **13. Revert to main.** Phase 1 runs the source script: A at 08:20Z,
  then S1 to S4 one cycle after a quiet cycle each, so a corrected
  script reaches `new-start-cap` on S4. Phase 2 switches the same
  state file to the script at main and continues: S4 at 10:00Z and
  10:10Z, quiet, S5 at 10:30Z. It then runs one cycle at 08:20Z + 167 h
  and one at 08:20Z + 174 h. A reference fork runs phase 2 on only the
  main-shaped entries. A counterfactual runs the whole timeline on main.
- **14. Storm interaction.** A synthetic FluxReconciliationFailure
  is diagnosed at 08:20Z and goes quiet at 08:30Z. At 08:40Z a new
  start for the same workload and two other first-time incidents
  are firing in media. The two first-time incidents clear before
  the later arrivals. The pinned main script skips all three at
  08:40Z on the namespace cooldown and diagnoses two later incidents
  in different namespaces at 08:50Z and 09:00Z. The corrected script
  at `ba0e5ed6` instead forms a storm at 08:40Z and skips both late
  incidents. The case uses the default one-unit limit, compares
  diagnosis times to a separate replay of main, and checks the new
  start's singleton diagnosis and re-read receipt at 08:40Z.
- **15. First-time storm.** Three first-time FluxReconciliationFailure
  incidents at 08:20Z get one storm diagnosis and one page, with all
  three claims and the alertname-wide cooldown. A fourth incident
  at 08:30Z is skipped. The case compares both cycles with main.

### Revert finding

For a script that meets the contract, main never sees the workload
cooldown. It diagnoses and pages the undiagnosed S4 once, at 10:00Z.
Main's own namespace cooldown then suppresses S5, as it would have.
That is the one extra page on revert. A pending re-read is dropped
silently, because main has no re-reads. Main reads receipts only in its
TTL prune. The prune keeps them at 167 hours and removes them at
174 hours. `STATE_TTL_HOURS` is 168 and is not set in the HelmRelease.

The current candidate also does not fail closed, and main prunes its
entries. But its attachment claim makes main treat S4 as handled, so
main never diagnoses S4 while it fires. The extra page moves to S5 at
10:30Z. Case 13's two decision checks fail on that.

### Corrected counts

The first two columns were run on 2026-12-28 with respond.sh at the
held candidate (`fb18e111`). Both are red on purpose, and neither run
aborted a case. Each failure against the candidate is an A1 to A5 assertion, and
its bracketed detail shows the cause. C is diagnosed "never". The
identity skip is logged. Spent receipts have no terminal reason.
Attachment claims exist before any diagnosis. The three earlier modes
still give 68/0, 82/0 and 49/33, and the handoff suite gives 108/0.

| Case | Candidate, corrected expectations | Main, corrected expectations | Corrected script, corrected expectations |
| --- | ---: | ---: | ---: |
| 1. Unresolved investigate | 8/2 (A3) | 4/6 | 10/0 |
| 2. Same-container refire | 5/6 (A1, A2, A3) | 5/6 | 11/0 |
| 3. Distinct workload | 9/0 | 3/6 | 9/0 |
| 4. Storm | 9/0 | 9/0 | 9/0 |
| 5. State unreadable | 6/0 | 6/0 | 6/0 |
| 6. Claim write fails | 11/0 | 9/2 | 11/0 |
| 7. Legacy cooldown | 3/0 | 3/0 | 3/0 |
| 8. Urgent re-read | 3/0 | 1/2 | 3/0 |
| 9. Distinct Flux objects | 3/0 | 1/2 | 3/0 |
| 10. ImageGen new failure | 7/8 (A1, A2, A3) | 7/8 | 15/0 |
| 11. Flap caps | 2/9 (A1, A2, A3) | 5/6 | 11/0 |
| 12. Underivable identity | 3/4 (A4) | 6/1 (seam precondition only) | 7/0 |
| 13. Revert to main | 5/2 (A5 decisions) | 4/3 (no receipt to revert from) | 7/0 |
| **Cases 1 to 13 total** | **74/31** | **63/42** | **105/0** |

The first column now comes from `--source candidate --expect corrected`
and the last from `--source working --expect corrected` (OP1546). No
assertion was changed to make the corrected script pass.

Main passes the A2 behaviour in case 11, because it never claims S4
and diagnoses it at 14:20Z. It passes A4 except the seam precondition,
because main has no identity program.

## Corrected candidate (OP1546)

The corrected script at `ba0e5ed6` passes cases 1 to 13. Cases 14
and 15 cover its storm interaction separately. The ownership
changes are:

- A new start time for a workload is a new problem. It is diagnosed at
  the first cycle that sees it. The workload's own cooldown entry no
  longer suppresses it. Only the alertname-wide storm cooldown and an
  active `cool.<alertname>.<namespace>` cooldown still skip a new
  incident. Main writes that key, and so does the fallback below. Case 7
  is unchanged.
- The workload's cooldown entry is now a window. It opens at the
  workload's first diagnosis and lasts `COOLDOWN_HOURS` (6). Later
  diagnoses in the window do not move it. In the window at most
  `NEW_START_CAP` (3) new starts are diagnosed. A further start is
  recorded on the receipt as `terminal: new-start-cap` and gets no
  incident claim. The first cycle after the window diagnoses it as a
  fresh first diagnosis.
- Each diagnosed start, first or new, that returns `ACTION:
  investigate` and still fires gets one re-read `REREAD_DELAY_SECONDS`
  (3600) later. At most `REREAD_CAP` (3) re-reads run per window. When
  they are used up, the new start's receipt records `terminal:
  reread-cap` instead of a due time. Claiming a re-read spends it and
  records `terminal: reread-spent` in the same write. A failed write
  changes nothing; a successful one leaves the receipt terminal, never
  in between. As before, a re-read that still says
  investigate sends no page, and an urgent one takes the urgent handoff.
- No incident claim is written except the claim before a diagnosis, as
  on main. The first candidate's attachment claim is gone.
- An alert with no workload identity is handled as main handles it: the
  `cool.<alertname>.<namespace>` cooldown, no receipt and no re-read.
  It has no identity when the identity program fails, or when it has no
  workload or Flux object label and an empty or missing fingerprint.
  The first candidate's "could not derive workload identity" skip is
  gone.
- A durable claim precedes every diagnosis and re-read. Unreadable
  state and failed claim writes fail closed. The six-hour storm and
  legacy namespace cooldowns still apply. The responder uses its
  existing spend guard, per-run limit, page cap, page type and text,
  external calls, and the urgent handoff with its
  `alertname@namespace` order signature.

The named variables sit beside `COOLDOWN_HOURS`. None is set in the
HelmRelease.

| Variable | Override | Default |
| --- | --- | ---: |
| `NEW_START_CAP` | `RESPONDER_NEW_START_CAP` | 3 |
| `REREAD_CAP` | `RESPONDER_REREAD_CAP` | 3 |
| `REREAD_DELAY_SECONDS` | `RESPONDER_REREAD_DELAY_SECONDS` | 3600 |

`RECEIPT_SCHEMA` is the fixed string `haynes.responder-investigate/v2`.
The receipt is the value of `cool.<alertname>.workload.<digest>`. Every
field is a string.

| Field | Meaning |
| --- | --- |
| `alertname`, `attempted`, `first_seen` | Main's claim fields. `first_seen` anchors the window. |
| `schema`, `owner` | `haynes.responder-investigate/v2`, `alert-responder`. |
| `initial_incident` | The first incident given a receipt in this window. |
| `incident` | The start the receipt speaks for: the last diagnosed start, or a capped one. |
| `next_check` | Epoch due time of `incident`'s re-read. Absent when a cap is recorded. |
| `reread_attempted`, `reread_at` | `"1"` and the epoch once `incident`'s re-read is claimed. |
| `new_starts`, `rereads` | New starts diagnosed after the first, and re-reads claimed, in this window. |
| `terminal` | Absent while a re-read is pending; otherwise `reread-spent`, `reread-cap` or `new-start-cap`. |

A re-read is due only when `terminal` is absent, `incident` is the
firing incident, `reread_attempted` is `"0"` and `next_check` has
passed. The v1 receipts of the first candidate are not read as
receipts; that candidate was never deployed. A workload entry without
receipt fields still opens the window and counts new starts. That
happens when the first diagnosis said none or urgent, or the alert
resolved during it. Recording a capped start on such an entry adds
`schema` and `owner`, so the reason is readable there too.

**Revert cost.** Main reads incident claims, alertname@namespace and
storm cooldowns and page counters. The corrected script writes those
exactly as main does, and claims only incidents it diagnoses. Main
reads a workload entry only in its TTL prune, which keeps it for 168
hours after `first_seen`. After a revert, main has no namespace
cooldown for a workload the corrected script handled. It diagnoses and
pages the next unclaimed incident for that alertname@namespace, at most
once, and then cools as usual. A capped start is such an incident. A
pending re-read is dropped. Case 13 shows exactly one extra diagnosis
and page, for S4 at 10:00Z, and no other difference from main.

## First candidate design (fb18e111)

This section describes the first held candidate, which
`--source candidate` replays. The corrected candidate above replaces
its refire attachment, its identity skip and its single re-read budget.

The candidate stores the cooldown on the alert name and a digest of the
namespace, object and container identity. It uses explicit controller or
Flux kind/name and exported namespace labels when present, exact
pod/container for container alerts without controller labels, and
fingerprint for other alerts. It
does not guess a workload from a pod-name prefix. The existing
alertname-wide storm key continues to apply. Old namespace cooldowns
remain effective until their original expiry because the old entries
lack workload identity. Existing incident claims contain neither the
diagnosis verdict nor workload identity, so they cannot acquire a
follow-up receipt automatically.

For a still-firing singleton with ACTION investigate, the workload
cooldown entry is extended with a schema, owner (`alert-responder`),
initial and current incident keys, next-check UTC epoch, and re-read
attempt flag. Six nominal ten-minute intervals (one elapsed hour) are
the initial review delay. The normal per-run cap applies, with new
storms and singletons ahead of scheduled re-reads. A re-read requires
the current incident to be active and the attempt to be durably
claimed first. The receipt retains the original cooldown timestamp and
records the consumed attempt time. The recorded next-check time then
describes the completed scheduling decision.

For a refire inside an active workload cooldown, the candidate attaches
the new incident claim to the initial receipt. If the re-read remains
unspent, its due time moves to one hour after that episode is observed.
The original six-hour cooldown and one-attempt budget remain in force.
Storms keep the existing single-diagnosis behavior; they receive no
individual persistence schedule. A second investigate verdict on a
re-read sends no duplicate follow-up. A changed urgent verdict uses the
existing urgent handoff and fallback paging path.

The urgent remediation order signature itself remains alertname and
namespace. The independent investigation receipts in case 3 do not
alter the remediation lane's order-deduplication scope.

The owner field represents the responder's bounded responsibility to
re-read the incident. It gives the investigation a durable receipt but
does not assign a workload repair owner or create a tracker item. A
still-investigate result after the one re-read needs human ownership
or a separately approved policy for further follow-up. A missing
active incident receives no diagnosis at its due time; the receipt can
still be used by an eligible refire. Expiry and TTL retain the existing
state lifecycle.

## Limits and recommendation

The replay supports the scoped cooldown and bounded follow-up for
review. Case 10 shows a gap the first candidate leaves open: a new
failure that refires behind a spent investigate receipt is never
diagnosed, even after the cooldown. The corrected candidate closes it
in the replay: C is diagnosed and paged at 12:50:03, its first cycle,
and re-read at 13:50:03. The price is more diagnoses. A container that
flaps all day gets up to four diagnoses and three re-reads per six
hours, and up to four pages from this path, under the page cap.
Deployment of either candidate and any further policy change need
Tom's approval and a second-family review.

The existing offline handoff regression suite also ran against the
candidate.

```sh
env -u RESP python3 scripts/upgrade-agent/test_responder_claim.py
bash -n kubernetes/main/apps/upgrade-agent/alert-responder/app/resources/respond.sh
git diff --check
```

Its initial run passed 107 checks and failed 1 because the new receipt
time validator matched an existing text-based mutation intended for
the urgent-handoff validator. Naming the receipt validator distinctly
restored that mutation's target. The rerun passed 108 checks with 0
failures. Shell syntax and diff checks exited 0. After the branch merged
main and gained case 10, the suite again passed 108 checks with 0
failures, and both checks exited 0.

With the corrected candidate (OP1546) the suite again passed 108
checks with 0 failures, with no change to test_responder_claim.py. The
corrected script adds no text that any of its mutations matches before
the handoff branch. `bash -n` and `git diff --check` exited 0.
shellcheck was not installed in the session pod and did not run.

Untested areas include production Prometheus rule evaluation, actual
Alertmanager routing and notification delivery, real diagnosis quality
and urgent classification, metered fallback and spend caps, real
remediation order execution/deduplication and stale-order escalation,
concurrent ConfigMap writers and Kubernetes resource-version
conflicts, TTL pruning, actual workload rollouts, and recovery from
a failed receipt write after a successful initial claim. A change in
Alertmanager response during diagnosis, two distinct urgent workloads
sharing an order signature, and a quiet cycle exactly at the due time
are also untested. The simulated
urgent re-read checks the responder's handoff branch with a fake
remediation command. The fake does not test real order execution.
Source and offline test evidence are available. Installation and
acceptance are pending.

Paths of the corrected candidate that the replay does not cover:

- Only one unit runs per run, singles newest first. A new start can
  take that slot ahead of another workload's first incident and delay
  it by a cycle. Main would have skipped the new start on its namespace
  cooldown.
- If the schedule write after a diagnosis fails, the receipt still
  describes the previous start, and the new start gets no re-read. The
  first candidate has the same gap for a first diagnosis.
- Two alerts with one workload identity firing at once share a receipt.
  The later diagnosis takes it over, and the earlier start's pending
  re-read is dropped.
- After a none or urgent verdict on a new start, the receipt stays as
  the previous start left it: pending for a start that no longer fires,
  or terminal.
- The fallback `cool.<alertname>.<namespace>` entry of an alert with no
  identity also skips identity-bearing alerts of that alertname in that
  namespace for six hours, as on main.
- A failed jq in the new-start cap check counts as capped: the start is
  skipped, failing closed like an unreadable state.
- The environment overrides are not validated, like the existing ones.
