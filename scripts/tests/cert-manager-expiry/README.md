# OP564 · Certificate expiry alerts

`run.py` reads the rules from
`kubernetes/main/apps/cert-manager/cert-manager/app/prometheusrule.yaml` and runs 27
promtool cases against them. The reasons for the limits are in that file.

```bash
PROMTOOL=/path/to/promtool python3 scripts/tests/cert-manager-expiry/run.py
```

Needs Python 3.11+, yq v4 and promtool 3.16.0 (the deployed Prometheus version). No CI
workflow runs it, so run it after each change to the rules.

Scrapes are 1 minute and evaluations 30 seconds apart, as deployed. Each case checks every
evaluation (the one-day case every 5 minutes): the number of firing alerts, and the name,
severity and certificate of each. The silent cases also check which alerts are pending.

| Group | Cases |
| --- | --- |
| Healthy | The 15 live certificates of 2026-12-28 (`certificates.csv`), for one day |
| Normal renewal | 90, 64 and 45-day lives, a 64-day renewal that needs four tries, a new certificate |
| 21 days, overdue | 90, 64 and 45-day lives without a renewal, one day overdue, never issued |
| 7 days | 90, 64 and 45-day lives, already expired, staging and unused certificates, a late renewal |
| Leader change | Healthy, while paging, two pods with different dates at once |
| Metric missing | From the start, later, only the renewal metric, a late first scrape |

`certificates.csv` comes from `kubectl get certificates -A` and holds only names, issuers
and dates.
