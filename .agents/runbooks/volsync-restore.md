# VolSync restore runbook (AWS/restic)

This repo uses VolSync (restic) to back up and restore PVCs (commonly to S3-compatible storage like AWS).

The common pattern in this repo is defined in:
- `kubernetes/shared/components/volsync/aws/aws.yaml` (ExternalSecret + `ReplicationSource` + `ReplicationDestination`)
- `kubernetes/shared/components/volsync/aws/claim.yaml` (PVC with `dataSourceRef` pointing at `ReplicationDestination`)

## Concepts (so the steps make sense)

- **`ReplicationSource`**: runs scheduled backups from a **source PVC** to the restic repo.
- **`ReplicationDestination`**: runs *manual* restores from the restic repo into a PVC.
- **Initial population vs in-place restore**:
  - **Initial population** is done by creating the PVC with `spec.dataSourceRef` pointing at `ReplicationDestination` (see `claim.yaml`).
  - **In-place restore** (most common ops case) is done by patching `ReplicationDestination.spec.restic.destinationPVC` to the *existing* PVC and triggering a manual restore.

## Model tips: MCP tool calls to use (avoid guesswork)

This repo’s Cursor environment cannot reach the cluster directly via shell, but the model can inspect cluster state via the Kubernetes MCP server (`user-kubernetes-mcp-server`). Use MCP calls to:

- **Find the namespace/app/PVC quickly**
  - Use `pods_list` then filter by pod name when the user provides it (e.g. `plex-...`), or use `resources_list` with `namespace` and label selectors if known.
- **Fetch VolSync objects and their status/conditions**
  - `resources_list` with `apiVersion: volsync.backube/v1alpha1` and `kind: ReplicationSource` / `ReplicationDestination`
  - `resources_get` to read the full object and inspect:
    - `spec.restic.*` (`destinationPVC`, `restoreAsOf`, `previous`, `enableFileDeletion`, cache settings)
    - `status.conditions[]` (`reason`, `message`, `Synchronizing`)
- **See restore mover pods and logs**
  - `resources_list` (`apiVersion: v1`, `kind: Pod`, `namespace: <NS>`, `labelSelector: app.kubernetes.io/created-by=volsync`)
  - `pods_log` to tail logs from the *current* mover pod
  - `pods_get` to confirm mover pod mounts the intended `claimName` and has the intended env vars (e.g. `RESTORE_AS_OF`)
- **Understand failures without loops**
  - `events_list` (scoped to the namespace) for attach/resize/permission errors
  - `resources_get` for `batch/v1 Job` (`volsync-dst-<rd>`) to see backoff/retries and template env

Safety / guardrails for models:
- **Never fetch Secrets** with MCP (`resources_get` on `kind: Secret`) in normal operation; treat repo credentials as sensitive. Prefer reading `ReplicationSource/ReplicationDestination` which reference the secret name.
- **Always limit scope**: prefer `resources_list` with `namespace` and (when possible) `labelSelector` to avoid huge outputs.
- If you see multiple mover pods with `Error` after a Job replacement, use MCP to identify the **newest running** mover pod and tail logs there; old pods can show `Error` as they terminate.

## Pre-flight checklist (always do this first)

Identify the namespace/app/PVC and confirm VolSync objects exist.

```bash
NS=<namespace>
APP=<app>  # often the helmrelease name

kubectl -n "$NS" get pvc
kubectl -n "$NS" get replicationsource,replicationdestination
```

If you don’t know the VolSync names, they usually follow the component convention:
- `ReplicationSource`: `${APP}-aws`
- `ReplicationDestination`: `${APP}-dst`

Also identify the workload that must be stopped to release the PVC:

```bash
kubectl -n "$NS" get deploy,sts -l "app.kubernetes.io/name=$APP"
```

## Standard restore (PVC size not changing)

### 1) Stop GitOps for this app (prevents Flux/Helm reverting your operational patches)

This repo is GitOps-first, but restores are an *operational* action. Suspend only what’s needed, then resume.

