# Authentik blueprints — haynesnetwork (PLAN-011, config-as-code)

These YAML files are **Authentik blueprints** (not Kubernetes manifests). They are
delivered to the Authentik worker as a ConfigMap and applied declaratively by
Authentik's blueprint engine.

## Delivery

`app/kustomization.yaml` bundles the baseline files into a ConfigMap
(`authentik-hnet-blueprints`, `disableNameSuffixHash: true`). `app/helmrelease.yaml`
lists that ConfigMap under `values.blueprints.configMaps`, so the goauthentik chart
mounts it onto the **worker** at `/blueprints/mounted/cm-authentik-hnet-blueprints`.
Authentik discovers every `*.yaml` key there and reconciles it on an interval.

```
configMapGenerator (kustomize)  ->  ConfigMap authentik-hnet-blueprints
        |                                   |
        |  files: 10/20/30-*.yaml           |  values.blueprints.configMaps: [authentik-hnet-blueprints]
        v                                   v
   git (this dir)                     worker /blueprints/mounted/cm-.../  -> blueprint apply
```

## Baseline files (discovered — drift-zero reproduction of the live estate)

| File | Concern | Model(s) | Notes |
|---|---|---|---|
| `10-hnet-brand.yaml` | Brand | `authentik_brands.brand` | Title `haynesnetwork`, logo/favicon/background media paths (`hnet/…`), and the full ~70 KB brand custom CSS. Keyed on `brand_uuid` (the default brand). |
| `20-hnet-flows.yaml` | Flows + stages + bindings + flow policies | `authentik_flows.*`, `authentik_stages_*`, `authentik_policies*` | The four login-surface flows: `default-authentication-flow`, `default-source-authentication`, `default-source-enrollment`, `default-invalidation-flow`. Titles + full stage/policy graph, verbatim from each flow's `…/export/`. |
| `30-hnet-sources.yaml` | Sources | `authentik_sources_plex.plexsource` | The Plex OAuth source `HaynesTower`. Non-secret fields only; `plex_token` is omitted so the partial-update never touches the live secret. |

**Drift-zero:** every attr in the baseline mirrors what is live as of 2026-07-10, so
merging to `main` and letting Flux/Authentik apply them changes nothing observable. The
only delta ever measured against the branding apply-seed was a single trailing newline in
the brand CSS (Authentik strips it on save); the committed CSS matches the *live* value.

### Where is the "groups + policies" baseline file?

The live estate has **no haynesnetwork-specific standalone groups or policies** to
reproduce. The login flows' expression policies are intrinsic to the flow graph and live
in `20-hnet-flows.yaml`; the only net-new group + policy (`mfa-exempt` + the skip policy)
belong to the MFA change and are scoped into `pending/40-hnet-mfa.yaml`. The system
groups (`authentik Admins`, `authentik Read-only`, `grafana_admin`) are deliberately left
unmanaged.

### Deferred (Q-11): OIDC provider + application

`Provider for haynesnetwork` (pk 109) and its application are **not** blueprinted here —
whether to adopt them into GitOps is the plan's open **Q-11** (provider secrets stay in
1Password regardless). A sanitized snapshot lives in `../../exports/` for reference.

New OIDC apps do not wait on Q-11: `90-cigar-journal-oidc.yaml` is the first OAuth2
provider + application created *as* a blueprint (2026-08-30). Its `client_secret` is
deliberately absent from the file — Authentik generates it on create and the partial
update never touches it afterwards — and is copied once into 1Password, exactly like the
UI-created six. That file also records the Subject-mode ruling (`user_uuid`, never
email/username) for any future OIDC provider whose consumer keys accounts on `sub`.

`98-wowforever-oidc.yaml` (2026-12-22) adds the WoW Forever tools client and creates its
access group `wowforever`. Tom manages the members in the Authentik admin UI, and the
file never changes them (`state: created`). The client secret is generated in the
cluster and mounted on the workers (`../wowforever-oidc-secret.yaml`), so it is not in
1Password. It is the only client here that uses refresh tokens: the app asks every five
minutes whether a signed-in person is still in the group.

`97-dev-env-v2-portal-oidc.yaml` adds the approved internal portal confidential
client (`authorization_code`, `openid profile`, strict callback, `user_uuid`). Its
application has exactly one policy binding, the existing `authentik Admins` group
(order 20), with **all** semantics: access is managed by group, not by user ID
(Tom, 2026-10-26). The staged deny binding (order 0) and the single-user `thaynes`
binding (order 10) were deleted by an earlier import with `state: absent`; those
entries are no longer in the file. The `dev-env-v2-portal-staged-deny` policy
object remains, unbound. The portal re-checks live Admins membership through its
portal-local mapping. The same blueprint owns the provider mapping relation:
managed openid, managed profile, and one portal-local mapping. There is no second
blueprint. The [M5A release packet](../../../../../../../.agents/reports/portal178-m5a/RELEASE.md)
records secret provisioning and atomic import/reference behavior. Removing a
blueprint file does **not** delete its objects; removing this file alone is not an
access revocation. Never disable or delete the Admins binding: zero enabled
bindings permits every authenticated user by default. Read back the single enabled
order-20 group binding, a successful blueprint instance, a non-null expected RSA
signer and matching JWKS RS256; a blueprint error, binding drift or missing signer
needs an alert/handoff.

## Pending file (NOT discovered)

`pending/40-hnet-mfa.yaml` — the drafted native-account MFA blueprint. It is **not** in
the `configMapGenerator` list, so it is never mounted or applied. See
`pending/README.md` for the owner-present Phase 2 activation runbook.

## Phase 2 — apply / verify / rollback (owner-present)

Blueprints are validated by the worker on apply. There is no separate offline `ak`
validator in this image, so the supported dry run is the worker's own apply against a
mounted copy, watched via the API.

```bash
CTX=haynes-ops ; NS=network
# 0) confirm the ConfigMap merged and mounted
kubectl --context $CTX -n $NS get cm authentik-hnet-blueprints -o jsonpath='{.data}' | tr ',' '\n' | grep -o '"[0-9].*\.yaml"'
kubectl --context $CTX -n $NS exec deploy/authentik-worker -c worker -- ls /blueprints/mounted/cm-authentik-hnet-blueprints

# 1) watch the worker apply the discovered blueprints (status + any errors)
kubectl --context $CTX -n $NS logs deploy/authentik-worker -c worker --tail=200 | grep -i blueprint
#    Authentik lists them under /api/v3/managed/blueprints/ with a `status` (successful|error)
#    and `last_applied_hash`. A drift-zero baseline applies with status=successful, no diffs.

# 2) rollback of the BASELINE = revert this commit. Because it is drift-zero, reverting
#    also changes nothing live; the objects simply stop being managed as code.
```

The brand/flow **content** rollback (back to stock Authentik) remains the API payloads in
`haynesnetwork:docs/ops/authentik-apply-seed/` (`brand-rollback.json`,
`flow-titles-rollback.json`).
