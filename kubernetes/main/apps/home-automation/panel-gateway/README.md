# Connected Panel pilot

OP1029 under OP1021 and OP1097. Tom authorized publication and a read-only
LAN service on 13 December 2026 Eastern (note 12164). The existing dashboards,
AppDaemon workload and UniFi displays stay unchanged. Run `./verify.sh` for
offline checks. The release comes from the Panel Image workflow in
`thaynes43/hass-sandbox`. Pin both the commit tag and registry digest.

## Private inputs

The gateway uses the same HA identity as AppDaemon for this pilot (Q05,
note 12162). External Secrets selects the single HASS token property.
No client receives it. Gateway policy declares zero actions and subscribes
to the entities for active views. HA permissions can exceed that policy.
Rotation affects both consumers. Reloader watches the gateway inputs.

Flux decrypts the separate view bindings and display digest map in
`flux-system/panel-private-config` using the existing controller key.
Keep raw bindings and activation material out of the repository. Mount
the resulting files read-only. Give each pilot browser its own activation
token through a private channel. Revoke a display by removing its digest,
re-encrypting and rolling the gateway.

## Checks and rollback

Only internal Traefik routes the HTTPS origin. Check the shell and upstream
separately in Gatus. The three pod probes check the version manifest.
An upstream outage should turn `/healthz` red while the panel remains
reachable. Verify a warning, safe reload, unchanged restart count and
a fresh snapshot after recovery without reactivation.

For a later release, revert to the prior verified tag and digest with its
matching configuration. For this first deployment, revert the pilot PR to
withdraw the route and both Flux entries. Verify removal of the route,
service and monitors. Leave the shared HA credential and original dashboards
in place. Pointing any physical display at the service is separate work.
