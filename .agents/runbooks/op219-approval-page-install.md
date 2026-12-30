# Held install plan for the phone approval page (OP219)

Tom's public-access decision is pending. All five Flux Kustomizations are suspended. Use separately approved Git changes and record each applied revision. Verify signed operator, keeper and portal digests for slices 6b, 6c and 6e. Check each patch with `git apply --check --unidiff-zero`. Apply the two Authentik patches in order.

| Step | Change | Check | Undo |
| --- | --- | --- | --- |
| 1. Exec guard and database | Require three separately approved changes: OP1599, OP1602 and OP1603. | The exec guard covers the tunnel, the sign-in service and its database, and the DNS controller (OP1599). No long-running app pod that a session can enter holds the top-level postgres16 password (OP1602). An agent Job cannot mount a database volume (OP1603). Without all three the page is not opened. Check them below. | Keep the gate in place while the page is open. |
| 2. Guard | Resume `dev-env-approvals-guard`. | Check the Deny bindings and their readiness before resuming base. Rerun `approvals/proof/verify.py` on Kubernetes 1.35 and Traefik 3.8.3. A granted drain can evict a pod when its disruption budget allows. | Remove the guard last, after the lane is closed and empty. |
| 3. Base | Resume `dev-env-approvals-base`. | Claim Bound, no backup or VolSync, restricted namespace and three eligible nodes for rollout. | Remove quota, account and network policies after app cleanup. Retain the namespace and claim. |
| 4. Rights | Resume `dev-env-approvals-rights`. The operator gets app pod reads and CallerPolicy lists. The app can call the operator on 8443. Operator and keeper write the ledger. | Compare the exact Roles and verify the ledger survives reconciliation. | Disable the flags and prune the rights. Retain the ledger. |
| 5. Identity and database | Sync the subject Secret first, then install the Authentik and DB changes below. This restarts the sign-in service pods one at a time. | Confirm the rollout and initial deny binding. Verify the exact callback, signed `auth_time`, live owner and Admins claims, S256, one-minute codes, five-minute access and 30-day refresh. Verify runtime TLS to this database and refusal of other databases, DDL and ungranted tables. | Use the Authentik and DB shutoff steps. |
| 6. Keeper then operator | Install their approved pins and flag pairs below. | Keeper leads and reads the ledger. The app gets three Ask calls and `POST /v1/portal/approvals/phone-added`. Verify the home portal. | Remove each flag pair as listed under Shutoff. Roll back pins if needed. |
| 7. App | Pass the first namespace check below, replace the placeholder digest and resume `dev-env-approvals-app`. | Verify CA fingerprints, exact file set, projected token, separate nodes, Cilium traffic and removal across nodes. Confirm runtime Secret or serving certificate changes roll both pods. | Scale to zero and prune the app as listed under Shutoff. |
| 8. Public route | With Tom's approval, repeat the namespace and exec-guard checks before resuming `dev-env-approvals-route`. Keep the Authentik deny binding enabled for the route and log checks. | Check DNS, TLS, refusals, cache and logs from outside the LAN. Once those pass, set the order-0 binding to `enabled: false` in the Authentik blueprint and verify the other bindings still apply. | Close the route and restore the Authentik deny binding. |
| 9. Tom's phone | With Wi-Fi off, use a direct link to a harmless Ask, enroll, Approve, Deny another and remove the passkey. | Record the decisions, phone-added push, refusal after removal and Tom's acceptance. | Remove the phone, revoke its Authentik refresh grant and close the route if needed. |
| 10. Ask push link | After step 9, install slice 6e and add `--ask-notify-approval-origin=https://approve.haynesnetwork.com` beside `--ask-notify-portal-origin=https://dev-env-v2.haynesops.com`. | A harmless approval or grant push opens the exact Ask. Plain questions keep the home link. | Remove the added flag. Roll back the keeper pin if needed. |

## Checks before opening

