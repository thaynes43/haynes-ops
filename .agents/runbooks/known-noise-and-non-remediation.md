# Known noise & non-remediation

**Audience: autonomous agents** — the `rem-*` remediation lane, the alert-responder,
and any dispatched session that might "fix" something. Humans welcome too.

This file exists because the agents that act on alerts run in a **different pod**
from the sessions that learned these lessons, and they have no shared memory. Every
entry below is a case where the *obvious* corrective action is wrong — several make
things actively worse.

It lives in `.agents/runbooks/` deliberately: `respond.sh` instructs the responder to
check `.agents/runbooks/` and `docs/`, and it re-clones this repo on every run. A file
placed in `.agents/rules/` would never be read.

---

## How to use this file (read before acting on a match)

1. **A match means "do not remediate". It does NOT mean "close silently."**
   Marking an order done without a note is indistinguishable from a real outage that
   nobody handled. Always record *which* entry matched and why, so a wrong match is
   auditable after the fact.
2. **Match on the described signature, not on the alert name alone.** Most entries
   below share an alert name with genuine faults. The signature is what distinguishes
   them.
3. **If the observation contradicts the entry, believe the cluster.** These notes go
   stale. Every one carries the check that re-verifies it. An entry that fails its own
   check is a bug in this file — fix it, don't work around it.
4. **When in doubt, escalate.** A needless escalation costs a human two minutes. A
   wrongly-suppressed incident costs far more.

---

## Do not act — benign signatures

### slskd returns 503 for up to ~3h after any reschedule
**Restarting it makes this worse, and restarting is the instinctive response.**

slskd rescans its share database before binding its API, so it is `0/1` and serving
503 the entire time. Its startup probe allows **180 minutes** (1080 × 10s) — note that
is 180, not the "30 min" some older comments claim. A restart discards the partial
scan and begins the whole wait again.

- **Signature:** slskd `Running` but `0/1`, HTTP 503, recently rescheduled, and the
  logs show a share scan in progress.
- **Do:** wait. Optionally confirm scan progress in the logs.
- **Do NOT:** restart the pod, delete it, or "unstick" it.
- **Check:** `kubectl -n downloads logs deploy/slskd | grep -i scan`

### Hand-made probe Jobs (`books-825-*` style) in the gate/triage coordination set
A dev-env session investigating an issue runs one-shot Jobs by hand (`kubectl create
job`, `kubectl apply` of a jq-cloned CronJob template) and some exit non-zero by
design — a probe that tests whether a module exists, a baseline that fails before the
fix. Their Error pods sit in the API until the Job's `ttlSecondsAfterFinished` (the
dev-env convention is 1h) and nothing is broken.

The upgrade shepherd's triage classes such a corpse as an UPGRADE regression whenever
the pod template borrowed a Flux workload's `app.kubernetes.io/name` and a merge
touched that app's path inside the attribution lookback (3h). It then spends a remediate
run to conclude "not a regression", records `result=failed`, and pages (2026-10-08
04:00Z, `esc-shepherd-80441793`: probe `books-825-fresh-census-projection-1008-0338`
carried `app.kubernetes.io/name=books-census`, 34 minutes after haynesnetwork v0.110.3
touched `books-census/app/cronjob.yaml`). Because the signature hashes the corpse
set, every further failing probe from the same session re-keys it and pages again
until the merge ages out of the window.

- **Signature:** the signal pods are `phase=Failed`, timestamp-suffixed, owned by Jobs
  that have **no `ownerReferences` and no `*.toolkit.fluxcd.io/name` label** (nothing
  Flux applied); often an `hn-issue` label or an issue number in the name; a matching
  `dev-activity-check.sh` declaration; the real workload (its CronJob's latest run, its
  HelmRelease) is healthy.
- **Do:** record the matched declaration and the Job evidence, close `done`. The
  coordination lib drops these corpses itself (rule C, 2026-10-08 — the triage log
  reads `dropped stale corpse pod … (superseded/ancient/ad-hoc/gone)`); if one still
  reaches a signature, that rule has regressed — fix the lib, not the pods.
