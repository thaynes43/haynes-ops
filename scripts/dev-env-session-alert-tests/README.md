# dev-env session warning fixtures (OP1480, OP251)

Offline promtool tests for the four session warnings in
`kubernetes/main/apps/dev-env-system/operator/app/prometheusrule.yaml`:
`DevEnvSessionMemoryHigh`, `DevEnvSessionTmpHigh`, `DevEnvSessionHomeSpaceLow` and
`DevEnvSessionHomeInodesLow`. They live under `scripts/`, so no Flux Kustomization
picks them up, and they never contact the cluster.

## Run

You need `yq`, Python 3 and the official promtool that matches the live Prometheus
(3.16.0 on 2026-12-28), checksum verified:

```bash
V=3.16.0; F=prometheus-$V.linux-amd64.tar.gz; D=$(mktemp -d)
curl -sSL -o $D/$F https://github.com/prometheus/prometheus/releases/download/v$V/$F
curl -sSL -o $D/sha256sums.txt https://github.com/prometheus/prometheus/releases/download/v$V/sha256sums.txt
(cd $D && grep " $F\$" sha256sums.txt | sha256sum -c -) && tar -xzf $D/$F -C $D --strip-components=1 prometheus-$V.linux-amd64/promtool
PROMTOOL=$D/promtool scripts/dev-env-session-alert-tests/run.sh --mutations
```

`run.sh` takes the rules from the PrometheusRule with `yq`, runs `promtool check rules`,
then `promtool test rules` on two files that `fixtures.py` writes:

- The behaviour matrix strips the annotations and gives the memory and /tmp rules a
  single `value` annotation. This checks the percentage shown in each warning.
- Four groups on the real rules check the rendered summaries and descriptions.

With `--mutations` it also breaks each warning on purpose. The first 18 mutations cover
memory and HOME: thresholds moved,
`<` to `<=`, the 5 minute peak cut to 30 seconds, a 1 minute wait on the memory rule, `max by (pod, uid)` dropped from the
limit side or changed to `min by` there and to `sum by` on the working-set side, the
limit selector without `container`, `namespace` or `resource`, the join without `uid`,
the `home-` claim filters widened, `min by` changed to `max by` or `sum by`, and
`keep_firing_for` removed from the inodes rule. The nine /tmp mutations move the
threshold, include exactly 85%, add a one-minute wait, remove `max by (session)`,
change it to `min by`, swap the gauges, replace either gauge with a missing one, and
remove `keep_firing_for`. The runner requires the matrix to fail each time, names the
groups that caught it, and finally reruns the restored rules. Not
caught: a peak window moved from 5m to 7m; the outer `max by (session)` changed to
`sum by`, which differs only if two uids of one pod name have a limit at once (live,
kube-state-metrics drops the old pod on delete); and `namespace` dropped from the
working-set selector, which the limit side's filter and the uid join already cover.

## Timing

In the live cluster cAdvisor samples every 15s (scraped every 10s, with its own
timestamps), kube-state-metrics and the kubelet volume stats every 60s, and Prometheus
evaluates rules every 30s. The fixtures use a 15s series interval and a 30s evaluation
interval. A 60s series simply repeats its value. Live cAdvisor series get no stale
marker when a container ends; the fixtures write one, which gives `max_over_time` the
same result.

## Matrix

Memory: a single 15s peak at 90% fires at the next evaluation and names the session,
then keeps firing for 30 minutes; the readings before the kill on 2026-12-28 fire at the
first one above 85% (a replay of the threshold, not of the live evaluation times); a
peak just before a pod ends fires and still shows after a resume under the same name; an
old peak fires when the pod's missing limit comes back for a moment; a jump right after
a raise in place gives a false warning, which is accepted; 80% and exactly 85% stay
silent; a limit raised in place from 8Gi to 24Gi clears the alert once `keep_firing_for`
runs out; a container restart with a new container id gives one alert at 90%, and a
restart at 50% stays silent. A pod replaced under the same name by a smaller one (the
rescue hold pod, 8Gi then 4Gi) stays silent at 75%, and at 90% gives one alert at 90%,
not 180%. Limits of an old and a new pod uid, or from two kube-state-metrics replicas,
give one alert, not a matching error; a replica still on the old limit after a raise
loses to the higher one. Another container's, resource's or namespace's limit is never
used; another namespace or container never fires; two sessions give two alerts; a
missing memory limit gives no alert, even beside a cpu limit.

/tmp: 84% and exactly 85% stay silent and 86% fires at the first evaluation for
8Gi, 16Gi and 32Gi limits. Two replicas give one alert. If their readings differ,
each replica's used bytes are divided by its own limit before the highest ratio is
picked. A gauge without its partner on the same replica produces no alert. With two
sessions and only one above 85%, only that session fires. When both gauges disappear,
the warning stays for 30 minutes from the first evaluation without them. The fixtures
model that scrape with stale markers. The operator stops exporting both gauges when
its reading is older than three minutes. The rule needs an operator pin with both gauges.

HOME: 14% free bytes fires at 15 minutes, not before; 16% and exactly 15% stay silent;
a drop at 10 minutes fires at 25 minutes and keeps firing 30 minutes after recovery, for
bytes and for inodes; 9% free inodes fires and 11% does not; `dev-env-shared`, another
claim in `dev-agents` and NaN inodes never fire; a `home-` claim in
another namespace never fires; a claim reported by two nodes at 14% and 16% (inodes 9%
and 11%) gives one alert, on the lower value; two sessions give two alerts.

## What the tests cannot show

A kill between two 15s cAdvisor samples, or before the next rule evaluation (every
30s), comes before the warning. After a Prometheus restart the warning can come back for
a peak that is still in the 5 minute window. The tests use the label sets seen live on
2026-12-28; a change to those labels upstream is not covered. The pod uid comes from
cAdvisor's cgroup id (`/kubepods/burstable/pod<uid>/<container>`); an id in another shape
matches no limit and the memory warning stays silent.

A suspended session has no pod and no mounted HOME, so it reports nothing, and its
warnings end once `keep_firing_for` runs out. A pod replaced under the same name, such
as the rescue hold pod, is joined on its own uid, so the old pod's peak never counts
against the new pod's limit.