- Read `kubectl get validatingpolicy.policies.kyverno.io dev-env-exec-guard -o yaml`. Compare the installed policy identity, generation, Ready status and enforced account coverage to the approved OP1599 revision. Use the policy record only for this check.
- OP1599 alone is not enough. Authentik and this page both keep their data in postgres16. A session with its top-level password or its files could sign in as Tom, add its own phone and approve its own requests. The phone list does not stop that, because the app itself records the new phone. Only the phone-added push would show it. Read the closing evidence of OP1602 and OP1603, including the change of the password that the app pods held, before step 5 and again before step 8. Do not test this against live pods or read a Secret.
- Before step 7 and again before step 8, list every listable namespaced resource type and compare names with the built base and rights. Allow the namespace's default account and root CA ConfigMap. Before step 7 require zero pods. At step 8 require the built app objects, their controller-created children (ReplicaSets, pods, endpoints, EndpointSlices, CertificateRequests and Secrets) and expected events only. Verify every pod's controlling ReplicaSet UID and its Deployment UID, the app account, and the exact volumes. List every pod's PVCs and require that only these app pods mount `dev-env-approval-phones`. Treat unexpected objects, pods or a failed list as a stop.
```sh
set -o pipefail
kubectl api-resources --namespaced=true --verbs=list -o name |
  while IFS= read -r kind; do kubectl -n dev-env-approvals get "$kind" -o name || exit 1; done
kubectl -n dev-env-approvals get pods -o custom-columns='POD:.metadata.name,ACCOUNT:.spec.serviceAccountName,OWNERS:.metadata.ownerReferences[*].uid,CLAIMS:.spec.volumes[*].persistentVolumeClaim.claimName'
```
- The route follows WowForever's tunnel and DNS pattern. It uses the wildcard Secret already reflected into `network`, like Plex. Traefik verifies the app's own serving certificate.
- Traefik requires `Cf-Connecting-Ip`. Each of three copies allows four requests a second, burst 16. A visitor can reach three times one copy's limit. IPv6 visitors can change addresses and LAN visitors can supply the header. This limits load. Approval requires passkey verification, which can use a device passcode. Apple can sync the passkey to other devices.
- Verify Cloudflare preserves Host, visitor IP, page bytes and security headers. Check Workers, rewrites, script injection, Access and challenges. Require `no-store, no-transform` and no cache HIT or STALE. Check that normalized paths are refused or reach exact allowed paths, health paths are refused and encoded callback queries survive.
- Before enabling sign-in, use made-up code and state markers on allowed and refused callback requests. Check the app and both Traefik log streams, Authentik's server and worker logs at debug level, and Cloudflare Security Events and all applicable Logpush destinations for the callback query, code and state. Rehearse a successful OAuth exchange on a disposable Authentik with the deployed image and debug settings. Search its logs for the rehearsal code and state before enabling live sign-in. Match Cloudflare records by Ray ID. Check configured fields and filters too, including full request URI and logged redirect headers. Keep sign-in off if any marker or callback query can be collected, or if sampling or missing records leave the check unresolved. Use synthetic data for the log evidence.
- Reach each app pod separately with the exact TLS hostname and a disposable phone. Remove it through A and require refusal on B's next check. Repeat after restarting B and restoring the sealed row in the disposable database. Preserve the current allow directory outside backups. Record results privately.
- Trusted identities include cluster administrators, Headlamp, Flux, Kubernetes controllers, node agents, both Traefik controllers, Cilium, CephFS and storage administrators, Secret and certificate controllers, Authentik, CNPG, 1Password and Cloudflare. The workbench session profile and v1 accounts `dev/dev-env` and `upgrade-agent/dev-env-ops` act as cluster administrators and can bypass every guard here, approvals included. Requests made as the workbench service account remain subject to the rules inside `dev-env-approvals`.
- The guard covers the five named Flux Kustomizations and the shared source fields. Shared Flux ancestors can be reconciled, suspended or resumed. Reconcile leaves suspended children suspended. Resuming an ancestor reapplies Git. Review current bindings and active grants.
- Anyone who can merge to haynes-ops can change the page. For Tom's review, make `@thaynes43` sole code owner for `approvals/` and its parent kustomization, external Traefik and its routes, both tunnel apps, the Kyverno exec guard and `.github/CODEOWNERS`. Require code-owner approval on `main`, dismiss stale approvals, restrict review dismissal and remove agent and bot bypasses.

## Shutoff