```bash
kubectl -n "$NS" patch kustomization "$APP" --type merge -p '{"spec":{"suspend":true}}'
kubectl -n "$NS" patch helmrelease "$APP" --type merge -p '{"spec":{"suspend":true}}'
```

### 2) Scale the workload to 0 (must release the PVC)

```bash
kubectl -n "$NS" scale deployment "$APP" --replicas=0
kubectl -n "$NS" get pods -l "app.kubernetes.io/name=$APP" -w
```

Wait until there are **no** app pods running.

### 3) Trigger restore into the existing PVC

Pick **one** restore selector:

- **Time-based**: restore the most recent snapshot as-of a timestamp (recommended)
  - Use RFC3339, ideally with `Z` (UTC).
- **Relative**: restore the Nth previous snapshot (`previous: 1` = “one back”)

Also decide whether you need `--delete`:
- **`enableFileDeletion: true`** passes `restic restore --delete` (recommended when corruption/stray files exist).

Critical detail:
- **Always set `spec.restic.destinationPVC` when you want an in-place restore.**
  - If `destinationPVC` is not set, VolSync may restore into a **temp destination PVC** (often named like `volsync-<app>-dst-dest`), and your workload will come back still using the **old/corrupt PVC**.
  - If unsure, validate by checking the mover pod mounts `claimName: <APP>` (see validation section).

```bash
RD="${APP}-dst"
PVC="$APP"

# Option A: restore-as-of (recommended)
ASOF="2026-02-20T12:00:00Z"

kubectl -n "$NS" patch replicationdestination "$RD" --type merge -p "{
  \"spec\": {
    \"restic\": {
      \"destinationPVC\": \"$PVC\",
      \"restoreAsOf\": \"$ASOF\",
      \"enableFileDeletion\": true
    },
    \"trigger\": {\"manual\": \"restore-$(date +%Y%m%d-%H%M%S)\"}
  }
}"

# Option B: restore Nth previous snapshot (comment Option A if using this)
# kubectl -n "$NS" patch replicationdestination \"$RD\" --type merge -p '{
#   "spec": {
#     "restic": {
#       "destinationPVC": "'"$PVC"'",
#       "previous": 2,
#       "enableFileDeletion": true
#     },
#     "trigger": {"manual": "restore-'"$(date +%Y%m%d-%H%M%S)"'"}
#   }
# }'
```

### 4) Watch restore progress (Linux/macOS)

Find the mover pod created by the restore Job:

```bash
kubectl -n "$NS" get pods -w
kubectl -n "$NS" get pods -l "job-name=volsync-dst-$RD"
```

Stream mover logs:

```bash
POD="$(kubectl -n "$NS" get pods -l "job-name=volsync-dst-$RD" -o name | head -n1 | cut -d/ -f2)"
kubectl -n "$NS" logs -f "$POD" --all-containers
```

Wait for Job completion:

```bash
kubectl -n "$NS" wait --for=condition=complete "job/volsync-dst-$RD" --timeout=2h
```

If the Job is already gone (cleanup) but you saw `=== Done ===` in mover logs, treat that as normal. Confirm success via:
- `ReplicationDestination.status.latestMoverStatus.result` is `Successful`
- `ReplicationDestination.status.lastManualSync` matches your manual trigger value
- `ReplicationDestination.status.lastSyncTime` updated

### 5) Bring the app back and resume GitOps

```bash
kubectl -n "$NS" scale deployment "$APP" --replicas=1
kubectl -n "$NS" get pods -l "app.kubernetes.io/name=$APP" -w

kubectl -n "$NS" patch helmrelease "$APP" --type merge -p '{"spec":{"suspend":false}}'
kubectl -n "$NS" patch kustomization "$APP" --type merge -p '{"spec":{"suspend":false}}'
```

## Advanced restore: “PVC grew / ran out of space” + cache PVC resize failure

### Symptom

`ReplicationDestination` shows an error like:

- `persistentvolumeclaims "volsync-dst-<rd>-cache" is forbidden: only dynamically provisioned pvc can be resized ... storageclass ... must support resize`

