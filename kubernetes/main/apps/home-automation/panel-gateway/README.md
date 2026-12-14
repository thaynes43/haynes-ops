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

## Direct access from reserved displays

Tom chose permanent IP admission for the read-only pilot under OP1125.
The isolated private Flux configuration supplies three exact address
mappings, one for each wall display and one for the Windows test PC.
The other mount exposes only the bindings. This deployment ignores previous
tokens. The root opens Home with no activation, cookie or time limit.

Keep the internal Traefik pods as the only callers, with the proxy replacing
untrusted forwarding headers and Cilium preserving source addresses. Both
HTTP and WebSocket admission require a single listed IPv4 address. The
WebSocket also requires the expected browser origin. Do not expose the
Service, trust arbitrary forwarded headers, allow a subnet or list a shared
proxy. A reservation is not proof of device ownership. Remove its address
and roll the gateway before releasing or reassigning a display reservation.

The monitors check the client version, HTTP 403 for an unlisted address,
and authenticated upstream availability. Verify actual display access
from the reserved network path at physical handoff. Reverting this change
restores the previous image and token-only access. Keep reservations
until Tom authorizes their release.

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
