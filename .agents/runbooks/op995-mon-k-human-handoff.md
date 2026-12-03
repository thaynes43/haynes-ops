# OP995 · Human storage-owner handoff for mon-k

**HOLD execution.** Tom approved the isolated same-identity repair in OP995 journal 10993. The designated human executor and an approved daytime window are outstanding. Fable's signed executor review (10997) rules out Astra Workbench. Independent Fable review of **this exact revision** is pending. Keep the existing k Deployment at one replica, unfenced, reserving TCP 3300 on talosm04. A signature on this document acknowledges delivery of the text only.

This procedure is specific to the internal Rook cluster, Ceph 20.2.4 and Rook v1.21.3. A fresh **k** at its existing endpoint synchronizes from the surviving monitors through the existing Deployment's normal init and start. Rook must never see the port free while it can schedule **m**. The original RocksDB store has a reproducible checksum failure. Its underlying cause is unresolved. Journal 10982 tied the live path to writable XFS on talosm04 and found no active fault in the retained device/kernel evidence.

**Scope.** Only the named human, using their own existing access, may perform the single-Pod admission check or any write below. Astra leads read-only and can call a stop. Tom or the designated storage owner retains incident custody. No dispatch, impersonation, grants, alternative executor route, Job, policy change, reboot, drain, deletion, crash archival, store repair, Ceph membership command, placement/count change, operator restart or GitOps deployment belongs to this procedure. The only fence is the **metadata label on the existing k Deployment**. Changing a monitor timeout can leave failover disabled after the field is restored (10985).

## 1. Human qualification, before a repair window

Record on OP995 the named human, their acknowledgement, the exact reviewed commit and Fable's verdict, the incident owner available at the 30-minute limit, and the approved start/end with timezone. Use a daytime window outside nightly merges. Reserve time for both the fence and the subsequent observation. Keep all addresses, full maps, kernel logs and raw command outputs in private evidence. Put UTC times, comparisons, counts and decisions on OP995.

The designated human extracts **only** this YAML verbatim to a private local file `op995-pod.yaml`. It is a bare Pod with one pre-existing directory, no host namespaces, port, service token, Ceph credentials or automatic store action. Its image digest is the one reported by k on talosm04. The hostname selector uses the scheduler. The helper sleeps immediately, can be finished explicitly, and has a hard lifetime. Keep an existing Pod of this name untouched and stop on a name collision.

```yaml
apiVersion: v1
kind: Pod
metadata:
  name: op995-mon-k-store
  namespace: rook-ceph
spec:
  nodeSelector:
    kubernetes.io/hostname: talosm04
  automountServiceAccountToken: false
  enableServiceLinks: false
  restartPolicy: Never
  activeDeadlineSeconds: 2700
  terminationGracePeriodSeconds: 5
  securityContext:
    seccompProfile:
      type: RuntimeDefault
  containers:
    - name: store
      image: quay.io/ceph/ceph@sha256:6bb1c8a42fbc0bf87938946990b65174466997bc11c31eb5a323225a779fd8f9
      command: ["/usr/bin/python3", "-I", "-B", "-c"]
      args:
        - |
          import signal, sys, time
          signal.signal(signal.SIGUSR1, lambda *_: sys.exit(0))
          time.sleep(2700)
      securityContext:
        runAsUser: 0
        runAsGroup: 0
        privileged: false
        readOnlyRootFilesystem: true
        allowPrivilegeEscalation: false
        capabilities:
          drop: ["ALL"]
          add: ["CHOWN", "DAC_OVERRIDE", "FOWNER"]
      resources:
        requests: {cpu: 10m, memory: 32Mi}
        limits: {cpu: 200m, memory: 128Mi}
      volumeMounts:
        - {name: mon-k, mountPath: /mon-k}
  volumes:
    - name: mon-k
      hostPath: {path: /var/lib/rook/mon-k, type: Directory}
```

