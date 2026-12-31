# Nightly upgrade lane (OP512; dry-run in git)

The nightly lane will merge low-risk Renovate updates one at a time at night, after the
backups, with a health check after each one. Tom asked for upgrades to be 100% agent
driven (OP512, comment 6168). The design is OP512 comment 6193
(<https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/512>).

**Status: dry-run in git.** The lane classifies updates and records what it would do. It
merges nothing and labels nothing. Since story 549 it writes one record comment on each
open Renovate PR and ticks Renovate's retry box on at most one PR a tick. See
[PR records and the stalled-check retry](#pr-records-and-the-stalled-check-retry-story-549).

**The lane has merged one update live,** #5617 (kromgo 0.16.4), in the night of 2026-12-30, as the
OP556 pilot: activation PR #5622, times and verdict on
<https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/556>. After that night git
went back to dry-run. Flux fetched the merge 21 minutes later by its own 30-minute interval, so the
first run after a merge usually reads `not-yet`.

**Story 752 added** a live mode behind the switch, the merge step, the change lock and a
token that can merge
(<https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/752>). The
night controller ships in dry-run with an empty allowlist. Each dry-run tick exercises
the lock and records the merge step's verdict. OP1236 adds the gates for a future
exact-head stateless leaf. See
[Live mode, the merge step and the change lock](#live-mode-the-merge-step-and-the-change-lock-story-752).

**Story 551 added** one merger at a time
(<https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/551>), still
dry-run. It works on facts, not clocks (Tom's ruling Q-548-04): no actor reads another
actor's schedule.

- **Settle gate:** no lane merge while main has a change Flux has not applied that reaches
  the candidate's target, its chain or a cluster-wide part. It also waits while the target
  has not applied Flux's revision or is not settled, or while a cluster-wide part is
  mid-change.
- **F4:** no lane merge while a shepherd Job that can merge is running.
- **The shepherd:** stands aside while the change lock shows a lane change in progress.
- **One owner:** a PR on the shepherd's ramp is the shepherd's, never the lane's.
- **Hand runs:** they run the settle gate and F4 too.

Renovate is not changed. See [One merger at a time](#one-merger-at-a-time-story-551).

**Step 2 (OP512 rollout step 2) added**, with no change to anything that merges:

- CI for the lane's own tests: workflow `Upgrade Agent Selftests`
  (`.github/workflows/upgrade-agent-selftests.yml`), aggregate check
  `Upgrade Agent Selftests - Success`. See [Tests](#tests).
- The labeler reads the lane's verdict tokens. See
  [Lane verdicts in the labeler](#lane-verdicts-in-the-labeler).
- Two new fields in every record, `fingerprint` and `cluster_effect_wait`, plus a fix to
  version comparison. See [What step 2 records](#what-step-2-records).
- The comparison of the first dry-run night (2026-11-10) with the hand-run of the same
  night. See [Reading the 2026-11-10 comparison](#reading-the-2026-11-10-comparison).

**Story 553 added the read-only verifier**
(<https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/553>). On ticks
after a merge it reads whether the rollout is healthy and gives each merged update a verdict:
verified, failed, not yet or cannot tell, fact by fact, with the other changes on main since
the merge. While the lane merges nothing it practises on Renovate's and the shepherd's
merges and writes those verdicts to `upgrade-lane-state` only. See
[The verifier](#the-verifier-story-553).

**Story 554 added who handles a regression and the morning summary**
(<https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/554>). The lane, triage
and the gate share one claim per regression signature in `upgrade-remediation-state`. Only a
live tick claims, for the lane's own merge; dry-run and practice read only. Tom gets one quiet
message at 06:30 New York. The weekly orphan page counts only PRs with no lane. See
[Who handles a regression](#who-handles-a-regression-story-554) and
[The morning summary](#the-morning-summary-story-554).

**Story 550 added four gate rules**, still dry-run only. See
[Gate rules from story 550](#gate-rules-from-story-550-r5-r7-r8-r10)
(<https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/550>):

- R5: a critical alert blocks only the target it belongs to.
- R7: checks count as stale once main has changed one of the PR's files after them.
- R8: a shared component maps to the Kustomizations that include it.
- R10: ceph-csi always goes to lane B (agent).

## What runs

CronJob `upgrade-shepherd-upgrade-night` in namespace `upgrade-agent`. Its controller is
`upgrade-night` in `kubernetes/main/apps/upgrade-agent/shepherd/app/helmrelease.yaml`.

- Schedule `*/15 1-5 * * *`, America/New_York (01:00 to 05:45).
- It uses the shepherd's image, ServiceAccount and egress policy. No LLM runs, and no
  Anthropic credential is mounted.
- The init container mints a GitHub token with the shepherd's rights: contents and pull
  requests write, checks read (Tom's ruling Q-548-02, 2026-11-11, recorded on story 752).
  It also writes the permission JSON it sent to GitHub to `/creds/gh_token_permissions`,
  and each tick logs those names. The token itself is never logged.
- The dry-run code keeps the merge call unreachable with a merge-capable token.
  The selftests check this statically and against stub binaries.
- `run-night.mjs` accepts `UPGRADE_NIGHT_MODE` `dryrun` or `live` and nothing else. It
  also refuses a class name in `UPGRADE_NIGHT_LIVE_CLASSES` that does not exist. Either
  refusal exits 3 before reading anything.
- When a tick fails, see [When a tick fails](#when-a-tick-fails) below.

The code is in the same `resources/` directory as the shepherd and is mounted from the
`upgrade-shepherd-scripts` ConfigMap:

| File | What it does |
|---|---|
| `lane-classify.mjs` | Puts one PR in a lane from its facts. It is a pure function, with a read-only CLI around it. |
| `upgrade-rules.json` | The registry: path classes, the check map, our own images, per-package rules and CNPG clients. |
| `run-night.mjs` | One tick: classify the PRs, check the gates, choose one PR, run the merge step under the change lock and write the state. |
| `night-merge.mjs` | The merge step, the change lock and the hand-run CLI (story 752). |
| `night-verify.mjs` | The read-only verifier of each merge, and a read-only CLI for named merged PRs (story 553). |
| `night-claim.mjs` | The lane's claim on a regression signature in `upgrade-remediation-state` (story 554). |
| `night-summary.mjs` | The morning summary, composed every tick (story 554). |
| `night-release.json` | The reviewed decision that releases the lane from one held merge of its own, or `null` (OP1604). |
| `night-release.mjs` | Reads and checks that file, reads the app's facts again and makes the event (OP1604). |

## Lanes

The strictest finding wins. A PR that touches several paths takes the strictest lane any
of those paths asks for. A change to a shared component also counts every directory that
includes it (R8). An app-template bump reaches `dev-env-system`, so it is `EXCLUDED`.

| Lane | When |
|---|---|
| `EXCLUDED` | dev-env v2 paths, the merger's own paths (`upgrade-agent/**`, `scripts/upgrade-*`), workflow files, Renovate config, PRs not opened by Renovate, paths on the shepherd's ramp (class `shepherd-ramp`, story 551). |
| `LANE-B-OWNER` | Majors, prereleases, holds in `.renovate/holds.json5`, v1-restarting paths, one-way changes (cilium minor, authentik YYYY.M), Dragonfly 2.1, a current-head vet `HOLD`. |
| `LANE-B-AGENT` | A commit not authored by Renovate, a draft, a path with no PR validation, a rule only an agent can satisfy (Kometa, ComfyUI, LazyLibrarian, rook-ceph, ceph-csi, HA, Zigbee2MQTT, the runner VERSION, the ComfyUI IMAGE_TAG), a rule not evaluated in step 1 (qBittorrent's tracker list, Plex's Kometa-idle check), a trusted vet verdict that declines the PR. |
| `BLOCKED` | An expected check is failing, or it is missing, skipped or still running. |
| `LANE-A` | Everything else. Every expected check passed on the head commit, and every commit is Renovate's. |

The **check map** is in `upgrade-rules.json`, under `check_map`. It lists every
workflow's `on.pull_request.paths` and the checks each workflow must report as SUCCESS
on the head commit.

- A `kubernetes/**` change needs `Flux Local - Test (main)` and both Diff legs to pass.
  A skipped leg is not a pass.
- A changed path outside `kubernetes/` that no workflow validates is never lane A.

The selftest fails when a workflow's filter and the check map drift apart.

**Own images.** Our own images are listed under `own_images`.

- For upgrade-shepherd, upgrade-agent, audio-authoring, actions-runner and
  blender-authoring, a source merge reaches the cluster later. The cluster changes when
  Renovate auto-merges the digest pin. These are `delayed-cluster-change`.
- An own image whose build re-pushes a tag that the cluster pulls with no digest is an
  `immediate-cluster-change`. The live step must not merge this class until its verify
  step can observe the change. The pod only picks it up at its next start. No image is in
  this class today.
- ComfyUI, whisper, dev-env v1 and the sha-tag builds have no cluster effect. The whisper
  pin has a digest since 2026-12-30, its build refuses an `IMAGE_TAG` that is already
  published, and the pin moves only by a supervised PR after a GPU check.

## Order plan (preview)

The order planner and filing fence are in `lane-orders.mjs` and covered by offline
selftests. The night tick does not call the module, and the scripts ConfigMap does not
ship it yet. This slice publishes no preview, files no order and starts no session.

The planner returns a compact JSON plan and a short text table for open Renovate PRs
outside lane A, plus expired keys. `wo-<PR>-<40-character head>` identifies one intent
for a PR head. When the head cannot be read, the planner defers and uses a null key if
it has never seen a head for that PR.

| Action | Meaning |
|---|---|
| `file` | One eligible agent order at this head, either `fix-check` after the Renovate retry path or `agent-session`. |
| `defer` | Waiting on checks, a pin, a daytime window, readable facts or release of a pending or claimed order. |
| `track` | Held, owned elsewhere, unsupported or out of attempts. Owner and v1 windows stay with Tom, by approval. |
| `expire` | The PR left the open queue, moved to a new head or the seven-day preview expired. A new head links to the replaced key in `supersedes`. |

The plan carries forward first sighting and allows one observed filing per head.
Routine waits are rechecked after 15 minutes. The merger's own paths, workflow files and
Renovate config have a 07:00–22:00 America/New_York window. A pending or claimed order
blocks a new `file` preview for any PR named in its key or payload. A done or failed
headed order for a departed PR or replaced head is shown only until seven days after
its own `updated` time.

A `file` row is a standing level of eligibility. Filing is a separate event.
`planned_at` records the first plan that marked the key eligible, `intent` changes
from `new` to `standing` on later plans, and `attempts` counts filings observed in the
order store.
A future filer must read the durable receipts in the append-only `upgrade-ledger`
(story 593) and skip keys already receipted or present in `upgrade-work-orders`.
The filing step must append the receipt in the same pass as the order, receipt first,
then replace the store using the `resourceVersion` from the same read and re-plan on conflict.

The later publishing slice must write the preview to its own ConfigMap after every existing
tick write and ignore publication failures so the preview cannot affect `upgrade-lane-state`,
the tick's exit code or the morning summary.

## Gates the tick evaluates (lane-A candidates only)

Every gate **fails closed**. If a read errors or returns nothing parseable, that gate is a
blocker named `unreadable: <what>` and never a pass. This covers the ConfigMaps in
`upgrade-agent`, Kustomizations, HelmReleases, ReplicationSources, CNPG Backups and
ScheduledBackups, the target namespace's pods, Jobs, CronJobs, Deployments, StatefulSets,
DaemonSets and PersistentVolumeClaims, CephClusters, the
critical alerts from Prometheus, main's commits to the PR's files and each work order.

- **Checks:** if any expected check is older than 7 days, the tick asks for a Renovate
  retry first. Checks are also stale when main has a newer commit touching one of the
  PR's files than the head's checks (R7). The blocker is `checks predate main: …; needs a
  Renovate rebase first`.
- **Target mapping:** each changed app directory must be applied by a Kustomization
  (matched by `spec.path`). Otherwise the blocker is `target-unmapped`. A changed shared
  component maps to the directories that include it (R8). A component missing from the
  map stays `target-unmapped`.
- **Durable state:** a target counts as stateless only on positive evidence. It has state
  when any of these holds:
  - its Kustomization applied a ReplicationSource (matched by the
    `kustomize.toolkit.fluxcd.io/name` and `/namespace` labels, not by name);
  - that Kustomization substitutes `VOLSYNC_*`, includes a volsync component, or depends
    on `volsync`;
  - a pod or CronJob of the app in the target namespace mounts a PVC or an ephemeral claim;
  - a Deployment or StatefulSet of the target, **at any replica count, including zero**,
    mounts a PVC or an ephemeral claim in its pod template, or has a `volumeClaimTemplates`
    entry;
  - a PVC in the target namespace belongs to it: Flux/Helm/app labels, inventory, a
    controller owner reference, a mounted claim name or a StatefulSet claim-template name.
    A retained PVC counts even with no controller or pod;
  - the target is a CNPG client listed under `cnpg_clients`.

  A target with state and no ReplicationSource of its own gets the blocker
  `backup-unmatched` and remains recorded as stateful. An unreadable PVC, StatefulSet or
  Deployment list blocks as `unreadable: <kind> in <namespace>`; an empty readable list is
  different from a failed read.
- **Backup freshness, per source:** the newest successful sync or backup must cover
  the source's most recent scheduled run **and every run due through tonight's configured
  merge-window end**, and be no older than 24 hours at merge time. At 01:45 New York,
  yesterday's successful backup cannot clear a source due at 02:00 or 02:30 tonight.
  The blocker has the fixed prefix `backup-due-in-window:`, followed by the source,
  local due time, zone and UTC instant. It remains until that run completes. There is no
  list of special source names. For a repeating schedule, the last run through the
  window end must finish. Runs after the configured end are not pulled into tonight.
  - VolSync: read `spec.trigger.schedule`, `status.nextSyncTime`, `status.lastSyncTime`
    and `latestMoverStatus.result=Successful`. Compute actual cron occurrences rather
    than subtracting a fixed period (including across daylight-saving changes).
  - CNPG: read **each** active ScheduledBackup's schedule and `status.lastScheduleTime`.
    It must have scheduled the required run; a Backup belonging to that ScheduledBackup
    (`cnpg.io/scheduled-backup` label or ScheduledBackup owner reference) must be completed,
    with its server-set `creationTimestamp` at or after the due time. `startedAt` and
    `stoppedAt` are not used: some instances stamp local time with `Z`. Another
    schedule's or an unlinked manual Backup cannot substitute for this run.
  - Numeric lists, ranges, `?` wildcards and positive steps and the hourly/daily/weekly/monthly/yearly
    aliases are readable. VolSync has five fields; CNPG has six, **seconds first**;
    seconds are validated and honored, never discarded. DOM/DOW follows the controller's
    actual parser: VolSync 0.14 uses robfig v3.0.1 (a wildcard step greater than one
    clears its star bit); CNPG 1.30 uses v1.2.0 (the bit is retained). A wildcard anywhere
    in a comma list contributes its bit. Weekdays range from 0 to 6.
    For VolSync an explicit `TZ=` or `CRON_TZ=` prefix supplies the zone. CNPG
    v1 has no such prefix and one is unreadable. For a bare schedule, the candidate
    zones are `night.timezone` and UTC. The source's next/last scheduled timestamp
    rules out a candidate only when it does not match the schedule in that zone.
    No candidate left is unreadable. Otherwise the newest completed backup must cover
    the latest due run across all remaining candidates, including every run through the
    window end. If their due times differ, the blocker says “time zone not certain”
    and names the remaining zones. Today's five live schedule forms keep their existing
    results. Syntax, missing timestamps, no matching zone, or an unreadable window
    blocks as `unreadable: backup schedule …`.
  - Weekly sources still normally pass only on their own night under the 24-hour cap.
    An unsupported cron spelling (for example named months) fails closed. This reader
    uses the schedule readable now; it cannot reconstruct earlier schedule or zone edits.

- **Baseline, scoped to the target.** These block:
  - a NotReady Kustomization that applies the target, sits in its `dependsOn` chain, or
    targets its namespace;
  - a NotReady HelmRelease in its namespace;
  - a critical alert that belongs to the target (R5). An alert in its namespace blocks
    when its subject belongs to the target or its `dependsOn` chain. It also blocks when
    the subject cannot be traced, or when the alert names no workload. For a cluster-wide
    target, any critical alert with no namespace label blocks too;
  - Ceph in `HEALTH_ERR` or unknown.

  Every other NotReady Flux object is listed under `summary.baseline.flux_warnings`. Every
  alert that did not block is listed under `records[].gates.alerts_not_blocking`.
- **Work orders:** none may be `claimed`.
- **Settle gate (story 551):** facts about the candidate's target (F1 to F3), for a
  candidate with an immediate cluster effect, including T's own controllers' observed
  generation and desired/updated/Ready replica counts. The blocker starts `settle gate:`. See
  [The settle gate](#the-settle-gate).
- **Merge window:** 01:30 to 04:45 New York.
- **Change lock (`upgrade-change-lock`):** taken by the merge step after the gates, not a
  gate of its own. See
  [The change lock](#the-change-lock). Since story 551 the shepherd stands aside while it
  shows a lane change in progress, and a hand run refuses while it is held.

Dry-run class reporting ranks PRs that pass the existing gates by cluster effect, then
stateless before stateful, then lowest PR number. Live selection evaluates only the
explicit stateless-leaf pin described below.

## Gate rules from story 550 (R5, R7, R8, R10)

The rules come from the 2026-11-10 comparison (see
[Reading the 2026-11-10 comparison](#reading-the-2026-11-10-comparison)). The registry
entries are `alert_scope`, `cluster_wide_targets`, `check_rules`, `shared_components` and
the `ceph-csi-*` package rules in `upgrade-rules.json`. The fixture
`scripts/upgrade-agent/fixtures/lane-gates-20261110.json` holds that night's alerts, the
objects they name and the PRs below.

### R5: critical alerts scoped to the target's workloads

On 2026-11-10 the old namespace rule held #4477 (plex-hw-canary) back all night. The
alert was recyclarr's `MediaAutomationJobFailed` in `media`. `PVEVMNotOnboot`, about a
Proxmox VM, would likewise have held #4710 (kube-prometheus-stack) in `observability`.

For each critical alert, the tick now does this:

1. **Namespace.** It takes the `namespace` label, or else `exported_namespace` (Flux
   alerts carry the object's namespace there).
   - An alert in a namespace of the target's `dependsOn` chain (each Kustomization's own
     namespace and its `targetNamespace`) blocks only when it traces to a chain
     Kustomization, such as a Flux failure of `volsync-system/volsync` for mosquitto.
     Anything else there is listed under `gates.alerts_not_blocking.unrelated`; the
     namespace fallback does not apply there. If that namespace's pods, Jobs or CronJobs
     cannot be read, an alert naming a workload there blocks (fail closed). Both were
     added after the review of PR 4825.
   - An alert in any other namespace does not block, as before.
2. **Subject.** The first label present names the subject: `job_name`, `cronjob`,
   `deployment`, `statefulset`, `daemonset`, `pod`, `persistentvolumeclaim`, then `app`,
   `app_kubernetes_io_name` or `app_kubernetes_io_instance`. Flux alerts name the object
   instead, with `customresource_kind` and `name`.
   - The `pod` label can name the exporter that scraped the metric rather than the
     subject. A pod whose `app.kubernetes.io/name` is `kube-state-metrics` is therefore
     not taken as the subject.
3. **Owner.** The tick traces the subject to the Kustomization that applied it.
   - It looks at the object's own Flux labels first.
   - Otherwise it uses the HelmRelease that rendered the object
     (`helm.toolkit.fluxcd.io/name`, or else `app.kubernetes.io/instance`) and that
     HelmRelease's Flux labels.
   - A pod is traced up through its Job and CronJob, and a deployment through the pods its
     ReplicaSet owns. A `job_name` whose Job the history limit already removed is traced
     through the CronJob named before its `-<minutes>` suffix.
4. **Decision.**

| What the alert resolves to | Result |
|---|---|
| The target's own Kustomization, or one in its `dependsOn` chain | blocks: `… belongs to <ns>/<ks>, the target or its dependsOn chain` |
| Another Kustomization | does not block; listed in `gates.alerts_not_blocking.unrelated` |
| A subject the tick cannot trace (no such object, no owner, owners disagree, Jobs unreadable) | blocks: `… cannot be traced to a Kustomization (fail closed)` |
| No workload label at all, or a Flux source (GitRepository, OCIRepository, HelmRepository) | blocks the whole namespace: `… names no workload (namespace fallback)` |

**Decision: a critical alert with no namespace label.** Such an alert blocks every
cluster-wide target and no other target. Cluster-wide targets are listed in
`cluster_wide_targets`: Flux and its bootstrap, cilium, coredns, rook-ceph, the CSI
drivers (ceph-csi, openebs, `storage/volsync-system`), kyverno, multus and
`kubernetes/shared/components/common/**`.

- Why: a change that reaches every namespace cannot be shown to be unrelated to an alert
  the lane cannot place, so the gate fails closed.
- A leaf target lists such alerts under `gates.alerts_not_blocking.cluster` and is not
  blocked. Before story 550, these alerts blocked nothing.
- Seen with no namespace label: `DevEnvRescueFailed` (`session`), `CNPGBackupStale`
  (`job=<ns>/<cluster>`), `KyvernoEnforceBlockingAdmission`, `GpuMissing` and the SMART
  alerts (`node`), `SigoalumniServiceEndpoints*`, `KubeAPIErrorBudgetBurn`,
  `CephOSDDownHigh` and `PVEExporterNoData`.
- Consequence: while `DevEnvRescueFailed` keeps firing (two sessions on 2026-11-11), no
  cluster-wide target passes this gate. Clearing or fixing that alert is a separate job.
  Most cluster-wide targets are lane B anyway (rook-ceph, ceph-csi, cilium minors).

**Alerts that block every target in their namespace** (from the 30 days to 2026-11-11):

- `BlackboxProbeFailed` and `AlertmanagerClusterFailedToSendAlerts` in `observability`:
  they carry no workload label.
- `PersistentVolumeClaimStuckPending`: its `pod` label is kube-state-metrics itself.
- `KubePersistentVolumeFillingUp`, when no running pod mounts the claim.
- `CephDaemonCrash` and `etcdDatabaseQuotaLowSpace`: the operator-made or static pods
  they name have no Flux or Helm owner.

Alerts traced to their owner: `MediaAutomationJobFailed`, `KometaOverlaysRunTooLong`,
`CigarJournalCredentialMonitorStale`, `QbittorrentVpnDown`, `OOMKilled` (while the pod
exists), the PVE alerts (the exporter) and `NodeRebooted` (node-exporter, which is
kube-prometheus-stack). The list is kept in `alert_scope.namespace_fallback_seen`.

### R7: checks that predate a change on main

A `pull_request` check tests the PR merged onto main as main stood when the check was
triggered. A re-run reuses that merge commit.

**"Require branches to be up to date" is off for main.** This was established on
2026-11-11 from read-only evidence:

- PR 3915 is 92 commits behind main, both required checks are SUCCESS, and it reads
  `mergeStateStatus` `CLEAN`. With the setting on, it would read `BEHIND`.
- On 2026-11-10 the non-admin `haynes-dev-bot` merged #4333, #4340, #4693, #4670 and
  #4753 while they were 11 to 80 commits behind main.
- `GET /branches/main/protection` returns 403 to the bot, so the setting itself was not
  read. Confidence: high.

So GitHub merges a head whose checks never saw a later change to the same files. On
2026-11-10, #4334's checks (2026-11-08T04:27Z) predated #4372, which changed
`scripts/comfyui/Dockerfile` at 00:00:50Z.

The rule:

- **Reference time.** The earlier of the head commit's date and the start of each
  expected check's newest attempt. The head date is part of it because a re-run tests the
  old merge commit.
- **Read.** For each changed file, the tick reads
  `gh api repos/<repo>/commits?sha=main&path=<file>&since=<reference>`. Any commit strictly
  newer than the reference time makes the checks stale.
- **Fail closed.** A failed read gives `unreadable: main commits since the head's checks
  for <file>`. No readable reference time also blocks.
- **Shared with the merge step.** Story 752 calls the same exported functions:
  `checksReferenceTime`, `mainCommitsTouching` and `checksPredateMain` in
  `lane-classify.mjs`.

### R8: shared components

`shared_components.entries` lists, for each directory under
`kubernetes/shared/components/` that has a `kustomization.yaml`, the directories whose
`kustomization.yaml` includes it.

- A component that includes another passes its consumers on. `common/repos` includes
  `./app-template`.
- A changed file maps to the deepest component that contains it. Its consumers become the
  PR's `targets`, and each target maps to the Kustomizations at or below it.
- A namespace-level consumer (for example `kubernetes/main/apps/frontend` for
  app-template) counts every Kustomization of that namespace.
- The path classes and path rules judge the consumers as well, as if the PR had changed
  them.
- On 2026-11-10, #4770 (the actions-runner pin in `arc/dind`) got `target-unmapped`. It
  now maps to the four runner pools that include the component, plus sigo-alumni.
- The classifier selftest rebuilds the list from the repository and fails when it
  differs. To regenerate it, run
  `node scripts/upgrade-agent/lane-classify-selftest.mjs --print-shared-components`.

### R10: ceph-csi

The package rule `ceph-csi-chart` matches `/^ceph-csi-/`, and the path rule
`ceph-csi-apps` matches `kubernetes/main/apps/storage/ceph-csi/**`. Both send the PR to
`LANE-B-AGENT`.

- Why: ceph-csi backs every dev-env session home (gasha01-rbd) as well as Prometheus and
  Loki. A driver roll while a session volume is being created or attached can fail that
  session.
- Before this rule, only the shepherd's LLM verdict (`LEFT`) kept #4607 out of lane A.
- The merge waits for the dev-env v2 coordinator to confirm that no session volume
  create, resume or attach is in flight. That check is lane-B work (piece 2). The night
  lane only records the rule.

## Live mode, the merge step and the change lock (story 752)

### The switch

The `upgrade-night` controller's settings govern ordinary merges.

| Variable | Git ships | Meaning |
|---|---|---|
| `UPGRADE_NIGHT_MODE` | `dryrun` | `dryrun` or `live`. Anything else exits 3 before a read. |
| `UPGRADE_NIGHT_LIVE_CLASSES` | `""` | An ordinary live selection requires `stateless-leaf` alone. Dry-run class reporting still recognizes the existing four Lane-A classes. An unknown name exits 3 before a read. |
| `UPGRADE_NIGHT_PILOT_PR` and `UPGRADE_NIGHT_PILOT_HEAD` | Unset | Both are required. The PR number and full SHA must match the same open candidate on every read. |
| `UPGRADE_NIGHT_PILOT_NIGHT` | Unset | Required with the pin: the one night it is good for, as a quoted `"YYYY-MM-DD"`. The night is the New York date on which its merge window opens. The pilot merges from 01:30 to 03:45. Missing, malformed or another date: no merge. |

- OP556 owns activation. OP1236 ships dry-run, an empty allowlist and drill, both
  write switches off, and the pin fields unset. The isolated tests assert those settings.
- The night (OP556) holds a new merge only. A merge already made is still verified, whatever
  the setting says by then. A failure is still reverted, also on a later night, but only within
  3 hours of being recorded (`night.claim.max_work_seconds`), and the lane does not run between
  05:45 and 01:00. So a failure first recorded by the 05:30 or 05:45 run is **not** taken back:
  the 01:00 run escalates it. The morning message says so under `NEED YOU`. One first recorded
  from 01:00 to 05:00 has at least three more runs that night, enough to open and merge the
  revert (at 05:15 only when the revert's checks are green within 15 minutes).
- That is why the pilot merges until 03:45 only (`PILOT_LAST_MERGE_LOCAL`), an hour before the
  general window ends. The tick checks it at selection and again right before the call. A
  failure seen by the first two runs after the merge is recorded by 04:15, its revert is opened
  by 04:30 and merged by 04:45, with four more runs to spare. The call comes one to three
  minutes after a run starts, so the 03:30 run is normally the last that can merge. The dry-run
  shadow keeps the general window.
- Live mode, and any run with `--write-state`, refuses (exit 3, before a read) when
  `UPGRADE_NIGHT_NOW` is set. A lock taken at a pinned future time would carry that
  time's expiry. The variable is for a local read-only run. The selftests pin the clock
  with a test-only preload (`scripts/upgrade-agent/test-fake-clock.mjs`), which the
  CronJob never loads (a selftest checks its env and command).

**The token.** The init container requests
`{"contents":"write","pull_requests":"write","checks":"read"}`, the shepherd's rights,
by Tom's ruling Q-548-02. GitHub mints exactly the requested permissions or refuses the
mint. The tick reads the request back from `/creds/gh_token_permissions` and logs the
names. The merge step refuses a token that cannot merge (no contents or pull requests
write), a token wider than those three, and a file it cannot read.

### Why Node

The merge step is a port of the preflight in `scripts/upgrade-agent/deliver_reviewed_pr.py`
and the handoff's `preflight.py` to Node (`night-merge.mjs`). The shepherd image is
`node:24-slim` and has no Python. Adding Python means an image change, and the lane's
code would then span two languages.

### The merge step

**Which PR.** In live mode, the PR the tick chose. In dry-run, the chosen PR, or, when
the tick chose none, the nearest lane-A candidate in pick order. So every dry-run night
records a verdict. The record then says `chosen: false`, and the first lane refusal names
the gate blockers.

**What it reads afresh**, right before the merge and under the lock:

- `gh pr view` with state, draft flag, head and head branch, base, whether it comes
  from another repository, author, mergeability, files, commits and every check and
  commit status on the head, read again while GitHub has not computed the mergeability
  (below);
- the REST commit list (`repos/<repo>/pulls/<n>/commits`): each commit's author and
  committer accounts and its signature;
- story 550's R7 through the same three functions
  (`checksReferenceTime`, `mainCommitsTouching`, `checksPredateMain`);
- for each changed file, the newest commit on main that touches it
  (`commits?sha=main&path=<file>&per_page=1`), and whether the head contains it
  (`compare/<head>...<sha>`: `ahead_by` 0 means it does).

**Mergeability is read until GitHub has answered (story 773).** GitHub works out whether
a PR can merge only when asked. The first read after main changes answers `mergeable`
`UNKNOWN` or `mergeStateStatus` `UNKNOWN`. On 2026-11-12 that refused PR 4752 on 5 of 20
dry-run ticks, each the first tick after a merge to main. `readMergeViewAnswered()`
therefore reads the view again while an open PR reads `mergeable` `UNKNOWN`, or
`MERGEABLE` with the merge state still `UNKNOWN`. It pauses 2s, 4s and 8s between reads:
at most 4 reads and 14s of pauses (`MERGEABLE_REREAD`).

- Every decision is on the last view read, taken whole. No field of an earlier read is
  kept.
- If GitHub never answers, the refusal is the same as before:
  `GitHub reads it UNKNOWN, not MERGEABLE | merge state UNKNOWN`.
- If the head changes between reads (two readable SHAs that differ), the step refuses and
  reads nothing more about the new head in that tick. A read with no readable head is
  refused as `unreadable: the PR head SHA`, not as a move.
- A closed PR, or one GitHub has already answered (`CONFLICTING` included, whatever the
  merge state), is read once.
- `facts.mergeable_reads` records the number of reads in both modes. The merge-step log
  line ends `mergeability <mergeable>/<merge state> after <n> read(s)`.

This is a bounded poll of GitHub's own answer about one PR, so it is allowed under ruling
Q-548-04. It does not wait on another actor or on another actor's schedule.

The re-reads happen in `evaluate()`, among the step's fact reads. In live mode the
freshness checks come after them, so they measure that time: the 240s lease minimum and
the 300s gate age at the merge call. A tick reaches the lock take about 27s after it
starts, and the step itself takes about 3s (tick of 2026-11-12T10:45Z). With GitHub
answering at its usual speed, 14s of pauses and three more reads leave plenty of room
under both limits.

The bound is a count of reads, not of time. Each read keeps `runReadOnly`'s 120s
deadline, so if GitHub answered slowly with `UNKNOWN` every time, the step could pass a
limit. That check then refuses: the tick makes no merge, and the next tick tries again.
The Job's `activeDeadlineSeconds: 600`, equal to the lease, ends the tick before a lease
it holds can lapse.

Nothing is re-read just before the merge call: the call is pinned with
`--match-head-commit`, and GitHub refuses to merge a PR it cannot merge.

**It refuses** (fail closed: a read it cannot make is a refusal named `unreadable: …`):

| Refusal | Why |
|---|---|
| not open, a draft, base not `main`, a commit not Renovate's alone | as in the handoff preflight |
| `opened by … not the Renovate app`, `a pull request from another repository`, `head branch … is not under renovate/` | the author must be the Renovate app as gh reports it (`app/renovate`, `is_bot` true), from this repository, on a `renovate/` branch |
| `commit … is not the Renovate app's (…)` | every REST commit authored by `renovate[bot]` (type `Bot`, id 29139614), committed by `web-flow` with a valid signature, as GitHub makes Renovate's commits. Read live on 2026-11-11 for every open Renovate PR |
| `head moved: …` | the head is not the one the tick chose; the merge is pinned to it anyway |
| `GitHub reads it … not MERGEABLE`, `merge state …` | `CLEAN`, `HAS_HOOKS` and `UNSTABLE` pass; the check scan below decides on non-required checks. `UNKNOWN` here means GitHub had still not answered after 4 reads |
| `head moved between reads of the pull request (… on read 1, … on read n); not judging the new head in this tick` | the PR moved while the step waited for GitHub's answer (story 773) |
| `unreadable: the pull request (gh pr view, read n of 4, while GitHub had not yet computed its mergeability)` | a re-read failed. Read 1 failing keeps the old text, `unreadable: the pull request (gh pr view)` |
| `commit status <context> is pending (PENDING)` or `(EXPECTED)` | **gap 1, fixed in story 712.** `hand_run_preflight.py` now refuses a pending or expected commit status too; see [the approved hand-run procedure](upgrade-approved-by-prompt.md) |
| `check still running: …`, `check failed: …` | any check run on the head, newest attempt counted. `Claude Review (advisory)` is never a gate |
| `required check not SUCCESS: …` | `Flux Local - Success` and `Diff Scope - Success`, literals as in `deliver_reviewed_pr.py` |
| `expected check …` | every check the check map expects for the files, as in the classifier |
| `checks predate main: …` | **gap 2.** R7, reused, not rewritten |
| `head is behind main: <file> changed by <sha> …` | **gap 3.** "Require branches to be up to date" is off for main, so GitHub would merge it |
| `the change lock …`, `paused before the lock take: …` | see below |
| `class … not in the live allowlist`, `the token …` | the lane's own conditions (listed apart as `lane_refusals`) |

**Just before the merge call** (live mode only) it checks again, and refuses on any of:

| Refusal | Why |
|---|---|
| `the change lock has …s of lease left, under 240s` | not merging on a lease that may lapse |
| `the merge window is closed at the merge call (now HH:MM)` | the tick's window gate was judged at its start; a stalled tick must not merge after 04:45 |
| `the pilot merges until 03:45 only, … (now HH:MM)` | the pilot's own, earlier end (OP556): a failure later in the night might not be taken back |
| `this run was too slow: Ns of its time budget are left, …` | under 60 s of the 180 s are left, so the last checks could refuse after the night's slot is taken (OP556) |
| `the tick's gates are …s old at the merge call, over 300s` | `max_gate_age_seconds`: the backups, alerts and Flux baseline were read at the tick's start |
| `settle gate at the merge call: …` | the settle gate read again (story 551), before the freshness checks: another actor's change may have reached main while the step read the PR |
| `F4 at the merge call: …; yielded-to-shepherd` | A shepherd Job started meanwhile. The lane yields after publishing `merging` and releases the lock |
| `F4 after reserving the pilot: …` | The lane reads Jobs again after the pilot's final preflight. If the read fails or a shepherd Job can merge, the lane yields. An ordinary reservation still spends the night when either F4 read refuses |
| `paused just before the merge call: …`, or the pause unreadable | a pause set while the step read the PR stops the merge |
| `the change lock could not be moved to phase merging` | the post-merge hold must be written before the call |

**The merge call** is `gh pr merge <n> --repo thaynes43/haynes-ops --squash
--match-head-commit <head>`. It never carries `--admin`, `--auto` or a force flag;
`checkMergeArgv` refuses them, and GitHub refuses the merge if the head moved.

- The call is made only in live mode, with a clean verdict, after the checks above.
- Before it, the lock moves to phase `merging` with the 4-hour post-merge lease. A kill,
  a timeout or a lost reply during the call therefore cannot leave only the short lease.
- `callMerge` throws for any other mode before it starts a process.
- After the call, a read checks that the PR is `MERGED` at that head.

**Timeouts.** Every read through `runReadOnly` is killed after 120 seconds and counts as
a failed read. The Job has `activeDeadlineSeconds: 600`, equal to the lock's lease and
under the 15-minute period, so a tick is dead before a lease it took can expire.

### The change lock

ConfigMap `upgrade-agent/upgrade-change-lock`. It is runtime state, not Flux-managed. The
ServiceAccount's Role `upgrade-shepherd-spend` already allows the create and update it
needs.

| `data` key | Meaning |
|---|---|
| `holder` | `upgrade-night/<pod>/<random>`; empty when free |
| `phase` | `taken`, `merging` (written just before the merge call), `merged-awaiting-verification`, `merge-unknown` or `released` |
| `purpose`, `mode`, `pr`, `head` | what the holder is doing |
| `taken_at`, `expires_at`, `lease_seconds` | the lease |
| `pilot_reservation_at` | the ledger reservation timestamp linked to an ordinary pilot's `merging` lock |
| `took_over_from`, `took_over_phase` | the holder of an expired lease this take replaced, and its phase. A `merging` or `merge-unknown` phase means a merge may have happened that nobody verified |
| `last_holder`, `last_purpose`, `released_at`, `last_note`, `last_took_over_from`, `last_took_over_phase` | after a release; the take-over fields stay visible |

- **Free:** no object, or `holder` empty. **Expired:** `expires_at` has passed.
  An ordinary taker needs durable proof of the outcome for an expired live lock in
  `merging`, `merge-unknown` or `merged-awaiting-verification`. **Held:** the lease
  is still active.
- **Take.** A create when the object is absent, else a replace at the
  `resourceVersion` just read. A second taker fails with `AlreadyExists` or `Conflict`
  and holds nothing.
- **Lease.** 600 seconds, shorter than the 15-minute tick: a crashed tick blocks at most
  the next one. The values are `night.change_lock` in `upgrade-rules.json`.
- **When.** Every tick run with `--write-state` takes it after the gates, before the
  merge step's reads, and releases it before the state write. This happens in dry-run
  too, and with no candidate, so the mechanism runs every night. A local run (no
  `--write-state`) never takes it, so it never merges.
- **Release on every exit path:** `finally`, plus an exit handler and a SIGTERM handler
  for a process that ends while holding it. A SIGKILL leaves it to the lease. A release
  is also a replace at the `resourceVersion`, so it never overwrites a new holder.
- **Never released once a merge may have happened:** from the `merging` write on, every
  exit path keeps the lock with the 4-hour lease.
- **Fails closed:** an unreadable lock, a holder with no readable `expires_at`, or a
  take the API refuses means no take and no merge. A lock with an unreadable expiry
  stays held until a person clears it.

To read it (the shepherd and hand runs read it the same way, story 551):

```bash
kubectl -n upgrade-agent get cm upgrade-change-lock -o jsonpath='{.data.holder} {.data.phase} {.data.expires_at}'; echo
```

To clear a lock left with an unreadable expiry (a person, after checking that no tick
runs): `kubectl -n upgrade-agent delete cm upgrade-change-lock`.

### After a merge

The verifier (story 553) judges a merge on the ticks after it; see
[The verifier](#the-verifier-story-553). It does not touch the lock. A live merge therefore
still keeps the lock, phase `merged-awaiting-verification`, for `post_merge_lease_seconds`
(4 hours). The durable nightly limit still applies after that lease expires.
See [Kill switch](#kill-switch) for verification and rollback under pause.

The outcome of the call:

- **`merged`**: the PR reads `MERGED` at the head. The lock keeps the 4-hour hold.
- **`merge-failed`**: the call returned a real non-zero exit and the PR still reads
  `OPEN`. The lock is released.
- **`merge-unknown`**: anything else, including a call with no exit status (timed out
  or killed) even when the PR reads `OPEN`. GitHub may have merged, so it is treated as a
  merge: phase `merge-unknown`, the 4-hour hold kept.

### Exact-head stateless leaf (OP1236)

- The pinned PR must have one Renovate commit that changes one third-party image
  `tag@sha256` value in one leaf HelmRelease. The previous tag and digest must agree
  with the running Deployment and its template. The new pin must be a digest update
  on the same tag or an update within the same major version. Existing check,
  freshness, ownership, Flux, alert, change lock and shepherd gates also apply.
- Flux and Helm inventories must agree with readable controller and pod lists on
  one running, settled Deployment. The lane requires readable storage evidence and
  rejects persistent or unknown volume types, backup dependencies, shared changes,
  downstream Kustomizations and targets that span multiple workloads. The ordinary
  gate also requires a readable, unsuspended night CronJob and healthy Ceph.
- Inventory checks use API group and kind and reject duplicate objects. The leaf
  Kustomization may inventory one local `source.toolkit.fluxcd.io` OCIRepository
  named `app-template` when its one HelmRelease points to it through
  `spec.chartRef`. A missing `chartRef.namespace` resolves to the release's own
  namespace. Other Kustomizations in the namespace can apply the same component.
  The leaf's own inventory proves inclusion, and its HelmRelease must carry the
  leaf's Flux ownership labels. The source must point to the app-template chart
  URL and have a settled artifact. The tick checks its UID, generation and
  artifact revision again under the change lock. The exact-head image pin proof
  still limits the proposed change to one line in the HelmRelease.
- The pilot waits for every earlier merge that reaches its target, its chain or a
  cluster-wide part and has no final verdict yet (OP556). With one open, a failure could not
  be pinned on the pilot, and the lane would not revert it. The tick looks in the history and
  at main's newest Renovate commits that the history does not hold yet, at selection and again
  just before the merge call. Unreadable holds. An earlier merge usually settles on its second
  reading, 15 to 30 minutes after the first tick that judges it. One made during the day is
  recorded at the end of the 01:00 run and first judged at 01:15, so it holds the pilot until
  the 01:30 or 01:45 run at the earliest. A final `failed` ends the wait too. The dry run
  writes the same verdicts.
- **What stays open: another change that lands after the pilot's merge.** If it reaches the
  pilot's target, its chain or a cluster-wide part, a failure is `cannot-tell` or `escalated`,
  with no revert. After the failure is recorded, such a change still stops the revert from
  merging. So the gap lasts until the revert is merged, about 45 to 60 minutes after the pilot,
  not only until the first failed reading. It is real: on 2026-12-22 a change that reaches
  kromgo landed at 02:04 (#5414).
- The night has one slot, and the pilot takes it just before its last checks. Those need about
  40 s and refuse once the run is 180 s old (`night.claim.time_budget_seconds`). A run with
  less than 60 s of that left (`PILOT_RESERVE_MIN_LEFT_SECONDS`) therefore refuses before it
  takes the slot, and the next run tries again (OP556).
- The leaf needs one unique Gatus inventory mapping and one matching raw Prometheus
  series with a fresh successful sample. After the merge, verification requires the
  squash revision to be applied, the exact expected image digest on the new pods,
  stable rollout, isolation from other changes, and another fresh success strictly
  after the matching rollout observation. A changed rollout restarts the success soak
  while preserving evidence of a regression.
- Seven PR holds in `night.manual_holds` bind each PR to the reviewed SHA. A different
  or unreadable head keeps the hold in force. Holds in `.renovate/holds.json5` also
  apply and must be readable at selection and at the ordinary merge boundary.
- For files under `scripts/tests/codex-stop-installer/`, the classifier and ordinary
  merge preflight require both installer jobs and their applicable test steps on
  the current `pull_request` attempt in Flux Local. A skipped, red, missing, stale or
  different-head job holds the PR even with both required aggregates green. The
  offline comparator uses #5265's final SHA `ca038abbd6c257710e8fa480f3f8fc32fec33d27`
  from run 49417576716.
- The ordinary merge requires a completed verifier phase, a readable claim backend
  with current write authorization for the existing ServiceAccount, enabled verdict
  and claim writes, an unused revert branch and PR destination, and writable replayed
  history. The lane reserves the local night's slot in `upgrade-ledger` at the
  resource version it read, then links the reservation to the lock as it moves to
  `merging` before the final preflight. The preflight checks that the exact
  reservation is still current. A worker that dies before the reservation leaves the short `taken`
  lease. The next tick can take over that lease after expiry if its own gates pass.
- A reserved slot holds new ordinary work until the lane proves the outcome.
  Recovery of a lost reply requires the exact PR and head, a merge by the lane bot
  within the saved call interval, and a squash on main touching only the reserved
  file. The recovered merge still owes verification. An unrecovered regression
  also continues to hold ordinary work after lock expiry.
- Once the saved deadline has strictly passed, the lane can record `no-merge` when
  fresh GitHub reads agree on the repository, main base, exact PR number and head,
  and open or closed state. They must explicitly report an unmerged PR with no
  merge timestamp, no pending auto-merge and no merge queue entry. Missing,
  denied, contradictory or changed evidence leaves the reservation held. A
  proved nonmerge still spends the reserved local night. A later night can take
  over the expired matching lock after the outcome is durable and the other gates
  pass.
  The existing owed rollback path runs first and retains its own pause and safety gates.

### The pilot shadow in dry-run (OP1544)

A dry-run tick asks of every open lane-A PR what a live tick would answer if that PR were
pinned at its own head, up to live's first write. It calls the functions live calls, in
the same order: the record rule (`pilotRecordRefusal`), the PR's gates, the exact-head
checks, the one tag and digest pin and its hold, the leaf proof (`pilotLeaf`), the Gatus
witness, the earlier merges without a final verdict (`openMergesRefusal`), the revert
destination, and then what live's merge step reads: `evaluate()` (the
PR's state and mergeability, its commit, every check and status, whether the head is behind
main) and the settle gate. For the PR that the tick's own rehearsal was of
(`summary.merge_step`), it takes the rehearsal's answer. Last it asks what live asks as it
reserves the night's slot: is this exact change in the history, ready (`pilotItem`). A PR the
lane sees for the first time gets its history item at the end of that tick, so it qualifies
one tick later, as in live (OP1558). The shadow keeps no copy of a rule. A PR
that has a blocker gets no further check. Live mode does not run the shadow.

- `summary.pilot_shadow` is a list of `{pr, head, qualifies, first_blocker, blockers}`, at
  most 50 entries, each blocker cut to 200 characters.
- `summary.pilot_shadow_lane` lists what belongs to the lane, once: `tick` (the merge
  window, the night CronJob, the history slot, a verifier that did not complete or whose
  configuration is invalid, a pause or rollback stop, a change lock the rehearsal could not
  take, an expired live lock whose merge nobody has proved (a local run takes no lock, and
  reads this too), a shepherd Job that can merge (F4), gates older than live accepts at the merge
  call), `activation` (what an activation PR sets: live mode with an explicit
  `UPGRADE_NIGHT_PILOT_PR`, `_HEAD` and `_NIGHT`, `UPGRADE_NIGHT_LIVE_CLASSES=stateless-leaf` alone,
  verdict and claim writes with a token that can merge), `not_checked` (below), `deep_checked` (PRs that got the runtime reads),
  `unchecked` (the PRs that did not get every check this tick, because of the limit of 5 or
  of the time), `omitted` (PRs past the 50th) and `error`.
- `not_checked` names what a dry run cannot answer. **The rollback claim:** live runs the
  coordination library and asks whether it may write the claim; it does so before the merge
  step. **What live writes and reads again once it holds the change lock:** the history slot
  and the `merging` phase, the reads it repeats between those writes, and GitHub's answer to
  the merge call. Live can still refuse a PR for one of these.
- `summary.would_merge` in dry-run is the live rule: the first PR in the tick's order that
  qualifies, when no `tick` condition holds. Its `reason` ends with `not_checked`.
  `summary.why_none` says how many PRs were not checked, when there are any.
  `summary.would_merge_broad` and `summary.why_none_broad` keep the broad class comparison
  dry-run made before. That one still picks the PR the dry-run merge step rehearses (`summary.merge_step`).
- The morning facts carry `pilot_shadow` for the night: each PR's last answer, and when and
  at which head it last qualified (at most 40 entries). An answer `not checked: …` does not
  replace an earlier real one for the same head; `at` is the time of the answer. The text
  does not change.

In dry run, the tick log line `the expired live change lock still needs a proved outcome from
history` is a standing question about an old live lock, not a finding of that tick;
`summary.pilot_shadow_lane.tick` has the answer.

It only reads. Every command goes through the tick's read-only runner. It is handed no
write function. At most 5 PRs a tick get the runtime reads (the head commit, the chart
source, the leaf's namespace when the tick has not read it, one Prometheus query, the
revert destination and the merge step's reads), in the order the tick would pick them. A PR
that is refused before them does not count. When more than 5 need them, they take turns: each
tick starts 5 further than the tick 15 minutes before (`shadowStart`). The start comes from
the tick's own time, so nothing is stored. Six PRs are all checked within two ticks (OP1558).
While GitHub computes a PR's mergeability the
shadow waits and reads again as live does, if the wait fits in its budget. The whole
shadow has a 30-second budget. Each read gets at most 15 seconds and never more than what is
left, so with a slow API server the shadow adds about 30 seconds to the tick and no more
(the Job is killed at 600). When the budget runs out, the PR reads `not checked: the shadow time budget is used this tick`. The shadow runs after
the merge step, so it cannot age that step's gates or hold the change lock. A failure in one
PR is that PR's `first_blocker` (`the shadow check failed: …`). A failure of the whole goes
to `pilot_shadow_lane.error`; the tick goes on.

```bash
kubectl -n upgrade-agent get cm upgrade-lane-state -o jsonpath='{.data.summary}' \
  | jq '{would_merge, why_none, would_merge_broad, pilot_shadow, lane: .pilot_shadow_lane}'
```

### Pause and suspend in live mode

See [Kill switch](#kill-switch) for the runtime pause, CronJob suspension and
their effect on owed work.

### The hand run (rehearsal)

`night-merge.mjs` is also a CLI for one named PR. **A real `--merge` needs the owner's
yes for that PR**; the CLI reads no approval. For updates that need Tom's yes, follow
[the approved hand-run procedure](upgrade-approved-by-prompt.md) (story 712).

What it checks:

- **the classifier**, on the same facts the tick gathers. The PR must be `LANE-A`:
  holds in `.renovate/holds.json5`, majors and prereleases, package rules (ceph-csi,
  for one), path classes and excluded paths, and a current-head vet `HOLD` all refuse.
  `--check-only` prints the lane and the reason;
- the merge step's preflight, as above;
- the lock and the pause. It refuses while either is set, and re-reads the pause just
  before a merge call. It also refuses an expired live lock whose merge nobody has proved
  (OP1575, see [Hand runs](#hand-runs));
- the settle gate and F4 (story 551), at its start and, with `--merge`, again just before
  the call. Their refusals start `settle gate:` and `F4`, and `… just before the merge call:`.

What it skips, because only the tick knows it:

- the merge window;
- the class allowlist;
- the tick's other gates (backups, the Flux baseline, critical alerts, work orders).

For a real approved update, [upgrade-approved-by-prompt.md](upgrade-approved-by-prompt.md)
supplies those gate checks and follows the update through its read-only verdict.

It also differs from the lane in three ways:

- It does not take the lock: a session pod cannot write ConfigMaps in `upgrade-agent`.
  So the lane and the shepherd cannot see a hand run. Follow
  [the approved hand-run procedure](upgrade-approved-by-prompt.md), which runs inside the
  merge window and reads the lock, Jobs and settle facts when it acts (story 712;
  Tom's ruling Q-548-04).
- It uses the caller's own `gh` identity and reads no token file.
- `--merge` refuses any test clock (exit 2): `UPGRADE_NIGHT_NOW` set, `FAKE_NOW` set, or
  a `Date.now` that is not the native one.

```bash
# from the repository root of an up-to-date worktree
PR=3915
HEAD_SHA=$(gh pr view "$PR" -R thaynes43/haynes-ops --json headRefOid -q .headRefOid)
# 1. check only: prints the verdict, changes nothing (exit 0 = would merge, 1 = refused)
node kubernetes/main/apps/upgrade-agent/shepherd/app/resources/night-merge.mjs --pr "$PR" --head "$HEAD_SHA" --check-only
# 2. the real run, only after the owner's yes: merges once at that head if the verdict is clean
node kubernetes/main/apps/upgrade-agent/shepherd/app/resources/night-merge.mjs --pr "$PR" --head "$HEAD_SHA" --merge
```

Exit 0 means merged (or, with `--check-only`, would merge). Exit 1 means refused and
nothing merged. Exit 2 is a usage error. Exit 3 means the merge call failed or its
outcome could not be verified. `--json` prints the verdict as JSON. On 2026-11-11 the
check-only run read PR 3915 at `a7174f4e` as **would merge**:

- main was 94 commits ahead of the head, but no main commit had touched its two files
  (`scripts/tests/dev-env-archive-guard/go.mod`, `go.sum`) since its base;
- its checks ran at 2026-11-10T00:11Z, inside the 7-day limit.

So the rules above do not refuse it without a refresh.

### Known limits of the merge step

- R7 and the behind-main rule look at the PR's own files. A check can also depend on
  other files: the archive-guard workflow that PR 3915 needs also watches Kyverno policy
  files. A main change to such a file after the checks does not make them stale here.
- The behind-main rule assumes main is linear. It is today: squash merges only. With
  merge commits, a newer commit to the file could be contained while an older one is
  not.
- The hand run does not take the lock, so the other actors do not see it.
- `/creds/gh_token_permissions` records the permissions the init container requested,
  not the ones GitHub granted. GitHub mints exactly the request or refuses it, so the two
  agree on a successful mint. Recording the grant itself needs `github-app-token.sh`
  (baked into the image) to print the response's `.permissions`, which is outside this
  story's files.
- `renovate_pr_authors` is now `["app/renovate"]` alone. The plain `renovate` and
  `renovate[bot]` logins were dropped. No PR open on 2026-11-11 changes lane, and no
  fixture changes.

## One merger at a time (story 551)

Rule R6 of the 2026-11-10 comparison: only one actor merges a change that reaches the
same target, or a cluster-wide part, while another actor's change there is still in
flight. On 2026-11-10 the shepherd merged #4760 (cni-plugins for multus) at 05:01:56Z
and #4761 (dragonfly-operator) at 05:02:06Z. Renovate's auto-merge followed with #4767 at
05:03:25Z, and multus was mid-rollout until 05:36:43Z. Four actors merge to main: Renovate
(through GitHub's auto-merge), the shepherd, the lane and people (hand runs and sessions).

**The ruling (Tom, 2026-11-11, Q-548-04, comment 7135 on story 551): facts, not clocks.**

- Renovate is not changed: no schedule change and no auto-merge change.
- No actor has to know another actor's schedule. Every check reads the state at the
  moment the lane or the shepherd acts.
- Two updates to different apps do not interfere. What matters is another change landing
  on the same app, or on a cluster-wide part, while the lane checks its own update, and
  the lane can see that from what changed.

### How Renovate's merges land (established 2026-11-11, read-only)

Data: the 110 merged Renovate PRs that touched `kubernetes/**`, merged from 2026-10-28T00:00Z
to 2026-11-11 (`gh pr list --state merged --author app/renovate --search
"merged:>=2026-10-28" --json number,mergedAt,mergedBy,autoMergeRequest,files`).

| New York hour | Merges | GitHub auto-merge (Renovate enabled it) | Shepherd (`haynes-ops-bot`) | A session (`haynes-dev-bot`) |
|---|---|---|---|---|
| 00 | 15 | 1 | 4 | 10 (the 2026-11-10 hand-run) |
| 01 | 9 | 9 | | |
| 02 | 1 | 1 | | |
| 03 | 4 | 4 | | |
| 04 | 4 | 2 | 2 | |
| 05 to 07 | 0 | | | |
| 08 | 2 | | 2 | |
| 09 to 11 | 0 | | | |
| 12 | 1 | | 1 | |
| 13 to 17 | 0 | | | |
| 18 | 2 | 2 | | |
| 19 | 1 | 1 | | |
| 20 and 21 | 0 | | | |
| 22 | 44 | 44 | | |
| 23 | 27 | 27 | | |
| **Total** | **110** | **91** | **9** | **10** |

- **Inside the lane's window (01:30 to 04:45): 12 of 110**, on 6 of the 15 nights. Ten
  were Renovate's auto-merges (#4441, #4442, #4492, #4615, #4687, #4770, #4772, #4773,
  #4775, #4817). Two were the shepherd's 04:00 run (#4475 on 2026-10-31, #4677 on
  2026-11-06).
- **Outside Renovate's schedule (22:00 to 06:00): 6.** Three are the shepherd's (08:00,
  08:01 and 12:01). The other three are GitHub auto-merges of Renovate PRs: #4711 and
  #4712 at 18:35 and #4642 at 19:13 New York. Each landed 2 to 3 minutes after Renovate
  pushed a new commit to the PR outside its schedule (a rebase; #4711 at 23:33:02Z, merged
  23:35:34Z, 8 seconds after `Flux Local - Success` completed).
- **Who merges.** For an auto-merged PR, GitHub reports `mergedBy` as the account that
  enabled auto-merge, so Renovate's PRs read `app/renovate`. They carry an
  `autoMergeRequest` enabled by `app/renovate`, and each merges seconds after its last
  required check: GitHub's native auto-merge did the merge, not a Renovate run. From
  enabling to merging took a median of 2.4 minutes and a 90th percentile of 3.1 minutes
  (94 PRs), about the time `flux-local` takes. Confidence: high.

**What Renovate's options control under `platformAutomerge: true`:**

- `schedule` only limits when Renovate creates branches. With `updateNotScheduled` at its
  default (true), Renovate still updates and rebases existing PRs outside the schedule.
  <https://docs.renovatebot.com/configuration-options/#schedule>,
  <https://docs.renovatebot.com/configuration-options/#updatenotscheduled>.
- `automergeSchedule` defaults to "at any time", and the docs warn: "When
  `platformAutomerge` is enabled, Renovate enqueues the platform PR automerge at time of
  creation, so the schedule specified in `automergeSchedule` cannot be followed."
  <https://docs.renovatebot.com/configuration-options/#automergeschedule>. Renovate's own
  PR bodies here say "Automerge: At any time (no schedule defined)".
- `platformAutomerge` lets GitHub merge once the branch protection's checks pass, and
  "Renovate re-enables the PR for platform-native automerge whenever it is rebased".
  <https://docs.renovatebot.com/configuration-options/#platformautomerge>.
- Without `platformAutomerge`, Renovate merges during its own runs, at most one PR per
  base branch per run. <https://docs.renovatebot.com/key-concepts/automerge/>.

So nothing in Renovate's configuration bounds when GitHub merges. The merge fires
whenever the required checks pass after auto-merge was enabled: at PR creation, and again
after each rebase. Confidence: high (documentation plus #4711, #4712 and #4642).

### The settle gate

`settleVerdict()` in `night-merge.mjs`, per candidate with an immediate cluster effect. A
candidate with no immediate cluster effect (no-cluster-effect, delayed) changes nothing in
the cluster now and is not judged (`records[].gates.settle.applicable: false`).

**Scope.** The gate reuses the scope the baseline gate already has, nothing new:

- **The target T:** `records[].targets`, the app directories, and for a shared component
  the consumers that include it (R8).
- **T's chain:** `kustomizationsFor` and `fluxScope` (now in `lane-classify.mjs`) give T's
  Kustomizations, their `dependsOn` chain and their namespaces.
- **T's appliers:** the Kustomizations that apply T's own, found from their
  `kustomize.toolkit.fluxcd.io/name` and `/namespace` labels, up to the root. Live, 183 of
  186 Kustomizations are applied by `flux-system/cluster-apps` (path `./kubernetes/main/apps`,
  no `wait`), which `flux-system/cluster` applies. Nothing names `cluster-apps` in the code
  (review finding S1).
- **A cluster-wide part:** an entry of `cluster_wide_targets`, which R5 uses. Its Flux
  objects are the Kustomizations whose `spec.path` falls under its globs, and the
  HelmReleases those Kustomizations applied (their Flux labels).

The facts:

- **F1. Nothing unapplied reaches T.** Compare Flux's source revision (GitRepository
  `flux-system/haynes-ops`) with main's head (`compare/<source sha>...main`). Then read
  each commit in between (`commits/<sha>`, its files). No commit may change T's paths, a
  path of T's chain, or a cluster-wide part, directly or through a shared component.
  - A file directly under `kubernetes/main/apps/<dir>/` (`namespace.yaml`, the
    namespace's `kustomization.yaml`) reaches every target and chain path in `<dir>`.
  - A file directly under `kubernetes/main/apps/` is the apps root. It belongs to the
    cluster-wide part `flux`, whose globs now include `kubernetes/main/apps/*`. The part
    already covered `kubernetes/main/flux/apps.yaml`, which defines `cluster-apps` (S1).
  - A change to another app does not hold T.
  - It fails closed on an unreadable compare, a source revision not on main's history,
    more than `max_unapplied_commits` (50), a commit list shorter than `ahead_by`, or a
    commit with 300 or more files.
- **F2. T has applied the revision and is settled.**
  - Each Kustomization of T's chain has applied the source revision
    (`status.lastAppliedRevision`, not only attempted it), is Ready at its generation and
    is not reconciling.
  - So has each applier, and it is settled. A failing applier holds T too: it has not
    applied the revision, and no baseline gate watches it (S1).
  - Each HelmRelease of T's namespaces is settled.
  - T's own Deployment, StatefulSet and DaemonSet controllers have observed their current
    generation with every desired replica updated and Ready (available too for Deployments
    and DaemonSets; StatefulSet current/update revisions match). A missing list or inventoried
    controller is unreadable. This uses the verifier's same controller read (story 755).
  - A suspended Kustomization of T, of its chain or among its appliers, or a suspended
    HelmRelease of T, holds T: a merge would not apply until someone resumes it. The
    blocker names the object (S2). A suspended object elsewhere holds nothing.
  - A Kustomization of the chain or an applier that does not exist fails closed.
- **F3. No cluster-wide part is mid-change.** No Kustomization or HelmRelease of a
  cluster-wide part is progressing or has not applied the revision. The source is checked
  too: mid-fetch, or failing.

Progressing and failing are read from conditions and generations only; no transition time
is read:

- **Progressing:** no Ready condition; Ready `Unknown`; `Reconciling` with any reason but
  `ProgressingWithRetry`; a generation not observed yet; or NotReady before attempting the
  current revision.
- **Failing, not settling:** Flux's retry loop (`ProgressingWithRetry`), `Stalled`, a
  failure at the current generation and revision, or `DependencyNotReady` behind a failing
  dependency (review finding R3). Also `DependencyNotReady` behind a suspended one: it is
  stuck, not mid-change, so F3 does not hold every candidate on it (S2).
- A failing object is listed under `failing_not_settling`, and the baseline gate judges it
  by scope.
- `DependencyNotReady` behind a dependency that is in flight (multus rolling) is
  progressing.

**F4. No shepherd Job that can merge is running.** It is read in the merge step (both
modes), and in live mode again after the `merging` write. Jobs in `upgrade-agent` that
have not finished (no Complete or Failed condition) count as follows:

| Job | Can merge? |
|---|---|
| a Job of CronJob `upgrade-shepherd`, or carrying its controller label (a summon) | yes |
| a Job of `upgrade-shepherd-triage` | only while `upgrade-remediation-state` holds a claimed, unfinished remediation (`attempted` 1, `result` none), because remediate runs inside the triage Job; an unreadable state counts as yes |
| the lane's own Jobs, `alert-responder` (its LLM has read-only Bash: `kubectl get` and `describe`, `flux get`, `grep`, `cat`, `git log` and `show`, and its query scripts; no `gh`), `upgrade-health-gate`, `upgrade-health-gate-morning-summary`, `dev-env-ops-curation-order`, `cigar-curation` (only summons a catalog-curation session; no PR merge or cluster desired-state change) | no |
| any other unfinished Job | yes (unknown, fail closed) |

The order makes the handshake safe:

- The shepherd's Job exists before `run-shepherd.sh` reads the lock. Triage writes its
  claim before it starts `run-shepherd.sh`.
- The lane writes `merging` before it reads the Jobs.
- So at least one side sees the other. If the lane sees a Job, it yields: it releases the
  lock with the note `yielded-to-shepherd`, makes no merge call, and the next tick tries
  again.
- The exit handler keeps the lock only from immediately before the merge call
  (`held.merged`, S4). An exit or SIGTERM between the `merging` write and the call
  releases it. A SIGKILL there leaves the `merging` phase to its 4-hour lease, because no
  handler runs.

**Where it is checked:**

- at the tick's start (one read, judged per candidate);
- in the merge step, in both modes;
- in live mode just before the call. The fact reads come first, then the freshness checks
  (lease, window, gate age), then the pause, the `merging` write, F4 and the call
  (review finding R5).
- by the hand run, at its start and before `--merge`.

**The fixture.** `scripts/upgrade-agent/fixtures/settle-20261110.json` holds main's
compares and commit files as GitHub lists them, plus the Flux objects. The objects are
rebuilt from Prometheus around multus's roll; the chains are as read live. It judges
three targets:

| Instant | plex-hw-canary (none of the three merges) | ytdl-sub (#4767) | home-assistant (depends on multus) |
|---|---|---|---|
| 05:15Z: #4760, #4761 and #4767 not fetched | waits: F1, cluster-wide multus (#4760) | waits: F1, multus and its own target (#4767) | waits: F1, multus and its chain |
| 05:32:30Z: counterfactual without #4767 | waits: F1, multus | waits: F1, multus | waits: F1, multus |
| 05:34Z and 05:36:30Z: multus rolling | waits: F3, multus | waits: F3, multus | waits: F2 (DependencyNotReady on multus) and F3 |
| 05:40Z: counterfactual, nothing else merged | may merge | may merge | may merge |
| hypothetical: only #4767 not fetched | may merge | waits: F1, #4767 | may merge |

In the real night #4767 was never the only commit Flux had not fetched, which is why that
last row is hypothetical.

**For the verifier (stories 553 and 753).** `otherChanges(range, scope, rules, { exclude
})` is a pure function over `readCommitRange(repo, base, head, run)`. It returns the other
changes on main to T's paths, its chain or a cluster-wide part: SHA, time, subject, PR,
author, committer and which paths matched which part. On the fixture: after #4760 and
#4761, #4767 touches the ytdl-sub target only. Dry-run records nothing new with it.

### The shepherd stands aside

`run-shepherd.sh` decides in the launcher, not in a prompt. `shepherd_may_merge` reads the
lock (`kubectl -n upgrade-agent get configmap upgrade-change-lock`) and nothing else: no
window and no time of day.

| Lock | Shepherd |
|---|---|
| absent, free (empty holder), expired | merges |
| held in phase `taken` (a tick's bookkeeping, about 25 seconds even in dry-run) | merges, and logs that it read it |
| held in phase `merging`, `merged-awaiting-verification` or `merge-unknown` (a lane change in progress) | stands aside |
| held in an unknown or missing phase, with an expiry its jq cannot parse (it reads `…Z` only, not offsets), or unreadable | stands aside (fail closed) |

The lane's own `lockStatus()` and the hand runs are unchanged: they refuse any held lock.
`scripts/upgrade-agent/fixtures/change-lock-states.json` holds 20 lock states, and both
readers are tested on them (review finding R7).

- **Before the LLM turn** (MODE `auto` and `remediate`, the modes with `gh pr merge`):
  on a stand-aside, `Bash(gh pr merge:*)` leaves `--allowedTools`. The operating rules
  gain a `MERGE STAND-ASIDE` rule: do everything else, and end with `DEFER: #<N> waits
  for the night lane to finish its change …` and no vet marker.
- **The stall fallback** asks again just before its own `gh pr merge`. A stand-aside
  keeps the PR in the watch, and the next poll asks again: a lock read that failed once
  merges on the next poll. Only a stand-aside that still holds at the watch's deadline
  escalates, on the signature `shepherd-automerge-stood-aside|pr=<n>|sha=<sha>`. It
  escalates because the PR's vet marker keeps later runs from retrying it (review findings
  R4 and S3).
- **Unchanged otherwise.** When the answer is yes, `ALLOWED` and `SAFETY_PROMPT` are
  byte-identical to before (pinned by `shepherd-stand-aside-selftest.sh`).

What it does not cover:

- **Queued auto-merges.** A GitHub auto-merge the shepherd queued before the lane's change
  can still fire later, whenever its checks pass, and F4 does not cover it: no Job is
  running by then. That is the same case as Renovate's merges, because no lock binds
  GitHub. The verifier's `otherChanges` reports it as another change.
- **The REST merge endpoint.** The LLM keeps `gh api repos/*` for release-note reads, and
  that pattern also admits GitHub's REST merge endpoint. Only the rule forbids it. This
  predates story 551; a follow-up story will add a GET-only wrapper.
- **Remediate during a lane change.** A remediate run while the lock shows a lane change
  in progress opens its fix PR but does not merge it, and triage reads the run as pending.
  After a live lane merge that lasts for the 4-hour `merged-awaiting-verification` hold,
  exactly when a regression from that merge is likeliest. This is deliberate for now: the
  hold is the lane's verification window, and reverting the lane's own merge is the lane's
  job (`owedWork()`, stories 553, 753 and 754). **Decide before live mode (story 556)**
  whether a remediate revert of the lock's own merged PR may pass.

### One owner for a PR on the shepherd's ramp

**Rule: the shepherd owns every Renovate PR that touches a path on its ramp, and the lane
never merges one.** The path class `shepherd-ramp` in `upgrade-rules.json` makes such a
PR `EXCLUDED`. #4780 (traefik) was both LANE-A and on the ramp on 2026-11-10.

- Why the shepherd: its pre-filter already summons it for any open Renovate PR on these
  paths, its playbooks cover those components (the rook set, Kometa idle before plex),
  and this keeps the shepherd's decision path unchanged.
- The cost: a patch of a ramp component (for example cilium) no longer goes through the
  lane, and the shepherd's 4-hourly cadence is its pace.
- Drift: `lane-classify-selftest.mjs` rebuilds the class from `UPGRADE_AGENT_RAMP` in the
  helmrelease and `ramp_globs_for` in `run-shepherd.sh`, and fails when they differ.
- A ramp PR's other findings stay in `records[].findings` (for example the cilium minor's
  one-way rule).

### Hand runs

- A hand run refuses while the lock is held or unreadable, in any phase: `handRun()` adds
  `lockStatus().why` for `held` and `unreadable` before anything else.
- It refuses an **expired live lock** in phase `merging`, `merge-unknown` or
  `merged-awaiting-verification` until the history proves what that merge did (OP1575). It
  asks what the lane asks before it takes such a lock over: the same function
  (`priorMergeKnown` in `upgrade-history.mjs`), on `upgrade-ledger`, read-only. The history
  proves it with the pilot slot of that exact attempt (`merged`, or `no-merge` for a lock that
  records no merge), or with the original merge verified or reverted. The refusal starts
  `the expired live change lock still needs a proved outcome from history` and names the PR,
  the phase and the reason:
  - `the history holds no proof of that merge`: do not merge. Read that PR on GitHub. The
    lane's next live tick records the outcome in the history; run the hand run again after
    it. When no live tick will come (the lane is back in dry run, or suspended), nothing
    records it: report it to Tom.
  - `the history could not be read`: do not merge. Read `upgrade-ledger` and
    `upgrade-ledger-marker` again. If they stay unreadable, see
    [The history was lost](#the-history-was-lost).

  Any other expired lock (phase `taken`, or taken in dry run) needs no proof. Then the hand
  run does not read the history. The proof says how the merge call ended, not that the app is
  healthy.
- It cannot take the lock (no ConfigMap write in `upgrade-agent` for a session), so the
  lane and the shepherd cannot see it.
- It runs the settle gate and F4 at its start and before a `--merge` call.

### What shows it

| Where | What |
|---|---|
| Tick log | `upgrade-night <mode>: settle gate: Flux at <sha8>, <n> commit(s) on main not fetched yet; #<pr> settled; #<pr> NOT settled (<blockers>)`, and `upgrade-night <mode>: F4 shepherd Jobs: none that can merge is running` or `… a Job that can merge is running: <job> (…)` |
| Tick stdout | `settle gate: #<pr> settled, #<pr> NOT settled (<n> blockers)` |
| `summary.settle` | `source_revision`, `unapplied_complete`, `unapplied_why`, `unapplied_commits` (`sha`, `pr`, `subject`) |
| `records[].gates.settle` | `applicable`, `settled`, `blockers` (`F1 …`, `F2 …`, `F3 …`), `unapplied` (with the parts each reaches), `unsettled`, `cluster_wide_unsettled`, `failing_not_settling` |
| `summary.merge_step_settle`, `summary.merge_step_shepherd_jobs` | the merge step's own reads |
| `summary.merge_step.lane_refusals` | `settle gate: …`, `F4 …`; in live mode also `settle gate at the merge call: …` and `F4 at the merge call: …; yielded-to-shepherd` |
| `records[].class` | `shepherd-ramp` for a ramp PR |
| Shepherd log | `stand-aside: not needed: the change lock shows no lane change in progress.`, `stand-aside: not needed: (read the change lock: held by … in phase taken …)`, or `STAND-ASIDE: this run merges nothing: <why> (story 551).`; from the fallback `automerge-fallback: STAND-ASIDE: #<n> …` and an `esc-shepherd` entry |
| Hand run | `settle gate: settled …`, `NOT settled …` or `not applicable …`, and `refused: settle gate: …` or `refused: F4: …` |

```bash
kubectl -n upgrade-agent get cm upgrade-lane-state -o jsonpath='{.data.records}' | jq '.[] | select(.lane=="LANE-A") | {pr, settle: .gates.settle | {applicable, settled, blockers}}'
kubectl -n upgrade-agent logs job/<latest upgrade-shepherd job> | grep -i 'stand-aside'
```

### Known limits of story 551

- **Workload rollouts (closed by story 755, first slice).** F2 reads T's own Deployments,
  StatefulSets and DaemonSets by inventory or Flux/Helm ownership. It requires observed
  generation and desired, updated and Ready counts (available too for Deployments and
  DaemonSets); StatefulSets also require matching current/update revisions. Missing lists
  or inventoried controllers block as unreadable. The same `controllerRollout` function is
  used by the verifier. Partitioned StatefulSets and OnDelete workloads wait until all
  desired replicas are updated. ReplicaSets are still not read; the gate cannot prove a
  Deployment pod's hash belongs to the controller's current template.
- **Unhealthy controllers also hold F2.** Replica counters cannot distinguish a rollout
  from a Deployment already in a crash loop. An unavailable controller keeps the gate
  closed, even if the candidate update might fix it; F2 does not treat a progress deadline
  or a lack of progress across ticks as permission to proceed. The Flux retry/failing split
  above applies to Flux objects, not these controller counters.
- **DaemonSets during node maintenance.** When a desired DaemonSet replica is unavailable
  because a node is NotReady or undergoing maintenance, that target waits until its
  desired/updated/Ready/available counts agree again. Cordoning alone need not reduce
  those counts. F2 has no maintenance exception or node-based reduction of the desired
  count; unrelated targets are unaffected.
- **Late merges.** A merge that lands after the lane's merge call is invisible to the
  gate. The verifier (stories 553 and 753) finds it with `otherChanges`.
- **Broken dependencies.** A Kustomization of T's chain that waits on a broken dependency
  is failing, not settling (R3). The baseline gate holds T for it if it is in scope; the
  settle gate does not hold other targets.
- **Unknown Jobs.** An unknown unfinished Job in `upgrade-agent` holds the lane (F4, fail
  closed) until it finishes.
- **A stale remediation claim (S5, not fixed).** F4 counts any claim in
  `upgrade-remediation-state` with `attempted` 1 and `result` none, not only the active
  triage Job's.
  - A crashed remediate leaves such a claim behind. While its regression persists, every
    triage run (:00 and :30) then holds the lane's ticks that overlap it, for about 17
    seconds each.
  - The claim carries no time or Job identity that ties it to a run: `triage.sh` writes
    `class`, `attempted`, `result`, `note`, and `first_seen`, which is when the signature
    was first seen. So the lane cannot tell a stale claim from a live one. It stays fail
    closed, and the hold is bounded.
  - What clears it: triage recording a result, a person editing the entry, or the entry
    aging out 24 hours after its `first_seen` (`STATE_TTL_HOURS`) on the next state write.
- **GitHub auto-merges are not covered by F4.** A merge queued earlier through GitHub
  auto-merge, by the shepherd or Renovate, lands whenever its checks pass, Job or no Job.
- **SIGKILL in the merge window.** A SIGKILL between the `merging` write and the merge
  call leaves the `merging` phase for its 4-hour lease, with no merge made. The shepherd
  stands aside for that time (S4).

## What step 2 records

- **`fingerprint`** names the change, not the commit. It is `sha256:` over each file
  section of the head commit's own diff, fetched by its SHA
  (`gh api -H 'Accept: application/vnd.github.diff' repos/<repo>/commits/<head>`), in
  path order: the header lines (`diff --git`, file modes,
  new, deleted or renamed, `---` and `+++`), then every added or removed line exactly as
  written. The `index` and similarity lines, hunk headers, context lines and the "No
  newline" marker are left out. A Renovate rebase onto a moved base therefore keeps the
  value, and any change to a path, a mode or an added or removed line changes it.
  - Only a PR with one commit has a fingerprint: `fingerprint_basis` is `commit-diff`.
    It is `multi-commit` for more commits, and `binary` or `unavailable` (value `null`)
    for a binary section or a failed read.
  - Because the diff is read by SHA, a push between the reads cannot pair one head with
    another head's patch.
  - Known limit: context is left out, so the same added and removed lines at another
    place in the same file give the same value. Any later use must still require green
    checks on the new head. A binary section, an
  empty diff or a failed read gives `null`, and `fingerprint_basis` then says `binary`
  or `unavailable`. The record also carries `commit_count` and `change_key` (the
  package, version and file identity that step 1 called `fingerprint`).
  - Evidence: on 2026-11-10 the rebases of #4477 (871dab84 to 41c67183) and #4607
    (d91793d3 to ea9bbac8) were byte-identical; the rebase of #4336 (c90af518 to
    da0449f2) changed one line. These three pairs are the fixture
    `scripts/upgrade-agent/fixtures/lane-rebase-pairs-20261110.json`.
  - Step 2 only records the value. Using it, for example to carry a vet decline across a
    rebase, needs a single Renovate commit and an equal fingerprint, and comes in a later
    step. Piece 1 reads no approval (saga 547, comment 6922), so it never carries one.
- **`cluster_effect_wait`** appears on a source PR for one of our own images whose
  digest pin Renovate auto-merges (`own_image_pin_wait` in `upgrade-rules.json`). The
  cluster changes only when Renovate's next hosted run opens the pin PR, and those runs
  follow pushes to main. On 2026-11-10 the upgrade-shepherd and upgrade-agent pins
  waited 55 minutes for the next push, so source to cluster took 87 minutes. Such a unit
  counts as verified only when the pin has merged, Flux applied it and the workload
  soaked on the new digest.
- **Exact pins.** Renovate's pip table prints `==0.36.2`. Step 1 could not compare
  that with a hold's `<2.0.0` and recorded a false hold on #4757 on every tick of the
  night. The classifier now reads an exact pin (`==`, `===`, `=`) and a leading `v` as
  the version it names. A range (`>=`, `^`, `~`, `~=`, `<`, `!=`) is left as written.
  It has no comparable version, so it still counts as held (fail closed). #4757 now
  reads as `BLOCKED` because its `validate` build fails, which is the real reason.

## PR records and the stalled-check retry (story 549)

Story 549 (<https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/549>)
is OP512 rollout step 3. The lane stays in dry-run: none of this is a merge. The code is
in `night-merge.mjs` (section "PR records and the stalled-check retry") and the tick's
PR-write phase in `run-night.mjs`. The settings are `night.pr_record` and `night.retry` in
`upgrade-rules.json`.

### The record on each PR

- **One comment per open Renovate PR**, written by the lane's own identity and edited in
  place. Its body starts with the line `<!-- upgrade-lane v1 -->`, then one line of plain
  text, then a fenced JSON block with schema `haynes.upgrade-lane/v1`. The JSON holds the
  tick's record from `upgrade-lane-state`, cut down to `night.pr_record.fields`: `schema`, `pr`, `head`, `fingerprint`, `lane`,
  `class`, `reason`, `rules`, `checks`, `backup`, `preapproval` (always `{}`), `schedule`,
  `last_attempt`, `retry`, `terminal` (story 593: see below) and `updated`. It leaves out `gates`, `findings`, `files` and
  everything else in the state.
- **The lane's identity** is the haynes-ops-bot GitHub App: REST `user.login`
  `haynes-ops-bot[bot]`, `user.type` `Bot`. The night CronJob mints its token from the same
  app as the shepherd (`upgrade-shepherd-bot-secret`).
- **Only the lane's own comment is the record.** A comment from any other author is never
  read as the record and never edited, even when its body starts with the marker. The tick
  lists such comments in `summary.pr_records.foreign_ignored`. Before it edits its own
  comment, the lane reads that comment again by id and checks the author and the marker.
- **Safe to publish.** The repository is public. Inside the JSON, `<`, `>`, `&`, `@` and
  the backtick are written as `\u` escapes, so the block cannot contain an HTML comment,
  a mention (which would also start `claude.yml`) or a code fence. A record with text
  shaped like a credential (a GitHub, Slack or AWS token, a private key, a JWT, a URL with
  a password, a bearer value or a `password=` assignment), a non-empty `preapproval`, or
  more than 60,000 bytes is not written. The tick lists it under `refused` with the
  reason. On 2026-11-12 the 14 records in `upgrade-lane-state` passed this check, and the
  largest was 2.2 KB.
- **No shepherd-vet marker and no `VERDICT:` line.** The record therefore does not change
  labels (the labeler reads only comments that start with a shepherd-vet marker). It also
  does not count as a vet in the shepherd's pre-filter or in the classifier.
- **The lane writes only when the content changed.** The comparison leaves out `updated`
  and `last_attempt.at`, which change on every tick. On the first night the lane creates
  one comment per open PR: 14 on 2026-11-12, plus one retry. After that, an unchanged tick
  makes no GitHub write, and a PR whose record changed (lane, class, checks, retry state,
  the merge-step verdict) costs one edit.
- **One identity, shared with the shepherd.** The lane and the shepherd write as the same
  bot. A record is never an input to a decision: the lane reads its own record only to decide
  whether to write it again. So a record the shepherd's LLM wrote could only be overwritten or
  demoted by the lane.
- **Live mode (story 556).** The advisory review of PR 4856 noted that in live mode some text
  in the merge step's refusals depends on the clock (lease seconds left, `now HH:MM`, the
  gates' age). The comparison leaves out only `last_attempt.at`, so the merge step's subject
  could be edited on every tick, about 20 a night. Dry-run does not write that text. Story 556
  should leave those values out of the comparison when it turns on the first live class.
- **Never two records.** The lane lists the PR's comments again just before it creates one.
  If it ever finds two or more of its own records, it keeps the oldest and edits each newer
  one into a one-line note without the marker that links to the record. It does not delete
  comments.
- **A failed write.** The tick reports a refused or failed write in `summary.pr_records.failed`.
  The reason comes from a fixed vocabulary: `refused by GitHub (HTTP 401|403)`, `rate limited
  by GitHub (HTTP 403|429)`, `not found (HTTP 404)`, `rejected by GitHub as invalid`, `GitHub
  server error (HTTP 5xx)`, `timed out or killed`, `network or client error (no HTTP
  status)`. The record, the ledger and the state never carry gh's or GitHub's own text, because
  a network error's last line can name the cluster's resolver. That text goes to the Job log
  only, in the lines `record write failed: …` and `retry write on #<n> failed: …`. The PR is
  not listed as current, and the tick makes no further GitHub write: the remaining PRs go to
  `not_attempted`.
- **A denial is a stop.** A 401, or a 403 that is not a rate limit, sets the durable `halt`
  in the ledger, as an identity mismatch does. The lane then makes no PR write until a person
  removes the halt (see [Kill switch](#kill-switch)). A rate limit, a 5xx, a timeout or a
  network error stops only that tick's writes, and the next tick tries again by the same
  route. There is no other route.
- **The pause before each write.** The PR-write phase reads `data.pause` before it starts,
  the retry reads it again before its write, and the record writer reads it just before each
  create, edit or demotion. A tick that finds nothing to write reads it once.
- **Identity check.** GitHub's reply to a create names the comment's author. If the author
  is not the configured identity, every later tick would add another comment the lane does
  not recognise as its own. So the tick sets `halt` in the ledger and makes no PR write
  until a person removes it (see [Kill switch](#kill-switch)).

### Vet markers count only from our bot

The shepherd's pre-filter (`prefilter_should_run` in `run-shepherd.sh`) skips the LLM for a
ramp PR whose current head already carries `<!-- shepherd-vet sha=<head> -->`. Before story
549 the pre-filter read comments through `gh pr view --json comments`, which is GraphQL,
and counted a marker from any author. Two facts about how the bot's identity is known:

- GraphQL reports the bot's comments as `haynes-ops-bot`, without the `[bot]` suffix.
  GitHub answers 404 for a user with that name, so anyone could register it.
- REST reports `haynes-ops-bot[bot]`, type `Bot`, id 298460192, `performed_via_github_app`
  `haynes-ops-bot`. A person cannot register a login with the `[bot]` suffix.

So the pre-filter now reads the comments over REST
(`gh api --paginate repos/<repo>/issues/<pr>/comments`). A marker counts only when the
comment's author is `${SHEPHERD_BOT_LOGIN}[bot]` with type `Bot` and the body starts with
the marker. All 64 vet markers on record (read 2026-11-12) meet that, so a genuine marker
behaves as before. The only other marker on record (PR 4827, by `github-actions[bot]`) is a Flux diff that quotes
one. If the comments cannot be read, no marker counts and the LLM runs. The classifier
already required `haynes-ops-bot[bot]` over REST (`trusted_vet_authors`).

### The retry of a stalled check

Renovate's PR body has one line ` - [ ] <!-- rebase-check -->If you want to rebase/retry
this PR, check this box`. When the box is ticked, Renovate rebases the branch, which gives
a new head and new checks. On 2026-11-09 Renovate acted within about 5 minutes, outside its
schedule (#4711, #4712).

**Which PR.** A PR whose record reads lane `BLOCKED`, class `check-failing`: a required or
expected check failed, and nothing else keeps it out of lane A. Lane B and excluded PRs are
never retried.

**The facts, read at the moment of the write** (Tom's ruling Q-548-04, facts not clocks):

- the newest run of the failing check on that head failed, and no check run on the head is
  queued or running and no commit status is pending;
- no workflow run for the head is queued, waiting, pending, requested or in progress. Such a
  run (a re-run waiting in a concurrency group, for example) has no check run yet, so the
  lane reads the head's check suites:
  - `gh api repos/<repo>/commits/<head>/check-suites`, which needs `checks:read`, a
    permission the token holds;
  - any `github-actions` suite that is not `completed`, or a list that cannot be read, stops
    the retry.

  The workflow-runs endpoint (`actions/runs?head_sha=`) would need `actions:read`, which the
  night token does not hold. Read live on 2026-11-12, head `6bd661d7` had 4 queued workflow
  runs, 4 queued `github-actions` suites and no check run. The suites of other apps
  (`claude`, `cursor`, `renovate`, `cloudflare-workers-and-pages`) stay `queued` on every
  head, so they are not judged;
- the box is in the body exactly once and is unticked;
- the PR is open, not a draft, based on main, opened by `renovate[bot]` (Bot, id 29139614)
  from a `renovate/` branch of this repository, and every commit is the Renovate app's
  (author `renovate[bot]`, committed by `web-flow`, signed);
- the head is the one the tick judged.

The story's first text said "failed at least 30 minutes ago". That clock is not used: the
facts above decide.

**Limits** (`night.retry`): once per head; at most 2 per PR in 7 days; at most 1 box write
per tick. The per-tick cap is a budget, not a wait, and it counts writes, not PRs tried:

- Eligible PRs are tried in PR order. If the facts at the write refuse one (a check stuck
  `QUEUED`, say), it reads `not-written` with the reason and the next eligible PR is tried.
- At most `max_preflights_per_tick` (3) PRs are read at the write per tick, so a long queue
  cannot spend the tick. The rest read `deferred`.

One retry per tick bounds how many happen at once, not how many in a night: up to about 20
a night in theory, one per tick. The per-head and per-PR limits bound the total.

**The write.** The lane checks the pause, reads the PR (REST, `gh pr view`, the REST
commits and the head's check suites) and checks the facts. It writes the ledger entry
(`intent`) to `upgrade-lane-state`. Then it reads the
pause and the PR again. If the tick is now paused, the head moved or the body changed, it
writes nothing this tick and the entry becomes `abandoned`, which does not count. Otherwise
it sends the body it read with the box's one character changed (`ghWrite` refuses any other
body edit), and the entry becomes `ticked`, or `write-failed` with the reason. Both count,
because GitHub may have applied a write that reported a failure. GitHub has no conditional
update for a PR body, so a Renovate edit in the milliseconds between the second read and
the write would be overwritten. Renovate rewrites its body on its next run.

**After the retry**, each tick reads the PR again:

| `retry.state` | When | Effect |
|---|---|---|
| `waiting-for-renovate` | the head has not moved and the box still reads ticked | none |
| `new-head-checks-running` | a new head, its checks not all finished | none |
| `resolved` | a new head whose expected checks passed | none; a later failure on a later head may get the second retry |
| `failed-again` | a new head with a failing check | the PR is blocked: class `check-failing-after-retry`, reason `failed again on <head> after one retry on <head> at <time>: <checks>` |
| `no-new-head` | Renovate cleared the box and pushed nothing, and the check still fails | blocked the same way |
| `budget-used` | 2 retries in the last 7 days | none; the failing check keeps it blocked |

**An interrupted write.** A Job killed between the `intent` write and the next ledger write
leaves the entry at `intent`. The next tick decides it from facts:

- the box ticked, or the head moved since the intent: the write was made. The entry becomes
  `ticked` and counts for the per-head limit, the 7-day budget and the second-failure rule;
- the box unticked at the same head: it was not made. The entry becomes `abandoned`, and the
  PR may be retried;
- anything else (the box absent, the same head): it stays `intent`, which counts (fail
  closed).

One case only a wait could decide, so the lane does not decide it: a ticked box that
Renovate never acts on reads `waiting-for-renovate` for as long as that lasts. No second
tick is made on that head, and the failing check keeps the PR blocked. A person reads the
state in the record.

**The ledger** is `data.retry_ledger` on `upgrade-lane-state`, written by its own field
manager `upgrade-night-ledger`. The tick's server-side apply under `upgrade-night`, and the
error record on a failed tick, therefore never remove it. It keeps entries for open PRs for
30 days. An unreadable ledger allows no retry and no PR write.

- **Proved writable first.** Before any GitHub write the tick writes the ledger once. If that
  write fails, the tick makes no GitHub write: a halt it might need to record would be lost,
  and without one a mismatched identity would add a comment on every tick.
- **Written at a version (F8).** Every ledger write carries the `resourceVersion` of the
  tick's last read or write of the ConfigMap as a precondition. If another Job (a hand-made
  Job overlapping a tick, say) wrote the state after this tick read it, this tick's first
  ledger write fails with a Conflict. It then makes no retry and no record write. A person
  changing `data.pause` mid-tick has the same effect.
- **Not proved against the API server.** The selftests check the precondition against a stub
  that enforces it. That the API server enforces `metadata.resourceVersion` on a server-side
  apply is taken from Kubernetes' behavior; it was not run against the cluster from a
  session, which cannot write ConfigMaps in `upgrade-agent`. If the server ignored it, an
  overlap would fall back to the last writer winning, and the 7-day budget could undercount
  by one.

### When the lane writes to GitHub

The PR-write phase runs after the merge step, and only when all of these hold:

- the tick runs with `--write-state`. The CronJob does. A local run writes nothing: it reads
  the facts at the write for the eligible PRs and logs `would create`, `would update` and
  `WOULD-TICK`;
- the token's recorded permissions include `pull_requests:write`;
- the ledger is readable, has no `halt`, and its proving write succeeds at the version the
  tick read;
- the pause, read again just before the phase, is not set. It is read again before each write.

GitHub's permission tables for installation tokens list all three endpoints the lane calls
under "Pull requests", write: `POST /repos/{owner}/{repo}/issues/{n}/comments`,
`PATCH /repos/{owner}/{repo}/issues/comments/{id}` and
`PATCH /repos/{owner}/{repo}/pulls/{n}`. The night token has `pull_requests:write` (story
752, ruling Q-548-02). The first night is the real proof.

### What a dry run really writes (OP1544)

Dry run means no merge. It does not mean no writes. With `--write-state`, which the
CronJob passes, a dry-run tick writes:

- in the cluster: ConfigMap `upgrade-lane-state` (the tick's keys, the retry ledger, the
  verifier's memory and the morning summary, each under its own field manager), the change
  lock `upgrade-change-lock` (taken and released), the history `upgrade-ledger` and its
  marker, and the morning summary's copy in `upgrade-orphan-report`;
- on GitHub, as `haynes-ops-bot[bot]`: the lane's record comment on each open Renovate PR
  (created, edited or demoted), record edits that mirror a terminal event on a PR that left
  the open list (story 593), and Renovate's retry box on at most `night.retry.per_tick` PRs.
  A ticked box makes Renovate rebase the PR, so its CI runs again.

A revert branch and PR are written only in live mode; a dry run reports `would revert`.
`summary.github_writes_by_kind` splits `summary.github_writes` into `records`, `retries`,
`mirrors` and `rollback`. Each counts write calls, a refused call included, and they add up
to the total. The merge call is not in the count; `summary.merge_step.merge_call` reports it.

### Reading it

Log lines of each tick (stderr):

```text
upgrade-night dryrun: PR records: 15 written (created #4349, ...; updated none; demoted none), 0 current
upgrade-night dryrun: retry: #4757 162b35d8 TICKED; eligible #4757, #4848; blocked after a retry none; waiting for Renovate none; ledger read
upgrade-night dryrun: terminal mirrors: 1 GitHub write(s); updated #4477; current 0
upgrade-night dryrun: GitHub writes this tick: 16 (no merge in dry-run; records 15, retries 0, mirrors 1, rollback 0)
```

The `terminal mirrors` line appears only on a tick that owes a mirror (OP1544). Before
OP1544 those writes showed only in the total.

```bash
kubectl -n upgrade-agent get cm upgrade-lane-state -o jsonpath='{.data.summary}' \
  | jq '{github_writes, pr_records, retry: (.retry | del(.by_state))}'
kubectl -n upgrade-agent get cm upgrade-lane-state -o jsonpath='{.data.records}' \
  | jq '.[] | {pr, class, retry: (.retry | {state, why, count_7d})}'
kubectl -n upgrade-agent get cm upgrade-lane-state -o jsonpath='{.data.retry_ledger}' | jq .
```

`summary.pr_records` lists the PRs whose record was `created`, `updated` or already
`current` this tick. A PR in any of the three carries a record that matches this tick's
record, except for `updated` and `last_attempt.at`. The other lists are `refused`, `failed`,
`not_attempted`, `demoted` and `foreign_ignored`, and `why_not` says why nothing was written.
`summary.retry` holds `eligible`, `selected`, `attempts` (outcome and reason for each) and
`by_state`.

## The history of every attempt (story 593)

Story 593 (<https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/593>)
adds the history piece 1 remembers: ConfigMap `upgrade-agent/upgrade-ledger`, and beside it
`upgrade-agent/upgrade-ledger-marker`. Both are runtime state, like `upgrade-lane-state`, and
Flux does not manage them. The code is `upgrade-history.mjs`, and the settings are
`night.history` in `upgrade-rules.json`. The records follow the format in
`.agents/reference/upgrade-records.md`.

**What this does, and what it does not.** The history *remembers*: every attempt, and the
item states that outlive it, such as `reverted` (never merge this version again). Nothing
reads it before a merge yet. Refusing a remembered version before a merge is the work of
stories 753 and 556.

### What a tick writes

The phase runs once per tick, after the merge step, when the change lock is already
released. `run-night.mjs` loads the module inside the guarded step, so a module that does
not load is an ERROR line and the rest of the tick runs. Each event is a
`haynes.upgrade-event/v1` record, built and checked by `record-format.mjs`. A tick writes
each of these events once:

| Event | When |
|---|---|
| `observed` | An open Renovate PR's item is seen for the first time, or its state (`needed`, `held`, `blocked`), lane or class changed. |
| `closed` | The PR closed without a merge, by whoever GitHub says closed it: the shepherd as `shepherd`, a bot the lane does not know as `unknown` with its login. Also when Renovate replaced the item with a newer version on the same PR, whether the lane saw the newer version open or only at the merge (actor `renovate`). |
| `merged` | Someone other than the lane merged it: Renovate's auto-merge, the shepherd, a session, a person, or `unknown` (another bot, its login kept). It goes on the item that was merged. A merge of a version the history remembers as `reverted` is recorded too (`merged`, from `reverted`; the lane is never an actor on that edge). When Renovate moved the PR to a newer version before it merged, the old item closes and the merge goes on the new one. A PR the lane never saw open is recorded with `recorded_by: backfill`. |
| `revert-merged` | A merged PR titled `Revert "<title>"` whose body names (`Reverts #N`) a PR of exactly that title that the history holds as merged, merged by a session or a person. |

In live mode the merge step's verdict also becomes events, through `eventsFromMergeStep()`.
A refusal at the same head for the same reasons as the item's last refusal is recorded
only once.

**Nothing is written for:**

- an unchanged item, or a rebase (a new head is the same item);
- a record whose facts were not read (`facts-incomplete`), which names no item and does not
  move an item to another PR (see below);
- a fact the tick could not read, such as who closed a PR, who merged it, or its merge
  commit. The next tick reads it again; the lane is never recorded as the closer.

**Two PRs, one item.** When two open PRs carry the same item (the same package and
version), the lowest PR speaks for it. A transient `facts-incomplete` on that PR does not
hand the item to the other one.

**Every item is named by the lane's own route.** That is the PR's package table, labels,
title and files, read the way `gatherFacts` and `classify` read them, through
`fromLaneRecord()`. A backfilled item is therefore the same item the lane computes for the
same update while it is open.
- When a PR's body cannot be read, or gives no package table (edited to empty, say), the
  item is named from its title instead and marked `basis: "title"` in `data.items`.
  `summary.history.total.title_items` counts these items. A title-named item is never
  taken as a move to a newer version.
- On the 2026-11-09 queue, all 30 real PRs get the same id by both routes
  (`lane-history-selftest.mjs`).

### The ConfigMaps

| Object and key | Holds |
|---|---|
| `upgrade-ledger` `data.events` | One event per line, oldest first. Each line is the format's event without the constant `schema` key, without `id` (that is `eventId()` over item, type, time and attempt) and without a null `actor.login`. `unpack()` restores all three. |
| `upgrade-ledger` `data.items` | For each item, what the events cannot say: `name`, `from`, `to`, `type` (update type), `pr` and, for an item named from a title, `basis`. Also `base`, the item's state when its earlier events rotated out, and `mirrored`, the terminal event its PR record now carries. |
| `upgrade-ledger` `data.meta` | `schema` `haynes.upgrade-ledger/v1`; the backfill marker (`backfill.at`, `window`, `query`, `events`, `compare`); the last rotation; `mirror_halt`; `catch_up_mismatch` (a catch-up disagreement waiting for the next tick); and `tried` (`fate`, `mirror`: when each PR still waiting was last tried, for the fair order). |
| `upgrade-ledger-marker` `data.marker` | `schema` `haynes.upgrade-ledger-marker/v1`, `created_at` and `backfilled_at`: that a history exists. |

**Rotation.** `night.history.max_bytes` caps the bytes of `upgrade-ledger`'s data, which is
what the API server limits to 1 MiB. It is set to 768 KiB, the same budget the lane state
keeps. When the cap is reached, the oldest events go first, and an item whose events
rotated out keeps its state in `items[id].base`:

- `reverted` stays `reverted`;
- an open item keeps its place, and so does an item whose attempt still owes work. That
  includes a `merged_unverified` the lane merged, whose verification is owed (story 553);
- an item that is `closed` or `done`, or `merged_unverified` after someone else merged it,
  is forgotten once no event of it is left.

**Room for the pilot (OP1575).** Rotation stops as soon as the data is under `max_bytes`, so
next to nothing is free after it. The live pilot must add its reservation (`meta.pilot` and
the item's `pilot` proof) before the tick's own rotation. `night.history.reserve_bytes`
(32 KiB) is room above `max_bytes` for that write. The reservation may bring the data up to
`max_bytes + reserve_bytes` (800 KiB); the next rotation, normally in the same tick, brings it
back under `max_bytes`. So the reserve costs no history. A reservation with every name at its
Kubernetes, image or file-name limit takes under 4 KiB. `reserve_bytes` must be 8192 to
131072, and the sum at most 917,504 bytes; with any other value `night.history` is invalid,
the history is not written and the pilot is refused. If the reserve is full too, live refuses
with `the pilot proof cannot be recorded in history`.

**A merge of a remembered version.** If GitHub shows a merge of a version the history
holds as `reverted`, it is recorded as an event (`merged`, from `reverted`, by whoever
merged it; the lane is never an actor on that edge), and the tick that sees it logs
`ERROR upgrade-night <mode>: HISTORY NEEDS A PERSON: … MERGED WHILE REMEMBERED: #<pr>
(reverted)`. An item that was ever reverted is never forgotten by rotation.

**Where an update lands is part of the item.** The format's item id has the place in it:
the sorted paths the update changes, a fact of the pull request alone. It is not the lane's
targets: a tuning of the lane's rules would otherwise re-key open items. Two PRs for the
same package and version in different files are two items. When a PR's files change while
it is open (Renovate rebased PR 4873 from two traefik apps to one after the other half
merged as PR 4876), the old item closes as replaced and the new one is observed.

**A file list GitHub cut off.** GitHub lists at most 100 files for a pull request (the
`files` field gh reads). The lane's `gatherFacts` already ends a shorter list than
`changedFiles` with `<file list truncated>`. The history's own reads ask for `changedFiles`
and add the same marker, so the lane and the backfill build the same id from the same cut
list. Such an item is marked `files_cut: true` in `data.items` and counted in
`summary.history.total.cut_file_items` and the log line. On 2026-11-13 none of the 301
Renovate PRs merged in 30 days, and none of the 17 open ones, had more than 100 files (the
largest had 14).
`rememberedReverted(historyItems(doc), name, version)` returns every item for that package
and version, whatever its files, that a revert touches or touched. Each comes with `why`:
`failed`, `reverting`, `reverted_unverified` (where every revert the history records today
stays), `reverted`, or `ever-reverted` (merged again after its revert). Nothing decides a
merge with it yet (stories 753 and 556).

**Free text is guarded and bounded before it is stored.** Every free-text field of an event
(`reason`, `merge_call`, `revert_branch`, `flux_revision`, `url`, the refusal lines,
`evidence.checks`, `actor.login`) and each item's name passes the PR record's secret shapes
(`secretShape()` in `night-merge.mjs`). A hit is replaced by a fixed placeholder, and the
tick logs `REDACTED <field> of <item> (shaped like …)` at ERROR level: the field, never the
text. The item's own package versions are exempt from the private-address shapes only
(PR 4757's `==10.3.2.106` reads like 10.x.x.x); the PR record uses the same exemption. Then
`fit()` cuts the event to the format's bounds with a visible mark (`…`, `… (+N more)`). A
patterned field is never cut: validation refuses it instead.

**Size** (measured in `lane-history-selftest.mjs`):

- A stored line is about 440 bytes: 489 for an `observed` with a 160-character reason, 438
  for a `merged`. An item's description adds about 130 bytes more.
- With 5,000 merges of distinct items, the cap holds 1,370 of them (784,944 of 786,432
  bytes).
- The rate on 2026-11-12: 303 Renovate merges and 61 closures in 30 days, about 12 items a
  day at one or two events each, plus the state changes of the 14 open PRs (not measured
  yet). At about 20 events a day the cap holds about 75 days; at 17 a day, about 90.

### The writes

- **The history.** A server-side apply under field manager `upgrade-night-history`, always
  with the `metadata.resourceVersion` the tick read. The API server answers 409 Conflict
  when another writer changed the object since:
  - `Store.Update` in kubernetes `staging/src/k8s.io/apiserver/pkg/registry/generic/registry/store.go`
    compares the applied object's resourceVersion with the stored one.
  - The apply patcher (`endpoints/handlers/patch.go`, `applyPatcher`) merges the applied
    configuration, resourceVersion included, over the live object first.
- **The first write.** When the object is missing, the tick creates it empty under
  `upgrade-night-history-init`. A create through apply wipes the resourceVersion, so a
  version on it guards nothing, and an apply also succeeds on an object that already
  exists. So the tick reads what the create returned: if it already holds events, another
  first writer got there first, and this tick writes nothing (a conflict). Otherwise the
  tick writes at the version the create returned.
- **Reading them.** The tick reads the marker first, then the history. A first writer
  writes the history and then the marker, so this order cannot read a marker without its
  history.
- **The marker.** After the history it vouches for, the tick writes the marker under
  `upgrade-night-history-marker`: once at the first write, and again when the backfill
  completes. It is its own ConfigMap, so it never moves the resourceVersion of
  `upgrade-lane-state`, which story 549's retry ledger writes depend on.
- **A conflict or a failure** writes nothing. The log line reads
  `ERROR upgrade-night <mode>: HISTORY NOT WRITTEN: …`, and kubectl's own text goes to the
  Job log only. `summary.history.write` says `conflict` or `failed`. The next tick derives
  the same events again; event ids are deterministic, so a duplicate line is dropped on
  read.
- **Stuck.** A history the tick cannot read (a line that is not a valid event), a history
  that does not replay, an invalid `night.history`, or a history over the cap with
  remembered items alone, is never overwritten. Each one reads
  `HISTORY NOT WRITTEN: STUCK: …` at ERROR level on every tick, with `summary.history.write`
  `stuck`.
- **No effect on the rest of the tick.** None of this changes a merge verdict or the lock,
  and the state write still happens.

### The history was lost

If `upgrade-ledger-marker` says a history exists but `upgrade-ledger` is absent or has no
data (deleted, or emptied by hand), the tick writes nothing and logs on every tick:

```text
ERROR upgrade-night dryrun: HISTORY NOT WRITTEN: STUCK: …; the history was lost: upgrade-ledger-marker says a history exists (created …, backfilled …), but upgrade-ledger is absent. Nothing is written until a person restores upgrade-ledger or deletes upgrade-ledger-marker …
```

`summary.history.lost` carries the marker. A person does one of two things:

- **Restore the history** from a copy, for example a saved `kubectl get cm upgrade-ledger
  -o yaml` with `resourceVersion`, `uid` and `managedFields` removed, applied under the
  history's own field manager:
  `kubectl apply --server-side --field-manager=upgrade-night-history -f <file>`.
  A session cannot write ConfigMaps in `upgrade-agent`, so this is the owner's to do.
- **Accept the loss and start again:** `kubectl -n upgrade-agent delete cm
  upgrade-ledger-marker`. The next tick starts a new history and backfills 30 days again.
  The remembered `reverted` items are gone for good.

### The backfill and the catch-up

- **What is read.** With no backfill marker in `meta`, the tick lists the merged pull
  requests of the last `backfill_days` (30) that become items: Renovate's (`gh pr list
  --state merged --search "author:app/renovate merged:<since>..<until>"`, with body, labels
  and files). It also lists the revert candidates (`"Revert in:title merged:…"`, any author).
- **Split lists.** A list that reaches GitHub's search limit (`max_search_results`, 1,000)
  is split in halves, at most 6 times. A list still at the limit is refused, never taken as
  complete. On 2026-11-12 the 30 days held 303 Renovate PRs; all authors together held 845,
  and the 1,000 limit would have cut a busier month.
- **What is recorded.** Each merged Renovate PR becomes an item in `merged_unverified`,
  with its `merged` event (actor, time, merge commit, labels in the reason), shaped like
  the format's fixture `seq-backfill-renovate-automerge.json`. Only Renovate's PRs become
  items; the others are not update items (accepted, comment 7383 on story 593).
- **The count comparison** goes to `meta.backfill.compare` and to
  `summary.history.backfill`. It compares two numbers: `github_count`, GitHub's own search
  `total_count` for the same query and window, read separately from the list, against
  `history_count`, the Renovate PRs of that window that the history holds. It also gives
  `listed`, `recorded`, `shared_item`, `missing`, `reverts` and `match`.
  - `match` is true only when GitHub's count equals both the list and what the history
    holds, and none is missing.
  - It is null, never true, when GitHub's count could not be read. The comparison is then
    still owed: each later tick reads GitHub's count for the backfill's window again (one
    search, the backfill is not re-run) until a count has been read. A mismatch is an
    ERROR line on every tick until a later count matches. To re-run the backfill instead,
    remove `meta.backfill` (the events are kept, and their ids make it idempotent).
  - `shared_item` is a PR whose package and version another PR in the window already
    carried: the format holds one item per package and version.
- **Read-only run on 2026-11-12 17:33Z** (`run-night.mjs` without `--write-state`): GitHub
  counted 303 merged Renovate PRs in the 30 days, 303 were listed, and the history would
  hold 303 (298 on their own item, 5 through another PR's item), with none missing. Its
  first tick would write 311 events (13 observed, 298 merged) in 182,804 bytes, with no item
  named from a title. The history step took 16.6 seconds.
- **The catch-up.** Each later tick reads the merges since the newest one the history
  holds, less `catch_up_margin_hours` (24, for GitHub's search index). It records the PRs
  it does not hold yet, and compares that window the same way in
  `summary.history.catch_up`. The list and the count are read seconds apart for a window
  that ends at the tick's start, so GitHub's search index can put a merge just before the
  tick in one and not the other. A first disagreement is therefore an info line and a
  summary field (`meta.catch_up_mismatch`). It becomes an ERROR when the next tick
  disagrees again (`catch_up.repeated`). No wait is added.
- **The budget.** Per tick, at most `max_pr_reads_per_tick` (30) per-PR reads: a PR's fate,
  who closed it, a revert's body, a reverted PR's title, a record to mirror. No read starts
  once the tick has run `time_budget_seconds` (300; the Job's deadline is 600). What is left
  carries over to the next tick, and the backfill marker waits until nothing is left.
- **The fair order.** A PR that stays unread is tried again on later ticks in the order of
  when it was last tried, the least recent first (`meta.tried.fate`), so one stuck PR
  cannot hold a read on every tick. The terminal mirrors use the same order
  (`meta.tried.mirror`).

### Terminal events on the PR record

- **The field.** When a PR leaves the open list with a terminal event (`merged`, `closed`),
  the lane's own record on that PR gains `terminal: { type, at, state, by, item, event,
  merge_commit }`. `terminal` is one of `night.pr_record.fields`, goes through the publish
  check, and is mapped in `lane-v1-to-item-v1.json`.
- **Owed on facts, not on a clock.** A terminal recorded by the lane stays owed until the
  history marks it mirrored (`items[id].mirrored`): its record carries it, or the PR has no
  lane record. Backfilled merges are never owed, because the lane did not watch those PRs.
- **When the mirrors are written.** After the open-PR records, at most
  `max_mirrors_per_tick` (10) per tick, in the fair order, and only when the PR-write phase
  can write: no comment is read otherwise. A record that is refused or cannot be parsed
  stays owed and takes its turn, so it cannot starve the others. The edit happens only when the content changes, and a PR with
  no lane record gets no new comment (`summary.history.mirrors.no_record`).
- **Their own stop.** A failure on a mirror stops only the mirrors. A denial halts only the
  mirrors: it is kept in `meta.mirror_halt`, whose text names that key, and logged as
  `ERROR … TERMINAL MIRRORS HALTED`. The open-PR records go on. To clear it, after fixing the cause:

  ```bash
  kubectl -n upgrade-agent get cm upgrade-ledger -o json \
    | jq '.data.meta |= (fromjson | del(.mirror_halt) | tojson) | del(.metadata.managedFields, .metadata.uid, .metadata.creationTimestamp)' \
    | kubectl apply --server-side --field-manager=upgrade-night-history -f -
  ```

  The resourceVersion in that object makes the apply fail if a tick wrote in between; run
  it again.
- **No edit storm.** On an open PR `terminal` is null, and a null compares equal to a record
  written before the field existed, so the change edits no current record.

### Reading it

```bash
kubectl -n upgrade-agent get cm upgrade-lane-state -o jsonpath='{.data.summary}' | jq .history
kubectl -n upgrade-agent get cm upgrade-ledger -o jsonpath='{.data.meta}' | jq '{backfill: .backfill.compare, catch_up_mismatch, mirror_halt}'
kubectl -n upgrade-agent get cm upgrade-ledger -o jsonpath='{.data.events}' | jq -c 'select(.type != "merged" or .recorded_by != "backfill")'
kubectl -n upgrade-agent get cm upgrade-ledger -o jsonpath='{.data.items}' | jq 'to_entries[] | select(.value.base.state == "reverted" or .value.basis == "title")'
kubectl -n upgrade-agent get cm upgrade-ledger-marker -o jsonpath='{.data.marker}' | jq .
```

Log line of each tick (stderr):

```text
upgrade-night dryrun: history: WRITTEN: 311 new events (observed 13, merged 298); backfill this tick: 298 merged events, GitHub counts 303 merged Renovate PRs, listed 303, the history holds 303 (5 through another PR's item), missing none; holds 311 events, 311 items (0 named from a title), 182804 of 786432 bytes; 16605 ms
```

**Known limits.**

- **The lane and the shepherd share one identity.** In dry-run a merge by
  `haynes-ops-bot` is the shepherd's, because the lane merges nothing. In live mode, if the
  history write fails on the tick that merged, the next tick finds the PR merged by
  `haynes-ops-bot` and would record it as the shepherd's. The lane's own merges are told
  apart by the change lock's last holder, which story 556 builds before the first live
  class.
- **A deferred revert.** A revert left unread by the budget is read on a later tick only
  while its merge time is inside the catch-up window. During the backfill, that is the whole
  window, because the marker waits.
- **The scripts ConfigMap grows.** `upgrade-shepherd-scripts` now holds about 516 KB of its
  1 MiB, with the lane's copy of the record format and the history module.

## The verifier (story 553)

Story 553 (<https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/553>)
builds the read-only verifier: acceptance lines 1 to 3. The revert, the drill and "never merge
this version again" are story 753; story 755 adds the app health check through Gatus samples in Prometheus. The code
is `night-verify.mjs`, and the settings are `night.verify` in `upgrade-rules.json`.

**The principle** (the review of PR 4880): "failed, the update's own regression" needs
positive evidence that the update did it. Where the evidence is only absence, or points
elsewhere, the verdict is `not-yet` or `cannot-tell`. It is shown every morning with what it
waits for and since when, and it is never silently open for ever: once it stays open on
`needs_person_after_nights` (2) of the lane's nights and `needs_person_min_ticks` (8) of its
ticks it reads `NEEDS A PERSON`. A practice item that gets this far is given up: it keeps its
last facts, is not judged again, and no longer holds the commit-range read open. The lane's
own merge is never given up.

**Given up without asking anybody (OP1631).** A practice item reads `COULD NOT BE CHECKED`
instead when only the proof is missing: no container of the target is the package, or the history
of its pins file could not be read, and every other fact passed or waits only for that one. Its
record has `unchecked: true` and `needs_person: false`, and the morning message lists it under its
own heading. Anything else keeps `NEEDS A PERSON`: a failure, a sign of trouble in the target (a
crash, an alert), a pin that never came, a failed build, an unreadable cluster. One read that fails
on the last tick does not hide those: only the proof must have been missing on half of
`needs_person_min_ticks` (4) ticks in a row (`blind` in the record), and a failed build stays known
until a run is read again or a pin is merged, which carries a later build.

**What is known to have failed is named.** A practice item that is given up has `known` in its record:
`build failed`, or the class of a failure that was not charged because other apps failed too. The table
and the morning message name it. A failed build is named also when the last reads do not show it.

**When it runs.** Once per tick, after the merge step and before the history, inside a
guarded step: a verifier that fails or does not load is an ERROR line and
`summary.verify.error`, and the rest of the tick runs. See [Kill switch](#kill-switch)
for verification under pause.

**What it judges.** Every update the history (`upgrade-ledger`) holds in `merged_unverified`
or `awaiting_pin`:

- the lane's own merges (the history's `merged` event by actor `lane`), always;
- in practice, merges by anyone else (Renovate's auto-merges, the shepherd, a person) made at
  or after the verifier was installed. "Installed" is a fact in git: the committer date of the
  first commit on main that added `night-verify.mjs`. The tick reads it once and keeps it in
  `data.verify.since`; a lost memory reads it again. The 30-day backfill is older, so it is
  never practised on. If the install time cannot be read, nothing is practised that tick.

**The update's containers.** A crash, a restart or a container error is charged to the update
only in the update's containers: those whose image is a package of the update (init
containers and native sidecars included), or, for a chart update, every container of the
workloads its HelmRelease renders. The same in another container is `cannot-tell`, and the
container is named.

**Workloads an operator made (OP1631).** They are in no inventory. A Deployment, StatefulSet or
DaemonSet counts to the target when its controller owner (`ownerReferences`, `controller: true`)
is an object in the target's inventories: same API group, kind and name, and the same namespace
unless the owner has none. Names are never guessed, and only one level is followed. Read on
2026-12-31, one level is all there is: Dragonfly, Prometheus, Alertmanager, Rook's Ceph daemons,
the Ceph CSI drivers and the Intel GPU plugin. Four rules differ for them:

- An operator acts after Flux has applied its object, and moves the pods one by one. So where only
  its containers run another version, `wrong-image` needs two reads with the same number of wrong
  ones; progress starts the wait again.
- With `OnDelete` (Dragonfly) Kubernetes never moves `currentRevision`, because the operator deletes
  the pods. `updatedReplicas`, Ready and one template in all pods prove that rollout.
- A new `generation` alone is no new rollout. Rook writes its mon Deployments again every few
  minutes without a change (generation 5848 on 2026-12-31). If that counted, `app-check` would
  never find a sample younger than the rollout. A new pod does count.
- Unreadable controller lists make the target `cannot-tell`, because a workload may be missing.

The pilot does not use this rule. CNPG's pods have no StatefulSet and are still not found.

### The facts

Each fact has its own result: `pass`, `fail`, `waiting`, `unreadable` or `not-applicable`.
"Two reads" means the same condition on two reads at least `min_stable_seconds` (600) apart
on the tick's own clock; on the first read the fact waits and says since when. The pilot is
stricter: where the table says "two reads (pilot: one)", one read fails it.

| Fact | What is read | Fails when | Unreadable when |
|---|---|---|---|
| `source` | GitRepository `flux-system/haynes-ops` `status.artifact.revision` contains the merge commit (position on main from the tick's one commit-range read, else a GitHub compare) | (waits) | the revision or the compare cannot be read |
| `applied` | the target's own Kustomizations (`settleScope`: those whose `spec.path` is the target or below) have a `lastAppliedRevision` that contains the merge and are settled; the `dependsOn` chain and the Kustomizations that apply the target are settled (`fluxStates`, story 551) | on two reads: `not-applied` (attempted the merge and failing; not when that failure is proved older than the merge, [below](#not-charged-to-an-update-op1600)), `not-ready` (applied it and failing) | no Kustomization applies the target; one is suspended; it waits on a failing dependency; a chain Kustomization or an applier is failing (not charged to the update) |
| `helmreleases` | the HelmReleases in those inventories (and with their Flux labels) are settled and their last release is `deployed` | `not-applied`: failing, or its last release failed, on two reads | a HelmRelease is missing or suspended |
| `pods` | in pods made at or after the merge, the update's containers (init containers included) | on two reads (pilot: one): `crash-loop`; `image-pull`. On two reads, the pilot too: `not-ready`: CreateContainerConfigError, CreateContainerError or RunContainerError | pods unreadable; the same in another container; a Pending pod (with the scheduler's reason) |
| `alerts` | Prometheus `/api/v1/alerts`, critical and firing, traced by R5's `alertSubject`; new means `activeAt` at or after the merge; Prometheus's start from `/api/v1/status/runtimeinfo` | `critical-alert`, on two reads (pilot: one): a new alert whose subject belongs to the target (pilot: or its chain) | Prometheus or its start unreadable; a new alert within `prometheus_restart_slack_seconds` (300) of a Prometheus restart after the merge (a rule with no `for:` restarts its clock); a new alert in a target namespace that cannot be traced, or names no workload; for a cluster-wide target, a new alert with no namespace |
| `image` | each package: the update's containers run the new version (digest or tag decided by the update type the history recorded, never by the characters); else a CronJob template names it; else the HelmRelease whose last release is that chart; else the HelmReleases of its GitHub runner sets ([below](#not-charged-to-an-update-op1600)) | `wrong-image`: another version with nothing rolling (on two reads when only containers an operator made run it); a CronJob template naming another version; a HelmRelease settled on another chart while its chart source is settled; none of them when a later merge on main is proved to have put that version there (then `not-applicable`, below); `not-applied`: the chart source failing on two reads | no container, CronJob or chart of the target is the package; a version cannot be read (in a pod or a CronJob template) |
| `exercised` | a CronJob whose template names the update: the newest finished Job from the new template made since the merge (a newer one still running does not hide it) | `job-failed`, on two reads (pilot: one): that Job failed, the last finished old-template Job did not fail too, and the last kept run created before the merge is from the old template, completed by the merge, matches `status.lastSuccessfulTime`, and has no later scheduled run before the merge (schedule and time zone read with `nextCron`); `lastScheduleTime` must not name a later pre-merge run | Jobs unreadable; the CronJob suspended; the last old-template Job failed too; the last pre-merge run is missing, unfinished at the merge, or lacks the timestamp and schedule evidence. The detail names the last kept success and its completion time, plus `lastSuccessfulTime` (or their absence). None yet waits for the first run, with its schedule, last run and next run |
| `rollout` | each inventoried Deployment, StatefulSet and DaemonSet, and those an operator made for the target: controller generation observed; desired replicas updated and Ready (available too for Deployments and DaemonSets; StatefulSet revisions match); that many pods by owner, of one template, none terminating, all Ready. Zero desired replicas are distinguishable from replicas not yet created | (waits for incomplete generation/counts or pods) | the controller list, controller object, generation, desired count or pods cannot be read |
| `app-check` | every matching Gatus series for each endpoint, mapped by the target's inventoried `<APP>-gatus-ep` ConfigMap (and `night.verify.gatus_endpoints`, OP1601) and exact live `group`, `name`, `key` labels; raw `gatus_results_endpoint_success` samples from Prometheus after observed rollout completion | `not-ready`: a series that fails after rollout on two reads, while every sample of that same series in the window before the update passed, with every series readable (the pilot: one read, against the last sample before the merge); the existing other-change rule still governs own-regression and the revert decision | unreadable or partly unparseable inventory, failed read, missing or duplicate series identity, no sample newer than observed rollout completion, stale sample, a series that existed before the update and is gone, a failure of a check that also failed before the update, or a check that proves nothing (`other`, below) failing or missing; only a completely parsed inventory with no `-gatus-ep` ConfigMap, or whose only endpoints are switched off or prove nothing, is `not-applicable` |
| `stable` | two reads (below) | on two failing reads (pilot: one): `restart-growth` or `not-ready` of an update's container on a node that did not reboot. At once: `churn` | pods or nodes unreadable; the same in another container; a pod on a node that is not Ready |
| `pin` | own images only (below) | never: before the pin has merged nothing of the update runs, so the item stays awaiting | the history of a pins file, what a commit on it set, or when a pin candidate was made cannot be read |

`workloads` appears as an extra unreadable fact when an inventory cannot be read. Facts
are read in order: until `source` passes, the rest wait; `image`, `exercised`, `rollout` and
`app-check` and `stable` wait until `applied` passes and the HelmReleases are settled.

#### Not charged to an update (OP1600)

Three answers were wrong in the night of 2026-12-30. Each now has its own proof. Without the
proof the stricter answer above stands.

- **A failure older than the merge.** A Kustomization that attempted the merge and did not
  apply it is listed in the detail (`failing since before the merge: …`) and not charged when
  both of these hold. (1) The newest entry of its `status.history` is this failed health
  check, at the attempted revision, began before the merge, and has no other result after it.
  Flux keeps one entry per digest of the built manifests and result, so the update changed
  nothing that this Kustomization applies. (2) The Ready message names only Jobs, and each has
  been `Failed` since before the merge. The Ready condition's own `lastTransitionTime` proves
  nothing: Flux rewrites it on every retry. A recovery compares with the first merge, not with
  the revert. The other facts of the update are read as usual. When the same proof stands but is
  not complete, `applied` is unreadable, so `cannot-tell` and never a revert: the Jobs could not
  be read, or the health check reads more than the named Jobs (`spec.wait: true`, or another
  `spec.healthChecks` entry). Flux stops at the first `Failed` object and names no other one, so
  something that the update broke could hide behind the old Job.
- **Replaced by a later merge.** Only when `image` would say `wrong-image`, the verifier reads
  the update's own patch and the commits on main that changed those files after its merge, up to
  the revision Flux has. The proof needs every file in which the update set its version. When
  later commits take that version out, and the newest that sets either version sets exactly the
  one in place (tag and digest), that place was replaced. The detail names the version, the
  commit and the PR; for a new digest on the same tag it gives the short digest, and for one of
  our own images `a newer build`. The update closes at once only when nothing runs it any more.
  A container, CronJob, chart release or runner set that still runs it is judged to the end
  (`N place(s) still run it`). No proof, so `wrong-image`: main names the update in more places
  than run it (one was moved by hand); the version in place is the one from before the update,
  by the history or by the lines the update's own patch took out (someone took it back, or it
  never left); a later commit puts the update back; a later `tag:` or `version:` line whose image
  its patch does not show; a line of a YAML file under `kubernetes/` that sets the update's
  version in another form (`newTag:`, a flow map); a patch GitHub does not give; more than 10
  such files, or 10 such commits on one file. A recovery is never asked.
- **GitHub runners.** Runner pods exist only while a job runs. For a target with no
  Deployment, StatefulSet, DaemonSet or CronJob, `image` reads the HelmReleases whose
  inventory holds an `AutoscalingRunnerSet`: the version their values name for the runner
  pods, when exactly those values were released (`configDigest`) and no `valuesFrom` or
  post-renderer can change them. Another version there, or a runner pod of the new version
  that cannot start, is `cannot-tell`. An app with a workload never takes this path.

**App check (story 755).** The fact is named `app-check`: `pass`, `fail`,
`not-applicable` (said in words), or `unreadable` with “cannot tell”; while rollout or
image is still waiting, it waits too. A stateless app with a mapped endpoint of its own (one
that is switched on and tests the app, below) cannot be verified without a passing sample. This is an endpoint check, not a stateful app
hook or restore proof (stories 555 and 560).

The reader sends an **instant query with a raw range selector**,
`gatus_results_endpoint_success[300s]`, at an explicit evaluation time. Its matrix
`values[][0]` carries stored sample times. An instant-vector `value[0]`, or a range
query's evaluation steps, would give query times and is never accepted as proof.
`night.verify.gatus_sample_max_age_seconds` defaults to 300, validated as an integer
from 60 to 1800. The newest sample for each exact endpoint must be within that age
and strictly newer than the first tick that observed this rollout complete. The
completion observation is kept with a hash of controller identity/generation/counts
and pod identity/revision; a changed rollout resets it. The first observation usually
has no newer sample and is `cannot-tell`; the next tick can supply it, without a sleep.
The samples from before the update are queried just before the merge (or digest pin),
under the same age bound: one more read for each update with a check. They answer two
questions. A series that existed then and is gone now is `cannot-tell`, also when another
check of the app passes. And a failure counts only when **every** sample of that window
passed: a check already failing, flapping, missing or unreadable before the update cannot
blame that update or request its revert.

A failure must also be read on two ticks at least `min_stable_seconds` (600) apart. The first
read is `not-yet`. A pass, an unreadable read, or more than 2 hours without a read (the next
night) starts the count again. The pilot keeps the older rule: one failed read, against the
last sample before the merge.

A failure with a passing baseline still needs no other change reaching the scope under
the existing attribution rule. A passing sample can verify despite unrelated changes.

The lane reaches Prometheus on its existing port 9090 permission; it reads neither
Gatus itself nor an app namespace's ConfigMap. Endpoint names come from the shared
component's actual inventory resource, rather than guessing from a workload or
HelmRelease name. Live labels checked on 2026-11-18 use `name=APP`, `group=internal`
(guarded) or `external`, and `key=group_APP`. Distinct matching series, such as
internal and external checks for the same name, all belong to the app: every one
must pass after rollout. A failure uses that same series' passing pre-update baseline
and the existing attribution rule. If any series cannot be told, the whole app check
is `cannot-tell`. Missing series, duplicate exact identities, and a name used by
inventories in two namespaces are also `cannot-tell`. Every entry in each owned
Kustomization inventory must parse before absence can mean `not-applicable`;
a partly unparseable inventory is `cannot-tell`, even if other entries are readable.
Inventory IDs use Flux's first namespace separator and last kind/group separators, decoding `__` in the remaining name as `:`; only non-string IDs, fewer than three separators, or empty name/kind are unparseable.
Custom endpoint ConfigMaps without this naming contract are not mapped; absence
means “no `-gatus-ep` ConfigMap in the inventories”, not a claim about every
possible app test.

An app that declares anything but one active endpoint named `<APP>` has an entry in
`night.verify.gatus_endpoints` in `upgrade-rules.json` (OP1601): `names` is every endpoint
its ConfigMap declares, `off` the ones with `enabled: false`, `other` the ones that prove
nothing about the app, each with its reason. There are two reasons: `dns`, a check that only
asks DNS for a name (`rook`, `rgw`, `prometheus`, the two Traefik dashboards), and
`another-system`, one that asks for another system's state (`panel-gateway-upstream` asks
whether Home Assistant is up). **When an app declares its check under another name, adds one
or switches one off, change its entry in the same pull request.** The check
`Gatus Map Matches Git` fails when the two differ, and prints the entry to write. It knows a
DNS check by itself; that an HTTP check asks for another system's state, only a person can see
and write down. How the verifier uses the map:

| Case | Result |
| --- | --- |
| Every name in `names` | must pass, extra endpoints too (`cigar-journal-mcp`); one that failed before the update already is `cannot-tell`, never the update's fault |
| A name in `other` | its pass is no proof, and the detail says so with the reason; when it fails or is missing: `cannot-tell`, never `failed`. It does not hide a failure of the app's own checks |
| A name without a series | `cannot-tell` |
| A name in `off` | said as “not checked: switched off in git”, never as passed; when it has a series all the same, that series decides |
| Only names in `off` or `other` (Traefik, Rook's cluster, `ollama-prime`) | the app has no check of its own: `not-applicable`, like an app without an endpoint, and the other facts decide. Each name is said as “not checked” with its reason. Still `cannot-tell` when one in `other` fails or is missing |
| Some switched off, some active | the active ones decide, and the detail names the unchecked ones first |
| One check unreadable, another one failing | `cannot-tell`; the detail names the failing checks first |
| The map is invalid or missing | `cannot-tell` for every app |

When an app was not checked, the verdict line and its reason say so too, for example
“VERIFIED; not checked: switched off in git (ollama-prime)” or “VERIFIED; not checked: only asks
DNS (rgw, rook)”.

The pilot does not read the map. It looks at exactly one check, the one its ConfigMap's name
gives; when that ConfigMap declares more checks (`panel-trial-probe`), the pilot does not read
them.

The gauge's sample time is Prometheus's stored scrape time;
it does not expose the precise time Gatus evaluated the endpoint. Passing this
check proves the exported success sample after the rollout observation, not an
application transaction or a stateful hook.

References: [Prometheus raw samples and evaluation times](https://prometheus.io/docs/prometheus/latest/querying/basics/),
[HTTP API matrix results](https://prometheus.io/docs/prometheus/latest/querying/api/),
[CNPG scheduled backups](https://cloudnative-pg.io/docs/devel/backup/),
[VolSync 0.14 dependency](https://github.com/backube/volsync/blob/v0.14.0/go.mod),
[CNPG 1.30.2 dependency](https://github.com/cloudnative-pg/cloudnative-pg/blob/v1.30.2/go.mod),
[robfig v3 parser](https://github.com/robfig/cron/blob/v3.0.1/parser.go) and
[v1 parser](https://github.com/robfig/cron/blob/v1.2.0/parser.go).

**Something shared broke (OP1605).** A database, the internet or a node that breaks after the
merge also breaks the updated app. Before a failure counts, the verifier asks whether the apps
*outside* the update failed too: every other Kustomization with a Gatus check of its own.
`night.verify.shared_outage` in `upgrade-rules.json` sets it: `min_apps` (3) of them failing at
one and the same sample, in the `window_seconds` (2700) before the tick. For a finished Job, a
critical alert and a HelmRelease that gave up, it is the 45 minutes before *that* happened and
the 5 minutes after it.

A check that has not passed once since `green_before_merge_seconds` (24 hours) before the merge
was broken already and does not count. When 3 or more apps are down, one more Prometheus query
asks for this. The 24 hours end at the merge, not at the tick: what the update itself broke still
counts when nobody has repaired it a day later. For a recovery it is the first merge, not the
revert.

| Case | Result |
| --- | --- |
| Fewer than 3 other apps failed together | judged by the table above: `failed` |
| 3 or more, and the update is an ordinary app | the fact is `waiting`, “not charged: N apps outside this update failed together at … (…)”. The verdict is `not-yet`, and the soak starts again |
| The app is still broken more than 45 minutes after the last such sample | `failed` |
| A HelmRelease gave up, a Job failed or a critical alert began during the outage | held for as long as it lasts, because it may not go away by itself: the next morning message asks a person |
| The update is of a shared part (`cluster_wide_targets`, or a file under `shared_parts`: Traefik, cloudflared, the databases) | `cannot-tell`, also when its own facts pass: no automatic revert, and the next morning message asks a person. Once the others have answered for 45 minutes it is judged as always, and can be `verified` |
| Prometheus gave no answer (also to the question whether the apps had passed before), or no samples for more than 5 minutes, and a fact failed or the part is shared | `cannot-tell` |
| A critical alert of a part the app only depends on | `cannot-tell`, always |

In the first minute of an outage the others have not failed yet: on 2026-12-25 a tick at 14:27:45
would have been 6 seconds too early. So a crash loop, a pull failure, a restart, a pod that is not
Ready, a critical alert and a failed Job also count only on the second read, by the rule of the
app check: at least 10 minutes after the first, in the same night. `pods` and `stable` share the
first read, because a crashing container shows now in one, now in the other. The revert of a real
crash loop comes one tick later. `churn` needs no second read: it has already seen three replacements.

A hold keeps which pods were Ready before it. A pod that never gets Ready again is therefore
`failed` once the others have answered for 45 minutes. Its restarts and replacements during the
hold are forgotten, and once it is Ready again the pods are recorded anew and read once more.

A recovery (after a revert) is held by the same rule but never asks a person early: that would
end it as `recovery-failed`. If Prometheus does not answer once, that tick asks no more about
other apps.

The tick's line then says “not charged, something shared may be down: #N”, and the morning message
names the update (`CHECKING`, or `NEED YOU`). Fewer than 3 apps down (one database of one app, a
registry) is not seen as shared. The pilot does not use this rule.
Design and numbers: [handoff of 2026-12-30](../handoffs/2026-12-30-night-lane-shared-outage-design.md).

**Stability: two reads at least 600 seconds apart.** On the first tick on which the image,
the rollout and the pods pass, the verifier records the target's pods (uid, node, restarts per
container) in its memory, and `stable` waits. A later tick reads them again once at least
`min_stable_seconds` have passed on its own clock: the same pods still there and Ready, with no
more restarts of the update's containers, is a pass. Earlier, the verdict is not yet and says
how long ago the pods were recorded. This minimum is the lane's own measurement of the target
(the story's 10-minute soak), not a wait on another actor. Cluster maintenance is not the
update's:

- a restart of an update's container on a node whose boot id changed since the record, or that
  was not Ready since the record (its Ready condition moved after it), takes a new record and
  says so;
- a recorded pod that is gone after it was Ready with no new restarts at its last read was
  moved (the descheduler, a drain): a new record, and the move is counted;
- a recorded pod gone after it was not Ready or restarting was replaced; at `max_replacements`
  (3) replacements the update's workload fails as `churn`;
- once `stable` has passed it stays passed for the item: health after the soak is the
  alerting's business.

**The verdict.** `failed` when any fact fails; else `cannot-tell` when any is unreadable;
else `not-yet` (with what it waits for); else `verified`. An unreadable fact never yields a
pass. An update that a later merge replaced is `replaced` instead of `verified`: at once when
nothing of it is left to judge, else when the rest has passed. It is final and says neither
good nor bad. Another failing fact still makes it `failed`, but never its own regression, so
an update that is no longer there is never reverted. A merge with no cluster effect (a GitHub Action, a script outside `kubernetes/`) has
nothing in the cluster to verify: its facts are `not-applicable` and it is verified.

**Other changes** (Tom's ruling Q-548-04). Every verdict lists the other commits on main after
the merge that reach the target, its chain or a cluster-wide part (`otherChanges`, story 551),
with the parts each reaches and whether Flux has fetched it. It also lists the earlier merges
to the same scope whose own verdict is not final yet: of two merges to one app a minute apart,
the later one's failure is not charged to it alone. An earlier one whose files are unknown
makes the list incomplete. A passing verdict stands whatever else merged. A failing verdict
with such a change, or with the list incomplete, is `cannot-tell-which-change`; with none it is
`own-regression`. The tick reads the commits once, from the oldest merge it judges to main (at
most `max_range_commits`, 60). With more commits than that the list is incomplete.

**Own images.** A source merge of an image whose digest pin Renovate auto-merges
(`own_image_pin_wait`) is verified through its pin. The pin is looked for in the history of the
image's `pins` files on main (one commit list of 30 per file, OP1631), not in all commits since the
merge, so a busy day does not hide it. A history that cannot be read, or does not reach back to the
merge, is unreadable and never "no pin". The pin is identified by what it pins: a
merged history item whose package is this image, whose commit on main changes one of the
image's `pins` files, and whose PR's last commit was made after this source's image build
started. **What ties a pin to a build** is that time: the run's start
(`run_started_at`, from `gh api …/actions/runs?head_sha=<merge>`), not its last update,
because the shepherd's build signs the image after pushing it and a re-run moves the last
update. With no run read, the source merge's own time is the bound (no image carries the
change before it). Another PR that edits those files (the shepherd's own changes), a pin of
another image, or a pin made before the build started is not the pin, and the morning view
names it. The pin is then verified on its own target with its digest, and only those facts,
read after the pin merged, can fail.

**A pin made by hand** (a person or a session, for example
[#5614](https://github.com/thaynes43/haynes-ops/pull/5614) for #5325) has no history item. The
commit's own patch says what it set (OP1631), under stricter conditions than for a Renovate pin,
which carries the newest digest by itself:

- the patch shows the image and its new digest in **every** pins file, and it is the only digest set
  there: a file it leaves out still names the old build;
- none of the 10 changes before it in those files had set this digest or taken it out, so a way back
  is not a pin. Fewer than 10 are enough only when they reach back to the commit that made the file;
- the merge waits for one own image only, and its build ended in success;
- the last commit of the pin's PR was made after that end.

A patch that cannot be read is unreadable; a condition that is not met is "not the pin". So `pins`
in `own_images` must name every manifest that runs the image; `lane-classify-selftest.mjs` checks it.

Before the pin has merged nothing of the update runs in the cluster, so the verdict is never
failed: a build that failed or was cancelled (GitHub cancels an older pending run when a newer
push queues, and a later run may carry the change), a pin PR that is blocked (its class and
reason, for example `check-failing-after-retry`), an unreadable build run or simply no pin
keep the item "awaiting the digest pin" with that reason, every morning, until the common
"needs a person" rule marks it.

### What it writes

- **Practice verdicts** go to `upgrade-lane-state` only: `data.verify` (its memory: `since`,
  the records, the `done` list) and `data.verify_table` (the morning view), under their own
  field manager `upgrade-night-verify`, written at the end of the tick, after the PR-write
  phase and the tick's own apply. So the tick's apply and its error record never delete them,
  and the retry ledger's version check sees no write before the PR writes. `summary.verify`
  has the counts and the verdicts by PR. A practice verdict never writes the history, never
  opens a pull request, never reverts, and changes no merge verdict, no lock, no PR record and
  none of the tick's own keys. Each record shows the events it would write (`would_write`),
  checked against the item with the format's `applyEvent`. A practice verdict that is verified,
  failed or replaced is final: kept, and not judged again.
- **The memory is kept** when the verifier fails, when it cannot read `upgrade-lane-state` or
  the history, and when its time budget runs out: then it writes nothing. A tick that cannot
  list the practice candidates (no install time) drops no open record.
- **The lane's own merges** get history events only with
  `night.verify.write_history_events: true` (git ships `false`): `verified`;
  `verification-failed` with the failing fact's class (its own regression: `failed`, a revert
  is owed, story 753); `escalated` with class `cannot-tell-which-change` (a person owns it; no
  revert is owed); `escalated` with class `replaced` (no revert is owed; the format has no edge
  that closes a replaced merge by itself); `awaiting-pin`. Not yet and cannot tell write
  nothing. The history refuses a verifier event on an item whose current attempt the lane did
  not make.
- **What releases the lane** has its own section below.

**Budget.** Per tick at most `max_items_per_tick` (12) updates, the least recently judged
first. No read starts once the tick has run `time_budget_seconds` (150; the Job's deadline is
600): the check runs before each shared read (the install time, the history, the Flux
objects, each try of the commit-range read, the alerts), inside the commit-range read (each
commit read) and inside each update's own reads. When it is used, the verifier does nothing
more that tick, says so in `summary.verify.why_not` or `stopped`, keeps its memory (an update
whose reads ran out keeps its last record), and the tick goes on. A record the history no
longer holds is named in `summary.verify.forgotten` when it is dropped. `data.verify` keeps at most
`max_items_kept` (60) records within `max_state_bytes` (128 KiB). Final records go first, by when
they were finished and not by when they merged (OP1631: an update given up after two nights has an
old merge). One that the next morning message must still name (a person, could not be checked, failed,
finished this night) stays: like an open record it only loses its details, and an open record keeps
its recorded pods. Then the oldest `done` entries go (a practice item is not judged again while
its final record is still there), then the named final records, and an open
record is dropped only last (`summary.verify.trimmed_open`). A finished practice record keeps no rows
of its pods, because only a next read needs them. With Ceph's 52 pods that is about 6 KB for it
instead of 23 KB; while it is open it needs the 23 KB.

**Reads of a steady-state tick** (practice items present, install time kept):
- kubectl: the history (1), and, when no lane-A candidate already read them, Kustomizations,
  HelmReleases and the GitRepository (3); per target namespace pods, CronJobs and Jobs (3,
  shared with the tick's cache); nodes only when a recorded pod is not Ready; a chart source
  only when a HelmRelease is settled on another chart;
- GitHub: one compare plus one read per commit on main since the oldest open merge (at most
  60), one read of the oldest merge's files, and per own-image source one build-run read, one
  commit list per pins file and one read per pin candidate; for a commit on that file that is no
  update of the image, its files and those of the 10 commits before it. Only for an image that
  would be called wrong: one commit list per file of the update (at most 10) and one read per
  later commit on it (at most 10);
- Prometheus: `/api/v1/alerts` and `/api/v1/status/runtimeinfo`.

  Measured on 2026-11-13 from a session pod, last night's five merges: 24 reads (12 GitHub, 12
  kubectl), 15.6 s on the first run and 6.8 s and 14.4 s on the next two (GitHub's latency
  varies). Not measured inside the cluster.

### What releases the lane

An `escalated` merge of the lane, of any class, holds every later merge of the lane
(`pilotHistoryRefusal`) until a `resolved` event takes the item to `done`. The morning message lists
each such item under `NEED YOU`, every morning until it is released (OP1600). The lane writes that
event itself, from one reviewed file in git: `night-release.json`
([OP1604](https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/1604), design:
[2026-12-30-night-lane-release-design.md](../handoffs/2026-12-30-night-lane-release-design.md)).
Never edit the history by hand: one bad line stops the lane.

**This works in dry run only.** A live run reads and checks the file, says that it writes nothing,
and stays held. That changes only when Tom has said yes to it together with regular live nights.

The five steps, for a session:

1. **Copy the entry.** Each run logs it for a held merge. Fill in the last three fields. Change
   `class` only as the table says:

   ```bash
   kubectl -n upgrade-agent logs job/<latest upgrade-shepherd-upgrade-night job> | grep ' release: '
   ```

   | Field | What to write |
   |---|---|
   | `runs` | Each package of the update, with the version that the app runs **now**. This can be the update's version, the old one or a later one. For an update of a digest, write the digest that runs (7 characters or more), not the tag. For one of our own images, write the version inside it (see below). |
   | `class` | Leave it, unless the app runs a **newer** version than the update's, or another digest that is not the old one. Then write `"replaced"`, if a later merge did replace this one. Without it the lane refuses the file. |
   | `reason` | One line, at most 160 characters. |
   | `evidence` | The https link of the note from step 3. |
   | `app_check` | Only when the app has no check of its own (see below): `"none"`. |

2. **Check the app.** Find out why the merge escalated, which version main names now and which one
   runs. Look at what the lane cannot see: its data, its logs, one real use. Close a revert pull
   request that is still open. For a CronJob, look at its last Job: if it failed, or none ran since
   the merge, the release waits for the next run that succeeds. After a chart update it does **not**
   wait: the lane reads no Jobs then, and the log line and the event say so. Only you look at them.
3. **Write it down** in a note on the tracker item.
4. **Open a pull request** that changes only `night-release.json` (`"release": { ... }`). A second agent
   reviews it, and the pull request names that review. `Upgrade Agent Selftests` must be green. Then
   the session merges it. If the shepherd merges it, the lane refuses the file.
5. **Read the log of the next run**, after Flux applied the merge:

   | Log line | Meaning |
   |---|---|
   | `release: PR 9001 written: done, by hand through PR 9100; it no longer holds the lane from the next run` | Done. The run that writes it still counts as held. |
   | `release: PR 9001 NOT YET: <fact or read>; nothing written; read again next run, until <time>` | Something is not proved yet. Each run tries again, for 7 days from the merge of the decision. |
   | `release: PR 9001 REFUSED: <why>; nothing written` | The file does not fit the held merge, or the wrong login merged it, or it is too old. It needs a new pull request. |
   | `release: FILE UNREADABLE: <why>; nothing written` | The file has a wrong form. |

   `REFUSED: its item is done now` is what a used entry says. It is harmless. Set `release` back to
   `null` with the next change to the file.

What the lane checks before it writes:

- The first six fields are the held merge in the history, and `runs` names exactly its packages.
- The mounted file is the newest one on main. The pull request that set it was merged by a session or a
  person, at most 7 days ago. The recorded revert pull request is closed. If somebody merged it, then
  before the decision, or the file says that the app runs the old version.
- Every fact passes for exactly `runs`: applied (with the decision's own commit), HelmReleases,
  rollout, pods, alerts, image and app check. Nothing is excused because it was broken before.
- **Each CronJob of the image names the version in `runs`, and its newest finished Job of that version
  succeeded**, with the digest that the CronJob names now, if it names one. Only Jobs made after the held merge count. A CronJob that has not run since then, whose
  last Job failed, that is suspended, or whose Jobs cannot be read holds the release (the log line says
  `exercised`). `"app_check": "none"` does not excuse it. A suspended CronJob holds a release until
  someone resumes it (`dev/audio-authoring-provision` and `upgrade-agent/cigar-curation` on 2026-12-31). After a chart update the lane reads
  no Jobs, as in its verdicts, and says `the runs of its CronJobs were not read`.
- The pods have been Ready for `min_stable_seconds` (600), and no other apps are failing together.

**An app without a check of its own** (no Gatus endpoint, or it is switched off, or it only asks DNS)
is "not checked", which is not a pass. The lane then waits until the file says
`"app_check": "none"`. With it, the log line and the event say that the lane did not check that the app
answers. Say in the note how you checked it. This never excuses a check that is red or unreadable.

**One of our own images** (the item starts with `own-image:`). The merge changed the source of the image,
and the app gets the new build when main pins its digest. The lane looks for that pin as in its verdicts,
waits until it is merged, and then checks the build that runs: the pinned one or a later one. A CronJob of
it must name the same build as the pods. The lane cannot see the versions inside the image. So `runs` is your word for them, and the log line and the event say
`the versions inside it were not checked`. They also say when the merge changed more than one of our
images (only the first pin found was checked: check the other one yourself), and when the merge's own
build is not known to have succeeded (the pin can then carry an older build). If somebody took the pin
back by hand, the lane says `image: fail` and waits for a newer pin. An image without such a pin (`"cluster_effect": "none"` in
`upgrade-rules.json`) cannot be released.

**Tags without an order**, such as `RELEASE.2026-08-01`, and digests: the lane cannot tell which of two is
newer. It refuses the file with `its order with ... is not readable`. Write `"replaced"` only if a later
update did replace this one, because the lane then forgets that the version was bad. If the app runs an
older version, bring it to the version from before the update first. The lane knows that one.

**The version stays blocked when it was taken back.** If the app runs the version from before the update, or
any other that is not newer, the event has the class `taken-back`, and the lane will not pick the update's
version again. This also counts when the file says `replaced`. Two versions that differ only behind the
numbers (`1.2.0-ls5` and `1.2.0-ls6`) count as not newer. `18.7` and `18.7.0` are one version. After a drill nothing is remembered.

- In a group update, one package that went back marks the whole update: the lane will not pick any of its
  versions again.
- **Nobody can take that mark away.** The item is `done`, and the history has no event that clears the mark
  from there. The next version of the app is not affected.

A revert that somebody merges **after** the decision is new: the lane records it, and it holds the lane
again. If the file already said that the app runs the old version, only a revert after the event is new.

The other states that hold the lane, as the message names them. This file settles none of them, and
nothing in the lane writes their events:

| State | Way out |
|---|---|
| `reverted` (settled with `resolved`) | Someone other than the lane merges the same version again. Or `resolved` to `closed`, with the way out of that state. |
| `needed` (after `resolved` from `reverted`, or after a cleared drill) | Someone other than the lane merges the same version, or its PR closes, with the way out of `closed`. |
| `closed` | No event releases it. It holds the lane until the history drops it: once rotation has taken out all its events, a closed item that is not remembered as reverted is forgotten (`forgettable`), unless it is the item of the current pilot slot. The gate then opens without anyone having decided it. |
| `merge unknown` | Read the PR. Merged at that head: `merged`, recorded as the lane's own merge with its merge commit, and the verifier then judges it. Still open at that head: `merge-failed`. |

### Reading it

```bash
kubectl -n upgrade-agent get cm upgrade-lane-state -o jsonpath='{.data.verify_table}'; echo
kubectl -n upgrade-agent get cm upgrade-lane-state -o jsonpath='{.data.summary}' | jq .verify
kubectl -n upgrade-agent get cm upgrade-lane-state -o jsonpath='{.data.verify}' | jq '.items[] | {pr, verdict, attribution, needs_person, verdict_since, nights, why, facts: [.facts[]? | "\(.fact): \(.result)"], other: .other_changes.changes}'
```

Each open verdict in `data.verify_table` has an `open:` line: since when, on how many ticks
and nights, the pods' replacements and when the pods were recorded.

Log line of each tick: `upgrade-night dryrun: verifier: 5 judged (verified #…; not-yet #…);
NEEDS A PERSON #…; since …; history read at resourceVersion …; 0 event(s) for the history, 5
practice event(s) not written; 24 reads (12 GitHub); … ms`.

**By hand, read-only, for named merged PRs** (it builds each item as the history would and
keeps its two-tick memory in a local file; a session pod cannot reach Prometheus, so pass the
critical alerts read through Grafana in the shape of `/api/v1/alerts`, with
`prometheus_start`):

```bash
node kubernetes/main/apps/upgrade-agent/shepherd/app/resources/night-verify.mjs \
  --pr 4869 --pr 4874 --state /tmp/verify-state.json --alerts-file /tmp/alerts.json
```

On 2026-11-13 three runs judged last night's merges. At 14:20:52Z #4871 (a GitHub Action, no
cluster effect) was verified and the pods of #4869 (seerr), #4870 (piper), #4873
(traefik-external, chart 42.4.0, merged by the shepherd) and #4874 (cloudflared) were
recorded. At 14:26:13Z all four were still not yet: "recorded 322 s ago; read again at least
600 s after that". At 14:31:04Z, 612 s after the record, all four were verified. #4874 listed
one other change, #4873 on its chain (`network/traefik-external`); the others listed none. The
selftest's fixture is that night, captured read-only
(`scripts/upgrade-agent/fixtures/verify-20261113.json`).

On 2026-12-30 three practice merges were judged again with OP1600. #5166 (OpenProject 17.9.12)
is replaced by 18.0.3 (#5643) but for one init container, `before-upgrade`, which still runs it
and is judged to the end, and #5591 (the runner image) is verified. #5523 (app-template
5.5.2) no longer fails, but stayed `cannot-tell`: `app-check` found no series named
`ollama-prime` or `panel-gateway`. OP1601 closes that gap.

On 2026-12-31 two practice merges that had been given up were judged again with OP1631, both
healthy: #5339 (Dragonfly 2.2.1, a StatefulSet its operator made) and #5325 (the toolchain of
`upgrade-shepherd`, pinned by hand in #5614, 94 commits behind main). The first read was at
12:38:46Z, and the second one, at 12:48:51Z, verified both. The code before it still said
`cannot-tell` for both at 12:37:01Z. Four charts whose operators make workloads (#5224, #5360, #5364,
#5725) stayed verified, now with those workloads read too (#5364: 3 workloads before, 20 or more now).

### What pods alone cannot tell (story 755)

The first slice adds `upgrade-shepherd-workload-read`, bound only to ServiceAccount
`upgrade-agent/upgrade-shepherd`: `get` and `list` on `apps` Deployments, StatefulSets and
DaemonSets, and core PersistentVolumeClaims. It does not change `upgrade-health-gate`.
Both the verifier's `rollout` fact and F2 use `night-merge.mjs`'s `controllerRollout`:

- current generation must be observed; all desired replicas must exist, be updated and
  Ready (and available for Deployments and DaemonSets); StatefulSet revisions must match
  (not for an OnDelete one that an [operator made](#the-facts), OP1631);
- a controller with one of three replicas waits even if its single pod is Ready;
- zero replicas can pass `rollout` when the observed controller confirms zero and no pod
  remains. When all target controllers are at zero, the verdict line says **“no pod ran”**.
  The mapped Gatus endpoint still decides `app-check`; image/exercise/stability also apply;
- unreadable lists and missing inventoried controllers are unreadable, never a pass.

ReplicaSets remain outside the read grant. A Deployment pod's hash cannot be matched to
its controller's current revision through the ReplicaSet; the image and pod revision
labels still supply that part of the proof. The verifier uses inventories; the settle
check also recognizes Flux/Helm labels. Objects missing both ownership evidence and an
inventory entry cannot be associated with a target; for the verifier an operator's workload has
its owner's entry (OP1631). A partitioned StatefulSet or an
OnDelete workload waits until all replicas are updated; partial rollouts do not pass.
The reason now says that OnDelete or the partition **will not finish by itself**.
A passing rollout line names each controller (kind, namespace, name, counts) and its pods.
Helm annotation ownership uses the release target namespace, independently of its
storage namespace. The initial settle/state/verify reads share one controller snapshot;
merge preflight deliberately refreshes facts under the change lock and at a live call.

Controller counters follow the Kubernetes API definitions for
[Deployments](https://kubernetes.io/docs/reference/kubernetes-api/workload-resources/deployment-v1/),
[StatefulSets](https://kubernetes.io/docs/reference/kubernetes-api/workload-resources/stateful-set-v1/)
and [DaemonSets](https://kubernetes.io/docs/reference/kubernetes-api/workload-resources/daemon-set-v1/).

### Known limits of story 553

- The scope is the lane's: the target is the app directory (`kubernetes/main/apps/<ns>/<app>`),
  so #4873's target holds both traefik Kustomizations, and #4870's every wyoming app.
- A merge more than `max_range_commits` (60) commits back loses its other changes: the list reads
  `unreadable`, the record says why, and a failure is not charged to the merge (L2 of the review).
  Since OP1631 its pin lookup does not depend on those commits.
- Story 755 closes the missing replica-count read with Deployment, StatefulSet and DaemonSet
  status. ReplicaSets remain unreadable, so the image and pod labels still identify the
  template; its hash cannot be checked against the Deployment through its ReplicaSet.
- A package the target names only outside a container image, a CronJob template or a chart
  (a CRD URL, a kustomize remote resource) is `cannot-tell`.
- Only a failed Job can prove a failure older than the merge (OP1600). A Kustomization that has
  long failed for another reason, or whose own manifests the update changed, still fails it.
- A replaced version is found only in an `image:`, `tag:` or `version:` line whose image or
  chart is named in the same YAML block within the same hunk of the patch. Any other layout
  stays `wrong-image`: on 2026-12-30, 10 image tags in this repository stood more than three
  lines from their `repository:` line, so a patch does not show both. So does an update that is
  only partly replaced while another place that main still names runs nothing (zero replicas).
- A verified runner set proves the image that was released, not that a job ran in it. The lane
  cannot read `EphemeralRunner` objects, so runners that failed and left no pod do not show.
- A failed new-template CronJob run is the update's regression only with positive evidence
  that its last run before the merge succeeded (story 878). The next scheduled run after
  the retained old Job's **creation**, in the CronJob's time zone, must be at or after the
  merge; its completion must be by the merge and match `status.lastSuccessfulTime`.
  Comparing creation rather than completion also leaves long Jobs with intervening
  schedules unknown, including skipped runs under `concurrencyPolicy: Forbid`. A Job
  running at the merge that completes afterwards is unknown. A stale success, missing
  Job, missing or inconsistent timestamps, or unreadable schedule or time zone is
  `cannot-tell`, with the last success shown, and follows the existing `NEEDS A PERSON`
  path. A later failed old-template Job also prevents blaming the update. A schedule
  with no next run in `nextCron`'s eight-day search remains unknown. With both history
  limits at 0, a pruned run cannot prove success or failure;
  no finished new-template Job means waiting, and no old Job means an unproven baseline.
  The schedule and time zone are those readable now; the verifier cannot reconstruct
  earlier schedule edits or distinguish every skipped, delayed or overlapping run.
- An update that changes no pod (a chart bump that renders the same pods) reads those pods
  and any mapped Gatus endpoint. Pods alone cannot show that a template did not need to
  change. A chart-only update at zero replicas says “no pod ran”; with no mapped endpoint
  it may still verify the chart and empty rollout, rather than proving app execution.
- Gatus mapping covers ConfigMaps whose name ends in `-gatus-ep`. Names shared across
  namespaces, duplicate exact series identities and unreadable or stale samples need a
  person; this is not a stateful hook. The endpoint names are git's, not read from the
  cluster (the lane may not read an app's ConfigMap). When the map is behind git, a renamed,
  removed or switched-off endpoint ends at `cannot-tell`; an added one is not read until the
  map names it, and one switched on again counts once it has a series. An update that reaches
  only `ai/ollama-prime`, Traefik or Rook's cluster can be verified with no app check at all:
  the endpoints there are switched off or only ask DNS. The checks of `headlamp` and
  `paperless-ngx` go through Authentik's login, so a pass may be the login page and not the
  app; they count as the app's checks all the same.
  Internal and external series for one name, as on `frontend/sigoalumni`, are both checked.
  Prometheus sample times establish scrape freshness, not the precise endpoint
  evaluation time (see App check above).
- `NEEDS A PERSON` is a mark in `upgrade-lane-state`, not a history event and not a page.
  It reaches a person through the morning summary (story 554).
- An earlier merge that is still open and whose files are unknown makes every later merge's
  list of other changes incomplete, in any scope; stored files are cut at 100. Both err towards
  `cannot-tell` (L-f of the review, not changed).
- A pin made by a person or a session is found by its patch (OP1631). What cannot be told apart: a
  digest that was never pinned, from an older build, set by hand after this build ended. The lane
  cannot read the registry or the build's log, so it takes such a digest for this build's.
- An operator that starts more than 15 minutes after Flux, or that stops longer than 10 minutes
  between two pods, gives a false `failed` with `wrong-image` (OP1631). Rook's four rolls of November
  and December 2026 had less than a minute between two steps. The operator's own object would say that
  it still rolls, but the lane may read only Rook's `CephCluster`, not the objects of Dragonfly,
  Prometheus or the Intel plugin. No merge of the lane can meet this today: Dragonfly, Rook and the
  Intel plugin are the shepherd's, and Prometheus and Alertmanager change only with their chart,
  which `image` reads from the HelmRelease. **Settle it before Dragonfly, Rook or the Intel plugin leave `shepherd-ramp`.**
- A source merge that touches two own images is verified through the first Renovate pin of either
  image; the other one's pin is not waited for.
- Only `stable` stays passed once it has passed. An item kept open by another fact (a CronJob
  that has not run yet) still reads its pods, alerts and image on every tick.
- The verifier does not release the post-merge hold of the change lock
  (stories 753 and 556). See [Kill switch](#kill-switch) for paused ticks.

## Who handles a regression (story 554)

Story 554 (<https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/554>),
OP512 rollout step 4. Exactly one of the lane and triage acts on a regression. The code is
`night-claim.mjs`, triage's `lane_hold` and `state_claim` in `triage.sh`, and `lane_phase` in
`gate.sh`. The three files in ConfigMap `upgrade-coordination-lib` are not changed.

**The key is the library's signature.** Triage and the gate key a regression by what
`coordination-lib.sh` computes. `collect_regressions` takes the Flux Kustomizations and
HelmReleases that have been NotReady for more than 600 seconds, and the pods that have stayed
unhealthy, after the library's corpse filters. The key is then
`sig_of(sig_key_of(REG_IDS))`: the Flux lines only when there are any (#3182), otherwise each
pod reduced to its workload. The lane does not re-implement this.
`coordinationSignature()` runs the library itself: `bash -c` with a fixed script that sources
`/opt/coordination/coordination-lib.sh`. That is the same file triage sources, mounted in the
lane's pod by the shepherd release's `globalMounts`. So both sides compute the same signature
for the same regression set by construction. `lane-claim-selftest.mjs` section 1 runs one
fixture through both. A set that changes between two reads gets a new signature, as it does
for triage between its own cycles. Section 4 covers that case.

**Which ids are the update's.** `targetIds()` keeps the ids of the set that belong to the
verifier's record:

- the target's own Kustomizations (`scope.own`);
- its HelmReleases (`scope.hr`, recorded since this story);
- pods whose names its workloads' controllers make.

If the set names nothing of the target, triage and the gate do not see this regression.
There is nothing to claim (`not-in-set`).

**How a claim is written and read today (before this story).** Triage (`triage.sh`) owns
`class`, `attempted`, `result` and `note` on the signature's entry in ConfigMap
`upgrade-agent/upgrade-remediation-state`. The gate only stamps `last_paged` (and `first_seen`
when absent). Triage's claim of a remediation attempt is `attempted=1`, written before it
summons remediate (rule 1, at most once). The write was a fresh `get | jq | replace`, so the
resourceVersion came from a second read, not from the read the decision was made on. A write
by anyone between the two reads went unseen. The gate reads `class`, `result` and `first_seen`
(`remediation_phase`):

- `upgrade` with `pending`, `none` or `inprogress` younger than 40 minutes is `inflight`: no
  Flux page;
- `failed`, or older than 40 minutes, pages;
- `fixed`: a Flux object that still fails pages.

**What ends a claim.** Nothing has a lease:

- triage's result (`fixed`, `pending` or `failed`), which only changes what the gate does;
  `attempted=1` stays;
- the 24-hour age-out. Triage's `state_prune` and every upsert drop entries whose
  `first_seen` is older than `STATE_TTL_HOURS`. A healthy cycle runs `state_prune` too;
- a person editing the entry.

The gate's 40-minute grace measures the age of `first_seen`.

**What this story adds.**

- **The lane's claim** uses the same format: `class=upgrade`, `attempted=1`,
  `result=inprogress`, `note`, `first_seen` (the claim time) and `last_paged` (kept). It adds
  `holder=lane`, `schema=haynes.upgrade-claim/v1`, `pr`, `item`, `lane_state`, `claimed_at`,
  `until` and `ids` (the target's ids).
  - `attempted=1` alone already stops a triage that predates this story.
  - `until` is the lane's bound on its own action: `night.claim.max_work_seconds`, 10800 s,
    from the claim to a verified revert.
  - The lane's states, and the `result` each sets:
    - `working`: `inprogress` (the lane has taken it);
    - `reverting`: `inprogress` (story 753: a revert pull request is open). Only in this state
      do the gate's note and the morning summary say the lane "is reverting"; otherwise they say
      it "has taken" the regression;
    - `reverted`: `fixed`;
    - `revert-failed`: `failed`.
  - `updateClaim()` moves the claim; story 753 calls it.
- **Claims require `night.claim.write` (git ships `false`).** A claim makes triage stand
  down and keeps the gate silent until `until`. Live rollback also requires
  `night.verify.write_history_events`. When either write path is unavailable, the lane
  records the owed revert and holds ordinary upgrades. With claim writes off, triage
  and the gate continue to handle the regression on their usual schedule.
- **One holder.** Both sides decide and write on one read. The write is a replace at that
  read's resourceVersion, or a create when the ConfigMap is absent. If someone writes in
  between, the API server refuses the second writer with `Conflict` or `AlreadyExists`. That
  writer reads again: if the entry is now held, it stands down; if it is still free, it tries
  once more. Triage's claim is `state_claim`. It also records `holder=triage` and `ids`.
- **The lane stops** (`triage-holds`, `lost`, `lane-holds`, `unreadable`, with
  `revert_allowed: false`) in four cases:
  - the entry has `attempted=1` and is not the lane's;
  - triage is still working on an entry under another signature (`attempted=1`, result
    `none` or `pending`) that names one of the target's ids;
  - another lane claim holds it;
  - the ConfigMap, the entry or the signature cannot be read or understood.

  It records why. Story 753 reads `revert_allowed`.
- **Triage stops** for a signature whose entry is the lane's. It also stops when a lane claim
  that is still `working` or `reverting`, and whose `until` has not passed, names one of the current ids (a
  set that changed since the claim). It does not attribute, does not summon and does not write
  that entry. It logs `… is held by the night lane for #<pr> … — not triage's: NOT summoning
  remediation and NOT writing its entry`. `state_upsert` never writes over a lane-held entry.
- **The gate** reads the lane's fields first (`lane_phase`):
  - `working` or `reverting` before `until`: `inflight`, no page;
  - `working` or `reverting` after `until`: `failed`; it pages that the lane did not finish by its own bound;
  - `revert-failed`: `failed`; it pages that the revert did not verify, at the existing
    critical priority;
  - `reverted`: `fixed`.

  The gate decides on its own clock. A working claim keeps it silent only while all of these
  hold:
  - `schema` is `haynes.upgrade-claim/v1`, `class` is `upgrade`, `attempted` is `1`,
    and `ids` is a nonempty list;
  - `result` matches `lane_state`: `working` and `reverting` use `inprogress`,
    `reverted` uses `fixed`, and `revert-failed` uses `failed`;
  - `pr`, `claimed_at` and `until` are plain numbers: no sign, no leading zero, at most 12
    digits;
  - `claimed_at` is not ahead of the gate's clock by more than `CLOCK_SKEW_SECONDS` (300, the
    clock difference allowed between pods);
  - `until` is at or after `claimed_at`, and at most `LANE_CLAIM_MAX_SECONDS` (21600) after it;
  - the gate's clock is before `until`.

  Any other entry is one it does not understand, and it is read as today, by
  `remediation_phase`. That covers an unknown state, a claim from the future, and a claim that
  is too long. `remediation_phase` applies the same tolerance: a `first_seen` more than
  `CLOCK_SKEW_SECONDS` ahead counts as past its 40-minute grace, so it pages. On main, such an
  entry stayed silent. An unreadable ConfigMap pages as today. No claim silences anyone for
  ever: the lane's bound ends its silence on the gate's own clock, and the 24-hour age-out ends
  the entry.
- **The alert responder (story 848)** reads `upgrade-agent/upgrade-remediation-state`
  once immediately before an urgent diagnosis would file a `rem-*` order. It stays silent
  only for an exact match between the alert's object labels and a working holder's `ids`:
  `flux/<kind>/<namespace>/<name>` from `FluxReconciliationFailure` labels
  `customresource_kind`, `exported_namespace`, `name`, or `pod/<namespace>/<pod>`
  from pod labels. Namespace-only matches and missing object labels do not hold it.
  For a storm, every member must be held. It logs the alert, claim key, holder, object
  and bound and files no order or responder page.
  - Lane entries need the understood schema, upgrade class, attempted marker, PR and
    valid claim times described above, `working|reverting`, and `result=inprogress`.
    The responder's current clock must not be after `until` (including equality).
  - Triage entries need `holder=triage`, `class=upgrade`, `attempted=1` and the
    gate's `remediation_phase` inflight rule: `none|pending|inprogress` or empty result,
    less than 40 minutes since `first_seen`, with the same 300-second future tolerance.
  - Everything unclear fails open: missing/empty/unreadable/malformed state, a failed
    `kubectl` or `jq`, unknown fields used in the decision, failure or terminal results,
    expired bounds and unmatched objects all take the existing order/page path.
    The responder never writes this state. Its existing incident ledger/cooldown still
    governs later diagnosis; this read adds no retry schedule.
  - It now passes `REMEDIATE_SIG=alertname@namespace`; counts cannot change the order key.
    An old reason-keyed order is not migrated or cancelled. It continues its normal
    lifecycle, so a later firing can create an additional order under the corrected key.
- **A moved signature.** A set can change after the lane claimed part of it, so that the new
  signature has no entry of its own while a working lane claim names some of its ids. Triage
  then stands down for the whole set, and the gate pages it at once (as today). The page says
  which PR the lane has taken (or is reverting, when its claim says so), the ids it holds, and
  that the rest of the set has no owner (`lane_overlap_note`).
- **Dry-run and practice never write.** For every verdict that fails on a tick, the step runs
  read-only. It computes the signature, reads the claims, and records in `summary.claims` the
  signature it would claim and whether triage holds it (`would-claim`, `triage-holds`,
  `not-in-set`). Only a live tick with `--write-state`, for the lane's own merge, with a valid
  `night.claim` and `night.claim.write` on, may write.
- **The claim phase's running time.** `night.claim.time_budget_seconds` is an elapsed-tick
  cutoff, validated as an integer from 30 to 240 seconds (git: 180). Like the verifier, it
  counts from the tick's start, across all failed records. Each signature process, state
  read and claim write is capped by the time left. A read-only tick shares one state
  snapshot, including an unreadable result; each live decision reads a fresh version.
  When time runs out, remaining records say `budget-exhausted`, deny reverts, and the tick
  continues to history and persistence. The log and morning text say it ran out of time.
  The 180-second cutoff leaves 420 seconds of the Job's 600-second deadline for history,
  PR writes and final state writes. This reserve does not add a total bound to those older
  phases: many slow PR operations or an unbounded final state apply can still exhaust it.
  Earlier merge and verification work counts too: the verifier's 150-second cutoff can
  leave only 30 seconds for claims, and an already-running read can leave none. Then claims
  fail closed, without a revert; triage and the gate retain their normal paths. If earlier
  work already overran 180 seconds, only the Job's actual remaining time is left afterward.

Log line: `upgrade-night dryrun: claims: #4869 would-claim sig=ae85955b9204 (3 id(s) of its
target)` (or `no failed verdict this tick`).

**Known limits.**

- Triage stands down for any entry with `holder=lane`; the gate speaks for claims it does
  not understand, using the existing `class`/`result`/`first_seen` fallback.
- A regression only the verifier sees has no shared signature: a critical alert, a wrong
  image, a failed Job or restart growth with nothing NotReady. Nothing is claimed for it.
  Triage and the gate do not act on it either.
- A claim of the whole set also covers an unrelated failure that is in the set at the time. It
  silences the gate for that failure until `until`. Triage's at-most-once rule already treats
  the set as one regression.
- After `until` passes, triage still does not summon for the lane's own signature. The
  attempt was made. The gate pages, and its repeat page escalates after 6 hours.
- The gate pages a moved signature while the lane is still working on part of it (see above),
  with a note that names the lane's PR and ids and says the rest has no owner. Triage does not
  remediate the rest while the lane's claim is working.
- F4: a Job of CronJob `upgrade-health-gate-morning-summary` is listed as one that never merges
  (`SHEPHERD_JOBS.never`), so a hand run that overlaps 06:30 is not held by it.

### The alert responder (`rem-*` lane): finding, not changed

The responder can act on the same regression. It neither reads nor writes
`upgrade-remediation-state`.

- `alert-responder/app/resources/respond.sh` keeps its own state in ConfigMaps
  `alert-responder-state` and `alert-responder-spend` (lines 100 and 101). Nothing in it names
  `upgrade-remediation-state`.
- It diagnoses firing critical alerts. On `ACTION: urgent` and still firing, it files a
  `rem-*` order through `/opt/coordination/remediate.sh` instead of paging (lines 514 to 534).
- `health-gate/app/resources/remediate.sh` writes only ConfigMap `upgrade-work-orders`
  (line 50; reads and writes at lines 97 to 120).
- A regression from a merge fires `FluxReconciliationFailure`, which is `severity: critical`
  after 15 minutes (`flux-system/addons/app/monitoring/prometheusrule.yaml`, lines 27 to 38).
- The `rem-*` session may then fix it with runtime verbs or a git PR as the ops bot
  (`dev-env-ops/app/resources/ops-claude.md`, contract step 4, lines 122 to 125). That could
  be a second revert.
- Separately, `respond.sh` passes `ESCALATE_SIG`, but `remediate.sh` reads `REMEDIATE_SIG`
  (respond.sh line 528, remediate.sh line 77). So the `rem-*` key hashes the reason text
  rather than `alertname@namespace`.

To honour a claim, the responder would read `upgrade-remediation-state` before it files a
`rem-*` order: its Role already allows a namespaced configmaps get. When an entry held by the
lane or by triage (`attempted=1`, `ids`) names the alert's Flux object or pod, it would not
file. It would log that the lane or triage owns the regression, and the gate pages as above.
That change is under `alert-responder/` and was not made (the work order holds it).

## The morning summary (story 554)

Tom gets one short message a day at 06:30 America/New_York, at Pushover priority **-1**: no
sound or vibration, still shown as a notification. The design is OP512 comment 6193.

**Composed by the lane.** `night-summary.mjs` composes it on every tick, after the history
and the PR records. The tick supplies these inputs.

- the open-PR records;
- the verifier's records (`data.verify` items);
- the history document as the history phase left it;
- the history's own verdict;
- `summary.claims`;
- the pre-PR queue observed on the Renovate dashboard;
- the UniFi job's list, `unifi-inventory`, from the ConfigMaps that the tick reads anyway.

**Renovate Pending Approval (OP1230).** When composing a fresh summary, the night tick
uses its existing GitHub reader and credential for one GET of dashboard issue #1 with
a ten-second deadline. It checks the open issue's number, title, and Renovate bot login,
type and account ID. It reads branch rows under `Pending Approval`, deduplicates by branch,
and keeps the names of rows without PR links. The bulk checkbox and other sections
contribute zero rows. Both checkbox states report membership in the section.
When Renovate could not look up a dependency it writes a warning (`> [!WARNING]`, "Renovate failed
to look up", between two `---` rules) after the last of its waiting lists. The section ends there
(OP1631). Any other row that is not understood still makes the count unknown.

`facts.renovate_pending_approval` stores the count and sanitized names from that tick.
A recognized dashboard with no pre-PR entries reports `0 pre-PR pending`. Unavailable,
unrecognized or malformed evidence reports `pre-PR queue unknown` with a null count.
Each read replaces the prior snapshot. The issue body and reader diagnostics stay out of
the tick logs. The existing sender logs the bounded delivery text after a successful send.
If the installed credential cannot read the issue, the queue stays unknown.

**Awaiting Schedule, and the age of the issue (OP595).** The same GET also fills
`facts.renovate_awaiting_schedule` (`count`, `names`; the same rules as above) and
`facts.renovate_issue_updated_at` (the issue's `updated_at`). The phone message shows neither.
The `upgrade-exporter` publishes both counts and the age, without names, for the panel "Not
opened by Renovate yet" of the Grafana page Updates. From 2 days on the panel shows the age.

- **Zero or unknown:** Renovate writes no heading for an empty section (`getBranchesListMd` in
  its `lib/workers/repository/dependency-dashboard.ts`, read at 45.57.0). A missing heading
  counts as zero only if "Detected Dependencies", which Renovate writes last, is there and
  closed, none of the section's rows stands elsewhere, and every other section heading and
  checkbox before it is one Renovate is known to write. Anything else is null, never zero.
  This holds for both sections, so a new Renovate section makes a *missing* one unknown until
  it is added to `DASHBOARD_HEADINGS` in `night-summary.mjs`. What cannot be told apart: a
  Renovate that stops writing a section and changes nothing else.
- **The Awaiting Schedule count is a night count.** Renovate opens updates from 22:00 to 06:00
  New York time, the lane reads from 01:00 to 05:45. So the page shows what the night left
  over, often 0, while the issue shows more by day (4 of the 5 nights to 2026-12-28 ended with
  0, one with 4; the afternoons had up to 7). Compare it with the issue as it was at the last
  run, not as it is now.
- **The total number of dependencies is unknown.** Renovate shortens "Detected Dependencies"
  until the issue fits, and the numbers behind the managers count what is left. It gives no
  total. Looked at on 2026-12-29: Renovate's portal, developer.mend.io, which may have it, needs
  a login that the lane does not have; GitHub's dependency graph has Go, Python and Actions
  packages but no container images or charts; a Renovate run of our own would be a new heavy
  job. So "5. Out of date" on the page says Unknown for haynes-ops.

**Fixed phone template (story 890, Tom's ruling Q-548-08, 2026-11-18).** Summary first,
then the punch list, then the upgrades. Empty sections have no heading. The five-PR
offline fixture renders as follows.

```text
Updates 19 Nov (dry-run): 0 in, 0 reverted, 0 failed verification, 1 need you, 3 PR check failures, 1 held, 0 waiting
NEED YOU:
- #4758 httpcore2: v1 restart window
PR CHECKS:
- #4757 antlr4-python3-runtime: check failing
- #4848 kyverno: failed after retry
- #4764 av: check failing; major
HELD:
- #4376 node: standing hold; major
```

The example covers the five open PRs in story 890. Merges, reverts and verification
are empty fixture inputs. Fresh text uses the tick's classifier findings, including
secondary findings. Rendering older saved facts alone uses the primary class they
carry. The `short_name` fact shortens the package path before capping it.

1. The first line gives the date, mode if dry-run, and counts for upgrades in, reverts,
   verification failures, decisions, PR check failures, holds and waits. A nonzero pending
   verification count appends `N still being checked`, and updates given up only for want of proof
   append `N could not be checked` (OP1631); they are not in `need you`.
   The `in` count includes each package once, even when the byte limit cuts its upgrade
   line or several merges changed the same package. `PR check failures` and `held`
   each count qualifying PRs in the digest wait set once, wherever their rows appear.
   `held` includes standing and review holds. The two counts can overlap. `need you`
   and `waiting` count the rows under `NEED YOU` and `WAITING`.
   Fresh dashboard observations append the pre-PR pending count and up to two recognizable
   names to this line, or report the queue as unknown. When coverage or the first
   verification failure or revert row needs the space, the preview or queue status can
   yield. The queue remains in the stored facts.
2. Coverage appears on the next line. `NIGHT INCOMPLETE` means the last completed tick
   preceded 05:45. `UNREADABLE: history`, `checks` or `owner #NNNN` identifies the missing
   evidence. The warning names an unreadable PR as `PR #NNNN` and uses `PR facts` for
   several. When the byte limit cuts the warning or every verification failure row,
   the renderer uses `UNREADABLE FACTS` if it restores the coverage warning or at
   least one failure row. Unreadable history makes the `in` and `reverted` counts `?`.
   Unreadable verifier records make `failed verification` `?`.
   In live mode, on the pin's night, one line `Pilot #<pr> <name>: not merged; <reason>`
   follows unless it merged (OP556). The reason is the last one from a run in the pilot's time
   (01:30 to 03:45). Later runs do not replace it, although their `summary.why_none` reads
   "outside the merge window". `data.morning` keeps it in `facts.pilot_night`.
3. The punch list shows `NEED YOU`, `FAILED`, `REVERTED`, `CHECKING`, `PR CHECKS`, `HELD`,
   `WAITING` and `COULD NOT BE CHECKED` in that order.
   `CHECKING` names only the updates that are not charged because other
   apps were down too (OP1605): the update may have broken them. It names five and counts the
   rest (`N more held`). The others that are still being checked are only counted, on line 1. Verifier escalations and history review count under `NEED YOU`.
   A final practice escalation counts only in the summary window that contains its
   final verdict time (`verdict_at`). Records without that timestamp stay visible.
   A failed merge of the lane that it gave up on, or has not taken back when the last run
   ends, comes first under `NEED YOU`, with its name and `NOT taken back` (OP556). A revert that
   did not help shows there as `taken back, but still not healthy`, and one whose result was
   never proved as `taken back, recovery not confirmed`. A merge of the lane that a later merge
   replaced before it was verified shows there as `replaced by a later merge`. Each of these
   holds the lane's next merge, so its row comes back every morning until it is released
   (OP1600). `lane held; needs release file` names the only step that does: the reviewed file of
   "What releases the lane" above (OP1604). `release refused` means that the file does not fit or cannot be
   read, `release waits` that a fact is still missing; the run's log says which. `closed, lane still held; see runbook` means that the item is in another state that
   holds the lane. "What releases the lane" above has the way out of each. A merge whose outcome
   was never read is there as `not settled; merge unknown, lane still held; see runbook`.
   A failed check, an explicit hold, or incomplete evidence takes precedence over
   an open PR's owner gate, in that order. Each PR has one row across the waiting
   sections and its line keeps the other reasons it matches. Reverts show the target
   version and the recovery result.
4. One line about UniFi device updates that nobody installs (OP1606), only when one has waited
   7 days or the list is older than 2 days: `UniFi: 10 updates wait, oldest 21 days (practice
   mode)`. `practice mode` is the job's own mode from its last run, so a job that installs
   nothing does not read like nothing to do. `; list is N days old` and `; last run N days ago`
   are added from 2 days on. A list that is missing or malformed says so. The line may cost
   `UPGRADED` lines and nothing above it: when it does not fit there, the message is the one
   without it. Counts, times, mode and outcome are in `facts.unifi`, without device names.
5. **Bottom:** `UPGRADED:`, one short package name and its newest target per line, in order
   of first appearance in the span. Newest is determined by merge time, including digest
   updates, rather than input order or a version-string comparison. These are activity
   counts: a target subsequently reverted in the span stays counted, with `: reverted`
   on its upgrade line. A later re-merge is unmarked. An update that a later merge replaced
   reads `: replaced by <version>` there (OP1600; the short digest when only the digest is new,
   `a newer build` for one of our own images) and is no failure; when that later merge is
   in the span too, only its own line shows. New revert facts keep `reverted_at`
   separately from the last recovery verdict's `at`; older facts use their existing `at`.

**Reason vocabulary.** Each reason phrase is at most four words; multiple facts on one
item are separated by commas or semicolons. No raw explanations or bracketed descriptions:

| Fact | Fixed words |
|---|---|
| Failing PR check, including after its retry | `check failing`, `failed after retry` |
| Incomplete PR checks, missing PR facts | `checks pending`, `facts unreadable` |
| Standing or current-head review hold | `standing hold`, `held by review` |
| Owner decisions | `major`, `v1 restart window`, `prerelease`, `owner decision` |
| A merge of the lane that a person must settle | `lane held`, `needs release file`, `release refused`, `release waits`, `closed, lane still held`, `see runbook`, `not settled` |
| An update not charged because other apps failed too (OP1605; the one longer phrase) | `held: N other apps were down too` |
| Overdue verifier, abandoned checks, pending digest pin | `open N nights`, `checks abandoned` (after `build failed` or a failed category, when one is known), `pin pending` |
| History review, unknown blocked class | `needs review`, `blocked` |
| Failed verification categories | `job failed`, `pods crashing`, `rollout failed`, `critical alert`, `wrong image`, `pods replaced`, `restarts growing`, `not ready`, `image pull failed`, `pin timed out` |
| Other failed category | `checks failed` |
| Failure attribution | `by update`, `cause unclear` |
| Fix ownership | `lane owns fix`, `lane reverting`, `triage owns fix`, `lane fixing another update`, `fix unclaimed`, `owner unreadable` |
| Claim time budget exhausted | `fix budget spent`; `no revert this run` |
| Upgrade target rolled back in the span | `reverted` |
| Revert result | `recovered`, `not recovered`, `recovery unchecked`; a known failure category may follow `not recovered` |

`lane reverting` requires the claim's state to be `reverting`. A claim alone says
`lane owns fix`. A lost claim with no holder says `fix unclaimed`. Raw secondary findings
remain in the open-PR records. The stored summary retains its fact fields and full lists.

**Cutting.** The composer respects `night.summary.max_bytes` (1000). Whole upgrade lines
are removed from the bottom first. A punch-list line is removed only after every upgrade
line has gone; if the punch list itself exceeds the limit, it too is cut from the bottom.
The last line is `+N more`, counting omitted entries rather than headings. An empty heading
goes with its last removed item. `lines_cut` still counts omitted lines, including headings.
The summary counts remain unchanged. A defensive oversized-first-line fallback cuts only
between complete UTF-8 characters. The unmodified sender may add delivery-status prefixes
and apply its own 1000-byte cut with its existing `and N more lines` marker. Headings keep
colons so that sender also removes an empty heading.

**Window and record compatibility.** The span opens after the preceding night's
`composed_at` and ends at the current tick, for merges, reverts and final check verdicts.
Open checks, unresolved failures and waiting decisions remain visible until resolved.
A merge by day therefore appears the next morning. `parseMorning` reads the JSON metadata,
not the displayed first line; both old and new texts keep `haynes.upgrade-morning/v1` and
the same `window_from`, timestamps and tick fields. No delivery or mode setting changes.

**Limits.** Outside names, versions, check names and reasons lose control and format
characters; whitespace is folded and token shapes are redacted. The existing `name` field
keeps its 40-character cap, and `short_name` caps the final component at 40 characters.
Reasons remain capped at 90 characters in facts. The complete lists stay in facts, including
entries omitted from the phone text.

**Where it is written.**

- `upgrade-lane-state` `data.morning` (`haynes.upgrade-morning/v1`) holds `night`,
  `composed_at`, `window_from`, `ticks_completed`, `finished`, `last_tick_local`,
  `expected_last_tick_local`, `text`, `bytes`, `lines_cut` and `facts`. Field manager
  `upgrade-night-summary`, written after the tick's own state has landed.
- A delivery copy goes to ConfigMap `upgrade-orphan-report`, keys `morning_text`,
  `morning_night`, `morning_composed_at`, `morning_ticks`, `morning_last_tick`,
  `morning_last_tick_expected` and `morning_mode`. It is a server-side apply of those keys only, under
  the same field manager. The shepherd's orphan keys (its client-side apply keeps keys it
  never set) and the gate's stamps are untouched.

**Delivered by the gate.** CronJob `upgrade-health-gate-morning-summary`, in the health gate's
release: `30 6 * * *`, `timeZone: America/New_York`, running `gate.sh morning-summary`. It
uses the gate's image, ServiceAccount, secret and egress policy, and needs no new access:

| Access the delivery uses | Where it comes from today |
|---|---|
| The lane writes `upgrade-orphan-report` | Role `upgrade-shepherd-spend`: configmaps get, list, create, update, patch in `upgrade-agent` (shepherd `rbac.yaml`) |
| The sender reads it and stamps `morning_sent_night` | Role `upgrade-remediation-state-pager`: get and update on `upgrade-orphan-report` by name (health-gate `rbac.yaml`) |
| Pushover | `upgrade-health-gate-secret` (ExternalSecret, 1Password item `upgrade-gate`), CiliumNetworkPolicy `upgrade-health-gate` (`api.pushover.net:443`), which selects the release's pods by `app.kubernetes.io/name` |

The gate cannot read `upgrade-lane-state`: its Role names three ConfigMaps. Hence the
delivery copy.

The sender reads the copy at the moment it acts:

- **This night's text:** it sends the text.
- **A last run before the night's last one (05:45):** it puts first `The night lane did not
  finish the night: its last run was at HH:MM, not 05:45 (N runs).` Finished is decided by
  the last run, not by a count. The night the clocks go forward has 16 runs, and the night
  they go back may have more than 20.
- **A copy that is missing, empty, or for an older night:** it sends its own message, `The
  night lane wrote no summary for the night of <date>: it did not run, or no run finished.
  Its last summary is for <night>.`
- **A ConfigMap it cannot read:** it says it could not read the summary.
- **Nights with no delivery recorded:** it puts first `No delivery was recorded for the night
  of <date>, so its summary may not have arrived.` (or the range of nights). It does this when
  `morning_sent_night` is older than the night before the one it sends. Only if that key is
  absent, it uses `morning_first_attempt_night`, starting the range at the first attempt.
  The first-ever run has no past-delivery line. These keys and `morning_night` must parse
  and round-trip to the same calendar date; junk such as `2026-02-31` is ignored and logged.
  A present junk delivery stamp does not fall back to the first-attempt key.

It fits the message to 1000 bytes by whole lines, counted in bytes, ending `and N more
lines`. When even the first line and that do not fit, it cuts the first line by characters,
never inside one. It sends through `page.sh` with severity `low` and title `Night upgrades
<date>`. The text reaches curl as one quoted `--form-string`, never as a command line.

**Delivery.** `page.sh`'s exit status says what is known about a send. `gate.sh`'s `page()`
ignores it, as before, and the stderr lines start as before (`paged: …`, `PAGE FAILED: …`):

| Exit | What happened | The sender |
|---|---|---|
| 0 | HTTP 2xx | records the delivery |
| 2 | Certainly not sent: the host could not be resolved or connected to, or Pushover answered HTTP 5xx or 429 | tries again, at most `MORNING_ATTEMPTS` (3) sends, `MORNING_RETRY_SECONDS` (20) apart |
| 3 | A timeout or a broken answer after connecting: it may have been delivered | does not retry (a second copy) and does not record |
| 1 | Any other HTTP answer (a 4xx) | does not retry and does not record |

The sender records `morning_first_attempt_night` after its send attempts, whatever their
outcome, from a fresh read. It never overwrites a valid first-attempt date. On success the
same write records `morning_sent_night`: get, set the keys, replace at that version, with one
retry on a conflict. All other keys are carried through. The lane's delivery apply owns only
its seven copy keys, and the shepherd's client-side apply never owns either sender stamp,
so neither drops `morning_first_attempt_night`. The gate's own half-hourly run
writes the same ConfigMap. The send is recorded also after the "could not be read" message,
once the ConfigMap can be read. The record is what stops a second run the same morning; its
absence proves nothing. A failed send logs one `ERROR morning summary: …` line. Its delivery
is left unrecorded, and the Job still succeeds: a Failed pod of this CronJob would enter the
coordination set and page at priority 1 for a missed quiet note.

**Q-01 ruling, 2026-11-16 (story 554 comment 8699).** When a successful send's combined
stamp cannot land after that retry, the sender makes at most one more fresh read and one
replace to record only `morning_first_attempt_night`. This fallback never sets
`morning_sent_night`, never overwrites a valid first-attempt date and has no retry. An ERROR
names which facts could not be recorded; the Job still succeeds. The next morning can name
the first night when coverage alone survived, without claiming the message did not arrive.

**Known limits of the summary.**

- A failed send is not retried after the run. The next morning's message says that no delivery
  was recorded for that night, so it may not have arrived. That is all that is known: a timeout
  after connecting may have delivered it.
- If no post-send report write can land on the first morning, neither the delivery nor its
  first-attempt fact can survive. A later sender cannot infer that attempt from no record;
  the ERROR log names both missing facts (Q-01 outcome 4b).
- The lane composes the text, so it is as of the night's last completed run. The sender adds
  only its own first lines.

**Pages may not reach Tom.** The saga's comment 6927 says the login watcher logged a page
every night from 2026-11-03 to 2026-11-09 and Tom saw none. That watcher is
`dev-env-ops/app/resources/work-order-watch.sh`: `page()` at lines 90 to 98, priority 0,
title `[dev-env-ops] …`. Its expiry pages are at lines 517 and 523. It uses the Pushover
application token from 1Password item `upgrade-gate` (dev-env-ops `externalsecret.yaml`,
lines 17 to 20), the same application and user key as the gate and this summary. Finding the
cause is piece 2's work. Until Tom confirms he received one summary, delivery is unproven.

```bash
kubectl -n upgrade-agent get cm upgrade-lane-state -o jsonpath='{.data.morning}' | jq -r .text
kubectl -n upgrade-agent get cm upgrade-orphan-report -o json | jq -r '.data | with_entries(select(.key | startswith("morning_")))'
kubectl -n upgrade-agent logs job/<latest upgrade-health-gate-morning-summary job>
```

## The weekly orphan page counts PRs with no lane (story 554)

The count is made in `run-shepherd.sh`, `write_orphan_report` and `orphan_count`. The
shepherd's scheduled run (every 4 hours) writes it to `upgrade-orphan-report`, and the gate
pages it weekly when it is above 0. It used to count every Renovate PR open for more than
7 days: 63 on 2026-11-09 (comment 6154 on story 508). Now it counts only those missing from
the lane's last record, `upgrade-lane-state` `data.records`. A PR the lane classified into any
class has a lane, blocked, excluded and the owner's lane included. With every open PR
classified the count reads 0 and the gate does not page.

A PR has a lane only while the lane is acting. Every aging PR counts, as before, in each of
these cases (`ORPHAN_LANE_MAX_AGE_HOURS` is a bound on how old the lane's own record may be
before the shepherd stops relying on it; it only ever makes the count louder, and the daily
sender already reports a lane that did not run):

- the lane is paused (`data.pause`);
- its last tick (`data.updated`) is more than `ORPHAN_LANE_MAX_AGE_HOURS` (36) old: the lane
  ticks every night, so it is suspended or not running;
- the record cannot be read;
- the PRs cannot be counted against the record.

`count_basis` in the report, and the page, say which. The lane's ConfigMap reaches jq through
a file descriptor, never as an argument. Linux refuses one argument over 128 KiB, and the
record of 17 PRs is already 41,606 bytes. Before this fix the count read 0 past about 53 open
PRs (the review's H1).

On 2026-11-13 the lane's record held all 17 open Renovate PRs, so the count reads 0. The
report then read 5 (#4349, #4376, #4377, #4378, #4521), all of them classified.

## Lane verdicts in the labeler

`.github/workflows/pr-disposition.yml` reads a lane verdict only from a comment that
meets all three conditions:

- it is by `haynes-ops-bot[bot]` (the REST login with the `[bot]` suffix);
- it starts with `<!-- shepherd-vet sha=<current head> -->`;
- `<!-- upgrade-lane v1 -->` is on its own line right after the `VERDICT:` line.
  A marker quoted anywhere else does not count.

| Token | Label | Ranks like |
|---|---|---|
| `OWNER-WINDOW` | `disposition:stranded` (the list that needs Tom) | a `HOLD`: before the carve-outs |
| `BLOCKED`, `AGENT-SESSION` | `disposition:manual-only` | a `HOLD`: before the carve-outs |
| `NIGHTLY`, `SCHEDULED` | `disposition:shepherd` | the shepherd's `AUTO-MERGE`: a manual carve-out (Kometa, LazyLibrarian, ComfyUI, HA) still wins |
| `MERGED`, `REVERTED`, `EXCLUDED`, `HOLD` | the handling that existed before step 2 | |

An enabled auto-merge and an unreadable merge state still come first. A verdict that
moves a PR toward a person outranks policy; a verdict that moves it toward automation
does not. A comment without
the lane marker keeps its old label. The lane's own record (story 549) starts with
`<!-- upgrade-lane v1 -->`, with no shepherd-vet marker and no `VERDICT:` line, so the
labeler does not read it and labels do not change. Making the record drive labels is
outside story 549. `scripts/pr-disposition-test.cjs` pins each token, a token by
a non-bot author (ignored), a token for an older head (ignored) and the same tokens
without the marker (unchanged).

## Reading the 2026-11-10 comparison

The report is `dryrun-comparison-20261110.md` on the tracker (OP512). Read it this way:

- The 20 scheduled ticks (06:00Z to 10:45Z) began after the hand-run had already merged
  8 of its 10 night updates (05:37Z to 05:55Z). Its verdicts on those PRs are therefore
  counterfactual: the step-1 classifier run read-only against each PR at its delivered
  head. They are not tick output, and the report labels them as such.
- `would merge` never advances in a dry run, because nothing merges. Every window tick
  named #3915. A live lane would have moved on to the next candidate.
- The gates the tick could not see for the counterfactual PRs (backups, the Flux
  baseline, alerts) are taken from the hand-run's checkpoints and from Prometheus.

## Reading the state

```bash
kubectl -n upgrade-agent get cm upgrade-lane-state -o jsonpath='{.data.table}'; echo
kubectl -n upgrade-agent get cm upgrade-lane-state -o jsonpath='{.data.summary}' | jq .
kubectl -n upgrade-agent get cm upgrade-lane-state -o jsonpath='{.data.records}' \
  | jq '.[] | {pr, lane, class, reason, blockers: .gates.blockers}'
kubectl -n upgrade-agent logs job/<latest upgrade-shepherd-upgrade-night job>
```

`summary.would_merge` is the PR the lane would have merged on that tick. `why_none` says
why there was no such PR. In dry-run both follow the live rule (the
[pilot shadow](#the-pilot-shadow-in-dry-run-op1544)); `would_merge_broad` and
`why_none_broad` hold the broad class comparison. Each record follows schema `haynes.upgrade-lane/v1`.
`preapproval` and `schedule` are empty: piece 1 reads no approval (saga 547, comment
6922). `last_attempt` is set on the merge step's PR only.

What story 752 adds to the state, and how a dry-run night shows the lock and the
merge step:

| Field | What it holds |
|---|---|
| `summary.token_permissions` | `names` (for example `checks:read`, `contents:write`, `pull_requests:write`), `can_merge`, `why` |
| `summary.live_classes` | the allowlist this tick read (git ships `[]`) |
| `summary.pilot` | the explicit pin, leaf and app proof when readable, and the ordinary live blockers. The broader dry-run class result appears in `summary.would_merge_broad` and `summary.merge_step` (OP1544). |
| `summary.pilot_shadow`, `summary.pilot_shadow_lane` | dry-run only: what a live tick would answer for every lane-A PR up to its first write, and the lane's own conditions (OP1544) |
| `summary.change_lock` | `outcome` (`taken-and-released`, `not-taken`, `held after merge …`), `before.state` (`absent`, `free`, `expired`, `held`, `unreadable`), `holder`, `taken_at`, `expires_at`, `released_at`, `took_over_from` and `took_over_phase` (an expired lease taken over), `why` |
| `summary.merge_step` | `pr`, `head`, `class`, `chosen`, `mode`, `verdict` (`not-run`, `refused`, `would-merge`, `merged`, `merge-failed`, `merge-unknown`), `pr_refusals`, `lane_refusals`, `pr_ready`, `merge_call`, `facts` (`mergeable`, `merge_state`, `mergeable_reads` (story 773), `reference_time`, `main_newer`, `behind_main`) |
| `summary.owed_work` | the post-merge hook; `built: false` |
| `records[].last_attempt` | `verdict`, `pr_refusals`, `lane_refusals`, `merge_call` for that PR |

Log lines of each tick (stderr, in this order):

```text
upgrade-night dryrun: token permissions: checks:read, contents:write, pull_requests:write (as requested by mint-token, /creds/gh_token_permissions); can merge
upgrade-night dryrun: change lock upgrade-agent/upgrade-change-lock: taken-and-released (before: absent) taken_at=… expires_at=… released_at=…
upgrade-night dryrun: merge step #<pr> <head8> (<class>): REFUSED: class <class> is not in the live allowlist (UPGRADE_NIGHT_LIVE_CLASSES: empty); merge call: not reached (dry-run)
```

On a dry-run night with git's settings, a clean PR reads `REFUSED` for its class alone,
with `pr_ready: true`. Any other refusal is about the PR. `merge call` always reads
`not reached (dry-run)`.

```bash
kubectl -n upgrade-agent get cm upgrade-lane-state -o jsonpath='{.data.summary}' \
  | jq '{token_permissions, change_lock, merge_step: (.merge_step | del(.facts))}'
```

Where each story 550 rule shows in the state:

| Rule | Field |
|---|---|
| R5 | `records[].gates.blockers`, entries starting `critical alert` (`… belongs to`, `… cannot be traced`, `… names no workload`, `… has no namespace label and the target is cluster-wide`). Alerts that did not block: `records[].gates.alerts_not_blocking.unrelated` and `.cluster`. All firing alerts: `summary.baseline.critical_alerts` (`<alertname> @ <namespace> <subject>`). The target's class: `records[].cluster_wide` |
| R7 | `records[].checks.reference_time`, `records[].checks.main_newer` (`path`, `sha`, `at`), the blocker `checks predate main: …`, or `unreadable: main commits since the head's checks …` |
| R8 | `records[].targets` (consumer directories in place of `kubernetes/shared/components/…`), `records[].via_components` (`<component> -> <consumer>`), no `target-unmapped` blocker for a mapped component |
| R10 | `records[].lane` `LANE-B-AGENT`, `class` `rule-agent`, `rules` containing `ceph-csi-chart` or `ceph-csi-apps` |

```bash
kubectl -n upgrade-agent get cm upgrade-lane-state -o jsonpath='{.data.records}' \
  | jq '.[] | select(.lane=="LANE-A") | {pr, blockers: .gates.blockers, not_blocking: .gates.alerts_not_blocking, main_newer: .checks.main_newer, via: .via_components}'
```

To run it by hand (read-only, writes nothing; gh must be logged in). Without
`--write-state` the tick takes no lock and so can never merge:

```bash
node kubernetes/main/apps/upgrade-agent/shepherd/app/resources/lane-classify.mjs     # the table
node kubernetes/main/apps/upgrade-agent/shepherd/app/resources/run-night.mjs         # tick, no --write-state
```

For one PR, use the [hand run](#the-hand-run-rehearsal) with `--check-only`.

### One evidence line per tick (OP1544)

The state keeps only the last tick of a night. Every tick also writes one JSON object on
one stderr line, schema `haynes.upgrade-night-tick/v1`: the normal end, a paused tick, a
tick that stops because `data.pause` is unreadable, a local run and a failed tick each
write one, after their last write. A run that is refused for its settings (exit 3), a Job
that is killed and a pod that does not start write none. It holds `mode`, `window`
(`local`, `open`), `would_merge` (a PR number or null), `would_merge_broad` (dry-run only),
`why_none`, `merge_step` (`pr`, `verdict`, `chosen`, `merge_call`, `why`, and `pr_refusal`
and `lane_refusal`: the first of each of the step's lists), `owed_work`
(`paused`, `control`, `outstanding` as a count, `revert`), `activity` (`action`, `pr`),
`pilot_first_blocker`, `pilot_shadow` (dry-run only: `checked` and `unchecked` as counts,
`qualifying`, `first_lane_blocker`, `not_checked`, `error`), `verifier` (counts of
candidates, evaluated, verified, failed, not yet, cannot tell, replaced and needs a person), `history`
(`write`, `written`, `events`),
`github_writes`, `github_writes_by_kind`, `counts`, `error`, `state` (`written`, `failed`,
`written; the verifier memory failed`, `not written`, `not written (local run)`,
`error record only`) and `exit`. A count the tick does not have is null, not 0.

The line is built from the summary only. Every string is cut to 640 characters, scrubbed, and
cut to 160. The scrub replaces the shapes it knows: GitHub tokens (also the App tokens of 2026,
`ghs_<app id>_<JWT>`) and JWTs, `Authorization`,
`Bearer` and `Basic` values, `name: value` and `name=value` pairs whose name ends in
`password`, `secret`, `token`, `api-key` or `X-Amz-Signature` (and close variants, also in
JSON and in JSON inside a string), addresses that carry such a pair in their query,
`user:password@host`, URLs, IP addresses and in-cluster service names. It is a second line of
defence and no proof: a secret in another shape passes. Do not put one in a reason. Lists are
capped at 10. The longest possible line is under 4 KiB of plain text and under 12 KiB with any
text (quotes, accents and emoji need more bytes), below the 16 KiB at which containerd splits
a log line. Building it never throws.

```text
{namespace="upgrade-agent", container="night"} |= "haynes.upgrade-night-tick/v1" | json
```

## Revert

The night lane opens and merges its own rollback PR. An attributable failure on a squash
merge made by the lane becomes `verification-failed` in the upgrade history. A later tick
reads that entry before choosing any update and checks ownership in
`upgrade-remediation-state`. A triage claim stops rollback, including a claim under an
older signature that names the same target. `upgrade-lane-state.data.summary.revert`
records the outstanding work and the claim holder when one blocks it.

- The lane's GitHub App uses its normal Contents and Pull Requests write permissions to
  open `night/revert-<PR>` against `main`. The lane compares the original squash and its
  parent by file path, object SHA and mode. The revert is one commit that restores those
  entries, including deletions, on a parent from `main`. If a changed file has since been
  edited, or the branch or PR already exists with a different change, the lane holds
  and records why. A tick that lost its response can read back and reuse the exact PR.
- The classifier awards `lane-revert` only to that exact inverse from the lane's bot on
  the named branch in this repository. The revert runs ahead of the ordinary Renovate
  queue. The usual merge step requires the required checks green and fresh at the
  revert's head, checks for competing shepherd Jobs, and calls squash merge with
  `--match-head-commit`. Merge remains available during the scheduled verification ticks
  after the ordinary upgrade window closes.
- The revert takes `upgrade-change-lock` at its resourceVersion. It can use the live
  lane's post-merge lease for the same PR and squash SHA. Any other active holder blocks
  it. The settle gate allows the affected target to still be unhealthy from the original
  merge, while other changes reaching the scope, dependencies and cluster-wide settling
  still hold the revert. The lane rereads the claim and checks before the merge call.
- After the revert lands, the lane stops ordinary merges for the night. The verifier
  checks the applied revert revision, Ready state, previous image or chart, rollout,
  stable soak, app health and alerts. The history records the revert even while recovery
  is pending. A later Renovate PR for the same package and version is `BLOCKED/reverted`.
  A real regression stays remembered until a person records a `resolved` history
  transition releasing the affected version. Use the recorded event and recovery evidence
  when deciding to release it.
- If the lane cannot confirm that the revert merged within `night.claim.max_work_seconds`
  of the recorded regression or drill request, it records an escalation. The affected
  version stays blocked as `revert-failed` until a person resolves it, while the rest of
  the queue can run on a later night.

For a drill, set `UPGRADE_NIGHT_REVERT_DRILL_PR` on the `upgrade-night` controller in git
to the approved merged PR number. The default is empty. In dry-run the lane records
`would revert (drill)` with the PR and squash SHA and makes no GitHub writes that tick.
For the live acceptance drill, wait for OP556's first live merge, check OP848's responder
claim protection, and name the verified stateless or no-cluster-effect target in OP753
before setting the value. After verified
recovery, clear the setting in git. The next live tick records `drill-cleared`, releasing
the drill version for a later night.

Live rollback requires `night.verify.write_history_events`, `night.claim.write` and the
usual lane token permissions. Git still sets both write switches to `false`. If the
history cannot be written, the lane records `revert owed, cannot write history` and holds
the night. Dry-run prevents opening or merging a revert. See [Kill switch](#kill-switch)
for the effect of pause and suspension on owed rollback and recovery.

## Kill switch

- Set `suspend: true` on the `upgrade-night` controller in git to stop scheduling
  `upgrade-shepherd-upgrade-night` Jobs. With no new Jobs, verification and rollback
  debt waits in `upgrade-ledger`. Use the runtime pause to let those ticks continue.
  A `kubectl` suspend of this CronJob works at once. It also stops the pilot of a run that
  has already started, up to that run's last read of the CronJob, about half a minute before
  the merge call. It survives a reconcile of the Kustomization and of the HelmRelease (tested
  2026-12-29) and ends at the next Helm upgrade of the release, which any merged change to its
  values is. Merging the PR that turns live mode on is such an upgrade: do not suspend first
  and merge after. A suspend also stops the verification and the revert of a merge already
  made, and the revert's 3 hours keep running.
- Set the runtime **pause** in `upgrade-lane-state`:

  ```bash
  kubectl -n upgrade-agent patch cm upgrade-lane-state --type merge -p '{"data":{"pause":"<who> <why>"}}'
  ```

  A nonempty `data.pause` stops new upgrades, routine comments and mirrors, retry
  boxes, and drills. The lane rereads it before the lock take, after the final
  merge guards, and at each PR write. An unreadable control refuses the write.
  Idle ticks report a successful pause in `summary.owed_work`. Ticks with a
  durable lane merge continue verification. Once history contains an attributable
  regression, an exact owed revert can open and merge with the same claim, lock,
  settle, time, provenance and head-bound CI checks as usual. Recovery stays owed
  until verified or escalated. Read `summary.owed_work.outstanding` and the ledger
  for the PR, original squash SHA and pending state. Remove `data.pause` to resume
  ordinary work. The lane's state writes preserve the key.

  The Grafana page Updates then shows "Paused" as the mode of the panel "Night lane"
  (`upgrade_lane_paused` of the `upgrade-exporter`, OP1558), from the first paused tick to
  the first tick after the pause. Beside it stands "Paused since": the last time Prometheus
  saw the lane without a pause (OP1575). A pause set by day shows the next night's first
  tick, not the minute of the patch. The page looks back 90 days, and the series starts on
  2026-12-29. For a longer pause it says "Paused before" and the first day it knows.
  It is display only: no alert and no reminder. The numbers about haynes-ops stay as they
  were when the pause began. The warning `UpgradeDataStale` leaves `upgrade-ledger` out for that time. It
  still fires for `upgrade-lane-state`: a paused lane runs.

- **PR writes only** (story 549): a `halt` in `data.retry_ledger` stops every PR record
  and retry and nothing else. The lane sets it itself in two cases: GitHub reports that a
  record was written under an identity other than `night.pr_record.author`, or GitHub denies
  a write (401, or a 403 that is not a rate limit). To clear it, after
  fixing the cause, remove the key:

  ```bash
  kubectl -n upgrade-agent get cm upgrade-lane-state -o jsonpath='{.data.retry_ledger}' \
    | jq -c '.halt = null' > /tmp/ledger.json
  kubectl -n upgrade-agent patch cm upgrade-lane-state --type merge \
    -p "$(jq -n --rawfile l /tmp/ledger.json '{data: {retry_ledger: ($l | rtrimstr("\n"))}}')"
  ```

## When a tick fails

The tick reports completion and failure with these exit codes.

| Exit | When |
|---|---|
| 0 | The tick finished, including an idle runtime pause. |
| 1 | The tick failed. It writes a best-effort `data.error` and `summary.error` for an exception. |
| 2 | The primary tick state, activity or verifier state write failed. Look for `ERROR upgrade-night: STATE WRITE FAILED` in the Job logs. |
| 3 | Refused before any read: an unknown `UPGRADE_NIGHT_MODE`, an unknown class in `UPGRADE_NIGHT_LIVE_CLASSES`, or `UPGRADE_NIGHT_NOW` set in live mode or with `--write-state`. |

- The Job deadline is 600 seconds. If a merge was refused before the call, the
  step releases the lock or restores the original merge hold for a revert. A
  process killed outright leaves its lease in place. A made or uncertain call
  keeps the post-merge lease. See [The change lock](#the-change-lock).
- `UpgradeNightTickFailed` uses the failed Job condition and the exact CronJob
  controller reference for Jobs created within the last 24 hours. A subsequent
  successful tick clears the alert. The pod's
  `upgrade-agent.haynesnetwork.com/failure-is-the-alert` annotation sends terminal
  Failed pods through that alert. The shared health gate and triage drop them
  from the regression set. A genuine pod regression elsewhere remains eligible.
- `UpgradeNightTickMissing` follows kube-state-metrics' next scheduled time in
  the configured time zone. It fires after a tick is over five minutes late for
  two minutes, or after the schedule metric is absent for two minutes.
- `UpgradeNightSuspended` warns after two minutes of CronJob suspension, even
  when suspension prevents any Job from starting. The metric carries no debt
  information. Inspect `summary.owed_work` and `upgrade-ledger` before deciding
  how to finish outstanding work. Runtime pause still allows a healthy tick.

The lane declares a stateful upgrade or a scoped cluster rollback in
`upgrade-lane-state.data.activity` before calling GitHub. The record names the PR
and head, the exact Flux objects and workload names, and a four-hour expiry.
Verification or a terminal rollback in durable history clears it. A refused
call restores the prior declaration or clears the new one. The responder reads
an active declaration for alerts that started within its lifetime and match
every object in the diagnosis unit. This adds evidence to the diagnosis. The
regression claim still governs the autonomous handoff.

## Known limits

- **Scaled-to-zero state (closed by story 755, first slice).** State evidence also reads
  Deployment/StatefulSet templates and PVCs, including retained claims and zero replicas.
  All three lists must be readable. Ownership follows inventories, Flux/Helm/app labels,
  controller references and claim names; a claim carrying none of those links cannot be
  attributed. Story 755 also waits for backups due through the configured window end
  and reads the Gatus app-check samples through Prometheus (see above).
- R8's map can lag the repository. The selftest workflow runs on changes to the lane,
  `scripts/upgrade-agent/**`, workflows and `.renovate/**`, not on every
  `kustomization.yaml`. A PR that adds a new consumer of a component without touching
  those paths leaves the map short until the next run of `Upgrade Agent Selftests`. Until
  then, a change to that component gates fewer Kustomizations than it reaches. Adding
  `kubernetes/**/kustomization.yaml` to that workflow's paths would close the gap; that is
  a change to the workflow and its check-map entry, and was out of story 550's scope.
- R7 compares commit dates. A squash or rebase merge on GitHub gets the merge time as its
  committer date, so the comparison holds for those. A "Create a merge commit" merge
  brings in branch commits under their old dates, and a path-filtered history may not
  list the merge commit itself. The repository allows merge commits, but none of the 500
  newest commits on main (read 2026-11-11) is one: all are squash merges by `web-flow`.
  If merge commits come into use, R7 needs a comparison by ancestry instead.
- The pilot's merge call and the last check before it are not one step (OP556): a change that
  lands on main in the second between them is not seen.
- GitHub's search can list a merge late (OP556). The tick reads main's newest commits beside
  it, but a merge that neither read shows yet does not hold the pilot.
- A revert is not merged while another change to the same target sits on top of the failed one
  (OP556). The lane escalates and a person decides.
- R5 still resolves a `deployment` alert through its pods (unchanged by story 755).
  A Deployment scaled to zero cannot be traced, so its alert blocks its namespace (fail
  closed).

## Every repository: the fleet report (OP625)

The lane covers this repository only. `scripts/upgrade-agent/fleet_report.py` shows the update
state of every repository of the account: open bot PRs and their age, failing checks, the last
merge, lockfile age, required checks, and the last deploy or build. It only reads and takes
about 25 seconds.

```bash
python3 scripts/upgrade-agent/fleet_report.py            # summary and table
python3 scripts/upgrade-agent/fleet_report.py --verbose  # every field, and why one is unreadable
python3 scripts/upgrade-agent/fleet_report.py --json     # for a dashboard
```

- "unreadable" means that GitHub refused the read or gave no usable answer. It never means zero.
- Run it with a token that can see the private repositories, such as the one in a dev-env
  session. A private repository that the token cannot see is not in the list at all.
- **The output names private repositories.** Keep it out of PRs, issues and workflow logs here.
- No schedule yet, so run it by hand once a week. A schedule needs either the scheduled-work API
  (`agent-run schedule`, which answered 404 on 2026-12-28) or a CronJob with a read-only token
  for all repositories. The token of `haynes-ops-bot` covers this repository only.

## Tests

```bash
node scripts/upgrade-agent/lane-classify-selftest.mjs      # lanes, drift (workflows and shared components), own images, the 27 reviewed PRs, R7/R8/R10
node scripts/upgrade-agent/lane-night-dryrun-selftest.mjs  # (--part 1/4 to 4/4 for one part) the dry-run guarantee, the gates, R5 and R7/R8, the merge step and the lock through the tick, the evidence line (OP1544)
node scripts/upgrade-agent/lane-merge-step-selftest.mjs    # the merge step's refusals, the mergeability re-read, the lock's states and exit paths, the hand-run CLI, the settle gate, the pilot shadow's rules (OP1544)
bash scripts/upgrade-agent/shepherd-stand-aside-selftest.sh  # the shepherd standing aside for a lane change in progress (story 551)
node scripts/upgrade-agent/lane-pr-records-selftest.mjs      # story 549: the record, whose record, the retry's facts, limits and ledger, the GitHub writes and their kinds (OP1544)
bash scripts/upgrade-agent/shepherd-prefilter-selftest.sh    # story 549: vet markers count only from our bot (64 real markers, forged copies)
node scripts/upgrade-agent/lane-history-selftest.mjs         # story 593: the history: events, backfill, comparison, rotation, conflicts, terminal records; OP1604: the release file, who decided, the event, the gate before and after it
node scripts/upgrade-agent/lane-verify-selftest.mjs          # story 553: the verifier on 2026-11-13's merges: each failure mode, not yet, cannot tell, other changes, the pin, practice never in the history; OP1600 on 2026-12-30's objects: older failures, replaced versions, idle runners; OP1601: declared, switched-off and no-proof checks, a vanished series, a failure read twice; OP1631 on 2026-12-31's objects: workloads an operator made, pins found in their files' history, given up without asking; OP1605: two real shared outages, an app updated just before them (also one moment before the others fail), its own regression, a shared part's update, a recovery, apps that were broken long before; OP1604: each fact behind a release
node scripts/upgrade-agent/gatus-map-selftest.mjs            # OP1601: night.verify.gatus_endpoints against every Gatus definition in git (needs flux and yq; about 5 s)
node scripts/upgrade-agent/lane-claim-selftest.mjs           # story 554: one signature on both sides, who claims first, both at once, unreadable claims, the gate's reading on its own clock, a moved signature, triage.sh run, dry-run writes nothing
node scripts/upgrade-agent/lane-summary-selftest.mjs         # story 554: the morning summary: counts first, reverts, waits, plain words, the 05:45 tick, too long, hostile text (--sample prints 2026-11-13 and a busy night)
bash scripts/upgrade-agent/gate-morning-selftest.sh          # story 554: the 06:30 sender: priority -1, no summary, not finished, bytes not characters, three attempts, the missed night, hostile text runs nothing
bash scripts/upgrade-agent/orphan-count-selftest.sh          # story 554: the weekly orphan count is PRs with no lane: 60+ PRs, a paused or stale lane
```

The story 554 suites run the shipped `gate.sh`, `page.sh` and `triage.sh` functions against
`scripts/upgrade-agent/test-fake-cluster.mjs`, a fake `kubectl` and `curl` with the API
server's preconditions (Conflict, AlreadyExists). `test-triage-harness.sh` runs one extracted
triage function. `test-lane-claim-hook.mjs` is the lane's side of a race.

`lane-night-dryrun-selftest.mjs` section 6 runs story 549 through the real tick against a
stubbed GitHub: the steady state (a second identical tick writes nothing), the per-tick cap,
the ledger written before the box, a second failure that blocks, a refused write, a body
or head that changed between the read and the write, a forged record, the token, the
local run, the halt and a pause.

`lane-merge-step-selftest.mjs` reads
`scripts/upgrade-agent/fixtures/merge-step-pr3915-20261111.json`, PR 3915 as the merge
step's reads saw it on 2026-11-11. It and `lane-night-dryrun-selftest.mjs` read
`scripts/upgrade-agent/fixtures/settle-20261110.json` for the settle gate, and it and
`shepherd-stand-aside-selftest.sh` read `scripts/upgrade-agent/fixtures/change-lock-states.json`
(story 551).

Since step 2 these run in CI as `Upgrade Agent Selftests` on pull requests and pushes to
main that touch the shepherd app (`kubernetes/main/apps/upgrade-agent/shepherd/app/**`),
the two shared shell sources the selftests execute (`coordination-lib.sh`,
`respond.sh`), `scripts/upgrade-agent/**`, the `upgrade-exporter`, the dashboard
`updates.json` and their tests (OP1575), any workflow file (for the drift test) or
`.renovate/**`. The workflow runs, one at a time in each job:

- the lane selftests above (classifier, merge step, record format), plus `node --check` and `jq .` on the shipped files;
- the dry-run tick, in parts that run at the same time (OP1638, see below);
- the PR-record suite (story 549), after the record-format suite;
- the shell selftests: `coordination-sig`, `held-audit`, `shepherd-verdict`,
  `shepherd-stand-aside`, `shepherd-prefilter` (story 549), `stale-corpse`, `triage-claim`,
  `gate-morning` and `orphan-count` (story 554) (`scripts/upgrade-agent/*-selftest.sh`);
- the delivery helper's offline suite:
  `python3 -I -B scripts/upgrade-agent/test_deliver_reviewed_pr.py -v`;
- the fleet report's offline suite (OP625): `scripts/upgrade-agent/test_fleet_report.py`;
- the exporter, its alerts and every query of the page "Updates" (OP1575):
  `scripts/tests/upgrade-exporter/run.py`, with a promtool pinned by version and sha256.

**The dry-run tick runs in parts (OP1638).** In one run `lane-night-dryrun-selftest.mjs` takes
about 9 minutes in a session and 11 to 15 in CI, because each tick starts some 60 processes.
`--part 2/4` runs the sections of part 2, and without it all of them run. A section is
`await part(2, '<its name>', async () => { … })` in the test, so it is in exactly one part.

- A new section takes the number of the part with the shortest time. Each part logs its
  sections with their checks and seconds.
- A section reads only what the code outside the sections prepares, never a file or a value
  that another section left.
- Every part goes through the list of all sections. It fails on a section with a number that is
  not a part, a name used twice, a section inside another one, and a section or a part that
  checks nothing.
- The number of parts is `PARTS` in the test, and CI takes the total from its matrix. The parts
  refuse a total that differs, so a part without a job turns the workflow red.

`Upgrade Agent Selftests - Success` passes when every job passed or was skipped. It is
**not** a required check; branch protection is the owner's. The workflow's own entry in
the check map (`upgrade-agent-selftests`) is what keeps the drift test green.

`gatus-map-selftest.mjs` has a workflow of its own, `Gatus map test`, because a change to an
app's check should not start the long lane job. It runs on pull requests that touch a
`*gatus*.yaml`, `kustomization.yaml` or `ks.yaml` of an app, the shared Gatus components, the
rules or the verifier, and on `main` for the same files. It is not a required check either, so
drift can be merged; the run on `main` then turns red, and nobody is paged for it. Only the
night lane itself waits for it, as for every check in the check map, on an update that touches
one of those files.

```bash
node scripts/pr-disposition-test.cjs                        # the labeler truth table, lane tokens included
```

## What later steps add (design, rollout order)

2. Done: the selftest workflow and the labeler mapping. The fingerprint and the pin
   wait are recorded but not used yet.
3. Built (story 549), in dry-run: the per-PR record as one bot comment, the
   comment-author check in the shepherd pre-filter, and the one-retry rule for stalled
   checks.
4. Built (story 554): ownership of a regression signature between the lane, triage and the
   gate; the morning summary at 06:30; the orphan page counting PRs with no lane. The
   alert responder's `rem-*` lane does not honour a claim yet (finding above).
5. OP1236 prepares the dry-run stateless leaf gate and fixtures. OP556 owns the
   first live merge and its exact-head deployment and recovery evidence.
   Then stateful targets and our own images. Story 752 built the live mode, the
   write-capable token, the merge step and the change lock. Story 553 built the read-only
   verifier (practice verdicts in dry-run). Story 753 adds revert by pull request.
   Story 754 covers failure handling and a revert owed while paused. Story 551 added the settle gate, the
   shepherd standing aside and the one-owner rule for ramp PRs.
6. Lane B: work orders, an ask phase and a scheduled phase.
