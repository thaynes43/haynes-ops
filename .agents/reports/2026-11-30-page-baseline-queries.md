# CP-02 saved queries

The baseline is **2026-10-31T22:33:58Z through 2026-11-30T22:33:58Z**. Timestamps in this file are UTC. Prometheus range vectors are left-open and right-closed. For Loki log queries use the explicit start and end arguments and retain timestamps in the same left-open, right-closed interval. A boundary timestamp of a consecutive chunk belongs to one chunk. No success marker from these queries fell exactly on an endpoint.

Use the existing Grafana datasource credentials. Through Grafana MCP, Prometheus uses datasource UID `prometheus` and Loki uses `loki`. The Grafana API tool can use `GET /api/datasources/proxy/uid/<uid>/api/v1/query` for Prometheus or `GET /api/datasources/proxy/uid/loki/loki/api/v1/query_range` for Loki. URL-encode the query and supply the parameters indicated below. Use the jq filter in the API request so the response omits identifying labels and unneeded fields. Run requests serially.

## AM-01 · Alertmanager notification attempts and terminal failures

**Window:** 2026-10-31T22:33:58Z to 2026-11-30T22:33:58Z. Run each PromQL expression as an instant query at the end.

```promql
sum(increase(alertmanager_notifications_total{integration="pushover"}[30d]))
sum(increase(alertmanager_notifications_failed_total{integration="pushover"}[30d]))
```

**Returned values:** 475.03216832635815 and 140.00523091280212. Prometheus extrapolates `increase()`. AM-02 counts the observed integer counter changes.

## AM-02 · Alertmanager requests, receipts and daily breakdown

**Windows:** each pair in the table is a separate request. For each pair run both selectors as instant queries at the end, with two minutes before the start included for the baseline sample.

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

**Window:** 2026-10-31T22:33:58Z to 2026-11-30T22:33:58Z. Loki `query_range` with `direction=forward`, `limit=1000` and jq `.data.result | map(.values) | add // []`. The pipeline emits marker classes and alert names only.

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

**Returned:** 96 markers. Apply the AM-02 local-time conversion to individual timestamps. For the volume table, add AM-02, LG-01 and KP-01, giving day/night **243 / 205**, total **448**, and **448 / 30 = 14.93** per day. For the November 17/18 method check, apply the separate 2026-11-17T21:30:00Z to 2026-11-18T13:00:00Z filter to these same rows. See the report for the result.

## KP-01 · Keeper push ledgers and live reminder delivery status

**Window:** 2026-10-31T22:33:58Z to 2026-11-30T22:33:58Z. For a rerun, keep the timestamps fixed. The data source is a mutable ConfigMap or status snapshot.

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

**Returned:** 10 notice successes (4 critical, 4 resolved, 2 warning), 4 ask successes, 3 retained reminders, one attempt per record. Notices plus asks split 13 day and 1 night. All 3 reminders observed were daytime. The notices ledger starts 2026-10-28T19:45:24.42510844Z. The asks ledger starts 2026-11-10T02:59:07.995677553Z. `kubectl -n dev-env-system get cm dev-env-keeper-summon-pages -o json | jq '.data // {} | length'` returned 0 data keys. The keeper deployment args showed the ask and reminder flags enabled and no summon pager flag. The recorded reminder priority and full historical reminder coverage are **Unknown**.

## CR-01 · Critical firing label sets

**Window:** 2026-10-31T22:33:58Z to 2026-11-30T22:33:58Z. Evaluate instant at end.

```promql
count by (alertname) (
  present_over_time(ALERTS{alertstate="firing",severity="critical"}[30d])
)
```

**Returned:** 249 label sets across 26 names, including 193 for FluxReconciliationFailure. The by-name values are in the critical-firings table.
