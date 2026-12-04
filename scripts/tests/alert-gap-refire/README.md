# Story 1004 · Critical alert re-fires

`CephDaemonCrash` loses its firing state when the Ceph manager scrape fails. A
60-second `keep_firing_for` bridges the observed scrape failures for a firing
alert with the same labels. `DevEnvRescueFailed` already has a 30-minute hold.
The November resend followed a successful restoration of the alert state
after Prometheus restarted. Extending the hold would leave that outage
and resend path in place.

## Deployed rules and reproduce commands

Baseline Git SHA `b7358da8ff75466940597987c228024159bdd33b`. The live
PrometheusRule specifications matched these expressions and durations.
The cluster uses one Prometheus v3.16.0 replica, a 30-second evaluation
interval, and 10-second Ceph manager and 60-second operator scrapes.

| Alert | Rule source | Deployed expression | For | Keep firing |
| --- | --- | --- | ---: | ---: |
| CephDaemonCrash | `prometheus-ceph-rules`, group `generic`, Rook chart 1.21.3 | `ceph_health_detail{name="RECENT_CRASH"} == 1` | 60s | 0s |
| DevEnvRescueFailed | `dev-env-operator`, group `dev-env-operator.rules` | `max by (session) (dev_env_session_rescue_failed) > 0` | 1200s | 1800s |

The runner renders the chart and applies the HelmRelease's Kustomize
post-renderer, then extracts the relevant rules. The deployed Rook artifact
and the rendered chart download both reported OCI digest
`sha256:c4e1a8533f3e3a3cc355aef8cfab8ade144926d29068f9977bf90a04e3c3b1b6`.
The override uses the chart's zero-based group 12, rule 0, with a JSON Patch
test on the alert name. Checks read firing and pending state on every evaluation.
The stale scrape restart cases model series interruption while the evaluator
runs. The separate boot replay runs the actual Prometheus binary from persisted
history, with a 1-second evaluation interval to exercise startup without waiting
for the production cadence. The wrapper removes `KUBERNETES_*` and `KUBECONFIG`
from the child environment and configures zero scrape targets and zero
Alertmanager destinations. A launch check supplied inert Kubernetes
environment values to the wrapper and verified their absence and both
empty destination lists before allowing each of the two boots.

Run from the repository root with Python 3, Helm, Kustomize, yq, and the
matching public Linux amd64 release in `~/.local/bin`. `PROMTOOL` and
`PROMETHEUS` can override the binary paths. The unit harness invokes
`promtool test rules --junit=results.xml tests.yml` in a temporary directory.
The wrappers run one suite at a time with `GOMAXPROCS=2`.

| Command | Passed | Failed |
| --- | ---: | ---: |
| `python3 scripts/tests/alert-gap-refire/run.py baseline baseline` | 20 | 0 |
| `python3 scripts/tests/alert-gap-refire/run.py baseline candidate` (expected red) | 9 | 11 |
| `python3 scripts/tests/alert-gap-refire/run.py candidate candidate` | 20 | 0 |
| `python3 scripts/tests/alert-gap-refire/restart.py baseline` | 2 | 0 |
| `python3 scripts/tests/alert-gap-refire/restart.py candidate` | 2 | 0 |

