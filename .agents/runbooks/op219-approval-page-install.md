# Held install plan for the phone approval page (OP219)

Tom's public-access decision is pending. All five Flux Kustomizations in the draft are suspended. The app image pin is a deliberate placeholder.

## Changes since OP219 note 15893

- The two copies share a 1 GiB CephFS volume that records which passkeys can still be used. Deleting the file cuts both copies off on their next check, even if a database row is restored. An answer already sent can finish. Authentik token revocation can still need attention if the phone's database record was unreadable.
- The new-phone notice adds one operator call and a ledger written by the operator and keeper. Five new notices can be stored each day. The keeper uses its existing push credentials.
- Face ID and the phone's passcode both work. A synced passkey can also be used from other devices on the same Apple account. Removing that entry stops all devices that share it.
- The shared ingress currently normalizes doubled slashes. The proposal needs an approval-only listener on the same external Traefik, a tunnel rule for the exact host and a check that direct origin traffic cannot supply a forged client address.
- The same tunnel-only Nginx gate checks raw paths and gives all three Traefik replicas one visitor limit. It forwards the approved hostname to the dedicated Traefik listener. The gate and Traefik use an approval-only public certificate, so the gate never receives the shared wildcard key. Issuing that certificate publishes the hostname in Certificate Transparency after Tom approves.
- Besides the generated client secret, the deploy operator must provide the approved account's subject, a database password and the app's sealing key and generation. The keeper and operator image changes need their own review.
- The database and Authentik each need a narrow copy of one field from the app's item. Neither uses the home portal credentials.
- The keeper's current Ask notifications say the link opens at home and point to the internal portal using a query string. The phone-added notice can be enabled with the flags below. Moving approval prompts to direct public Ask links, with the right wording and scope, needs a separate keeper source change and later approval. Flipping the existing portal-origin flag would move every Ask notification and would leave the old wording.
- The session guard denies direct writes and connections by the listed service accounts. Workbench retains trust outside those protected objects. The legacy v1 account still has cluster-wide pod exec, and both Traefik controllers have cluster-wide Secret reads. Tom must decide whether to retain these trusted identities for the public lane.

## Release checks before changing anything

Tom must approve the exact public exposure and the changes above. Ask for separate release approval for the operator, keeper, Authentik, database, Traefik and tunnel changes. Compare the operator and keeper image changelogs with their currently deployed pins and name the changes that would ship. The notice flags need the post-OP219 keeper. Keep its existing login helper pins and auth flags. If a new image changes the Codex login keeper behavior, get a separate ruling before using it.

Use the signed operator image that includes dev-env 1439 and the phone notice endpoint (dev-env 1446), the signed keeper build with the notice delivery fixes, and the verified portal image that includes slices 6a and 6c. Check the real image digests and publish evidence before editing any pin. Re-read the final slice 6c paths, files and startup checks against the manifests. Check that the installed Authentik image includes the tested UserInfo patch.

The repo shows the expected Cilium identities, Flux controllers, certificates, namespaces and Authentik flow names. An install owner must check the running versions, bindings, certificates, CA fingerprints, database HBA order, storage health, eligible nodes, Authentik account and group, Cloudflare zone settings and installed feature flags. Store the account ID and secrets privately. A local API test can prove the admission expressions. The Cilium data plane, CephFS behavior across nodes, Cloudflare, and a real phone need their own evidence.

## Install and reverse each step

Run each step from a separately approved Git change. Change only the listed Flux switches and wait for the expected revision before going on. The public route stays suspended through the private checks. A suspended Kustomization skips reconciliation and leaves any objects already installed. Once a step is installed, undo it by pruning the appropriate objects from Git while that Kustomization can still reconcile. Keep the guard in place until the protected workloads and the runtime Roles are gone.

