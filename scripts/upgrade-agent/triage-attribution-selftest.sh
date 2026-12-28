#!/usr/bin/env bash
# Self-test for shepherd triage's git-path attribution (triage.sh: attribute() part 2 and
# failed_before_merges): a merge is not blamed for a pod that had already FAILED before it.
#
# WHY THIS EXISTS
# ---------------
# 2026-12-28 21:30Z: Tom's phone got "Pod(s) unhealthy >10m after an UPGRADE and
# auto-remediation FAILED" and an escalation page a minute later. No upgrade had failed.
# #5546 (67d16b7b3), merged at 21:09:45Z, FIXED the cigar crawl; the crawl pod
# frontend/cigar-journal-crawl-enrich-fleet-29973720-fxr44 had failed about 19 hours
# earlier and was still in the regression set. Triage matched its app name against the
# fix's paths, classed the set class=upgrade and summoned the shepherd, which answered
# BREAK-GLASS. Both ways to be wrong cost something: blame too much and a fix pages Tom;
# blame too little and a really broken deploy is never remediated. Both are pinned below.
#
# HOW: each case runs the WHOLE shipped triage.sh (its four absolute paths redirected into
# the work directory, nothing else changed) with the shipped coordination-lib.sh, real git
# on a local fixture repository, and fake kubectl, curl and gh. It runs under `env -i`, so
# no cluster variable, kubeconfig or token of the caller reaches it, and git may use the
# file protocol only.
#
# Usage: scripts/upgrade-agent/triage-attribution-selftest.sh
#   TRIAGE=<file> runs another triage.sh (the version before the fix fails the cases whose
#   name starts with "old failure").
# Requires: bash, jq, git, awk, GNU date. No cluster access, no network.
set -uo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
TRIAGE="${TRIAGE:-$REPO_ROOT/kubernetes/main/apps/upgrade-agent/shepherd/app/resources/triage.sh}"
LIB="${LIB:-$REPO_ROOT/kubernetes/main/apps/upgrade-agent/health-gate/app/resources/coordination-lib.sh}"
for c in jq git awk; do command -v "$c" >/dev/null 2>&1 || { echo "FATAL: $c is required"; exit 1; }; done
[ -r "$TRIAGE" ] && [ -r "$LIB" ] || { echo "FATAL: cannot read $TRIAGE or $LIB"; exit 1; }

WORK="$(mktemp -d)" || exit 1
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/bin" "$WORK/home"
echo fake-token > "$WORK/gh_token"

# ── the shipped script, four absolute paths redirected ──
cp "$TRIAGE" "$WORK/triage.sh"
for pair in "/creds/gh_token=$WORK/gh_token" "/opt/shepherd/run-shepherd.sh=$WORK/run-shepherd.sh" \
            "/opt/coordination/escalate.sh=$WORK/escalate.sh" "/tmp/shepherd-summary.txt=$WORK/summary.txt"; do
  grep -qF "${pair%%=*}" "$WORK/triage.sh" || { echo "FATAL: triage.sh no longer names ${pair%%=*}"; exit 1; }
  sed -i "s|${pair%%=*}|${pair#*=}|g" "$WORK/triage.sh"
done
cat > "$WORK/run-shepherd.sh" <<'SH'
echo "$UPGRADE_AGENT_MODE" >> "$FAKE/summoned"
echo 'BREAK-GLASS: fake shepherd' > "$FAKE/../summary.txt"
SH
echo 'echo "$*" >> "$FAKE/escalated"' > "$WORK/escalate.sh"

