# 30-day page and critical incident baseline

**2026-10-31T22:33:58Z to 2026-11-30T22:33:58Z (30 days).** OpenProject 898 (CP-02).

- **14.93 measured pushes per day** (448 over 30 days, 243 day and 205 night). Alertmanager accounted for 335. The all-sender total is **Unknown**.
- **The share requiring Tom is Unknown.** 2 Yes, 53 No and 393 Unknown among the 448 measured pushes. The two Yes records are decisions or interventions tied to specific pushes.
- **The top five identified noise candidates** were ops-digest (30), health-gate morning summary (13), alert-responder DevEnvRescueFailed (12), Flux follow-ups from health-gate and alert-responder (9), and dev-env-ops login expiry (7). The Alertmanager alert-level ranking is Unknown.
- **The longest cases with Unknown ownership** were PVEVMNotOnboot (299h 19m), PVENodeDown (26h 29m and still firing at cutoff), and DevEnvRescueFailed (6h 30m). The matched inventory has 59 of 304 Prometheus label episodes with a responder record.

## Push volume

Night is 23:00 through 06:59:59 in America/New_York, including the fall clock change. Table cells give **day/night** counts by local date. Both boundary dates are partial. A push is a sender-recorded successful delivery or provider acceptance. Receipt on the phone is **Unknown**.

| Sender | Pushover priority | Day | Night | Total | Per 30-day calendar day |
| --- | ---: | ---: | ---: | ---: | ---: |
| Alertmanager (AM) | Unknown split | 162 | 173 | 335 | 11.17 |
| alert-responder (AR) | 0 | 23 | 10 | 33 | 1.10 |
| health-gate (HG) | 1 | 2 | 3 | 5 | 0.17 |
| health-gate (HG) | 0 | 0 | 2 | 2 | 0.07 |
| health-gate (HG) | -1 | 0 | 13 | 13 | 0.43 |
| dev-env-ops (OP) | 0 | 10 | 3 | 13 | 0.43 |
| ops-digest (OD) | -1 | 30 | 0 | 30 | 1.00 |
| dev-env-keeper notices and asks (KN) | 1 | 3 | 1 | 4 | 0.13 |
| dev-env-keeper notices and asks (KN) | 0 | 10 | 0 | 10 | 0.33 |
| dev-env-keeper reminders (KR) | Unknown | 3 | 0 | 3 | 0.10 |
| **Measured** | | **243** | **205** | **448** | **14.93** |
| **All senders** | | **Unknown** | **Unknown** | **Unknown** | **Unknown** |

Alertmanager's 475 group-notification attempts included 140 terminal failures. Its request counters give 3,114 requests and 2,779 failures, leaving 335 accepted requests. A request retry is a transport event. A repeat page is a second successful notification for the same incident and sender. The notification counter groups alerts and lacks priority, alert name, repeated-group status and firing/resolved state. The number of Alertmanager repeats and resolved pushes is **Unknown**. On November 9 in New York it attempted 185 group notifications, with 138 terminal failures and 47 accepted requests. The peak for all measured senders on that date was 52. [Alertmanager retry-stage accounting](https://github.com/prometheus/alertmanager/blob/v0.35.1/notify/retry_stage.go)

The keeper notices ledger records **4 resolved pushes** at priority 0 and **zero retry attempts** among its 10 in-window successes. The asks ledger records 4 priority-0 successes with one attempt each, beginning on November 10. The 3 retained Pushover reminder deliveries each have one attempt. See the coverage notes for ledger limits. The health-gate low-priority summary and ops-digest each count as one silent push per successful send.

| New York date | AM ? | AR 0 | HG 1 | HG 0 | HG -1 | OP 0 | OD -1 | KN 1 | KN 0 | KR ? | Total |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 2026-10-31 | 9/5 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 | 1/0 | 0/0 | 0/0 | 0/0 | 10/6 |
| 2026-11-01 | 4/3 | 1/0 | 0/0 | 0/0 | 0/0 | 0/0 | 1/0 | 0/0 | 0/0 | 0/0 | 6/3 |
| 2026-11-02 | 2/3 | 0/0 | 0/0 | 0/0 | 0/0 | 1/0 | 1/0 | 0/0 | 0/0 | 0/0 | 4/3 |
| 2026-11-03 | 9/4 | 2/0 | 0/0 | 0/0 | 0/0 | 1/0 | 1/0 | 0/1 | 1/0 | 1/0 | 15/5 |
| 2026-11-04 | 4/27 | 0/0 | 0/0 | 0/0 | 0/0 | 1/0 | 1/0 | 0/0 | 0/0 | 0/0 | 6/27 |
| 2026-11-05 | 12/12 | 3/2 | 0/0 | 0/1 | 0/0 | 2/0 | 1/0 | 0/0 | 0/0 | 0/0 | 18/15 |
| 2026-11-06 | 5/3 | 0/0 | 0/0 | 0/0 | 0/0 | 1/0 | 1/0 | 1/0 | 0/0 | 0/0 | 8/3 |
| 2026-11-07 | 2/1 | 0/0 | 0/0 | 0/0 | 0/0 | 1/0 | 1/0 | 0/0 | 1/0 | 0/0 | 5/1 |
| 2026-11-08 | 2/4 | 0/0 | 0/0 | 0/0 | 0/0 | 1/0 | 1/0 | 0/0 | 0/0 | 0/0 | 4/4 |
| 2026-11-09 | 12/35 | 2/0 | 1/0 | 0/0 | 0/0 | 0/0 | 1/0 | 0/0 | 1/0 | 0/0 | 17/35 |
| 2026-11-10 | 10/6 | 1/2 | 0/0 | 0/0 | 0/0 | 0/0 | 1/0 | 0/0 | 0/0 | 0/0 | 12/8 |
| 2026-11-11 | 2/1 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 | 1/0 | 0/0 | 0/0 | 0/0 | 3/2 |
| 2026-11-12 | 4/4 | 2/0 | 0/0 | 0/1 | 0/0 | 0/0 | 1/0 | 0/0 | 0/0 | 0/0 | 7/5 |
| 2026-11-13 | 3/1 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 | 1/0 | 0/0 | 0/0 | 0/0 | 4/1 |
| 2026-11-14 | 2/2 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 | 1/0 | 0/0 | 0/0 | 0/0 | 3/2 |
| 2026-11-15 | 2/6 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 | 1/0 | 0/0 | 0/0 | 0/0 | 3/6 |
| 2026-11-16 | 2/4 | 1/1 | 0/0 | 0/0 | 0/0 | 1/0 | 1/0 | 1/0 | 1/0 | 0/0 | 7/5 |
| 2026-11-17 | 17/6 | 3/0 | 1/0 | 0/0 | 0/0 | 1/0 | 1/0 | 0/0 | 0/0 | 0/0 | 23/6 |
| 2026-11-18 | 6/5 | 1/1 | 0/1 | 0/0 | 0/1 | 0/2 | 1/0 | 0/0 | 0/0 | 0/0 | 8/10 |
| 2026-11-19 | 6/1 | 1/0 | 0/0 | 0/0 | 0/1 | 0/0 | 1/0 | 0/0 | 0/0 | 0/0 | 8/2 |
| 2026-11-20 | 7/2 | 0/0 | 0/0 | 0/0 | 0/1 | 0/0 | 1/0 | 0/0 | 0/0 | 0/0 | 8/3 |
| 2026-11-21 | 3/3 | 0/0 | 0/0 | 0/0 | 0/1 | 0/0 | 1/0 | 0/0 | 1/0 | 0/0 | 5/4 |
| 2026-11-22 | 3/3 | 0/0 | 0/0 | 0/0 | 0/1 | 0/0 | 1/0 | 0/0 | 0/0 | 0/0 | 4/4 |
| 2026-11-23 | 1/5 | 0/0 | 0/0 | 0/0 | 0/1 | 0/0 | 1/0 | 0/0 | 1/0 | 0/0 | 3/6 |
| 2026-11-24 | 3/3 | 1/0 | 0/0 | 0/0 | 0/1 | 0/0 | 1/0 | 0/0 | 1/0 | 1/0 | 7/4 |
| 2026-11-25 | 3/6 | 0/2 | 0/2 | 0/0 | 0/1 | 0/1 | 1/0 | 1/0 | 2/0 | 0/0 | 7/12 |
| 2026-11-26 | 11/1 | 4/0 | 0/0 | 0/0 | 0/1 | 0/0 | 1/0 | 0/0 | 1/0 | 0/0 | 17/2 |
| 2026-11-27 | 9/7 | 0/0 | 0/0 | 0/0 | 0/1 | 0/0 | 1/0 | 0/0 | 0/0 | 0/0 | 10/8 |
| 2026-11-28 | 1/3 | 0/0 | 0/0 | 0/0 | 0/1 | 0/0 | 1/0 | 0/0 | 0/0 | 1/0 | 3/4 |
| 2026-11-29 | 4/3 | 1/0 | 0/0 | 0/0 | 0/1 | 0/0 | 1/0 | 0/0 | 0/0 | 0/0 | 6/4 |
| 2026-11-30 | 2/4 | 0/0 | 0/0 | 0/0 | 0/1 | 0/0 | 0/0 | 0/0 | 0/0 | 0/0 | 2/5 |
| **Total** | 162/173 | 23/10 | 2/3 | 0/2 | 0/13 | 10/3 | 30/0 | 3/1 | 10/0 | 3/0 | **243/205** |