| Step | What changes and who gets it | Check | Undo |
| --- | --- | --- | --- |
| 1. Base | Resume `dev-env-approvals-base`. The app gets a restricted namespace, a no-default-token account, only the three specified DNS names and TCP destinations, and a 1 GiB CephFS RWX allowlist. The quota allows two copies and one surge. | The claim is Bound to `ceph-filesystem`, the namespace has the Restricted labels, the Cilium policies are accepted and the claim has no VolSync source or backup. Check three eligible nodes for an uninterrupted rollout with required anti-affinity. | Quiesce the app first. Remove the quota, policy and account after workloads and bindings are gone. Retain the namespace and claim. Delete them only after Tom approves losing the allowlist. The storage class deletes the backing volume when the claim is deleted. |
| 2. Guard | Resume `dev-env-approvals-guard`. Kubernetes rejects session writes and interactive connections, protects the five Flux steps and their named source chain, and allows only the expected workload creators and ledger writers. | Policies and Deny bindings are present. Verify the actual Flux and built-in controller usernames and the session namespaces from the installed profile and audit records. Use an approved harmless admission fixture to confirm both denial and the allowed Flux and controller paths. | Keep the guard until the lane is empty and closed. Then remove its bindings and policies last. The guard is suspended until this authorized step, so operators must keep all five switches held before the guard is active. |
| 3. Rights and notice ledger | Resume `dev-env-approvals-rights`. Flux creates the empty ledger once. The operator can get app pods and list CallerPolicies. The app gets ingress to the operator on 8443 from its exact pod identity. Operator and keeper can get and update the named ledger. | Read the ledger and its annotations. Verify the scoped rights and the absent Secret or pod-connect rights. Reconcile the same revision with a synthetic ledger entry in disposable proof, and require the entry to survive. | Disable the notice and approval flags first. Remove the operator ingress allow, bindings and Roles. Retain the ledger so retry and delivery records survive a rollback. |
| 4. Database and identity | Approve and apply the database and Authentik differences below. The app gets one TLS-only database role and one confidential client. Provision the two phone tables in the separate database. | Check TLS and database ACLs with the runtime role. Check the provider's discovery, exact callback, five-minute access tokens, 30-day refresh grants, current account/group checks and S256. Use a private fixture for wrong-account and wrong-group checks. Do not enroll a real phone yet. | Deny the Authentik application and revoke its refresh grants. Revoke database CONNECT and mark the runtime role NOLOGIN. Retain the isolated database for a deliberate cleanup decision. |
| 5. Keeper, then operator | Install reviewed pins. Enable the keeper first so it can deliver the fixed phone-added push, then enable the operator's paired flags to admit the approval caller and its own issuer. | Check both rollouts and keeper leadership. It can read the empty ledger and records no write outage. Check the operator starts and the home portal account has its prior rights. Check the app caller has the three Ask calls and the one phone-added call only, and no broker delegation. | Remove the operator flag pair before disabling the keeper flag pair. Roll back the two image pins individually if needed. Keep the ledger and existing credential owner through rollback. |
| 6. App and real storage | Replace the image placeholder, verify the CA pins and resume `dev-env-approvals-app`. Two copies receive only the per-pod operator token, mounted configuration, serving certificate and shared allow directory. | Both are Ready on distinct nodes. Check the config is the exact projected file set and the app uses the correct TLS host. Verify every forbidden network destination and the three allowed destinations using approved observation. Run the two-node check below. | Remove the Deployment and Service from the app inventory. Keep the volume unbacked. Remove the runtime Secret and app PKI after the pods are gone. Restore the previous approved signed pin only if it understands the same phone storage format. |
| 7. Private ingress rehearsal | Enable the dedicated Traefik entry point. Run the authorized private route proof without the public DNS record or exact Cloudflare host rule. The Nginx gate holds one visitor bucket before requests reach Traefik. | Check the gate forwards original valid requests and refuses raw path aliases. Check sustained refill and independent visitors. Confirm another external site still works. Require direct access with a guessed visitor header to fail from a regular pod and LAN host. Verify the Cloudflare, gate and Traefik identities in order. | Remove the rehearsal route, Services, gate and policies through Git. Remove the dedicated listener after its consumers are gone. |
| 8. Public opening | Tom approves the verified Cloudflare configuration and exact host rule. Set the route annotations and the exact Cloudflare Tunnel rule after the previous checks pass. | DNS points to the tunnel. Verify TLS, raw path checks and the Cloudflare settings below from an approved device outside the LAN. Stop if any route logs an OAuth query or returns a cached page. | Use the one-change shutoff described below. |
| 9. Handset acceptance | Ask Tom to use Wi-Fi off to open one harmless request, Approve with device verification, Deny another and remove the passkey. The direct public Ask push stays a separate activation once its source is ready. | Record both decisions, the notice for a phone added, the post-removal refusal and Tom's acceptance separately from the install. Pushover acceptance only proves the push provider took the notice. | Remove the phone entry, end the approval Authentik grants, and use the shutoff if the public page is unsuitable. |

For step 7 leave the public IngressRoute out of the installed inventory until public DNS is approved. Removing its target annotation alone does not stop external-dns from inferring a record. Use the disposable API proof for exact host and route behavior. If the install owner needs a private cluster rehearsal, use a throwaway hostname outside the external-dns domain, a private certificate and a synthetic backend. Check the Cilium paths on the real cluster during that authorized rehearsal. Keep the app's exact hostname for the separately authorized storage check. Keep the public certificate out of a rehearsal done before Tom approves public issuance. When issued, the hostname stays in Certificate Transparency even if the route is later removed.


### Two pods, two nodes, one removal

Use a disposable approval record and passkey in the authorized private proof environment, with the app pinned for both replicas. Use the backend TLS host and authorized local forwarding to reach each pod separately, preserving the hostname so both clients use the same relying party. Use an administrator the work order actually authorizes. Kubernetes port-forward to one pod stays on that pod, unlike the Service.

1. Record both pod UIDs and distinct node names. Confirm the two pods use the same claim and that both can open and read with the same disposable passkey.
2. Remove the passkey through pod A. As soon as the removal reports that its shared allow file is gone, try opening and using the same phone session against pod B. Require refusal on its next check. If Authentik revocation completes too quickly to isolate the storage proof, repeat in the disposable environment with revocation delayed and observe the removal state.
3. Restart pod B, wait for Ready and repeat. With a disposable database copy only, put back the old sealed row and repeat. Refusal must come from the missing file on both nodes with no time allowance.
4. Record the revisions, the two node identities privately, the result expected and observed, and the synthetic record cleanup. If a removal is incomplete, leave the route closed until both replicas refuse the passkey reliably. Do not restore the allow directory from a snapshot.

## Boundaries and remaining trust

