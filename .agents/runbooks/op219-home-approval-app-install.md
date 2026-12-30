# OP219 home approval app installation

Tom's installation approval is required. The three drafts are [stage 1](https://github.com/thaynes43/haynes-ops/pull/5714), [stage 2](https://github.com/thaynes43/haynes-ops/pull/5715), and [stage 3](https://github.com/thaynes43/haynes-ops/pull/5716). Land them in that order after review and qualification. The upstream feature is [dev-env #1466](https://github.com/thaynes43/dev-env/pull/1466) plus the owner-digest follow-up. Record the qualified source commits, signed image digests, Flux revision and readiness, and Tom's iPhone acceptance separately.

## Before installation

Verify all three image tags and digests from a signed main publish with successful signature verification. Check the final image source delta against the inventory below, including Git changes since the recorded main. Qualify the operator image with the live Helm args and update the approved operator pin in the portal fixture as part of its reviewed rollout. The drafts retain the current images. Only an image carrying the final digest flags can use the proposed keeper and operator args.

The live Kyverno policy objects were not read. The review used repo policy sources and live native ValidatingAdmissionPolicies. After installation authorization, have Flux or an installer with the needed permissions dry-run the final rendered manifests in stage order. Also dry-run the Deployments from the pinned app-template chart, since a HelmRelease dry run does not reach workload policies. Use each workload's normal namespace and validate the exact signed pins. Handle any denial before proceeding.

```bash
set -o pipefail
base=kubernetes/main/apps/dev-env-system
dry_run() {
  for path in "$@"; do
    kustomize build "$base/$path" | kubectl apply --server-side --dry-run=server -f - || return
  done
}
dry_run crds/app portal/app                         # Stage 1
dry_run . approval-push/app network/app keeper/app # Stage 2, before the ledger exists
dry_run . operator/app portal/app                  # Stage 3
# For the new, empty ledger, exercise the production create identity if authorized to impersonate.
kubectl --as=system:serviceaccount:flux-system:kustomize-controller apply --server-side --dry-run=server --field-manager=kustomize-controller -f "$base/approval-push/app/ledger.yaml"
# For each HelmRelease, after preparing the matching app-template chart archive.
# Set component to keeper or operator and chart to the pinned local chart archive.
yq 'explode(.) | .spec.values' "$base/$component/app/helmrelease.yaml" |
  helm template "dev-env-$component" "$chart" -n dev-env-system -f - |
  yq 'select(.kind == "Deployment")' |
  kubectl apply --server-side --dry-run=server -f -
```

For the first stage 2 preflight, the live API can only evaluate policy bindings already installed. Verify the new binding and its type-check status after the approved GitOps reconcile. On later dry runs omit the existing ledger from the bulk render. A forced re-apply of that ConfigMap is refused by design. Flux's `IfNotPresent` skips it before dry-run/apply and `prune: disabled` protects it from garbage collection.

## 1. Home app without push

Allow the Ask CRD to become established before any operator image that writes requester closure. The copied OP1612 schema adds optional `status.closure` (`at`, reason `requester-ended`) and four rules for a withdrawn info/approval Ask, its transition and immutability. Stage 1 installs the qualified portal with `config/approval-app.json` set to `{"enabled":true}`. Its existing portal policy already allows operator DNS and TCP 8443. The home issuer and cookie durations stay in place.

```sh
show_flux() {
  kubectl -n dev-env-system get kustomization "$@" -o json |
    jq -r '.items[] | [.metadata.name, .status.lastAppliedRevision, (.status.conditions[] | select(.type=="Ready").status)] | @tsv'
}
show_flux dev-env-crds dev-env-v2-portal
kubectl get crd asks.coordination.dev-env.haynesops.com -o jsonpath='{.status.conditions[?(@.type=="Established")].status}{" "}{.spec.versions[0].schema.openAPIV3Schema.properties.status.properties.closure.properties.reason.enum}{"\n"}'
kubectl -n dev-agents rollout status deployment/dev-env-v2-portal --timeout=5m
kubectl -n dev-agents get pods -l app.kubernetes.io/name=dev-env-v2-portal -o custom-columns=NAME:.metadata.name,IMAGE:.status.containerStatuses[*].imageID
kubectl -n dev-agents get cm dev-env-v2-portal-config -o jsonpath='{.data.approval-app\.json}{"\n"}'
kubectl -n dev-agents logs -l app.kubernetes.io/name=dev-env-v2-portal -c portal --since=10m --prefix | rg 'portal_approval_app_opened'
```

