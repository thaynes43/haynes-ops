# OP219 home approval app installation

Tom’s installation approval is required. The four held drafts are [1. Portal](https://github.com/thaynes43/haynes-ops/pull/5714), [2a. Ledger, seed and egress](https://github.com/thaynes43/haynes-ops/pull/5715), [2b. Keeper](https://github.com/thaynes43/haynes-ops/pull/5718) and [3. Sign-up](https://github.com/thaynes43/haynes-ops/pull/5716). Record the verified image pins, applied Flux revisions and readiness, and Tom’s iPhone acceptance separately.

## Before installation

Verify the exact portal and operator/keeper image digests against the signing and verification jobs for dev-env main `ba4a1d86`. Requalify any changed image and its arguments. Stage 2b and stage 3 are held in CI while the required values are pending. [Signed publish](https://github.com/thaynes43/dev-env/actions/runs/52855554480)

The live Kyverno policy objects were not read. An authorized installer dry-runs the rendered manifests on the target cluster before each approved stage, with that stage’s inputs. HelmRelease admission does not exercise workload policies, so also dry-run the rendered keeper and operator Deployments. Use the following from the repository root.

```bash
set -o pipefail
base=kubernetes/main/apps/dev-env-system
dry_run() {
  for path in "$@"; do
    kustomize build "$base/$path" |
      yq 'select(.kind != "ConfigMap" or .metadata.name != "dev-env-approval-push")' - |
      kubectl apply --server-side --dry-run=server --force-conflicts --field-manager=kustomize-controller -f - || return
  done
}
dry_run crds/app portal/app                         # 1
dry_run . approval-push/app network/app              # 2a
dry_run keeper/app                                   # 2b
dry_run operator/app                                 # 3 operator, before sign-up
dry_run portal/app                                   # 3 portal, after operator Ready
# Only before the ledger exists and with approval to impersonate the Flux applier.
kubectl --as=system:serviceaccount:flux-system:kustomize-controller apply --server-side --dry-run=server --force-conflicts --field-manager=kustomize-controller -f "$base/approval-push/app/ledger.yaml"

chart_dir=$(mktemp -d)
helm pull oci://ghcr.io/bjw-s-labs/helm/app-template --version 5.5.2 --destination "$chart_dir"
chart="$chart_dir/app-template-5.5.2.tgz"
dry_run_deployment() {
  local component="$1"
  yq 'explode(.) | .spec.values' "$base/$component/app/helmrelease.yaml" |
    helm template "dev-env-$component" "$chart" -n dev-env-system -f - |
    yq 'select(.kind == "Deployment")' - |
    kubectl apply --server-side --dry-run=server --force-conflicts --field-manager=helm -f -
}
dry_run_deployment keeper                             # 2b
dry_run_deployment operator                           # 3 operator
```

Use the chart version from the matching OCIRepository if it has moved. The first 2a preflight evaluates existing bindings. Verify the new binding and policy type check after reconcile. Flux’s `IfNotPresent` skips the existing ledger before dry-run/apply, and `prune: disabled` preserves it. An explicit re-apply of the existing ledger is refused.

## 1. Home app without push

Verify the Ask CRD is established and includes `status.closure` before the later operator rollout. The signed portal mounts `{"enabled":true}` beside `asks.json`. Its existing policy allows the operator’s exact DNS name and TCP 8443.

```sh
show_flux() {
  kubectl -n dev-env-system get kustomization "$@" -o json |
    jq -r '(.items // [.])[] | [.metadata.name, .status.lastAppliedRevision, (.status.conditions[] | select(.type=="Ready").status)] | @tsv'
}
show_flux dev-env-crds dev-env-v2-portal
kubectl get crd asks.coordination.dev-env.haynesops.com -o jsonpath='{.status.conditions[?(@.type=="Established")].status}{" "}{.spec.versions[0].schema.openAPIV3Schema.properties.status.properties.closure.properties.reason.enum}{"\n"}'
kubectl -n dev-agents rollout status deployment/dev-env-v2-portal --timeout=5m
kubectl -n dev-agents get pods -l app.kubernetes.io/name=dev-env-v2-portal -o custom-columns=NAME:.metadata.name,IMAGE:.status.containerStatuses[*].imageID
kubectl -n dev-agents get cm dev-env-v2-portal-config -o json | jq -c '.data["approval-app.json"] // "absent" | if .=="absent" then . else fromjson | {enabled,enrollment:has("vapidPublicKey")} end'
kubectl -n dev-agents logs -l app.kubernetes.io/name=dev-env-v2-portal -c portal --since=10m --tail=-1 --prefix | rg 'portal_approval_app_opened'
```

Tom opens `https://dev-env-v2.haynesops.com/portal/projects/dev-env/environments/internal/asks/open` once on the home network. Match his confirmed time and visit to `subject_sha256` in the filtered log. Use that verified digest in Git for 2b and 3. Keep the raw Authentik subject out of Git. Verify the open list and Home Screen assets before notification enrollment.

## 2a. Ledger, seed and Apple egress

Wait for `dev-env-approval-push` and `dev-env-network` to be Ready at the approved revision, the ExternalSecret Ready, the guard current with no type warnings, both Roles and bindings present, and the exact Apple HTTPS rule active. Only then proceed to 2b.

```sh
show_flux dev-env-approval-push dev-env-network
kubectl -n dev-env-system get externalsecret dev-env-approval-push-keys -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}{"\n"}'
kubectl get validatingadmissionpolicy dev-env-approval-push-ledger -o jsonpath='{.metadata.generation}{" "}{.status.observedGeneration}{" "}{.status.typeChecking}{"\n"}'
kubectl get validatingadmissionpolicybinding dev-env-approval-push-ledger -o jsonpath='{.spec.validationActions}{"\n"}'
kubectl -n dev-env-system get role/dev-env-operator-approval-push role/dev-env-keeper-approval-push rolebinding/dev-env-operator-approval-push rolebinding/dev-env-keeper-approval-push
kubectl -n dev-env-system get cm dev-env-approval-push -o json | jq '{ssa:.metadata.annotations["kustomize.toolkit.fluxcd.io/ssa"],prune:.metadata.annotations["kustomize.toolkit.fluxcd.io/prune"],slots:(.data // {} | length)}'
kubectl -n dev-env-system get ciliumnetworkpolicy dev-env-keeper -o json | jq '.spec.egress[] | select(any(.toFQDNs[]?; .matchName=="web.push.apple.com")) | .toPorts'
```

## 2b. Keeper restart window and delivery

Use this window for installation, restarts and rollback. Coordinate with the keeper operator so no ceremony or manual refresh starts. Require both published generations Ready. Start shortly after observing a new Ready Codex generation with a fresh `lastRefresh` and ample `secondsLeft`. The status shows Codex access expiry and last completed refresh. It cannot show a refresh in flight or the refresh token’s lapse date.

Claude status has no `lastRefresh`. Use the keeper’s timestamped `refreshed` then `ready` lines for the observed Claude generation. Estimate its lifetime from that refresh to `expiresAt`. Finish the rollout before the last third begins, with a margin for the rollout and projection lag. Hold if either timestamp cannot be matched to the current generation, either refresh is unsettled, or the window has passed. A renewing Lease confirms ownership only.

```sh
date -u
agent-run auth status -o json | jq '.logins[] | {provider,state,generation,expiresAt,secondsLeft} + (if .provider=="codex" then {lastRefresh,loginLapse} else {} end)'
kubectl -n dev-env-system get lease dev-env-keeper.dev-env.haynesops.com -o custom-columns=HOLDER:.spec.holderIdentity,RENEWED:.spec.renewTime
kubectl -n dev-env-system logs deploy/dev-env-keeper -c app --since=24h --timestamps | rg -i 'claude auth state|claude refresh failed|codex authentication needs attention|login ceremony'
```

Set the verified digest, then roll the signed keeper with the app-only seed mount and mode `both`. Review existing Secret readers under dev-env ADR-029. The keeper attempts Pushover first. A bad mode, principal or missing seed disables Apple delivery and leaves Pushover active. Copy the sealing and VAPID public keys and compare only their public fingerprints.

```sh
show_flux dev-env-keeper
kubectl -n dev-env-system rollout status deploy/dev-env-keeper --timeout=5m
kubectl -n dev-env-system get pods -l app.kubernetes.io/name=dev-env-keeper -o custom-columns=NAME:.metadata.name,IMAGE:.status.containerStatuses[0].imageID
kubectl -n dev-env-system logs deploy/dev-env-keeper -c app --since=15m | rg 'approval push public keys|approval push disabled'
```

## 3. Operator, then portal sign-up

Put the operator changes into an approved GitOps revision first, with the keeper’s `sealing.pub` and the same verified owner digest. For #5716, move the portal’s enrollment patch into a follow-up revision before landing the operator changes. There is no Flux dependency between these rollouts. With the operator pin, the existing `--enable-asks` starts requester closure on the first leader sweep with no separate switch. It closes each eligible leftover open info or approval Ask once. A requester proven absent needs two observations at least a minute apart, and later sweeps handle later endings.

```sh
show_flux dev-env-operator
kubectl -n dev-env-system rollout status deploy/dev-env-operator --timeout=5m
kubectl -n dev-env-system get pods -l app.kubernetes.io/name=dev-env-operator -o custom-columns=NAME:.metadata.name,IMAGE:.status.containerStatuses[*].imageID
kubectl -n dev-env-system logs -l app.kubernetes.io/name=dev-env-operator -c app --since=15m --tail=-1 --prefix | rg 'approval push sealing key'
```

Confirm both Ready replicas’ sealing fingerprints match the keeper. Then land the portal patch with the keeper’s VAPID public key, the exact home issuer and the same digest. Verify both portal replicas’ VAPID fingerprints before enrolling.

```sh
show_flux dev-env-v2-portal
kubectl -n dev-agents rollout status deploy/dev-env-v2-portal --timeout=5m
kubectl -n dev-agents logs -l app.kubernetes.io/name=dev-env-v2-portal -c portal --since=15m --tail=-1 --prefix | rg 'approval push VAPID key fingerprint'
kubectl -n dev-env-system logs deploy/dev-env-keeper -c app --since=15m | rg 'approval push (accepted|refused|delivery unconfirmed)'
```

- On the home network, add the app to the Home Screen on iOS 18.4 or later. Open it, sign in through Authentik, tap **Turn on notifications**, and verify permission and enrollment.
- Use harmless requests. Confirm Apple accepts and Pushover arrives. Tap the Apple notification with the app closed, backgrounded and showing a finished receipt. Include a slow load and a sign-in hop. Verify the exact request opens, one tap saves once, and the receipt gives way to the open list.
- Check cookies after closing and reopening and again after days idle. Remove notifications, verify that the ledger slot count drops and Pushover continues, then re-enroll and verify delivery.
- The public phone page, Face ID, separate approval origin and new-phone notices stay off. Keep `both` until Tom approves `own-first`.

## Rollback and seed maintenance

- **3.** Empty keeper mode first in its safe window. Restore portal config to `{"enabled":true}`, then remove the operator flags, key mount, ConfigMap and its Reloader annotation. If reverting the operator pin, remove all three flags in the same revision and keep the Ask CRD.
- **2b.** Use the same restart window. Remove all four flags and the seed mount together with any rollback to the old keeper pin. Verify Pushover and login readiness.
- **2a.** Revert Apple egress after 2b is off. Keep the ledger, guard and seed unless Tom explicitly approves discarding them. A namespace delete waits for the ledger while the guard binds it.
- **1.** Revert the portal approval config key and projection together with any portal pin rollback. Keep the Ask CRD so recorded closures stay valid. Verify the old board and Pushover path.

On seed loss an already running keeper can still hold its keys in memory. At restart the missing optional seed produces `approval push disabled: seed unavailable` and Pushover continues. ESO may still report Ready from an earlier CreatedOnce sync. The old subscriptions cannot be opened with a replacement seed.

For approved rotation, disable keeper push and portal enrollment and remove the operator’s push settings before clearing slots. Remove only the ledger admission binding document through Git and wait for the binding to disappear. The guard refuses slot changes even from a cluster admin while the binding exists. An authorized cluster admin clears the runtime-owned data with `kubectl -n dev-env-system patch cm dev-env-approval-push --type=merge -p '{"data":null}'`. Verify zero slots using the 2a read, restore the binding through Git, and verify policy readiness before restarting writers.

Use a new versioned ExternalSecret and target for the replacement seed so ESO performs a fresh CreatedOnce sync. Wait for Ready and point the keeper projection at the new target. Restart the keeper in its safe window and collect the new public keys. Update `sealing.pub` and verify that the operator restarts via ConfigMap Reloader and logs the new fingerprint. Update the portal key after the operator is Ready. On each phone clear the old notification subscription if present, turn notifications on again and verify delivery.

## Main commits carried by the image updates

The ranges end at `ba4a1d86`. Verify each with `git log --reverse --format='%h %s' <old-pin>..ba4a1d86`. Active means the change runs with that workload’s settings. The keeper uses the operator image and runs the keeper executable.

| Applies to | Behavior with these drafts | Commits |
| --- | --- | --- |
| Portal `46a2dd5`, keeper `b113a50`, operator `a2d4a05` | Docs only | `052efc15` |
| All three | OP219 app enabled by the portal config. Apple delivery needs the keeper flags and enrollment needs the operator flags and complete portal config. | `ba4a1d86` |
| All three | OP1612 active with existing Asks. Portal explains closure, keeper suppresses ended-request pushes, operator proves the exact requester ended. | `e0966404` |
| Keeper and operator only | Release, docs and agent changes are not on these programs’ running paths | `fe881fd9` `0013f6b6` `ebbf629d` `e4518029` |
| Operator | Active API caller lookup and token review changes reserve and refuse the `dev-env-v2-approvals` account name even with its dedicated caller disabled. | `74fb1899` |
| Keeper | Active malformed Ask ID filtering and push batching changes. Grouping by destination takes effect with a separate approval origin, which stays off. | `0bdd1ab8` |
| Keeper and operator only | New-phone notices stay off. | `0f93b536` |
| Keeper and operator only | Portal and broker changes are not on these programs’ running paths. The first also introduces shared dependency pins. | `4f608fe1` `ec38ad8e` `2058dcbc` `cf80bfa7` `3ddf9306` `7fcb975f` `46a2dd55` |
| Keeper and operator only | Operator's first-start failure serialization is active; agent-side reporting requires a separate agent image. No keeper change. | `23fad1b5` |
| Keeper only, before operator's baseline | Active keeper login notices, Codex refresh transaction and outcome metrics, and Pushover wording | `965636de` `019ed333` `8ea485b9` |
| Keeper only, before operator's baseline | Shared dependency, Go or base-image changes in the build. Linked/runtime pieces take effect without flags. | `54aa52bb` `bdd95ea8` `f815a7d7` `2d9fd055` `ddfc80b1` `8c184cd6` `3f523732` `6728b2c8` `ca51c6cd` `ba52dbe7` `e5067c36` `301e1104` `b3522043` `fe55c401` `91e137b8` |
| Keeper only, before operator's baseline | CI, tests, tooling, docs and release records | `596ad7ad` `03232082` `cac19ee8` `fcd415ce` `d7197c87` `b1d87b2f` `d016e0e8` `44c679c3` `f979bd25` `ff50bc62` `7e878a63` `fb498802` `a9dcc0de` `19565aa4` `e1a7ec95` `7e000130` `68ce2c23` `73af0fee` `90aa1618` `398481b9` `8f736d5a` `48440101` `bc83f456` `a92e61bf` `86396e73` `223eef17` `1fb70313` `08664a6d` `f7598fcb` `18c0f122` `6d13a258` `b0bcebdd` `848f7c02` `4640afb2` `4da846db` `aa665069` `a9072b11` `276b0bb6` `2bcbd1ab` `2fd2f01c` `2eff2a4c` `50d0a331` `b2488b9c` `584ca52a` `ef0533f2` `9b5d9b17` `d10baac9` `f7feb697` `91080ec4` `51852783` `e8e705c8` `a68d58c9` `f9f8856a` `56fc6cf5` `7aeebcf3` `44374228` `485fe365` |
| Keeper only, before operator's baseline | Frontdoor, agentd, agent tools, API, resize, stop, titles or portal changes not on the keeper’s running path. Refused-stop, memory guard, guarded Codex routes and title controls gain no keeper activation. | `941e4485` `ce5a6eb9` `f20eb8aa` `e1d1c8d0` `5634fbc6` `081c0829` `0eebcbda` `2745f6d1` `d8fd0b4f` `f24dfdcb` `62f20d42` `2b9a2dc4` `04eee561` `5d71a181` `83cea584` `ffcb52f7` `53a2bf5b` `65e280bb` `7f31bd7f` `2d334fd0` `e0dfaa21` `96416cc8` `21d4a0d5` `cb2aca02` `41518921` `98a385a6` `6951e6cd` `1ae6adaa` `8a4a67ac` `3935fe2c` `2a6dd173` `2bc8c5a9` `e4ffcede` `e8b5297a` `41c77787` `250ee687` `b58438e2` `4f9c3f60` `a2d4a05c` |
