#!/usr/bin/env bash
# PROMTOOL=/path/to/promtool scripts/kube-job-failed-alert-tests/run.sh
# Runs the shipped KubeJobFailed rule (kube-prometheus-stack/app/prometheusrule.yaml) against
# tests.yaml. Needs yq and promtool; use the official release that matches the live
# Prometheus and verify it against the release's sha256sums.txt. No network or cluster reads.
set -euo pipefail
here=$(dirname "$(readlink -f "$0")")
repo=$(readlink -f "${here}/../..")
tmp=$(mktemp -d)
trap 'rm -rf "${tmp}"' EXIT
promtool=${PROMTOOL:-promtool}
yq 'select(.metadata.name == "miscellaneous-rules") | .spec' \
  "${repo}/kubernetes/main/apps/observability/kube-prometheus-stack/app/prometheusrule.yaml" > "${tmp}/rules.yaml"
"${promtool}" check rules "${tmp}/rules.yaml"
# Only this rule, without its annotations: a wording change must not touch every case.
yq '{"groups": [.groups[] | select(.name == "cronjob-health")
      | .rules |= map(select(.alert == "KubeJobFailed") | del(.annotations))]}' \
  "${tmp}/rules.yaml" > "${tmp}/rule.yaml"
cp "${here}/tests.yaml" "${tmp}/tests.yaml"
cd "${tmp}"
GOMAXPROCS=${DEV_ENV_CPU_LIMIT:-2} nice -n 19 "${promtool}" test rules tests.yaml