Today `dev-agents/dev-env-workbench` can patch any Flux Kustomization through its cluster-wide Role. The existing agent guards exempt workbench. A reconcile annotation asks the controller to apply the source artifact now for an unsuspended Kustomization. An annotation on a suspended Kustomization leaves it suspended. A resume changes `spec.suspend` to false, so Flux may reconcile on the next opportunity. Patching a shared ancestor can also trigger Git reconciliation of the child definitions. Reconciliation of the parent applies the suspension state in Git. The two shared ancestors still allow routine requestedAt, suspend and resume. The shared `haynes-ops` GitRepository still allows requestedAt for `--with-source`, with its source fields held. This is needed by other apps. The five named approval Kustomizations refuse all such changes from agent and caller identities once the guard is installed. Unrelated Flux objects keep their existing authorization.

The guard covers the actual session namespace `dev-agents`, `dev-tools`, and the checked-in summoning callers in `upgrade-agent`. Add new summoned-session and caller namespaces before provisioning them. RBAC gates ordinary reads, including Secret reads and admission-policy administration. Kubernetes omits native ValidatingAdmissionPolicy and its bindings from native admission-policy evaluation. Keep agent RBAC without write or impersonation rights for admission configuration. The namespace guard governs direct Kubernetes requests. Review the separately approved workbench patch and exec scope outside these resources and treat its access to privileged services as trusted until that scope is narrowed.

The repo supports the following privileged paths. Check installed role bindings and approved break-glass access before any exposure.

| Identity | Remaining access |
| --- | --- |
| Cluster-admin users, Talos/Omni administrators and any valid `system:masters` credentials | Can administer nodes, workloads, policies, storage and secrets. Git cannot name every holder or live binding. |
| Headlamp's chart-created cluster-admin ServiceAccount | The app uses its in-cluster account. Its Authentik UI gate and the identities who can reach its backend are material to the approval boundary. |
| Flux kustomize-controller, helm-controller and other cluster administrators | Control GitOps and installed configuration. Source-controller controls the source artifact and reads its configured inputs. Flux kustomize-controller alone may create the approval Deployment. |
| Kubernetes deployment and ReplicaSet controllers, scheduler, node identity and kubelet | The controllers create approved workload descendants. The scheduler binds admitted pods. The hosting kubelet and node can access the assigned pod, its projected files and volumes. `host` Cilium access includes the node, which also originates probes. |
| Rook/CephFS CSI controllers, node plugins and storage administrators | Can provision and mount the backing filesystem. Review volume, snapshot and backup access separately. |
| Cilium, its privileged node agent and core network components | Enforce network rules and handle node and pod traffic. Verify the host access mode and allowed source identity on the dedicated port before installation. |
| cert-manager, External Secrets, Reflector and Reloader | Their controller permissions include the Secrets they issue, read, copy or watch. The approvals application receives a leaf key, its own secrets and trust bundles. No controller gets new cluster RBAC in this draft. |
| External and internal Traefik, the approval gate and cloudflared | Both Traefik chart roles get, list and watch Secrets cluster-wide. Only external Traefik has the app ingress allow. The gate terminates the tunnel connection with the approval-only TLS key and connects to external Traefik. Cloudflared connects to the gate. Cloudflare is trusted with the client-address header. |
| Authentik, 1Password, CNPG and database administrators | Administer authentication or server-side values. CNPG and its backups contain sealed phone rows. The live allow directory and the app's sealing key control whether a row works. |
| Existing v1 `dev/dev-env` identity and holders of privileged RBAC grants | The v1 operator-tier Role grants cluster-wide pod exec and service or pod proxy. This identity is outside the v2 guard. Check whether it is still running and whether Tom accepts it as trusted, and review active or standing privileged grants before exposure. |




## Held changes to existing GitOps files

The following diffs are staged here for review. They apply to the parent of the held draft. After rebasing them on the approved release, confirm the exact pinned image commits and re-render before installing. The Traefik file diff uses the pinned line numbers, so check the combined patch with `git apply --check --unidiff-zero` before adapting it. Each image pin is a separate reviewed substitution once the verified release digests exist.

### Keeper and operator flags

The keeper link is for the new-phone notice. The existing Ask notification origin is unchanged until the keeper can send an approval-only direct Ask link. The keeper already runs one elected leader and has its Pushover files. The operator already enables Asks and uses `dev-agents`.

```diff
--- a/kubernetes/main/apps/dev-env-system/keeper/app/helmrelease.yaml
+++ b/kubernetes/main/apps/dev-env-system/keeper/app/helmrelease.yaml
@@ -147,2 +147,4 @@
               - --ask-notify-state-configmap=dev-env-keeper-ask-notifications
+              - --enable-phone-notices=true
+              - --phone-notice-removal-url=https://approve.haynesnetwork.com/phone/this
               # The ops bot's token (dev-env DESIGN-064 6.2, OpenProject 736, dev-env#1078): a second
--- a/kubernetes/main/apps/dev-env-system/operator/app/helmrelease.yaml
+++ b/kubernetes/main/apps/dev-env-system/operator/app/helmrelease.yaml
@@ -996,2 +996,4 @@
               - '--enable-asks=true'
+              - '--enable-portal-approvals=true'
+              - '--portal-approvals-issuer=https://authentik.haynesnetwork.com/application/o/dev-env-approvals/'
               - '--project-catalog=dev-env-system/dev-env-project-catalog'
```

