#!/usr/bin/env bash
# Validate the private pilot against the AppDaemon provider reference without a cluster.
set -euo pipefail
cd "$(dirname "$0")"
if ! yq -e '[.resources[] | select(test("panel-gateway"))] | length == 1' ../kustomization.yaml >/dev/null; then
    echo "Pilot must appear once in the namespace." >&2
    exit 1
fi
source_ref=../appdaemon/app/externalsecret.yaml
yq -e '.kind == "ExternalSecret" and .spec.secretStoreRef.name == "onepassword-connect" and
  .spec.dataFrom[0].extract.key == "appdaemon" and .spec.target.template.data.TOKEN == "{{ .TOKEN }}"' "$source_ref" >/dev/null
grep -Fq 'token: "{{ .TOKEN }}"' "$source_ref"
grep -Fq 'token: !secret token' "$source_ref"
upstream=$(yq -r '.spec.target.template.data.HA_URL' "$source_ref")
case "$upstream" in
    http://*) export EXPECTED_WS="ws://${upstream#http://}/api/websocket" ;;
    https://*) export EXPECTED_WS="wss://${upstream#https://}/api/websocket" ;;
    *) exit 1 ;;
esac
kustomize build app | yq -o=json -I=0 '.' | python3 -I -c '
import json, os, re, sys
docs = [json.loads(line) for line in sys.stdin]
assert all(d["metadata"]["namespace"] == "home-automation" for d in docs)
by_kind = {d["kind"]: d.get("spec") for d in docs}
assert len(docs) == len(by_kind) == 6
es = by_kind["ExternalSecret"]
assert es["secretStoreRef"] == {"kind":"ClusterSecretStore", "name":"onepassword-connect"}
assert es["data"] == [{"secretKey":"PANEL_HA_TOKEN","remoteRef":{"key":"appdaemon","property":"TOKEN"}}]
assert "dataFrom" not in es and es["target"] == {"name":"panel-ha","creationPolicy":"Owner"}
hr = by_kind["HelmRelease"]
source = next(d for d in docs if d["kind"] == "OCIRepository")
assert source["metadata"]["name"] == hr["chartRef"]["name"] == "panel-gateway-app-template"
assert not hr.get("suspend", False)
v = hr["values"]
app = v["controllers"]["main"]["containers"]["app"]
assert app["image"]["repository"] == "ghcr.io/thaynes43/panel-runtime"
assert re.fullmatch(r"[0-9]+[.][0-9]+[.][0-9]+-[a-f0-9]{40}@sha256:[a-f0-9]{64}", app["image"]["tag"])
release = app["image"]["tag"].split("-", 1)[0]
monitor = next(d for d in docs if d["kind"] == "ConfigMap")["data"]["config.yaml"]
assert f"[BODY].version == pat({release}+*)" in monitor, "Gatus version must match the image release"
assert "panel-gateway-unlisted" in monitor and "[STATUS] == 403" in monitor
assert "envFrom" not in app
assert app["env"]["PANEL_HA_TOKEN"] == {"valueFrom":{"secretKeyRef":{"name":"panel-ha","key":"PANEL_HA_TOKEN"}}}
assert app["env"]["PANEL_HA_URL"] == os.environ["EXPECTED_WS"]
assert all(app["probes"][probe][flag] is True for probe in ("startup","readiness","liveness") for flag in ("enabled","custom"))
assert set(app["env"]) == {
    "PANEL_ADMISSION", "PANEL_ORIGIN", "PANEL_HA_URL", "PANEL_HA_TOKEN",
    "PANEL_BINDINGS_FILE", "PANEL_DISPLAYS_FILE", "PANEL_CAMERA_STILLS", "PANEL_CAMERA_VIDEO",
    "PANEL_CAMERA_WALL", "PANEL_PHOTO_SETTINGS", "PANEL_CARD_ACTIONS", "PANEL_GARAGE_STOP",
    "PANEL_MUSIC_ORIGIN",
    "PANEL_DIST_DIR", "PANEL_CONTROLS_FILE",
}
assert app["env"]["PANEL_CAMERA_STILLS"] == "1"
assert app["env"]["PANEL_CAMERA_VIDEO"] == "1"
assert app["env"]["PANEL_CAMERA_WALL"] == "1"
assert app["env"]["PANEL_PHOTO_SETTINGS"] == "1"
assert app["env"]["PANEL_CARD_ACTIONS"] == "1"
assert app["env"]["PANEL_MUSIC_ORIGIN"] == "https://music-assistant.haynesops.com"
assert app["env"]["PANEL_GARAGE_STOP"] == "1"
assert all(app["probes"][probe]["spec"]["httpGet"] == {"path":"/version.json","port":8000}
           for probe in ("startup","readiness","liveness"))
