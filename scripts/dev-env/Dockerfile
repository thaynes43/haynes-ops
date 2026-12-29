# syntax=docker/dockerfile:1
# ghcr.io/thaynes43/dev-env — 24/7 in-cluster agent development environment.
#
# The kitchen-sink workhorse image for the dev-env saga (.agents/sagas/dev-env/):
# agent CLIs (Claude Code, Codex) + the full ops toolchain + code-server + the SDKs
# covering haynesnetwork (Node/TypeScript), haynes-ops (bash/python/k8s), and
# hass-sandbox (Python). Runs as a long-lived pod with a PVC home at /home/dev.
#
# UNLIKE the upgrade-shepherd image this is NOT a contained one-shot runner —
# containment lives in the deployment (operator-tier SA, enumerated egress CNP,
# Authentik-only ingress; saga Hard news #1), not in image minimalism.
#
# Debian/glibc (kubectl/claude glibc-linked); amd64-only (all Talos nodes x86_64).
FROM node:26-slim

# ╔══════════════════════════════════════════════════════════════════════════════╗
# ║ DO NOT put a version number in a comment BETWEEN a `# renovate:` annotation  ║
# ║ and its `ARG`. RENOVATE SILENTLY REWRITES IT.                               ║
# ╚══════════════════════════════════════════════════════════════════════════════╝
# The Dockerfile customManager (.renovate/customManagers.json5) matches from the
# `renovate:` annotation, THROUGH any intervening full comment lines, to the ARG —
# and the replacement rewrites every occurrence of the old version inside that whole
# match, comments included. So explanatory prose placed under the annotation gets
# its numbers edited on each bump, turning accurate history into confident fiction.
#
# It had done exactly that twice by 2026-09-13: the claude-code note's "2.1.263
# (2026-09-01): Fable 5.1" became "2.1.270 (2026-09-01)", re-attributing 2.1.263's
# fixes to a release that had not shipped on that date; and the pnpm note's claim
# about haynesnetwork's `packageManager` pin was rewritten every single bump into a
# version haynesnetwork has never used (it pins 11.9.0). Neither shows up in review —
# the diff looks like the intended bump.
#
# Prose goes ABOVE the annotation, where it is outside the match and safe. The codex
# block was already written that way, which is why its text survived untouched.

