# Alert responder ownership replay (OP1301)

This offline replay characterizes the checked-in responder
([respond.sh](../../../kubernetes/main/apps/upgrade-agent/alert-responder/app/resources/respond.sh))
at main commit `740cdee0d10490c0ace08ec1003a459bade3f36c`.
It follows OP1138 comments 12234 and 12909 and OP1123 comment 12191.
The recorded Lidarr Exportarr incident received an investigate verdict at
08:20Z on December 14, 2026. Its restart count continued rising and subsequent
cycles skipped the alert. The FluxReconciliationFailure incident for
ai/open-webui also persisted through a cooldown.

## Reproduce

Use Python 3, Bash, jq and standard Linux coreutils. Run from the
repository root with the pinned main commit in local Git history.

```sh
python3 scripts/tests/responder-ownership-replay/run.py
```

The runner extracts the complete script from the pinned Git object and
executes its unmodified bytes. Use `--source working` to execute the
working-tree script with the same baseline expectations. Assertions check
the actual persisted ConfigMap data, diagnosis and page call counts, and
skip decisions. Each case starts with fresh state and all invocations
within a case share that state's file. The runner exits nonzero on a
failed assertion or unexpected fake invocation.

The child environment is built from scratch. No KUBECONFIG, KUBERNETES_*
variables or inherited credentials reach the responder. A temporary child
home protects the caller's checkout from the responder's clone cleanup.
PATH consists solely of local fakes and a short allowlist of computation
tools. The harness verifies that Bash resolves kubectl to the fake and
that every cycle calls it. There is no real kubectl, curl, git, Claude or
nested Bash on that PATH. Unexpected calls fail and are counted even
when the responder ignores the command's exit code. The operator API
reach is disabled and the remediation entry point is a fixture. The
fake pager counts calls without keeping form values. No network service
is needed.

The clock starts on December 14, 2026 at 08:20Z and advances in ten-minute
steps without sleeping. The script's default six-hour cooldown,
three-incident storm threshold, one-unit-per-run limit and page cap are
used, matching the checked-in HelmRelease. Remediation is enabled and
the fake work-order ConfigMap starts empty. The fake diagnosis always
returns investigate and the fake Alertmanager serves the cycle's
fixture for both the initial poll and the post-diagnosis firing check.

## Main results

The replay passed 47 checks with 0 failures. Page counts below are
**responder follow-ups**. Alertmanager's own notifications are outside
the replay.

| Case | Current behavior | Passed | Failed |
| --- | --- | ---: | ---: |
| 1. Unresolved investigate | OOMKilled media/lidarr-5b899b4856-cnvdh exportarr. One diagnosis and page, zero orders. Initial claim, namespace cooldown and hourly page counter persist. No owner or next-check entry. All 30 later cycles skip the incident. | 9 | 0 |
| 2. Same-container refire | A quiet cycle observes resolution. Same fingerprint and a new start time yield a new incident key. The cooldown skips it with zero additional diagnoses or pages. No attachment or claim for that key. | 7 | 0 |
| 3. Distinct workload | OOMKilled media/sonarr-abcde sonarr shares the namespace cooldown. No independent diagnosis, page or claim. | 7 | 0 |
| 4. Storm | Three synthetic FluxReconciliationFailure victims across namespaces collapse to one diagnosis and page. All three incident keys are claimed. A late fourth victim in ai is skipped by the alertname-wide cooldown. | 9 | 0 |
| 5. State unreadable | Forbidden read and malformed JSON response each result in zero diagnoses, pages, orders or writes. | 6 | 0 |
| 6. Claim write fails | Both the existing-state replace and absent-state create fail closed. Zero diagnoses, pages, orders or durable state changes. | 9 | 0 |
| **Total** | | **47** | **0** |

Case 1 holds fingerprint and start time constant for 31 invocations from
08:20Z through 13:20Z, inclusive. The synthetic cumulative Exportarr
restart count grows from 2 to 37, approximately seven per hour. Only
the initial count reaches the diagnosis. The responder polls
Alertmanager each cycle, performs one post-diagnosis firing check, and
never diagnoses the persistent condition again during the window.
Its durable incident and cooldown entries each contain only
`alertname`, `attempted` and `first_seen`. The page counter contains
`count` and `first_seen`. The work-order ConfigMap stays empty.
Case 2 isolates the effect of a new start time. Case 3 isolates the
namespace-wide suppression of a different workload using a synthetic
second incident. This reproduces the suppression mechanism described in
OP1138, without claiming that a second workload was missed in production.

## Interpretation and limits

The storm fixture models shared Ceph dependency failures at the exact
threshold. It exercises the grouping, claiming and late-joiner
suppression. The real diagnosis would have to establish shared causality.

The main results support a workload-specific cooldown and a durable,
bounded investigate follow-up. A held draft is for review only.
The replay does not exercise real Prometheus rule evaluation, actual
Alertmanager routing or notification delivery, real diagnoses or their
verdict quality, the metered fallback and spend cap, urgent handoff or
the remediation watchdog's stale-order escalation, concurrent
ConfigMap writers or Kubernetes resource-version conflicts. Cooldown
expiry, TTL pruning and real workload rollouts are also untested.
No production access, installation or acceptance has been exercised.