**Designated human only, admission qualification.** In the intended context, verify the cluster, human identity, authorization for all required verbs and admission of the exact file. Record the file hash and the effective object privately. Pod security labels and registry allowlisting alone cannot establish admission. Workbench's prior refusal was for Pod creation at RBAC, before admission (10995 and 10997).

```bash
kubectl config current-context
kubectl auth whoami
n() { kubectl -n rook-ceph "$@"; }
n auth can-i patch deployment.apps/rook-ceph-mon-k
n auth can-i get deployment.apps/rook-ceph-mon-k --subresource=scale
n auth can-i update deployment.apps/rook-ceph-mon-k --subresource=scale
n auth can-i create pods
n auth can-i create pods --subresource=exec
```

Stop on the first refusal. Only after all permission checks pass, the named human runs:

```bash
sha256sum op995-pod.yaml
n create --dry-run=server -f op995-pod.yaml -o yaml
```

Require every needed permission and inspect admission output for the same image, single container and volume, node constraint, capabilities, token setting and command. Stop on denial, extra injected access, missing evidence or identity/context mismatch. Never substitute a verb, manifest or identity after a refusal. Successful human dry-run qualifies this manifest only. Stop if a required policy or admission webhook cannot be verified as functioning. The human owner must record the exact-method decision and window before live work. Use the same context, identity, file hash and approved revision throughout.

## 2. Fresh entry gates and observation station

Work in a human Bash shell. Define these read commands. Start a second terminal to watch the operator log, monitor Pods and scheduling events continuously. Collect samples directly from each surviving monitor's own admin socket even while the Rook monitor health loop is paused.

```bash
set -o pipefail
n() { kubectl -n rook-ceph "$@"; }
K=rook-ceph-mon-k
H=op995-mon-k-store
F=ceph.rook.io/do-not-reconcile
c() { n exec deploy/rook-ceph-tools -- ceph "$@"; }
peers() {
  for id in b i j l; do
    n exec "deploy/rook-ceph-mon-$id" -c mon -- ceph --admin-daemon \
      "/run/ceph/ceph-mon.$id.asok" mon_status || return 1
  done
}
inventory() {
  n get deploy,rs,pod,svc,endpointslice -o name || return 1
  n get cm rook-ceph-mon-endpoints -o json |
    jq '.data | {names:(.data|split(",")|map(split("=")[0])|sort),
                 mapped:(.mapping|fromjson|.node|keys),maxMonId,outOfQuorum}'
}
peers
c quorum_status -f json
c mon dump -f json
c mon ok-to-stop k
c status -f json
c health detail
c crash ls
inventory
n get pdb rook-ceph-mon-pdb
n get deploy "$K" -o yaml
n get pod -l app=rook-ceph-mon -o wide
n get cephcluster rook-ceph -o yaml
```

Before the first write and again immediately before fencing, require:

