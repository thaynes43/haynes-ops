#!/usr/bin/env bash
# Runs the shipped PrometheusRule against synthetic time series. No network or cluster reads.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
promtool="$(command -v "${PROMTOOL:-promtool}")"
scratch="$(mktemp -d)"
trap 'rm -rf "$scratch"' EXIT
rule="$root/kubernetes/main/apps/upgrade-agent/shepherd/app/prometheusrule.yaml"
sed -n '/^spec:$/,$ { /^spec:$/d; s/^  //p; }' "$rule" > "$scratch/rules.yaml"
cp "$root/scripts/upgrade-agent/fixtures/night-alerts.yaml" "$scratch/tests.yaml"
cd "$scratch"
env -i PATH=/usr/bin:/bin HOME="$scratch" GOMAXPROCS=1 nice -n 19 "$promtool" test rules tests.yaml