# ── fakes ── $FAKE is the case directory: pods/<name>.json, jobs.json, flux.json, cm.json.
cat > "$WORK/bin/kubectl" <<'SH'
#!/usr/bin/env bash
a="$*"
pod_json() { cat "$FAKE/pods/$1.json" 2>/dev/null || { echo "Error from server (NotFound): pods \"$1\" not found" >&2; exit 1; }; }
case "$a" in
  "get kustomizations.kustomize.toolkit.fluxcd.io,helmreleases.helm.toolkit.fluxcd.io -A -o json") cat "$FAKE/flux.json" ;;
  "-n "*" get jobs -o json") cat "$FAKE/jobs.json" ;;
  "-n "*" get pod "*" -o json") pod_json "$5" ;;
  "get pod -n "*" -o json")
    [ -e "$FAKE/finish-read-fails" ] && { echo "Unable to connect to the server" >&2; exit 1; }
    pod_json "$5" ;;
  "get pod -n "*"-o jsonpath={.metadata.labels.app\\.kubernetes\\.io/name}") pod_json "$5" | jq -r '.metadata.labels["app.kubernetes.io/name"] // ""' ;;
  "get pod -n "*"-o jsonpath={.metadata.ownerReferences[0].kind}") pod_json "$5" | jq -r '.metadata.ownerReferences[0].kind // ""' ;;
  "get pod -n "*"-o jsonpath={.metadata.ownerReferences[0].name}") pod_json "$5" | jq -r '.metadata.ownerReferences[0].name // ""' ;;
  "-n upgrade-agent get configmap upgrade-remediation-state"*)
    cat "$FAKE/cm.json" ;;
  "-n upgrade-agent replace -f -") cat > "$FAKE/cm.new" && mv "$FAKE/cm.new" "$FAKE/cm.json" ;;
  *) echo "kubectl $a" >> "$FAKE/unexpected"; exit 1 ;;
esac
SH
cat > "$WORK/bin/curl" <<'SH'
#!/usr/bin/env bash
case "$*" in
  *"http://prometheus.invalid/api/v1/query"*) cat "$FAKE/prom.json" ;;
  *"https://api.github.com/repos/thaynes43/haynes-ops/commits?sha=main&since="*) echo '[{}]' ;;
  *) echo "curl $*" >> "$FAKE/unexpected"; exit 7 ;;
esac
SH
cat > "$WORK/bin/gh" <<'SH'
#!/usr/bin/env bash
case "$*" in "pr list "*) echo '[]' ;; *) echo "gh $*" >> "$FAKE/unexpected"; exit 1 ;; esac
SH
chmod +x "$WORK/bin/kubectl" "$WORK/bin/curl" "$WORK/bin/gh"

# ── fixtures ── times are "minutes ago"; every case has its own directory and repository.
NOW="$(date -u +%s)"
M=60; H=60
ts() { date -u -d "@$(( NOW - $1 * M ))" +%FT%TZ; }
CRAWL=kubernetes/main/apps/frontend/cigar-journal/app/helmrelease.yaml
SITE=kubernetes/main/apps/frontend/haynesnetwork/app/helmrelease.yaml
n=0
new_case() {  # starts a case: empty cluster, repository with one old commit
  n=$((n+1)); FAKE="$WORK/case$n"; REPO_DIR="$FAKE/repo"
  mkdir -p "$FAKE/pods" "$REPO_DIR"
  echo '{"items":[]}' > "$FAKE/flux.json"; echo '{"items":[]}' > "$FAKE/jobs.json"
  echo '{"data":{"result":[]}}' > "$FAKE/prom.json"
  echo '{"kind":"ConfigMap","metadata":{"name":"upgrade-remediation-state","namespace":"upgrade-agent"},"data":{}}' > "$FAKE/cm.json"
  g init -q -b main; merge $((40 * 24 * H)) README.md
}
g() { env -i PATH="$PATH" HOME="$WORK/home" GIT_CONFIG_NOSYSTEM=1 ${GDATE[@]+"${GDATE[@]}"} \
        git -C "$REPO_DIR" -c user.name=t -c user.email=t@example.invalid -c commit.gpgsign=false "$@"; }
