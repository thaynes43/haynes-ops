# Dev-env system

## Named Codex stop hosts

**Flux Local - Codex stop installer** contributes to the required **Flux
Local - Success** check on every PR to `main`, including Renovate. It runs the
agent image probe when the PR adds or changes a nonempty
`--codex-remote-stop-hosts` list in the operator HelmRelease. It also runs
when either template image digest changes with a nonempty list in the PR.
The merge result also accounts for names added on main after the PR branched.
If the merge would deploy a different digest from the PR head, update the
branch from main. Unrelated changes log `not applicable`.

Open the **Flux Local** Actions run summary for the probed digest, the
`agentd` version, `codexStopRecovery`, and the qualification result. The
check generates this evidence by running the exact pinned image. The dry
evidence job on changes to the installer code or minimum probes the base
branch's template and records its verdict.

The [installer minimum](../../../../.github/codex-stop-installer-minimum.json)
is empty until dev-env publishes the first complete recovery release. After
that release, copy its `minimumCodexStopRecoveryVersion` from the linked
dev-env source at the release tag into `minimum` and update `source` to that
tag. An empty minimum refuses installation even if the binary advertises
capability 1.
