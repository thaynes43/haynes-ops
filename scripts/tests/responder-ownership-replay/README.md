# Alert responder ownership replay (OP1301)

This offline replay characterizes the checked-in responder
([respond.sh](../../../kubernetes/main/apps/upgrade-agent/alert-responder/app/resources/respond.sh))
at main commit `740cdee0d10490c0ace08ec1003a459bade3f36c` and exercises
a candidate in the held draft. It follows OP1138 comments 12234 and 12909
and OP1123 comment 12191. The recorded Lidarr Exportarr incident received
an investigate verdict at 08:20Z on December 14, 2026. Its restart count
continued rising and subsequent cycles skipped the alert. The
FluxReconciliationFailure incident for ai/open-webui also persisted
through a cooldown.

## Reproduce

Use Python 3, Bash, jq and standard Linux coreutils. Run from the
repository root with the pinned main commit in local Git history.

```sh
python3 scripts/tests/responder-ownership-replay/run.py
python3 scripts/tests/responder-ownership-replay/run.py --source working --expect candidate
python3 scripts/tests/responder-ownership-replay/run.py --expect candidate
```

The third command is expected to exit 1. It checks the candidate's
expectations against main to demonstrate that the assertions detect the
ownership gap. The first two commands exit 0 when their respective
expectations hold.

The runner executes the complete responder script, using its unmodified
bytes from the pinned Git object or working tree. Assertions check the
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
steps without sleeping for the persistence replay. The script's default
six-hour cooldown, three-incident storm threshold, one-unit-per-run
limit and page cap are used, matching the checked-in HelmRelease.
Remediation is enabled and the fake work-order ConfigMap starts empty.
The fake diagnosis returns investigate (except in the urgent handoff
check) and the fake Alertmanager serves the cycle's fixture for both
the initial poll and the post-diagnosis firing check.

## Results

The first, baseline-only commit passed 47 checks with 0 failures. The
final expanded replay passed 53 checks with 0 failures on main, and
66 checks with 0 failures on the candidate. With candidate expectations,
main passed 43 checks and failed 23, as expected.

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
| **Total** | | | **53/0** | **66/0** | **43/23** |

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

## Candidate design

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
review. Candidate deployment and any further policy change need Tom's
approval and a second-family review.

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
failures. Shell syntax and diff checks exited 0.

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
