# Connected Panel pilot

OP1029 / OP1097. This directory is inactive. The namespace does not include
it, the HelmRelease is suspended, and there is no ingress. Applying
the app directly would bypass the normal release process. Use
`./verify.sh` to validate the manifests offline.

## Home Assistant identity

On 13 December 2026 Tom selected AppDaemon’s existing HA credential for the
read-only pilot (OP1013 Q05, OP1029 note 12162). The panel ExternalSecret
requests the one property that AppDaemon uses for the HASS plugin. The
server reads it from `PANEL_HA_TOKEN`. Keep the rest of the AppDaemon item,
the generated AppDaemon configuration and the HA token out of the client.

The HA identity is shared. Its rights may exceed the gateway’s read policy.
The connected policy declares zero actions, and the upstream follows an
explicit list of entities for the active views. Rotation or revocation
affects both consumers. Reloader picks up updates to the panel’s copy.
Never rotate the shared credential as a panel rollback step.

The display still needs a separate session. Mount the reviewed private
bindings and display digest map as `bindings.json` and `displays.json` from
`panel-display-config`. Keep private data and activation material out of git.

## Rollout boundary

The local image tag records the build version only. Before enabling this
app, confirm OP1013 Q04, publish and pin the tested image by digest, provide
the two private files, configure internal HTTPS and test the route. Keep
the existing dashboards and devices unchanged. Check `/healthz` separately
as the HA dependency signal. During an isolated upstream outage, verify the
shell can reload, readings stay marked stale or unavailable, the process
does not restart and a fresh update arrives after recovery without a new
activation. OP1029 note 12160 describes that acceptance test.
