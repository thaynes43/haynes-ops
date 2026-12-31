# CP-02 saved queries

The baseline is **2026-10-31T22:33:58Z through 2026-11-30T22:33:58Z**. Timestamps in this file are UTC. Prometheus range vectors are left-open and right-closed. For Loki log queries use the explicit start and end arguments and retain timestamps in the same left-open, right-closed interval. A boundary timestamp of a consecutive chunk belongs to one chunk. No success marker from these queries fell exactly on an endpoint.

Through Grafana MCP, Prometheus uses datasource UID `prometheus` and Loki uses `loki`. The Grafana API tool can use `GET /api/datasources/proxy/uid/prometheus/api/v1/query` for Prometheus or `GET /api/datasources/proxy/uid/loki/loki/api/v1/query_range` for Loki ranges. For Loki instant queries use the same Loki path with `query` in place of `query_range` and supply `time`. URL-encode the query and supply the parameters indicated below. Use the jq filter in the API request so the response omits identifying labels and unneeded fields. Run requests serially.

## AM-01 · Alertmanager notification attempts and terminal failures

Run over 2026-10-31T22:33:58Z to 2026-11-30T22:33:58Z. Run each PromQL expression as an instant query at the end.

```promql
sum(increase(alertmanager_notifications_total{integration="pushover"}[30d]))
sum(increase(alertmanager_notifications_failed_total{integration="pushover"}[30d]))
```

The expressions returned 475.03216832635815 and 140.00523091280212. Prometheus extrapolates `increase()`. AM-02 counts the observed integer counter changes.

## AM-02 · Alertmanager requests, receipts and daily breakdown

Run each pair of timestamps in the table separately. For each pair run both selectors as instant queries at the end, with two minutes before the start included for the baseline sample.

| Start | End | Notification attempts / terminal failures | Requests / request failures / accepted |
| --- | --- | ---: | ---: |
| 2026-10-31T22:33:58Z | 2026-11-10T22:33:58Z | 313 / 140 | 2,952 / 2,779 / 173 |
| 2026-11-10T22:33:58Z | 2026-11-20T22:33:58Z | 84 / 0 | 84 / 0 / 84 |
| 2026-11-20T22:33:58Z | 2026-11-30T22:33:58Z | 78 / 0 | 78 / 0 / 78 |
| **Total** | | **475 / 140** | **3,114 / 2,779 / 335** |

```promql
{__name__=~"alertmanager_notifications_total|alertmanager_notifications_failed_total",integration="pushover"}[10d2m]
{__name__=~"alertmanager_notification_requests_total|alertmanager_notification_requests_failed_total",integration="pushover"}[10d2m]
```

The jq filter below uses `START_EPOCH`, the UTC start of the selected row in epoch seconds. The starts are `1793486038`, `1794350038` and `1795214038`. These can also be obtained with `date -u -d '<UTC start>' +%s`.

```jq
.data.result | map({
  kind: (if (.metric.__name__ | endswith("_failed_total")) then "failure" else "attempt" end),
  events: (reduce .values[] as $s ({prev:null, events:[]};
    ($s[1]|tonumber) as $v
    | if .prev == null then .
      elif $v > .prev and $s[0] > START_EPOCH then .events += [[$s[0],$v-.prev]]
      elif $v < .prev and $v > 0 and $s[0] > START_EPOCH then .events += [[$s[0],$v]]
      else . end
    | .prev=$v) | .events)
})
```

Sum each kind across all returned series. For the request selector, sum positive request deltas and subtract failed request deltas at the same scrape timestamp across the replicas. The requests selector gives 335 accepted, 162 day and 173 night. Assign each timestamp to its America/New_York local date and to night if its local hour is at least 23 or less than 7. The scrape interval is about one minute, so the assigned minute can differ from actual delivery near a boundary. This accounts separately for series that replace a replica or restart within a series. An unobserved change between the last scrape and turnover is outside the evidence.