- **Do NOT:** open a fix PR against the app the label names, restart its CronJob, or
  treat the dev's probe output as a workload failure. Deleting the corpses is a
  last-resort park (it re-keys the sig; it only helps when it empties the set).
- **Check:**
  `kubectl -n <ns> get job <job> -o json | jq '{owners:(.metadata.ownerReferences//[]|length), flux:[.metadata.labels//{}|keys[]|select(test("toolkit.fluxcd.io"))]}'`
  → `{"owners":0,"flux":[]}` is a hand-made Job. Then
  `bash /opt/dev-env-ops/dev-activity-check.sh <ns> <name-prefix>`.

### `ytdl-sub-*` KubeJobFailed
Expected; these jobs fail routinely by design and are explicitly null-routed in
Alertmanager.

**Important correction, because the config invites the wrong inference:** the
Alertmanager route for `ytdl-sub-*` is effectively *decorative*. The root receiver is
`"null"` and the only path to a page is `severity="critical"`; `KubeJobFailed` ships
at `severity: warning`. So **every** namespace's job failures are silent, not just
these. Do not read that route as evidence that other jobs page — they do not.

### `cigar-journal-crawl-*-fleet` Job failed with ONE vendor red
The fleet CLI exits 1 when any vendor fails, by design (the `FAILURE VISIBILITY`
note in the cigar-journal HelmRelease). A single vendor at `status=failed pages=0
error: fetch failed` is that vendor's transport — DNS, TLS, connection reset —
refusing the very first request (robots.txt), not the image. Since
cigar-journal #313 (merged 2026-09-07, first tag after v0.44.1) the line carries
the cause chain — `fetch failed (CERT_HAS_EXPIRED: certificate has expired)` —
so the log names the transport fault itself; on an older tag it says only
`fetch failed` and the probe below is how you learn the cause.

- **Signature:** the fleet block at the end of the Job log (`fleet enrich
  vendors=9 succeeded=8 failed=1`) names one vendor with `fetch failed` and every
  other vendor succeeded in the same pod, so the cluster's egress is fine. Both
  `backoffLimit` attempts read identically. The triage lane calls it
  upgrade-attributable whenever a cigar-journal tag bump merged in its 3h
  lookback — path coincidence, not mechanism. 2026-09-07 (`esc-shepherd-637a8804`):
  2 Guys Cigars' certificate expired at 23:59:59 UTC, two hours before the 02:00
  enrich run, on an evening with four tag bumps.
- **Check:** read the pod log (`kubectl -n frontend logs <pod>` — the remediate
  lane cannot; an `esc-*` session can). If the line already names the cause, stop
  there. Then probe from inside `frontend` with the vendor's own image: a Job
  cloned from the CronJob's `jobTemplate` with initContainers/volumes/envFrom
  dropped, pod label `app.kubernetes.io/controller` changed so the gate cannot
  attribute the probe to the workload, and `node -e` doing `tls.connect` +
  `fetch` against the adapter's `url` plus a healthy vendor as control, printing
  `error.cause.code`. Delete the probe Job afterwards.
- **Do not** re-pin the tag on temporal correlation. A vendor outage keeps the
  nightly Job red until the vendor recovers; the owner can set that vendor row's
  `crawl_enabled=false` (the row wins over the adapter). Once diagnosed, delete
  the Failed Job's `Error` corpse pods so the gate stops re-paging a verified
  external outage — the Job object still records the failure and the log is in
  the escalation report. **Since #2903 (2026-09-13) that manual delete is only
  needed for a Job that genuinely exhausted `backoffLimit`**: coordination rule
  A0 now drops a Failed pod whose own Job reports `succeeded>=1`, so a
  retried-then-succeeded cron Job no longer pages on its own corpse.