### Authentik client and private subject

Create the subject field before enabling the Authentik manifest. Validate the binding, signing key, default flow and custom profile in a disposable instance of the exact pinned Authentik release. Verify a signed `auth_time` on the ID token and current `portal_is_active` and `portal_is_admin` booleans on UserInfo. Authentik should generate the client secret on first import. Tom copies that one value directly to 1Password. Missing subject lookup denies sign-in. Removing a blueprint from the mount does not remove Authentik objects. Undo by disabling the application with a reviewed deny-all binding, revoking its refresh grants and removing the client in a separate cleanup.

```diff
--- a/kubernetes/main/apps/network/authentik/app/helmrelease.yaml
+++ b/kubernetes/main/apps/network/authentik/app/helmrelease.yaml
@@ -37,3 +37,3 @@
       deploymentAnnotations:
-        secret.reloader.stakater.com/reload: authentik-secret
+        secret.reloader.stakater.com/reload: authentik-secret,dev-env-approval-subject
         # PLAN-042: restart pods when the web-lowering script changes so the
@@ -44,2 +44,8 @@
             name: authentik-secret
+      env:
+        - name: DEV_ENV_APPROVAL_SUBJECT
+          valueFrom:
+            secretKeyRef:
+              name: dev-env-approval-subject
+              key: subject
     # PLAN-011 Phase 1 — config-as-code baseline. The worker mounts this ConfigMap
@@ -53,2 +59,3 @@
         - authentik-hnet-blueprints
+        - authentik-approval-blueprints
         # Only workers with the Studio Secret mount can discover this blueprint.
--- a/kubernetes/main/apps/network/authentik/app/kustomization.yaml
+++ b/kubernetes/main/apps/network/authentik/app/kustomization.yaml
@@ -11,2 +11,3 @@
   - ./wowforever-oidc-secret.yaml
+  - ./dev-env-approval-subject.yaml
   - ./configmap.yaml
@@ -63,2 +64,7 @@
       - blueprints/97-dev-env-v2-portal-oidc.yaml
+  - name: authentik-approval-blueprints
+    options:
+      disableNameSuffixHash: true
+    files:
+      - blueprints/101-dev-env-approvals.yaml
   - name: authentik-studio-blueprints
--- /dev/null
+++ b/kubernetes/main/apps/network/authentik/app/dev-env-approval-subject.yaml
@@ -0,0 +1,18 @@
+---
+apiVersion: external-secrets.io/v1
+kind: ExternalSecret
+metadata:
+  name: dev-env-approval-subject
+  namespace: network
+spec:
+  secretStoreRef:
+    kind: ClusterSecretStore
+    name: onepassword-connect
+  refreshInterval: 1h
+  target:
+    name: dev-env-approval-subject
+    creationPolicy: Owner
+    deletionPolicy: Delete
+  data:
+    - secretKey: subject
+      remoteRef: {key: dev-env-approvals, property: OIDC_SUBJECT}
--- /dev/null
+++ b/kubernetes/main/apps/network/authentik/app/blueprints/101-dev-env-approvals.yaml
@@ -0,0 +1,117 @@
+version: 1
+metadata:
+  name: dev-env-approvals
+context: {}
+entries:
+  - model: authentik_policies_expression.expressionpolicy
+    id: approval-person
+    state: present
+    identifiers:
+      name: dev-env-approvals-person
+    attrs:
+      execution_logging: false
+      expression: |
+        from os import getenv
+
+        owner = getenv("DEV_ENV_APPROVAL_SUBJECT", "")
+        user = request.user
+        return bool(owner and user.is_active and str(user.uuid) == owner)
+  - model: authentik_policies_expression.expressionpolicy
+    id: approval-pkce
+    state: present
+    identifiers:
+      name: dev-env-approvals-s256
+    attrs:
+      execution_logging: false
+      expression: |
+        return bool(request.context.get("oauth_code_challenge")) and (
+            request.context.get("oauth_code_challenge_method") == "S256"
+        )
+  - model: authentik_providers_oauth2.scopemapping
+    id: approval-live-profile
+    state: present
+    identifiers:
+      name: dev-env-approvals-live-profile
+    attrs:
+      scope_name: profile
+      description: Current approval owner and direct Admins membership.
+      expression: |
+        from os import getenv
+        from authentik.core.models import User
+
+        owner = getenv("DEV_ENV_APPROVAL_SUBJECT", "")
+        current = User.objects.get(pk=user.pk)
+        active = bool(owner and current.is_active and str(current.uuid) == owner)
+        admin = active and current.groups.filter(name="authentik Admins").exists()
+        return {
+            "preferred_username": current.username,
+            "portal_is_active": active,
+            "portal_is_admin": admin,
+        }
+  - model: authentik_providers_oauth2.oauth2provider
+    id: approval-provider
+    state: present
+    identifiers:
+      name: dev-env-approvals
+    attrs:
+      client_type: confidential
+      client_id: dev-env-approvals
+      grant_types: [authorization_code, refresh_token]
+      jwt_federation_providers: []
+      jwt_federation_sources: []
+      authentication_flow: !Find [authentik_flows.flow, [slug, default-authentication-flow]]
+      authorization_flow: !Find [authentik_flows.flow, [slug, default-provider-authorization-explicit-consent]]
+      invalidation_flow: !Find [authentik_flows.flow, [slug, default-provider-invalidation-flow]]
+      redirect_uris:
+        - matching_mode: strict
+          url: https://approve.haynesnetwork.com/auth/callback
+          redirect_uri_type: authorization
+      property_mappings:
+        - !Find [authentik_providers_oauth2.scopemapping, [managed, goauthentik.io/providers/oauth2/scope-openid]]
+        - !KeyOf approval-live-profile
+        - !Find [authentik_providers_oauth2.scopemapping, [managed, goauthentik.io/providers/oauth2/scope-offline_access]]
+      signing_key: !Find [authentik_crypto.certificatekeypair, [name, jwt-signing-key-rsa-longterm]]
+      sub_mode: user_uuid
+      issuer_mode: per_provider
+      include_claims_in_id_token: true
+      access_code_validity: minutes=1
+      access_token_validity: minutes=5
+      refresh_token_validity: days=30
+      refresh_token_threshold: seconds=1
+  - model: authentik_core.application
+    id: approval-application
+    state: present
+    identifiers:
+      slug: dev-env-approvals
+    attrs:
+      name: Dev Env Approvals
+      provider: !KeyOf approval-provider
+      policy_engine_mode: all
+      meta_hide: true
+  - model: authentik_policies.policybinding
+    state: present
+    identifiers:
+      target: !KeyOf approval-application
+      order: 10
+    attrs:
+      policy: !KeyOf approval-person
+      enabled: true
+      failure_result: false
+  - model: authentik_policies.policybinding
+    state: present
+    identifiers:
+      target: !KeyOf approval-application
+      order: 20
+    attrs:
+      group: !Find [authentik_core.group, [name, authentik Admins]]
+      enabled: true
+      failure_result: false
+  - model: authentik_policies.policybinding
+    state: present
+    identifiers:
+      target: !KeyOf approval-application
+      order: 30
+    attrs:
+      policy: !KeyOf approval-pkce
+      enabled: true
+      failure_result: false
```