# renovate: datasource=github-releases depName=kubernetes/kubernetes
ARG KUBECTL_VERSION=v1.37.4
# renovate: datasource=github-releases depName=fluxcd/flux2
ARG FLUX_VERSION=2.10.2
# renovate: datasource=github-releases depName=cli/cli
ARG GH_VERSION=2.107.0
# renovate: datasource=github-releases depName=helm/helm
ARG HELM_VERSION=4.3.3
# renovate: datasource=github-releases depName=kubernetes-sigs/kustomize extractVersion=^kustomize/v(?<version>.+)$
ARG KUSTOMIZE_VERSION=5.8.3
# renovate: datasource=github-releases depName=getsops/sops
ARG SOPS_VERSION=3.13.3
# renovate: datasource=github-releases depName=FiloSottile/age extractVersion=^v(?<version>.+)$
ARG AGE_VERSION=1.4.0
# renovate: datasource=github-releases depName=mikefarah/yq extractVersion=^v(?<version>.+)$
ARG YQ_VERSION=4.55.1
# renovate: datasource=github-releases depName=go-task/task extractVersion=^v(?<version>.+)$
ARG TASK_VERSION=3.55.0
# renovate: datasource=github-releases depName=opentofu/opentofu extractVersion=^v(?<version>.+)$
ARG OPENTOFU_VERSION=1.13.11
# renovate: datasource=github-releases depName=restic/restic extractVersion=^v(?<version>.+)$
ARG RESTIC_VERSION=0.20.0
# talosctl — read-only node triage (dmesg/logs/get) via apid; MUST track the cluster's
# Talos version (nodes run v1.13.3). Same style as kubectl: the `v` lives in the ARG.
# renovate: datasource=github-releases depName=siderolabs/talos
ARG TALOSCTL_VERSION=v1.14.8
# omnictl — read-only Omni machine/cluster status against SaaS Omni (the self-hosted
# instance was decommissioned 2026-09-22); tracks upstream siderolabs/omni releases,
# which stay API-compatible with nearby omnictl versions. renovate: datasource=github-releases depName=siderolabs/omni
ARG OMNICTL_VERSION=v1.14.2
# renovate: datasource=github-releases depName=coder/code-server extractVersion=^v(?<version>.+)$
ARG CODE_SERVER_VERSION=4.150.0
# renovate: datasource=github-releases depName=astral-sh/uv
ARG UV_VERSION=0.13.15
# ── claude-code ── NOTE: this prose sits ABOVE the `# renovate:` line ON PURPOSE.
# See the "version numbers in comments" warning at the top of this ARG block.
# 2.1.251 (2026-08-29): catching up 35 releases of drift. 2.1.217 was pinned by
# hand on 2026-07-22 and never moved again because NOTHING was watching this ARG
# — the `# renovate:` line was decoration until customManagers.json5 grew a
# Dockerfile manager the same day. The drift was not cosmetic: claude resolves
# the `opus` MODEL ALIAS client-side from a table baked into the binary, so
# 2.1.217 served claude-opus-4-8 for every `--model opus` session (agent-run's
# picker, and the dev-env-ops curation lane after #2663) long after Opus 5 shipped.
# 2.1.263 (2026-09-01): Fable 5.1. `claude-fable-5-1` needs claude-code >=2.1.255 —
# an older CLI REJECTS the id outright ("Claude Code does not support this model";
# no fallback, the session never starts), so that floor is load-bearing for the
# dev-env default model, not cosmetic. 2.1.257 repointed the `fable` alias to 5.1
# and made --effort lift a model's default-effort hold per session; 2.1.263 fixed
# a 2.1.255 launch regression and a remote-session "user messages must have
# non-empty content" failure after a re-sent permission approval.
# 2.1.270 (2026-09-13): patch over 2.1.269, which shipped `claude plugin eval` and
# `/output-style`. It fixes a 2.1.269 regression where read-only git commands in
# Bash started asking for permission after a session had been running a while —
# directly relevant here, where agent sessions are long-lived by design.
# 2.1.280 (2026-09-23): Claude Opus 5.5. `claude-opus-5-5` (launched 2026-09-22) needs
# claude-code >=2.1.280 — 2.1.270 answers "unrecognized_model" with no fallback — so
# this floor is load-bearing for the agent-run picker row and for the Opus 5.5
# subagent default in config/claude/CLAUDE.md. 2.1.280 also repoints the `opus`
# alias to 5.5 (another reason the pod pins full ids, never aliases).
# 2.1.284 (2026-09-28): Claude Sonnet 5.5. `claude-sonnet-5-5` needs claude-code
# >=2.1.284, and this version also repoints the `sonnet` alias to it. That floor is
# load-bearing: Sonnet 5.5 is the subagent tier for routine coding and tests in
# config/claude/CLAUDE.md, and it has an agent-run picker row.
# 2.1.354 (2026-12-28): Claude Opus 5.6. This is the first version that knows
# `claude-opus-5-6`. An older CLI does not reject the id: it runs it as unrecognized,
# with a 32K output cap and effort `high` when no --effort is passed. That floor is
# load-bearing for the dev-env-ops wo-* and rem-* lanes. This version also repoints
# the `opus` and `sonnet` aliases to 5.6.
# renovate: datasource=npm depName=@anthropic-ai/claude-code
ARG CLAUDE_CODE_VERSION=2.1.354
# Codex is installed at BOOT as the managed STANDALONE (dev-init.sh), not via npm —
# only the standalone can run `codex remote-control`. This pins that standalone
# version; @openai/codex npm releases track the same numbers as the rust-v* GitHub
# releases the standalone installer pulls, so the npm datasource still tracks it.
# 0.153.4 (2026-09-04): GPT-6-Astra. Codex serves its model catalog PER CLIENT
# VERSION, so on 0.151.0 `gpt-6-astra` does not exist at all — not in the
# agent-run picker, not in the remote-control phone picker. 0.153.1 shipped the
# model hidden; 0.153.4 is the first release that lists it in the picker and makes
# it the bundled default. (It was installed by hand on the PVC on 2026-09-06 and
# landed here on 2026-09-08, so the by-hand install no longer reverts at a roll.)
# 0.154.0 (2026-09-13): adds `max`/`ultra` reasoning-effort values and experimental
# worktree support. It also REMOVES the deprecated `codex mcp-server` entry point —
# harmless here, because this pod reaches MCP the other way round: mcp-json-to-codex-
# toml.sh renders claude's mcp.json into `[mcp_servers.*]` and codex is the CLIENT.
# Keep /etc/codex/requirements.toml's allowed_sandbox_modes including "read-only"
# (#2829) — codex refuses to load the config without it and remote-control never
# starts, silently, at every boot.
# 0.156.1 (2026-09-23): GPT-6 Sol + GPT-6 Luna enter the model catalog (a hotfix over
# 0.156.0, which shipped without them). `gpt-6-sol` is the Codex subagent default in
# config/claude/CLAUDE.md and, like gpt-6-astra before it, does not exist to an older
# client: 0.154.0's cache never lists it. This catalog also delists gpt-5.4-mini;
# agent-run's codex fallback rows were refreshed to match (a slug mismatch WARNs).
# 0.158.0 (2026-09-28, via 0.157.0): 0.157.0 auto-starts a background server for
# eligible interactive sessions. 0.158.0 turns on terminal input approval by default
# for elevated commands. Both need checking against this pod's single remote-control
# daemon and its approval-`never` requirements.toml after the roll that ships them.
# 0.160.0 (2026-10-01, via 0.159.1): GPT-6.1 Sol enters the model catalog as the
# bundled default. `gpt-6.1-sol` is the Codex subagent default in config/claude/
# CLAUDE.md since 2026-10-03 and does not exist to an older client: 0.158.0's cache
# never lists it.
# renovate: datasource=npm depName=@openai/codex
ARG CODEX_VERSION=0.177.4
# renovate: datasource=npm depName=tsx
ARG TSX_VERSION=4.23.16
# ── pnpm ── prose ABOVE the annotation on purpose (see the warning above).
# This global pnpm is only the FALLBACK. Since pnpm 11, a repo whose package.json
# pins `packageManager: pnpm@<x>` gets that exact version downloaded and run
# (`pmOnFail` defaults to `download`), so haynesnetwork, cigar-journal and
# haynes-quest each run their own pin in the pod, and their CI pins its own via
# pnpm/action-setup. All three lockfiles are format 9.0, which the 12 line reads
# unchanged. Only an UNPINNED checkout runs this global: its first re-resolving
# install may re-key cyclic peer variants once (a one-time lockfile diff), and
# `--frozen-lockfile false` is gone — use `--no-frozen-lockfile`. The old "stay on
# the 11 line" rule (haynesnetwork's `engines.pnpm: ">=11"`) is satisfied by any
# newer major too; moved to the 12 line 2026-09-24 (#3037, Tom: upgrade everything).
# (Until 2026-09-13 this comment claimed haynesnetwork pinned packageManager to
# whatever this ARG happened to be. It never did — Renovate had been rewriting the
# number inside the comment on every bump, manufacturing a fact that was never true.)
# renovate: datasource=npm depName=pnpm
ARG PNPM_VERSION=12.29.0
# renovate: datasource=npm depName=@playwright/mcp
ARG PLAYWRIGHT_MCP_VERSION=0.0.87

