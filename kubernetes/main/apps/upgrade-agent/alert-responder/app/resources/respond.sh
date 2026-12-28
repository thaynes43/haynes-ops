#!/usr/bin/env bash
# alert-responder — Track-B1 of the 2026-07-06 agent-ops plan: ENRICH, DON'T ACT.
#
# Every RESPONDER_INTERVAL the CronJob polls Alertmanager for active critical alerts.
# For a NEW alert incident (fingerprint+startsAt never handled), or a due
# investigate re-read, it summons a READ-ONLY Claude Code diagnosis — kubectl
# get/describe, flux get, PromQL/LogQL via the two
# deterministic wrappers, the repo's committed runbooks — and pages the result to
# Pushover as a FOLLOW-UP to the page Alertmanager already sent. The human stays the
# actuator; the 2am page just arrives pre-investigated.
#
# COST DISCIPLINE (the shepherd/triage pattern):
#   - Healthy path = $0: one curl to Alertmanager, exit.
#   - AT MOST ONCE per alert INCIDENT (fingerprint+startsAt; a resolve+refire is a new
#     incident), claim-before-summon (crash-proof), FAIL CLOSED if the claim can't be
#     durably recorded. A persistent investigate receipt permits one separately
#     claimed re-read per diagnosed start time, bounded per workload.
#   - At most RESPONDER_MAX_PER_RUN (1) diagnosis per run; its own monthly spend CM
#     (separate envelope from the shepherd — an alert storm can't eat the upgrade
#     budget) + per-run --max-budget-usd.
# STORM DISCIPLINE (2026-08-20, the rook-ceph page storm — 16 near-identical pages
# in 2.5h while a wedged rook-ceph-cluster HR fanned into ~30 FluxReconciliationFailure
# alerts):
#   - STORM COLLAPSE: >= RESPONDER_STORM_THRESHOLD unhandled incidents of one
#     alertname = ONE diagnosis of the shared root cause, ONE page, all claimed.
#   - COOLDOWN: alertname-wide after a storm, and alertname@ns for an alert
#     with no workload identity, nothing is re-diagnosed within
#     RESPONDER_COOLDOWN_HOURS. A workload's new start time is a new problem,
#     diagnosed at once, at most RESPONDER_NEW_START_CAP times per window.
#     An investigate receipt schedules one bounded persistence re-read.
#   - PAGE CAP: at most RESPONDER_MAX_PAGES_PER_HOUR responder pages; excess
#     diagnoses land in the logs only.
# CONTAINMENT: read-only cluster SA (the shared upgrade-health-gate ClusterRole), NO
# git/gh write credential AT ALL (the repo clone is anonymous read-only), egress CNP =
# DNS/apiserver/observability/Anthropic/Pushover/GitHub only, dontAsk + allowlist.
set -uo pipefail

AM="${ALERTMANAGER_URL:-http://kube-prometheus-stack-alertmanager.observability.svc.cluster.local:9093}"
SEVERITY="${RESPONDER_SEVERITY:-critical}"
ALLOWLIST="${RESPONDER_ALERT_ALLOWLIST:-.*}"
# Skip classes the responder can't ADD VALUE to (keep in sync with the HR env):
# Watchdog-family + Protect.* (appdaemon watchdog owns it) + host-HARDWARE alerts
# (Smart.*/Hardware.*/NodeRAIDDiskFailure — self-evident, unactionable-by-cluster, and
# they RECUR so at-most-once doesn't help; were burning LLM $ on NAS drive wear-out).
DENYLIST="${RESPONDER_ALERT_DENYLIST:-^(Watchdog|InfoInhibitor|AlertmanagerReceiversNotConfigured|Protect.*|Smart.*|Hardware.*|NodeRAIDDiskFailure)$}"
# Namespace-SCOPED ignores (space-separated `alertname@namespace` pairs) — a surgical
# skip for a KNOWN-benign recurring alert without a blanket alertname denylist that would
# also hide the same alert elsewhere. 2026-07-12: OOMKilled@rook-ceph — the ceph-mgr has a
# documented ~8wk memory-leak self-heal OOM cycle; the responder re-diagnosed it 7x this
# month ($). A REAL OOMKilled on any OTHER namespace is still diagnosed; a genuine Ceph OOM
# disaster still surfaces via the gate's Ceph HEALTH_ERR page + Alertmanager. Grow this
# list as we identify other noisy recurrers (the state CM + Loki logs record every diagnosis
# → alertname/cost, so we can see what else is triggering spend before a broader scope call).
IGNORE_PAIRS="${RESPONDER_IGNORE_PAIRS:-OOMKilled@rook-ceph}"
MAX_PER_RUN="${RESPONDER_MAX_PER_RUN:-1}"
MAX_AGE_HOURS="${RESPONDER_MAX_AGE_HOURS:-24}"
STATE_TTL_HOURS="${RESPONDER_STATE_TTL_HOURS:-168}"
# ── Storm/loop guards (2026-08-20, the rook-ceph page storm) ──
# A single root cause (a wedged rook-ceph-cluster HR) fanned out into ~30
# FluxReconciliationFailure alerts; each was its own fingerprint, so every 10-min
# run claimed ONE new incident, re-derived the SAME root cause, and paged — 16
# near-identical pages in 2.5h. Worse, each helm retry flapped alerts
# resolve→refire, minting NEW startsAt values that re-armed at-most-once forever.
#   STORM_THRESHOLD  — >= this many unhandled incidents of one alertname collapse
#                      into ONE diagnosis + ONE page (all fingerprints claimed).
#   COOLDOWN_HOURS   — after a storm of alertname, or alertname@ns for an alert
#                      with no workload identity, re-fires are skipped for this
#                      long even though a new startsAt makes them "new" incidents.
#                      For a workload it is the window the two caps count in,
#                      anchored at the first diagnosis; later ones don't extend it.
#   NEW_START_CAP    — a workload's new start time is diagnosed at the first cycle
#                      that sees it (the 2026-12-25 ImageGen failure refired behind
#                      a cooldown and waited 3h50m), at most this many times per
#                      window after the first diagnosis. A capped start gets no
#                      incident claim, so it is diagnosed after the window.
#   REREAD_CAP       — re-reads per workload per window (one per investigate start).
#   MAX_PAGES_PER_HOUR — hard ceiling on responder pages; excess diagnoses are
#                      logged only (Alertmanager's own page still stands).
STORM_THRESHOLD="${RESPONDER_STORM_THRESHOLD:-3}"
COOLDOWN_HOURS="${RESPONDER_COOLDOWN_HOURS:-6}"
NEW_START_CAP="${RESPONDER_NEW_START_CAP:-3}"
REREAD_CAP="${RESPONDER_REREAD_CAP:-3}"
MAX_PAGES_PER_HOUR="${RESPONDER_MAX_PAGES_PER_HOUR:-3}"
# Six of the existing ten-minute CronJob intervals. The due time is durable
# and wall-clock based, so a delayed Job can pick up an overdue re-read.
REREAD_DELAY_SECONDS="${RESPONDER_REREAD_DELAY_SECONDS:-3600}"
RECEIPT_SCHEMA="haynes.responder-investigate/v2"
# ── AUTONOMOUS REMEDIATION HANDOFF (2026-08-23, Tom's "autonomy first" policy) ──
# The responder stays ENRICH-DON'T-ACT — it still has no write powers and still
# never touches the cluster. What changed is where a completed `ACTION: urgent`
# diagnosis GOES: instead of a second Pushover page telling Tom to go fix it, it
# is handed to the rem-* lane in dev-env-ops, which fixes it inside its own
# containment and pages only if it can't. Tom, verbatim: "If the agent fixes the
# issue NO ESCALATION or PAGE or RC SESSION is necessary."
#   * ACTION: none / investigate  → unchanged behaviour (suppress / page).
#   * ACTION: urgent              → file a rem-* order, DO NOT page.
# FAIL OPEN, ALWAYS: if the order cannot be filed, nobody has the problem, so we
# page exactly as before. Silence is only ever earned by successfully handing the
# incident to something that will act on it.
REMEDIATION_ENABLED="${RESPONDER_REMEDIATION_ENABLED:-1}"
REMEDIATE_SH="${RESPONDER_REMEDIATE_SH:-/opt/coordination/remediate.sh}"
# Stale-lane watchdog deadlines. A rem-* order nobody claims (executor pod down)
# or a session that stops reporting (wedged/killed) would otherwise turn an
# urgent alert into permanent silence — the exact failure this whole redesign
# exists to prevent. The responder runs every 10min regardless of cluster state,
# which makes it the natural watchdog; it needs no new powers to be one.
REM_PENDING_DEADLINE_MIN="${RESPONDER_REM_PENDING_DEADLINE_MIN:-20}"
REM_RUNNING_DEADLINE_MIN="${RESPONDER_REM_RUNNING_DEADLINE_MIN:-120}"
WORK_ORDER_CM="${RESPONDER_WORK_ORDER_CM:-upgrade-work-orders}"
MODEL="${RESPONDER_MODEL:-claude-opus-5-6}"    # plan path: always latest Opus (2026-08-23; 5.6 since 2026-12-28, CLI 2.1.354+)
FALLBACK_MODEL="${RESPONDER_FALLBACK_MODEL:-claude-sonnet-5-5}"  # metered: never Fable/Opus (2026-08-23; Sonnet 5.5 since 2026-09-28)
MAX_TURNS="${RESPONDER_MAX_TURNS:-25}"
MAX_BUDGET="${RESPONDER_MAX_BUDGET_USD:-2.00}"
MONTHLY_CAP="${RESPONDER_MONTHLY_CAP_USD:-15}"
RUN_TIMEOUT="${RESPONDER_TIMEOUT:-12m}"
DRY="${RESPONDER_DRY:-0}"
NS="${RESPONDER_NAMESPACE:-upgrade-agent}"
STATE_CM="alert-responder-state"
SPEND_CM="alert-responder-spend"
REPO_URL="${RESPONDER_REPO_URL:-https://github.com/thaynes43/haynes-ops.git}"
WORKDIR="${HOME}/repo"
NOW="$(date -u +%s)"

