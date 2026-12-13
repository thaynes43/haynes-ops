# Dev-env system

## Named Codex stop hosts

**Flux Local - Codex stop installer** feeds **Flux Local - Success** on pull
requests to `main`. PRs that touch neither `kubernetes/` nor the installer,
minimum file, or workflow use an offline Git and Python fast path. All other
PRs render the main cluster at the base commit and at GitHub's tested merge
commit. The job uses the pinned Flux Local toolchain, inflates Helm releases,
applies their Kustomize post-renderers, and includes the Flux bootstrap OCI
bundle. It uses committed Kubernetes files and public chart or artifact
sources wherever a download is required.

The check records the image, command and arguments of every container using
`ghcr.io/thaynes43/dev-env-operator`. The image also ships the broker and
keeper. Their rendered invocation identifies them. Each operator's flags and
namespace environment select its templates ConfigMap, which must resolve to
exactly one object while a stop host is named. Duplicate owners, multiple
operator workloads, indeterminate command or argument expansion, and
unresolved renders cause the check to refuse. A render that cannot establish
whether a stop host exists also fails closed. The installer job identifies the
failing phase or HelmRelease. For example, a Secret-backed Helm values reference,
Helm values `targetPath`, chart `valuesFiles`, or a move away from the rendered
Git artifact needs renderer support before it can pass. That applies to any
app because its rendered workload or ConfigMap can affect J44. Removing only stop hosts can
pass even when the base host flag is malformed. A Flux or shared-component
edit passes when the rendered effective state is unchanged.

**DESIGN-068 §7.2 extension.** When a PR adds or changes a stop host, changes a
template digest, or adds or changes an agent-image flag with names present,
the job qualifies every distinct resulting digest that could serve a named
host. This includes the template's `image` and `rollout.newSessionsOnlyImage`,
the known agent-image flags, and other flags whose value uses the agent image
repository. An exact Codex RC session name and UID can prove that its override
targets a different session. A parent and idempotency key alone do not prove
that exclusion.

The [minimum file][minimum] requires exactly `minimum` and `source`. Once the
file is installed, floor changes ship alone, cannot decrease the floor, and
must match the PR head in the tested merge. A PR changing installer code or
its workflow cannot also change stop hosts or candidate digests. Once the
installer is on `main`, the gate runs the policy from the base commit and the
fixtures exercise the proposed code. **Diff Scope - Success** independently
runs the base policy when a PR changes the Flux Local workflow together with
Kubernetes files or the minimum. **Flux Local - Success** checks edits to the
Diff Scope workflow in turn. Maintainers review the bootstrap and changes to
the workflow definitions, including a standalone edit that would disable a gate
for later PRs. The required checks follow GitHub's branch-protection freshness
policy. The same installer runs on pushes to `main` and reports an
unsafe combination if independent PRs combine after their checks. The gate
covers GitOps inputs rendered in CI. Direct cluster edits and live values are
outside that input.

In Actions, qualification pulls the exact SHA-256 reference from
`ghcr.io/thaynes43/dev-env` and runs `/usr/local/bin/agentd version --format=json`
with a read-only filesystem, no network, no mounts or injected secrets, and
memory and process limits. The probe has a 15-second deadline and 4 KiB stdout
cap. It requires one JSON object with unique top-level keys, `binary` equal to
`agentd`, a released version at or above the minimum, and integer
`codexStopRecovery` equal to `1`. A leading `v` is accepted. Prereleases and
build metadata refuse.

The Actions summary records the exact digest, version, capability, minimum
and verdict. Installer changes and manual workflow dispatch run the dry
evidence job. Its historical fixtures use the 2.116.0 floor and require
**QUALIFIED** for the pinned 2.116.0 image and **REFUSED** for the pinned 2.114.0
image. The summary preserves the reported token when it includes `v`.

[minimum]: ../../../../.github/codex-stop-installer-minimum.json
