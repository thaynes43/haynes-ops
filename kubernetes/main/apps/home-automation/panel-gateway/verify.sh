#!/usr/bin/env bash
# Validate the inactive pilot against the AppDaemon provider reference without a cluster.
set -euo pipefail
cd "$(dirname "$0")"
source_ref=../appdaemon/app/externalsecret.yaml
yq -e '.kind == "ExternalSecret" and .spec.secretStoreRef.name == "onepassword-connect" and
  .spec.dataFrom[0].extract.key == "appdaemon" and .spec.target.template.data.TOKEN == "{{ .TOKEN }}"' "$source_ref" >/dev/null
grep -Fq 'token: "{{ .TOKEN }}"' "$source_ref"
grep -Fq 'token: !secret token' "$source_ref"
upstream=$(yq -r '.spec.target.template.data.HA_URL' "$source_ref")
export EXPECTED_WS="${upstream/http:/ws:}/api/websocket"
kustomize build app | yq -o=json -I=0 '.' | python3 -I -c '
import json, os, sys
docs = [json.loads(line) for line in sys.stdin]
assert all(d["metadata"]["namespace"] == "home-automation" for d in docs)
by_kind = {d["kind"]: d["spec"] for d in docs}
assert len(docs) == len(by_kind) == 4
es = by_kind["ExternalSecret"]
assert es["secretStoreRef"] == {"kind":"ClusterSecretStore", "name":"onepassword-connect"}
assert es["data"] == [{"secretKey":"PANEL_HA_TOKEN","remoteRef":{"key":"appdaemon","property":"TOKEN"}}]
assert "dataFrom" not in es and es["target"] == {"name":"panel-ha","creationPolicy":"Owner"}
hr = by_kind["HelmRelease"]
assert hr["suspend"] is True
v = hr["values"]
app = v["controllers"]["main"]["containers"]["app"]
assert "envFrom" not in app
assert app["env"]["PANEL_HA_TOKEN"] == {"valueFrom":{"secretKeyRef":{"name":"panel-ha","key":"PANEL_HA_TOKEN"}}}
assert app["env"]["PANEL_HA_URL"] == os.environ["EXPECTED_WS"]
assert all(app["probes"][probe]["spec"]["httpGet"] == {"path":"/version.json","port":8000}
           for probe in ("startup","readiness","liveness"))
assert not v["defaultPodOptions"]["automountServiceAccountToken"]
assert app["securityContext"]["readOnlyRootFilesystem"]
assert set(v["persistence"]) == {"display"} and v["persistence"]["display"]["name"] == "panel-display-config"
policy = by_kind["CiliumNetworkPolicy"]
assert len(policy["egress"]) == 2
assert policy["egress"][1]["toServices"] == [{"k8sService":{"serviceName":"home-assistant","namespace":"home-automation"}}]
assert policy["egress"][1]["toPorts"] == [{"ports":[{"port":"8123","protocol":"TCP"}]}]
print("Pilot manifest checks passed. One AppDaemon field, HA endpoint, shell probes and isolation.")
'