- b/i/j/l independently agree on stable quorum and epoch 19 with b/i/j/k/l mapped to their original endpoints. Compare FSID, peer addresses, k address and Rook node mapping privately against the incident record. Record the election epoch separately. Require four Ready peers, k down with the recorded failure, successful `ok-to-stop k`, continued client I/O, 10/10 OSDs up **and** in, and 265/265 PGs active+clean. Record baseline restart counters, Pod UIDs, crash IDs, health details and PDB (zero allowed). Repeat after a full 45-second health interval.
- Confirm k's existing Deployment UID and template, one replica, label absent, same host-network endpoint on talosm04, TCP 3300 reserved by its scheduled Pod, same hostPath, image, identity/config/keyring mounts and normal chown/mkfs init. Verify TCP reachability from k's running log sidecar to each of the four advertised v2 endpoints (run `n exec deploy/"$K" -c log-collector -- timeout 3 bash -c 'exec 3<>/dev/tcp/"$1"/"$2"' _ "$peer_host" "$peer_port"` for each privately read host/port). Stop on a failed path. The endpoints string contains exactly b/i/j/k/l, with maxMonId 11 and outOfQuorum k. The separate node-mapping history also had g/h at drafting time. Preserve that mapping and compare it for drift. A Pending m canary may exist **only before the fence has taken effect**.
- Use existing authorized host reads to repeat 10982. Resolve all directory components to the actual parent and data path, inspect PID 1 mountinfo including nested mounts, EPHEMERAL, partition and controller. Require the same writable XFS filesystem root on /var, device 259:4, nvme0n1p4 on the Crucial T500 nvme0n1, sufficient space/inodes, healthy SMART counters and no new kernel NVMe reset/timeout, block error, XFS metadata error or shutdown. Record timestamp and retained log coverage. Ambiguous path, missing read or active fault stops reuse.
- Apart from the known Pending canary cycle, require no concurrent maintenance, rollout, failover, responder write, backup touching this path, Rook/Ceph PR or nightly merge in the window. Check Flux Kustomizations/HelmReleases Ready at the reviewed source and no pending change. Confirm ordinary cluster workloads, controllers and node processes cannot start another writer during the swap. Assign a human to watch continuously or use separate visible watches. Lost visibility stops progress.

After those gates pass, record the bounded activity before the first live write: `declare-activity start "OP995 same-identity mon-k repair" --scope rook-ceph,talosm04 --ttl 1h`. Retain its ID. In the approved window, recheck the manifest hash, then `n create -f op995-pod.yaml`. Wait for Running/Ready on talosm04, confirm the effective Pod, volume and actual running imageID. Confirm it is idle, with ample lifetime for the full window. Before fencing, verify the helper tools read-only with `n exec "$H" -c store -- /usr/bin/python3 -I -B -c 'import ctypes, shutil; assert ctypes.CDLL(None).renameat2 and shutil.which("du")'`. A failed helper start or tool check leaves k untouched. Never replace or delete a failed helper in this procedure.

## 3. Fence, then release k's port

Record UTC and start the **30-minute fence clock** at the label write. The label stops the entire Rook monitor health loop. All four independent peer reads and storage gates continue at least every 45 seconds until handback. Apply each write separately after its preceding evidence has been read.

```bash
n label deploy "$K" "$F=true"
n logs deploy/rook-ceph-operator --timestamps --since=10m
inventory
```