On the home network Tom opens `https://dev-env-v2.haynesops.com/portal/projects/dev-env/environments/internal/asks/open` once. Correlate his confirmed visit time to `subject_sha256` in the filtered log. Confirm it is Tom's visit before using that digest. The open list and Home Screen assets are available; notification enrollment is absent. Keep the digest out of the evidence log and never copy the raw subject into Git.

## 2. Keeper with Pushover and Apple delivery

Restart only in an agreed window clear of both login refreshes, including for rollback. Coordinate with the keeper operator so nobody starts a login ceremony or manual refresh. Inspect the read-only status and filtered logs immediately before the rollout. Require both current published generations to be Ready with a verified window before their next scheduled refresh. The deployed keeper refreshes Claude at the start of the last third of its access lifetime, and Codex `min(24h, lifetime/3)` before expiry. Use fresh projection timing as described in [dev-env node maintenance](dev-env-node-maintenance.md) when Claude status omits last refresh. Hold if a generation is advancing, the next refresh overlaps rollout, the evidence is stale, or a refresh or ceremony is unsettled. The Lease shows ownership and `Ready` shows last published access, so corroborate both with refresh timing.

```sh
date -u
agent-run auth status -o json | jq '.logins[] | {provider,state,generation,expiresAt,lastRefresh}'
kubectl -n dev-env-system get lease dev-env-keeper.dev-env.haynesops.com -o custom-columns=HOLDER:.spec.holderIdentity,RENEWED:.spec.renewTime
kubectl -n dev-env-system logs deploy/dev-env-keeper -c app --since=15m | rg -i 'claude auth state|claude refresh failed|codex authentication needs attention|login ceremony'
```

With the verified lowercase owner digest, stage 2 adds the protected ledger, its two Roles, the immutable ESO-generated seed, and keeper-only Apple TCP 443 egress. Review existing Secret readers under upstream ADR-029. Only the keeper app mounts the seed. Wait for RBAC, ESO Ready and network readiness before accepting the keeper rollout. Mode `both` sends Pushover first; no phone is enrolled yet. On the qualified binary a bad mode, identity or seed disables Apple delivery and preserves Pushover. Copy only the two public keys and the sealing/VAPID fingerprint pair from its startup log.

```sh
show_flux dev-env-approval-push dev-env-network dev-env-keeper
kubectl -n dev-env-system get externalsecret dev-env-approval-push-keys -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}{"\n"}'
kubectl get validatingadmissionpolicy dev-env-approval-push-ledger -o jsonpath='{.metadata.generation}{" "}{.status.observedGeneration}{" "}{.status.typeChecking}{"\n"}'
kubectl get validatingadmissionpolicybinding dev-env-approval-push-ledger -o jsonpath='{.spec.validationActions}{"\n"}'
kubectl -n dev-env-system get role/dev-env-operator-approval-push role/dev-env-keeper-approval-push rolebinding/dev-env-operator-approval-push rolebinding/dev-env-keeper-approval-push
kubectl -n dev-env-system get cm dev-env-approval-push -o json | jq '{ssa:.metadata.annotations["kustomize.toolkit.fluxcd.io/ssa"],prune:.metadata.annotations["kustomize.toolkit.fluxcd.io/prune"],slots:(.data // {} | length)}'
kubectl -n dev-env-system get ciliumnetworkpolicy dev-env-keeper -o json | jq '.spec.egress[] | select(any(.toFQDNs[]?; .matchName=="web.push.apple.com")) | .toPorts'
kubectl -n dev-env-system rollout status deploy/dev-env-keeper --timeout=5m
kubectl -n dev-env-system get pods -l app.kubernetes.io/name=dev-env-keeper -o custom-columns=NAME:.metadata.name,IMAGE:.status.containerStatuses[0].imageID
kubectl -n dev-env-system logs deploy/dev-env-keeper -c app --since=15m | rg 'approval push public keys|approval push disabled'
```