log() { printf '%s %s\n' "$(date -u +%FT%TZ)" "$*" >&2; }

# Activity is evidence for diagnosis. Only the existing exact regression-claim
# path below can hold a handoff. A storm is attributed context only when all
# members match the declared scope and started during the activity.
night_activity_context() {
  local snapshot pod_json='{}' ns pod
  snapshot="$(kubectl -n upgrade-agent get configmap upgrade-lane-state -o json --request-timeout=10s 2>/dev/null)" || return 0
  # A pod-only diagnostic can prove direct ownership with the responder's
  # existing Pod read. Keep this to one object per unit and avoid name prefixes.
  if read -r ns pod < <(jq -er --argjson unit "$1" --argjson now "$2" '
    select(.data.activity | fromjson | (.until | type) == "number" and .until > $now)
    | $unit.members | select(length == 1) | .[0].alert.labels
    | select((.namespace | type) == "string" and (.pod | type) == "string")
    | select((.namespace | test("^[a-z0-9][a-z0-9-]{0,62}$")) and (.pod | test("^[a-z0-9][a-z0-9.-]{0,252}$")))
    | [.namespace, .pod] | @tsv' <<< "$snapshot" 2>/dev/null); then
    pod_json="$(kubectl -n "$ns" get pod "$pod" -o json --request-timeout=10s 2>/dev/null)" || pod_json='{}'
  fi
  TZ=UTC jq -er --argjson unit "$1" --argjson now "$2" --argjson pod "$pod_json" '
    def sha: type == "string" and test("^[a-f0-9]{40}$");
    def integer: type == "number" and . == floor and . >= 1 and . <= 9007199254740991;
    def object_id: type == "string" and test("^(Kustomization|HelmRelease|Deployment|StatefulSet|DaemonSet|CronJob)/[a-z0-9][a-z0-9-]{0,62}/[a-z0-9][a-z0-9.-]{0,252}$");
    def label_id($kind; $ns; $name):
      if ($ns | type) == "string" and ($name | type) == "string" then
        "\($kind)/\($ns)/\($name)" | select(object_id)
      else empty end;
    def labels_to_ids:
      if .alertname == "FluxReconciliationFailure" then
        select(.customresource_kind == "Kustomization" or .customresource_kind == "HelmRelease")
        | label_id(.customresource_kind; .exported_namespace; .name)
      else
        label_id("Deployment"; .namespace; .deployment),
        label_id("StatefulSet"; .namespace; .statefulset),
        label_id("DaemonSet"; .namespace; .daemonset),
        label_id("CronJob"; .namespace; .cronjob),
        (select(.namespace == $pod.metadata.namespace and .pod == $pod.metadata.name)
         | $pod.metadata as $m | $m.ownerReferences[]? | select(.controller == true)
         | label_id(.kind; $m.namespace; .name))
      end;
    .data.activity | fromjson
    | select(.schema == "haynes.upgrade-night-activity/v1" and (.pr | integer) and (.head | sha))
    | select((.action == "upgrade" and .original_merge == null) or (.action == "rollback" and (.original_merge | sha)))
    | select((.started_at | integer) and (.until | integer) and .started_at <= $now and $now < .until and .until - .started_at <= 14400)
    | select((.scope | type) == "array" and (.scope | length) > 0 and (.scope | length) <= 64 and all(.scope[]; object_id)) as $activity
    | [$unit.members[].alert
        | ((.startsAt | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601?) // 0) as $started
        | [ .labels | labels_to_ids | . as $id | select($activity.scope | index($id) != null) ]
        | if $started >= $activity.started_at and $started <= $now then . else [] end] as $matches
    | select(($matches | length) > 0 and all($matches[]; length > 0))
    | "Upgrade-night declared \($activity.action) of PR #\($activity.pr) until \($activity.until | todateiso8601). Exact matching objects: \($matches | flatten | unique | join(", ")). Treat this as context and check causality and recovery before deciding the alert is benign."
  ' <<< "$snapshot" 2>/dev/null
}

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

# Quiet claude-code's phone-home (the egress CNP would block it anyway).
export DISABLE_TELEMETRY=1 CLAUDE_CODE_ENABLE_TELEMETRY=0 \
       DISABLE_ERROR_REPORTING=1 DISABLE_AUTOUPDATER=1 DISABLE_NON_ESSENTIAL_MODEL_CALLS=1

# ── AUTH PATH (2026-07-28, saga plan 07 Option A extended to the responder) ──
# PLAN-FIRST, API-FALLBACK — the run-shepherd.sh pattern verbatim. The LLM turn
# runs HERE, in the contained responder pod (alert labels/annotations are a
# prompt-injection surface; dispatching into dev-env would hand that surface the
# dev pod's write powers — see .agents/sagas/dev-env/backlog/07).
#
#   plan → CLAUDE_CODE_OAUTH_TOKEN (Max subscription; $0 API spend), model=$MODEL
#   api  → ANTHROPIC_API_KEY (metered, spend-guarded), model=$FALLBACK_MODEL
#
# CRITICAL: claude-code prefers ANTHROPIC_API_KEY when BOTH are set, so the plan
# path must UNSET it — otherwise we'd silently keep billing the API while
# believing we're on the plan. The key is stashed and restored for the fallback.
AUTH_PATH="api"
ANTHROPIC_API_KEY_STASH="${ANTHROPIC_API_KEY:-}"
if [ -n "${CLAUDE_CODE_OAUTH_TOKEN:-}" ]; then
  AUTH_PATH="plan"
  unset ANTHROPIC_API_KEY
  log "auth: Max plan (CLAUDE_CODE_OAUTH_TOKEN); API key held in reserve for fallback."
elif [ -n "${ANTHROPIC_API_KEY_STASH}" ]; then
  log "auth: API key (no plan token mounted)."
else
  log "FATAL: neither CLAUDE_CODE_OAUTH_TOKEN nor ANTHROPIC_API_KEY is set."; exit 1
fi

# `%Y-%m-%d-%H` (no colon/T): the bucket lands in a ConfigMap key, see sk().
HOUR_BUCKET="$(date -u +%Y-%m-%d-%H)"
page() {  # $1=title-suffix $2=message ; priority 0 (the ORIGINAL critical already
          # paged at prio 1 via Alertmanager — this is the follow-up diagnosis).
          # Rate-capped at MAX_PAGES_PER_HOUR (2026-08-20 storm guard): an alert
          # storm must never turn the responder into a second spam source — the
          # diagnosis always lands in the logs either way.
  if [ "$DRY" = "1" ]; then log "DRY: would page '[responder] $1' :: $2"; return 0; fi
  local sent
  sent="$(printf '%s' "$STATE_JSON" | jq -r --arg k "pages.$HOUR_BUCKET" \
    '(.[$k] // "{}") | (fromjson? // {}) | (.count // "0") | tonumber? // 0' 2>/dev/null)" || sent=0
  if [ "${sent:-0}" -ge "$MAX_PAGES_PER_HOUR" ] 2>/dev/null; then
    log "PAGE-CAPPED ($1): $sent pages already this hour (cap $MAX_PAGES_PER_HOUR) — diagnosis kept in logs only."
    return 0
  fi
  : "${PUSHOVER_TOKEN:?}" ; : "${PUSHOVER_USER_KEY:?}"
  curl -sf --max-time 10 https://api.pushover.net/1/messages.json \
    --form-string "token=${PUSHOVER_TOKEN}" \
    --form-string "user=${PUSHOVER_USER_KEY}" \
    --form-string "title=[responder] $1" \
    --form-string "message=$2" \
    --form-string "priority=0" >/dev/null \
    && { log "paged: [responder] $1"
         state_write "$(jq -nc --arg k "pages.$HOUR_BUCKET" --argjson now "$NOW" --argjson n "$(( sent + 1 ))" \
           '{($k): ({count:($n|tostring), first_seen:($now|tostring)} | tojson)}')" \
           || log "WARN: could not record page count (cap may under-enforce this hour)"; } \
    || log "PAGE FAILED: [responder] $1"
}

# ── spend guard (same shape as the shepherd's, SEPARATE envelope) ──
SPEND_MONTH="$(date -u +%Y-%m)"; SPEND_PRIOR="0"
spend_guard() {
  local cm m
  cm="$(kubectl -n "$NS" get configmap "$SPEND_CM" -o json 2>/dev/null)" || {
    log "spend-guard: cannot read $SPEND_CM (proceeding; account balance is the backstop)"; return 0; }
  m="$(printf '%s' "$cm" | jq -r '.data.month // ""')"
  SPEND_PRIOR="$(printf '%s' "$cm" | jq -r '.data.spent_usd // "0"')"
  [ "$m" = "$SPEND_MONTH" ] || SPEND_PRIOR="0"
  if awk -v s="$SPEND_PRIOR" -v b="$MAX_BUDGET" -v c="$MONTHLY_CAP" 'BEGIN{exit !(s + b > c)}'; then
    log "spend-guard: MTD \$$SPEND_PRIOR + run cap \$$MAX_BUDGET would exceed \$$MONTHLY_CAP — SKIPPING (responder is always unattended)."
    return 1
  fi
  return 0
}
record_spend() {
  local cost new
  cost="$(jq -r '.total_cost_usd // .cost_usd // 0' "$1" 2>/dev/null)"; [ -n "$cost" ] && [ "$cost" != "null" ] || cost=0
  new="$(awk -v a="${SPEND_PRIOR:-0}" -v b="$cost" 'BEGIN{printf "%.4f", a + b}')"
  kubectl -n "$NS" create configmap "$SPEND_CM" \
    --from-literal=month="$SPEND_MONTH" --from-literal=spent_usd="$new" \
    --dry-run=client -o yaml | kubectl -n "$NS" apply -f - >/dev/null 2>&1 \
    && log "spend: +\$$cost => MTD \$$new / \$$MONTHLY_CAP" \
    || log "spend: WARN could not record \$$cost"
}

# ── incident state (at-most-once per fingerprint+startsAt, TTL-pruned) ──
# Read ONCE per run into STATE_JSON (the cron is concurrencyPolicy: Forbid, so no
# writer races us); all membership checks are in-memory, all writes go through
# state_write (which merges + TTL-prunes + refreshes the in-memory copy).
sig_of() { printf '%s' "$1" | sha256sum | grep -oE '[0-9a-f]{64}' | head -1 | cut -c1-12; }
sk() {  # sanitize a constructed state key to the ConfigMap-legal charset.
        # CM data keys must match [-._a-zA-Z0-9]+ — the API server REJECTS the
        # whole write otherwise, which fails claims closed and silently disables
        # diagnosis (bitten 2026-08-20 with `cool:<name>@<ns>` keys).
  printf '%s' "$1" | tr -c 'a-zA-Z0-9._-' '_'
}
STATE_JSON='{}'
STATE_RAW="$(kubectl -n "$NS" get configmap "$STATE_CM" -o json 2>&1)"; STATE_RC=$?
if [ $STATE_RC -ne 0 ]; then
  case "$STATE_RAW" in
    *NotFound*|*"not found"*) STATE_JSON='{}' ;;  # verifiably no prior state
    *) log "state: UNREADABLE ($STATE_RAW) — failing CLOSED (every incident treated as handled)."
       STATE_JSON='__UNREADABLE__' ;;
  esac
