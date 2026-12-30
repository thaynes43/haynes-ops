# Held install plan for the phone approval page (OP219)

Tom's public-access decision is pending. All five Flux Kustomizations are suspended. Use separately approved Git changes and record the applied revision after each step. Verify signed operator, keeper and portal image digests for slices 6b, 6c and 6e before replacing any pin. Keep the current Codex login settings. Check the held diffs against the reviewed base with `git apply --check --unidiff-zero`.

| Step | Change | Check | Undo |
| --- | --- | --- | --- |
| 1. Tunnel pod guard | Ship the Kyverno list diff below in its own change. It can ship earlier. | Helm renders both named accounts. Ordinary sessions are refused pod connections. Tunnel pod replacement and site traffic work. | Revert the two list entries and their broker counterparts together. |
| 2. Base | Resume `dev-env-approvals-base`. The restricted app namespace gets a dedicated account, scoped networking and 1 GiB CephFS RWX storage for allowed phones. | Claim Bound, no backup or VolSync, app restricted and three eligible nodes for rollout. | Remove quota, account and policies after app cleanup. Retain the namespace and claim. |
| 3. Guard | Resume `dev-env-approvals-guard` before giving the app rights. | Rerun `approvals/proof/verify.py` on Kubernetes 1.35 and Traefik 3.8.3. Check Deny bindings and the real Flux, controller and session identities. Confirm workbench can replace ingress pods and is refused pod connections. | Keep it until the lane is closed and empty, then remove bindings and policies. |
| 4. Rights | Resume `dev-env-approvals-rights`. Operator gets app pods and lists CallerPolicies. App can call the operator on 8443. Operator and keeper write the named ledger. | Compare the exact Roles and verify the ledger survives reconciliation. | Turn off the feature flags and remove the Roles and network allow. Retain the ledger. |
| 5. Identity and database | Install the scoped Authentik client, DB roles and migrations below. | Check the exact callback, signed `auth_time`, live account and Admins claims, S256, one-minute codes, five-minute access and 30-day refresh. Verify role-only TLS to this database and refusal of other databases, DDL and ungranted tables. | Deny the application and revoke its refresh grants. Set the managed role to NOLOGIN and revoke CONNECT. Retain the database. |
| 6. Keeper then operator | Install their approved pins. Enable the keeper's new-phone notices, then the operator's approval flags. | Keeper leads and reads the ledger. The app gets three Ask calls and `POST /v1/portal/approvals/phone-added`. The home portal still works. | Turn off the operator flag pair first, then the keeper flag pair. Roll back pins if needed. |
| 7. App | Replace the placeholder digest and resume `dev-env-approvals-app`. | Verify CA fingerprints, exact file set, projected operator token, distinct nodes, Cilium traffic, and removal across both nodes. Confirm Reloader rolls both copies when either the runtime Secret or serving certificate changes. | Prune the Deployment and Service first. Retain the claim. Remove its runtime and serving Secrets after the pods stop. |
| 8. Public route | With Tom's approval, verify Cloudflare and resume `dev-env-approvals-route` with the Authentik app denied during the checks. | Check DNS, TLS, route refusals, cache and live logs from outside the LAN. Enable sign-in only after the checks pass. | Use the shutoff below. |
| 9. Tom's phone | With Wi-Fi off, use a direct link to a harmless Ask, enroll, Approve, Deny another and remove the passkey. | Record the decisions, phone-added push, refusal after removal and Tom's acceptance. | Remove the phone, revoke its Authentik grant and close the route if needed. |
| 10. Ask push link | After step 9 passes, install the reviewed slice 6e keeper and replace the old origin flag as shown at the end. | Send a harmless approval Ask and confirm its push opens that exact Ask. Check ordinary Ask pushes per the slice 6e contract. | Put the old flag back and roll back the keeper pin if needed. |

## Tunnel pod guard

Each tunnel pod holds the credential of the public tunnel. Keep the account list in sync with dev-env's `internal/broker/pod_exec.go`.

```diff
--- a/kubernetes/main/apps/kyverno/policies/app/dev-env-exec-guard.yaml
+++ b/kubernetes/main/apps/kyverno/policies/app/dev-env-exec-guard.yaml
@@ -106,2 +106,3 @@
          'network/multus', 'network/traefik-external', 'network/traefik-internal',
+         'network/cloudflare-tunnel', 'network/cloudflare-tunnel-sigoalumni',
          'observability/grafana', 'observability/kube-prometheus-stack-operator',
```

## Route, storage and trust checks

