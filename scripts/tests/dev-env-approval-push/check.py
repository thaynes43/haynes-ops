#!/usr/bin/env python3
"""Block held OP219 manifests before rollout or component validation."""

import re
from pathlib import Path

SYSTEM = Path(__file__).resolve().parents[3] / "kubernetes/main/apps/dev-env-system"
OLD_TAG = re.compile(r"""^\s*(?:tag|image):\s*['"]?(?:\S+:)?sha-(?:b113a50|a2d4a05)(?=[@'"\s]|$)""", re.M)
ARG = re.compile(r"""^\s*-\s*['"]?(--approval-push-[^'"\s]+)""", re.M)


def manifest_text(path):
    return "\n".join(line for line in path.read_text(encoding="utf-8", errors="replace").splitlines() if not line.lstrip().startswith("#"))


errors = []
for component in ("keeper", "operator"):
    manifest = manifest_text(SYSTEM / component / "app/helmrelease.yaml")
    args = ARG.findall(manifest)
    if args and OLD_TAG.search(manifest):
        errors.append(f"{component} uses approval-push flags with an old image tag. Use the signed OP219 image.")
    if component == "keeper" and any(arg.startswith("--approval-push-mode=") and arg != "--approval-push-mode=" for arg in args):
        digests = [arg.partition("=")[2] for arg in args if arg.startswith("--approval-push-subject-sha256=")]
        if len(digests) != 1 or not re.fullmatch(r"[0-9a-f]{64}", digests[0]):
            errors.append("Set the owner-verified lowercase SHA-256 digest before enabling the keeper.")

for component in ("operator", "portal"):
    for path in sorted((SYSTEM / component).rglob("*")):
        if path.is_file() and "-PENDING" in manifest_text(path):
            errors.append(f"Replace the pending value in {path.relative_to(SYSTEM)} before enabling sign-up.")

if errors:
    raise SystemExit("\n".join(f"OP219 hold. {error}" for error in errors))
