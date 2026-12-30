#!/usr/bin/env bash
# PROMTOOL=/path/to/promtool scripts/episode-fix-alert-tests/run.sh
# Runs the shipped rules of frontend/haynesnetwork/app/prometheusrule.yaml against tests.yaml.
# Needs yq and promtool; use the official release that matches the live Prometheus and verify
# it against the release's sha256sums.txt. No network or cluster reads.
set -euo pipefail
here=$(dirname "$(readlink -f "$0")")
repo=$(readlink -f "${here}/../..")
tmp=$(mktemp -d)
trap 'rm -rf "${tmp}"' EXIT
promtool=${PROMTOOL:-promtool}
yq '.spec' "${repo}/kubernetes/main/apps/frontend/haynesnetwork/app/prometheusrule.yaml" > "${tmp}/rules.yaml"
"${promtool}" check rules "${tmp}/rules.yaml"
# Without the annotations: a wording change must not touch every case.
yq 'del(.groups[].rules[].annotations)' "${tmp}/rules.yaml" > "${tmp}/rule.yaml"
cp "${here}/tests.yaml" "${tmp}/tests.yaml"
cd "${tmp}"
GOMAXPROCS=${DEV_ENV_CPU_LIMIT:-2} nice -n 19 "${promtool}" test rules tests.yaml