GDATE=()
merge_at() {  # $1=committer epoch $2=author epoch $3=path: one squash merge on main
  mkdir -p "$REPO_DIR/$(dirname "$3")"; echo "$1 $RANDOM" >> "$REPO_DIR/$3"
  g add -A
  GDATE=(GIT_COMMITTER_DATE="@$1 +0000" GIT_AUTHOR_DATE="@$2 +0000"); g commit -q -m "touch $3"; GDATE=()
}
merge() { merge_at $(( NOW - $1 * M )) $(( NOW - $1 * M )) "$2"; }   # $1=minutes ago $2=path
put_pod() {  # $1=name $2=app label $3=owner kind $4=owner name $5=start (min ago) $6=status json (phase, statuses)
  jq -n --arg n "$1" --arg l "$2" --arg k "$3" --arg o "$4" --arg s "$(ts "$5")" --argjson st "$6" \
    '{metadata:{name:$n,namespace:"frontend",labels:{"app.kubernetes.io/name":$l},ownerReferences:[{kind:$k,name:$o}]},
      status:({startTime:$s}+$st)}' > "$FAKE/pods/$1.json"
  jq --arg n "$1" '.data.result += [{metric:{namespace:"frontend",pod:$n}}]' "$FAKE/prom.json" > "$FAKE/t" && mv "$FAKE/t" "$FAKE/prom.json"
  [ "$3" = Job ] || return 0
  jq --arg o "$4" --arg c "${4%-*}" --arg s "$(ts "$5")" \
    '.items += [{metadata:{name:$o,creationTimestamp:$s,ownerReferences:[{kind:"CronJob",name:$c}]},status:{failed:1}}]' \
    "$FAKE/jobs.json" > "$FAKE/t" && mv "$FAKE/t" "$FAKE/jobs.json"
}
term() { printf '{"state":{"terminated":{"exitCode":%s,"finishedAt":"%s"}}}' "$1" "$2"; }  # $1=exit code $2=finishedAt
INIT_OK() { term 0 "$(ts "$1")"; }
failed() { printf '{"phase":"Failed","initContainerStatuses":[%s],"containerStatuses":[%s]}' "$1" "$2"; }
OLD_POD=cigar-journal-crawl-enrich-fleet-29973720-fxr44; OLD_JOB=cigar-journal-crawl-enrich-fleet-29973720
old_failure() {  # the pod of 2026-12-28: failed 19 h before a merge that landed 20 minutes ago
  put_pod "$OLD_POD" cigar-journal Job "$OLD_JOB" $((19 * H + 30)) \
    "$(failed "$(INIT_OK $((19 * H + 29)))" "$(term 1 "$(ts $((19 * H + 20)))")")"
}

