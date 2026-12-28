# dev-env session warning fixtures (OP1480)

Offline promtool tests for the three session warnings in
`kubernetes/main/apps/dev-env-system/operator/app/prometheusrule.yaml`:
`DevEnvSessionMemoryHigh`, `DevEnvSessionHomeSpaceLow` and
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

- the behaviour matrix, on a copy of the rules with the annotations removed;
- three groups on the real rules that pin the rendered summary and description.

With `--mutations` it also breaks each warning on purpose (a threshold moved, the 5
minute peak cut to 30 seconds, `max by (pod)` dropped from the limit side, the `home-`
claim filter widened, `min by` changed to `max by` or `sum by`). It requires the matrix to fail
each time, names the groups that caught it, and finally reruns the restored rules.

## Timing

The live cluster scrapes cAdvisor every 15s, and kube-state-metrics and the kubelet
volume stats every 60s. It evaluates rules every 30s. The fixtures use a 15s series
interval and a 30s evaluation interval. A 60s series simply repeats its value.

## Matrix

Memory: a single 15s peak at 90% fires after its 1 minute hold and names the session,
then keeps firing for 30 minutes; 80% and exactly 85% stay silent; a limit raised in
place from 8Gi to 24Gi clears the alert once `keep_firing_for` runs out; a container
restart with a new container id gives one alert; two limit series for one pod give one
alert, not a matching error; another namespace or container never fires; two sessions
give two alerts; a missing limit gives no alert.

HOME: 14% free bytes fires at 15 minutes, not before; 16% stays silent; a drop at 10
minutes fires at 25 minutes and keeps firing 30 minutes after recovery; 9% free inodes
fires and 11% does not; `dev-env-shared` and NaN inodes never fire; a `home-` claim in
another namespace never fires; a claim reported by two nodes at 14% and 16% (inodes 9%
and 11%) gives one alert, on the lower value; two sessions give two alerts.

## What the tests cannot show

A kill between two 15s cAdvisor samples, or in the 60 to 90 seconds between the first
sample above 85% and the warning, comes before it. The tests use the label sets seen live on
2026-12-28; a change to those labels upstream is not covered.