`promtool --version` reported 3.16.0, revision
`e2e28adeee2c5883d000fc82aca6008cfbf7e96d`. The release checksum
verified for `prometheus-3.16.0.linux-amd64.tar.gz` was
`68727009472a2c02e1ff7f062fd5b3e637285bffc8fc2d340c76fb449d6e0f34`.
Extracted binary SHA-256 values were
`a3c953f444da51b0f1198a11e136715a522bbe003c288b7c27e5007be3780267` for
`promtool` and
`fe1fc9a01dbe3c6bd8abda3f050fc9fc85483cbea2b36c8603eef34cbbd36ff9` for
`prometheus`. [Prometheus 3.16.0 release](https://github.com/prometheus/prometheus/releases/tag/v3.16.0)

## Full chart render

For the baseline and candidate, build the Rook cluster directory with
`kustomize build`, then run `helm template` for the full pinned Rook
1.21.3 chart with the rendered HelmRelease values. Apply the HelmRelease
post-render patches to each complete chart with `kustomize build`.
The unified diff of those two outputs is 10 lines, including headers
and context, with one insertion and zero deletions. The only inserted
field is `keep_firing_for: 60s` on `CephDaemonCrash`.

## Historical replays

- **CephDaemonCrash, 2026-12-04.** The matching scrape target reported `up=0`
  at 22:18:09.858Z, 22:18:19.858Z, 22:19:39.858Z and 22:19:49.858Z.
  `RECENT_CRASH` was 1 at every present scrape. The firing and pending
  samples matched the same alert labels. The fixture projects the scrapes
  onto the evaluation grid, uses inferred stale markers for the two
  nonmatching evaluations, and warms up the already-firing condition.
  The baseline shows pending at 22:18:58.346Z and 22:19:28.346Z, then at
  22:20:28.346Z and 22:20:58.346Z, then fires at 22:21:28.346Z.
  The candidate fires continuously through both gaps. OP995 comment 11113
  recorded the ensuing Alertmanager push at 22:22:28Z. The cause of the
  failed scrapes was outside this replay. The 14-day review in OP1004 comment
  11142 measured 86 returns after a single missed evaluation and one return
  after two separate single misses. The tested one-miss behavior covers all
  87 returns on that grid.
- **DevEnvRescueFailed, 2026-11-26.** In both alert instances, the last firing
  before the restart was 17:19:13.218Z, and the first on return was
  17:24:13.218Z. Both had the same original `ActiveAt`, 2026-11-12T14:27:13Z,
  on either side of the gap. The boot fixture seeds the last firing and
  persisted state plus measured gauge samples from both replicas, shifts
  timestamps to the local boot, and checks that both labels restore their
  original active time and resume firing. OP999 comment 10942 recorded one
  Alertmanager resend at 17:25:13Z. The 2026-12-02 restart showed the same
  restoration, with firing samples absent between 16:54:13.218Z and
  17:01:43.218Z. The tracker records responder re-pages after each restart.

Prometheus restores `ActiveAt` for an alert that is active during startup.
The next transition to firing sets a new `FiredAt`, which the notifier uses
as `StartsAt`. The default minimum resend interval is 60 seconds. Prometheus
sets the alert's validity to four times the greater of that delay and the
rule interval, giving 240 seconds here. Even a renewal at the last pre-outage
evaluation on November 26 could have expired by 17:23:13.218Z. The observed
300-second gap and the resend are consistent with expiry followed by a
renewed firing group. Alertmanager's internal flush and deduplication
history for this group is unverified. An evaluator that is down cannot
renew alert validity, regardless of the rule hold.
[Prometheus restoration](https://github.com/prometheus/prometheus/blob/v3.16.0/rules/group.go)
[Alert lifecycle](https://github.com/prometheus/prometheus/blob/v3.16.0/rules/alerting.go)
[Notifier timestamps](https://github.com/prometheus/prometheus/blob/v3.16.0/rules/manager.go)
[Resend default](https://github.com/prometheus/prometheus/blob/v3.16.0/cmd/prometheus/main.go)

## Matched cases

Counts are firing episodes per alert label set, including the initial
episode. The notification columns describe additional Alertmanager activity
around the transition for an alert already paged. They use the configured
60-second initial group wait, 600-second group interval, 12-hour repeat,
grouping by alertname and job, and resolved notifications. In synthetic
cases the group flush and deduplication determine whether Alertmanager sends
a resolve or another firing notification. Scheduled reminders are outside
these counts. Reported sends are sender evidence.

| Case | Firing episodes today → candidate | Notifications today | Notifications with candidate |
| --- | ---: | --- | --- |
| CephDaemonCrash, one or two consecutive missed evaluations (30s or 60s to the return) | 2 → 1 each | Up to 1 extra firing and 1 resolve | 0 gap-induced |
| CephDaemonCrash, three consecutive missed evaluations (90s to the return) | 2 → 2 | Up to 1 extra firing and 1 resolve | Still possible after the hold expires |
| **Fixed.** CephDaemonCrash re-fires across the observed scrape gaps, 2026-12-04 replay | 2 → 1 | 1 extra Alertmanager firing send observed | Continuous firing removes the gap-induced transition that could send again |
| **Blind spot.** A new Ceph crash record arrives while RECENT_CRASH stays 1 | 1 → 1 | The flag carries no crash identity. The rule cannot see the new record | The new record is still invisible to the rule |
| Distinct new critical alert, DevEnvRescueFailed, first becomes due during the Ceph gap | 1 → 1 | Firing at 1200s and eligible for its own group wait | Same |
| CephDaemonCrash, fresh onset and fresh onset after full resolve | 2 → 2 | Initial firing eligibility after 60s each time, eligible for 1 resolve on recovery | Same initial firing eligibility, resolve eligibility 60s later |
| **Tradeoff.** CephDaemonCrash truly clears, then returns with the same labels at 30s or 60s after the first clear evaluation | 2 → 1 each | Up to 1 new firing page and 1 resolve | The original episode stays firing through a return within 60s, inclusive. The second episode gets no page of its own |
| CephDaemonCrash, real clearance followed by same-label recurrence at 90s | 2 → 2 | Up to 1 extra firing and 1 resolve | A new firing episode after the usual 60s `for`. Alertmanager must observe the resolve for the same labels to page again on the transition |
| DevEnvRescueFailed, 60s or 1260s gap, or 180s stale scrape restart | 1 → 1 each | 0 gap-induced | 0 gap-induced |
| DevEnvRescueFailed, 1860s gap | 2 → 2 | Up to 1 extra firing and 1 resolve | Same |
| DevEnvRescueFailed, fresh onset and fresh onset after full resolve | 2 → 2 | Initial firing eligibility after 1200s each time, eligible for 1 resolve 1800s after clearance | Same |
| **Outside the fix.** DevEnvRescueFailed resend after Prometheus restarts, 2026-11-26 replay | 2 → 2 sampled firing segments each for 2 restored alerts | 1 extra Alertmanager firing send reported | Restart resend remains possible. The evaluator cannot renew the alert while it is down |
| CephDaemonCrash, telemetry stays absent | 1 → 1 | Resolve eligibility on the first nonmatching evaluation | Resolve eligibility 60s later |
| DevEnvRescueFailed, telemetry stays absent | 1 → 1 | Resolve eligibility 1800s after the first nonmatching evaluation | Same |

The hold starts at the first nonmatching evaluation (0s on this clock). On
the 30s grid, one miss returns at 30s and two misses return at 60s. Both
bridge the gap. Two misses is the longest bridged gap because a match at the
60s expiry tick keeps the episode firing. Three misses is the first gap that
breaks firing because the 60s tick still has no match. The return at 90s
starts the usual 60s `for` and fires at 150s.

A real same-label return at 30s or at the 60s expiry tick shares the original
episode. At 90s, the first grid tick outside the hold, it starts a new one.
These times are measured between evaluations that first see clearance and
return. The health bit has no per-crash identity, so an added record while
it stays 1 is invisible in both rulesets. The regression uses a fixture
counter to mark the arrival while keeping the actual rule input constant.
The distinct critical alert test checks firing state and severity. Delivery
timings are inferred from routing and deduplication behavior.

A distinct new critical alert or a fresh Ceph alert in a new group gains 0s
of first-page delay. An existing group still uses its normal 600s flush
interval. A same-label recurrence within 60s of the first clear evaluation
gets no separate firing transition and can lose its own page altogether,
with no finite added delay for that page. An unchanged firing set may send
a scheduled reminder for the original episode.

A sustained clear adds 60s to rule resolution. At the same Alertmanager
group phase, the hold can miss one flush, adding up to 600s to resolve
notification eligibility. The total from the first clear evaluation is
up to 660s before delivery retries or outages. A clearance bridged by the
hold can produce no resolve.

## Sustained telemetry loss

- **CephDaemonCrash.** `PrometheusJobMissing` covers a missing
  `rook-ceph-mgr` target in 30 seconds. `TargetDown` is a warning for
  sustained scrape failures above its target-failure threshold. There is no
  dedicated coverage for the loss of only `RECENT_CRASH` while the target
  scrape is healthy. The healthy-target fixture demonstrates that gap.
- **DevEnvRescueFailed.** `DevEnvOperatorMetricsAbsent` fires after 900
  seconds if every replica loses `dev_env_sessions`. A single rescue
  series can disappear while operator session metrics stay present. There
  is no specific alert for that loss, and the primary rule clears after
  1800 seconds of nonmatching evaluations.

## Delivery status

The 60-second candidate is for independent review in a held draft.
Installation and production acceptance are pending.
