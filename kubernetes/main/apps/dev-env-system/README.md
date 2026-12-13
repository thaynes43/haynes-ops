# Dev-env system

## Named Codex stop hosts

**Flux Local - Codex stop installer** feeds **Flux Local - Success** on pull
requests to `main`. Git and Python check applicability before any Go setup.
Unrelated changes report `not applicable (fast path)`.

The installer supports the operator HelmRelease's direct `command` and `args`
and the `dev-env-templates` ConfigMap generated from `templates.yaml`. It checks
the base, PR head and tested merge. Adding or changing a nonempty
`--codex-remote-stop-hosts` list requires qualification, as does changing either
template pin while names are present. The digest that would deploy must match
the PR head. Separate the minimum file change from changes that name hosts
or change either image pin. The [minimum file][minimum] accepts exactly
`minimum` and `source`, and the minimum can only move up.

The source check refuses changes it cannot resolve. A stop flag elsewhere
in the manifests, indirect Helm values, alternate template lookups, or wiring
changes to the operator, templates, the shared app-template component or their
Flux entrypoints with names present require extending the installer first.
This source check relies on the supported layout and the checked-in GitOps
inputs. Direct cluster edits bypass it. GitHub branch protection controls
whether PR checks must be up to date before merging. The installer also runs
on pushes to `main`. A red run there signals an unsafe or unresolved merged
change after the fact, including when independently green PRs combine names
with a different image digest.

In Actions, the installer probes the immutable SHA-256 reference from
`ghcr.io/thaynes43/dev-env` with
`/usr/local/bin/agentd version --format=json`. The probe runs with a read-only
filesystem, no network, no mounts or injected secrets, memory and process
limits, a 15-second deadline and 4 KiB of stdout. A released version at or
above the minimum and integer capability `codexStopRecovery: 1` qualify.
A leading `v` is accepted. Prereleases and build metadata refuse.

The **Flux Local** Actions summary records the digest, reported version,
capability, minimum and verdict. Changes to the installer files and manual
workflow dispatch run the dry evidence job. It requires the pinned 2.116.0
image to report release version `2.116.0` and qualify, and the pinned 2.114.0
image to refuse. The summary preserves the binary's reported token when it
includes the optional `v`.

[minimum]: ../../../../.github/codex-stop-installer-minimum.json
