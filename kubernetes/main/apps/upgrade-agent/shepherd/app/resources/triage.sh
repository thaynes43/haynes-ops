#!/usr/bin/env bash
# upgrade-shepherd-triage — the Phase-4b.3 auto-summon BRAIN. DETERMINISTIC, NO LLM on the
# common path: runs on a schedule and summons the LLM (MODE=remediate) ONLY for a regression
# that a RECENT UPGRADE (a merge to main touching that workload's app path) plausibly caused,
# and only ONCE per distinct regression, ever. On a healthy cluster it costs nothing (a
# couple of kubectl/curl calls, then exit 0).
#
# WHY it lives here and not in the gate: the health-gate is deliberately read-only +
# GitHub-less + Pushover-only (an independent tripwire) and CANNOT create work. The summon
# therefore runs under the SHEPHERD's identity (bot token + LLM key + the spend-guarded
# run-shepherd.sh). triage and the gate coordinate through ONE runtime ConfigMap
# (`upgrade-remediation-state`, NOT git-managed — Flux would revert it): triage OWNS the
# class/attempted/result fields; the gate reads them to decide whether to page and only
# stamps `last_paged`. This decoupling is deliberate — the gate keeps paging independently.
#
# THE 2026-07 REDESIGN (why this file changed). A cilium-operator crash-loop (pure Talos/
# KubePrism infra, NOT an upgrade) tripped the old `(any recent merge) AND (any regression)`
# logic: it summoned remediate ($1.43, ran to max-turns, produced NO PR) AND re-paged every
# 30m. The rules now, in priority order (COST first):
#   1. AT MOST ONCE, CRASH-PROOF. `attempted=1` is written BEFORE remediate is invoked, so a
#      crash/timeout/pod-death mid-run still counts as attempted and is never retried.
#   2. SUMMON FAILS CLOSED. Remediate fires ONLY when a recent merge touched the REGRESSING
#      workload's own app path (deterministic path attribution). If the state ConfigMap is
#      UNREADABLE (can't confirm we haven't already tried), or attribution can't run, we do
#      NOT summon — protect the money; the gate still pages so a human handles it.
#   3. GATE PAGES, NOT triage. triage has no Pushover access. A human is paged ONLY when
#      auto-intervention has FAILED (or for a Flux deploy failure the gate alone catches).
#
# CONTAINMENT: same as the shepherd — read-only cluster SA (+ the in-namespace configmaps
# Role for the two runtime ConfigMaps), egress CNP (GitHub/Anthropic/cluster-read), bot token
# minted by the initContainer to /creds (PEM never here), the monthly spend guard inside
# run-shepherd.sh.
set -uo pipefail

PROM="${PROMETHEUS_URL:-http://kube-prometheus-stack-prometheus.observability.svc.cluster.local:9090}"
LOOKBACK_HOURS="${TRIAGE_MERGE_LOOKBACK_HOURS:-3}"
REPO="${REPO:-thaynes43/haynes-ops}"
REPAGE_SUPPRESS_HOURS="${REPAGE_SUPPRESS_HOURS:-6}"
STATE_TTL_HOURS="${STATE_TTL_HOURS:-24}"
NOW="$(date -u +%s)"
SINCE="$(date -u -d "-${LOOKBACK_HOURS} hours" +%FT%TZ 2>/dev/null || date -u +%FT%TZ)"
log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >&2; }

# >>> dev-env-api reach (dev-env DESIGN-064 6.5, OpenProject #739) >>>
# One best-effort, read-only GET /v1/sessions against the dev-env v2 operator API per
# run, as the reach proof: one line on stderr with the HTTP status code (000 when no
# answer came). It never changes this run's exit code or stdout, is bounded at 10
# seconds, and runs once per run (a nested script skips it). It is skipped without a
# word when the client or the token is not mounted; when only the CA is missing, the
# client refuses before sending and the line logs HTTP 000. The same block is in
# respond.sh, run-shepherd.sh, triage.sh and gate.sh;
# scripts/upgrade-agent/dev-env-api-selftest.sh extracts and checks each copy.
dev_env_api_reach() {
  local client="${DEV_ENV_API_CLIENT:-/opt/dev-env-api/dev-env-api.sh}"
  local token="${DEV_ENV_API_TOKEN_FILE:-/var/run/secrets/dev-env/token}"
  local code="" bound=()
  [ "${DEV_ENV_API_REACHED:-}" = 1 ] && return 0
  { [ -x "$client" ] && [ -r "$token" ]; } || return 0
  export DEV_ENV_API_REACHED=1
  if command -v timeout >/dev/null 2>&1; then bound=(timeout -k 1 9); fi
  code="$(DEV_ENV_API_CONNECT_TIMEOUT=3 DEV_ENV_API_MAX_TIME=8 ${bound[@]+"${bound[@]}"} "$client" list 2>&1 >/dev/null \
    | sed -n 's|^dev-env-api: GET /v1/sessions HTTP \([0-9][0-9][0-9]\)$|\1|p' | head -n 1)" || true
  printf '%s dev-env-api reach: GET /v1/sessions HTTP %s\n' "$(date -u +%FT%TZ)" "${code:-000}" >&2
  return 0
}
dev_env_api_reach || true
# <<< dev-env-api reach <<<

