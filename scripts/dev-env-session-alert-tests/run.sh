#!/usr/bin/env bash
# PROMTOOL=/path/to/promtool scripts/dev-env-session-alert-tests/run.sh [--mutations]
# --mutations also breaks each session warning on purpose and requires the tests to fail.
set -euo pipefail
here=$(dirname "$(readlink -f "$0")")
repo=$(readlink -f "${here}/../..")
tmp=$(mktemp -d)
trap 'rm -rf "${tmp}"' EXIT
promtool=${PROMTOOL:-promtool}
run() { (cd "${tmp}" && GOMAXPROCS=${DEV_ENV_CPU_LIMIT:-2} nice -n 19 "${promtool}" test rules "$@"); }
yq '.spec' "${repo}/kubernetes/main/apps/dev-env-system/operator/app/prometheusrule.yaml" > "${tmp}/rules.yaml"
"${promtool}" check rules "${tmp}/rules.yaml"
# The behaviour matrix runs without annotations; three groups pin the rendered text.
yq 'del(.groups[].rules[].annotations)' "${tmp}/rules.yaml" > "${tmp}/rules-noann.yaml"
python3 -I -B "${here}/fixtures.py" behavior > "${tmp}/tests.yaml"
python3 -I -B "${here}/fixtures.py" annotations > "${tmp}/annotations.yaml"
run tests.yaml annotations.yaml
[[ "${1:-}" == "--mutations" ]] || exit 0
cp "${tmp}/rules-noann.yaml" "${tmp}/rules-good.yaml"
mutate() {
  local name=$1 alert=$2 from=$3 to=$4
  ALERT="${alert}" FROM="${from}" TO="${to}" \
    yq '(.groups[].rules[] | select(.alert == strenv(ALERT)) | .expr) |= sub(strenv(FROM), strenv(TO))' \
    "${tmp}/rules-good.yaml" > "${tmp}/rules-noann.yaml"
  if cmp -s "${tmp}/rules-good.yaml" "${tmp}/rules-noann.yaml"; then
    echo "MUTATION NOT APPLIED: ${name}"; exit 1
  fi
  if run tests.yaml > "${tmp}/mutation.log" 2>&1; then
    echo "MUTATION SURVIVED: ${name}"; exit 1
  fi
  echo "mutation caught: ${name}"
  grep -E '^ *(name|alertname|rule): ' "${tmp}/mutation.log" | sort -u | cut -c1-160 | sed 's/^ */    /' || true
}
mutate "memory threshold 0.85 -> 0.95" DevEnvSessionMemoryHigh "> 0.85" "> 0.95"
mutate "memory peak window 5m -> 30s" DevEnvSessionMemoryHigh "\[5m\]" "[30s]"
mutate "memory limit side without max by (pod)" DevEnvSessionMemoryHigh 'max by \(pod\) \(\s+kube_pod_container_resource_limits' '(kube_pod_container_resource_limits'
mutate "HOME space threshold 0.15 -> 0.10" DevEnvSessionHomeSpaceLow "< 0.15" "< 0.10"
mutate "HOME space min by session -> max by session" DevEnvSessionHomeSpaceLow "min by" "max by"
mutate "HOME claim filter home-.+ -> .+" DevEnvSessionHomeSpaceLow 'persistentvolumeclaim=~"home-.\+"' 'persistentvolumeclaim=~".+"'
mutate "HOME inodes threshold 0.10 -> 0.05" DevEnvSessionHomeInodesLow "< 0.10" "< 0.05"
mutate "HOME inodes min by session -> sum by session" DevEnvSessionHomeInodesLow "min by" "sum by"
cp "${tmp}/rules-good.yaml" "${tmp}/rules-noann.yaml"
run tests.yaml
echo "restored rules pass"