fails=0; checks=0
ok() {  # $1=rc of the condition $2=name
  checks=$((checks+1))
  if [ "$1" -eq 0 ]; then echo "ok    $2"; else echo "FAIL  $2"; fails=$((fails+1)); fi
}
LOG=""; CLASS=""; ATT=""; SUMMONS=0
run() {
  LOG="$FAKE/log"
  env -i PATH="$WORK/bin:$PATH" HOME="$WORK/home" TZ=America/New_York FAKE="$FAKE" HOSTNAME=selftest \
    COORD_LIB="$LIB" PROMETHEUS_URL=http://prometheus.invalid STATE_NS=upgrade-agent STATE_CM=upgrade-remediation-state \
    DEV_ENV_API_CLIENT="$WORK/none" GIT_CONFIG_NOSYSTEM=1 GIT_ALLOW_PROTOCOL=file GIT_TERMINAL_PROMPT=0 \
    GIT_CONFIG_COUNT=1 GIT_CONFIG_KEY_0="url.file://$REPO_DIR.insteadOf" \
    GIT_CONFIG_VALUE_0="https://x-access-token:fake-token@github.com/thaynes43/haynes-ops.git" \
    bash "$WORK/triage.sh" > "$FAKE/out" 2> "$LOG"
  RC=$?
  CLASS="$(jq -r '[.data[] | fromjson | .class] | join(",")' "$FAKE/cm.json" 2>/dev/null)"
  ATT="$(jq -r '[.data[] | fromjson | .attempted] | join(",")' "$FAKE/cm.json" 2>/dev/null)"
  SUMMONS=0; [ -e "$FAKE/summoned" ] && SUMMONS="$(wc -l < "$FAKE/summoned")"
}
expect() {  # $1=name $2=upgrade|nonupgrade: the recorded class, the claim, the summons, no unexpected call
  local want_att=0 want_sum=0 bad=0
  [ "$2" = upgrade ] && { want_att=1; want_sum=1; }
  run
  [ "$RC" -eq 0 ] && [ "$CLASS" = "$2" ] && [ "$ATT" = "$want_att" ] && [ "$SUMMONS" -eq "$want_sum" ] && [ ! -e "$FAKE/unexpected" ] || bad=1
  if [ "$2" = nonupgrade ]; then [ ! -e "$FAKE/escalated" ] || bad=1; fi
  ok "$bad" "$1 -> class=$2, summons=$want_sum"
  if [ "$bad" -ne 0 ]; then
    echo "      got rc=$RC class=$CLASS attempted=$ATT summons=$SUMMONS"
    [ -e "$FAKE/unexpected" ] && sed 's/^/      unexpected: /' "$FAKE/unexpected"
    grep -E 'attribution|FATAL|WARN' "$LOG" | sed 's/^/      /'
  fi
}
says() { grep -qF -- "$2" "$LOG"; ok $? "$1"; }
silent() { ! grep -qF -- "$2" "$LOG"; ok $? "$1"; }
BLAMED="a recent merge touched its app path => class=upgrade"
SKIPPED="had already FAILED before every recent merge that touched its app path"

echo "1. a pod that failed before the merge"
new_case; old_failure; merge 95 "$SITE"; merge 20 "$CRAWL"
expect "old failure, THE 2026-12-28 CASE: failed 19 h before the merge that fixed it" nonupgrade
says "  the log names the pod and says why" "'pod/frontend/$OLD_POD' $SKIPPED (failed $(ts $((19 * H + 20))), first such merge $(ts 20))"
[ "$(grep -cF "$SKIPPED" "$LOG")" = 1 ]; ok $? "  in one line"

new_case; merge 20 "$CRAWL"
put_pod "$OLD_POD" cigar-journal Job "$OLD_JOB" $((5 * H)) \
  "$(failed "$(term 1 "$(ts $((5 * H - 1)))")" '{"state":{"waiting":{"reason":"PodInitializing"}}}')"
expect "old failure in an init container, the app container never ran" nonupgrade

new_case; put_pod "$OLD_POD" cigar-journal Job "$OLD_JOB" 125 "$(failed "$(INIT_OK 124)" "$(term 1 "$(ts 120)")")"
merge_at $(( NOW - 20 * M )) $(( NOW - 170 * M )) "$CRAWL"
expect "old failure, commit authored before it but landed on main after it (committer time counts)" nonupgrade

new_case; old_failure; merge 90 "$CRAWL"; merge 20 "$CRAWL"
expect "old failure, before both merges that touch the app" nonupgrade

echo "2. a merge that landed before the failure still attributes"
new_case; merge 60 "$CRAWL"; put_pod "$OLD_POD" cigar-journal Job "$OLD_JOB" 45 "$(failed "$(INIT_OK 44)" "$(term 1 "$(ts 40)")")"
expect "failed 20 minutes after the merge" upgrade
says "  blamed as before" "$BLAMED"
new_case; merge 90 "$CRAWL"; merge 20 "$CRAWL"
put_pod "$OLD_POD" cigar-journal Job "$OLD_JOB" 45 "$(failed "$(INIT_OK 44)" "$(term 1 "$(ts 40)")")"
expect "failed between a merge and its later fix" upgrade
new_case; merge 40 "$CRAWL"; put_pod "$OLD_POD" cigar-journal Job "$OLD_JOB" 45 "$(failed "$(INIT_OK 44)" "$(term 1 "$(ts 40)")")"
expect "failed in the same second as the merge" upgrade
new_case; merge 40 "$CRAWL"
put_pod "$OLD_POD" cigar-journal Job "$OLD_JOB" 90 "$(failed "$(INIT_OK 89)" "$(term 1 "$(ts 80)"),$(term 1 "$(ts 30)")")"
expect "two containers, the LAST one finished after the merge" upgrade