1. For an approved immediate stop, run `kubectl -n network delete ingressroutes.traefik.io dev-env-approvals`. Check the outside URL stops reaching the app. Flux can recreate the route until the next change lands.
2. Remove the `dev-env-approvals-route` document from `approvals/ks.yaml` in Git. Its pruning removes the IngressRoute and Middleware. Confirm DNS cleanup. Suspending Flux leaves installed resources in place.
3. Set `enabled: true` on the order-0 `dev-env-approvals-shutoff` policy binding in the Authentik blueprint. It returns false for every new authorization for this application. Verify the worker applied the blueprint and the provider refuses new codes. Existing grants need separate revocation.
4. For each refresh grant of the `dev-env-approvals` provider, run the authenticated Authentik API command `DELETE /api/v3/oauth2/refresh_tokens/<id>/`. Verify the provider has no refresh grants left.
5. Remove `--ask-notify-approval-origin` from the keeper HelmRelease in Git. Verify plain and approval Ask pushes use the home portal.
6. Remove `--enable-portal-approvals` and `--portal-approvals-issuer` from the operator HelmRelease in one Git change.
7. Remove `--enable-phone-notices` and `--phone-notice-removal-url` from the keeper HelmRelease in one Git change.
8. Set the approval Deployment's `spec.replicas: 0` in Git and wait for all pods to exit.
9. Remove the `dev-env-approvals-app` document from `approvals/ks.yaml` in Git to prune the app's serving and runtime resources.
10. Set `login: false` for `dev_env_approvals_runtime` in CNPG's `cluster16.yaml` in Git.
11. As the DB administrator run `REVOKE CONNECT ON DATABASE dev_env_approvals FROM dev_env_approvals_runtime;` and verify refusal. Retain the database, claim and ledger.

## Keeper and operator flags

```diff
--- a/kubernetes/main/apps/dev-env-system/keeper/app/helmrelease.yaml
+++ b/kubernetes/main/apps/dev-env-system/keeper/app/helmrelease.yaml
@@ -147,0 +148,2 @@
+              - --enable-phone-notices=true
+              - --phone-notice-removal-url=https://approve.haynesnetwork.com/phone/this
--- a/kubernetes/main/apps/dev-env-system/operator/app/helmrelease.yaml
+++ b/kubernetes/main/apps/dev-env-system/operator/app/helmrelease.yaml
@@ -996,0 +997,2 @@
+              - '--enable-portal-approvals=true'
+              - '--portal-approvals-issuer=https://authentik.haynesnetwork.com/application/o/dev-env-approvals/'
```

## Authentik client

Tom or his approved identity administrator sets `OIDC_SUBJECT` in the `dev-env-approvals` 1Password item. Tom copies the generated `OIDC_CLIENT_SECRET` there. The database administrator sets `DB_PASSWORD`. The deployer sets `PHONE_KEY` to 32 random bytes in standard base64 and `PHONE_GENERATION` to an independent 32–128 character string of letters, digits, hyphens and underscores. Both copies use the same values. Rotate the last two with the route closed and an approved phone reset. A generation change cuts off old phones once both copies have restarted.

Install this Secret projection first and confirm `dev-env-approval-subject` is synced with a populated `subject` key without printing its value. Then install the Helm release and blueprint changes. The reference is optional, and the approval policy refuses an empty value. Chart 2026.8.5 renders three server and three worker replicas with the default Deployment rolling strategy. Kubernetes rounds 25% down to zero unavailable and up to one surge per Deployment. Start with all three servers available and watch the sequential replacements keep at least two available.

```diff
--- a/kubernetes/main/apps/network/authentik/app/kustomization.yaml
+++ b/kubernetes/main/apps/network/authentik/app/kustomization.yaml
@@ -11,0 +12,1 @@
+  - ./dev-env-approval-subject.yaml
--- /dev/null
+++ b/kubernetes/main/apps/network/authentik/app/dev-env-approval-subject.yaml
@@ -0,0 +1,6 @@
+apiVersion: external-secrets.io/v1
+kind: ExternalSecret
+metadata: {name: dev-env-approval-subject, namespace: network}
+spec: {secretStoreRef: {kind: ClusterSecretStore, name: onepassword-connect}, refreshInterval: 1h,
+       target: {name: dev-env-approval-subject, creationPolicy: Owner, deletionPolicy: Delete},
+       data: [{secretKey: subject, remoteRef: {key: dev-env-approvals, property: OIDC_SUBJECT}}]}
```