## 3. Sign-up and phone acceptance

Replace the two public-key placeholders and use the same verified owner digest for portal and operator. Use the exact existing home issuer. Stage 3 uses the ConfigMap projection from stage 1 and the existing Reloader. Flux waits for the protected ledger before the operator, and for the operator before the portal. Compare the operator's sealing fingerprint and portal's VAPID fingerprint to the keeper's same two segments before sign-up. Check both ready replicas for each fingerprint.

```sh
show_flux dev-env-operator dev-env-v2-portal
kubectl -n dev-env-system rollout status deploy/dev-env-operator --timeout=5m
kubectl -n dev-env-system get pods -l app.kubernetes.io/name=dev-env-operator -o custom-columns=NAME:.metadata.name,IMAGE:.status.containerStatuses[*].imageID
kubectl -n dev-env-system logs -l app.kubernetes.io/name=dev-env-operator -c app --since=15m --prefix | rg 'approval push sealing key'
kubectl -n dev-agents rollout status deploy/dev-env-v2-portal --timeout=5m
kubectl -n dev-agents logs -l app.kubernetes.io/name=dev-env-v2-portal -c portal --since=15m --prefix | rg 'approval push VAPID key fingerprint'
kubectl -n dev-env-system logs deploy/dev-env-keeper -c app --since=15m | rg 'approval push (accepted|refused|delivery unconfirmed)'
```

- On a supported iPhone (iOS 18.4 or later) on the home network, add the app to the Home Screen. Open it, sign in through Authentik and tap **Turn on notifications**. Confirm the iOS prompt and that enrollment is shown.
- Use harmless requests. Confirm Apple acceptance and Pushover still arrives. Tap the Apple notification with the app closed, backgrounded, and showing a finished receipt. Confirm it opens the exact request, including one slow load or one requiring sign-in. A tap on Approve saves once and the receipt gives way to the open list.
- Close and reopen the app, check cookie behavior and follow up after days idle. Disable notifications in the app, verify its slot count drops using the stage 2 command, verify Apple delivery stops for that phone and Pushover continues, then enroll and verify later delivery.
- The public phone page, Face ID, separate approval-origin routing, new-phone notices and `own-first` stay off. Home network first. A later change to `own-first` needs Tom's ruling.

## Rollback through GitOps

- **Stage 3** Empty the keeper mode first when disabling Apple delivery. Revert the portal enrollment patch to `{"enabled":true}` and verify it rolled, then remove the operator's three flags and public-key mount. Restore its old pin if needed. Leave the Ask CRD with closure so recorded status stays valid.
- **Stage 2** In the same safe restart window, remove the keeper's four flags and seed mount, then remove Apple's egress and the unused workload dependencies. Keep the protected ledger and seed unless Tom explicitly rules to discard them. Loss of the seed requires clearing old slots through approved maintenance and enrolling phones with new public keys.
- **Stage 1** Revert the portal config key and projection together, and restore the old portal pin if needed. Retain the newer Ask CRD. Confirm the old board and Pushover path using the earlier rollout and image checks.

## Main commits carried by the image updates

Baseline dev-env main was `e0966404`. Read each range with `git log --reverse --format='%h %s' <pin>..e0966404`. The lists cover all commits in the respective ranges. Active refers to the main executable used by each workload with its configured flags. The keeper uses the operator image build but runs the keeper executable. Docs, CI, releases and other executables have no active behavior in that workload.