echo "3. mixed sets"
new_case; old_failure; merge 60 "$CRAWL"
put_pod cigar-journal-crawl-enrich-fleet-29974860-k7wzq cigar-journal Job cigar-journal-crawl-enrich-fleet-29974860 45 \
  "$(failed "$(INIT_OK 44)" "$(term 1 "$(ts 40)")")"
expect "one old failure plus one pod that failed after the merge" upgrade
says "  the old one is skipped" "'pod/frontend/$OLD_POD' $SKIPPED"
says "  the new one is blamed" "'pod/frontend/cigar-journal-crawl-enrich-fleet-29974860-k7wzq' <- $BLAMED"
new_case; old_failure; merge 60 "$CRAWL"; merge 50 "$SITE"
put_pod haynesnetwork-6d5f7c9b8d-x2x2x haynesnetwork ReplicaSet haynesnetwork-6d5f7c9b8d 48 \
  "{\"phase\":\"Running\",\"containerStatuses\":[{\"state\":{\"waiting\":{\"reason\":\"CrashLoopBackOff\"}},\"lastState\":$(term 1 "$(ts 3)" | jq -c .state)}]}"
expect "one old failure plus a pod of another app that crash-loops after its own merge" upgrade
new_case; old_failure; merge 20 "$CRAWL"
put_pod haynesnetwork-sync-books-29973900-q9q9q haynesnetwork Job haynesnetwork-sync-books-29973900 $((16 * H)) \
  "$(failed "$(INIT_OK $((16 * H)))" "$(term 1 "$(ts $((16 * H - 1)))")")"
expect "one old failure plus an old failure no merge touched" nonupgrade
says "  the second one has no merge path, as before" "'pod/frontend/haynesnetwork-sync-books-29973900-q9q9q' has NO matching recent merge path."

echo "4. a finish time that cannot be read keeps the result of before: upgrade"
unreadable() {  # $1=name $2=status json
  new_case; merge 20 "$CRAWL"; put_pod "$OLD_POD" cigar-journal Job "$OLD_JOB" $((19 * H)) "$2"
  expect "$1" upgrade; silent "  and the old-failure line is not logged" "$SKIPPED"
}
unreadable "finishedAt is null (ContainerStatusUnknown)" \
  "$(failed "$(INIT_OK $((19 * H)))" '{"state":{"terminated":{"exitCode":137,"finishedAt":null,"reason":"ContainerStatusUnknown"}}}')"
unreadable "one of two containers has no finishedAt" \
  "$(failed "" "$(term 1 "$(ts $((18 * H)))"),{\"state\":{\"terminated\":{\"exitCode\":137,\"finishedAt\":null}}}")"
unreadable "no container statuses at all (evicted)" '{"phase":"Failed","reason":"Evicted"}'
unreadable "init containers done, the app container never ran (refused at admission, deadline)" \
  "$(failed "$(INIT_OK $((19 * H)))" '{"state":{"waiting":{"reason":"PodInitializing"}}}')"
unreadable "a container still shown running (node lost)" \
  "$(failed "$(INIT_OK $((19 * H)))" "{\"state\":{\"running\":{\"startedAt\":\"$(ts $((19 * H)))\"}}}")"
unreadable "the app container finished but a sidecar init container is still shown running" \
  "$(failed "{\"state\":{\"running\":{\"startedAt\":\"$(ts $((19 * H)))\"}}}" "$(term 1 "$(ts $((18 * H)))")")"