### Database roles and database

Replace `__APP_POD_CIDR__` in the reviewed installation diff with the cluster pod range confirmed for the app. Use the same range as the neighboring portal HBA rule only after verifying it matches the running app and the database observes that source. Add an exact second allow line only if the app legitimately uses a second address family. The rejects cover all other connections. Keep the database's general HBA fallback rules after these denies. The runtime maximum allows five pool connections per pod plus one extra connection during the three-pod surge.

```diff
--- a/kubernetes/main/apps/database/cloudnative-pg/cluster/kustomization.yaml
+++ b/kubernetes/main/apps/database/cloudnative-pg/cluster/kustomization.yaml
@@ -11,2 +11,4 @@
   - ./portal-database.yaml
+  - ./approvals-database.yaml
+  - ./approvals-runtime-db-externalsecret.yaml
   - ./studio-database.yaml
--- a/kubernetes/main/apps/database/cloudnative-pg/cluster/cluster16.yaml
+++ b/kubernetes/main/apps/database/cloudnative-pg/cluster/cluster16.yaml
@@ -60,2 +60,26 @@
         inRoles: []
+      - name: dev_env_approvals_runtime
+        ensure: present
+        login: true
+        connectionLimit: 16
+        inherit: false
+        superuser: false
+        createdb: false
+        createrole: false
+        replication: false
+        bypassrls: false
+        inRoles: []
+        passwordSecret:
+          name: dev-env-approvals-runtime-db
+      - name: dev_env_approvals_migrator
+        ensure: present
+        login: false
+        disablePassword: true
+        inherit: false
+        superuser: false
+        createdb: false
+        createrole: false
+        replication: false
+        bypassrls: false
+        inRoles: []
       - name: studio_app
@@ -104,2 +128,6 @@
       - host all dev_env_v2_portal_runtime,dev_env_v2_portal_migrator ::/0 reject
+      - host replication dev_env_approvals_runtime,dev_env_approvals_migrator all reject
+      - hostnossl all dev_env_approvals_runtime,dev_env_approvals_migrator all reject
+      - hostssl dev_env_approvals dev_env_approvals_runtime __APP_POD_CIDR__ scram-sha-256
+      - host all dev_env_approvals_runtime,dev_env_approvals_migrator all reject
       # Studio roles can connect only to studio, over TLS from the IPv4 pod network.
--- /dev/null
+++ b/kubernetes/main/apps/database/cloudnative-pg/cluster/approvals-database.yaml
@@ -0,0 +1,19 @@
+---
+apiVersion: postgresql.cnpg.io/v1
+kind: Database
+metadata:
+  name: dev-env-approvals
+  namespace: database
+  annotations:
+    kustomize.toolkit.fluxcd.io/prune: disabled
+spec:
+  name: dev_env_approvals
+  owner: postgres
+  cluster:
+    name: postgres16
+  ensure: present
+  databaseReclaimPolicy: retain
+  schemas:
+    - name: portal
+      owner: dev_env_approvals_migrator
+      ensure: present
--- /dev/null
+++ b/kubernetes/main/apps/database/cloudnative-pg/cluster/approvals-runtime-db-externalsecret.yaml
@@ -0,0 +1,28 @@
+---
+apiVersion: external-secrets.io/v1
+kind: ExternalSecret
+metadata:
+  name: dev-env-approvals-runtime-db
+  namespace: database
+spec:
+  secretStoreRef:
+    kind: ClusterSecretStore
+    name: onepassword-connect
+  refreshInterval: 1h
+  target:
+    name: dev-env-approvals-runtime-db
+    creationPolicy: Owner
+    deletionPolicy: Delete
+    template:
+      engineVersion: v2
+      mergePolicy: Replace
+      metadata:
+        labels:
+          cnpg.io/reload: "true"
+      type: kubernetes.io/basic-auth
+      data:
+        username: dev_env_approvals_runtime
+        password: '{{ .DB_PASSWORD }}'
+  data:
+    - secretKey: DB_PASSWORD
+      remoteRef: {key: dev-env-approvals, property: DB_PASSWORD}
```