For the November 9 local-date check, retain scrape timestamps from 2026-11-09T05:00:00Z through 2026-11-10T04:59:59.999Z from the first row. It gives 185 notification attempts, 138 terminal failures, 2,813 requests, 2,766 failed requests and 47 accepted. The measured peak of 52 uses LG-01 and KP-01 on the same date.

## LG-01 · Upgrade-agent successful push markers

Run over 2026-10-31T22:33:58Z to 2026-11-30T22:33:58Z. Loki `query_range` with `direction=forward`, `limit=1000` and jq `.data.result | map(.values) | add // []`. The pipeline emits marker classes and alert names only.

```logql
{namespace="upgrade-agent",pod=~"alert-responder-.*|upgrade-health-gate-.*|dev-env-ops-.*"} |~ `paged: |event=rc .*paged=esc|ops-digest: sent` | regexp `(?P<event>paged: \[responder\]|paged: (?:critical|low|warning) |paged=esc|ops-digest: sent|paged: )[ ]*(?P<kind>[A-Za-z][A-Za-z0-9_:-]*)?` | __error__="" | event!="" | label_format safe=`{{ if eq .event "paged: [responder]" }}{{.kind}}{{ else if eq .event "paged: critical " }}{{ if or (eq .kind "flux") (eq .kind "pods") (eq .kind "eso") (eq .kind "ceph") (eq .kind "shepherd") }}{{ .kind }}{{ else }}other{{ end }}{{ else }}-{{ end }}` | line_format `{{.event}}|{{.safe}}` | keep event,safe
```

Count each timestamp as one success. Map the returned markers as follows.

| Class | Sender | Priority | Day / night | Count |
| --- | --- | ---: | ---: | ---: |
| Responder page | alert-responder | 0 | 23 / 10 | 33 |
| Critical gate page | health-gate | 1 | 2 / 3 | 5 |
| Warning gate page | health-gate | 0 | 0 / 2 | 2 |
| Low gate page | health-gate | -1 | 0 / 13 | 13 |
| Watcher page and escalation page | dev-env-ops | 0 | 10 / 3 | 13 (7 watcher, 6 escalation) |
| Digest sent | ops-digest | -1 | 30 / 0 | 30 |

The query returned 96 markers. Apply the AM-02 local-time conversion to individual timestamps. For the volume table, add AM-02, LG-01 and KP-01, giving day/night **243 / 205**, total **448**, and **448 / 30 = 14.93** per day. For the November 17/18 method check, apply the separate 2026-11-17T21:30:00Z to 2026-11-18T13:00:00Z filter to these same rows. See the report for the result.

For the watcher tier of the noise ranking, run the following instant Loki query at 2026-11-30T22:33:58Z, window start 2026-10-31T22:33:58Z. It returns 7 `login-expiring` success markers.

```logql
sum by (kind) (count_over_time({namespace="upgrade-agent",pod=~"dev-env-ops-.*"} |= "paged: " | label_format kind=`{{ if contains "paged: spawn failed" __line__ }}spawn{{ else if contains "paged: session lost" __line__ }}session-lost{{ else if contains "paged: claude SETUP TOKEN rejected" __line__ }}setup-token-rejected{{ else if contains "paged: Claude Max login REJECTED" __line__ }}login-rejected{{ else if contains "paged: Claude Max login expiring" __line__ }}login-expiring{{ else }}other{{ end }}` [30d]))
```

## KP-01 · Keeper push ledgers and live reminder delivery status

Run over 2026-10-31T22:33:58Z to 2026-11-30T22:33:58Z. For a rerun, keep the timestamps fixed. The data source is a mutable ConfigMap or status snapshot.