| Applies to | Behavior with these drafts | Commits |
| --- | --- | --- |
| Portal `46a2dd5`, keeper `b113a50`, operator `a2d4a05` | Docs only | `052efc15` |
| All three | OP1612 active with existing Asks. New portal explains requester closure; keeper suppresses ended-request pushes; operator records closure after exact terminal/absence proof. | `e0966404` |
| Keeper and operator only | Release/docs/agent-only changes outside the running binaries | `fe881fd9` `0013f6b6` `ebbf629d` `e4518029` |
| Keeper and operator only | Public phone identity and new-phone notice stay off; separate approval link stays off. | `74fb1899` `0f93b536` `0bdd1ab8` |
| Keeper and operator only | Portal/broker changes outside these executables. The first also introduces shared dependency pins. | `4f608fe1` `ec38ad8e` `2058dcbc` `cf80bfa7` `3ddf9306` `7fcb975f` `46a2dd55` |
| Keeper and operator only | Operator's first-start failure serialization is active; agent-side reporting requires a separate agent image. No keeper change. | `23fad1b5` |
| Keeper only, before operator's baseline | Active keeper changes to login notice wording, refresh outcome metrics and Ask push links | `965636de` `019ed333` `8ea485b9` |
| Keeper only, before operator's baseline | Shared dependency, Go or base-image changes in the build. Linked/runtime pieces take effect without flags. | `54aa52bb` `bdd95ea8` `f815a7d7` `2d9fd055` `ddfc80b1` `8c184cd6` `3f523732` `6728b2c8` `ca51c6cd` `ba52dbe7` `e5067c36` `301e1104` `b3522043` `fe55c401` `91e137b8` |
| Keeper only, before operator's baseline | CI, tests, tooling, docs and release records | `596ad7ad` `03232082` `cac19ee8` `fcd415ce` `d7197c87` `b1d87b2f` `d016e0e8` `44c679c3` `f979bd25` `ff50bc62` `7e878a63` `fb498802` `a9dcc0de` `19565aa4` `e1a7ec95` `7e000130` `68ce2c23` `73af0fee` `90aa1618` `398481b9` `8f736d5a` `48440101` `bc83f456` `a92e61bf` `86396e73` `223eef17` `1fb70313` `08664a6d` `f7598fcb` `18c0f122` `6d13a258` `b0bcebdd` `848f7c02` `4640afb2` `4da846db` `aa665069` `a9072b11` `276b0bb6` `2bcbd1ab` `2fd2f01c` `2eff2a4c` `50d0a331` `b2488b9c` `584ca52a` `ef0533f2` `9b5d9b17` `d10baac9` `f7feb697` `91080ec4` `51852783` `e8e705c8` `a68d58c9` `f9f8856a` `56fc6cf5` `7aeebcf3` `44374228` `485fe365` |
| Keeper only, before operator's baseline | Frontdoor, agentd, agent tools, API, resize, stop, titles or portal changes outside the keeper executable. Refused-stop, memory guard, guarded Codex routes and title controls gain no keeper activation. | `941e4485` `ce5a6eb9` `f20eb8aa` `e1d1c8d0` `5634fbc6` `081c0829` `0eebcbda` `2745f6d1` `d8fd0b4f` `f24dfdcb` `62f20d42` `2b9a2dc4` `04eee561` `5d71a181` `83cea584` `ffcb52f7` `53a2bf5b` `65e280bb` `7f31bd7f` `2d334fd0` `e0dfaa21` `96416cc8` `21d4a0d5` `cb2aca02` `41518921` `98a385a6` `6951e6cd` `1ae6adaa` `8a4a67ac` `3935fe2c` `2a6dd173` `2bc8c5a9` `e4ffcede` `e8b5297a` `41c77787` `250ee687` `b58438e2` `4f9c3f60` `a2d4a05c` |

The pending upstream feature adds the portal list and assets behind `approval-app.json`, Apple delivery behind the keeper mode, and enrollment behind the operator's three flags and the portal public config. Qualify the final upstream commits and repeat the source review before setting the pins.