else
  STATE_JSON="$(printf '%s' "$STATE_RAW" | jq -c '.data // {}' 2>/dev/null)" || STATE_JSON='__UNREADABLE__'
fi
state_has() {  # $1=key ; rc0 = already handled. Unreadable state => handled
               # (FAIL CLOSED — protect spend; Alertmanager already paged the human).
  [ "$STATE_JSON" = "__UNREADABLE__" ] && return 0
  printf '%s' "$STATE_JSON" | jq -e --arg k "$1" '.[$k] // empty' >/dev/null 2>&1
}
workload_cool_key() {  # $1=alert JSON, $2=alertname
  # Prefer explicit controller or Flux object labels. Container alerts without
  # controller labels use their exact pod/container; never infer a controller
  # from a pod name. Other alerts retain fingerprint identity across re-fires.
  # No object and no fingerprint is no identity (rc 1): the caller then keeps
  # main's alertname@ns cooldown rather than lump unrelated alerts together.
  local identity digest
  identity="$(jq -ce '
    .labels as $l
    | (["deployment", "statefulset", "daemonset", "cronjob", "pod"]
       | map(select(($l[.] // "") != "")) | first) as $kind
    | [(if $l.alertname == "FluxReconciliationFailure"
        then ($l.exported_namespace // $l.namespace // "")
        else ($l.namespace // $l.exported_namespace // "") end),
       (if $l.alertname == "FluxReconciliationFailure"
           and ($l.customresource_kind // "") != "" and ($l.name // "") != ""
        then [$l.customresource_kind, $l.name]
        elif $kind != null then [$kind, $l[$kind]]
        else ["fingerprint", .fingerprint] end),
       ($l.container // "")]
    | select((.[1][1] // "") != "")
  ' <<< "$1")" || return 1
  digest="$(sig_of "$identity")" || return 1
  sk "cool.$2.workload.$digest"
}
cooldown_active() {  # rc0 if any supplied state key is still cooling.
  [ "$STATE_JSON" = "__UNREADABLE__" ] && return 0
  local cd=$(( COOLDOWN_HOURS * 3600 ))
  printf '%s' "$STATE_JSON" | jq -e \
      --argjson now "$NOW" --argjson cd "$cd" '
    [$ARGS.positional[] as $key | .[$key] // empty] | map(fromjson? // {})
    | any(.[]; ((.first_seen // "0") | tonumber? // 0) > ($now - $cd))' \
      --args "$@" >/dev/null 2>&1
}
due_reread() {  # $1=workload cooldown key $2=incident key; print the receipt only
                # when that incident's one re-read is scheduled, unspent and due
  printf '%s' "$STATE_JSON" | jq -cer --arg k "$1" --arg i "$2" --arg schema "$RECEIPT_SCHEMA" --argjson now "$NOW" '
    def receipt_epoch: type == "string" and test("^[1-9][0-9]{0,11}$");
    (.[$k] // "{}") | fromjson?
    | select(.schema == $schema and .owner == "alert-responder")
    | select(.incident == $i and .reread_attempted == "0" and (.terminal // "") == "")
    | select((.first_seen | receipt_epoch) and (.next_check | receipt_epoch))
    | select((.next_check | tonumber) <= $now)
  ' 2>/dev/null
}
state_write() {  # $1 = JSON object {key: value-string, ...} merged into .data with
                 # TTL pruning. rc!=0 => the write did NOT durably land (claims must
                 # then FAIL CLOSED). Refreshes STATE_JSON on success.
  local ttl=$(( STATE_TTL_HOURS * 3600 )) add="$1"
  if [ "$STATE_JSON" = "__UNREADABLE__" ]; then return 1; fi
  if kubectl -n "$NS" get configmap "$STATE_CM" >/dev/null 2>&1; then
    kubectl -n "$NS" get configmap "$STATE_CM" -o json 2>/dev/null \
      | jq --argjson add "$add" --argjson now "$NOW" --argjson ttl "$ttl" '
          .data = ((.data // {}) + $add)
          | .data |= with_entries(
                select(.key as $ek | ($add | has($ek))
                       or ((((.value | (fromjson? // {}) | (.first_seen // "0") | tonumber?) // 0)) > ($now - $ttl))))
        ' 2>/dev/null | kubectl -n "$NS" replace -f - >/dev/null 2>&1
  else
    jq -nc --argjson add "$add" --arg cm "$STATE_CM" --arg ns "$NS" \
      '{apiVersion:"v1", kind:"ConfigMap", metadata:{name:$cm, namespace:$ns}, data:$add}' \
      | kubectl -n "$NS" create -f - >/dev/null 2>&1
  fi || return 1
  STATE_JSON="$(printf '%s' "$STATE_JSON" | jq -c --argjson add "$add" '. + $add' 2>/dev/null)" \
    || STATE_JSON='__UNREADABLE__'
}
claim_entry() {  # $1=alertname ; emit the standard claim/cooldown entry VALUE (a JSON string)
  jq -nc --arg a "$1" --argjson now "$NOW" \
    '{alertname:$a, attempted:"1", first_seen:($now|tostring)} | tojson'
}

# ── 0. REMEDIATION-LANE WATCHDOG (runs EVERY cycle, before the alert poll) ──
# The handoff to the rem-* lane trades a page for a promise. This is what keeps
# the promise honest: if an order is never claimed, or a session stops reporting,
# escalate it so a human hears about the incident that was supposed to be handled
# silently. Runs even on quiet cycles — a dead executor is most likely to be
# discovered when nothing else is happening. Costs one kubectl GET, no LLM.
rem_watchdog() {
  local cm stale key o st age reason sig
  cm="$(kubectl -n "$NS" get configmap "$WORK_ORDER_CM" -o json 2>/dev/null)" || return 0
  stale="$(printf '%s' "$cm" | jq -r --argjson now "$NOW" \
      --argjson pend "$(( REM_PENDING_DEADLINE_MIN * 60 ))" \
      --argjson run "$(( REM_RUNNING_DEADLINE_MIN * 60 ))" '
    (.data // {}) | to_entries[] | select(.key | startswith("rem-"))
    | (.value | fromjson? // {}) as $o
    | select(
        ($o.status == "pending" and ((($o.created // "0")|tonumber? // 0) < ($now - $pend)))
        or ($o.status == "claimed" and ((($o.updated // "0")|tonumber? // 0) < ($now - $run)))
      )
    | "\(.key)\t\($o.status)\t\((($now - (($o.updated // $o.created // "0")|tonumber? // 0))/60)|floor)\t\($o.sig // "")\t\($o.reason // "")"' 2>/dev/null)"
  [ -n "$stale" ] || return 0
  printf '%s\n' "$stale" | while IFS=$'\t' read -r key st age sig reason; do
    [ -n "$key" ] || continue
    log "REM-WATCHDOG: $key has been '$st' for ${age}min (deadline: pending ${REM_PENDING_DEADLINE_MIN}min / claimed ${REM_RUNNING_DEADLINE_MIN}min) — escalating; the incident it was handed is NOT resolved."
    # Mark it terminal FIRST so a slow-but-alive session cannot also close it,
    # and so this watchdog does not re-fire on the next cycle.
    kubectl -n "$NS" get configmap "$WORK_ORDER_CM" -o json 2>/dev/null \
      | jq --arg k "$key" --arg now "$NOW" '
          .data[$k] = ((.data[$k] | fromjson? // {})
            | .status="failed" | .note="stale-lane watchdog: no progress before the deadline" | .updated=$now | tojson)' \
      | kubectl -n "$NS" replace -f - >/dev/null 2>&1 \
      || log "REM-WATCHDOG: could not mark $key failed (escalating anyway)."
    ESCALATE_SIG="${sig:-$key}" bash /opt/coordination/escalate.sh rem-watchdog "responder:${HOSTNAME:-unknown}" \
      "An autonomous remediation stalled: ${key} sat '${st}' for ${age}min with no progress. The underlying condition (${reason}) was handed to the silent lane and therefore did NOT page — it is still unhandled. Check the dev-env-ops pod (watcher alive? tmux window? ~/work/orders/${key}.log) and treat the original alert as open." \
      || log "REM-WATCHDOG: escalate.sh failed for $key (best-effort)."
  done
}
if [ "$REMEDIATION_ENABLED" = "1" ]; then rem_watchdog; fi

# ── 1. Poll Alertmanager (the $0 path). ──
alerts="$(curl -sf --max-time 15 "$AM/api/v2/alerts?active=true&silenced=false&inhibited=false" 2>/dev/null)"
if [ -z "$alerts" ]; then
  log "Alertmanager unreachable/empty response — nothing to do (Alertmanager pages independently; the gate covers blind spots)."
  exit 0
fi
# TZ=UTC for jq: jq 1.6 (Debian bookworm) parses fromdateiso8601 in local time, and under the pod's TZ=America/New_York it lands an hour late during DST.
candidates="$(printf '%s' "$alerts" | TZ=UTC jq -c --arg sev "$SEVERITY" --arg allow "$ALLOWLIST" --arg deny "$DENYLIST" --arg ignore "$IGNORE_PAIRS" --argjson now "$NOW" --argjson maxage "$(( MAX_AGE_HOURS * 3600 ))" '
  ($ignore | split(" ") | map(select(. != ""))) as $ignorepairs
  | [ .[]
    | select(.labels.severity == $sev)
    | select(.labels.alertname | test($allow))
    | select(.labels.alertname | test($deny) | not)
    # Owner-approved H7 maintenance hold, 2026-10-14 (haynes-ops#3934/dev-env#290).
    # A null Alertmanager receiver does not remove an alert from this API, so the
    # responder must honor the same exact hold. Remove when Tom resumes H7.
    | select((.labels.alertname == "FluxReconciliationFailure"
              and .labels.customresource_kind == "Kustomization"
              and .labels.exported_namespace == "dev-env-system"
              and .labels.name == "dev-env-h7-metadata-audit") | not)
    # namespace-scoped ignore (2026-07-12): drop known-benign recurrers by
    # alertname@namespace (e.g. OOMKilled@rook-ceph = the ceph-mgr self-heal cycle),
    # WITHOUT a blanket alertname denylist. Uses the same ns resolution as the loop below.
    | select((.labels.alertname + "@" + (.labels.namespace // .labels.exported_namespace // "")) as $p | ($ignorepairs | index($p)) == null)
    # scope=host opt-out (2026-07-10): the CLEAN, future-proof way to keep the responder
    # out of an alert — host/hardware/appliance alerts (SMART, RAID, fan/power, NAS) that
    # are self-evident + unactionable-by-cluster. The alert author labels the rule
    # `scope: host` and the responder skips it (no LLM, no page); Alertmanager still routes
    # it to Pushover normally. Anything without the label is unaffected.
    | select((.labels.scope // "") != "host")
    | select(((.startsAt | sub("\\.[0-9]+";"") | fromdateiso8601? ) // $now) > ($now - $maxage))
  ] | sort_by(.startsAt) | reverse' 2>/dev/null)"
count="$(printf '%s' "$candidates" | jq 'length' 2>/dev/null)" || count=0
if [ "${count:-0}" -eq 0 ] 2>/dev/null; then
  log "no active ${SEVERITY} alerts in scope — exit \$0."
  exit 0
fi
log "${count} in-scope ${SEVERITY} alert(s) active."

# ── 2. Build the eligible set (unhandled + not cooling), then collapse storms. ──
# STORM COLLAPSE (2026-08-20): >= STORM_THRESHOLD unhandled incidents sharing one
# alertname become ONE work unit — one diagnosis of the COMMON root cause, one
# page, ALL fingerprints claimed. Without this, a single wedged dependency (the
# rook-ceph-cluster HR) fans into ~30 FluxReconciliationFailure incidents and the
# responder re-diagnoses the same root once per run, forever.
elig='[]'
rechecks='[]'
i=0
while [ "$i" -lt "$count" ]; do
  alert="$(printf '%s' "$candidates" | jq -c ".[$i]")"
  i=$((i + 1))
  aname="$(printf '%s' "$alert" | jq -r '.labels.alertname // "unknown"')"
  ans="$(printf '%s' "$alert" | jq -r '.labels.namespace // .labels.exported_namespace // ""')"
  fp="$(printf '%s' "$alert" | jq -r '.fingerprint // ""')"
  sat="$(printf '%s' "$alert" | jq -r '.startsAt // ""')"
  key="$(sig_of "${fp}|${sat}")"
  storm_key="$(sk "cool.${aname}._all")"
  # Preserve inherited namespace cooldowns for their remaining lifetime.
  # Old receipts cannot identify a workload, so narrowing them would risk
  # paging the very same container again during the upgrade.
  legacy_key="$(sk "cool.${aname}.${ans}")"
  # Without a workload identity the alert is handled exactly as main handles
  # it: the alertname@ns cooldown and no receipt. Never skip it for that.
  scoped=true
  if ! scope_key="$(workload_cool_key "$alert" "$aname")"; then
    log "incident $key ($aname): no workload identity — main's ${aname}@${ans} cooldown applies, no receipt."
    scope_key="$legacy_key"; scoped=false
  fi
  member="$(jq -nc --argjson a "$alert" --arg key "$key" --arg aname "$aname" --arg ans "$ans" --arg fp "$fp" --arg ck "$scope_key" \
    --argjson scoped "$scoped" '{key:$key, aname:$aname, ans:$ans, fp:$fp, alert:$a, cool_key:$ck, scoped:$scoped}')" || continue
  if state_has "$key"; then
    if [ "$scoped" = true ] && ! cooldown_active "$storm_key" && due_reread "$scope_key" "$key" >/dev/null; then
      rechecks="$(jq -c --argjson m "$member" '. + [{type:"reread", aname:$m.aname, members:[$m]}]' <<< "$rechecks")"
    else
      log "incident $key ($aname) already handled — skip."
    fi
    continue
  fi
  if cooldown_active "$storm_key" "$legacy_key"; then
    log "incident $key ($aname@$ans) inside the ${COOLDOWN_HOURS}h cooldown — skip (flap guard: a resolve→refire is not a new problem)."
    continue
  fi
  # A new start time for a workload is a new problem, even inside its window,
  # up to NEW_START_CAP of them. A capped start is recorded on the receipt but
  # gets NO incident claim: state_has (in main too) reads any claim as handled,
  # so a claim would hide it for good. It is diagnosed after the window ends.
  new_start=false
  if [ "$scoped" = true ] && cooldown_active "$scope_key"; then
    new_start=true
  fi
  if [ "$new_start" = true ] && ! jq -e --arg k "$scope_key" --argjson cap "$NEW_START_CAP" '
    (.[$k] | fromjson? // {}) | ((.new_starts // "0") | tonumber? // 0) < $cap
  ' <<< "$STATE_JSON" >/dev/null 2>&1; then
    if capped="$(jq -ce --arg ck "$scope_key" --arg k "$key" --arg schema "$RECEIPT_SCHEMA" '
      (.[$ck] | fromjson) | select(.incident != $k or .terminal != "new-start-cap")
      | {($ck): (. + {schema:$schema, owner:"alert-responder", incident:$k, reread_attempted:"0",
                      terminal:"new-start-cap"} | del(.next_check, .reread_at) | tojson)}
    ' <<< "$STATE_JSON" 2>/dev/null)"; then
      state_write "$capped" || log "incident $key ($aname): could not durably record new-start-cap."
    fi
    log "incident $key ($aname): new start inside the ${COOLDOWN_HOURS}h window after ${NEW_START_CAP} others — skip until it ends (new-start-cap)."
    continue
  fi
  elig="$(jq -c --argjson m "$member" --argjson new_start "$new_start" \
    '. + [$m + {new_start:$new_start}]' <<< "$elig")"
done
# Work units: storm groups first (largest first), then singletons (newest first —
# elig preserves the candidates sort), then due re-reads of claimed incidents.
# A new start in an open workload window cannot trigger a storm. A storm
# that reaches the threshold still includes all eligible members.
units="$(printf '%s' "$elig" | jq -c --argjson t "$STORM_THRESHOLD" --argjson rechecks "$rechecks" '
  (group_by(.aname) | map(select([.[] | select(.new_start | not)] | length >= $t)) | sort_by(-length)
     | map({type:"storm", aname:(.[0].aname), members:.})) as $storms
  | ($storms | map(.members[].key)) as $stormkeys
  | ($storms + (map(select(.key as $k | ($stormkeys | index($k)) | not))
                  | map({type:"single", aname, ans, members:[.]})) + $rechecks)')"
u_count="$(printf '%s' "$units" | jq 'length' 2>/dev/null)" || u_count=0

handled=0
u=0
while [ "$u" -lt "${u_count:-0}" ] && [ "$handled" -lt "$MAX_PER_RUN" ]; do
  unit="$(printf '%s' "$units" | jq -c ".[$u]")"
  u=$((u + 1))
  utype="$(printf '%s' "$unit" | jq -r '.type')"
  aname="$(printf '%s' "$unit" | jq -r '.aname')"
  ans="$(printf '%s' "$unit" | jq -r '.members[0].ans // ""')"
  n="$(printf '%s' "$unit" | jq -r '.members | length')"
  alert="$(printf '%s' "$unit" | jq -c '.members[0].alert')"
  fps="$(printf '%s' "$unit" | jq -c '[.members[].fp]')"
  # Spend guard governs the METERED path only — a plan-served diagnosis is $0, so a
  # high (stale) monthly counter must not block it. The guard still protects the
  # fallback (checked again before any fallback retry below).
  if [ "$AUTH_PATH" = "api" ]; then spend_guard || exit 0; fi
  # Claim BEFORE the summon (crash-proof): every member key, plus the cooldown
  # marker — alertname-wide for a storm, workload-specific for a singleton
  # (alertname@ns when it has no workload identity).
  # Claim a re-read by consuming its reserved attempt in the same durable state.
  cool_key="$(sk "cool.${aname}._all")"
  [ "$utype" = "storm" ] || cool_key="$(jq -r '.members[0].cool_key' <<< "$unit")"
  scoped="$(jq -r '.members[0].scoped // false' <<< "$unit")"
  if [ "$utype" = "reread" ]; then
    key="$(jq -r '.members[0].key' <<< "$unit")"
    # A new start or a new storm could have changed state since selection.
    cooldown_active "$(sk "cool.${aname}._all")" && continue
    # Spending the attempt also records why nothing more is scheduled, in the
    # same write, so a spent receipt always names its terminal reason.
    additions="$(due_reread "$cool_key" "$key" | jq -ce --arg ck "$cool_key" --argjson now "$NOW" '
      {($ck): (.reread_attempted="1" | .reread_at=($now|tostring) | .terminal="reread-spent"
        | .rereads=(((.rereads // "0") | tonumber? // 0) + 1 | tostring) | tojson)}
    ')" || continue
  elif [ "$utype" = "single" ] && [ "$scoped" = true ]; then
    # Claim the incident and count it on the workload entry: a fresh window
    # (main's claim fields only) once the last one has ended, else one more
    # new start in the same window, keeping its first_seen anchor. The cap is
    # checked again here against the state as it is now.
    key="$(jq -r '.members[0].key' <<< "$unit")"
    additions="$(jq -ce --arg ck "$cool_key" --arg k "$key" --arg aname "$aname" --argjson now "$NOW" \
        --argjson cd "$(( COOLDOWN_HOURS * 3600 ))" --argjson cap "$NEW_START_CAP" '
      {alertname:$aname, attempted:"1", first_seen:($now|tostring)} as $claim
      | ((.[$ck] // "{}") | fromjson? // {}) as $w
      | (($w.new_starts // "0") | tonumber? // 0) as $n
      | {($k): ($claim | tojson)}
        + if (($w.first_seen // "0") | tonumber? // 0) > ($now - $cd)
          then select($n < $cap) | {($ck): ($w + {new_starts:($n + 1 | tostring)} | tojson)}
          else {($ck): ($claim | tojson)} end
    ' <<< "$STATE_JSON")" || continue
  else
    additions="$(printf '%s' "$unit" | jq -c --arg ck "$cool_key" --argjson now "$NOW" '
      (.members | map({(.key): ({alertname:.aname, attempted:"1", first_seen:($now|tostring)} | tojson)}) | add)
      + {($ck): ({alertname:.aname, attempted:"1", first_seen:($now|tostring)} | tojson)}')"
  fi
  if ! state_write "$additions"; then
    log "unit $aname (${utype} n=$n): could NOT durably claim — FAIL CLOSED, not summoning (Alertmanager already paged the human)."
    continue
  fi
  log "unit $aname (${utype} n=$n ns=$ans): claimed — summoning read-only diagnosis."

  # ── 3. Anonymous read-only clone for the committed runbooks (repo is public; NO
  #      credential exists in this pod). Best-effort — diagnosis proceeds without it. ──
  rm -rf "$WORKDIR"
  git clone --depth 1 --quiet "$REPO_URL" "$WORKDIR" >/dev/null 2>&1 || log "clone failed — continuing without repo context."
  cd "$WORKDIR" 2>/dev/null || cd /tmp

  ALERT_JSON="$(printf '%s' "$alert" | jq -c '{labels, annotations, startsAt}')"
  if [ "$utype" = "storm" ]; then
    # Compact label set for every storm member (capped) — the diagnosis must name
    # the ONE shared root cause, not re-investigate each victim.
    STORM_LABELS="$(printf '%s' "$unit" | jq -c '[.members[:25][].alert.labels | del(.severity, .prometheus, .container, .endpoint, .instance, .job, .service, .pod)]')"
    ALERT_CONTEXT="ALERT STORM: ${n} critical alerts are firing with the SAME alertname (${aname}) — they almost certainly share ONE root cause (e.g. a common dependency). Identify the single failing component; do NOT diagnose each victim separately. Representative alert: ${ALERT_JSON}. All affected instances (label sets, first 25): ${STORM_LABELS}."
  else
    ALERT_CONTEXT="Alert: ${ALERT_JSON}."
    if [ "$utype" = "reread" ]; then
      ALERT_CONTEXT="$ALERT_CONTEXT A prior diagnosis returned ACTION: investigate. This is the one scheduled persistence re-read; assess the current evidence and whether the urgency has changed."
    fi
  fi
  if activity_context="$(night_activity_context "$unit" "$(date -u +%s)")" && [ -n "$activity_context" ]; then
    log "activity context ($aname): $activity_context"
    ALERT_CONTEXT="$ALERT_CONTEXT $activity_context"
  fi
  PROMPT="You are the on-call ALERT RESPONDER for this Kubernetes homelab (GitOps/Flux, Talos). A critical alert is firing; Alertmanager ALREADY paged the human — your follow-up page is worth sending ONLY when it adds an action the human must take. ${ALERT_CONTEXT} Investigate with the allowlisted tools: kubectl get/describe, flux get, /opt/responder/prom-query.sh '<promql>' for metrics, /opt/responder/loki-query.sh '<logql>' [minutes] [limit] for logs (e.g. loki-query.sh '{namespace=\"x\",pod=~\"y.*\"}' 60). Check whether the alert is ALREADY RESOLVED (prom-query.sh 'ALERTS{alertname=\"<name>\",alertstate=\"firing\"}' — empty means cleared). If a repo checkout is present, check .agents/runbooks/ and docs/ for a matching runbook and the recent git log for a plausible culprit. Then STOP and output EXACTLY this report, under 900 characters total, no markdown headers, STARTING with ACTION: ACTION: <none|investigate|urgent> | CAUSE: <root cause, one or two sentences, state confidence> | EVIDENCE: <two or three concrete observations> | FIX: <suggested action for the human — you must NOT perform it> | RUNBOOK: <repo path or none>. Choose ACTION honestly: ACTION: none when NO human action is needed — the alert already self-healed, OR it is a KNOWN/DOCUMENTED self-healing cycle (a watchdog auto-repair, an accepted OOM-restart cycle, a component another system's watchdog owns and notifies for); ACTION: investigate when a human should look but it is not on fire; ACTION: urgent when immediate action is needed, AND whenever a runbook under .agents/runbooks/ says the rem-* remediation lane may handle this alert unattended (for example CephDaemonCrash -> .agents/runbooks/ceph-daemon-crash.md): urgent is the HANDOFF verb — a still-firing urgent is filed to that silent lane instead of paging, so use it even when nothing is on fire, and never downgrade a runbook-covered alert to investigate (that pages the human to run a command the lane can run). Be decisive — if you are confident it self-healed or is a documented benign cycle, say ACTION: none (a no-action page is pure noise the human already got from Alertmanager)."
  SAFETY="SAFETY: you are STRICTLY READ-ONLY — never kubectl apply/delete/edit/exec/patch, never git push, never install anything; do not retry a denied command. Never include secret VALUES in output. You run UNATTENDED: no human answers questions; produce the report and stop. If you cannot diagnose it, output ACTION: investigate | CAUSE: inconclusive."

  OUT_FILE="$(mktemp 2>/dev/null || echo /tmp/responder-out.json)"
  ERR_FILE="${OUT_FILE}.err"
  run_claude() {  # $1=out-file $2=err-file ; model + budget flag follow AUTH_PATH
    local m="$MODEL"; local -a args
    [ "$AUTH_PATH" = "api" ] && m="$FALLBACK_MODEL"
    args=(-p "$PROMPT"
      --permission-mode dontAsk
      --allowedTools Read Grep Glob
        "Bash(kubectl get:*)" "Bash(kubectl describe:*)" "Bash(flux get:*)"
        "Bash(grep:*)" "Bash(cat:*)" "Bash(git log:*)" "Bash(git show:*)"
        "Bash(/opt/responder/prom-query.sh:*)" "Bash(/opt/responder/loki-query.sh:*)"
      --disallowedTools "WebFetch" "WebSearch"
      --append-system-prompt "$SAFETY"
      --max-turns "$MAX_TURNS"
      --model "$m"
      --output-format json)
    [ "$AUTH_PATH" = "api" ] && args+=(--max-budget-usd "$MAX_BUDGET")
    timeout "$RUN_TIMEOUT" claude "${args[@]}" > "$1" 2>"$2"
  }
  run_claude "$OUT_FILE" "$ERR_FILE"; rc=$?
  # A plan run that dies on a RATE LIMIT / AUTH failure falls back ONCE to the
  # metered key ($FALLBACK_MODEL, spend-guarded) — a 2am diagnosis must not stall
  # because the 5-hour plan window is exhausted. Any OTHER failure is a real error
  # and is NOT retried (a genuinely broken run would just double-spend).
  if [ "$AUTH_PATH" = "plan" ] && [ "$rc" -ne 0 ] && [ -n "$ANTHROPIC_API_KEY_STASH" ]; then
    fallback_reason=""
    if grep -qiE 'rate limit|usage limit|limit reached|too many requests|429' "$OUT_FILE" "$ERR_FILE" 2>/dev/null; then
      fallback_reason="plan rate-limited"
    elif grep -qiE 'unauthorized|invalid.*(token|api key)|authentication|401|/login' "$OUT_FILE" "$ERR_FILE" 2>/dev/null; then
      fallback_reason="plan token rejected (re-run the setup-token ceremony)"
    fi
    if [ -n "$fallback_reason" ]; then
      log "FALLBACK: $fallback_reason — retrying on the metered API key ($FALLBACK_MODEL)."
      AUTH_PATH="api"
      export ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY_STASH"
      if spend_guard; then
        run_claude "$OUT_FILE" "$ERR_FILE"; rc=$?
      else
        log "fallback BLOCKED by the spend guard (monthly cap reached) — no diagnosis this incident (the original Alertmanager page stands)."
      fi
    else
      log "run failed (rc=$rc) for a reason that is NOT rate-limit/auth — not falling back."
    fi
  fi
  # Only a metered run has a dollar cost to record; a plan-served run is $0 by
  # construction (that IS the win being measured).
  if [ "$AUTH_PATH" = "api" ]; then
    record_spend "$OUT_FILE"
  else
    log "spend: \$0 this run (served by the Max plan)."
  fi
  REPORT="$(jq -r '.result // empty' "$OUT_FILE" 2>/dev/null | tr '\n\r' '  ' | cut -c1-950)"
  if [ -n "$REPORT" ]; then
    log "diagnosis ($aname): $REPORT"
    # PAGE GATE (2026-07-09): the responder page is a FOLLOW-UP on top of the page
    # Alertmanager already sent. Only send it when it ADDS an action — otherwise it is
    # pure noise (a UniFi-Protect self-heal + a ceph-mgr known-OOM cycle both paged
    # "no action required", which is what prompted this). Suppress when EITHER the LLM
    # verdict is ACTION: none, OR the alert has self-resolved since we were summoned.
    ACTION="$(printf '%s' "$REPORT" | grep -oiE 'ACTION:[[:space:]]*(none|investigate|urgent)' | head -1 | grep -oiE '(none|investigate|urgent)' | tr 'A-Z' 'a-z')"
    # For a storm, "still firing" = ANY member fingerprint still active.
    still_firing="$(curl -sf --max-time 10 "$AM/api/v2/alerts?active=true&silenced=false" 2>/dev/null \
      | jq -r --argjson fps "$fps" 'if any(.[]?; .fingerprint as $f | $fps | index($f)) then "yes" else "no" end' 2>/dev/null)"
    if [ "$utype" = "single" ] && [ "$scoped" = true ] && [ "$ACTION" = "investigate" ] && [ "$still_firing" = "yes" ]; then
      key="$(jq -r '.members[0].key' <<< "$unit")"
      # This start's one re-read, unless REREAD_CAP were already spent in the
      # window: then the receipt says so instead of scheduling nothing silently.
      additions="$(jq -c --arg ck "$cool_key" --arg k "$key" --arg schema "$RECEIPT_SCHEMA" \
          --argjson due "$(( NOW + REREAD_DELAY_SECONDS ))" --argjson cap "$REREAD_CAP" '
        {($ck): (.[$ck] | fromjson | . + {schema:$schema, owner:"alert-responder",
           initial_incident:(.initial_incident // $k), incident:$k, reread_attempted:"0",
           new_starts:(.new_starts // "0"), rereads:(.rereads // "0")}
         | del(.reread_at, .terminal)
         | if (.rereads | tonumber? // 0) >= $cap then del(.next_check) | .terminal="reread-cap"
           else .next_check=($due|tostring) end | tojson)}
      ' <<< "$STATE_JSON")"
      state_write "$additions" || log "incident $key ($aname): could not durably schedule investigate re-read."
    fi
    if [ "$ACTION" = "none" ]; then
      log "PAGE-SUPPRESSED ($aname): ACTION=none (no human action needed; the original Alertmanager page already covers it). Diagnosis kept in logs only."
    elif [ "$still_firing" = "no" ]; then
      log "PAGE-SUPPRESSED ($aname): alert self-resolved during diagnosis — not paging (nothing to act on)."
    elif [ "$utype" = "reread" ] && [ "$ACTION" = "investigate" ]; then
      log "PAGE-SUPPRESSED ($aname): persistence re-read still says ACTION=investigate."
    else
      title="${aname}${ans:+ (${ans})}"
      [ "$utype" = "storm" ] && title="${aname} ×${n} — storm, one root cause"
      # ── AUTONOMY-FIRST HANDOFF (2026-08-23) ── an ACTION: urgent diagnosis that is
      # STILL FIRING goes to the rem-* lane to be FIXED, not to Tom to be read. The
      # lane is headless: it triages, checks dev-env activity, fixes inside the ops
      # containment, verifies, and closes silently — or promotes itself to esc-*
      # (page + joinable session) when it cannot fix or tried and failed.
      # FAILS OPEN: if the order cannot be filed we page exactly as before. Silence
      # is only ever earned by successfully handing the incident to something that
      # will act on it.
      # ACTION: investigate still pages (a human should look, but nothing is on fire).
      handed_off=0
      if [ "$REMEDIATION_ENABLED" = "1" ] && [ "$ACTION" = "urgent" ] && [ -x "$REMEDIATE_SH" ]; then
        # Story 848: read at the handoff, after the diagnosis, never a cached claim.
        # Only a known, still-working holder of the EXACT object earns silence.
        # A storm needs a holder for every member; one held representative cannot
        # hide an unrelated failure. The gate's triage clock is first_seen + 40m
        # (remediation_phase), with its same 300s future-clock tolerance.
        held_by=""
        if remediation_state="$(kubectl -n upgrade-agent get configmap upgrade-remediation-state -o json --request-timeout=10s 2>/dev/null)"; then
          log "remediation-state ($aname): read upgrade-agent/upgrade-remediation-state at handoff."
          held_by="$(printf '%s' "$remediation_state" | jq -er \
            --argjson unit "$unit" --argjson now "$(date -u +%s)" \
            --argjson grace "$(( ${REMEDIATE_GRACE_MINUTES:-40} * 60 ))" \
            --argjson skew "${CLOCK_SKEW_SECONDS:-300}" '
            def epoch: tostring | test("^[1-9][0-9]{0,11}$");
            def name: type == "string" and test("^[a-z0-9][a-z0-9.-]*$");
            def object_id:
              .labels | if .alertname == "FluxReconciliationFailure" then
                if ((.customresource_kind == "Kustomization" or .customresource_kind == "HelmRelease")
                    and (.exported_namespace | name) and (.name | name))
                then "flux/\(.customresource_kind)/\(.exported_namespace)/\(.name)" else null end
              elif (.namespace | name) and (.pod | name) then "pod/\(.namespace)/\(.pod)"
              else null end;
            def bound:
              if .class != "upgrade" or (.attempted | tostring) != "1" then null
              elif .holder == "lane" then
                if .schema == "haynes.upgrade-claim/v1"
                    and (.lane_state == "working" or .lane_state == "reverting") and .result == "inprogress"
                    and (.pr | epoch) and (.claimed_at | epoch) and (.until | epoch)
                then (.claimed_at | tonumber) as $at | (.until | tonumber) as $deadline
                  | if $at <= ($now + $skew) and $deadline >= $at and ($deadline - $at) <= 21600 and $now <= $deadline
                    then $deadline else null end
                else null end
              elif .holder == "triage" then
                if ((if .result == null then "" else .result end) as $r
                    | ($r | type) == "string" and (["none", "pending", "inprogress", ""] | index($r) != null))
                    and (.first_seen | epoch)
                then (.first_seen | tonumber) as $at
                  | if $at <= ($now + $skew) and ($now - $at) < $grace then ($at + $grace) else null end
                else null end
              else null end;
            # Parse the whole snapshot before selecting: a failed jq or malformed
            # value must not leave a partial match that would suppress a page.
            (.data // {}) | if type != "object" then error("bad state") else . end
            | [to_entries[] | .key as $key | (.value | fromjson) as $e
                | if ($e | type) != "object" then error("bad entry") else {key:$key, entry:$e} end] as $entries
            | [$unit.members[].alert | object_id as $id
                | if $id == null then null else
                  ([$entries[] | .key as $key | .entry | bound as $deadline
                    | select($deadline != null and (.ids | type) == "array")
                    | select(.ids | all(.[]; type == "string") and index($id) != null)
                    | "\($key) holder=\(.holder) until=\($deadline) object=\($id)"] | first // null)
                  end] as $holds
            | if ($holds | length) > 0 and ($holds | all(.[]; . != null))
              then $holds | unique | .[] else empty end' 2>/dev/null)" || held_by=""
        else
          log "remediation-state ($aname): unreadable; proceeding with handoff (fail-open)."
        fi
        if [ -n "$held_by" ]; then
          handed_off=1
          while IFS= read -r hold; do
            log "HELD ($aname): $hold; no rem-* order and no responder page."
          done <<< "$held_by"
        else
          log "remediation-state ($aname): no understood working holder for every alert object; proceeding (fail-open)."
          # The full diagnosis rides REMEDIATE_DIAGNOSIS (1400 chars) and the alert
          # labels ride REMEDIATE_ALERT (900) — NOT the reason field, which clamps at
          # 400 and would truncate the FIX section mid-sentence (caught live by the
          # 2026-08-23 synthetic run, which lost its final constraint that way).
          if REMEDIATE_SIG="${aname}@${ans}" \
             REMEDIATE_DIAGNOSIS="$REPORT" \
             REMEDIATE_ALERT="$(printf '%s' "$alert" | jq -c '{labels, annotations, startsAt}' 2>/dev/null)" \
             bash "$REMEDIATE_SH" responder "job:${HOSTNAME:-unknown}" \
               "${aname}${ans:+@${ans}} (${utype} n=${n}) FIRING; read-only diagnosis says ACTION: urgent. Fix inside your containment, verify, close silently; escalate only if you cannot fix or tried and failed."; then
            handed_off=1
            log "HANDED OFF ($aname): ACTION=urgent -> rem-* lane (autonomous remediation); NOT paging (it pages only if it cannot fix)."
          else
            log "handoff FAILED ($aname) — falling back to paging (fail-open)."
          fi
        fi
      fi
      [ "$handed_off" = "1" ] || page "$title" "${REPORT} [auto-diagnosis — verify before acting]"
    fi
  else
    log "diagnosis produced no report (rc=$rc) — silent (the original Alertmanager page stands)."
    # ── FAILURE ESCALATION (2026-08-21, backlog 12→13) ── the incident was CLAIMED
    # (at-most-once burned) but the responder itself failed: run died rc!=0 after the
    # plan path + any fallback (incl. fallback-blocked-by-spend-guard, where rc keeps
    # the first run's failure) and produced NO report — the 2am page stays
    # uninvestigated and nothing will retry. File an esc-responder-* entry keyed on
    # alertname@ns (stable across re-fires) so the dev-env-ops executor spawns a
    # joinable session (esc-* lane model) and pages Tom WITH the session name. Ordinary
    # completed diagnoses (ACTION: none/investigate/urgent) NEVER escalate.
    # BEST-EFFORT: a write failure only logs.
    if [ "$rc" -ne 0 ]; then
      ESCALATE_SIG="${aname}@${ans}" bash /opt/coordination/escalate.sh responder "job:${HOSTNAME:-unknown}" \
        "diagnosis FAILED rc=${rc} for ${aname}@${ans:-?} (${utype} n=${n}): incident claimed but no diagnosis produced (plan+fallback exhausted or run died) — Alertmanager's page stands uninvestigated. See the alert-responder Job logs." \
        || log "escalate.sh could not file the esc-responder entry (best-effort)"
    fi
  fi
  handled=$((handled + 1))
done
log "responder cycle complete: handled=$handled"
exit 0