### Dedicated Traefik listener and exact tunnel hostname

The ordinary external listener cleans doubled slashes before it matches a route. The new listener keeps them for route matching and refuses encoded separators. The existing web, websecure and metrics entry points stay the defaults for routers that omit them. The LoadBalancer ports are unchanged. The Cloudflare Tunnel hostname goes before the wildcard and verifies the approval-only public TLS certificate.

```diff
--- a/kubernetes/main/apps/network/traefik/traefik-external/app/helmrelease.yaml
+++ b/kubernetes/main/apps/network/traefik/traefik-external/app/helmrelease.yaml
@@ -129,0 +130,19 @@
+      approval:
+        port: 8445
+        expose:
+          default: false
+        asDefault: false
+        observability:
+          accessLogs: false
+          tracing: false
+        http:
+          sanitizePath: false
+          aliasHeadersStrategy: reject
+          encodedCharacters:
+            allowEncodedSlash: false
+            allowEncodedBackSlash: false
+            allowEncodedNullCharacter: false
+            allowEncodedSemicolon: false
+            allowEncodedPercent: false
+            allowEncodedQuestionMark: false
+            allowEncodedHash: false
@@ -130,0 +150 @@
+        asDefault: true
@@ -137,0 +158 @@
+        asDefault: true
@@ -144,0 +166,3 @@
+      metrics:
+        asDefault: true
+
--- a/kubernetes/main/apps/network/cloudflare-tunnel/app/helmrelease.yaml
+++ b/kubernetes/main/apps/network/cloudflare-tunnel/app/helmrelease.yaml
@@ -21,4 +21,8 @@
   values:
+    global:
+      createDefaultServiceAccount: false
     controllers:
       cloudflare-tunnel:
+        serviceAccount:
+          name: dev-env-approvals-origin
         replicas: 2
@@ -94,2 +98,7 @@
             ingress:
+              - hostname: approve.haynesnetwork.com
+                originRequest:
+                  originServerName: approve.haynesnetwork.com
+                  httpHostHeader: approve.haynesnetwork.com
+                service: https://dev-env-approvals-origin.network.svc.cluster.local:443
               - hostname: "haynesnetwork.com" # apex — the * wildcard matches exactly one label, so bare apex needs its own rule (OPS-005)
```

### Migrate the approval tables

Use an authorized PostgreSQL administrator on the primary via the existing local peer-authenticated maintenance path. Start in the `dev_env_approvals` database and verify that it and its `portal` schema are the new isolated database and schema. The runtime role should still be unused. Use the checked-in migration files from the exact reviewed app checkout. Record both file hashes and the successful transaction privately. The migrator owns the schema and the new tables and has no login or password.

```sql
\set ON_ERROR_STOP on
BEGIN;
REVOKE ALL ON DATABASE dev_env_approvals FROM PUBLIC;
REVOKE ALL ON SCHEMA public FROM PUBLIC;
REVOKE ALL ON SCHEMA portal FROM PUBLIC;

SET LOCAL ROLE dev_env_approvals_migrator;
\i web/portal/session/migrations/001_sessions.sql
\i web/portal/session/migrations/002_phone_approvals.sql
RESET ROLE;

GRANT CONNECT ON DATABASE dev_env_approvals TO dev_env_approvals_runtime;
GRANT USAGE ON SCHEMA portal TO dev_env_approvals_runtime;
GRANT SELECT, INSERT, DELETE ON portal.sessions, portal.approval_challenges
  TO dev_env_approvals_runtime;
GRANT SELECT, INSERT, UPDATE ON portal.approval_phones TO dev_env_approvals_runtime;
COMMIT;
```

Migration 002 creates both phone tables, `approval_phones` and `approval_challenges`. Migration 001 also creates `pending_logins`, which this app does not use. It gets no grant on that table, no schema CREATE, no login as the migrator and no default grants for future tables. Check a TLS runtime connection through the fixed service name. Verify the approved operations and verify that DDL, other databases and ungranted tables are refused. A failed transaction leaves the migration unapplied. Before retrying check the catalog and recorded hashes. Roll back access through the managed runtime role and CONNECT grant. Keep the database and its tables for recovery. Any database restore still needs the current allowlist and a separate security check before service resumes.

### Values in 1Password

The approved provisioner creates one item named `dev-env-approvals` in the vault served by `onepassword-connect`. Check the vault's current name and permissions. Never put actual values in a commit, a PR, a console capture, a runbook or an install command line.