```bash
kubectl -n dev-env-system get cm dev-env-keeper-notices dev-env-keeper-ask-notifications -o json |
  jq '[.items[].data["pages.json"] | fromjson |
       .records[] | select(.state == "sent"
         and .lastAttemptAt > "2026-10-31T22:33:58Z"
         and .lastAttemptAt <= "2026-11-30T22:33:58Z") |
       {at:.lastAttemptAt,source,priority,n:.sentCount,attempts}]'

kubectl -n dev-env-system get reminders -o json |
  jq '[.items[].status.deliveries[]? | select(.state == "sent"
        and (.target | ascii_downcase | contains("pushover"))
        and .updatedAt > "2026-10-31T22:33:58Z"
        and .updatedAt <= "2026-11-30T22:33:58Z") |
       {at:.updatedAt,attempts}]'
```

The query returned 10 notice successes (4 critical, 4 resolved, 2 warning), 4 ask successes, 3 retained reminders, one attempt per record. Notices plus asks split 13 day and 1 night. All 3 reminders observed were daytime. The notices ledger starts 2026-10-28T19:45:24.42510844Z. The asks ledger starts 2026-11-10T02:59:07.995677553Z. `kubectl -n dev-env-system get cm dev-env-keeper-summon-pages -o json | jq '.data // {} | length'` returned 0 data keys. The keeper deployment args showed the ask and reminder flags enabled and no summon pager flag. The recorded reminder priority and full historical reminder coverage are **Unknown**.

## CR-01 · Critical firing label sets

Run over 2026-10-31T22:33:58Z to 2026-11-30T22:33:58Z. Evaluate instant at end.

```promql
count by (alertname) (
  present_over_time(ALERTS{alertstate="firing",severity="critical"}[30d])
)
```

The query returned 249 label sets across 26 names, including 193 for FluxReconciliationFailure. The by-name values are in the critical-firings table.

## CR-02 · Critical episode and coverage queries

Run over 2026-10-31T22:33:58Z to 2026-11-30T22:33:58Z. Run each selector separately as an instant query at the end, using the Grafana API tool. They return raw range vectors to Grafana. Use the jq projection below so Grafana emits only alert names and run times.

```promql
ALERTS{alertstate="firing",severity="critical",alertname!="FluxReconciliationFailure"}[30d]
ALERTS{alertstate="firing",severity="critical",alertname="FluxReconciliationFailure"}[30d]
ALERTS{alertstate="firing",alertname="Watchdog"}[30d]
```

```jq
.data.result | map({alert:.metric.alertname, runs: (reduce .values[] as $s ({last:null, spans:[]}; if .last == null or (($s[0] - .last) > 90) then .spans += [[$s[0], $s[0]]] else .spans[-1][1] = $s[0] end | .last=$s[0]) | .spans)})
```

For Flux only, add this field to the object. The two config object names are in the public repo. Publish only the derived case tag.

```jq
context: (if .metric.name == "dev-env-h7-metadata-audit" then "h7"
          elif .metric.name == "studio-render" then "studio" else "" end)
```

The query returned 56 non-Flux label sets with 121 raw runs, 193 Flux label sets with 208 raw runs. Watchdog had 6 runs, with first sample 2026-10-31T22:34:14.649Z and last sample 2026-11-30T22:33:44.649Z. Its gaps ran between these last and next first samples.

| Last sample before gap | First after gap |
| --- | --- |
| 2026-11-03T12:42:14.649Z | 2026-11-03T12:48:14.649Z |
| 2026-11-06T03:54:44.649Z | 2026-11-06T03:58:14.649Z |
| 2026-11-10T05:41:44.649Z | 2026-11-10T05:44:44.649Z |
| 2026-11-11T04:02:44.649Z | 2026-11-11T04:05:44.649Z |
| 2026-11-26T17:18:44.649Z | 2026-11-26T17:24:14.649Z |

For each label set, merge adjacent runs if the earlier end is within 90 seconds of a Watchdog gap start and the later start is within 90 seconds of that same gap end. For Flux, also use gaps derived from the raw H7 run list as eligible gaps. A gap runs from the end of one H7 run to the start of the next. The pre-existing explicit hold supplies continuity for that sentinel.

