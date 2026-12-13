#!/usr/bin/env bash
set -euo pipefail

base=$1
merged=$2
input=$3
policy=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# Match the Flux Local test and diff jobs. Keep the renderer pin in the base
# installer so an edited PR workflow cannot set it for the independent check.
renderer=ghcr.io/allenporter/flux-local:v8.4.0@sha256:c0be852e30f299ce6a220cc992b0c21a2a0b0684cc17713b9d718e18d9c8beff

python3 -I -B "$policy/preflight.py" export "$base" "$input/base"
python3 -I -B "$policy/preflight.py" export "$merged" "$input/merge"

# The image runs as UID 1001. Helm 4.2 needs a writable OCI content cache.
docker run --rm --cpus 2 --cap-drop ALL --security-opt no-new-privileges \
  -e GOMAXPROCS=2 -e KUBECONFIG=/dev/null \
  -e HELM_CONTENT_CACHE=/tmp/j44-helm-content --entrypoint python \
  -v "$input:/input:ro" -v "$policy:/policy:ro" "$renderer" \
  -B /policy/render.py /input/base /input/merge /input/plan.json