| Field | Who sets it | Projects to |
| --- | --- | --- |
| `OIDC_SUBJECT` | Tom or his approved identity administrator matches the exact Authentik UUID for Tom and checks his direct Admins membership. | App `config.json` and Authentik's private subject environment variable. |
| `OIDC_CLIENT_SECRET` | Authentik generates it. Tom transfers it from the approved client to 1Password. | App `oidc-secret`. |
| `DB_PASSWORD` | The database administrator generates an independent random runtime password. | CNPG runtime Basic Auth Secret and app `db-password`. |
| `PHONE_KEY` | The deployment owner generates 32 independent random bytes and stores standard base64. | Both app replicas get the same `phone-key`. |
| `PHONE_GENERATION` | The deployment owner generates an independent string of 32–128 letters, digits, hyphens or underscores. | Both app replicas get the same `phone-generation`. |

The client ID is `dev-env-approvals`. Kubelet supplies and refreshes the 600-second operator token. Cert-manager issues both the internal app leaf and the approval-only public edge certificate. The three CA files are public pinned trust roots. Verify their current fingerprints for the fixed destinations. Rotate the phone key or generation only as an explicit reset with the route closed, knowing that existing phones will need setup again. Keep both copies aligned and review the rolling update. Reloader restarts the app on serving and runtime Secret updates. The gate restarts when its serving certificate changes. Its in-memory visitor counters then start empty. While the single gate restarts, the page can be briefly unavailable.

## Cloudflare and network checks

Today the tunnel sends matching wildcard hosts to the shared external Traefik Service. The repo also declares an external Traefik LoadBalancer. A LAN client can reach the ordinary external listener without Cloudflare and can supply a made-up `Cf-Connecting-Ip`. The approval route belongs to a separate, unexposed listener. The new ClusterIP origin reaches the Nginx gate, which accepts the tunnel's named Cilium identity. The dedicated Traefik port accepts the gate identity. A usual pod or LAN client cannot use either port after Cilium has enforced the policies. Confirm this on the actual nodes and keep the route closed if a tested direct path succeeds. Node and trusted controller access remains part of the infrastructure trust boundary.

A missing `Cf-Connecting-Ip` or a value outside the expected address syntax gets a 404 at the gate. Cloudflare provides the address. Confirm Pseudo IPv4 and visitor-IP transforms preserve the intended address, and ensure a same-zone Worker cannot change the header for this hostname. The gate checks the raw path before Traefik's own normalization. It rejects percent escapes in the path, doubled slashes and dot segments. It passes the original query, including encoded callback values. Traefik itself admits only the declared GET and POST path pairs. The health endpoints have no public rule.

