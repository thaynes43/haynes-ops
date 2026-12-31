# Design: no revert for something shared that broke

Written on 2026-12-30 for [OP1605](https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/1605), first half. **A design
only: no switch, probe, alert or access was changed.** The prototype is the next commit of the same PR. Line numbers are those of
`night-verify.mjs` on branch `agent/op1601-gatus` at `5087cf2eb` (PR 5682). **(ran)** = I ran the lane's own code on recorded or made-up
data, or read the live system. The rest I only read.

## Recommendation

**Before the lane charges a failure to an update, it asks the other apps.** If 3 or more apps outside the update failed their own Gatus check
in the same minute, within the last 45 minutes, the failure is held: `not-yet`, no revert. Still broken 45 minutes after that: `failed`, as
today. If Prometheus or Gatus gave no samples: `cannot-tell`. For an update of a shared part (Traefik, cloudflared, a database) failing
apps are no excuse: `cannot-tell` until they answer again, and the next morning message asks a person. A crash loop, a restart, an alert or
a failed Job needs two reads 10 minutes apart, as the app check does today: in the first minute of an outage the other apps still look fine.
It needs no new metric, probe or access.

**Best argument against it:** it only counts apps. An outage that hits one or two apps is not seen, and an update that quietly breaks three
others is held instead of reverted. My answer: held is the safe side, because nothing is lost and nothing else merges. The small outages stay a
gap, listed below. In 90 days there were 21 failures long enough to be charged. The rule held two to the end, both from a real outage. Three
more (all slskd) it held first and charged 30 to 60 minutes later (ran).

## 1. Facts that can blame the update today