- The route follows WowForever's tunnel and DNS pattern. Like Plex's external route, it lives in `network` and uses the `certificate-haynesnetwork` Secret already reflected there. Traefik verifies backend TLS with the app's own certificate.
- Traefik requires `Cf-Connecting-Ip`. Each of three copies counts on its own, at four requests a second and a burst of 16. One visitor can use up to three times that limit. Someone on the home network can forge the header and avoid only this limit. Neither can approve anything. Approval requires passkey verification. A device passcode can verify the user and Apple can sync the passkey to other devices.
- Before opening, verify Cloudflare keeps the Host and visitor IP, bypasses cache across the hostname, and preserves page bytes and security headers. Check Workers, rewrites, script injection, Access, challenges and Logpush. Require `no-store, no-transform`, no cache HIT or STALE, and no captured OAuth query. Access logs and tracing are off for both the allowed callback and its Traefik-only refusal. Before enabling sign-in, use made-up code and state values to check the live logs for callbacks that match the app router and callbacks Traefik refuses. Verify normalized paths are refused or arrive as listed paths, health paths are refused, and encoded callback queries survive.
- For the storage check, reach each pod separately with the exact TLS hostname and a disposable phone. Remove it through A and require refusal on B's next check. Repeat after restarting B and restoring the sealed row in the disposable database. Preserve the current allow directory, outside backups. Record revisions and results privately.
- Kyverno guards both Traefik accounts for ordinary sessions and exempts workbench. The new rule protects the two route objects and denies pod exec, attach, port-forward and proxy for all `dev-agents` accounts by pod name prefix. CONNECT admission sees the name and options. The target account and labels are unavailable. Pod deletion and rollout restart remain available.
- Workbench can reconcile or resume shared Flux ancestors and request a source refresh. Reconcile leaves suspended objects suspended and resuming an ancestor reapplies the state in Git. The guard holds the five named Kustomizations and the shared source fields. Review RBAC for policy administration, installed bindings and active grants.
- Trusted identities include cluster administrators, Headlamp, v1 `dev/dev-env`, both Traefik controllers with cluster-wide Secret reads, Flux, Kubernetes controllers, node agents, Cilium, CephFS and storage administrators, Secret and certificate controllers, Authentik, CNPG, 1Password and Cloudflare. Anyone who can merge to haynes-ops, including agents today, can change the route or page.
- Option for Tom's review. Make `@thaynes43` the sole owner in `.github/CODEOWNERS` for the paths below. On `main`, require code-owner approval, dismiss stale approvals after a new push, restrict review dismissal, and remove agent and bot bypasses. [GitHub code owners](https://docs.github.com/en/repositories/managing-your-repositorys-settings-and-features/customizing-your-repository/about-code-owners)
  - `/kubernetes/main/apps/dev-env-system/approvals/` and `/kubernetes/main/apps/dev-env-system/kustomization.yaml`
  - `/kubernetes/main/apps/network/traefik/traefik-external/` and `/kubernetes/main/apps/network/traefik/config/ingress-routes/traefik-external/`
  - `/kubernetes/main/apps/network/cloudflare-tunnel/` and `/kubernetes/main/apps/network/cloudflare-tunnel-sigoalumni/`
  - `/kubernetes/main/apps/kyverno/policies/app/dev-env-exec-guard.yaml` and `/.github/CODEOWNERS`

## Shutoff

Removing the route or denying the Authentik app is the fastest stop. Use one GitOps revert to prune the route and rate middleware, restore the old Ask flag, disable the approval and notice flags, deny the Authentik app and mark its DB role NOLOGIN. Prune the app workloads while retaining the claim, database and ledger. Confirm the outside URL stops reaching the app first, then check the flags and grants. Suspended Flux objects leave installed resources in place.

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