GH_TOKEN="$(cat /creds/gh_token 2>/dev/null || true)"
[ -n "$GH_TOKEN" ] || { log "FATAL: /creds/gh_token missing (mint failed) — cannot attribute merges."; exit 1; }
export GH_TOKEN   # so `gh` and `git` (via the clone URL) both see it

# ── SHARED coordination logic — single-sourced from the upgrade-coordination-lib
#    ConfigMap (see health-gate/app/resources/coordination-lib.sh; replaces the old
#    byte-identical duplicated block). Missing lib => cannot compute the coordination
#    signature => FAIL CLOSED (rule 2: never summon on unverifiable state). ──
if ! . "${COORD_LIB:-/opt/coordination/coordination-lib.sh}" 2>/dev/null; then
  log "FATAL: coordination-lib.sh missing/unreadable — cannot compute regression signatures; NOT summoning (the gate pages independently)."
  exit 1
fi

# ── state READ for the summon decision — MUST distinguish "readable" from "unreadable" so
#    the summon can FAIL CLOSED (rule 2): sets STATE_READ_STATUS = ok | absent | error and
#    STATE_JSON (the whole CM when ok). A clean NotFound is `absent` (verifiably no prior
#    state => a first attempt is safe to make); any other kubectl failure is `error`
#    (UNVERIFIABLE => do NOT summon, protect spend). ──
STATE_READ_STATUS=""
STATE_JSON=""
state_read() {
  local errf rc err
  errf="$(mktemp 2>/dev/null || echo "/tmp/staterr.$$")"
  STATE_JSON="$(kubectl -n "$STATE_NS" get configmap "$STATE_CM" -o json 2>"$errf")"
  rc=$?
  err="$(cat "$errf" 2>/dev/null)"
  rm -f "$errf" 2>/dev/null
  if [ "$rc" -eq 0 ]; then STATE_READ_STATUS=ok; return 0; fi
  STATE_JSON=""
  case "$err" in
    *NotFound*|*"not found"*) STATE_READ_STATUS=absent ;;
    *) STATE_READ_STATUS=error ;;
  esac
}
entry_of() {  # $1=whole-CM JSON $2=sig -> compact-JSON entry or ""
  printf '%s' "$1" | jq -c --arg k "$2" '(.data[$k] // "") | if . == "" then empty else (fromjson? // {}) end' 2>/dev/null
}