```diff
--- a/kubernetes/main/apps/network/authentik/app/helmrelease.yaml
+++ b/kubernetes/main/apps/network/authentik/app/helmrelease.yaml
@@ -38,1 +38,1 @@
-        secret.reloader.stakater.com/reload: authentik-secret
+        secret.reloader.stakater.com/reload: authentik-secret,dev-env-approval-subject
@@ -44,0 +45,3 @@
+      env:
+        - name: DEV_ENV_APPROVAL_SUBJECT
+          valueFrom: {secretKeyRef: {name: dev-env-approval-subject, key: subject, optional: true}}
@@ -53,0 +57,1 @@
+        - authentik-approval-blueprints
--- a/kubernetes/main/apps/network/authentik/app/kustomization.yaml
+++ b/kubernetes/main/apps/network/authentik/app/kustomization.yaml
@@ -64,0 +65,3 @@
+  - name: authentik-approval-blueprints
+    options: {disableNameSuffixHash: true}
+    files: [blueprints/101-dev-env-approvals.yaml]
--- /dev/null
+++ b/kubernetes/main/apps/network/authentik/app/blueprints/101-dev-env-approvals.yaml
@@ -0,0 +1,79 @@
+version: 1
+metadata: {name: dev-env-approvals}
+entries:
+  - model: authentik_policies_expression.expressionpolicy
+    id: approval-shutoff
+    identifiers: {name: dev-env-approvals-shutoff}
+    attrs: {execution_logging: false, expression: "return False"}
+  - model: authentik_policies_expression.expressionpolicy
+    id: approval-person
+    identifiers: {name: dev-env-approvals-person}
+    attrs:
+      execution_logging: false
+      expression: |
+        from os import getenv
+        owner = getenv("DEV_ENV_APPROVAL_SUBJECT", "")
+        return bool(owner and request.user.is_active and str(request.user.uuid) == owner)
+  - model: authentik_policies_expression.expressionpolicy
+    id: approval-pkce
+    identifiers: {name: dev-env-approvals-s256}
+    attrs:
+      execution_logging: false
+      expression: |
+        return bool(request.context.get("oauth_code_challenge")) and request.context.get("oauth_code_challenge_method") == "S256"
+  - model: authentik_providers_oauth2.scopemapping
+    id: approval-live-profile
+    identifiers: {name: dev-env-approvals-live-profile}
+    attrs:
+      scope_name: profile
+      description: Current approval owner and direct Admins membership.
+      expression: |
+        from os import getenv
+        from authentik.core.models import User
+        owner = getenv("DEV_ENV_APPROVAL_SUBJECT", "")
+        current = User.objects.get(pk=user.pk)
+        active = bool(owner and current.is_active and str(current.uuid) == owner)
+        admin = active and current.groups.filter(name="authentik Admins").exists()
+        return {"preferred_username": current.username, "portal_is_active": active, "portal_is_admin": admin}
+  - model: authentik_providers_oauth2.oauth2provider
+    id: approval-provider
+    identifiers: {name: dev-env-approvals}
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
+        - {matching_mode: strict, url: "https://approve.haynesnetwork.com/auth/callback", redirect_uri_type: authorization}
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
+    identifiers: {slug: dev-env-approvals}
+    attrs: {name: Dev Env Approvals, provider: !KeyOf approval-provider, policy_engine_mode: all, meta_hide: true}
+  - model: authentik_policies.policybinding
+    identifiers: {target: !KeyOf approval-application, order: 0}
+    attrs: {policy: !KeyOf approval-shutoff, enabled: true, failure_result: false}
+  - model: authentik_policies.policybinding
+    identifiers: {target: !KeyOf approval-application, order: 10}
+    attrs: {policy: !KeyOf approval-person, enabled: true, failure_result: false}
+  - model: authentik_policies.policybinding
+    identifiers: {target: !KeyOf approval-application, order: 20}
+    attrs: {group: !Find [authentik_core.group, [name, authentik Admins]], enabled: true, failure_result: false}
+  - model: authentik_policies.policybinding
+    identifiers: {target: !KeyOf approval-application, order: 30}
+    attrs: {policy: !KeyOf approval-pkce, enabled: true, failure_result: false}
```

## Database roles and tables

