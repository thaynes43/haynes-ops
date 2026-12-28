# Dev-env system

## Named Codex stop hosts

**Flux Local - Codex stop installer** feeds **Flux Local - Success** on pull
requests to `main`. PRs that touch neither `kubernetes/` nor the installer,
minimum file, or workflows use an offline Git and Python fast path. Changes
confined to other parts of `flux-local.yaml` run the offline installer tests.
Kubernetes changes render the main cluster at the base commit and at GitHub's
tested merge commit. The check uses the pinned Flux Local toolchain, inflates
Helm releases, applies their Kustomize post-renderers, and includes the Flux
bootstrap OCI bundle. Its inputs are committed Kubernetes files and public
chart or artifact sources.

The check identifies operator mode by the rendered invocation of an image whose
repository ends in `/dev-env-operator`. It normalizes the registry host's case
and strips the default HTTPS port. The default image entrypoint runs the
operator. Broker and version invocations and explicit keeper or `agent-run`
commands are outside operator mode. Operator flags and namespace environment
select the templates ConfigMap.

With a host named on either side, the installer refuses render failures,
unsupported features such as Secret-backed Helm `valuesFrom`, unresolved
operator argument expansion (`${...}` or `$(...)`), multiple operator workloads,
an operator image outside `ghcr.io/thaynes43/dev-env-operator`, or a missing or
ambiguous selected templates ConfigMap. Changing `spec.suspend` on a Flux
Kustomization or HelmRelease in the operator's or selected templates'
ownership chain also refuses. The renderer continues through independent
owners where possible so a failure in one app leaves the other apps available
for host discovery. If app-template fails to inflate, explicit stop hosts in
its operator container values still count. When neither side reveals a named
host, a render failure or unresolved input emits a warning and passes. Once a
host is named, an app render problem blocks the PR that introduces it. A
warning-only render problem merged before any host is named blocks the first
naming PR until the render problem is fixed. A verified removal of stop hosts
can pass when the base host flag is malformed and the resulting state
validates. A Flux or shared-component edit passes when the effective state is
unchanged.

**DESIGN-068 §7.2 extension.** When a PR adds or changes a stop host or changes
a candidate image with names present, the installer qualifies every distinct
resulting digest that could serve a named host. The candidate set comprises
the templates `image`, `rollout.newSessionsOnlyImage`, and
`--codex-rc-agent-image`. An exact session name and UID can prove that the Codex
RC override targets an unnamed session and exclude it. The coordinator's
DESIGN-067 §3.1 ruling limits named hosts to Codex remote workbench sessions
without a caller, project canary, private pilot, shared workspace or
scheduled-work origin. Pilot, task-pilot, remote-pilot, coordinator-instruction
and task-budget-worker image flags therefore fall outside the candidate set.

The [minimum file][minimum] requires exactly `minimum` and `source`. Once
installed, floor changes ship alone, cannot decrease the floor, and must match
the PR head in the tested merge. If either tree has a named host, a PR changing
installer code or its workflow cannot also change stop hosts or candidate
digests. Once the installer is on `main`, the gate runs the policy from the
base commit and the fixtures exercise the proposed code.
**Diff Scope - Success** independently runs the base policy
when a PR changes the Flux Local workflow together with Kubernetes files or
the minimum. **Flux Local - Success** checks edits to the Diff Scope workflow
in turn. The same installer runs on pushes to `main` to report unsafe
combinations that reach the default branch.

### Threat model

The installer guards against accidental misconfiguration, including Renovate
image bumps, mistaken edits, stale branches and naming a host on an image that
cannot perform the safe stop. A deliberate actor with merge rights is outside
this threat model. Under DESIGN-068 §7.2, bypassing the required check at merge
or editing the live cluster directly bypasses this fence. The coordinator
reviews every workflow edit by hand.

Residual risks include deliberate Flux suspension that lets the live state
diverge from Git, values supplied at runtime from Secrets, arbitrary images
from unrelated operator forks or registries, and editing both
`flux-local.yaml` and `diff-scope.yml` in the same PR. The installer can
identify operator invocations from a matching repository name, while an
arbitrary image can have different entrypoint behavior. Flux's
`kustomize.toolkit.fluxcd.io/ssa: IfNotPresent`,
`kustomize.toolkit.fluxcd.io/prune: disabled`, and
`kustomize.toolkit.fluxcd.io/reconcile: disabled` annotations can also cause
live objects to outlast or differ from the rendered inputs.

### Image evidence in Actions

Qualification pulls the exact SHA-256 reference from
`ghcr.io/thaynes43/dev-env` and runs `/usr/local/bin/agentd version --format=json`
with a read-only filesystem, no network, no mounts or injected secrets, and
memory and process limits. The probe has a 15-second deadline and 4 KiB stdout
cap. It requires one JSON object with unique top-level keys, `binary` equal to
`agentd`, a released version at or above the minimum, and integer
`codexStopRecovery` equal to `1`. A leading `v` is accepted. Prereleases and
build metadata refuse. After each probe, Actions removes the pulled image.

The Actions summary records the digest, version, capability, minimum and
verdict. Changes to the installer files, the minimum, or the installer job's
steps run the historical evidence against the 2.116.0 floor. Transient pull
failures get up to three retries with backoff. A pull that still fails fails
the job. The pinned 2.116.0 and 2.116.1 images must **QUALIFY**. The pinned
2.114.0 image must **REFUSE**. To check a release on demand, dispatch **Flux
Local** with `candidate_digest` set to `sha256:` followed by 64 lowercase hex digits. The
dry evidence job probes that single digest in the agent repository against the
dispatched revision's minimum and writes **QUALIFIED**, **REFUSED**, or
**ERROR (pull failed)** beside the digest in the job summary.

[minimum]: ../../../../.github/codex-stop-installer-minimum.json
