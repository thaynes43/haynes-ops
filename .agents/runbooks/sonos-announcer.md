# Sonos rooms missing from AirPlay or Spotify

**In short:** every few days a Sonos speaker stops announcing itself and stays that way until it loses power. The app
`sonos-announcer` (namespace `home-automation`) then announces it with the speaker's own data. Music still goes straight
from the phone to the speaker. Story: OP887. Tom approved it on 2027-01-01.

## A room is missing

1. **What does the app see?**

   ```bash
   kubectl get pods -n home-automation -l app.kubernetes.io/name=sonos-announcer
   kubectl logs -n home-automation deploy/sonos-announcer -c app --tail=50
   ```

   In Prometheus, `sonos_speaker_announces_itself` and `sonos_speaker_announced_by_helper`, both by `room` and `service`.
   One of the two is 1 when all is well.

2. **Read the result.**

   | Seen | Meaning | Do |
   | --- | --- | --- |
   | `sonos_speaker_reachable` is 0 | the speaker has no power or no network | check the speaker |
   | `speaker_unreadable` in the log | the speaker answers, but its AirPlay port does not | restart that speaker (ask Tom) |
   | `no_speaker_found` in the log | the app sees no speaker at all | see "Network" below |
   | both are 0 for more than four minutes; after 15 the warning `SonosRoomSilentUncovered` | a fault in the app | log and metrics into OP887 |
   | one is 1, the phone still does not show the room | the phone or Wi-Fi | close and open the list; compare with a second phone |

## How it behaves

- It looks for three missed answers in a row. After a speaker's restart it also waits three minutes, so that the speaker
  can speak for itself.
- When a speaker checks its name or announces itself, the app stops for that service and stays silent for a minute.
  Without this rule a speaker could rename itself to "Blue Room (2)".
- A restart of the app takes nothing away: what it announced stays valid for five minutes.
- `_sonos` is not announced. Music Assistant sees a silent room again after its own restart as an AirPlay player only.

## Network

- The pod has a second interface on the home network (`static-sonos-announcer`, macvlan on `eth0`). It runs only on the
  nodes in zone `m`, never next to Music Assistant: a macvlan interface cannot reach its own host.
- For the same reason the health check runs inside the container and not as `httpGet`.

## Switch it off

Revert the pull request that added it. Silent rooms are gone from the lists within five minutes. To limit it to some
rooms instead, set `ROOMS` in the HelmRelease.

## Change it

`scripts/tests/sonos-announcer/run.py` holds the tests; the live one needs the Python package `zeroconf`.
`alerts.py` beside it tests the two warnings with promtool. The tests named
`NoRename` and `SpeakerGoesFirst` protect the speakers. Never loosen them to make a change pass.