### `cigar-journal-crawl-*-fleet` Job failed with MANY vendors red
The entry above is the *single*-vendor case. When **several** vendors fail in the
same pod with the **same** transport code, invert the reading: that is the
cluster's own egress, not N simultaneous vendor outages.

- **Signature — three things separate this from a vendor fault:** the failing
  vendors share one cause chain (`fetch failed (EAI_AGAIN: getaddrinfo …)` is
  DNS); their failures are **consecutive in time**, and vendors that ran **later
  in the same pod** succeeded; and, decisively, the `backoffLimit` retry reads
  **differently**. Identical attempts ⇒ vendor-side. Divergent attempts ⇒ a
  transient cluster-side window that the retry simply outlived.
- 2026-09-13 (`esc-shepherd-25103882`): attempt 1 lost 5 of 9 vendors to
  `EAI_AGAIN` between 02:00:34Z and 02:01:18Z; the other 4 succeeded from
  02:02:51Z **in that same pod**, and attempt 2 at 02:06:14Z ran `succeeded=9
  failed=0`. The Job was `Complete 1/1` the whole time and no data was lost.
  Cause was the upstream-DNS outage of `192.168.40.1` (CoreDNS's only upstream)
  ~01:38–02:05Z — the same window that stalled `database/emqx` reconciliation
  (`rem-responder-254d8642`) and dropped VPNLan egress (`rem-responder-7f98616b`).
  Nothing in cigar-journal was broken, and no tag bump was implicated.
- **Check:** `kubectl -n kube-system logs -l k8s-app=kube-dns --since=<window> |
  grep "i/o timeout"` — upstream timeouts across **all three** CoreDNS pods
  confirm it in one command. Before blaming the workload, look for other lanes'
  orders in the same window; a cluster-wide resolver outage surfaces as several
  unrelated-looking alerts at once. Note the honest signal is upstream
  **latency/timeouts, not SERVFAIL** — grepping for SERVFAIL will say DNS is
  fine when it is not. The single-upstream SPOF itself is tracked in **#2884**.
- **Do not** re-pin the cigar-journal tag, delete the corpse pod, or open a fix
  PR for this shape. There is nothing to remediate: the Job already converged.

### `CephNodeDiskspaceWarning` immediately after a node reboot
`predict_linear` extrapolates from image re-pull churn and forecasts a full disk that
never arrives. Self-clears once the pull settles.

- **Signature:** fires within roughly an hour of a node boot, with plenty of real
  headroom.
- **Check the actual free space before dismissing** — this one shares an alert name
  with a genuine disk-fill, which has bitten this cluster for real.

### `NodeVarEvictionImminent` on talosw01 during a container image pull
`/var` on talosw01 is a 510 GiB filesystem that sits at ~18.6% free in its **steady
state**, and the rule fires at `<18%` `for: 5m`. That leaves only ~3 GiB of headroom,
so a single image pull large enough to matter — comfyui's own image is 3.6 GB — digs
below the line, holds there while the layers extract, and climbs back out when the
pull settles. The alert is measuring the pull, not a fill.

**The instinctive fix is destructive here.** The writer this alert points at is a
GPU workload someone just deployed; "scale it to 0 and prune its PVC" deletes a
live rollout and its provisioned models to reclaim space that was never the problem.

- **Signature — four things separate this from a genuine fill:**
  1. The **1h/24h slope, not the 15m one.** A pull shows a steep 15m derivative
     (−39 GiB/h was measured on 2026-09-21) that the 1h window does not corroborate.
     Sustained drain on this node runs ~0.16 GiB/h. Query
     `deriv(node_filesystem_avail_bytes{mountpoint="/var"}[1h])` before believing a
     `[15m]` figure.
  2. **The series recovers.** `query_range` over the last 2h at `step=300` shows a
     V, not a ramp. A real fill has no right-hand side.
  3. **A pod on that node was created minutes before `startsAt`.** Check
     `kubectl -n <ns> describe pod <p>` for `Pulling`/`Pulled` events bracketing the
     dip, and the merge time of whatever PR shipped it.
  4. **`DiskPressure` is `False`** and there are no eviction events, even though the
     alert's text says evictions are beginning.
- **Do:** confirm the recovery and close. `kubectl get node talosw01 -o jsonpath=
  '{.status.conditions[?(@.type=="DiskPressure")].status}'` plus the 2h range query
  settle it in two commands.
- **Do NOT:** scale the workload to 0, pause its dispatcher, delete pods, or prune
  its PVC. None of those touch the image layers that actually moved the needle.
- **Do not dismiss a sustained decline, though** — this shares an alert name with a
  genuine disk-fill. The check is the 1h slope and the right-hand side of the series,
  never the alert text.
- 2026-09-21 (`rem-responder-fe433bef`): fired 21:28:19Z; #3061 merged 21:21:15Z and
  `comfyui-0` was created 21:21:40Z, pulling a 3.6 GB image. `/var` avail went
  94.9 → 86.0 → 94.8 GiB across 21:18–21:33 and the rule was back to `inactive`
  before the session opened. The read-only diagnosis had reported
  `comfyui-workspace` as "452GB of the 547GB /var" and recommended scaling
  `comfyui-0` to 0 and pruning outputs; the PVC is **80Gi** (`du` confirms 80G) and
  the pod was mid-`provision-models`. Nothing was wrong and nothing was done.
- **The thin margin is real and is tracked in #3051** — the ComfyUI pipeline work
  is what consumed talosw01's `/var` headroom (112 → 95 GiB earlier that day). Until
  that lands, expect this alert on every comfyui image bump. Re-tuning the 18%
  threshold or moving the workspace off `/var` is an owner decision, not a lane fix.

### `etcdDatabaseHighFragmentationRatio`
Long-standing, accepted warning. Not actionable.

### AppDaemon checkers reporting `unknown` right after an AppDaemon reload
Cold-start artifact of the AppDaemon↔Home-Assistant websocket reconnecting; self-heals
within ~30 minutes. **The owner considered this and declined a fix — do not propose
one again.**

### Gatus metric gaps whenever Gatus itself reschedules
Gatus is a single-replica StatefulSet that moves on every sidecar bump, and its metric
series has multi-minute holes across each move — long enough to reset a `for:` timer
and to make many endpoints read 0 simultaneously.

- **Signature:** a *synchronised* dip across many unrelated endpoints, coincident with
  a Gatus restart. Genuine outages do not politely align.
- Any alert rule written over Gatus metrics needs `max_over_time` smoothing or
  `keep_firing_for`; without it the rule is measuring Gatus, not the services.

---

## Do not "fix" — deliberate configuration that looks broken

### `postgres16-primary` PodDisruptionBudget at `ALLOWED DISRUPTIONS: 0`
This is CloudNativePG working correctly, not a drain blocker to clear. It forces a
graceful switchover ahead of a drain instead of a hard primary eviction. Removing it
re-opens a diverged-standby failure mode that has already cost this cluster an
incident.

**Do not** set `enablePDB: false` on that cluster or delete the PDB. For a drain,
switch over first (`kubectl cnpg promote`), then drain.

Sibling PDBs are a different story and were fixed properly: the CNPG singletons and
the vexa components gate their PDBs on replica count. (`emqx-core` set
`maxUnavailable` explicitly until EMQX was retired on 2026-10-06; the Mosquitto broker
has no PDB.) If a *new* singleton shows `allowed=0`, that one is worth
investigating.

### The muted Ceph `AUTH_INSECURE_*` / `AUTH_EMERGENCY` health checks
Muted **on purpose**, in git, with a written rationale. The daemon keys are already
rotated; the CSI keys cannot rotate until Talos ships a new enough kernel, which is
realistically years out. Tracked in the repo's open issue for cephx rotation.

**Do not un-mute them, and do not file the mute as a finding.** It has been reviewed.

### qbittorrent's VPN — there is no node-specific problem
An earlier theory that the VPN "only routes on one worker" was **wrong** and has been
disproven twice, most recently by reproducing the correct Mullvad exit from a second
worker. Do **not** add a `nodeSelector` to pin it; that reduces scheduling freedom and
made a previous node roll worse.

- Transient failures are fixed by deleting the pod — **but only pod-side ones.** See
  the discriminator below before you delete anything.
- **The `QbittorrentVpnDown` alert also fires when the pod is merely unhealthy.** An
  alert firing is not evidence of a routing fault — confirm the actual exit IP before
  concluding anything about the VPN.

**Discriminator: pod-side vs. gateway-side (do this first — it is two commands).**
The readiness probe is a Mullvad-egress check through the VLAN-30 gateway
`192.168.30.1` (the UDM, which policy-routes VPNLan out Mullvad). That gateway is
shared, so a tunnel drop there takes out every VPNLan pod at once while the pods
themselves are perfectly healthy. Deleting a pod cannot fix that, and the replacement
fails the very same probe.

- **The control group is the point — but read the node column, do not assume it.**
  VLAN 30 carries exactly two workloads, `downloads/qbittorrent` and `downloads/slskd`.
  They are **not** pinned apart: both carry only `nodeSelector:
  network.haynesops.com/vpn=true` and neither has anti-affinity or a topology spread,
  so the scheduler may co-locate them and often does (both were on `talosw01` on
  2026-09-13). The other macvlan pods (`home-automation`: esphome, home-assistant,
  zigbee2mqtt, zwave) sit on the IoT/Sonos VLANs behind the *same* UDM, on the
  control-plane nodes. List them all together, **with their nodes**:
  `kubectl get pods -A -o json | jq -r '.items[] | select(.metadata.annotations["k8s.v1.cni.cncf.io/networks"]) | "\(.metadata.namespace)/\(.metadata.name) \(.spec.nodeName)"'`
  - **One** pod down, its VLAN-30 peer fine ⇒ genuinely pod-side; the delete applies.
  - **Both** down on **different nodes**, other VLANs Ready ⇒ gateway/tunnel. Not the
    pod, not the node, not multus. Do **not** delete pods.
  - **Both** down on the **same node** ⇒ **undetermined — the node is not yet ruled
    out**, because the pair shares a failure domain here. Do not stop at "both are
    down". Check the node (`kubectl get node <n>`, and whether its non-macvlan pods
    are healthy), then settle it with the in-pod gateway probe below, which
    distinguishes the two directly and does not depend on placement at all.