This happens when:
- `ReplicationDestination.spec.restic.cacheCapacity` increased (e.g., `50Gi -> 100Gi`), **and**
- the cache storageClass (often `openebs-hostpath`) **does not support expansion**.

### Seamless fix (avoid try/fail loops)

1) **Ensure the app is scaled to 0** (PVC must be free).
2) **Delete the restore Job** if it exists (so it can be recreated cleanly).
3) **Delete the destination cache PVC** so VolSync recreates it at the desired size.
4) Re-trigger the restore.

```bash
NS=<namespace>
APP=<app>
RD="${APP}-dst"

# 1) stop workload
kubectl -n "$NS" scale deployment "$APP" --replicas=0

# 2) stop any in-flight restore
kubectl -n "$NS" delete job "volsync-dst-$RD" --ignore-not-found=true

# 3) delete cache pvc so it can be recreated at new cacheCapacity
kubectl -n "$NS" delete pvc "volsync-dst-$RD-cache"

# (optional) if backups start failing for the same reason, do the source cache too:
# kubectl -n "$NS" delete pvc "volsync-src-${APP}-aws-cache"

# 4) re-trigger restore (standard section)
```

### Validate the restore is targeting the correct PVC and time

When the new mover pod appears, verify:
- it mounts `claimName: <APP>` (the *real* PVC)
- it has `RESTORE_AS_OF` set (or `SELECT_PREVIOUS` set) as intended

```bash
POD="$(kubectl -n "$NS" get pods -l "job-name=volsync-dst-$RD" -o name | head -n1 | cut -d/ -f2)"
kubectl -n "$NS" get pod "$POD" -o yaml | grep -n -E 'claimName:|RESTORE_AS_OF|SELECT_PREVIOUS|RESTORE_OPTIONS'
```

## Common failure modes + quick checks

- **No mover pod appears after patching `ReplicationDestination`**
  - Check status/conditions:
    - `kubectl -n "$NS" get replicationdestination "$RD" -o yaml | grep -n -E 'reason:|message:|Synchronizing'`
  - Check events:
    - `kubectl -n "$NS" get events --sort-by=.lastTimestamp | tail -n 50`

- **Multi-attach / PVC still in use**
  - Ensure the workload is truly down and pods are gone.
  - Watch events for `Multi-Attach error for volume`.

- **Wrong snapshot restored**
  - Confirm mover pod env shows `RESTORE_AS_OF` or `SELECT_PREVIOUS`.
  - Confirm logs show the snapshot timestamp you intended.

- **Windows vs Linux tooling**
  - On Linux/macOS, use `grep` not `findstr`.


## Practice restore beside the live volume

Proves that a backup can be restored. The live app keeps running and nothing live is
changed. First done on 2026-12-29 for `home-assistant` (OP560). For a database, see
[cnpg-restore.md](cnpg-restore.md).

### What is proved, and what is not

| | Status |
|---|---|
| The VolSync backup of the `home-assistant` volume | Proved on 2026-12-29 |
| Recovery of the CNPG cluster `ytdrivarr-postgres16` | Proved on 2026-12-29 |
| Home Assistant's own backup files | **Not proved.** There is no record of a restore. |
| Every other volume and database | **Not proved.** Same method, but not tried. |

### The objects

