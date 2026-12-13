# panel-trial (OP1108)

A temporary LAN-only static host for the Panel MVP display trial (epic OP1097).
It serves two approved, immutable, self-contained pages and nothing else.

| Path | File | Upstream (thaynes43/hass-sandbox @ `dc5efc5457fa7460e971d9d8bf181c09da007990`) | SHA-256 |
| --- | --- | --- | --- |
| `/` and `/index.html` | `app/site/index.html` | `panel/trial/index.html` | `d04a5f7850782c103501ff4a53f7f1b311eb2d3c2c59b63a9fb5b487b943ca91` |
| `/probe.html` | `app/site/probe.html` | `panel/probe/index.html` | `de993dfb8f5914c1eba027fa91f420ee6d7ca24c7f1eed0b2137bf4f9d78eba4` |

The files are copied byte for byte. Never edit them in place, and never let a
templating step process them: the trial page contains JavaScript `${...}`
template literals. `ks.yaml` therefore has no `postBuild`, and the site
ConfigMap carries `kustomize.toolkit.fluxcd.io/substitute: disabled`.

## Integrity check

```bash
kubernetes/main/apps/frontend/panel-trial/verify.sh             # repo bytes + rendered ConfigMap
kubernetes/main/apps/frontend/panel-trial/verify.sh --upstream  # also the public raw files
```

## Route

- Host `panel-trial.haynesops.com`, HTTPS on the internal Traefik (`traefik-internal`,
  `websecure`) with the wildcard `certificate-haynesops`. Its DNS record comes from the
  internal record pattern (`external-dns.kubernetes.io/target: internal.haynesops`), as
  for the haynes-quest playtest. There is no external route, tunnel or public record.
- The IngressRoute matches only `/`, `/index.html` and `/probe.html`. nginx also
  answers 404 for any other path and 403 for any method but GET and HEAD.
- Response headers: `Content-Security-Policy: frame-ancestors 'none'`,
  `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`,
  `Referrer-Policy: no-referrer`, `Cache-Control: no-cache`. Each page's own `<meta>` CSP
  is left unchanged. The header adds no script or style directive.
- The CiliumNetworkPolicy admits only traefik-internal on 8080 and denies all egress.
  The pod has no Secret, no ServiceAccount token, and runs as a non-root user with a
  read-only root filesystem.
- Two internal Gatus checks (`panel-trial`, `panel-trial-probe`) require a 200 and each
  page's own `<title>`. They have no alerts block, so they send no notifications.

## Removal (rollback)

1. If a trial is active, restore the display’s previous Web Mode target and
   verify that its original dashboard loads before removing the site.
2. Revert the trial PR through GitOps. Remove only this directory and its
   `./panel-trial/ks.yaml` registration in the frontend Kustomization.
3. Verify that Flux has pruned the Kustomization and HelmRelease. Confirm
   the Deployment, Service, IngressRoute, CiliumNetworkPolicy and all three
   ConfigMaps are gone. Confirm that both Gatus checks have disappeared.
4. Check the authoritative internal resolver for withdrawal of the trial
   record. Bypass cached DNS at internal ingress and verify that the former
   host returns HTTP 404 on `/`, `/index.html` and `/probe.html`. Record the
   results without private addresses.
