# boardkeeper, in the shadow

The new program for the split-flap board (OP1511 under OP1068). It reads the house, decides what would hang on the board and writes
that down. **It cannot write to the real board**: it has no key and no address of it, no code for it, and the network policy has no way there.
AppDaemon stays the only writer. The source is `board/` in `thaynes43/hass-sandbox`, and its README has the settings and the API.
The image comes from the Board Image workflow there. Pin the commit tag and the digest.

## Private inputs

The plan (`plan.toml`) and the token that the panel will use (`BOARD_TOKEN`) are in `boardkeeper-plan`, encrypted in
`flux-system/panel-private-config`, because the plan has names of this house. The token of Home Assistant is
the single property `TOKEN` of the item `appdaemon`. That item also has the key of the real board, so never import all of it.

## What it may do with the token

The token is the one that AppDaemon and the panel gateway use, with the rights of an administrator. `app/networkpolicy.yaml` lets only this
through, and Cilium answers everything else with 403 before it reaches Home Assistant:

| | |
|---|---|
| `GET /api/states/sensor.…`, `weather.…` | the state of one sensor or of the weather |
| `GET /api/calendars/calendar.…?…` | the events of one calendar |
| `POST /api/services/weather/get_forecasts?return_response` | the forecast. It changes nothing |

After each change of the policy prove it from inside the pod: one of these gives 200, and `GET /api/config` gives 403.

```bash
kubectl -n home-automation exec deploy/boardkeeper -- python -c '
import os, urllib.request, urllib.error
for path in ("/api/config", "/api/states/sensor.date"):
    ask = urllib.request.Request("http://home-assistant.home-automation.svc.cluster.local:8123" + path)
    ask.add_header("Authorization", "Bearer " + os.environ["HA_TOKEN"])
    try: print(path, urllib.request.urlopen(ask, timeout=5).status)
    except urllib.error.HTTPError as error: print(path, error.code)'
```

(A sensor that is not there gives 404, which also comes from Home Assistant and not from Cilium.)

## Where it runs

Only on talosw01, talosw02 or talosw03 (`affinity` in `app/helmrelease.yaml`), and Home Assistant only on a talosm node (its `nodeSelector`, zone
`m`). **The two must never share a node.** The HTTP rule above sends each request through the proxy of Cilium. If the target is on the same
node, that proxy calls from the address of the node and not from that of the pod. Home Assistant has a second card in this network
(`static-sonos-hass`) and answers through it, and such a card cannot reach its own node. So no answer comes, and after 8 seconds the proxy
says 503. That lasted 47 minutes on 2026-12-28, until this pod moved (OP1570). It needs three things together: an HTTP rule, a target with
a card of its own, and a node with an address in the network of that card.

A restart on the same node does not help. If the log says `HTTPError 503` for everything, look first where the two run:

```bash
kubectl -n home-automation get pods -o wide | grep -E '^(boardkeeper|home-assistant)-'
```

- **Home Assistant gets another zone, or a card in another network:** no node where this one may run may have an address in a network where
  Home Assistant has a card. The labels `network.haynesops.com/sonos` and `/iot` say which nodes have one today.
- **No `podAntiAffinity`:** a required one also keeps Home Assistant off the node where this one runs. Both have the same priority, so
  Home Assistant could not push it away. The rule about nodes binds only this one.

## Its file

`/data/board.db` on its own small volume, not on a share of another machine. It has what hung there in the last 90 days. There is no
backup yet: a lost file costs the comparison and nothing else. It needs one before it takes over the real board.