The exact files are in commit `0b49e568a` (#5635). Commit `7130ee5d4` (#5636) removed them.
To bring them back on a new branch:

```bash
git revert 7130ee5d4     # adds both Flux Kustomizations again
```

First compare them with the live app: size, storage classes, repository Secret, database
image and `serverName`. Drop the half you do not need.

The volume part is a `ReplicationDestination` and a new claim filled from it:

```yaml
apiVersion: volsync.backube/v1alpha1
kind: ReplicationDestination
metadata:
  name: home-assistant-restore-test
spec:
  trigger:
    manual: restore-once
  restic:
    repository: home-assistant-volsync-aws-secret   # the Secret that is already there
    copyMethod: Snapshot                            # the rest as in the live app's -dst
    # no destinationPVC: VolSync then restores into a claim it creates itself
---
apiVersion: v1
kind: PersistentVolumeClaim
metadata:
  name: home-assistant-restore-test                 # no prune-disabled annotation
spec:                                               # size and class as in the live claim
  dataSourceRef:
    kind: ReplicationDestination
    apiGroup: volsync.backube
    name: home-assistant-restore-test
```

Rules for the objects:

- Same namespace as the app, in a Flux Kustomization of their own, with `prune: true` and
  `wait: false`. Nothing depends on it.
- Do not use the shared volsync component. It adds a `ReplicationSource`, which writes to
  the live repository, and a claim that Flux never deletes.
- Give everything its own `app.kubernetes.io/name`.

### When

Between 06:00 and 21:00 New York time.

- **First safe hour, 06:00:** the nightly backups and the upgrade night lane are done.
- **Last safe hour to start, 21:00:** the restore holds a shared restic lock. A backup can
  run beside it, but the `forget` and `prune` after a backup cannot. The unlock job runs at
  23:45 and the backup at 00:00. Everything must be finished before that.

### Steps

1. Merge the PR that adds the objects. Then run
   `flux reconcile kustomization cluster-apps -n flux-system --with-source`.
2. Follow it with `scripts/restore-proof/restore_proof.py status`.
3. Run `restore_proof.py volume`, and `restore_proof.py database` for the database.
4. Delete the check Job:
   `kubectl delete job home-assistant-restore-test-check -n home-automation`.
5. Merge the PR that removes the objects, and reconcile again.
6. `restore_proof.py leftovers` must print `leftovers: 0`.

Build the removal branch on `main` **after** the first PR is merged. A branch stacked on the
first PR removes nothing once that PR is squash-merged.

### What the scripts check

`scripts/restore-proof/` prints counts, sizes, times and digests, never file contents. The
object names are constants at the top of `restore_proof.py`.

- `volume` starts a read-only, unprivileged Job on the restored claim, then runs the same
  count in the live pod. It compares files, sizes and folders, and digests of all files
  that were not touched for a week. Files over 5 MiB are compared by name, size and time
  only. It checks that the key files exist and that the `.storage` files parse. It runs
  SQLite's quick check on a copy of the recorder, and compares the recorder rows from the
  hour that ends 10 minutes before the backup.
- `database` compares the rows of every table.
- `leftovers` lists whatever still exists.

### Measured on 2026-12-29

| | |
|---|---|
| Restored volume | 21.2 GB, 15,110 files |
| Volume restore | 5 min 8 s |
| Check Job | about 3 min |
| Database, creation to Ready | 58 s |
| From the first merge to the removal merge | 11 min |
| Download from S3 | about 15.5 GiB |

Result: the 13,862 files untouched for a week matched on both sides, 13,846 of them by
content too. The recorder passed its check. Both sides had 17,558 recorder rows for the hour
that was compared.

### What a repeat costs

One repeat downloads about 15 GiB from AWS S3, which charges for downloads. Nearly all of it
is the volume; the database is about 11 MiB. Once a year is about 15 GiB, once a quarter
about 60 GiB a year. Each repeat also needs two PRs and about 20 GB of free space on Ceph
while it runs. No schedule is set.

### Traps

- **`Successful` is not proof.** VolSync also reports it when it finds no backup and
  restores nothing. Only the comparison counts.
- **Two critical alerts can page.** `VolSyncVolumeOutOfSync` fires when a first restore runs
  longer than 15 minutes. `PersistentVolumeClaimStuckPending` fires when the new claim is
  Pending for 20 minutes, and it is Pending until the restore ends. Run `declare-activity`
  first.
- **Never remove the objects while the restore runs.** VolSync does not delete its
  out-of-sync metric. If the object goes while the value is 1, the alert stays until the
  VolSync controller restarts.
- **Do not suspend the test Kustomization.** Flux does not prune a suspended one.
- **A killed restore leaves a lock.** The 23:45 job clears it and sends
  `VolSyncStaleLockCleared`.

### Known limits

- The restored recorder ended 32 seconds before the backup time. A disk snapshot probably
  misses data that is still in memory. That cause is not proved.
- File owners and permissions were not compared.
- Home Assistant was not started from the copy.