- **Confirm at the gateway**, from inside the pod: `nc -z -w4 192.168.30.1 443` is
  open (the UDM is alive), yet `nc -z -w3 1.1.1.1 443` and every other public IP is
  dead, and DNS via `192.168.30.1` times out. That split — gateway reachable, forwards
  nothing — *is* the fail-closed kill-switch doing its job. **No leak is occurring**,
  which is why this is not an emergency.
- **Do not use ICMP to judge the UDM.** `ping 192.168.30.1` is rate-limited and drops
  whole 2-packet probes while egress is demonstrably fine (observed 02:05:01Z: 100%
  loss to the gateway, `nc` to 1.1.1.1:443 open in the same second). A run of lost
  pings is not a gateway reboot and not a tunnel drop. Judge the gateway by TCP 443
  and the fault by whether public egress works.
- **Gateway-side outages can self-heal** and the lane's job is then to confirm, not to
  act. 2026-09-13 (`rem-responder-7f98616b`): VPNLan egress dropped ~01:35Z and was
  back by 02:02:16Z, returning on the *same* exit IP `87.249.134.5` and the same server
  `us-chi-wg-201` — the tunnel re-established rather than reconnecting elsewhere.
  qBittorrent was `3/3` and the alert clear by 02:04:48Z with no action taken. Total
  outage ~27 min against a 10-minute `for:`, so this alert will fire on a tunnel flap
  that needs nobody. What happened *on* the UDM is not observable from inside the
  cluster — the recovery was not attributed to any action, and none was taken.