## Which pushes required Tom

**Yes** requires an incident-specific record of Tom making a needed decision or taking a needed action, plus a match to a successful sender event. The two matches are the 2026-11-17T19:07:03.832Z dev-env-ops escalation for CephOSDDownHigh (OP 884 documents the human decision and recovery) and the 2026-11-17T23:50:39.609Z alert-responder MovieRoomSonosUnhealthy push (OP 891 documents Tom restoring service).

**No** requires an informational event by design or an incident-specific record of autonomous resolution. The 53 are 30 ops digests, 13 morning summaries, 4 keeper resolved pushes, 5 Flux pushes for the November 18 incident closed by the escalation session, and 1 shepherd escalation for the automated merge that morning. Both follow-up PRs with successful merges show a bot merge and no recorded Tom review (haynes-ops #4939 and #4951).

**Unknown** applies to the remaining 393 measured events. Alert severity, a request to act, an open item, an incomplete delivery trail, or a result with no actor cannot establish whether Tom actually needed to intervene. For example, the 4 keeper ask delivery records confirm a request went out. OP 892 confirms a human decision was needed and does not identify a successful push for that decision. The already-attributed Yes count is **2 / 448 = 0.45% of measured pushes**. The actual share across measured and unmeasured senders is **Unknown**. [TA-01](2026-11-30-page-baseline-queries.md#ta-01--tom-action-classification-and-november-17-replay)

## Critical firing inventory and response latency

Prometheus returned 249 firing label sets. A run starts on the first observed critical firing sample and ends on the last one before a gap of more than 90 seconds. Runs of the same label set are stitched across the five shared Watchdog gaps and corresponding gaps on the tracked continuous Flux hold. This gives **304 observed label episodes** (329 before stitching, 55 additional episodes above one per label set). This is a firing proxy. One failure can affect many label sets. A deployment can change a label set, as it did for two DevEnvRescueFailed cases on November 12. Home Assistant can send directly to Alertmanager and has separate evidence below. The unique root-cause incident count and the exact total of critical firings across every source are **Unknown**.

| Critical alert | Firing label sets | Observed episodes | Episodes with response evidence |
| --- | ---: | ---: | ---: |
| AlertmanagerClusterFailedToSendAlerts | 2 | 3 | 2 |
| BlackboxProbeFailed | 4 | 4 | 4 |
| CNPGBackupStale | 1 | 27 | 0 |
| CephOSDDownHigh | 1 | 6 | 1 |
| CigarJournalCredentialMonitorStale | 1 | 1 | 1 |
| DevEnvRescueFailed | 8 | 8 | 4 |
| FluxReconciliationFailure | 193 | 199 | 13 |
| GpuMissing | 1 | 1 | 0 |
| KometaOverlaysRunTooLong | 1 | 1 | 0 |
| KubeAPIErrorBudgetBurn | 2 | 2 | 1 |
| KubePersistentVolumeFillingUp | 2 | 5 | 2 |
| KyvernoEnforceBlockingAdmission | 1 | 3 | 1 |
| MediaAutomationJobFailed | 2 | 2 | 2 |
| NodeLoadSaturated | 1 | 1 | 1 |
| NodeRebooted | 4 | 5 | 0 |
| OOMKilled | 5 | 7 | 5 |
| PVEExporterNoData | 1 | 1 | 1 |
| PVENodeDown | 1 | 2 | 1 |
| PVEVMNotOnboot | 2 | 2 | 0 |
| QbittorrentVpnDown | 1 | 1 | 1 |
| SigoalumniServiceEndpointsEmptyObserved | 1 | 4 | 1 |
| SigoalumniServiceEndpointsEmptySustained | 1 | 2 | 1 |
| SmartDeviceCriticalWarning | 1 | 3 | 3 |
| SmartDeviceTestFailed | 1 | 3 | 3 |
| etcdDatabaseQuotaLowSpace | 1 | 1 | 1 |
| etcdHighNumberOfFailedGRPCRequests | 10 | 10 | 10 |
| **Total** | **249** | **304** | **59** |

**59 of 304** observed episodes have evidence of a response. 17 have a direct retained order, explicit tracker or issue match or documented case tie. 21 have a unique single-member diagnosis match at claim time. 21 belong to three precisely matched diagnosis cohorts of 7, 10 and 4. For the other **245**, a qualifying record is **Unknown**. For example, one November 9 Flux diagnosis covered 9 members among 18 contemporaneous candidates. Matching it to 9 specific episodes would require preserved member identities.

Latency runs from the first firing sample to the first attributable diagnosis, order or tracker record in the sources used. A bare responder claim does not qualify. The **30** measurable matched onsets have a median first visible response of **5m 41s**, a 90th percentile of **5h 12m**, and a range of **28s to 162h 46m**. For a cohort, measure from the earliest member onset. Exclude left-censored onsets and episodes already covered by an earlier record. These are observed delays for matched cases. The full-population latency distribution and earlier unlinked response times are **Unknown**. The longest measured delay was a DevEnvRescueFailed episode with an OP 772 record. PVEExporterNoData waited **19h 39m 23s** to its first attributable record in OP 891 and then had its own OP 892. [CR-01, CR-02 and OW-01](2026-11-30-page-baseline-queries.md#cr-02--critical-episode-and-coverage-queries)

Of the 304 episodes, **300** ceased firing in Prometheus before the cutoff and **4** were still firing in their final 90 seconds. That is the observable alert outcome. The end of the underlying incident remains **Unknown** unless a source records it. The H7 hold continued through the cutoff with an existing record. The retained CephOSDDownHigh remediation escalated and the escalation failed before human recovery. The November 18 Flux incident ended in an automated recovery. See the inventory for the response and outcome supported for each episode.

### Longest cases with ownership still Unknown

Ordered by span between the first and last observed firing samples. The span for the fifth row is a lower bound because its first sample falls within 90 seconds of the start. Each row has one episode and lacks an attributable qualifying record. The November 29 PVENodeDown concerns the same target as OP 892 after documented recovery. The existing open item shows related history. Ownership of this new firing remains Unknown.

| Rank | Alert | First firing sample UTC | Last firing sample UTC | Observed span | Firing outcome |
| ---: | --- | --- | --- | ---: | --- |
| 1 | PVEVMNotOnboot | 2026-11-01T03:38:48.856Z | 2026-11-13T14:58:18.856Z | 299h 19m 30s | Firing ceased in telemetry |
| 2 | PVENodeDown | 2026-11-29T20:05:18.856Z | 2026-11-30T22:33:48.856Z | 26h 28m 30s | Firing at cutoff |
| 3 | DevEnvRescueFailed | 2026-11-09T10:29:13.218Z | 2026-11-09T16:59:13.218Z | 6h 30m | Firing ceased in telemetry |
| 4 | KubeAPIErrorBudgetBurn | 2026-11-05T09:37:39.194Z | 2026-11-05T14:38:39.194Z | 5h 1m | Firing ceased in telemetry |
| 5 | PVEVMNotOnboot | 2026-10-31T22:34:18.856Z | 2026-11-01T02:39:48.856Z | 4h 5m 30s | Firing ceased in telemetry |
| 6 | KometaOverlaysRunTooLong | 2026-11-05T11:05:21.810Z | 2026-11-05T14:34:51.810Z | 3h 29m 30s | Firing ceased in telemetry |
| 7 | DevEnvRescueFailed | 2026-11-10T13:52:43.218Z | 2026-11-10T16:43:43.218Z | 2h 51m | Firing ceased in telemetry |
| 8 | DevEnvRescueFailed | 2026-11-10T14:45:43.218Z | 2026-11-10T16:43:43.218Z | 1h 58m | Firing ceased in telemetry |
| 9 | FluxReconciliationFailure | 2026-11-09T10:40:35.525Z | 2026-11-09T12:10:05.525Z | 1h 29m 30s | Firing ceased in telemetry |
| 10 | FluxReconciliationFailure | 2026-11-09T10:37:35.525Z | 2026-11-09T12:06:05.525Z | 1h 28m 30s | Firing ceased in telemetry |

### Per-episode evidence

<details>
<summary>Prometheus critical firing episodes and matched records</summary>

Identical public evidence fields are counted together. The cutoff and the last sample are distinct. A response marked as a time match uses a unique alert and claim-time match. A cohort match uses the claim's exact member count. For individual alert delivery, see the coverage notes.

| Critical alert | Count | First firing sample UTC | Last firing sample UTC | First qualifying record | Record UTC | Observed delay | Firing outcome | Incident outcome or later evidence |
| --- | ---: | --- | --- | --- | --- | --- | --- | --- |
| AlertmanagerClusterFailedToSendAlerts | 1 | 2026-11-05T04:49:28.366Z | 2026-11-05T04:58:28.366Z | Diagnosis (time match) | 2026-11-05T04:50:48.620Z | 1m 20s | Firing ceased in telemetry | Unknown |
| AlertmanagerClusterFailedToSendAlerts | 1 | 2026-11-09T09:48:58.366Z | 2026-11-09T11:52:58.366Z | Diagnosis (time match) | 2026-11-09T09:50:24.164Z | 1m 26s | Firing ceased in telemetry | Unknown |
| AlertmanagerClusterFailedToSendAlerts | 1 | 2026-11-09T10:21:28.366Z | 2026-11-09T11:49:28.366Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| BlackboxProbeFailed | 1 | 2026-11-09T10:33:33.055Z | 2026-11-09T11:38:03.055Z | Cohort diagnosis | 2026-11-09T10:59:54.643Z | 26m 22s | Firing ceased in telemetry | Unknown |
| BlackboxProbeFailed | 1 | 2026-11-09T10:35:33.055Z | 2026-11-09T11:37:33.055Z | Cohort diagnosis | 2026-11-09T10:59:54.643Z | 24m 22s | Firing ceased in telemetry | Unknown |
| BlackboxProbeFailed | 1 | 2026-11-09T10:36:33.055Z | 2026-11-09T11:38:03.055Z | Cohort diagnosis | 2026-11-09T10:59:54.643Z | 23m 22s | Firing ceased in telemetry | Unknown |
| BlackboxProbeFailed | 1 | 2026-11-09T10:36:33.055Z | 2026-11-09T11:37:33.055Z | Cohort diagnosis | 2026-11-09T10:59:54.643Z | 23m 22s | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-02T05:01:18.609Z | 2026-11-02T05:01:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-03T05:01:18.609Z | 2026-11-03T05:02:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-04T05:01:18.609Z | 2026-11-04T05:02:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-05T05:01:48.609Z | 2026-11-05T05:02:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-06T05:02:18.609Z | 2026-11-06T05:02:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-07T05:01:48.609Z | 2026-11-07T05:02:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-08T05:01:48.609Z | 2026-11-08T05:02:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-09T05:02:18.609Z | 2026-11-09T05:02:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-10T05:01:48.609Z | 2026-11-10T05:02:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-12T05:01:48.609Z | 2026-11-12T05:03:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-14T05:01:18.609Z | 2026-11-14T05:02:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-15T05:01:48.609Z | 2026-11-15T05:02:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-16T05:01:48.609Z | 2026-11-16T05:02:48.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-17T05:01:48.609Z | 2026-11-17T05:01:48.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-18T05:01:48.609Z | 2026-11-18T05:02:48.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-19T05:01:48.609Z | 2026-11-19T05:02:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-20T05:01:48.609Z | 2026-11-20T05:02:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-21T05:01:48.609Z | 2026-11-21T05:02:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-22T05:01:48.609Z | 2026-11-22T05:03:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-23T05:02:18.609Z | 2026-11-23T05:02:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-24T05:01:48.609Z | 2026-11-24T05:02:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-25T05:01:48.609Z | 2026-11-25T05:02:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-26T05:01:48.609Z | 2026-11-26T05:02:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-27T05:01:48.609Z | 2026-11-27T05:02:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-28T05:01:48.609Z | 2026-11-28T05:02:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-29T05:01:48.609Z | 2026-11-29T05:02:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CNPGBackupStale | 1 | 2026-11-30T05:01:48.609Z | 2026-11-30T05:02:18.609Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CephOSDDownHigh | 1 | 2026-11-06T05:29:09.826Z | 2026-11-06T05:32:09.826Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CephOSDDownHigh | 1 | 2026-11-15T05:31:09.826Z | 2026-11-15T05:32:09.826Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CephOSDDownHigh | 1 | 2026-11-17T18:58:39.826Z | 2026-11-17T21:05:39.826Z | Diagnosis | 2026-11-17T19:00:51.086Z | 2m 11s | Firing ceased in telemetry | Remediation escalated, escalation failed, human recovery (OP 884) |
| CephOSDDownHigh | 1 | 2026-11-20T16:17:09.826Z | 2026-11-20T16:18:39.826Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CephOSDDownHigh | 1 | 2026-11-22T23:58:09.826Z | 2026-11-22T23:58:39.826Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CephOSDDownHigh | 1 | 2026-11-25T05:13:39.826Z | 2026-11-25T05:17:09.826Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| CigarJournalCredentialMonitorStale | 1 | 2026-11-06T02:00:25.542Z | 2026-11-06T12:59:55.542Z | Diagnosis (time match) | 2026-11-06T02:10:53.494Z | 10m 28s | Firing ceased in telemetry | Unknown |
| DevEnvRescueFailed | 1 | 2026-10-31T22:34:13.218Z | 2026-11-12T14:26:43.218Z | Diagnosis (time match) | 2026-11-03T12:50:18.030Z | Unknown | Firing ceased in telemetry | Same incident continued with updated labels |
| DevEnvRescueFailed | 1 | 2026-11-05T16:17:13.218Z | 2026-11-12T14:26:43.218Z | Tracker OP 772 | 2026-11-12T11:03:24.185Z | 162h 46m 11s | Firing ceased in telemetry | Same incident continued with updated labels |
| DevEnvRescueFailed | 1 | 2026-11-09T10:29:13.218Z | 2026-11-09T16:59:13.218Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| DevEnvRescueFailed | 1 | 2026-11-10T13:52:43.218Z | 2026-11-10T16:43:43.218Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| DevEnvRescueFailed | 1 | 2026-11-10T14:45:43.218Z | 2026-11-10T16:43:43.218Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| DevEnvRescueFailed | 2 | 2026-11-12T14:47:13.218Z | 2026-11-30T22:33:43.218Z | Tracker OP 772 | 2026-11-12T11:03:24.185Z | Record predates episode | Firing at cutoff | Still firing after OP 772 corrected the labels |
| DevEnvRescueFailed | 1 | 2026-11-25T06:06:13.218Z | 2026-11-25T06:36:43.218Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-10-31T22:34:05.525Z | 2026-11-30T22:33:35.525Z | Issue 3934 | 2026-10-14T21:39:27Z | Unknown | Firing at cutoff | Deliberate hold (OP 769) |
| FluxReconciliationFailure | 6 | 2026-11-01T03:37:35.525Z | 2026-11-01T03:42:05.525Z | Cohort diagnosis | 2026-11-01T03:40:28.366Z | 2m 53s | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-01T03:37:35.525Z | 2026-11-01T03:43:05.525Z | Cohort diagnosis | 2026-11-01T03:40:28.366Z | 2m 53s | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-05T04:00:35.525Z | 2026-11-05T04:24:05.525Z | Diagnosis (time match) | 2026-11-05T04:20:35.723Z | 20m | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:29:35.525Z | 2026-11-09T11:43:05.525Z | Diagnosis (time match) | 2026-11-09T10:35:16.189Z | 5m 41s | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:31:35.525Z | 2026-11-09T11:46:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:36:35.525Z | 2026-11-09T11:51:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 3 | 2026-11-09T10:36:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:37:35.525Z | 2026-11-09T11:52:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:37:35.525Z | 2026-11-09T12:06:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:37:35.525Z | 2026-11-09T11:40:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 3 | 2026-11-09T10:37:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:38:35.525Z | 2026-11-09T11:53:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:38:35.525Z | 2026-11-09T11:46:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T10:38:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:38:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:39:35.525Z | 2026-11-09T11:48:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:40:35.525Z | 2026-11-09T12:10:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:40:35.525Z | 2026-11-09T11:39:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:40:35.525Z | 2026-11-09T11:48:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:41:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T10:42:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:43:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:43:35.525Z | 2026-11-09T11:52:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:43:35.525Z | 2026-11-09T11:51:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:44:35.525Z | 2026-11-09T11:59:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:44:35.525Z | 2026-11-09T12:06:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:44:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T10:45:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T10:45:35.525Z | 2026-11-09T11:45:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:45:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:46:35.525Z | 2026-11-09T11:45:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:46:35.525Z | 2026-11-09T11:51:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:46:35.525Z | 2026-11-09T11:48:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:46:35.525Z | 2026-11-09T11:46:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 3 | 2026-11-09T10:46:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:47:35.525Z | 2026-11-09T11:59:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:47:35.525Z | 2026-11-09T11:48:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:47:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:47:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:48:35.525Z | 2026-11-09T11:52:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:48:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:48:35.525Z | 2026-11-09T11:40:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T10:48:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:49:35.525Z | 2026-11-09T11:45:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:49:35.525Z | 2026-11-09T11:41:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:50:35.525Z | 2026-11-09T11:59:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T10:50:35.525Z | 2026-11-09T11:48:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:50:35.525Z | 2026-11-09T12:05:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:51:35.525Z | 2026-11-09T11:51:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:51:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T10:52:35.525Z | 2026-11-09T11:59:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 4 | 2026-11-09T10:52:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 3 | 2026-11-09T10:52:35.525Z | 2026-11-09T11:48:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:52:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:53:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:53:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 4 | 2026-11-09T10:54:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:54:35.525Z | 2026-11-09T11:45:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T10:54:35.525Z | 2026-11-09T11:48:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T10:54:35.525Z | 2026-11-09T12:09:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:54:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T10:55:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:55:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:56:35.525Z | 2026-11-09T11:52:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:56:35.525Z | 2026-11-09T11:59:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T10:56:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:56:35.525Z | 2026-11-09T11:48:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:56:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:57:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:57:35.525Z | 2026-11-09T12:19:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T10:57:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:58:35.525Z | 2026-11-09T11:42:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T10:58:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 3 | 2026-11-09T10:59:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T10:59:35.525Z | 2026-11-09T11:51:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T10:59:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:00:35.525Z | 2026-11-09T11:55:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:00:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:01:35.525Z | 2026-11-09T11:45:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:02:35.525Z | 2026-11-09T11:59:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:02:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:03:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:03:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:04:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T11:05:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:06:35.525Z | 2026-11-09T11:48:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T11:06:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:07:35.525Z | 2026-11-09T11:51:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:07:35.525Z | 2026-11-09T12:02:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:08:35.525Z | 2026-11-09T11:46:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:08:35.525Z | 2026-11-09T12:06:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T11:08:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:09:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T11:11:35.525Z | 2026-11-09T12:06:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T11:11:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T11:12:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:13:35.525Z | 2026-11-09T11:53:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:13:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:14:35.525Z | 2026-11-09T11:52:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 6 | 2026-11-09T11:14:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:14:35.525Z | 2026-11-09T11:45:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:15:35.525Z | 2026-11-09T11:59:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T11:15:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:15:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:16:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T11:16:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:16:35.525Z | 2026-11-09T11:45:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:17:35.525Z | 2026-11-09T11:47:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:17:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T11:19:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:21:35.525Z | 2026-11-09T11:38:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:21:35.525Z | 2026-11-09T11:46:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:22:35.525Z | 2026-11-09T11:51:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T11:22:35.525Z | 2026-11-09T11:42:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:22:35.525Z | 2026-11-09T11:46:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:22:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:23:35.525Z | 2026-11-09T11:52:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:23:35.525Z | 2026-11-09T11:46:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:25:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T11:25:35.525Z | 2026-11-09T11:45:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:25:35.525Z | 2026-11-09T11:46:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:25:35.525Z | 2026-11-09T11:52:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:26:35.525Z | 2026-11-09T11:51:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:27:35.525Z | 2026-11-09T11:52:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:27:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:28:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T11:29:35.525Z | 2026-11-09T11:45:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:34:35.525Z | 2026-11-09T11:46:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:35:35.525Z | 2026-11-09T11:44:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:36:35.525Z | 2026-11-09T11:46:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:39:35.525Z | 2026-11-09T11:42:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T11:40:35.525Z | 2026-11-09T11:52:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T11:41:35.525Z | 2026-11-09T11:42:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 2 | 2026-11-09T11:41:35.525Z | 2026-11-09T11:46:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:43:35.525Z | 2026-11-09T11:45:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:44:35.525Z | 2026-11-09T11:45:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-09T11:47:35.525Z | 2026-11-09T11:52:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-18T02:45:35.525Z | 2026-11-18T09:02:05.525Z | Diagnosis | 2026-11-18T02:50:29.409Z | 4m 54s | Firing ceased in telemetry | Escalation restored readiness. Follow-up PR 4951 merged. |
| FluxReconciliationFailure | 1 | 2026-11-25T05:31:35.525Z | 2026-11-25T05:58:05.525Z | Diagnosis (time match) | 2026-11-25T05:40:27.991Z | 8m 52s | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-25T06:31:35.525Z | 2026-11-25T06:47:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-25T06:32:35.525Z | 2026-11-25T06:49:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-27T21:08:35.525Z | 2026-11-27T21:27:05.525Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| FluxReconciliationFailure | 1 | 2026-11-27T21:09:35.525Z | 2026-11-27T21:27:05.525Z | Diagnosis | 2026-11-27T21:10:23.976Z | 48s | Firing ceased in telemetry | Remediation done 2026-11-27T21:27:59Z |
| GpuMissing | 1 | 2026-11-05T15:05:27.069Z | 2026-11-05T15:17:27.069Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| KometaOverlaysRunTooLong | 1 | 2026-11-05T11:05:21.810Z | 2026-11-05T14:34:51.810Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| KubeAPIErrorBudgetBurn | 1 | 2026-11-05T09:37:39.194Z | 2026-11-05T14:38:39.194Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| KubeAPIErrorBudgetBurn | 1 | 2026-11-05T10:29:39.194Z | 2026-11-05T15:02:39.194Z | Diagnosis (time match) | 2026-11-05T14:40:59.046Z | 4h 11m 20s | Firing ceased in telemetry | Unknown |
| KubePersistentVolumeFillingUp | 1 | 2026-11-01T18:55:26.062Z | 2026-11-01T19:07:56.062Z | Diagnosis (time match) | 2026-11-01T19:00:30.151Z | 5m 4s | Firing ceased in telemetry | Unknown |
| KubePersistentVolumeFillingUp | 1 | 2026-11-03T22:06:56.062Z | 2026-11-03T22:07:26.062Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| KubePersistentVolumeFillingUp | 1 | 2026-11-03T22:59:56.062Z | 2026-11-03T23:01:26.062Z | Diagnosis (time match) | 2026-11-03T23:00:58.501Z | 1m 2s | Firing ceased in telemetry | Unknown |
| KubePersistentVolumeFillingUp | 1 | 2026-11-03T23:10:56.062Z | 2026-11-03T23:12:26.062Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| KubePersistentVolumeFillingUp | 1 | 2026-11-03T23:16:56.062Z | 2026-11-03T23:17:26.062Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| KyvernoEnforceBlockingAdmission | 1 | 2026-11-05T04:19:28.604Z | 2026-11-05T04:19:28.604Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| KyvernoEnforceBlockingAdmission | 1 | 2026-11-05T04:48:58.604Z | 2026-11-05T04:53:58.604Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| KyvernoEnforceBlockingAdmission | 1 | 2026-11-09T10:38:28.604Z | 2026-11-09T11:47:28.604Z | Diagnosis (time match) | 2026-11-09T11:25:35.302Z | 47m 7s | Firing ceased in telemetry | Unknown |
| MediaAutomationJobFailed | 1 | 2026-11-05T14:40:21.810Z | 2026-11-06T08:59:51.810Z | Diagnosis (time match) | 2026-11-05T14:50:32.254Z | 10m 10s | Firing ceased in telemetry | Unknown |
| MediaAutomationJobFailed | 1 | 2026-11-09T10:50:21.810Z | 2026-11-10T10:29:51.810Z | Diagnosis (time match) | 2026-11-09T11:15:22.760Z | 25m 1s | Firing ceased in telemetry | Unknown |
| NodeLoadSaturated | 1 | 2026-11-17T19:40:03.497Z | 2026-11-17T21:05:33.497Z | Diagnosis | 2026-11-17T19:40:31.595Z | 28s | Firing ceased in telemetry | Remediation done 2026-11-17T19:42:50Z |
| NodeRebooted | 1 | 2026-11-03T12:47:48.132Z | 2026-11-03T12:51:18.132Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| NodeRebooted | 1 | 2026-11-15T05:32:18.132Z | 2026-11-15T05:39:18.132Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| NodeRebooted | 1 | 2026-11-17T21:06:18.132Z | 2026-11-17T21:13:18.132Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| NodeRebooted | 1 | 2026-11-20T16:18:48.132Z | 2026-11-20T16:26:18.132Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| NodeRebooted | 1 | 2026-11-22T23:58:18.132Z | 2026-11-23T00:05:48.132Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| OOMKilled | 1 | 2026-11-18T16:49:42.330Z | 2026-11-18T16:59:12.330Z | Diagnosis (time match) | 2026-11-18T16:50:23.556Z | 41s | Firing ceased in telemetry | Unknown |
| OOMKilled | 1 | 2026-11-18T23:57:42.330Z | 2026-11-19T00:09:12.330Z | Diagnosis (time match) | 2026-11-19T00:00:57.360Z | 3m 15s | Firing ceased in telemetry | Unknown |
| OOMKilled | 1 | 2026-11-20T03:47:42.330Z | 2026-11-20T03:53:12.330Z | Diagnosis (time match) | 2026-11-20T03:50:31.325Z | 2m 49s | Firing ceased in telemetry | Unknown |
| OOMKilled | 1 | 2026-11-23T05:55:42.330Z | 2026-11-23T05:56:12.330Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| OOMKilled | 1 | 2026-11-24T20:59:42.330Z | 2026-11-24T21:13:12.330Z | Diagnosis (time match) | 2026-11-24T21:01:03.907Z | 1m 22s | Firing ceased in telemetry | Unknown |
| OOMKilled | 1 | 2026-11-26T00:30:42.330Z | 2026-11-26T00:36:12.330Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| OOMKilled | 1 | 2026-11-30T01:04:42.330Z | 2026-11-30T01:14:12.330Z | Diagnosis (time match) | 2026-11-30T01:10:30.277Z | 5m 48s | Firing ceased in telemetry | Unknown |
| PVEExporterNoData | 1 | 2026-11-17T17:17:18.856Z | 2026-11-19T18:16:48.856Z | Tracker OP 891 | 2026-11-18T12:56:41.558Z | 19h 39m 23s | Firing ceased in telemetry | OP 892 remains Needs answer |
| PVENodeDown | 1 | 2026-11-19T18:22:18.856Z | 2026-11-20T19:12:48.856Z | Tracker OP 892 | 2026-11-18T12:57:23.942Z | Record predates episode | Firing ceased in telemetry | OP 892 remains Needs answer |
| PVENodeDown | 1 | 2026-11-29T20:05:18.856Z | 2026-11-30T22:33:48.856Z | Unknown | Unknown | Unknown | Firing at cutoff | New firing after the recovery documented in OP 892. Ownership Unknown. |
| PVEVMNotOnboot | 1 | 2026-10-31T22:34:18.856Z | 2026-11-01T02:39:48.856Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| PVEVMNotOnboot | 1 | 2026-11-01T03:38:48.856Z | 2026-11-13T14:58:18.856Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| QbittorrentVpnDown | 1 | 2026-11-09T09:32:29.093Z | 2026-11-09T11:37:59.093Z | Diagnosis (time match) | 2026-11-09T09:40:26.874Z | 7m 58s | Firing ceased in telemetry | Unknown |
| SigoalumniServiceEndpointsEmptyObserved | 1 | 2026-11-03T04:18:36.061Z | 2026-11-03T04:20:06.061Z | Diagnosis (time match) | 2026-11-03T04:20:45.685Z | 2m 10s | Firing ceased in telemetry | Unknown |
| SigoalumniServiceEndpointsEmptyObserved | 1 | 2026-11-05T04:03:36.061Z | 2026-11-05T04:11:06.061Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| SigoalumniServiceEndpointsEmptyObserved | 1 | 2026-11-05T04:33:36.061Z | 2026-11-05T04:44:06.061Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| SigoalumniServiceEndpointsEmptyObserved | 1 | 2026-11-26T17:41:36.061Z | 2026-11-26T17:43:06.061Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| SigoalumniServiceEndpointsEmptySustained | 1 | 2026-11-05T04:05:36.061Z | 2026-11-05T04:11:06.061Z | Unknown | Unknown | Unknown | Firing ceased in telemetry | Unknown |
| SigoalumniServiceEndpointsEmptySustained | 1 | 2026-11-05T04:35:36.061Z | 2026-11-05T04:44:06.061Z | Diagnosis (time match) | 2026-11-05T04:45:17.241Z | 9m 41s | Firing ceased in telemetry | Self-resolved during diagnosis |
| SmartDeviceCriticalWarning | 1 | 2026-10-31T22:34:15.040Z | 2026-10-31T23:00:45.040Z | Tracker OP 328 | 2026-10-31T05:16:43.965Z | Unknown | Firing ceased in telemetry | Diagnostic custody. Final outcome Unknown. |
| SmartDeviceCriticalWarning | 1 | 2026-10-31T23:16:45.040Z | 2026-11-01T01:55:45.040Z | Tracker OP 328 | 2026-10-31T05:16:43.965Z | Record predates episode | Firing ceased in telemetry | Diagnostic custody. Final outcome Unknown. |
| SmartDeviceCriticalWarning | 1 | 2026-11-01T02:11:45.040Z | 2026-11-01T03:15:45.040Z | Tracker OP 328 | 2026-10-31T05:16:43.965Z | Record predates episode | Firing ceased in telemetry | Diagnostic custody. Final outcome Unknown. |
| SmartDeviceTestFailed | 1 | 2026-10-31T22:34:15.040Z | 2026-10-31T23:00:45.040Z | Tracker OP 328 | 2026-10-31T05:16:43.965Z | Unknown | Firing ceased in telemetry | Diagnostic custody. Final outcome Unknown. |
| SmartDeviceTestFailed | 1 | 2026-10-31T23:16:45.040Z | 2026-11-01T01:55:45.040Z | Tracker OP 328 | 2026-10-31T05:16:43.965Z | Record predates episode | Firing ceased in telemetry | Diagnostic custody. Final outcome Unknown. |
| SmartDeviceTestFailed | 1 | 2026-11-01T02:11:45.040Z | 2026-11-01T03:15:45.040Z | Tracker OP 328 | 2026-10-31T05:16:43.965Z | Record predates episode | Firing ceased in telemetry | Diagnostic custody. Final outcome Unknown. |
| etcdDatabaseQuotaLowSpace | 1 | 2026-11-05T09:24:01.522Z | 2026-11-05T14:34:31.522Z | Issue 4663 | 2026-11-05T14:35:50Z | 5h 11m 48s | Firing ceased in telemetry | Quota pressure cleared. OP 473 remains open for the cause. |
| etcdHighNumberOfFailedGRPCRequests | 1 | 2026-11-05T09:19:31.522Z | 2026-11-05T14:38:01.522Z | Cohort diagnosis | 2026-11-05T14:35:03.574Z | 5h 15m 32s | Firing ceased in telemetry | OP 473 remains open for the NOSPACE follow-up. |
| etcdHighNumberOfFailedGRPCRequests | 4 | 2026-11-05T09:20:01.522Z | 2026-11-05T14:38:31.522Z | Cohort diagnosis | 2026-11-05T14:35:03.574Z | 5h 15m 2s | Firing ceased in telemetry | OP 473 remains open for the NOSPACE follow-up. |
| etcdHighNumberOfFailedGRPCRequests | 3 | 2026-11-05T09:20:31.522Z | 2026-11-05T14:39:01.522Z | Cohort diagnosis | 2026-11-05T14:35:03.574Z | 5h 14m 32s | Firing ceased in telemetry | OP 473 remains open for the NOSPACE follow-up. |
| etcdHighNumberOfFailedGRPCRequests | 2 | 2026-11-05T09:20:31.522Z | 2026-11-05T14:38:01.522Z | Cohort diagnosis | 2026-11-05T14:35:03.574Z | 5h 14m 32s | Firing ceased in telemetry | OP 473 remains open for the NOSPACE follow-up. |

</details>

<details>
<summary>Responder records with no matching critical Prometheus alert name</summary>

The diagnosis stream contains 17 units for 7 additional alert names. These are responder records after intake of critical alerts. First firing time, delay and total firings are **Unknown** for each. Multiple records may refer to one incident.

| Critical alert | Claim UTC | Diagnosis UTC | Later evidence |
| --- | --- | --- | --- |
| CloudUnhealthy | 2026-11-05T04:10:43.073Z | 2026-11-05T04:11:18.915Z | Unknown |
| CeilingFansUnhealthy | 2026-11-08T05:40:02.849Z | 2026-11-08T05:40:10.986Z | Unknown |
| CloudUnhealthy | 2026-11-09T11:01:00.580Z | 2026-11-09T11:05:47.007Z | Unknown |
| MovieRoomSonosUnhealthy | 2026-11-09T12:00:13.996Z | 2026-11-09T12:00:45.582Z | Unknown |
| MovieRoomSonosUnhealthy | 2026-11-09T19:30:03.327Z | 2026-11-09T19:30:31.261Z | Unknown |
| UpstairsLightsUnhealthy | 2026-11-10T16:00:14.041Z | 2026-11-10T16:00:48.600Z | Unknown |
| MovieRoomSonosUnhealthy | 2026-11-17T03:30:04.066Z | 2026-11-17T03:30:24.697Z | Unknown |
| CeilingFansUnhealthy | 2026-11-17T04:10:04.724Z | 2026-11-17T04:10:31.537Z | Unknown |
| CeilingFansUnhealthy | 2026-11-17T17:10:04.450Z | 2026-11-17T17:10:31.362Z | Unknown |
| MovieRoomSonosUnhealthy | 2026-11-17T17:40:04.460Z | 2026-11-17T17:40:29.735Z | Unknown |
| MovieRoomSonosUnhealthy | 2026-11-17T23:50:04.172Z | 2026-11-17T23:50:39.373Z | Tom restored service, OP 891 |
| UpstairsLightsUnhealthy | 2026-11-21T18:10:03.792Z | 2026-11-21T18:10:23.235Z | Unknown |
| UPSTelemetryFailure | 2026-11-26T16:50:04.356Z | 2026-11-26T16:50:24.133Z | Unknown |
| ShadeGatewayDisconnected | 2026-11-26T18:00:13.151Z | 2026-11-26T18:00:39.315Z | Unknown |
| ShadeGatewayDisconnected | 2026-11-27T01:00:18.877Z | 2026-11-27T01:00:46.928Z | Unknown |
| ExteriorLightsUnhealthy | 2026-11-27T06:50:04.810Z | 2026-11-27T06:50:23.306Z | Unknown |
| UpstairsLightsUnhealthy | 2026-11-27T14:20:05.229Z | 2026-11-27T14:20:27.671Z | Unknown |

</details>

<details>
<summary>Diagnosis records with ambiguous episode matches</summary>

Each record is evidence of a response to its unit. The candidate count exceeds the recorded member count, so the response cannot be assigned to specific firing episodes.

| Critical alert | Diagnosis UTC | Unit members | Candidate episodes |
| --- | --- | ---: | ---: |
| DevEnvRescueFailed | 2026-11-05T16:20:44.433Z | 1 | 2 |
| DevEnvRescueFailed | 2026-11-06T04:10:25.637Z | 1 | 2 |
| FluxReconciliationFailure | 2026-11-09T10:45:22.432Z | 9 | 18 |
| DevEnvRescueFailed | 2026-11-09T11:35:31.834Z | 1 | 3 |
| DevEnvRescueFailed | 2026-11-10T06:00:36.402Z | 1 | 2 |
| DevEnvRescueFailed | 2026-11-10T12:00:47.287Z | 1 | 2 |
| DevEnvRescueFailed | 2026-11-11T04:10:28.004Z | 1 | 2 |
| DevEnvRescueFailed | 2026-11-11T10:10:21.252Z | 1 | 2 |
| DevEnvRescueFailed | 2026-11-12T14:50:22.021Z | 1 | 2 |
| DevEnvRescueFailed | 2026-11-12T20:50:23.772Z | 1 | 2 |
| DevEnvRescueFailed | 2026-11-25T06:10:23.623Z | 1 | 3 |
| DevEnvRescueFailed | 2026-11-26T17:30:22.758Z | 1 | 2 |
| DevEnvRescueFailed | 2026-11-26T23:30:21.984Z | 1 | 2 |

</details>

## Ranked noise candidates

Ranked by identifiable successful push counts. The groups below are disjoint. The exact ranking across all senders is **Unknown** because the largest sender lacks alert-level success records and some senders lack proof of success. Informational pushes and useful alerts appear here when their volume is measurable.

| Rank | Source | Count | Cause and disposition |
| ---: | --- | ---: | --- |
| 1 | ops-digest | 30 | One push each time the quiet digest sent. It summarizes handled orders. **Correct, keep**. |
| 2 | health-gate morning summary | 13 | One quiet push per successful post-night summary. **Correct, keep**. |
| 3 | alert-responder, DevEnvRescueFailed | 12 | Diagnoses of refused recovery recur while the alert remains active. OP 772 documents overlapping series around a label change and continuing failures. Exact duplicate count is Unknown. **Existing story OP 903** for incident correlation and ownership. |
| 4 | alert-responder and health-gate, FluxReconciliationFailure follow-ups | 9 | Four responder and five gate pushes. The November 18 case accounts for four of these and shows both senders re-paging one release that remained stalled. On November 9, 184 of the month's 199 observed Flux label episodes began between 10:00Z and 12:00Z, alongside 496 Flux controller timeout markers. The number of Alertmanager pushes in those episodes and the underlying timeout cause are Unknown. **Existing stories OP 900 and OP 903**. |
| 5 | dev-env-ops login expiry | 7 | The watcher repeatedly reported an approaching login expiry. A successful warning does not establish whether Tom acted on it. **Existing story OP 717** tracks the delivery path for this class of warnings. |
| 6 | alert-responder, MovieRoomSonosUnhealthy | 5 | Repeated service-unavailable diagnoses. OP 891 confirms one needed Tom. The other four have Unknown human need. **Correct, keep** for the verified intervention. |
| 7 | dev-env-keeper resolved notices | 4 | Successful recovery notifications following notices. **Existing story OP 909** for consolidated informational delivery. |
| 8 | alert-responder, MediaAutomationJobFailed | 2 | Two pushes time-match the same 18h firing episode. The rule keeps a failed Job eligible for up to 24h. Exact job custody and final outcome are Unknown. **Proposed follow-up** to correlate one media job failure to one response record. |

**Repeats.** The November 18 Flux incident has **2 confirmed repeat sends** among the identified cases, one repeat each from alert-responder and health-gate. There is **1 additional time-matched responder repeat** for MediaAutomationJobFailed. These are observed cases. Total same-incident push repeats across senders are **Unknown**. The 2,779 failed Alertmanager requests and 2 Gatus reminder-attempt markers are transport or send-attempt evidence. [LG-01, LG-02 and TA-01](2026-11-30-page-baseline-queries.md#lg-01--upgrade-agent-successful-push-markers)

## Historical checks

- **haynes-ops #4157** was filed on 2026-10-21T04:20:52Z. It exercises the rule to look for an existing parent incident before counting another downstream symptom as an unowned case. The parent-case history does not prove delivery in this window.
- **haynes-ops #3934** was filed on 2026-10-14T21:39:27Z. The repository's H7 hold and OP 769 account for a continuing Flux firing at the cutoff with a known decision. This case stays out of the unowned ranking. An alert held before the study has Unknown onset and response latency within this window.
- **haynes-ops #2976** was filed on 2026-09-19T14:57:48Z. The historical case distinguishes a stalled execution owner from a genuine waiting question. A spawned session, a pending ask or an elapsed timer cannot by itself identify a successful push or a required human response.
- **haynes-ops #2884** was filed on 2026-09-13T02:14:47Z. It checks the distinction between accepted pushes and failed attempts during a DNS incident. In the study window, the November 9 Alertmanager failure logs included 2,720 timeout and 14 DNS markers. Marker counts and counter increments measure different events. [FL-01](2026-11-30-page-baseline-queries.md#fl-01--failure-markers-and-gatus-coverage)
- **November 17–18, OP 891.** Query LG-01 independently found **9** successes between 2026-11-17T21:30:00Z and 2026-11-18T13:00:00Z. The story summarizes eight and describes the gate escalation in the same entry as the second responder and gate pair. A separate successful escalation marker appears at 09:01Z. The 23:50Z Sonos case is daytime in New York. The replay window includes both local day and night.

| Push timestamp UTC | Sender and alert or class | Needed Tom |
| --- | --- | --- |
| 2026-11-17T23:50:39.609Z | alert-responder, MovieRoomSonosUnhealthy | Yes |
| 2026-11-18T00:28:44.093Z | ops-digest | No |
| 2026-11-18T02:50:29.654Z | alert-responder, FluxReconciliationFailure | No |
| 2026-11-18T03:00:22.622Z | health-gate, FluxReconciliationFailure | No |
| 2026-11-18T05:05:45.963Z | dev-env-ops, shepherd escalation | No |
| 2026-11-18T08:50:40.344Z | alert-responder, FluxReconciliationFailure | No |
| 2026-11-18T09:00:31.272Z | health-gate, FluxReconciliationFailure | No |
| 2026-11-18T09:01:31.970Z | dev-env-ops, gate escalation | No |
| 2026-11-18T11:30:03.704Z | health-gate morning summary | No |

The first readings in OP 898 reproduce at their original cutoff. The re-run gave about **555** and **59** Alertmanager attempts over 30 and 7 days ending 2026-11-18T14:34:00Z, **185** on November 9, **194** distinct Flux critical firing label sets and **10** for the next alert name. The 7-day Loki query for the original generic page-success marker gave **12**. The original marker excludes structured escalation and digest successes. [HI-01](2026-11-30-page-baseline-queries.md#hi-01--recheck-the-november-18-readings)

## Source coverage and gaps

| Source | Coverage and gap |
| --- | --- |
| Prometheus ALERTS | Present at both window boundaries with five short Watchdog gaps. Critical firing before the first sample, during gaps and outside Prometheus is **Unknown**. The Prometheus stream cannot identify a delivered push. |
| Alertmanager counters and Loki | Counters are sampled about once a minute on two replicas. Priority, group identity, original/repeat status, resolution status and phone receipt are **Unknown**. Routine successes log at debug level. The configured log level is info and the retained logs cannot reconstruct every success. |
| Loki upgrade-agent | Configured retention is 90 days. Coverage checks found upgrade-agent and Gatus logs in the first and last four hours of the study. Upgrade-agent success markers span 2026-11-01T00:17:06.647Z to 2026-11-30T11:30:03.956Z. Completeness of individual streams and sends lacking a success marker is **Unknown**. |
| Gatus | The 30-day Loki query returned 384 initial, 2 reminder and 12 resolved attempt markers, and 372 provider failure markers classified as timeout. Failure records do not name the provider and success has no receipt marker. Successful Gatus pages per day, priority, repeat and resolved delivery counts are **Unknown**. [Gatus alerting source](https://github.com/TwiN/gatus/blob/v5.38.0/watchdog/alerting.go) |
| Keeper | Notices cover the study from their recording start on 2026-10-28. The ask ledger starts 2026-11-10T02:59:07.995677553Z. Earlier ask deliveries are **Unknown**. The summon ledger is empty and the deployment has no enable flag for the summon pager. The 3 Pushover reminder deliveries come from retained resource status. Coverage for deleted or pruned records and reminder priority are **Unknown**. |
| Responder and orders | The alert-responder state config stores a claim and a 7-day TTL. The work-order CM prunes digested terminal orders after 14 days. The remediation-state CM is live coordination state. These snapshots show retained positives. Historic coverage, exact fingerprint joins for pruned records and unattended outcomes are **Unknown**. |
| Other sending paths | Home Assistant and AppDaemon, haynesnetwork, scribe-notes, Vexa and the v1 login check lack a verified sender-level delivery ledger in this baseline. Daily pushes, priority, repeats, resolved pushes and Tom's required actions from those paths are **Unknown**. Home Assistant alerts captured by the responder appear in the evidence inventory. |
| Tracker and GitHub | Verified matches include historical cases and documented recovery events. Searching names, dates and scoped cases cannot prove a record did not exist elsewhere or that a reported response was the true first action. |

## Reproduction

The [saved queries](2026-11-30-page-baseline-queries.md) give the fixed windows and returned values. The two independent Prometheus checks for review are AM-01 and CR-01.