| Fact (line) | How something shared makes it fail | Reads | Evidence |
| --- | --- | --- | --- |
| `pods` (405) | crash loop because the database or DNS is gone; image pull because the registry is | **1** (a start error: 2) | crash loop: run on 12-25; pull: run, but not in an outage |
| `stable` (966) | a restart, or a pod not Ready, after the soak began | **1** | restart: run on 12-25; not Ready: reading |
| `alerts` (440) | a critical alert of the app. **Also one of a part it only depends on** (22 apps depend on Rook's cluster) | **1** | both run |
| `exercised` (668) | the CronJob's run failed during the outage, and stays failed | **1** | run |
| `app-check` (887) | the page does not answer | 2 | run on 12-25 and 11-09 |
| `applied` (337), `helmreleases` (381) | health check or Helm times out; Helm can give up for good (`Stalled`) | 2 | run |
| `image` (556) | the chart source cannot be fetched | 2 | run, but not in an outage |
| `source` (293), `rollout` (717) | they only wait or say cannot tell | | reading |

`pods` matters most. On 12-25 four apps crash looped for 10 to 13 minutes, so one tick was enough in 10 to 13 of the 15 possible tick minutes.
The app check needs two ticks: only two apps could be hit, in 1 of the 15 (ran). The prototype asks for two reads in all four one-read facts.

## 2. The rules compared

| Rule | For | Against | Missing today |
| --- | --- | --- | --- |
| **(i) Other apps failing together** | sees every cause, known or not; Gatus has it all | blind below 3 apps | nothing |
| (ii) Witnesses for shared parts | names the cause | on 12-25 the cause was a node with the database: Traefik, Cloudflare and DNS were fine (ran), so these witnesses would have said "all good" | real checks (section 6) |
| (iii) Alerts | exist for Ceph, nodes, Prometheus | none for Traefik, Cloudflare, DNS, Gatus (ran); some fire late | alert rules |
| (iv) Only wait longer | simple | the outage of 11-09 lasted 77 minutes; every real revert would come that much later | nothing |

**Chosen: (i) with (iv).** Hold only while (i) says so, then judge. (ii) can be added later as more apps that count.

## 3. Calibration (ran, on Prometheus)

54 apps have a check of their own, 10 of them outside addresses. Apps count, not checks. In 90 days three or more were down together
47 times, mostly for a minute or two. The two long ones:

- **2026-12-25, 14:28Z, 15 minutes.** One node was gone for two minutes and took the shared database with it. Up to 9 apps failed at once (one,
  comfyui, for its own reason), inside and outside addresses. 09:28 in New York, so not in the lane's night.
- **2026-11-09, 10:21 to 11:40Z, 79 minutes, in the lane's night.** Internet and DNS were out. Only 4 apps failed: qbittorrent, slskd,
  seerr, sigoalumni. For each of them **exactly 3 others** were down, so a threshold of 4 would have blamed seerr (ran).

| Threshold, 45 min | Held, 14 days | Held, 90 days | Of it at night, 90 days | Why (not) |
| --- | --- | --- | --- | --- |
| 2 apps | 538 min (2.7 %) | 5,281 min (4.1 %) | 1,501 of 27,000 min | two unrelated apps were down together for 13 min on 12-25 |
| **3 apps** | **342 min (1.7 %)** | **2,452 min (1.9 %)** | **563 min (2.1 %)** | catches both |
| 4 apps | 204 min (1.0 %) | 2,004 min (1.5 %) | 538 min | misses 11-09 |

**Why 45 minutes:** 30 minutes after the end of 11-09, 3 of 128 failing Kustomizations still failed; after 45, only one that always fails.

**The opposite mistake.** A real regression is delayed, not hidden. The other 19 of the 21 failures would still be `failed`, also those with up
to 17 other apps down at some point: 16 on the same tick as today, 3 of slskd 30 to 60 minutes later (ran, all 15 tick minutes). The cases:

| Case | Result of the prototype (ran) |
| --- | --- |
| app-template, which reaches 47 apps | counts as a shared part. On 12-25 four outside apps were down: `cannot-tell`. On 11-09 fewer than three: it would be `failed` (limit; the lane never merges it) |
| Traefik or cloudflared really breaks everything | `cannot-tell` while the apps fail, a person in the next morning message, no automatic revert. `verified` once all have answered for 45 minutes. **Today a Traefik update that breaks every app is `verified`**, because its own checks only ask DNS |
| Traefik crash loops and no other app fails | `failed`, on the second read |
| One app breaks, one unrelated app is down (comfyui, 12-25) | `failed`. Also with three down one after the other |
| Only outside addresses fail | works the same: 10 such apps |
| Prometheus or Gatus down for more than 5 minutes | `cannot-tell` |
| The tick comes 6 seconds before three apps are seen down (14:27:45 on 12-25) | first read: `not-yet`. The second read sees them: held |
| Three apps have been broken for days | they do not count: `failed`, as if nothing were down |

**Apps that were broken before (added 2026-12-31).** A check counts only if it passed at least once since 24 hours before the merge. Without
this, three broken apps would switch the lane's blame off for good. Two simpler rules are wrong (ran): "passed earlier in the 45 minutes"
blames seerr in the middle of the outage of 11-09, and "passed in the 24 hours before the tick" calls a Traefik update that broke every app
`verified` a day later. In 90 days no check was red for 24 hours. Two new ones had not passed yet, for two minutes. The query is by key,
because each restart of Gatus leaves a stored series behind; live it took 0.03 s for 69 checks.

## 4. While the lane holds

- **How long:** no fixed limit. Every tick reads again. 45 minutes without three apps down together end it.
- **Still broken then:** `failed`, and the revert is owed (ran for the check, a crash loop and a pod that stays not Ready). The hold keeps
  which pods were Ready before it, and forgets their restarts during it.
- **What stays failed after the outage** (a finished Job, an alert, a HelmRelease that gave up) is judged by the time it happened. It may never
  go away by itself, so the item stays held and the next morning message asks a person.
- **Log:** `not charged, something shared may be down: #4869`; the record names the apps and the minute.
- **Morning message:** if the hold is still open at the end of the night, it names the update under `CHECKING`: `#4869 seerr: held: 4 other
  apps were down too`. An update that broke four apps does not read as only "still being checked".
- **A person's matter:** by the existing rule, open on 2 nights and 8 ticks. For a shared part, and for what stays failed, already in the next
  morning message, under `NEED YOU`. Never early for a recovery: that would end it as `recovery-failed`.
- **Other merges:** none. An unverified lane merge already holds the lane (`upgrade-history.mjs` 326-362; ran).

## 5. The pilot path

Same gap, wider: one failed read of anything is enough, the app check too. **I left it as it is**; its records are byte for byte the same
(ran, 20 records). The smallest change would be to drop `!cand.pilot` in one line, so that a pilot's failure is held too. Its one-read rule
stays. This needs a decision, because every live merge today is a pilot.

## 6. Second half: real checks for the shared parts

None of them needs a new route, port or network rule: Gatus is in the cluster, and no policy blocks it from these services (ran). **Each new
check can page, after the usual 10 failures, so each needs approval.** Each new name also needs its line in `gatus_endpoints`. Not tried.

| Part | Signal today | Missing | Smallest real check |
| --- | --- | --- | --- |
| Traefik, both | DNS name only; no metrics | does it answer | HTTPS to its service, unknown host, expect 404 |
| Cloudflare tunnel | metrics (`cloudflared_tunnel_ha_connections`), no alert; outside checks of 10 apps | the tunnel's own state | `/ready` on its service, port 8080, expect 200 |
| Rook | DNS name; `ceph_health_status` with many alerts | the dashboard's answer | HTTP to the dashboard service, expect 200. Says nothing about storage: the alerts do |
| rgw | DNS name; `ceph_rgw_*` metrics, no alert | does it answer | HTTP to its service without login, expect 200 |
| Prometheus | DNS name; many alerts, which it must send itself | does it answer | `/-/ready` on port 9090, expect 200 |
| Alertmanager | HTTPS, but only `[STATUS] < 500`: **no answer counts as good** | a lower bound | add `[STATUS] >= 200`; one line, no new check |

## Limits

- Fewer than 3 other apps down is not seen: a registry, one app's own database, the GPU node. Two reads help only when it is short.
- An ordinary app that itself breaks three others is held until the person rule applies. The morning message names it.
- A real crash loop, restart, alert or failed Job is charged one tick (15 minutes) later than today.
- A restart in an outage that no tick saw, for example by day, is still charged if the soak was open: a restart is counted, not timed (ran).
- When Prometheus gives no answer, the morning message only counts the update as still being checked.
- An app that broke less than 24 hours before the merge, or after it, for its own reasons still counts for as long as it is down.
- An outage that is already more than 24 hours old at the merge no longer protects an update: a check that has not passed since then does not
  count. The longest red run of any check in 90 days was 2.9 hours.
- Three apps that pass at least once in 24 hours and fail most of the time still hold the blame. The morning message then names the update
  for a person.
- An outage counts from its third app. On 11-09 qbittorrent and slskd failed half an hour before the third, probably for the same reason. Had
  one of them just been updated, it would have been charged.

## Decisions (coordinator, 2026-12-30)

1. A shared part whose own pods fail while other apps are down: `cannot-tell` and a person. On 12-25 authentik crash looped for a reason that
   was not its own.
2. A critical alert of a part the app only depends on: always `cannot-tell`. Before, it was `failed`.
3. The pilot stays as installed (section 5).
4. Section 6 stays a design; nothing of it is built here.
