# Connected Panel pilot

OP1029 under OP1021 and OP1097. Tom authorized publication and a read-only
LAN service on 13 December 2026 Eastern (note 12164). The existing dashboards,
AppDaemon workload and UniFi displays stay unchanged. Run `./verify.sh` for
offline checks. The release comes from the Panel Image workflow in
`thaynes43/hass-sandbox`. Pin both the commit tag and registry digest.

## Private inputs

The gateway uses the same HA identity as AppDaemon for this pilot (Q05,
note 12162). External Secrets selects the single HASS token property.
No client receives it. The read-only profile has zero actions. The gateway subscribes
to the entities for active views. HA permissions can exceed that policy.
Rotation affects both consumers. Reloader watches the gateway inputs.

## Direct access on the main home LAN

On 18 December 2026 Tom approved read-only access from any client on the
main home LAN (OP1303). Anyone on that network can view the dashboard,
including calendar entries and door states. Home opens without registration,
cookies or an activation code. Ordinary LAN viewers retain this read-only profile.

On 21 December 2026 Tom approved viewing camera stills and live video under
the same main home LAN policy (OP1335). The internal HTTPS route sends camera
demand, still and live video requests to the gateway through `/media/cameras`
and its subpaths.

The encrypted address map covers the client addresses on that one IPv4
network. It excludes the router, network and broadcast addresses. Each
address has a distinct ID. The two displays and the Windows test PC keep
their original IDs. IDs follow addresses, so they cannot identify people.
If the home network changes, regenerate the map and recheck both boundaries.

Only internal Traefik pods may call the gateway. Keep Cilium source address
preservation and Traefik replacement of untrusted forwarding headers.
HTTP and WebSocket admission both require one exact listed address. The
WebSocket also requires the configured origin. Keep shared proxies, other
networks and public ingress excluded.

The monitors check the client version, HTTP 403 for an unlisted address
and authenticated upstream availability. Test a home browser separately.
To restore the three-client policy, revert the address map and verify that
the gateway reloads it.

## Wall display controls

OP1355 adds controls on the two reserved wall display addresses only. Keep
both reservations current. A reassigned address would transfer its rights.
The private configuration contains independent grants for lights, fans,
switches, shade controls and scenes, media, temperature and entry. Every
other address keeps read-only access. Entry operations require a second tap.
Only the owner tests physical locks and doors.

The encrypted grant file is reconciled by panel-private-config before the
gateway. The runtime checks each grant against the existing bound view and
entity. A stale grant prevents startup. Update bindings and grants together.
Never add an address because it is on the viewer network.

To disable controls, restore the previous gateway release with its matching
configuration. Remove the controls mount and both controls-related environment
settings in the same change. Verify a healthy upstream and zero enabled
actions before removing the encrypted grant file. Keep the original address
map and display URLs.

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
