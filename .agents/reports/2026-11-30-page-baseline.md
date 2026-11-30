# 30-day page and critical incident baseline

**2026-10-31T22:33:58Z to 2026-11-30T22:33:58Z (30 days).** OpenProject 898 (CP-02).

- **14.93 measured pushes per day** (448 over 30 days, 243 day and 205 night). Alertmanager accounted for 335. The all-sender total is **Unknown**.
- **Share that required Tom: Unknown.** See the evidence and classification below.
- The ranking and incident evidence are developed in the following sections.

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

## Reproduction

The [saved queries](2026-11-30-page-baseline-queries.md) give the fixed windows and returned values. The two independent Prometheus checks for review are AM-01 and CR-01.