```diff
--- a/kubernetes/main/apps/network/authentik/app/helmrelease.yaml
+++ b/kubernetes/main/apps/network/authentik/app/helmrelease.yaml
@@ -38,1 +38,1 @@
-        secret.reloader.stakater.com/reload: authentik-secret
+        secret.reloader.stakater.com/reload: authentik-secret,dev-env-approval-subject
@@ -44,0 +45,3 @@
+      env:
+        - name: DEV_ENV_APPROVAL_SUBJECT
+          valueFrom: {secretKeyRef: {name: dev-env-approval-subject, key: subject}}
@@ -53,0 +57,1 @@
+        - authentik-approval-blueprints
--- a/kubernetes/main/apps/network/authentik/app/kustomization.yaml
+++ b/kubernetes/main/apps/network/authentik/app/kustomization.yaml
@@ -11,0 +12,1 @@
+  - ./dev-env-approval-subject.yaml
@@ -63,0 +65,3 @@
+  - name: authentik-approval-blueprints
+    options: {disableNameSuffixHash: true}
+    files: [blueprints/101-dev-env-approvals.yaml]
--- /dev/null
+++ b/kubernetes/main/apps/network/authentik/app/dev-env-approval-subject.yaml
@@ -0,0 +1,9 @@
+apiVersion: external-secrets.io/v1
+kind: ExternalSecret
+metadata: {name: dev-env-approval-subject, namespace: network}
+spec:
+  secretStoreRef: {kind: ClusterSecretStore, name: onepassword-connect}
+  refreshInterval: 1h
+  target: {name: dev-env-approval-subject, creationPolicy: Owner, deletionPolicy: Delete}
+  data:
+    - {secretKey: subject, remoteRef: {key: dev-env-approvals, property: OIDC_SUBJECT}}
--- /dev/null
+++ b/kubernetes/main/apps/network/authentik/app/blueprints/101-dev-env-approvals.yaml
@@ -0,0 +1,73 @@
+version: 1
+metadata: {name: dev-env-approvals}
+entries:
+  - model: authentik_policies_expression.expressionpolicy
+    id: approval-person
+    identifiers: {name: dev-env-approvals-person}
+    attrs:
+      execution_logging: false
+      expression: |
+        from os import getenv
+        owner = getenv("DEV_ENV_APPROVAL_SUBJECT", "")
+        user = request.user
+        return bool(owner and user.is_active and str(user.uuid) == owner)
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

Replace `__APP_POD_CIDR__` with the verified app pod range. Keep these HBA rules before the shared rules. Run the migrations from the reviewed app revision on the primary in `dev_env_approvals` as an authorized administrator.

```diff
--- a/kubernetes/main/apps/database/cloudnative-pg/cluster/kustomization.yaml
+++ b/kubernetes/main/apps/database/cloudnative-pg/cluster/kustomization.yaml
@@ -11,0 +12,2 @@
+  - ./approvals-database.yaml
+  - ./approvals-runtime-db-externalsecret.yaml
--- a/kubernetes/main/apps/database/cloudnative-pg/cluster/cluster16.yaml
+++ b/kubernetes/main/apps/database/cloudnative-pg/cluster/cluster16.yaml
@@ -60,0 +61,6 @@
+      - {name: dev_env_approvals_runtime, ensure: present, login: true, connectionLimit: 16,
+         inherit: false, superuser: false, createdb: false, createrole: false, replication: false,
+         bypassrls: false, inRoles: [], passwordSecret: {name: dev-env-approvals-runtime-db}}
+      - {name: dev_env_approvals_migrator, ensure: present, login: false, disablePassword: true,
+         inherit: false, superuser: false, createdb: false, createrole: false, replication: false,
+         bypassrls: false, inRoles: []}
@@ -104,0 +111,4 @@
+      - host replication dev_env_approvals_runtime,dev_env_approvals_migrator all reject
+      - hostnossl all dev_env_approvals_runtime,dev_env_approvals_migrator all reject
+      - hostssl dev_env_approvals dev_env_approvals_runtime __APP_POD_CIDR__ scram-sha-256
+      - host all dev_env_approvals_runtime,dev_env_approvals_migrator all reject
--- /dev/null
+++ b/kubernetes/main/apps/database/cloudnative-pg/cluster/approvals-database.yaml
@@ -0,0 +1,13 @@
+apiVersion: postgresql.cnpg.io/v1
+kind: Database
+metadata:
+  name: dev-env-approvals
+  namespace: database
+  annotations: {kustomize.toolkit.fluxcd.io/prune: disabled}
+spec:
+  name: dev_env_approvals
+  owner: postgres
+  cluster: {name: postgres16}
+  ensure: present
+  databaseReclaimPolicy: retain
+  schemas: [{name: portal, owner: dev_env_approvals_migrator, ensure: present}]
--- /dev/null
+++ b/kubernetes/main/apps/database/cloudnative-pg/cluster/approvals-runtime-db-externalsecret.yaml
@@ -0,0 +1,18 @@
+apiVersion: external-secrets.io/v1
+kind: ExternalSecret
+metadata: {name: dev-env-approvals-runtime-db, namespace: database}
+spec:
+  secretStoreRef: {kind: ClusterSecretStore, name: onepassword-connect}
+  refreshInterval: 1h
+  target:
+    name: dev-env-approvals-runtime-db
+    creationPolicy: Owner
+    deletionPolicy: Delete
+    template:
+      engineVersion: v2
+      mergePolicy: Replace
+      metadata: {labels: {cnpg.io/reload: "true"}}
+      type: kubernetes.io/basic-auth
+      data: {username: dev_env_approvals_runtime, password: '{{ .DB_PASSWORD }}'}
+  data:
+    - {secretKey: DB_PASSWORD, remoteRef: {key: dev-env-approvals, property: DB_PASSWORD}}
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

## Last step after Tom's phone test

In the keeper HelmRelease, use `--ask-notify-approval-origin=https://approve.haynesnetwork.com` in place of `--ask-notify-portal-origin=https://dev-env-v2.haynesops.com`. Undo by putting the old flag back.
