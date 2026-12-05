# DevEnvRescueFailed reminders

OpenProject story 1010 adds one Alertmanager route beneath the critical
`pushover` route. The child matches `DevEnvRescueFailed`, groups by
`alertname` and `session`, and inherits the 1m group wait and 10m group
interval. Both routes stop after a match. The two deployed Alertmanager
v0.35.1 replicas use `--data.retention=120h`. The 96h repeat leaves a 24h
margin before notification-log retention can cause an early reminder.
[Alertmanager route timing](https://prometheus.io/docs/alerting/latest/configuration/#route)

Tom would receive a reminder about every four days for each continuously
firing session. The alert remains visible in Alertmanager and Grafana
between reminders, including for manual or daily sweep review. The rule
still aggregates by session, so a change of reason during a continuous
firing does not create a distinct incident. Responder re-pages after a
Prometheus restart are a separate follow-up.

## Run locally

Use Kustomize, Git, Python 3.12 or newer, and the official Alertmanager and
amtool **v0.35.1** binaries. Run from this checkout with the pinned base
commit in [common.py](common.py) available. For Linux amd64, verify the
binary archive against this release SHA-256 before extracting the binaries.
For another platform, use the matching archive and checksum.
[Alertmanager v0.35.1 release](https://github.com/prometheus/alertmanager/releases/tag/v0.35.1)

```text
626bb9ae4486e14044705a6d6a0394f2ad8e3bf40df918f18f15b3d3775aa069  alertmanager-0.35.1.linux-amd64.tar.gz
```

Put the binaries on `PATH` or set `AMTOOL` and `ALERTMANAGER` to their
absolute paths. The scripts declare PyYAML 6.0.3 for `uv run`. They also
work with `python3` when that dependency is already installed.

```sh
uv run --no-project scripts/tests/rescue-repeat/routing.py
uv run --no-project scripts/tests/rescue-repeat/replay.py
```

Both scripts build the base and candidate with Kustomize and render the
embedded Alertmanager templates with synthetic values, following the
existing sigoalumni route check. Routing validates both rendered configs
with amtool, compares receiver selection using `amtool config routes test`,
and proves the full config is equal after removing exactly the new child.
Prior draft [PR 4594](https://github.com/thaynes43/haynes-ops/pull/4594)
informed the use of a dedicated rescue route and offline fixtures. Its
ownership routing, reason labels, rule timing, and responder changes are
outside this patch.

## Replay timing

The replay launches Alertmanager and a webhook sink on ephemeral loopback
ports with clustering disabled. Each receiver is replaced with a webhook
to that sink. The child environment excludes `KUBECONFIG` and
`KUBERNETES_*`, Alertmanager uses two Go workers, and scenarios run one
instance at a time with fresh storage.

The clock runs at **3,000×** speed. Explicit route and global durations
and the notification log retention and maintenance timers use the same
factor. The unrelated daytime route keeps its wall-clock schedule.

| Duration | Configured | Replay |
| --- | ---: | ---: |
| Group wait | 1m | 20ms |
| Group interval | 10m | 200ms |
| Baseline repeat | 12h | 14.4s |
| Candidate repeat | 96h | 115.2s |
| Notification log retention | 120h | 144s |
| 48h observation | 48h | 57.6s |
| 8-day observation | 192h | 230.4s |

Reminder counts start after the initial notification. Replay waits up to
2s beyond each nominal endpoint (ten scaled group ticks) to include a
repeat due at that boundary. Alertmanager evaluates reminders on group
ticks and records successful notifications after sending. The test also
checks the spacing of every observed repeat.

## Results

Routing passed 9 checks with 0 failures. Replay passed 11 checks with 0
failures.

| Replay case | Before | After |
| --- | --- | --- |
| First `DevEnvRescueFailed` firing | Sent after the group wait | Sent after the same wait |
| Second rescue session | Updated the first group with both sessions | Sent separately after its own group wait |
| Standing rescue in 48h | 4 reminders | 0 reminders |
| Standing rescue in 8 days | 48h baseline used for comparison | 2 reminders |
| Resolve, then refire the same session | Resolved, then sent a new firing | Resolved, then sent a new firing |
| `KubePodCrashLooping` in 48h | 4 reminders | 4 reminders |

The replay exercises Alertmanager from alert ingestion to a local
webhook. Prometheus evaluation and restart behavior, the responder,
cluster gossip, External Secrets rollout, production Pushover and handset
delivery are untested. The new route and grouping produce new
notification-log keys, so already-firing sessions may send a fresh
notification at rollout. Reload with existing firing alerts was untested.
[Alertmanager aggregation group key](https://github.com/prometheus/alertmanager/blob/v0.35.1/dispatch/dispatch.go)