SHELL ["/bin/bash", "-o", "pipefail", "-c"]

# Base packages: dev essentials + python3 (hass-sandbox/makejinja) + tmux (agent
# sessions live in tmux) + ripgrep (agents search with rg) + build-essential
# (native npm modules, C extensions).
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      ca-certificates curl git openssh-client jq openssl bash gettext-base \
      tar gzip unzip bzip2 xz-utils \
      tmux ripgrep less procps rsync file make build-essential \
      python3 python3-venv python3-pip \
 && rm -rf /var/lib/apt/lists/*

# kubectl (checksum-verified) — in-cluster via kubernetes.default.svc + the
# operator-tier SA (saga Decision #1).
RUN curl -fsSLo /usr/local/bin/kubectl \
      "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/amd64/kubectl" \
 && curl -fsSLo /tmp/kubectl.sha256 \
      "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/linux/amd64/kubectl.sha256" \
 && echo "$(cat /tmp/kubectl.sha256)  /usr/local/bin/kubectl" | sha256sum -c - \
 && chmod +x /usr/local/bin/kubectl && rm -f /tmp/kubectl.sha256

# flux CLI.
RUN curl -fsSLo /tmp/flux.tar.gz \
      "https://github.com/fluxcd/flux2/releases/download/v${FLUX_VERSION}/flux_${FLUX_VERSION}_linux_amd64.tar.gz" \
 && tar -xzf /tmp/flux.tar.gz -C /usr/local/bin flux \
 && chmod +x /usr/local/bin/flux && rm -f /tmp/flux.tar.gz

# gh CLI.
RUN curl -fsSLo /tmp/gh.tar.gz \
      "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_amd64.tar.gz" \
 && tar -xzf /tmp/gh.tar.gz -C /tmp \
 && install -m 0755 "/tmp/gh_${GH_VERSION}_linux_amd64/bin/gh" /usr/local/bin/gh \
 && rm -rf /tmp/gh.tar.gz "/tmp/gh_${GH_VERSION}_linux_amd64"

# helm.
RUN curl -fsSLo /tmp/helm.tar.gz \
      "https://get.helm.sh/helm-v${HELM_VERSION}-linux-amd64.tar.gz" \
 && tar -xzf /tmp/helm.tar.gz -C /tmp \
 && install -m 0755 /tmp/linux-amd64/helm /usr/local/bin/helm \
 && rm -rf /tmp/helm.tar.gz /tmp/linux-amd64

# kustomize (release tags are kustomize/vX.Y.Z — hence the URL-encoded path).
RUN curl -fsSLo /tmp/kustomize.tar.gz \
      "https://github.com/kubernetes-sigs/kustomize/releases/download/kustomize%2Fv${KUSTOMIZE_VERSION}/kustomize_v${KUSTOMIZE_VERSION}_linux_amd64.tar.gz" \
 && tar -xzf /tmp/kustomize.tar.gz -C /usr/local/bin kustomize \
 && chmod +x /usr/local/bin/kustomize && rm -f /tmp/kustomize.tar.gz

# sops + age (SOPS_AGE_KEY_FILE workflows, same as the Mac direnv setup).
RUN curl -fsSLo /usr/local/bin/sops \
      "https://github.com/getsops/sops/releases/download/v${SOPS_VERSION}/sops-v${SOPS_VERSION}.linux.amd64" \
 && chmod +x /usr/local/bin/sops \
 && curl -fsSLo /tmp/age.tar.gz \
      "https://github.com/FiloSottile/age/releases/download/v${AGE_VERSION}/age-v${AGE_VERSION}-linux-amd64.tar.gz" \
 && tar -xzf /tmp/age.tar.gz -C /tmp \
 && install -m 0755 /tmp/age/age /usr/local/bin/age \
 && install -m 0755 /tmp/age/age-keygen /usr/local/bin/age-keygen \
 && rm -rf /tmp/age.tar.gz /tmp/age

# yq.
RUN curl -fsSLo /usr/local/bin/yq \
      "https://github.com/mikefarah/yq/releases/download/v${YQ_VERSION}/yq_linux_amd64" \
 && chmod +x /usr/local/bin/yq

# go-task (the repo's Taskfile runner).
RUN curl -fsSLo /tmp/task.tar.gz \
      "https://github.com/go-task/task/releases/download/v${TASK_VERSION}/task_linux_amd64.tar.gz" \
 && tar -xzf /tmp/task.tar.gz -C /usr/local/bin task \
 && chmod +x /usr/local/bin/task && rm -f /tmp/task.tar.gz

# opentofu.
RUN curl -fsSLo /tmp/tofu.zip \
      "https://github.com/opentofu/opentofu/releases/download/v${OPENTOFU_VERSION}/tofu_${OPENTOFU_VERSION}_linux_amd64.zip" \
 && unzip -q /tmp/tofu.zip -d /tmp/tofu \
 && install -m 0755 /tmp/tofu/tofu /usr/local/bin/tofu \
 && rm -rf /tmp/tofu.zip /tmp/tofu

# restic (volsync debugging per the runbooks).
RUN curl -fsSLo /tmp/restic.bz2 \
      "https://github.com/restic/restic/releases/download/v${RESTIC_VERSION}/restic_${RESTIC_VERSION}_linux_amd64.bz2" \
 && bunzip2 /tmp/restic.bz2 \
 && install -m 0755 /tmp/restic /usr/local/bin/restic && rm -f /tmp/restic

# talosctl + omnictl (single static binaries, siderolabs releases) — READ-ONLY node
# triage (saga backlog 10). talosctl reads dmesg/logs/machine resources directly from
# each node's apid (tcp/50000); omnictl reads Omni machine/cluster status. Read-only
# is enforced by the CREDENTIAL role at runtime (os:reader talosconfig, Omni Reader
# SA), NOT the binary — the tools themselves are full-featured, but the pod only ever
# holds reader creds (PR B mounts them).
RUN curl -fsSLo /usr/local/bin/talosctl \
      "https://github.com/siderolabs/talos/releases/download/${TALOSCTL_VERSION}/talosctl-linux-amd64" \
 && chmod +x /usr/local/bin/talosctl \
 && curl -fsSLo /usr/local/bin/omnictl \
      "https://github.com/siderolabs/omni/releases/download/${OMNICTL_VERSION}/omnictl-linux-amd64" \
 && chmod +x /usr/local/bin/omnictl

# code-server (standalone) — the browser IDE, fronted by traefik-internal +
# Authentik (saga Decision #6); started by the HelmRelease, not baked as ENTRYPOINT.
RUN curl -fsSLo /tmp/code-server.tar.gz \
      "https://github.com/coder/code-server/releases/download/v${CODE_SERVER_VERSION}/code-server-${CODE_SERVER_VERSION}-linux-amd64.tar.gz" \
 && mkdir -p /usr/local/lib/code-server \
 && tar -xzf /tmp/code-server.tar.gz -C /usr/local/lib/code-server --strip-components=1 \
 && ln -s /usr/local/lib/code-server/bin/code-server /usr/local/bin/code-server \
 && rm -f /tmp/code-server.tar.gz

# uv — modern python env/dependency management (hass-sandbox, makejinja venvs).
RUN curl -fsSLo /tmp/uv.tar.gz \
      "https://github.com/astral-sh/uv/releases/download/${UV_VERSION}/uv-x86_64-unknown-linux-gnu.tar.gz" \
 && tar -xzf /tmp/uv.tar.gz -C /tmp \
 && install -m 0755 /tmp/uv-x86_64-unknown-linux-gnu/uv /usr/local/bin/uv \
 && install -m 0755 /tmp/uv-x86_64-unknown-linux-gnu/uvx /usr/local/bin/uvx \
 && rm -rf /tmp/uv.tar.gz /tmp/uv-x86_64-unknown-linux-gnu

# Agent CLIs + TS tooling (haynesnetwork runs tsx).
RUN npm install -g \
      "@anthropic-ai/claude-code@${CLAUDE_CODE_VERSION}" \
      "tsx@${TSX_VERSION}" \
      "pnpm@${PNPM_VERSION}" \
 && npm cache clean --force

# Playwright MCP + a baked chromium (agents do UI/UX testing of the cluster's own
# apps — saga plan 03). Browsers + system deps install at BUILD time to a shared
# path so the runtime pod needs no CDN egress and no root. --with-deps pulls the
# chromium system libraries via apt.
# Install the browser via the MCP's OWN playwright-core CLI so the chromium build
# revision matches what the MCP expects (a bare `npx playwright install` can pull a
# mismatched playwright version).
#
# Browsers are STAGED at /opt/dev-env/ms-playwright, not used in place: at runtime
# PLAYWRIGHT_BROWSERS_PATH points at the PVC (~/.cache/ms-playwright) so a repo whose
# own playwright pins a DIFFERENT chromium revision (haynesnetwork: @playwright/test
# 1.61.x) can `playwright install` it alongside — impossible under
# readOnlyRootFilesystem if the path lived in an image layer. dev-init seeds the PVC
# cache from this staging dir on first boot, so the MCP works with zero downloads.
RUN npm install -g "@playwright/mcp@${PLAYWRIGHT_MCP_VERSION}" \
 && PLAYWRIGHT_BROWSERS_PATH=/opt/dev-env/ms-playwright \
      node "$(npm root -g)/@playwright/mcp/node_modules/playwright-core/cli.js" \
      install --with-deps chromium \
 && chmod -R a+rX /opt/dev-env/ms-playwright \
 && npm cache clean --force && rm -rf /var/lib/apt/lists/*

# github-app-token.sh (single source of truth) — used by the token-refresher
# sidecar/initContainer to mint short-lived ghs_ tokens from the haynes-ops-bot PEM
# (saga Decision #5). The agent containers never see the PEM, only /creds tokens.
WORKDIR /opt/dev-env
COPY scripts/github-app-token.sh ./github-app-token.sh
RUN chmod +x ./github-app-token.sh

# Non-root: rename the base image's uid-1000 'node' user to 'dev' with /home/dev —
# the PVC mounts over /home/dev at runtime (dev-init.sh repopulates config links).
RUN usermod -l dev -d /home/dev node && groupmod -n dev node \
 && mkdir -p /home/dev && chown dev:dev /home/dev

USER dev
WORKDIR /home/dev
# CODEX_VERSION rides into the runtime env so dev-init.sh installs the matching
# standalone. ~/.local/bin (the standalone codex launcher + agent-run) leads PATH
# so codex resolves in EVERY context — login shells, tmux panes, and the non-login
# auth-watch probe alike (npm codex is gone; the standalone is the only codex).
ENV HOME=/home/dev \
    CLAUDE_CONFIG_DIR=/home/dev/.claude \
    CODEX_HOME=/home/dev/.codex \
    CODEX_VERSION=${CODEX_VERSION} \
    PLAYWRIGHT_BROWSERS_PATH=/home/dev/.cache/ms-playwright \
    PATH=/home/dev/.local/bin:/opt/dev-env:/usr/local/bin:/usr/bin:/bin
ENTRYPOINT ["/bin/bash"]