Nginx admits the first request and 15 additional immediate requests per visitor. Thereafter each slot takes about 250 ms to refill. One gate keeps that state before load balancing. A gate restart clears its counters, and its bounded memory zone can evict entries under extreme address churn. The stock Traefik 3.8.3 rate middleware discards idle buckets after two seconds, which can restore a burst too early. The gate avoids that expiry and lets the exact Traefik build keep its role as the path and method router. [NGINX request limiting](https://nginx.org/en/docs/http/ngx_http_limit_req_module.html) · [Traefik request path handling](https://doc.traefik.io/traefik/v3.8/security/request-path/)

Tom approves each zone change and whether to trust Cloudflare with the approval traffic. With that approval, the domain operator checks the following settings for this hostname. The dashboard and subscription are outside Git.

| Setting | Required result and check |
| --- | --- |
| DNS, tunnel and origin TLS | Proxied CNAME follows the existing tunnel target. The exact hostname selects the new origin before the wildcard. The tunnel uses SNI `approve.haynesnetwork.com` and verifies the certificate. The host is itself the public URL. |
| Cache, Cache Rules, Cache Everything, Workers cache and edge TTL overrides | Bypass the cache for the whole hostname, including assets, redirects and errors. Repeat visits from an approved synthetic client and check `Cache-Control: no-store, no-transform`, no increasing `Age` and no `CF-Cache-Status: HIT` or `STALE`. Review the final matched rule in Cloudflare Trace. [Cloudflare Cache Rules](https://developers.cloudflare.com/cache/how-to/cache-rules/settings/) |
| Rocket Loader, script injection, minification, HTML rewrites, challenges and Workers | Disable features that rewrite or inject content on this origin. Review Speed, Transform Rules, Zaraz, Snippets, Workers, WAF/Bot rules and challenge exceptions. Check the approved page and fixed assets against origin bytes with the same Accept header, verify CSP and no extra scripts, and complete the callback and WebAuthn walk on the actual browser. Compression can change wire bytes; compare decoded bytes. |
| URL normalization, rewrites and redirect rules | Test the raw path before Cloudflare could rewrite inputs. Where the zone normalizes to origin, add a host-scoped WAF block on `raw.http.request.uri.path` for a percent escape, doubled slash or a dot segment. In every case probe disallowed spellings from outside and show that none reaches a backend, and show that encoded query values on valid callbacks survive. The raw field can still reflect basic Cloudflare HTTP normalization. If the rule or required observation is unavailable, keep the route closed. [Cloudflare raw URI path](https://developers.cloudflare.com/ruleset-engine/rules-language/fields/reference/raw.http.request.uri.path/) |
| Headers, visitor IP, Cloudflare Access and security rules | Preserve the real client address and app security and cookie headers. Confirm two test visitors have independent budgets and malformed or missing addresses fail closed. Review all same-zone Workers and request transformations. Keep the public hostname free from an unintended shared login or redirect. |
| Logs and diagnostics | Route and gate access logs and tracing are disabled for the callback-bearing entry point. Review Cloudflare Logpush, request capture and support features for query retention. Report statuses and test IDs privately. Never save callback URLs with authentic codes or state. |

In the approved zone, set the raw-path custom rule to **Block** with the following expression. It reads the path field, so a valid percent-encoded query remains available to the app. The separate whole-host cache bypass matches `http.host eq "approve.haynesnetwork.com"`. Check both in Trace before opening the route. [Cloudflare expression functions](https://developers.cloudflare.com/ruleset-engine/rules-language/functions/)

```text
http.host eq "approve.haynesnetwork.com" and (
  raw.http.request.uri.path contains "%" or
  raw.http.request.uri.path contains "//" or
  raw.http.request.uri.path contains "/./" or
  raw.http.request.uri.path contains "/../" or
  ends_with(raw.http.request.uri.path, "/.") or
  ends_with(raw.http.request.uri.path, "/..")
)
```

## Shutoff

Keep an approved rollback commit ready. In one GitOps revert remove the public IngressRoute and exact tunnel host rule, restore the old Ask-link settings if they changed, disable both phone-notice flags and the paired operator approval flags, reapply the Authentik deny-all binding and set the dedicated database runtime role to NOLOGIN in its managed spec. Prune the app Deployment and gate if taking the feature fully out of service. Preserve the namespace, claim, database and ledger. Flux applies the changes asynchronously. The first check is that the route has disappeared from Traefik and an outside request cannot reach the app. Then confirm both rollouts, no new phone notices, revoked Authentik grants and the original portal working. Read the previous Helm revisions before removing listener configuration. DNS caches can outlast the route. Suspending a Flux Kustomization alone leaves the running resources in place.

## Kyverno and local proof

Review the Enforce rules at `kubernetes/main/apps/kyverno/policies/app/kustomization.yaml` again at installation. The scope on the pinned repo is as follows.

| Policy | Effect on this lane |
| --- | --- |
| `pod-security-baseline` | Both pod templates satisfy Baseline and Restricted. They have no privileged flags, host namespaces, hostPath or added capabilities. |
| `restrict-image-registries` and `verify-haynesnetwork-images` | `ghcr.io` and `docker.io` are allowed. The enforced signing rule selects `ghcr.io/thaynes43/haynesnetwork*`, outside the two images here. The separate thaynes43 image verification is audit. Require the verified signed app digest at install. |
| `restrict-rbac-escalation` | Each binding refers to its explicit, narrow Role. No Role uses wildcard permissions, bind, escalate or impersonate. |
| `dev-env-require-cpu-limit` | Selects `dev-agents`. Both templates in this draft also set CPU requests and limits. |
| `dev-env-exec-guard` and `dev-env-archive-guard` | The exec policy matches agent connection requests. The archive policy targets active-session storage and agency in `dev-agents`. Flux and the Kubernetes controllers creating the approval objects can proceed. |
| `dev-env-maintenance-exec`, `dev-env-maintenance-executor` and `dev-env-maintenance-network` | Apply to the maintenance executor namespace, broker or maintenance-grant actors. They do not apply to the approval app controller, ingress allow or edge. |
| `default-cpu-request` and BestEffort alert | Requests are already present. The default mutator has nothing to add. The BestEffort rule is monitoring. |

The app's operator ingress complements its own egress allow. The existing operator policy selects the control plane and otherwise denies requests from the new namespace. The narrow rule ships after the guard, under the same held rights Kustomization.


The proof script under `approvals/proof` uses the Kubernetes 1.35.0 envtest binaries, the Flux v2.10.2 CRDs, Traefik v3.8.3 and its chart 43.4.0 CRDs, and Nginx 1.30.9 from the pinned gate image. Use a fresh local proof directory with one test stack. Clear inherited Kubernetes variables. The test API, local TLS echo, Traefik and gate bind loopback. An ExternalName Service substitutes for the missing envtest network data plane. The route, upstream TLS name, gate checks and deployment policy documents are taken from the draft. The echo and proxies use disposable certificates. The live tunnel and Cloudflare are outside this proof. [Traefik 3.8.3 release](https://github.com/traefik/traefik/releases/tag/v3.8.3) · [Envtest asset release](https://github.com/kubernetes-sigs/controller-tools/releases/tag/envtest-v1.35.0)

```sh
env -i PATH="$PATH" GOMAXPROCS=2 nice -n 19 python3 \
  kubernetes/main/apps/dev-env-system/approvals/proof/verify.py \
  --envtest /path/to/controller-tools/envtest \
  --flux /path/to/flux-v2.10.2-install.yaml \
  --traefik /path/to/traefik-3.8.3 \
  --traefik-crds /path/to/traefik-chart-43.4.0/crds \
  --nginx /path/to/nginx-1.30.9
```

The script needs PyYAML, Requests, OpenSSL and Kustomize. It strips all `KUBERNETES_*` variables and `KUBECONFIG` from child processes and terminates the test stack on success or failure. Its synthetic impersonation rights exist only in the disposable API. The Cilium and CephFS tests still belong to the authorized install.
