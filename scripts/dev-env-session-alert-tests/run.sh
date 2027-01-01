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
# The behaviour matrix keeps only the percentage annotation on the memory and /tmp
# rules. Four groups pin the rendered text on the real rules.
yq 'del(.groups[].rules[].annotations) |
    (.groups[].rules[] | select(.alert == "DevEnvSessionMemoryHigh" or .alert == "DevEnvSessionTmpHigh") | .annotations) =
      {"value": "{{ $value | humanizePercentage }}"}' \
  "${tmp}/rules.yaml" > "${tmp}/rules-noann.yaml"
python3 -I -B "${here}/fixtures.py" behavior > "${tmp}/tests.yaml"
python3 -I -B "${here}/fixtures.py" annotations > "${tmp}/annotations.yaml"
run tests.yaml annotations.yaml
[[ "${1:-}" == "--mutations" ]] || exit 0
cp "${tmp}/rules-noann.yaml" "${tmp}/rules-good.yaml"
# mutate_with NAME YQ-PROGRAM: break the rules with any yq program; the matrix must fail.
mutate_with() {
  local name=$1 program=$2
  yq "${program}" "${tmp}/rules-good.yaml" > "${tmp}/rules-noann.yaml"
  if cmp -s "${tmp}/rules-good.yaml" "${tmp}/rules-noann.yaml"; then
    echo "MUTATION NOT APPLIED: ${name}"; exit 1
  fi
  if run tests.yaml > "${tmp}/mutation.log" 2>&1; then
    echo "MUTATION SURVIVED: ${name}"; exit 1
  fi
  echo "mutation caught: ${name}"
  grep -E '^ *(name|alertname|rule): ' "${tmp}/mutation.log" | sort -u | cut -c1-160 | sed 's/^ */    /' || true
}
# mutate NAME ALERT FROM-REGEX TO: replace every match in that alert's expression.
mutate() {
  ALERT=$2 FROM=$3 TO=$4 mutate_with "$1" \
    '(.groups[].rules[] | select(.alert == strenv(ALERT)) | .expr) |= sub(strenv(FROM), strenv(TO))'
}
mem=DevEnvSessionMemoryHigh session_tmp=DevEnvSessionTmpHigh
space=DevEnvSessionHomeSpaceLow inodes=DevEnvSessionHomeInodesLow
lim='kube_pod_container_resource_limits\{namespace="dev-agents",container="agent",resource="memory"\}'
mutate "memory threshold 0.85 -> 0.95" "${mem}" "> 0.85" "> 0.95"
mutate "memory peak window 5m -> 30s" "${mem}" "\[5m\]" "[30s]"
ALERT=${mem} mutate_with "memory with a 1m wait" \
  '(.groups[].rules[] | select(.alert == strenv(ALERT)) | .for) = "1m"'
mutate "memory limit side without max by (pod, uid)" "${mem}" 'max by \(pod, uid\) \(\s+kube_pod_container_resource_limits' '(kube_pod_container_resource_limits'
mutate "memory limit side max by -> min by" "${mem}" 'max by \(pod, uid\) \(\s+kube_pod_container_resource_limits' 'min by (pod, uid) (kube_pod_container_resource_limits'
mutate "memory working-set side max by -> sum by" "${mem}" 'max by \(pod, uid\) \(\s+label_replace' 'sum by (pod, uid) (label_replace'
mutate "memory limit selector without container" "${mem}" "${lim}" 'kube_pod_container_resource_limits{namespace="dev-agents",resource="memory"}'
mutate "memory limit selector without namespace" "${mem}" "${lim}" 'kube_pod_container_resource_limits{container="agent",resource="memory"}'
mutate "memory limit selector without resource" "${mem}" "${lim}" 'kube_pod_container_resource_limits{namespace="dev-agents",container="agent"}'
mutate "memory join without uid" "${mem}" '\(pod, uid\)' '(pod)'
mutate "/tmp threshold 0.85 -> 0.95" "${session_tmp}" "> 0.85" "> 0.95"
mutate "/tmp > 0.85 -> >= 0.85" "${session_tmp}" "> 0.85" ">= 0.85"
ALERT=${session_tmp} mutate_with "/tmp with a 1m wait" \
  '(.groups[].rules[] | select(.alert == strenv(ALERT)) | .for) = "1m"'
mutate "/tmp without max by (session)" "${session_tmp}" 'max by \(session\) ' ''
mutate "/tmp max by -> min by" "${session_tmp}" 'max by' 'min by'
mutate "/tmp used and limit gauges swapped" "${session_tmp}" \
  'dev_env_session_tmp_used_bytes\s+/\s+dev_env_session_tmp_limit_bytes' \
  'dev_env_session_tmp_limit_bytes / dev_env_session_tmp_used_bytes'
mutate "/tmp used gauge missing" "${session_tmp}" 'dev_env_session_tmp_used_bytes' 'missing_used_bytes'
mutate "/tmp limit gauge missing" "${session_tmp}" 'dev_env_session_tmp_limit_bytes' 'missing_limit_bytes'
ALERT=${session_tmp} mutate_with "/tmp without keep_firing_for" \
  'del(.groups[].rules[] | select(.alert == strenv(ALERT)) | .keep_firing_for)'
mutate "HOME space threshold 0.15 -> 0.10" "${space}" "< 0.15" "< 0.10"
mutate "HOME space < 0.15 -> <= 0.15" "${space}" "< 0.15" "<= 0.15"
mutate "HOME space min by session -> max by session" "${space}" "min by" "max by"
mutate "HOME space claim filter home-.+ -> .+" "${space}" 'persistentvolumeclaim=~"home-.\+"' 'persistentvolumeclaim=~".+"'
mutate "HOME inodes threshold 0.10 -> 0.05" "${inodes}" "< 0.10" "< 0.05"
mutate "HOME inodes min by session -> sum by session" "${inodes}" "min by" "sum by"
mutate "HOME inodes claim filter home-.+ -> .+" "${inodes}" 'persistentvolumeclaim=~"home-.\+"' 'persistentvolumeclaim=~".+"'
ALERT=${inodes} mutate_with "HOME inodes without keep_firing_for" \
  'del(.groups[].rules[] | select(.alert == strenv(ALERT)) | .keep_firing_for)'
cp "${tmp}/rules-good.yaml" "${tmp}/rules-noann.yaml"
run tests.yaml
echo "restored rules pass"