Count resulting runs by alert name. Subtract CR-01's label sets from the count for observed additional firing episodes. The result is **304 episodes, 55 above one per label set**. The four last samples within 90 seconds of the study end count as still firing in this measurement. The remaining 300 cease appearing before that. For the Flux storm count, retain Flux episode starts from 2026-11-09T10:00:00Z through 2026-11-09T11:59:59.999Z. The result is **184** starts in that window out of **199** Flux label episodes in the baseline. Ranking and owner joins use OW-01.

## LG-02 · Responder evidence and known repeat cases

Run over 2026-10-31T22:33:58Z to 2026-11-30T22:33:58Z. Loki `query_range` with `direction=forward`, `limit=1000` and the jq filter below. Loki emits only the event class, alert name, an action class and the unit member count. Grafana groups by the log-producing pod and discards its name.

```logql
{namespace="upgrade-agent",pod=~"alert-responder-.*"} |~ ` claimed — summoning read-only diagnosis| diagnosis \(| PAGE-SUPPRESSED \(| HANDED OFF \(| HELD \(| diagnosis produced no report` | regexp ` (?:unit (?P<unit>[A-Za-z][A-Za-z0-9_:]*) \([A-Za-z]+ n=(?P<members>[0-9]+)[^)]*\): claimed|(?P<event>diagnosis|PAGE-SUPPRESSED|HANDED OFF|HELD) \((?P<alert>[A-Za-z][A-Za-z0-9_:]*)\):(?P<tail>.*)|(?P<failed>diagnosis produced no report))` | __error__="" | label_format safe_event=`{{if .unit}}unit{{else if .failed}}diagnosis-failed{{else}}{{.event}}{{end}}`, safe_alert=`{{if .unit}}{{.unit}}{{else}}{{.alert}}{{end}}`, action=`{{ if contains "action: none" (lower .tail) }}none{{ else if contains "action: urgent" (lower .tail) }}urgent{{ else if contains "action: investigate" (lower .tail) }}investigate{{ else if contains "self-resolved during diagnosis" .tail }}self-resolved{{ else }}unknown{{ end }}` | line_format `{{.safe_event}}|{{.safe_alert}}|{{.action}}|{{.members}}` | keep pod,safe_event,safe_alert,action
```

```jq
.data.result | group_by(.stream.pod) | map(map(.values) | add | sort_by(.[0]))
```

The query returned 61 units with diagnosis records, 141 markers in total. Member sizes were 57 singletons and four units of 4, 7, 9 and 10. Seventeen diagnosis records for seven alert names have no matching alert name in CR-01. After the OW-01 join, 13 diagnosis records with a CR-01 alert name have ambiguous or absent member matches. Collect their alert names and times without assigning them to episodes.

Find successful responder markers in LG-01 within four seconds after their diagnosis time for the same alert. The November 18 window in TA-01 gives two responder and two gate successes for the single documented Flux incident. One success per sender is the initial observed page. This leaves **two** confirmed repeat sends. The two responder times 2026-11-05T14:50:32.530Z and 2026-11-06T04:00:46.651Z time-match one MediaAutomationJobFailed run, giving **one** additional observed repeat with a temporal match. Responder push counts by alert are the LG-01 marker count grouped by its allowed alert name. It gives **12** DevEnvRescueFailed, **4** FluxReconciliationFailure, **5** MovieRoomSonosUnhealthy and **2** MediaAutomationJobFailed. LG-01's critical gate `flux` class gives **5**.

## OW-01 · Ownership, outcomes, latency and longest gaps

Run over 2026-10-31T22:33:58Z to 2026-11-30T22:33:58Z. Use the CR-02 episode rows, LG-02 diagnosis units and the retained evidence queries below. These snapshots can lose records after their configured retention periods.

```bash
set -o pipefail
kubectl -n upgrade-agent get cm upgrade-work-orders -o json | jq -c '
  def iso: if (type=="number" or (type=="string" and test("^[0-9]+$"))) then tonumber|todateiso8601 else null end;
  .data | to_entries | map(select(.key|test("^(rem|esc)-")) | .key as $key
   | .value|fromjson | (.alert | if type=="string" then try fromjson catch null else . end) as $a
   | {lane:($key|split("-")[0]),alert:($a.labels.alertname // null),startsAt:$a.startsAt,source,status,created:(.created|iso),updated:(.updated|iso)})'
```

Retain rows with creation inside the baseline. This returned **3** remediation orders and **4** escalation orders. The three named remediation orders have two `done` and one `escalated` outcomes. The escalated case has a related failed escalation, before the human recovery in OP 884. The `upgrade-work-orders` source has 14-day retention for digested terminal records. For the live responder and remediation claim state, use this read-only projection, applying the window to epoch-based `first_seen`.

```bash
kubectl -n upgrade-agent get cm alert-responder-state upgrade-remediation-state -o json |
  jq '[.items[] | .metadata.name as $name |
       {name:$name, records:[.data // {} | to_entries[] | .value | fromjson? |
        (.first_seen | tonumber?) as $t |
        select($t > 1793486038 and $t <= 1796078038) |
        {at:($t | todateiso8601),alertname,attempted,result,pageCount:.count}]}]'
```

The responder snapshot had 20 alert or cooldown claim rows and 8 page bucket rows, each with count 1. The remediation snapshot had 3 coordination records, all with result `none`. These sources support retention and claim coverage. They do not by themselves prove diagnosis or incident recovery. The responder prunes state older than 168 hours.

### Episode-to-record query

1. Index episodes by alert name and first/last sample. Match retained remediation orders by alert name and exact `startsAt` equal to the first sample, allowing a 2 ms rounding tolerance. When the order timestamp is recorded only to the second and the same alert's diagnosis agrees to that second, use the diagnosis time. Read the order's terminal result and apply a better-evidenced case outcome if present.
2. For each LG-02 job, pair the claim and diagnosis for the same alert inside that job. Candidate episodes have the same name, a first sample at or before the claim and a last sample within 30 seconds before the claim or later. Exclude H7, which is held by the responder configuration. A one-member unit with one candidate time-matches that episode. For a multi-member unit, attach the diagnosis to the entire set only if the candidate count equals the member count. This matches 7 Flux episodes to 2026-11-01T03:40:28.365Z, 10 etcd episodes to 2026-11-05T14:35:03.574Z, and 4 BlackboxProbeFailed episodes to 2026-11-09T10:59:54.643Z. Preserve an Unknown for individual unmatched members of larger cohorts.
3. Apply the independently documented matches in the next table. The time is the first visible applicable record in that source. For each episode keep its earliest attributable record. A timestamped claim without a diagnosis, order or tracker record does not qualify.
4. Count matched and unmatched rows, including multiplicities. For each matched row with a first sample more than 90 seconds after the study start and a record time at or after that sample, subtract first sample from record time. Collapse rows with identical alert name, record time and record type to one delay using their earliest first sample. Use nearest-rank percentiles. For the unmatched ranking, group identical alert names and timestamps, sort by descending last minus first sample, then by earliest first sample and alert name. Take the first ten. For the boundary-censored row, the span is a lower bound.

| Case evidence | Match condition | First applicable UTC record in that source |
| --- | --- | --- |
| haynes-ops #3934 and OP 769 | CR-02 H7 context, which predates the baseline | 2026-10-14T21:39:27Z (issue creation) |
| OP 891 and haynes-ops #4951 | CR-02 studio context, corroborated by LG-02 diagnoses at 02:50 and 08:50 on Nov 18 and the gate escalation | 2026-11-18T02:50:29.409Z (diagnosis) |
| OP 891, then OP 892 | PVEExporterNoData with the November 17 onset | 2026-11-18T12:56:41.558Z (OP 891 creation) |
| OP 892 | November 19 PVENodeDown for the exact tracker target after metrics resumed. The November 29 recurrence follows documented recovery and keeps Unknown ownership. | 2026-11-18T12:57:23.942Z (OP 892 creation, before the November 19 signal) |
| OP 772 and OP 891 | Match the two rescue cases by session label in both trackers. The public inventory uses only the boolean match, alert name and timestamps. Two earlier label sets and two later label sets match the same two cases. | 2026-11-12T11:03:24.185Z (OP 772 creation for both; an earlier LG-02 diagnosis appears for one) |
| OP 328 | SmartDeviceCriticalWarning and SmartDeviceTestFailed on the NVMe target tracked before the cutoff. Six label episodes are linked. | 2026-10-31T05:16:43.965Z (OP 328 creation) |
| haynes-ops #4663, OP 473 | November 5 etcdDatabaseQuotaLowSpace at the time of the documented quota incident. The gRPC cohort has an earlier diagnosis under step 2. | 2026-11-05T14:35:50Z (issue creation) |

For the tracker date and history projection, use `opwork show <id> --history | sed -nE 's/^  \[([0-9]+) ([^]]+)\].*/\1 \2/p'` for OP 328, 473, 772, 769, 884, 891 and 892, one at a time. Read the stated case facts from the relevant records and publish only the result of the match. Use `gh issue view 4663 --json number,createdAt,closedAt,state` for the quota issue. The other GitHub verification requests are in HI-01 and TA-01.

To reproduce the tracker-to-target check, use the corresponding CR-02 selector restricted to `alertname="DevEnvRescueFailed"`, `alertname="PVENodeDown"` or `alertname=~"SmartDeviceCriticalWarning|SmartDeviceTestFailed"`. Add a boolean field to the same jq projection. For the rescue check, read the two session names from the DevEnvRescueFailed row in OP 891, verify that both are named in OP 772, and use `(.metric.session as $s | TRACKER_CASE_NAMES | index($s) != null)`. Supply the names as a temporary JSON array and retain only the match count. For PVE use `(.metric.id == "node/pve04")`, the public target in OP 892. For SMART use `(.metric | any(.[]; test("haynestower";"i"))) and (.metric | any(.[]; test("(^|/)nvme[01]$")))` to match the tracked host and NVMe device from OP 328.

The query returned 59 matched and 245 Unknown among 304 label episodes. The matched records consist of 17 direct ties, 21 unique single-member time matches and 21 cohort member matches. The 30 deduplicated measurable onsets give minimum 28s, median 5m 41s, p90 5h 12m and maximum 162h 46m. The PVEExporterNoData difference is 19h 39m 23s. The unmatched order by duration is in the report.

## TA-01 · Tom action classification and November 17 replay

Use the baseline from 2026-10-31T22:33:58Z to 2026-11-30T22:33:58Z and the historical replay from 2026-11-17T21:30:00Z to 2026-11-18T13:00:00Z. Re-run LG-01 with the replay window, or filter its full-window rows by timestamp. It returns **9** independent send markers, including the dev-env-ops gate escalation at 2026-11-18T09:01:31.970Z.

For the CephOSDDownHigh match, use Loki `query_range` over the baseline with the LG-01 parameters.

```logql
{namespace="upgrade-agent",pod=~"dev-env-ops-.*"} |= "event=rc" |= "paged=esc" | regexp `key=esc-(?P<lane>gate|rem|shepherd)-[0-9a-f]+` | lane!="" | line_format `escalation|{{.lane}}` | keep lane
```

It returns 6 escalation events, including one remediation escalation at 2026-11-17T19:07:03.832Z shortly after the OW-01 remediation order escalated. Verify the required decisions and human recovery in OP 884 (journals 8850 and 8851). Verify the second Yes, at 2026-11-17T23:50:39.609Z, against the MovieRoomSonosUnhealthy outcome in OP 891.

For the Cilium and studio completion checks, use this public GitHub metadata query.

```bash
gh api graphql -f query='query {
  repository(owner:"thaynes43",name:"haynes-ops") {
    studio:pullRequest(number:4951){number mergedAt mergedBy{login __typename} reviews(first:30){nodes{state submittedAt author{login}}}}
    cilium:pullRequest(number:4939){number mergedAt mergedBy{login __typename} reviews(first:30){nodes{state submittedAt author{login}}}}
  }
}' --jq '.data.repository | map_values({number,mergedAt,mergeActorKind:.mergedBy.__typename,tomMerged:(.mergedBy.login=="thaynes43"),reviewsByTom:[.reviews.nodes[]|select(.author.login=="thaynes43")|{state,submittedAt}]})'
```

Both results were bot merges with zero Tom reviews. The merge times were 2026-11-18T05:09:02Z and 2026-11-18T13:03:48Z. `gh pr view 4933 --json number,createdAt,closedAt,mergedAt` confirms the original follow-up closed without merge at 2026-11-18T13:04:18Z. The replacement is #4951.

Apply the report's Yes, No and Unknown rules to the joined receipts. **No = 30 digest + 13 morning summary + 4 resolved keeper + 5 studio + 1 shepherd = 53**. **Yes = 2**, both above. Subtract from AM-02 + LG-01 + KP-01 and the residual is **393 Unknown**. The confirmed minimum among measured pushes is **2 ÷ 448 = 0.45%**. The overall fraction is Unknown because of the unclassified pushes and missing senders.

## FL-01 · Failure markers and Gatus coverage

For Alertmanager failure markers, run an instant Loki query at 2026-11-10T05:00:00Z, window start 2026-11-09T05:00:00Z. This is the New York November 9 local date.

```logql
sum by (failure) (count_over_time({namespace="observability",pod=~"alertmanager-.*"} |= "pushover" |~ `Notify failed|Notify attempt failed` | label_format failure=`{{ if or (contains "no such host" __line__) (contains "server misbehaving" __line__) }}dns{{ else if or (contains "i/o timeout" __line__) (contains "Client.Timeout" __line__) }}connect-timeout{{ else if contains "connection reset by peer" __line__ }}connect-reset{{ else if contains "connection refused" __line__ }}connect-refused{{ else if or (contains "network is unreachable" __line__) (contains "no route to host" __line__) }}network-unreachable{{ else if or (contains "tls:" __line__) (contains "x509:" __line__) }}tls{{ else if contains "EOF" __line__ }}eof{{ else if or (contains "context deadline exceeded" __line__) (contains "context canceled" __line__) }}context{{ else if contains "unexpected status code" __line__ }}http{{ else }}other{{ end }}` [1d]))
```

The query returned 2,720 connect timeout markers and 14 DNS markers. The lack of a push receipt prevents converting warning and error log markers into deliveries. The 2,766 failed request increments on the same date are AM-02.

For the Flux storm log check, run an instant Loki query at 2026-11-09T12:00:00Z, window start 2026-11-09T10:00:00Z.

```logql
sum by (family) (count_over_time({namespace="flux-system",pod=~"source-controller-.*|kustomize-controller-.*|helm-controller-.*"} |~ `i/o timeout|context deadline exceeded|no such host|TLS handshake timeout|gitrepository.*not ready|GitRepository.*not ready` | label_format family=`{{ if contains "no such host" __line__ }}dns{{ else if contains "i/o timeout" __line__ }}io-timeout{{ else if contains "TLS handshake timeout" __line__ }}tls-timeout{{ else if contains "context deadline exceeded" __line__ }}deadline{{ else }}source-not-ready{{ end }}` [2h]))
```

The query returned 496 I/O timeout markers. These corroborate timing and do not identify the root cause of each Flux episode.

For Gatus, run each instant Loki query at 2026-11-30T22:33:58Z, window start 2026-10-31T22:33:58Z.

```logql
sum by (kind) (count_over_time({namespace="observability",pod=~"gatus-.*"} |= "pushover alert" |~ `Sending (initial |reminder )?pushover alert` | label_format kind=`{{ if contains "Sending initial pushover alert" __line__ }}initial{{ else if contains "Sending reminder pushover alert" __line__ }}reminder{{ else if contains "has been RESOLVED" __line__ }}resolved{{ else }}trigger-info{{ end }}` [30d]))

sum by (kind) (count_over_time({namespace="observability",pod=~"gatus-.*"} |= "Failed to send an alert" | label_format kind=`{{ if contains "Client.Timeout" __line__ }}timeout{{ else if contains "i/o timeout" __line__ }}timeout{{ else if contains "no such host" __line__ }}dns{{ else if contains "status code" __line__ }}http{{ else }}other{{ end }}` [30d]))
```

The query returned 384 initial attempt, 2 reminder attempt and 12 resolved attempt markers. Discard the 386 redundant trigger-info markers. The second query returned 372 failure markers, all timeouts. Those failure markers lack a provider label. Gatus success and resolved delivery counts are Unknown.

For Loki coverage, run the following instant query over 2026-10-31T22:33:58Z to 2026-11-01T02:33:58Z, then over 2026-11-30T18:33:58Z to 2026-11-30T22:33:58Z. Evaluate at each end.

```logql
sum by (lane) (count_over_time({namespace="upgrade-agent",pod=~"alert-responder-.*|upgrade-health-gate-.*|dev-env-ops-.*"} | label_format lane="upgrade-agent" [4h]) or count_over_time({namespace="observability",pod=~"alertmanager-.*"} | label_format lane="Alertmanager" [4h]) or count_over_time({namespace="observability",pod=~"gatus-.*"} | label_format lane="Gatus" [4h]))
```

The first probe returned 328 upgrade-agent and 14,880 Gatus log entries, with no Alertmanager entries. The final probe had 310 upgrade-agent, 15,120 Gatus and 1 Alertmanager entry. These probes show coverage at the boundaries for upgrade-agent and Gatus. They cannot prove a complete stream between boundaries. Sorting LG-01's 96 success timestamps gives 2026-11-01T00:17:06.647Z through 2026-11-30T11:30:03.956Z.

## HI-01 · Recheck the November 18 readings

Use the original cuts below, separately from the study window.

| UTC start | UTC end | Query | Returned |
| --- | --- | --- | ---: |
| 2026-10-19T14:34:00Z | 2026-11-18T14:34:00Z | AM-01 first expression | 555.063390563755 |
| 2026-11-11T14:34:00Z | 2026-11-18T14:34:00Z | AM-01 first expression with `[7d]` | 59.005759256870725 |
| 2026-11-09T00:00:00Z | 2026-11-10T00:00:00Z | AM-01 first expression with `[1d]` | 185.12856150104238 |
| 2026-11-09T05:00:00Z | 2026-11-10T05:00:00Z | AM-01 first expression with `[1d]` | 185.12856150104238 |
| 2026-10-19T14:34:00Z | 2026-11-18T14:34:00Z | CR-01 | 194 FluxReconciliationFailure, followed by 10 etcdHighNumberOfFailedGRPCRequests |
| 2026-11-11T14:34:00Z | 2026-11-18T14:34:00Z | Loki instant expression below | 12 |

```logql
sum(count_over_time({namespace="upgrade-agent"} |= "paged: "[7d]))
```

For pre-window case dates, look up the four immutable GitHub creation timestamps. The table uses each issue's creation as the historical event, and the baseline cutoff as the comparison boundary.

```bash
gh api graphql -f query='query {
  repository(owner:"thaynes43",name:"haynes-ops") {
    a:issue(number:4157){number createdAt closedAt state}
    b:issue(number:3934){number createdAt closedAt state}
    c:issue(number:2976){number createdAt closedAt state}
    d:issue(number:2884){number createdAt closedAt state}
  }
}' --jq '.data.repository'
```

The creation timestamps were #4157 2026-10-21T04:20:52Z, #3934 2026-10-14T21:39:27Z, #2976 2026-09-19T14:57:48Z, #2884 2026-09-13T02:14:47Z.