unreadable "finishedAt is the zero epoch" "$(failed "" "$(term 1 1970-01-01T00:00:00Z)")"
unreadable "finishedAt is not a date" "$(failed "" "$(term 1 yesterday)")"
new_case; old_failure; merge 20 "$CRAWL"; : > "$FAKE/finish-read-fails"
expect "the API does not answer the read of the finish time" upgrade

echo "5. pods that are not Failed are unchanged"
new_case; merge 20 "$CRAWL"
put_pod cigar-journal-7c9d8f6b5d-abcde cigar-journal ReplicaSet cigar-journal-7c9d8f6b5d $((19 * H)) \
  "{\"phase\":\"Running\",\"containerStatuses\":[{\"restartCount\":200,\"state\":{\"waiting\":{\"reason\":\"CrashLoopBackOff\"}},\"lastState\":$(term 1 "$(ts 25)" | jq -c .state)}]}"
expect "a running pod in CrashLoopBackOff since before the merge" upgrade
new_case; merge 20 "$CRAWL"
put_pod cigar-journal-7c9d8f6b5d-abcde cigar-journal ReplicaSet cigar-journal-7c9d8f6b5d $((19 * H)) \
  "{\"phase\":\"Running\",\"containerStatuses\":[$(term 1 "$(ts 25)")]}"
expect "a running pod caught between restarts (container terminated before the merge)" upgrade
new_case; merge 20 "$CRAWL"
put_pod cigar-journal-7c9d8f6b5d-abcde cigar-journal ReplicaSet cigar-journal-7c9d8f6b5d 60 \
  '{"phase":"Pending","containerStatuses":[{"state":{"waiting":{"reason":"ImagePullBackOff"}}}]}'
expect "a Pending pod that cannot pull its image" upgrade

echo "6. the rest of attribution is unchanged"
new_case; old_failure; merge 20 "$SITE"
expect "no merge touched the app path" nonupgrade
says "  logged as before" "'pod/frontend/$OLD_POD' has NO matching recent merge path."
new_case; merge 20 "$CRAWL"
jq -n --arg t "$(ts $((19 * H)))" '{items:[{kind:"Kustomization",metadata:{namespace:"frontend",name:"cigar-journal"},
  status:{conditions:[{type:"Ready",status:"False",reason:"HealthCheckFailed",lastTransitionTime:$t}]}}]}' > "$FAKE/flux.json"
expect "a Flux id NotReady since before the merge" upgrade
new_case; old_failure; merge $((5 * 24 * H)) "$CRAWL"   # the clone's edge commit lists the whole tree
for i in $(seq 1 55); do merge $((100 - i)) "docs/n$i.md"; done
expect "more merges in the window than the depth-50 clone shows: the hidden ones may be older" upgrade

echo "7. the finish time in a summer-time zone (jq 1.6 reads fromdateiso8601 in local time)"
if grep -q '^pod_failed_at()' "$TRIAGE"; then
  body="$(awk '/^pod_failed_at\(\)/ { i = 1 } i { print } i && /^}/ { exit }' "$TRIAGE")"
  new_case; put_pod p x Job p-1 1 "$(failed "" "$(term 1 2026-07-01T12:00:00Z)")"
  got="$(env -i PATH="$WORK/bin:$PATH" FAKE="$FAKE" TZ=America/New_York bash -c "$body"$'\npod_failed_at frontend p')"
  [ "$got" = "$(date -u -d 2026-07-01T12:00:00Z +%s)" ]; ok $? "2026-07-01T12:00:00Z read under TZ=America/New_York"
else
  ok 1 "pod_failed_at is not in $TRIAGE"
fi

echo
if [ "$fails" -eq 0 ]; then echo "ALL PASS ($checks checks)"; exit 0; fi
echo "$fails of $checks FAILED"; exit 1