# ── state WRITE (triage owns class/attempted/result; create OR replace via the in-namespace
#    configmaps Role). last_paged + first_seen are PRESERVED so the gate's page de-dupe holds. ──
state_upsert() {  # <sig> <class> <attempted> <result> [note] ; RETURNS the write rc (0=persisted).
  # The caller MUST check the rc when it is CLAIMING an attempt (cost safety): if the
  # attempted=1 write did not land, the attempt is not durably recorded, so summoning
  # would risk a re-spend next cycle — the summon path fails CLOSED on a non-zero rc.
  # note (2026-07-06): the shepherd's final summary line (BREAK-GLASS/HOLD/report) —
  # the gate puts it in the page body so a human sees WHY without digging Job logs.
  # Empty note preserves any existing one.
  local sig="$1" class="$2" att="$3" res="${4:-none}" note="${5:-}"
  [ -n "$res" ] || res=none
  local ttl rc cur
  ttl="$(( STATE_TTL_HOURS * 3600 ))"
  if kubectl -n "$STATE_NS" get configmap "$STATE_CM" >/dev/null 2>&1; then
    cur="$(kubectl -n "$STATE_NS" get configmap "$STATE_CM" -o json 2>/dev/null)"
    # Story 554: never write over the night lane's claim. The lane owns its entry
    # (holder=lane); triage's class/attempted/result would change what the gate reads.
    if [ "$(printf '%s' "$cur" | jq -r --arg k "$sig" '(.data[$k] // "{}") | (fromjson? // {}) | .holder // ""' 2>/dev/null)" = "lane" ]; then
      log "state: sig=$sig is held by the night lane — NOT writing over its claim (story 554)."
      return 1
    fi
    printf '%s' "$cur" \
      | jq --arg k "$sig" --arg class "$class" --arg att "$att" --arg res "$res" --arg note "$note" \
           --argjson now "$NOW" --argjson ttl "$ttl" '
          .data = (.data // {})
          | ((.data[$k] // "{}") | (fromjson? // {})) as $e
          | .data[$k] = (($e + {class:$class, attempted:$att, result:$res,
                note:(if $note == "" then ($e.note // "") else $note end),
                first_seen:($e.first_seen // ($now|tostring)),
                last_paged:($e.last_paged // "0")}) | tojson)
          | .data |= with_entries(
                select(.key == $k
                       or ((((.value | (fromjson? // {}) | (.first_seen // "0") | tonumber?) // 0)) > ($now - $ttl))))
        ' 2>/dev/null \
      | kubectl -n "$STATE_NS" replace -f - >/dev/null 2>&1
    rc=${PIPESTATUS[2]:-1}
  else
    kubectl -n "$STATE_NS" create configmap "$STATE_CM" --dry-run=client -o json 2>/dev/null \
      | jq --arg k "$sig" --arg class "$class" --arg att "$att" --arg res "$res" --arg note "$note" --argjson now "$NOW" '
          .data = { ($k): (({class:$class, attempted:$att, result:$res, note:$note,
                first_seen:($now|tostring), last_paged:"0"}) | tojson) }
        ' 2>/dev/null \
      | kubectl -n "$STATE_NS" create -f - >/dev/null 2>&1
    rc=${PIPESTATUS[2]:-1}
  fi
  if [ "${rc:-1}" -eq 0 ]; then
    log "state: upsert sig=$sig class=$class attempted=$att result=$res (+pruned >${STATE_TTL_HOURS}h)"
  else
    log "state: WARN upsert sig=$sig failed rc=$rc (RBAC/conflict?) — a CLAIM caller fails CLOSED; the gate then FAILS SAFE to paging"
  fi
  return "${rc:-1}"
}

# ── THE NIGHT LANE'S CLAIM (story 554) ── The night lane (shepherd/app/resources/night-claim.mjs)
# claims a regression it will revert in this same ConfigMap, under the same signature (it runs
# coordination-lib.sh itself to compute it), in the claim format triage and the gate read
# (class=upgrade attempted=1 result=inprogress) plus holder=lane, pr, lane_state, claimed_at,
# until and ids (the ids of the coordination set that belong to its target). A signature the
# lane holds is not triage's: triage does not summon remediation for it, does not write its
# entry, and says so in its log. Story: https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/554
#
# lane_hold <state-json> <sig> <reg-ids> — rc0 (and one line on stdout) when the lane holds
# this regression: the entry for <sig> has holder=lane, or another lane claim still working
# (lane_state working or reverting, until not passed) names one of <reg-ids>. The second covers a set that
# changed since the lane claimed it (an unrelated failure joined, a pod left): the signature
# moved, the regression did not.
lane_hold() {
  printf '%s' "$1" | jq -er --arg k "$2" --arg ids "$3" --argjson now "$NOW" '
    (.data // {}) as $d
    | ($ids | split("\n") | map(select(. != ""))) as $mine
    | (($d[$k] // "") | if . == "" then {} else (fromjson? // {}) end) as $e
    | if ($e | type) == "object" and ($e.holder // "") == "lane" then
        "sig=\($k) is held by the night lane for #\($e.pr // "?") (lane_state \($e.lane_state // "?"), result \($e.result // "?"))"
      else
        ([ $d | to_entries[] | select(.key != $k)
           | .key as $sk | (.value | fromjson? // {}) as $o
           | select(($o | type) == "object" and ($o.holder // "") == "lane" and (["working", "reverting"] | index($o.lane_state // "") != null)
                    and ((($o.until // "0") | tostring | tonumber? // 0) > $now))
           | [ ($o.ids // [])[] | select(. as $i | $mine | index($i) != null) ] as $hit
           | select(($hit | length) > 0)
           | "the night lane holds \($sk) for #\($o.pr // "?") (\($o.lane_state) until \($o.until)), which names \($hit | join(", "))" ]
         | first) // empty
      end' 2>/dev/null
}

# state_claim <sig> <reg-ids> — triage's claim of the attempt, one holder (story 554). It decides
# and writes on the SAME read: a replace at that read's resourceVersion, or a create when the
# ConfigMap is absent. A write by anyone in between (the lane's claim, the gate's last_paged)
# makes the API server refuse it (Conflict, AlreadyExists); triage then reads again: an entry
# now held (attempted=1, or the lane's) belongs to the winner and triage stands down; one still
# free is tried once more. RETURNS 0 = claimed; 1 = not claimed (held, unreadable, refused):
# the caller FAILS CLOSED (no summon; the gate pages).
state_claim() {
  local sig="$1" ids="$2" try out rc held ttl
  ttl="$(( STATE_TTL_HOURS * 3600 ))"
  for try in 1 2; do
    state_read
    if [ "$STATE_READ_STATUS" = "error" ]; then
      log "sig=$sig: claim: the state CM is unreadable — FAIL CLOSED."
      return 1
    fi
    if [ "$STATE_READ_STATUS" = "ok" ]; then
      if held="$(lane_hold "$STATE_JSON" "$sig" "$ids")"; then
        log "sig=$sig: claim: $held — standing down: not triage's."
        return 1
      fi
      if [ "$(jget "$(entry_of "$STATE_JSON" "$sig")" attempted)" = "1" ]; then
        log "sig=$sig: claim: another run holds it (attempted=1) — standing down."
        return 1
      fi
      out="$(printf '%s' "$STATE_JSON" | jq --arg k "$sig" --arg ids "$ids" --argjson now "$NOW" --argjson ttl "$ttl" '
          .data = (.data // {})
          | ((.data[$k] // "{}") | (fromjson? // {})) as $e
          | .data[$k] = (($e + {class:"upgrade", attempted:"1", result:"none", note:($e.note // ""), holder:"triage",
                ids:($ids | split("\n") | map(select(. != ""))),
                first_seen:($e.first_seen // ($now|tostring)), last_paged:($e.last_paged // "0")}) | tojson)
          | .data |= with_entries(
                select(.key == $k
                       or ((((.value | (fromjson? // {}) | (.first_seen // "0") | tonumber?) // 0)) > ($now - $ttl))))
        ' 2>/dev/null)"
      [ -n "$out" ] || { log "sig=$sig: claim: could not build the entry — FAIL CLOSED."; return 1; }
      printf '%s' "$out" | kubectl -n "$STATE_NS" replace -f - >/dev/null 2>&1
      rc=$?
    else
      kubectl -n "$STATE_NS" create configmap "$STATE_CM" --dry-run=client -o json 2>/dev/null \
        | jq --arg k "$sig" --arg ids "$ids" --argjson now "$NOW" '
            .data = { ($k): (({class:"upgrade", attempted:"1", result:"none", note:"", holder:"triage",
                  ids:($ids | split("\n") | map(select(. != ""))),
                  first_seen:($now|tostring), last_paged:"0"}) | tojson) }' 2>/dev/null \
        | kubectl -n "$STATE_NS" create -f - >/dev/null 2>&1
      rc=${PIPESTATUS[2]:-1}
    fi
    if [ "${rc:-1}" -eq 0 ]; then
      log "state: claim sig=$sig class=upgrade attempted=1 holder=triage (written at the version read)"
      return 0
    fi
    log "sig=$sig: claim refused (rc=$rc: Conflict or AlreadyExists, or RBAC) — reading again."
  done
  log "sig=$sig: could not claim at a stable version — FAIL CLOSED, NOT summoning."
  return 1
}

# state_prune — drop entries older than the TTL (approximates "regression no longer present"
# race-safely: a just-cleared signature lingers <= TTL, never pruned out from under a gate
# cycle mid-read). Cheap; run every cycle.
# nonupgrade_record — persist class=nonupgrade for a sig WITHOUT lowering a prior claim (#3182).
#   <sig> <entry (compact JSON, "" if none)> <STATE_READ_STATUS>
# The gate reads only class/result/first_seen, so class=nonupgrade keeps its behaviour
# (phase none: Flux still pages, a non-upgrade pod crashloop does not). `attempted` is
# read by triage alone and is the at-most-once guard: it must never go 1 -> 0. It used
# to: once a remediated sig aged past the merge lookback, this path rewrote it
# `attempted=0 result=none`, and the next merge to main while the failure persisted
# (the fix PR's own merge included) re-summoned remediate, filed another escalation and
# paged again. Seen live on 2026-09-25 for sig cce9e6af45bf. An unreadable state CM
# writes nothing: a blind write could erase a claim it cannot see.
nonupgrade_record() {
  local sig="$1" entry="$2" read_status="$3"
  if [ "$read_status" != "ok" ]; then
    log "sig=$sig: state CM unreadable — NOT recording class=nonupgrade (a blind write could erase a prior attempt claim)."
    return 0
  fi
  if [ "$(jget "$entry" attempted)" = "1" ]; then
    state_upsert "$sig" nonupgrade 1 "$(jget "$entry" result)"
  else
    state_upsert "$sig" nonupgrade 0 none
  fi
}

state_prune() {
  kubectl -n "$STATE_NS" get configmap "$STATE_CM" >/dev/null 2>&1 || return 0
  local ttl out
  ttl="$(( STATE_TTL_HOURS * 3600 ))"
  out="$(kubectl -n "$STATE_NS" get configmap "$STATE_CM" -o json 2>/dev/null \
    | jq --argjson now "$NOW" --argjson ttl "$ttl" '
        .data = (.data // {})
        | .data |= with_entries(
              select((((.value | (fromjson? // {}) | (.first_seen // "0") | tonumber?) // 0) > ($now - $ttl))))
      ' 2>/dev/null)"
  [ -n "$out" ] || return 0
  printf '%s' "$out" | kubectl -n "$STATE_NS" replace -f - >/dev/null 2>&1 \
    && log "state: pruned entries older than ${STATE_TTL_HOURS}h" \
    || true
}

# ── ATTRIBUTION (deterministic, no LLM). class=upgrade iff a merge to main in the lookback
#    window touched a REGRESSING workload's own app path under kubernetes/**. High-confidence
#    tokens only (Flux release name; a pod's app.kubernetes.io/name + owner-derived name) to
#    bias toward the SAFE outcome (a false `nonupgrade` merely means the gate pages a Flux
#    failure with less context and never auto-remediates a pod; a false `upgrade` would waste
#    an LLM summon AND could wrongly suppress a page). FAIL-SAFE: any git error => nonupgrade.
#    ANY regressing id matching a merge path => upgrade (the Flux release name is the reliable
#    signal; a real upgrade regression almost always fails the HR too), EXCEPT a pod that had
#    already FAILED before every such merge (failed_before_merges). ──
seg_match() {  # $1=token (a whole path segment) $2=slash-wrapped path list ; rc0 if present
  local tok="$1"
  [ -n "$tok" ] || return 1
  case "$tok" in *[!a-zA-Z0-9._-]*) return 1;; esac
  printf '%s' "$2" | grep -qF "/$tok/"
}

pod_tokens() {  # $1=ns $2=pod -> newline app tokens (label + owner-derived)
  local ns="$1" pod="$2" lbl ownerkind owner
  lbl="$(kubectl get pod -n "$ns" "$pod" -o jsonpath='{.metadata.labels.app\.kubernetes\.io/name}' 2>/dev/null)"
  [ -n "$lbl" ] && printf '%s\n' "$lbl"
  ownerkind="$(kubectl get pod -n "$ns" "$pod" -o jsonpath='{.metadata.ownerReferences[0].kind}' 2>/dev/null)"
  owner="$(kubectl get pod -n "$ns" "$pod" -o jsonpath='{.metadata.ownerReferences[0].name}' 2>/dev/null)"
  if [ "$ownerkind" = "ReplicaSet" ] && [ -n "$owner" ]; then
    printf '%s\n' "${owner%-*}"   # strip the RS template hash -> Deployment name
  elif [ -n "$owner" ]; then
    printf '%s\n' "$owner"
  fi
}

id_attributable() {  # $1=identifier $2=slash-wrapped path list ; rc0 if a merge touched it
  local id="$1" wrapped="$2" name ns pod tok
  case "${id%%/*}" in
    flux)  name="${id##*/}"; seg_match "$name" "$wrapped" && return 0; return 1 ;;
    pod)
      ns="$(printf '%s' "$id" | cut -d/ -f2)"
      pod="$(printf '%s' "$id" | cut -d/ -f3-)"
      for tok in $(pod_tokens "$ns" "$pod"); do
        seg_match "$tok" "$wrapped" && return 0
      done
      return 1 ;;
    *)     return 1 ;;
  esac
}

# pod_failed_at <ns> <pod> — epoch of the last container finish of a pod whose phase is Failed.
# Prints NOTHING when the pod is not Failed or that time is not certain: a container still shown
# running, a terminated one with no finishedAt (ContainerStatusUnknown), or an app container that
# never ran although no init container failed (evicted, refused at admission).
# TZ=UTC: jq 1.6 reads fromdateiso8601 in local time (see collect_regressions).
pod_failed_at() {  # $1=ns $2=pod
  kubectl get pod -n "$1" "$2" -o json 2>/dev/null \
    | TZ=UTC jq -r '.status | select(.phase == "Failed")
        | (.initContainerStatuses // []) as $init | (.containerStatuses // []) as $app
        | select(all(($init + $app)[]; .state.running == null))
        | select(any($init[]; (.state.terminated.exitCode // 0) != 0)
                 or (($app | length) > 0 and all($app[]; .state.terminated != null)))
        | [($init + $app)[].state.terminated | select(. != null) | .finishedAt | fromdateiso8601]
        | select(all(.[]; . > 0)) | max' 2>/dev/null
}

# failed_before_merges <id> <merges> — rc0 (and both times on stdout, for the log) when <id> is a
# pod that had already FAILED before EVERY merge in the window that touches its app path: none of
# them can have broken it. <merges> is one "<committer epoch> /<path>/" line per changed path.
# 2026-12-28: #5546 FIXED the cigar crawl; the crawl pod that had failed 19 h earlier was still
# in the set, so the fix was blamed for it: a summon, BREAK-GLASS and two pages for no upgrade.
# rc1 = attribute as before: a flux id, a pod that is not Failed (running, crash-looping), a
# finish time that cannot be read, or a merge at or before the failure.
failed_before_merges() {
  local ns pod at first tok
  case "$1" in pod/*) ;; *) return 1 ;; esac
  ns="$(printf '%s' "$1" | cut -d/ -f2)"
  pod="$(printf '%s' "$1" | cut -d/ -f3-)"
  at="$(pod_failed_at "$ns" "$pod")"
  [ -n "$at" ] || return 1
  first="$(for tok in $(pod_tokens "$ns" "$pod"); do
      seg_match "$tok" "$2" && printf '%s\n' "$2" | grep -F "/$tok/"
    done | sort -n | head -n 1 | cut -d' ' -f1)"
  [ -n "$first" ] && [ "$at" -lt "$first" ] 2>/dev/null || return 1
  printf 'failed %s, first such merge %s' "$(date -u -d "@$at" +%FT%TZ)" "$(date -u -d "@$first" +%FT%TZ)"
}

# hr_admission_blocked <ns> <name> — rc0 if this HelmRelease failed on an ADMISSION-webhook
# / policy DENIAL (Kyverno signature/PSS/registry, or native PSA). Such a failure is NOT
# remediable by reverting the bump: the fix is build-side (sign the image) or a human
# policy decision, and auto-reverting would undo legit work AND work around a security
# policy. Excluded from attribution so triage never auto-summons a revert for it. (Caught
# haynesnetwork v0.40.1 unsigned, 2026-07-11 — another agent's build, correctly blocked.)
hr_admission_blocked() {  # $1=ns $2=name
  kubectl -n "$1" get helmrelease "$2" -o json 2>/dev/null \
    | jq -e '[.status.conditions[]?.message // "" | select(test("admission webhook|denied the request|no signatures found|blocked due to the following polic";"i"))] | length > 0' >/dev/null 2>&1
}

# hr_upgrade_failed <ns> <name> — rc0 if Flux ITSELF marks this HelmRelease a failed
# install/upgrade (Stalled=True, or a Released/Ready reason of UpgradeFailed/InstallFailed/
# RetriesExceeded). A direct, timing-INDEPENDENT attribution: Flux is telling us "the
# change to this release did not apply" — which is exactly an upgrade regression,
# regardless of when the triggering merge landed.
hr_upgrade_failed() {  # $1=ns $2=name
  kubectl -n "$1" get helmrelease "$2" -o json 2>/dev/null \
    | jq -e '[.status.conditions[]? | select(
        (.type=="Stalled" and .status=="True")
        or (((.type=="Released") or (.type=="Ready")) and ((.reason // "") | test("UpgradeFailed|InstallFailed|RetriesExceeded")))
      )] | length > 0' >/dev/null 2>&1
}

attribute() {  # $1=sig (log only) $2=REG_IDS -> "upgrade" | "nonupgrade"
  local ids="$2" dir paths merges wrapped id ns name filtered before
  # ── (0) EXCLUDE admission/policy-blocked HelmReleases from ALL attribution ── a Kyverno/
  # PSA admission DENIAL (unsigned image, PSS, registry, RBAC) is not fixed by reverting
  # the bump; auto-reverting would undo legit work and route around a security policy. Drop
  # those ids up front so NEITHER path (Flux-native nor git-window) attributes them. The
  # gate still pages the Flux failure so a human/the-build-agent handles it.
  filtered=""
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    case "$id" in
      flux/HelmRelease/*)
        ns="$(printf '%s' "$id" | cut -d/ -f3)"; name="$(printf '%s' "$id" | cut -d/ -f4-)"
        if hr_admission_blocked "$ns" "$name"; then
          log "attribution: '$id' failed on an ADMISSION/policy denial (build/policy fix, not a revert) — excluding from auto-remediation; the gate pages it for a human."
          continue
        fi ;;
    esac
    filtered="${filtered}${id}
"
  done <<EOF
$ids
EOF
  ids="$filtered"
  if [ -z "$(printf '%s' "$ids" | tr -d '[:space:]')" ]; then
    log "attribution: nothing auto-remediable after excluding admission-blocked HR(s) => class=nonupgrade."
    printf 'nonupgrade'; return 0
  fi
  # ── (1) FLUX-NATIVE upgrade-failure signal (timing-independent) ── A HelmRelease that
  # Flux marks Stalled/UpgradeFailed is a failed upgrade BY DEFINITION, so attribute it
  # WITHOUT the git-window heuristic. A slow retry/rollback cycle can push the persistent
  # NotReady past TRIAGE_MERGE_LOOKBACK_HOURS so the merge falls out of `git log --since`
  # — exactly how mcp-grafana 0.17.1 slipped through 2026-07-10 (merged 09:50, only
  # persistently-failed hours later → nonupgrade → never remediated). This reads it
  # straight from Flux's own status; no clone/timing needed.
  while IFS= read -r id; do
    case "$id" in
      flux/HelmRelease/*)
        ns="$(printf '%s' "$id" | cut -d/ -f3)"; name="$(printf '%s' "$id" | cut -d/ -f4-)"
        if hr_upgrade_failed "$ns" "$name"; then
          log "attribution: '$id' is Flux Stalled/UpgradeFailed => class=upgrade (Flux's own failed-upgrade signal; timing-independent)."
          printf 'upgrade'; return 0
        fi ;;
    esac
  done <<EOF
$ids
EOF
  # ── (2) git-log path correlation (the original recent-merge heuristic) for everything
  #        else — pod crashloops and non-HR regressions. ──
  dir="$(mktemp -d 2>/dev/null || echo "/tmp/triage-attrib.$$")"
  # Shallow, bounded (depth=50) clone JUST for path attribution. FAIL-SAFE: any failure
  # => nonupgrade (never summon on a guess; the gate still catches a Flux failure).
  if ! git clone --depth 50 --quiet "https://x-access-token:${GH_TOKEN}@github.com/${REPO}.git" "$dir" >/dev/null 2>&1; then
    log "attribution: clone failed — FAIL-SAFE to nonupgrade."
    rm -rf "$dir" 2>/dev/null
    printf 'nonupgrade'
    return 0
  fi
  paths="$(git -C "$dir" log --since="$SINCE" --name-only --pretty=format: 2>/dev/null | sed '/^$/d' | LC_ALL=C sort -u)"
  # The same paths with the commit's COMMITTER time (when it landed on main), for
  # failed_before_merges. A commit with no parent is the edge of the shallow clone: merges
  # older than it are hidden, so it gets time 0 and no pod counts as failed before it.
  merges="$(git -C "$dir" log --since="$SINCE" --name-only --pretty=format:'%x09%ct %P' 2>/dev/null \
    | awk '/^\t/ { ct = (NF > 1) ? $1 : 0; next } NF { print ct " /" $0 "/" }')"
  rm -rf "$dir" 2>/dev/null
  if [ -z "$paths" ]; then
    log "attribution: no changed paths in the lookback window — nonupgrade."
    printf 'nonupgrade'
    return 0
  fi
  wrapped="$(printf '%s\n' "$paths" | sed 's#^#/#; s#$#/#')"
  while IFS= read -r id; do
    [ -n "$id" ] || continue
    if id_attributable "$id" "$wrapped"; then
      if before="$(failed_before_merges "$id" "$merges")"; then
        log "attribution: '$id' had already FAILED before every recent merge that touched its app path ($before) — no such merge can have broken it; NOT attributable."
        continue
      fi
      log "attribution: '$id' <- a recent merge touched its app path => class=upgrade."
      printf 'upgrade'
      return 0
    fi
    log "attribution: '$id' has NO matching recent merge path."
  done <<EOF
$ids
EOF
  log "attribution: no regressing workload is attributable to a recent merge => class=nonupgrade."
  printf 'nonupgrade'
}

# ── 1. Detect the current regression set (deterministic; SAME logic the gate runs). ──
collect_regressions
[ "$SIG_PODS_STATUS" = "ok" ] || log "WARN: persisted-pods query failed (parse/timeout) — pods dimension blind this run."
if [ -z "$REG_IDS" ]; then
  log "no active regression — pruning stale coordination state. exit."
  state_prune
  exit 0
fi
SIG="$(sig_of "$(sig_key_of "$REG_IDS")")"
REG_SUMMARY="$(printf '%s' "$REG_IDS" | tr '\n' ' ')"
log "active regression sig=$SIG: ${REG_SUMMARY}"

# ── 2. Read state (fail-closed aware) + attribute the regression. ──
state_read
entry=""
[ "$STATE_READ_STATUS" = "ok" ] && entry="$(entry_of "$STATE_JSON" "$SIG")"
prev_attempted="$(jget "$entry" attempted)"

# Story 554: a regression the night lane holds is not triage's. No attribution, no summon, no
# write (any write here would change what the gate reads of the lane's claim).
if [ "$STATE_READ_STATUS" = "ok" ] && LANE_HELD="$(lane_hold "$STATE_JSON" "$SIG" "$REG_IDS")"; then
  log "$LANE_HELD — not triage's: NOT summoning remediation and NOT writing its entry. The gate pages if the lane's claim passes its own bound unfinished or its revert does not verify."
  exit 0
fi

recent="$(curl -sf -H "Authorization: Bearer ${GH_TOKEN}" -H "Accept: application/vnd.github+json" \
  "https://api.github.com/repos/${REPO}/commits?sha=main&since=${SINCE}&per_page=10" 2>/dev/null | jq 'length' 2>/dev/null)"
if [ "${recent:-0}" -gt 0 ] 2>/dev/null; then
  log "detected ${recent} commit(s) on main since ${SINCE} — attributing."
  CLASS="$(attribute "$SIG" "$REG_IDS")"
else
  log "no merge to main in the last ${LOOKBACK_HOURS}h — regression is NOT upgrade-attributable."
  CLASS="nonupgrade"
fi

# ── 3. Act on the classification (COST first). ──
if [ "$CLASS" = "upgrade" ]; then
  if [ "$prev_attempted" = "1" ]; then
    log "sig=$SIG upgrade-attributable but remediate was ALREADY attempted — NOT re-summoning (at most once, ever); the gate escalates."
    state_upsert "$SIG" upgrade 1 "$(jget "$entry" result)"
    exit 0
  fi
  if [ "$STATE_READ_STATUS" = "error" ]; then
    # UNVERIFIABLE prior state => cannot rule out a prior attempt => FAIL CLOSED (rule 2).
    # Do NOT summon (protect spend) and do NOT write (the write would fail too). The gate
    # fails SAFE and pages this regression, so a human handles it.
    log "sig=$SIG upgrade-attributable but the state CM is UNREADABLE — cannot confirm no prior attempt; FAIL CLOSED, NOT summoning (protect spend). The gate pages."
    exit 0
  fi
  log "sig=$SIG upgrade-attributable, FIRST attempt — claiming the attempt before summoning."
  # Rule 1 (crash-proof at-most-once): claim the attempt BEFORE invoking. A crash/timeout/
  # pod-death mid-run then still counts as attempted and is NEVER retried. result=none keeps
  # the gate suppressing (within the grace window) while remediate is in flight.
  # COST FAIL-CLOSED: if the claim write does NOT land (RBAC glitch, or a resourceVersion
  # race with the gate's last_paged write), we cannot guarantee at-most-once — so do NOT
  # summon (protect spend). The gate fails safe and pages, so a human still handles it.
  # Story 554: the claim decides and writes on one read (state_claim), so triage and the night
  # lane cannot both hold this regression.
  if ! state_claim "$SIG" "$REG_IDS"; then
    log "sig=$SIG: could NOT durably claim the attempt — FAIL CLOSED, NOT summoning (protect spend). The gate pages."
    exit 0
  fi
  log "sig=$SIG: attempt claimed — summoning MODE=remediate."
  prs_before="$(gh pr list -R "$REPO" --state open --json number --jq '[.[].number]|sort' 2>/dev/null || echo '[]')"
  export UPGRADE_AGENT_MODE=remediate
  export UPGRADE_AGENT_PROMPT="A regression appeared after a merge to main within the last ${LOOKBACK_HOURS}h. Detected signals: ${REG_SUMMARY}. Diagnose (read-only) and remediate per .agents/runbooks/upgrade-shepherd.md Mode 2 — forward-fix or git revert/re-pin the culprit bump and enable auto-merge. BAIL EARLY (within a few turns) with a single line 'BREAK-GLASS: <reason>' if the regression is NOT clearly caused by a recent upgrade you can fix via git — immutable field, wedged HelmRelease, stuck finalizer, one-way major, or an infra/KubePrism/etcd/node fault. Do NOT investigate to max-turns, do NOT retry denied cluster writes, do NOT push to main; stay inside kubernetes/**."
  # NOT `exec`: we must regain control to record the outcome.
  /bin/bash /opt/shepherd/run-shepherd.sh
  rc=$?
  log "run-shepherd.sh (remediate) exited rc=$rc — re-checking the regression."
  # Durable verdict (2026-07-06): run-shepherd.sh leaves its final summary line at a
  # well-known path; record it on the state entry so the gate's page says WHY.
  NOTE="$(tr -d '\n\r' < /tmp/shepherd-summary.txt 2>/dev/null | cut -c1-300)"
  prs_after="$(gh pr list -R "$REPO" --state open --json number --jq '[.[].number]|sort' 2>/dev/null || echo '[]')"
  new_pr="$(jq -n --argjson a "${prs_before:-[]}" --argjson b "${prs_after:-[]}" '(($b - $a) | length)' 2>/dev/null || echo 0)"
  collect_regressions
  if [ -z "$REG_IDS" ]; then
    RESULT=fixed
    log "post-remediate: cluster healthy — result=fixed (silent; no page)."
  elif [ "${new_pr:-0}" -gt 0 ] 2>/dev/null; then
    RESULT=pending
    log "post-remediate: still present but remediate opened ${new_pr} new PR(s) — result=pending (Flux applies within ~30m; the gate suppresses through the grace window, then pages if it did not converge)."
  else
    RESULT=failed
    log "post-remediate: still present and NO new PR (break-glass / no-op) — result=failed (the gate pages)."
  fi
  state_upsert "$SIG" upgrade 1 "$RESULT" "$NOTE"
  # ── FAILURE ESCALATION (2026-08-21, backlog 12→13) ── remediate ran and did NOT
  # produce a fix (break-glass / no-op / crash): file an esc-shepherd-* entry keyed
  # on the COORDINATION signature (stable across gate/triage cycles for this exact
  # regression set, so re-fires dedup) — the dev-env-ops executor spawns a joinable
  # session (esc-* lane model) and pages Tom WITH the session name. The gate still pages
  # the failure independently. BEST-EFFORT: a write failure only logs.
  if [ "$RESULT" = "failed" ]; then
    ESCALATE_SIG="$SIG" bash /opt/coordination/escalate.sh shepherd "job:${HOSTNAME:-unknown} triage/remediate sig=$SIG" \
      "remediate FAILED for sig=$SIG — regression persists, no fix PR. Signals: $(printf '%s' "$REG_SUMMARY" | cut -c1-160). Shepherd verdict: ${NOTE:-none recorded}" \
      || log "escalate.sh could not file the esc-shepherd entry (best-effort; state already recorded, the gate pages)"
  fi
  exit 0
fi

log "sig=$SIG is NOT upgrade-attributable (class=nonupgrade) — NOT summoning. The gate pages a Flux deploy failure (sole catcher) but stays silent for a non-upgrade pod crashloop (Alertmanager covers it)."
nonupgrade_record "$SIG" "$entry" "$STATE_READ_STATUS"
exit 0
