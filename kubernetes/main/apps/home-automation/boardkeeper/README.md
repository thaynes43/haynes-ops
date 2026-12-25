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

## Its file

`/data/board.db` on its own small volume, not on a share of another machine. It has what hung there in the last 90 days. There is no
backup yet: a lost file costs the comparison and nothing else. It needs one before it takes over the real board.