- **Re-query before escalating.** The window between the page and a triage that is
  actually finished is comparable to the outage itself. Verify the exit IP
  (`wget -qO- https://am.i.mullvad.net/json` → `mullvad_exit_ip: true`) at the end,
  not just at the start.
- **slskd restarting itself during a VPN outage is by design, not a symptom.** Its
  liveness probe asserts the Soulseek session is logged-in/connecting precisely because
  `/health` stays green while slskd sits in "Disconnecting" forever after a VPN flap.
  Let it restart; later boots reuse the cached share db. This does **not** contradict
  the "never restart slskd" entry above, which is about *you* restarting it.
- **Escalate only if the gateway does not come back** (say, 30+ min of no forwarding
  with the UDM still answering on 443). The UDM is not a Kubernetes object and is
  outside the lane's egress — the fix is a human on the UniFi console re-establishing
  the Mullvad WireGuard tunnel for VPNLan.

### `CigarJournalCredentialExpiring` with `status=expiring`
The daily `cigar-journal-credential-expiry` CronJob exits 1 **by design** when a
long-lived MCP token is inside its lead time; that failed Job IS the alert (its
header: "the Job's own terminal failure IS the alert"). Nothing is broken while it
pages — the token works until the printed expiry — and the only fix is an
operator-minted replacement (cigar-journal `docs/mcp/service-tokens.md`, "Rotate").
`mint --yes` refuses to run unless stdout is an interactive terminal, and only the
owner can write the value into 1Password. No agent lane can do that step, and none
should try. The owner has already been paged by the alert itself, with the client
name and the days left.