assert not v["defaultPodOptions"]["automountServiceAccountToken"]
assert v["defaultPodOptions"]["dnsConfig"]["options"] == [{"name":"ndots", "value":"1"}]
assert app["securityContext"]["readOnlyRootFilesystem"]
assert len(v["controllers"]) == 1 and len(v["controllers"]["main"]["containers"]) == 1
assert set(v["persistence"]) == {"display","admission","controls"} and v["persistence"]["display"]["name"] == "panel-display-config"
assert v["persistence"]["display"]["globalMounts"] == [{"path":"/run/panel","readOnly":True}]
assert app["env"]["PANEL_BINDINGS_FILE"] == "/run/panel/bindings.json"
assert v["persistence"]["display"]["items"] == [{"key":"bindings.json","path":"bindings.json"}]
assert v["persistence"]["admission"] == {"type":"secret","name":"panel-lan-admission","defaultMode":288,"globalMounts":[{"path":"/run/admission","readOnly":True}]}
assert app["env"]["PANEL_DISPLAYS_FILE"] == "/run/admission/addresses.json"
assert app["env"]["PANEL_ADMISSION"] == "lan"
assert app["env"]["PANEL_DIST_DIR"] == "/app/dist-controls"
assert app["env"]["PANEL_CONTROLS_FILE"] == "/run/controls/controls.json"
assert v["persistence"]["controls"] == {
    "type":"secret","name":"panel-room-controls","defaultMode":288,
    "items":[{"key":"controls.json","path":"controls.json"}],
    "globalMounts":[{"path":"/run/controls","readOnly":True}],
}
policy = by_kind["CiliumNetworkPolicy"]
assert len(policy["egress"]) == 2
assert policy["egress"][0]["toPorts"][0]["rules"]["dns"] == [{"matchName":"home-assistant.home-automation.svc.cluster.local"}]
assert policy["egress"][1]["toServices"] == [{"k8sService":{"serviceName":"home-assistant","namespace":"home-automation"}}]
assert policy["egress"][1]["toPorts"] == [{"ports":[{"port":"8123","protocol":"TCP"}]}]
route = next(d for d in docs if d["kind"] == "IngressRoute")
assert route["metadata"]["annotations"]["kubernetes.io/ingress.class"] == "traefik-internal"
assert route["spec"]["entryPoints"] == ["websecure"]
assert route["spec"]["tls"]["secretName"] == "certificate-haynesops"
assert app["env"]["PANEL_ORIGIN"] == "https://panel.haynesops.com"
assert route["spec"]["routes"] == [{
    "kind": "Rule",
    "match": (
        "Host(`panel.haynesops.com`) && "
        "(Path(`/`) || Path(`/session`) || Path(`/version.json`) || Path(`/healthz`) || "
        "Path(`/ws`) || PathPrefix(`/assets/`) || Path(`/media/cameras`) || "
        "PathPrefix(`/media/cameras/`))"
    ),
    "services": [{"kind":"Service","name":"panel-gateway","port":8000}],
}]
assert policy["enableDefaultDeny"] == {"ingress":True,"egress":True}
assert len(policy["ingress"]) == 1
assert policy["ingress"][0]["fromEndpoints"] == [{"matchLabels":{"io.kubernetes.pod.namespace":"network","app.kubernetes.io/instance":"traefik-internal-network"}}]
print("Pilot manifest checks passed. One AppDaemon field, HA endpoint, shell probes, camera routing and isolation.")
'