Require a **new**, post-label operator skip of the mon health check explicitly naming the do-not-reconcile label and k alone. Observe completion/cleanup of the preceding failover attempt. Verify no canary Deployment or Pod (including Pending/terminating), no replacement controller capable of creating one, no m Service/EndpointSlice, no m in the endpoints ConfigMap, mapping or monmap. Confirm k still holds its port, no other fence, and all baseline gates. If m persists, leave it alone and keep k scheduled. A label readback or a gap between canary attempts cannot substitute for the skip log. [Rook v1.21.3 monitor health check](https://github.com/rook/rook/blob/v1.21.3/pkg/operator/ceph/cluster/mon/health.go)

```bash
n scale deploy "$K" --current-replicas=1 --replicas=0
n get deploy "$K" -o json
n get pod -l app=rook-ceph-mon,mon=k -o wide
inventory
```

In the observation terminal, keep the monitor Pod watch open across scale-down. Use these read-only views for Pod reservations, overlapping mounts and the owner/replica state of monitor controllers. A watch disconnect restarts the full two-interval observation.

```bash
n get pods -l app=rook-ceph-mon -w -o wide
```

```bash
kubectl get pods -A --field-selector spec.nodeName=talosm04 -o json |
  jq '.items[] | {ns:.metadata.namespace, pod:.metadata.name,
      hostNetwork:.spec.hostNetwork, paths:[.spec.volumes[]?.hostPath.path // empty],
      hostPorts:[.spec.containers[].ports[]?.hostPort // empty]}'
n get deploy,rs -l app=rook-ceph-mon -o wide
```

Start the quiescence timer **after the last k Pod, including Terminating, disappears**. Observe continuously for two complete 45-second checks (at least 90 seconds). Require replicas desired/actual zero, zero k Pods throughout, recurring skips, unchanged endpoints, no m, no other port claimant, and stable peers/storage. Inspect all talosm04 Pod specs and runtime/host process evidence through the existing reader. Check for hostPaths equal to, above or within mon-k, processes using those mounts, open files under the store and listeners on k's port. The idle reviewed helper is the sole intentional maintenance mount. Identify broader mounts and rule out writers. The absence of k Pods alone cannot prove the store is offline. On ambiguity, keep the fence and stop.

## 4. Park the entire stopped directory, prove identity, then create the empty directory

Define the following function in the human terminal. It uses the helper's Python and GNU du, a fixed parent and fixed sibling names. The rename uses Linux `renameat2(RENAME_NOREPLACE)` on one open parent fd. It cannot copy across devices or overwrite an existing sibling. The stamp records device, inode, numeric UID/GID, mode, directory size, mtime and whole-tree allocated bytes. A rename can legitimately change ctime. There is no RocksDB open, deletion or recursive ownership change.

```bash
store() {
  n exec -i "$H" -c store -- /usr/bin/python3 -I -B - "$@" <<'PY'
import ctypes, json, os, stat, subprocess, sys

active = "data"
kept = "data.op995-original"
parked = "data.op995-unused"
parent = os.open("/mon-k", os.O_DIRECTORY | os.O_NOFOLLOW)
os.fchdir(parent)
dev = os.fstat(parent).st_dev

def require(test, message):
    if not test:
        raise SystemExit(message)

def directory(name):
    s = os.lstat(name)
    require(stat.S_ISDIR(s.st_mode) and s.st_dev == dev, "unexpected directory/device")
    return s

def stamp(name):
    s = directory(name)
    size = subprocess.check_output(["du", "-sx", "-B1", "--", name]).split()[0]
    return [s.st_dev, s.st_ino, s.st_uid, s.st_gid, stat.S_IMODE(s.st_mode),
            s.st_size, s.st_mtime_ns, int(size)]

def rename(src, dst):
    directory(src)
    libc = ctypes.CDLL(None, use_errno=True)
    result = libc.renameat2(parent, src.encode(), parent, dst.encode(), 1)
    if result != 0:
        err = ctypes.get_errno()
        raise OSError(err, os.strerror(err), dst)
    os.fsync(parent)

def absent(name):
    require(not os.path.lexists(name), "occupied path: " + name)

require((os.major(dev), os.minor(dev)) == (259, 4), "wrong filesystem")
op = sys.argv[1]
if op == "before":
    absent(kept)
    absent(parked)
    directory(active)
    directory(active + "/store.db")
    print(json.dumps(stamp(active)))
elif op == "park":
    absent(parked)
    expected = json.loads(sys.argv[2])
    require(stamp(active) == expected, "original changed")
    rename(active, kept)
    require(stamp(kept) == expected, "preserved proof failed")
    absent(active)
elif op == "prove":
    require(stamp(kept) == json.loads(sys.argv[2]), "preserved proof failed")
    print(json.dumps(stamp(kept)))
elif op == "empty":
    expected = json.loads(sys.argv[2])
    require(stamp(kept) == expected, "preserved proof failed")
    absent(active)
    os.mkdir(active, 0o700)
    os.chown(active, expected[2], expected[3])
    os.chmod(active, expected[4])
    os.fsync(parent)
    fresh = stamp(active)
    require(not os.listdir(active) and fresh[1] != expected[1] and
            fresh[2:5] == expected[2:5], "new directory proof failed")
    print(json.dumps(fresh))
elif op == "unused":
    require(stamp(kept) == json.loads(sys.argv[2]), "preserved proof failed")
    require(stamp(active) == json.loads(sys.argv[3]) and not os.listdir(active),
            "active directory differs from verified empty directory")
    rename(active, parked)
elif op == "restore":
    expected = json.loads(sys.argv[2])
    absent(active)
    require(stamp(kept) == expected, "preserved proof failed")
    rename(kept, active)
    require(stamp(active) == expected, "restored proof failed")
else:
    raise SystemExit("unknown operation")
PY
}
```

With k stopped and the gates still passing, inspect the helper's mountinfo and space first:

```bash
n exec "$H" -c store -- cat /proc/self/mountinfo
n exec "$H" -c store -- df -h /mon-k
n exec "$H" -c store -- df -i /mon-k
```

Match the mount root `/lib/rook/mon-k` on the verified /var filesystem to `/mon-k`, XFS rw, 259:4. Require no submounts in the tree, no symlinks along the host path, and neither sibling present. Keep the helper and human session exclusive. Run **one line at a time**. Stop on every error, empty capture, failed proof or lost response. Inspect layout read-only after an interruption; never repeat a write on the assumption that it failed.

```bash
ORIGINAL=$(store before)
printf '%s\n' "$ORIGINAL"
store park "$ORIGINAL"
store prove "$ORIGINAL"
FRESH=$(store empty "$ORIGINAL")
printf '%s\n' "$FRESH"
store prove "$ORIGINAL"
```

Save both stamps privately, including the original size. Read back the preserved sibling and the empty active directory before requesting any start. Confirm the active inode is different and ownership/mode match. Keep the verified original sibling offline. A sibling on this filesystem preserves the original through the repair but shares the device's failure domain.

## 5. Start the existing k once and hand health monitoring back to Rook

Immediately recheck all four peers, the storage gates, the skip and absence of m/writers. Record the fresh-start boundary **before** issuing the following command. Once issued, treat k as potentially started even if the client loses the response.

```bash
n scale deploy "$K" --current-replicas=0 --replicas=1
n get pod -l app=rook-ceph-mon,mon=k -o wide
n logs deploy/"$K" -c init-mon-fs --timestamps
n logs deploy/"$K" -c mon --timestamps
peers
c quorum_status -f json
```

Verify the Pod is owned by the same Deployment on talosm04 and reserves TCP 3300. Observe normal chown/mkfs on the new directory, peer sync, then actual quorum. A scheduled or Ready Pod alone does not establish rejoin. Give k **10 minutes from Pod start** to join, within the 30-minute total fence budget (including scheduling). A single election at rejoin can be expected. A climbing election epoch, a new checksum/I/O error, two or more mon-container restarts, or a missed join deadline invokes the failed-start branch below.

Only after peers confirm b/i/j/k/l in quorum on the unchanged map and endpoint, k holds its port, the five Pods are Ready, the storage gates pass and m is absent:

```bash
n label deploy "$K" "$F-"
n logs deploy/rook-ceph-operator --timestamps --since=5m
inventory
n get pdb rook-ceph-mon-pdb
```

Require a normal **post-removal** Rook health pass observing k back in quorum, cleared outOfQuorum and the mon PDB allowing one disruption. Record log times and the fence duration. If Rook handback cannot be verified, keep OP995 open under human ownership. Never remove the fence solely because time expired.

## Stop and rollback by phase

| State at stop | Human action |
| --- | --- |
| Before port release | Do not scale. Keep k scheduled on talosm04 holding 3300. If this window added the fence, confirm original layout, same k reservation and no competing identity before removing only that label and observing the normal Rook loop. If uncertain, hand off fenced. |
| k stopped, fresh start **never issued**, stable peers and sound disk | Keep the fence, zero Pods and the writer exclusion. If the original was never renamed, verify its original layout. If parked, verify the saved stamp with `store prove "$ORIGINAL"`. If the verified unused empty directory exists, run `store unused "$ORIGINAL" "$FRESH"` to park it intact. With the active name absent, run `store restore "$ORIGINAL"`. Verify original identity/metadata/size at the active path. Only for an explicitly chosen return to the known corrupt 4/5 baseline, run `n scale deploy "$K" --current-replicas=0 --replicas=1`. Confirm the old k Pod is again scheduled on talosm04 **holding its port**, then remove the fence and observe Rook as above. An unproven or partially created directory stays in place for the incident owner. |
| Peer loss, lost quorum, OSD down/out, unclean PG, device fault, m/endpoint or map drift, competing writer, failed proof or lost visibility | Freeze at the current phase, preserve all directories, record fence/replicas/port and last peer evidence. With quorum lost stop all writes. Do not automatically restore, start a voter or release a free port. Hand the condition directly to the incident owner. |
| Fresh start issued and failed while fenced | Never restart the stale voting store. If b/i/j/l still form stable quorum and a fresh `c mon ok-to-stop k` permits it, stop **only fresh k** using `n scale deploy "$K" --current-replicas=1 --replicas=0`. Confirm zero k Pods, no writer, label still present and m absent. Preserve both directories. If stopping k cannot be shown safe, freeze and hand off its actual state. |
| Fence reaches 30 minutes or the window ends earlier | End further repair attempts. Explicitly transfer the current paused health loop to the incident owner with timestamps, both directory states, k replicas/port, quorum and next observation due. Continue human monitoring through acknowledged transfer. Keep the fence while the port is free. |
| Degradation after unfencing | Stop the acceptance clock and hand the observed state to the incident owner. A second repair or return to the original store is outside this window. |

When host-side work and its evidence collection have ended, finish the idle helper using `n exec "$H" -c store -- /usr/bin/python3 -I -B -c 'import os, signal; os.kill(1, signal.SIGUSR1)'`. Verify its container has terminated. On an interrupted window its deadline bounds the mount's active use. Leave the terminal Pod record and both stores in place. The helper's lifetime does not govern the Rook fence.

## Acceptance evidence and follow-up

From the first confirmed **unfenced normal Rook pass**, sample at 0, 45, 90 seconds and every 45 seconds through **at least 10 elapsed minutes** (the 630-second sample). Use `peers`, `c quorum_status -f json`, `c status -f json`, `c health detail`, `c crash ls`, `inventory`, mon Pods with UIDs/restart counters and the mon PDB. Compare with the saved baseline and watch events between samples. Require all of the following throughout:

- b/i/j/k/l in quorum, stable elections, same FSID, endpoint, five map names and epoch 19, maxMonId 11, outOfQuorum clear. Five Ready mon Pods, zero new mon crashes/restarts, no m or canary and no MON_DOWN.
- All 10 OSDs up/in, all 265 PGs active+clean, client I/O continuing, PDB disruptionsAllowed 1, no new filesystem or checksum fault. Include the final kept directory name and verified size from `store prove "$ORIGINAL"` before finishing the helper.
- Post the time range, samples, Rook handback and retained-store proof on OP995. End the declared activity with `declare-activity end <activity-id>` after successful observation, or account for it explicitly in an acknowledged incident handoff. Ten minutes establishes provisional 5/5 recovery.

Assign the **24-hour readback** to the named storage owner with its UTC due time. Use interval telemetry, Pod UID/restart history, quorum/elections, health history and crash records across the full period to verify uninterrupted five-member quorum and no new k crash or restart. A single end snapshot or a gap in coverage leaves that evidence outstanding. Recheck the disk and storage indicators and record cause as observed store corruption with underlying disk cause undetermined unless new evidence explains it. OP995 remains open for the follow-up and its separate crash-disposition/alert-clearance acceptance. The original stays preserved.

Review lineage on OP995: Astra 10976, Fable 10977 and signature 10978, Astra disposition 10979, device evidence 10982, fence restriction 10985, Tom's scoped approval 10993, executor refusal 10995 and signed Fable handoff 10997.
