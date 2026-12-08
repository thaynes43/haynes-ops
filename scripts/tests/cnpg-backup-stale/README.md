# Story 1086 · CNPGBackupStale nightly replay

`CNPGBackupStale` compares `time() - max by (job) (cnpg_collector_last_available_backup_timestamp{namespace="database"})` to 100,800 seconds (28 hours), using strict `>`. It evaluates every 30 seconds, with critical severity and a baseline `for: 1h`. The per-job maximum selects the newest backup timestamp when other instances report zero.

## What happened on the 14 nights

The `postgres` and `postgres-pgvecto` ScheduledBackups both use `@daily`. Kubernetes shows 14 of 14 completed Backup objects for each cluster created at 05:00 UTC from November 25 through December 8. For `postgres16`, all 14 stored completion timestamps read 00:01 UTC, before their own objects were created. The December 8 `postgres16-pgvecto` Cluster status carries an explicit UTC−05:00 offset and its backup reports 05:02:04 UTC. The affected cluster's five-hour discrepancy is consistent with a missing time-zone offset. The wall-clock completion time and the source of the discrepancy remain unverified.

For December 8, the previous exported timestamp was December 7 at 00:01:44 UTC. It reached age 28 hours at 04:01:44 UTC, so the rule went pending at 04:01:48.609 UTC. It fired one hour later at 05:01:48.609 UTC and was still firing at 05:02:18.609 UTC. The first scrape with the new timestamp (00:01:46 UTC) arrived at 05:02:27.956 UTC. The next evaluation, at 05:02:48.609 UTC, cleared the alert. The same evaluation times held for 14 of 14 nights. `postgres16-pgvecto` had zero observed firings in the same window.

The fixture records the last two reported backup timestamps and first scrape carrying the new value for each night. These are first observations at the one-minute scrape cadence. The timestamp-to-scrape difference includes the timestamp discrepancy.

| Seconds from | Min | Median | Max |
| --- | ---: | ---: | ---: |
| New reported backup timestamp to first new scrape | 18041.243 | 18051.456 | 18065.955 |
| 05:00 UTC schedule to first new scrape | 147.955 | 147.956 | 149.243 |
| Original firing evaluation to first new scrape | 39.346 | 39.347 | 40.634 |
| Original firing evaluation to clear evaluation | 60 | 60 | 60 |

`for: 1h30m` leaves 29 minutes between the latest observed clear evaluation and the first possible firing evaluation. The expression still identifies a reported backup as stale once it is over 28 hours old.

## Replay results

| Scenario | Baseline `1h` | Candidate `1h30m` |
| --- | --- | --- |
| December 8 normal backup | Fires at 05:01:48.609 UTC and clears at 05:02:48.609 UTC | Goes pending at 04:01:48.609 UTC and clears before firing |
| All 14 recorded nights at the observed offset | 14 of 14 fire | 0 of 14 fire |
| Normal backup 5 minutes later than the latest observed night | Fires at 05:01:48.609 UTC and clears at 05:07:48.609 UTC | Clears before firing at 05:07:48.609 UTC |
| Normal backup 15 minutes later | Fires at 05:01:48.609 UTC and clears at 05:17:48.609 UTC | Clears before firing at 05:17:48.609 UTC |
| Normal backup 25 minutes later | Fires at 05:01:48.609 UTC and clears at 05:27:48.609 UTC | Clears before firing at 05:27:48.609 UTC |
| All backup series absent | No pending or firing alert. A firing alert clears on the first evaluation after stale markers | Same |
| Rendered CNPG app | Five other rule definitions | All five byte-identical |

The late-backup cases move the completion and its first scrape by the same amount. The +5m, +15m and +25m replays cover December 8, the most recent night, and December 3, whose first scrape with the new timestamp had the latest time of day at 05:02:29.243 UTC. Both nights have the results shown above.

