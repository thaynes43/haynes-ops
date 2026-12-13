#!/usr/bin/env bash
# OP1108 panel-trial integrity check. Read-only; touches no cluster.
#   1. in-repo bytes match the approved SHA-256 digests (app/site/SHA256SUMS)
#   2. the bytes decoded out of the rendered panel-trial-site ConfigMap match
#      too (needs kustomize, mikefarah yq v4 and python3)
#   3. with --upstream, the public raw files at the pinned commit match too
#      (needs curl and public HTTPS)
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
commit=dc5efc5457fa7460e971d9d8bf181c09da007990
raw=https://raw.githubusercontent.com/thaynes43/hass-sandbox/$commit

echo "== in-repo bytes"
(cd "$here/app/site" && sha256sum -c SHA256SUMS)

echo "== rendered ConfigMap (decoded)"
kustomize build "$here/app" | yq -o=json -I=0 '.' | python3 -I -c '
import hashlib, json, sys
want = dict(line.split()[::-1] for line in open(sys.argv[1]))
docs = [json.loads(line) for line in sys.stdin if line.strip()]
cm = [d for d in docs if d["kind"] == "ConfigMap" and d["metadata"]["name"] == "panel-trial-site"]
assert len(cm) == 1, "panel-trial-site ConfigMap not found exactly once"
cm = cm[0]
assert cm["metadata"]["annotations"]["kustomize.toolkit.fluxcd.io/substitute"] == "disabled"
assert set(cm.get("data", {})) == set(want) and not cm.get("binaryData"), "unexpected keys"
for key, digest in sorted(want.items()):
    got = hashlib.sha256(cm["data"][key].encode("utf-8")).hexdigest()
    print(key + ": " + ("OK" if got == digest else "MISMATCH " + got))
    assert got == digest
' "$here/app/site/SHA256SUMS"

if [[ "${1:-}" == "--upstream" ]]; then
  echo "== upstream raw files at $commit"
  tmp=$(mktemp -d); trap 'rm -rf "$tmp"' EXIT
  curl -fsSL --retry 3 -o "$tmp/index.html" "$raw/panel/trial/index.html"
  curl -fsSL --retry 3 -o "$tmp/probe.html" "$raw/panel/probe/index.html"
  (cd "$tmp" && sha256sum -c "$here/app/site/SHA256SUMS")
fi