- **Signature:** the pod log (`kubectl -n frontend logs <pod> -c expiry`) prints
  `credential=<client> days_left=N lead=7 status=expiring` for one client and
  `status=ok` for the rest, the `pat` init container exited 0, and the Job is the
  newest for its CronJob, one attempt (`backoffLimit: 0`). The triage lane called it
  upgrade-attributable because SOME merge touched the cigar-journal path in its 3h
  lookback — 2026-09-19 (`esc-shepherd-99e57e39`) that merge was the dev session's
  fix to the alert's description text (#2970), made while triaging the page and
  landed two hours AFTER the Job failed.
  Since #2971 the pod template carries
  `upgrade-agent.haynesnetwork.com/failure-is-the-alert` and coordination drops the
  Failed pod; a pod of this CronJob still sitting in a coordination set means that
  annotation is missing from it.
- **Do:** close `done` naming this entry, the client and `days_left` — a second page
  adds nothing. The rotation's AGENT half comes after the owner's mint + 1Password
  write (cigar-journal#129 has the exact ids): verify the consumer picked up the new
  value (`service-token list` shows the new client `active`; an MCP `tools/list` from
  the consumer — the dev-env pod — succeeds), THEN `revoke --id <old>` (no secret
  material; runs without `-it`), then `kubectl -n frontend create job
  --from=cronjob/cigar-journal-credential-expiry cigar-journal-credential-expiry-manual`
  and confirm it exits 0. A revoked token leaves the watch list; that is what clears
  the alert.
- **Do NOT:** revoke the expiring token before the replacement is live in its
  consumer — that turns a 7-day warning into an outage; suspend the CronJob or
  silence the alert (the daily page is the reminder and stops on its own at the
  revoke); mint a token yourself; re-pin a cigar-journal tag; delete or re-run the
  failed pod as a "fix".
- **Not this entry:** `status=db-unreachable`, `uncheckable`, `none-found`,
  `unauthorized`, `ephemeral-token`, `unknown-token-shape`, `unparseable-expiry`.
  Those mean the CHECK broke or a credential is already dead — a real fault behind
  the same alert name; triage it (the `[psql]`-prefixed lines carry the database
  error).
- **Check:** `kubectl -n frontend exec deploy/cigar-journal-main -c app -- sh -c 'cd
  /app/token && node --import tsx src/cli.ts list --all-clients'` — ids, days left
  and state for every long-lived token, no secret material.

---

## Escalate — do not attempt these autonomously

### A wedged node (kubelet unreachable while its containers are still alive)
Signature: the kubelet stops reporting and the node goes `NotReady`, but workloads on
it are demonstrably still running — Ceph OSDs still showing `up` is the giveaway. This
has happened several times across different nodes.

**Do NOT force-delete pods stuck in `Terminating` on that node.** The pods are still
running. Force-deleting removes the API object while the process keeps its volume, so
the replacement pod mounts the same RWO volume from a second node — **two writers on
one volume corrupts data.** The mass `Multi-Attach` errors are a *symptom* of the
wedge, not the problem to solve.

The actual fix is a power-cycle, which needs hypervisor or physical access that
autonomous agents do not have. **Escalate to a human.** This is the single most
damaging wrong action available in this cluster.

### `ZWaveUnhealthy`: never power-cycle the Z-Wave board
Signature: `ZWaveUnhealthy`, with `jammed` in the alert text or in
`sensor.800_series_long_range_gpio_module_status`.

**Do NOT suggest or do a PoE or power cycle of the board (TubesZB).** Repeated PoE
restarts destroyed the one before it, and the board is not the cause. On 2026-12-29 the
responder named exactly that step, because no runbook matched.

The controller mostly waits for its own driver, and **one ping of a mains-powered node
ends it**. No agent in this lane can press that button: answer `ACTION: investigate`
and put the step from
[`zwave-jammed-controller.md`](zwave-jammed-controller.md) in `FIX`.

### Anything requiring a decision that was deferred to the owner
Several open items are explicitly waiting on a human decision rather than blocked on
work. If a fix looks obvious but the file or PR says it is awaiting a call, it is
awaiting a call.

---

## Not noise — remediated autonomously instead

### `CephDaemonCrash`
**Not noise, and not to be suppressed.** The daemon has usually recovered on its own,
but the alert *cannot* self-clear: Ceph keeps `RECENT_CRASH` raised until someone runs
`ceph crash archive <id>`, so a 21-second OSD abort re-pages every 12h for two weeks.
Silencing it, null-routing it, or answering `ACTION: none` because "the pod is Running"
all hide the next real crash.

- **Signature:** `ceph_health_detail{name="RECENT_CRASH"} == 1` with the crashed pod
  back `Running`/Ready and PGs active+clean.
- **Do:** follow [`ceph-daemon-crash.md`](ceph-daemon-crash.md) — the responder answers
  `ACTION: urgent` (the handoff verb), and the `rem-*` lane inspects each `ceph crash
  ls-new` id, verifies recovery, and archives **per id**.
- **Do NOT:** silence it, route it away, mark the order `done` without archiving, or
  `ceph crash archive-all` (that swallows records nobody looked at — it is the human's
  break-glass, not the lane's tool). A repeat signature, a daemon that stays down, or
  more than three new records at once **escalates** instead of being archived.
- **Check:** `kubectl -n rook-ceph exec deploy/rook-ceph-tools -- ceph crash ls-new`

---

## Deliberately NOT in this file

**Ceph mgr memory.** An earlier note claimed the active mgr leaked ~3.3 GiB/day and
OOMKilled daily, and that a mgr OOM could therefore be waved off. **That is no longer
true** — at the current Ceph version both mgr pods show zero restarts over a day and a
half, and the active one peaks well under half its limit. Growth is roughly an order
of magnitude slower than the old figure.

It is called out here precisely so nobody re-adds it: **a Ceph mgr OOM is now a novel
event that deserves investigation.** Inlining the old claim would pre-authorise
dismissing a real fault. Verify with the working-set metric before asserting either
way.

That is the general test for anything added below — *if this entry were wrong, what
would it cause an agent to ignore?* If the answer is "a real outage", it does not
belong here.