With the candidate, a new sample visible at the 05:31:48.609 UTC evaluation clears pending. Relative to the latest first scrape, the alert first fires if that scrape is more than **29m19.366s** late. The replay stays silent at +29m19s and fires at +29m20s, then clears at 05:32:18.609 UTC.

A fresh Alertmanager group would first be eligible to page around 05:32:48.609 UTC. That is **30m19.366s** after the latest first scrape. The +30m19s replay clears on the evaluation at the estimated page time, so notification timing could race the resolve. The +30m20s replay is still firing at the estimated page time and clears at 05:33:18.609 UTC.

## Reported timestamp offset and missed backups

The offset tests keep the 05:00 UTC schedule, scrape times, and evaluation phase. The 5 h case uses the recorded timestamps. The 4 h and 0 h cases advance both reported backup timestamps by 1 h and 5 h respectively, keeping the residual 41–66 seconds from the reported timestamp to its first appearance in a scrape. Each offset replays all 14 normal nights and a December 8 backup that never completes while the previous timestamp keeps reporting.

| Reported clock offset | Normal nights firing, baseline → candidate | Missed backup fires, baseline → candidate (UTC) | Estimated missed-backup page, baseline → candidate (UTC) | Candidate page after 05:00 UTC due time |
| --- | --- | --- | --- | --- |
| 5 h (observed) | 14 of 14 → 0 of 14 | 05:01:48.609 → 05:31:48.609 | 05:02:48.609 → 05:32:48.609 | 32m49s |
| 4 h (modeled) | 0 of 14 → 0 of 14 | 06:01:48.609 → 06:31:48.609 | 06:02:48.609 → 06:32:48.609 | 1h32m49s |
| 0 h (modeled) | 0 of 14 → 0 of 14 | 10:01:48.609 → 10:31:48.609 | 10:02:48.609 → 10:32:48.609 | 5h32m49s |

The candidate adds exactly 30 minutes to firing and to the estimated page in each offset case. At the observed offset, the estimated page goes from 2m49s to 32m49s after the missed backup was due. The estimates add the critical route's one-minute group wait to first firing, assuming a fresh Alertmanager group and immediate receipt, before notification transport. When the collector stops reporting every backup series, the expression returns an empty vector and both versions lose coverage.

**Open question.** What causes the roughly five-hour reported timestamp discrepancy, and does it change with the US Eastern clock or an upstream correction? The replay models steady offsets and leaves the timestamp source as it is.

## Reproduce

Use Python 3.11+, yq v4, Kustomize, and promtool 3.16.0, the deployed Prometheus version at measurement. Set `PROMTOOL` to the binary path if needed. Run from the repo root with the pinned baseline commit available locally. The runner removes `KUBERNETES_*` and `KUBECONFIG` from child environments and caps Go tools at two workers. Promtool checks pending and firing on every 30-second evaluation. The one-second input grid rounds each scrape time up relative to the original evaluation phase, preserving which evaluation first sees the new timestamp. The render command builds both app Kustomizations and compares their bytes.

| Command | Passed | Failed |
| --- | ---: | ---: |
| `python3 scripts/tests/cnpg-backup-stale/run.py baseline` | 57 | 0 |
| `python3 scripts/tests/cnpg-backup-stale/run.py candidate` | 57 | 0 |
| `python3 scripts/tests/cnpg-backup-stale/run.py render` | 1 | 0 |

The history came from Kubernetes API proxy GETs to Prometheus. The instant query evaluation time was `2026-12-08T18:00:00Z`. Raw range selectors preserve scrape and evaluation times.

```promql
cnpg_collector_last_available_backup_timestamp{namespace="database"}[14d]
ALERTS{alertname="CNPGBackupStale"}[14d]
```

Runtime reload and restart, future backup timing and time-zone transitions, Alertmanager delivery, and handset receipt were not exercised. The Loki endpoint had no available backend for the completion-time cross-check. Installation and live acceptance are held for Tom.
