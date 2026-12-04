# Story 1004 · CephDaemonCrash scrape gaps

The candidate for `CephDaemonCrash` uses
`last_over_time(ceph_health_detail{name="RECENT_CRASH"}[60s]) == 1`
with the existing 60s `for`. The range can preserve the current alert
episode through a short scrape gap. An explicit 0 clears it on the first
evaluation that sees the 0, so a real recurrence can start its own episode.

## Range and timing

The live `rook-ceph-mgr` ServiceMonitor scrapes every 10s. Prometheus
reports a 30s evaluation interval for `CephDaemonCrash` and
`DevEnvRescueFailed`. The December 4 replay had scrapes around
22:17:59.858Z and rule evaluations at 22:17:58.346Z and 22:18:28.346Z.
On that phase, a three-scrape interval between evaluations can contain an
early or late first failure. A 60s range bridges one missed evaluation in
both fixtures. At the second miss, the last good sample is about 68.5s old
in the early case and 48.5s old in the late case, so only the late case
stays firing. At the third miss the late sample is about 78.5s old.
Prometheus excludes samples exactly at the left edge of the range.
[Prometheus range vector selectors](https://prometheus.io/docs/prometheus/latest/querying/basics/#range-vector-selectors)

The range equals the 60s `for`, so a single positive reading expires
before it can fire the alert on its own. In the regression fixture, the
only 1 arrives at t=29s, pending starts at t=30s, and scrapes fail from
t=39s until a 0 arrives at t=99s. At t=90s the 1 is 61s old. A 70s
range would still see it and fire at that evaluation.

The missing-sample offsets below start at the first evaluation with a
stale input. Real-clear offsets start at the first evaluation that sees
0. Each return needs 60s of pending time if the prior episode ended.
The table describes rule state. A new episode with the same labels is
eligible for a fresh page if Alertmanager observes and records the
resolve before the return. The existing group cadence and deduplication
still govern delivery.

| Case | Baseline | Hold-60 (PR 5177) | 60s expression |
| --- | --- | --- | --- |
| One missed evaluation, returns at +30s | Clears at +0s. Fires again at +90s | One episode | One episode |
| Two consecutive misses, returns at +60s | Clears at +0s. Fires again at +120s | One episode | Early phase clears at +30s and fires again at +120s. Late phase stays at one episode |
| Three consecutive misses, returns at +90s | Clears at +0s. Fires again at +150s | Clears at +60s. Fires again at +150s | Early phase clears at +30s and late phase at +60s. Both fire again at +150s |
| One miss at +60s during initial pending, returns at +90s | Restarts the timer. Fires at +150s from onset | Restarts the timer. Fires at +150s from onset | Timer continues. Fires at +60s from onset using the last 1 |
| 2026-12-04 replay, same crash flag across two separate single misses | Two episodes | One episode | One episode |
| Fresh onset and fresh onset after full recovery | Fires 60s after each onset | Fires 60s after each onset | Fires 60s after each onset |
| Explicit 0, same-label return at +30s | Two episodes. Fires again at +90s | One episode | Two episodes. Fires again at +90s |
| Explicit 0, same-label return at +60s | Two episodes. Fires again at +120s | One episode | Two episodes. Fires again at +120s |
| Explicit 0, same-label return at +90s | Two episodes. Fires again at +150s | Two episodes. Fires again at +150s | Two episodes. Fires again at +150s |
| Recovery with a sustained explicit 0 | Clears at +0s | Clears at +60s | Clears at +0s |
| Series vanishes while firing, with or without its target | Clears at the first stale evaluation | Clears 60s after the first stale evaluation | Clears at the first evaluation at least 60s after the last 1. That is +30s in the early fixture and +60s in the late fixture |
| Distinct critical `DevEnvRescueFailed` becomes due during the Ceph gap | Fires at 1200s | Fires at 1200s | Fires at 1200s |
| New crash record while `RECENT_CRASH` stays 1 | One episode. The flag carries no crash identity | One episode. New record unseen | One episode. New record unseen |
| `DevEnvRescueFailed` 60s or 1260s gap, or 180s stale scrape restart | One episode per case | One episode per case | One episode per case |
| `DevEnvRescueFailed` 1860s gap | Two episodes | Two episodes | Two episodes |
| `DevEnvRescueFailed` initial onset and onset after recovery | Fires after 1200s and clears 1800s after recovery | Same timing | Same timing |
| `DevEnvRescueFailed` metrics vanish, with or without accompanying operator metrics | Clears after 1800s | Clears after 1800s | Clears after 1800s |
| `DevEnvRescueFailed` 2026-11-26 Prometheus restart | Both alerts restore their original active time. 300s firing-sample gap permits resend | Same restart exposure | Same restart exposure |

The December 4 Ceph replay uses the observed 30s evaluation grid and
reconstructs the 10s scrapes to the nearest second. Scrape failures
occurred at 22:18:09.858Z, 22:18:19.858Z, 22:19:39.858Z and 22:19:49.858Z.
The fixture infers stale markers at the first failure of each pair. The
baseline returns to firing at 22:21:28.346Z. OP995 comment 11113 records
a later Alertmanager send at 22:22:28Z. Both candidates preserve one
continuous firing episode through the known gaps.

A successful scrape that exports 0 clears the condition at the next
evaluation. The check in the Ceph recovery runbook
at lines 129–131 still holds on the first rule evaluation after that
scrape, with 0s added delay versus baseline. A single 10s scrape alone
cannot guarantee that the 30s evaluation has run.

The expression fixes the replayed Ceph re-fire and preserves a separate
rule episode after an observed clear. A new crash while the flag is
already set is still unseen. A real clear and a new crash both hidden
inside one scrape outage shorter than the 60s range count as one episode
when the previous 1 remains in range. `DevEnvRescueFailed` restart resend
remains possible. In the November boot replay, the 300s firing-sample
gap exceeds the deployed 240s alert validity because the evaluator
cannot renew alerts while down.
The fixture checks restoration, without exercising notification delivery.
[Prometheus restoration](https://github.com/prometheus/prometheus/blob/v3.16.0/rules/group.go)
[Notifier timestamps](https://github.com/prometheus/prometheus/blob/v3.16.0/rules/manager.go)

## Reproduce

Use Python 3, Helm, Kustomize, yq and the public Prometheus 3.16.0
binaries. The runners default to `~/.local/bin` and accept `PROMTOOL`
and `PROMETHEUS` overrides. Run from the repository root with the draft's
Git history available. The baseline is pinned at
`b7358da8ff75466940597987c228024159bdd33b` and hold-60 at
`9b17b82645a889e5ac22816b8631bf8715a15c99`. Rule tests
extract the rules from the pinned Rook 1.21.3 chart with HelmRelease
post-render patches and from the operator PrometheusRule. The restart
wrapper removes `KUBERNETES_*` and `KUBECONFIG` from the child environment.
It runs local Prometheus with zero scrape targets and zero Alertmanager
destinations. Both runners cap Prometheus tools at two workers.
CI does not run these tests.

```sh
python3 scripts/tests/alert-gap-refire/run.py baseline baseline
python3 scripts/tests/alert-gap-refire/run.py hold-60 hold-60
python3 scripts/tests/alert-gap-refire/run.py candidate candidate
python3 scripts/tests/alert-gap-refire/run.py baseline candidate
python3 scripts/tests/alert-gap-refire/restart.py baseline
python3 scripts/tests/alert-gap-refire/restart.py hold-60
python3 scripts/tests/alert-gap-refire/restart.py candidate
python3 scripts/tests/alert-gap-refire/render.py
```

The matched rule suites each passed 24 cases with 0 failures. The
baseline with candidate expectations is the expected-red run, with 12
passes and 12 failures. Each boot replay passed 2 cases with 0 failures.
The render proof passed all 3 checks.

The render command builds the baseline and working-tree Kustomizations,
uses the same digest-checked chart archive for both full Helm renders,
and applies each HelmRelease's patches. The unified diff has 11 lines
including context and headers, with one deletion and one insertion, both
for the expression of `CephDaemonCrash`. Replacing the chart expression
ties the patch to the upstream rule and its current expression. The two
JSON Patch tests enforce that dependency. An upstream chart change that
moves the rule, renames it, or changes its expression stops the Rook
HelmRelease upgrade with an error until the patch is updated. Renaming
the alert or changing its expression upstream caused exit 1 with zero
rendered bytes in each temporary render.
