#!/usr/bin/env python3
"""Block held OP219 manifests before rollout or component validation."""

import re
from pathlib import Path

SYSTEM = Path(__file__).resolve().parents[3] / "kubernetes/main/apps/dev-env-system"
# Images read to know every approval-push flag. An older keeper exits on an unknown
# flag, so a new pin that keeps the flags is added here after the same reading.
QUALIFIED = {
    "sha-ba4a1d8@sha256:19b7832c8f3149be1cb5ebe5a5494b7f190c8081a269a17f1b86ba10327847e5",
    # OP251: ba4a1d86..8c003492 leaves cmd/dev-env-keeper, cmd/dev-env-operator, internal/approvalpush,
    # internal/asks and internal/keeper as they were. Shared packages only gained the /tmp reading.
    "sha-8c00349@sha256:be2a371fe9cf0387a2ab180386b58700d6bd9643e68663b90f32e0fdb11fc27b",
}
TAG = re.compile(r"""repository:\s*['"]?ghcr\.io/thaynes43/dev-env-operator['"]?\s*\n\s*tag:\s*['"]?([^'"\s]+)""")
ARG = re.compile(r"""^\s*-\s*['"]?(--approval-push-[^'"\s]+)""", re.M)


def manifest_text(path):
    return "\n".join(line for line in path.read_text(encoding="utf-8", errors="replace").splitlines() if not line.lstrip().startswith("#"))


errors, digests = [], {}
for component in ("keeper", "operator"):
    manifest = manifest_text(SYSTEM / component / "app/helmrelease.yaml")
    args = ARG.findall(manifest)
    if not args:
        continue
    if any("=" not in arg for arg in args):
        errors.append(f"Write each approval-push flag of the {component} as --name=value.")
    tags = TAG.findall(manifest)
    if len(tags) != 1 or tags[0] not in QUALIFIED:
        errors.append(f"{component} uses approval-push flags with an image not qualified for them.")
    digests[component] = [arg.partition("=")[2] for arg in args if arg.startswith("--approval-push-subject-sha256=")]
for path in (SYSTEM / "portal/app").glob("*.yaml"):
    found = re.findall(r'"subjectSha256"\s*:\s*"([^"]*)"', manifest_text(path))
    if found:
        digests.setdefault("portal", []).extend(found)
for component, values in digests.items():
    if len(values) != 1 or not re.fullmatch(r"[0-9a-f]{64}", values[0]):
        errors.append(f"Set one owner-verified lowercase SHA-256 digest in {component}.")
if len({value for values in digests.values() for value in values}) > 1:
    errors.append("The owner digest differs between keeper, operator and portal.")

for component in ("operator", "portal"):
    for path in sorted((SYSTEM / component).rglob("*")):
        if path.is_file() and "-PENDING" in manifest_text(path):
            errors.append(f"Replace the pending value in {path.relative_to(SYSTEM)} before enabling sign-up.")

if errors:
    raise SystemExit("\n".join(f"OP219 hold. {error}" for error in errors))