Replace `__APP_POD_CIDR__` with the verified pod range. Keep these HBA rules before the shared rules. Run the reviewed migrations on the primary in `dev_env_approvals` as an authorized administrator.
```diff
--- a/kubernetes/main/apps/database/cloudnative-pg/cluster/kustomization.yaml
+++ b/kubernetes/main/apps/database/cloudnative-pg/cluster/kustomization.yaml
@@ -11,0 +12,2 @@
+  - ./approvals-database.yaml
+  - ./approvals-runtime-db-externalsecret.yaml
--- a/kubernetes/main/apps/database/cloudnative-pg/cluster/cluster16.yaml
+++ b/kubernetes/main/apps/database/cloudnative-pg/cluster/cluster16.yaml
@@ -60,0 +61,5 @@
+      - {name: dev_env_approvals_runtime, ensure: present, login: true, connectionLimit: 16,
+         inherit: false, superuser: false, createdb: false, createrole: false, replication: false,
+         bypassrls: false, inRoles: [], passwordSecret: {name: dev-env-approvals-runtime-db}}
+      - {name: dev_env_approvals_migrator, ensure: present, login: false, disablePassword: true, inherit: false,
+         superuser: false, createdb: false, createrole: false, replication: false, bypassrls: false, inRoles: []}
@@ -104,0 +110,4 @@
+      - host replication dev_env_approvals_runtime,dev_env_approvals_migrator all reject
+      - hostnossl all dev_env_approvals_runtime,dev_env_approvals_migrator all reject
+      - hostssl dev_env_approvals dev_env_approvals_runtime __APP_POD_CIDR__ scram-sha-256
+      - host all dev_env_approvals_runtime,dev_env_approvals_migrator all reject
--- /dev/null
+++ b/kubernetes/main/apps/database/cloudnative-pg/cluster/approvals-database.yaml
@@ -0,0 +1,7 @@
+apiVersion: postgresql.cnpg.io/v1
+kind: Database
+metadata: {name: dev-env-approvals, namespace: database,
+           annotations: {kustomize.toolkit.fluxcd.io/prune: disabled}}
+spec: {name: dev_env_approvals, owner: postgres, cluster: {name: postgres16},
+       ensure: present, databaseReclaimPolicy: retain,
+       schemas: [{name: portal, owner: dev_env_approvals_migrator, ensure: present}]}
--- /dev/null
+++ b/kubernetes/main/apps/database/cloudnative-pg/cluster/approvals-runtime-db-externalsecret.yaml
@@ -0,0 +1,12 @@
+apiVersion: external-secrets.io/v1
+kind: ExternalSecret
+metadata: {name: dev-env-approvals-runtime-db, namespace: database}
+spec:
+  secretStoreRef: {kind: ClusterSecretStore, name: onepassword-connect}
+  refreshInterval: 1h
+  target: {name: dev-env-approvals-runtime-db, creationPolicy: Owner, deletionPolicy: Delete,
+           template: {engineVersion: v2, mergePolicy: Replace,
+                      metadata: {labels: {cnpg.io/reload: "true"}},
+                      type: kubernetes.io/basic-auth,
+                      data: {username: dev_env_approvals_runtime, password: '{{ .DB_PASSWORD }}'}}}
+  data: [{secretKey: DB_PASSWORD, remoteRef: {key: dev-env-approvals, property: DB_PASSWORD}}]
```

```sql
\set ON_ERROR_STOP on
BEGIN;
REVOKE ALL ON DATABASE dev_env_approvals FROM PUBLIC;
REVOKE ALL ON SCHEMA public, portal FROM PUBLIC;
SET LOCAL ROLE dev_env_approvals_migrator;
\i web/portal/session/migrations/001_sessions.sql
\i web/portal/session/migrations/002_phone_approvals.sql
RESET ROLE;
GRANT CONNECT ON DATABASE dev_env_approvals TO dev_env_approvals_runtime;
GRANT USAGE ON SCHEMA portal TO dev_env_approvals_runtime;
GRANT SELECT, INSERT, DELETE ON portal.sessions, portal.approval_challenges TO dev_env_approvals_runtime;
GRANT SELECT, INSERT, UPDATE ON portal.approval_phones TO dev_env_approvals_runtime;
COMMIT;
```
