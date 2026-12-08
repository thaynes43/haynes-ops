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

`for: 1h5m` leaves four minutes between the observed clear and the new firing point, covering several additional scrape intervals. Five extra minutes are sufficient for the measured window and limit the added delay for a missed backup. The expression still identifies a reported backup as stale once it is over 28 hours old.

## Replay results

| Scenario | Baseline | Candidate |
| --- | --- | --- |
| December 8 normal backup | Fires at 05:01:48.609 UTC and clears at 05:02:48.609 UTC | Goes pending at 04:01:48.609 UTC and clears before firing |
| All 14 recorded nights, including December 8 | 14 of 14 fire | 0 of 14 fire |
| December 8 backup due at 05:00 UTC never completes, previous timestamp keeps reporting | Fires at 05:01:48.609 UTC. Estimated fresh-group page at 05:02:48.609 UTC, about 2m49s after due | Fires at 05:06:48.609 UTC. Estimated fresh-group page at 05:07:48.609 UTC, about 7m49s after due |
| All backup series absent | No pending or firing alert. A firing alert clears on the first evaluation after stale markers | Same |
| Rendered CNPG app | Five other rule definitions | All five byte-identical |

The missed backup adds exactly five minutes to the first firing evaluation. The page estimate includes the critical route's one-minute Alertmanager group wait for a fresh group, before transport. Both versions are blind when every backup series for the job is absent because the expression returns an empty vector.

## Reproduce

Use Python 3.11+, yq v4, Kustomize, and promtool 3.16.0, the deployed Prometheus version at measurement. Set `PROMTOOL` to the binary path if needed. Run from the repo root with the pinned baseline commit available locally. The runner removes `KUBERNETES_*` and `KUBECONFIG` from child environments and caps Go tools at two workers. Promtool checks pending and firing on every 30-second evaluation. Its one-second input grid rounds the scrape offset relative to the original evaluation phase, preserving which evaluation sees the new timestamp. The render command builds both app Kustomizations and compares their bytes.

| Command | Passed | Failed |
| --- | ---: | ---: |
| `python3 scripts/tests/cnpg-backup-stale/run.py baseline` | 17 | 0 |
| `python3 scripts/tests/cnpg-backup-stale/run.py candidate` | 17 | 0 |
| `python3 scripts/tests/cnpg-backup-stale/run.py render` | 1 | 0 |

The history came from Kubernetes API proxy GETs to Prometheus. The instant query evaluation time was `2026-12-08T18:00:00Z`. Raw range selectors preserve scrape and evaluation times.

```promql
cnpg_collector_last_available_backup_timestamp{namespace="database"}[14d]
ALERTS{alertname="CNPGBackupStale"}[14d]
```

Runtime reload and restart, future backup timing and time-zone transitions, Alertmanager delivery, and handset receipt were not exercised. The Loki endpoint had no available backend for the completion-time cross-check. Installation and live acceptance are held for Tom.
