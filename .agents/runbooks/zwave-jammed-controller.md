# Z-Wave controller "jammed" (`ZWaveUnhealthy`)

Sensors still report, but no Z-Wave command goes out. Home Assistant shows
`sensor.800_series_long_range_gpio_module_status` = `jammed`, and the health
checker sends `ZWaveUnhealthy`.

**Most of the time nothing is broken. The driver waits for itself, and one ping ends
it.** It happened on 2026-12-28 (66 minutes; three restarts of the ESP32 did not help)
and on 2026-12-29 (15 minutes; one ping ended it within 60 ms).

> **Never power-cycle or PoE-cycle the Z-Wave board (TubesZB).** Repeated PoE restarts
> destroyed the one before it. The board is not the cause of this fault.

## If you are the alert-responder or a `rem-*` session

You have no way to press a button in Home Assistant. **This alert is not for the
`rem-*` lane: answer `ACTION: investigate`, never `urgent`.** Do not take a Home
Assistant token out of another pod with `pod exec`. Put the step from this table in
`FIX`, and this file in `RUNBOOK`.

| The alert text says | It means | `FIX` |
|---|---|---|
| `got 'jammed'` | The checker is older than hass-sandbox 1.37.0 and does not ping | Press the ping button of a range extender (below) |
| `Auto-repair is off, so no ping goes out` | Someone switched auto-repair off | Press the button the text names. Not Repair on the health card: that restarts the ESP32 |
| `Pinged without success: …` | The simple step failed. It is a real jam, or the driver hangs in another way | Read the driver log (below), then decide on a restart of the driver |
| `The ESP32 is being restarted, so no ping goes out` | The checker restarts the ESP32 right now | Wait 3 minutes and read the status again. If it is still jammed, press the button the text names |
| `ping button missing` | Home Assistant does not have this button, or it is unavailable | Press another of the three buttons. If all three are missing, look at the Z-Wave integration in Home Assistant first |
| `node is dead` or another status | The extender itself does not answer | Press the button of another extender. Then look whether this one has power |
| `limit of 6 pings an hour` | Pings work, but it jams again and again | Find the device that sends without a pause (below) |

Say `ACTION: none` only when `ALERTS{alertname="ZWaveUnhealthy",alertstate="firing"}`
is empty. The checker's own repair is no reason for `none` here: while this alert
fires, its first pings have failed or never went out.

## The harmless step

Press the ping button of a mains-powered node that is alive. Nothing switches, and a
ping is ordinary traffic. Any of these works:

- `button.basement_rumpus_range_extender_ping`
- `button.garage_range_extender_ping`
- `button.upstairs_laundry_range_extender_ping`

The status returns to `ready` within a second or two. Try a second one after 30 seconds.
From hass-sandbox 1.37.0 the checker does this by itself: the first ping 60 seconds
after the start, one for each extender, 30 seconds apart, at most 6 an hour. When the
outage began with the jam, the pings are over before the checker restarts anything and
before this alert can fire. They delay neither. The Repair button on the health card
sends no ping. It restarts the ESP32.

## Is it this deadlock or a real jam?

The driver log is a file. It is **not in Loki**. Its times are New York time.

```bash
kubectl exec -n home-automation deploy/zwave -c app -- \
  grep -E "is jammed|longer jammed|recover|soft reset|Fail, took 0" \
  /usr/src/app/store/logs/zwavejs_current.log
```

Do not paste whole log files into a pull request or an issue. They hold the home id.

**The deadlock** reads like this, and then none of the closing lines below follows:

```
CNTRLR   The controller is jammed
           transmit status: Fail, took 0 ms        (five times, one second apart)
DRIVER   Attempting to recover jammed controller...
CNTRLR   Performing soft reset...
DRIVER   all queues idle
```

After that, for as long as it lasts:

- no `SendDataBridge` line with `»` (outgoing), not one. On 2026-12-29 there were none
  in 14 minutes, beside 168 incoming messages;
- `DRIVER « [Node …]` lines go on, and `No SPAN is established yet, cannot decode
  command` comes often: devices ask, and get no answer;
- the background noise in `GetBackgroundRSSI` is normal, about -96 to -90 dBm.

**A real jam** has at least one of these:

- `transmit status: Fail, took 0 ms` goes on after the soft reset;
- `Automatic controller recovery failed. Returning to normal operation and hoping for
  the best.` The status then changes between `ready` and `jammed`;
- background noise far above -90 dBm on more than one channel.

**It ended** with `The controller is no longer jammed`. In December 2026 that came by
itself within 1 to 9 seconds in seven of nine jams.

### Why the driver waits for itself

zwave-js 15.34.2 resets the controller after five failed sends and puts the failed
message back in its queue. If the message is an answer a device waits for, that is the
*immediate* queue. While the status is `Jammed`, this queue starts nothing but a soft
reset. The status changes only after a message was sent. A ping goes through the
*normal* queue, which has no such rule.

Upstream knows it: [issue 9418](https://github.com/zwave-js/zwave-js/issues/9418)
(part 2), with a fix in [pull request 9524](https://github.com/zwave-js/zwave-js/pull/9524),
open on 2026-12-29. When a release of zwave-js names that fix, and Z-Wave JS UI ships
it, this deadlock should be gone. Keep the ping step. It does no harm.

## What starts the jam

Look for a device that repeats one message without a pause:

```bash
kubectl exec -n home-automation deploy/zwave -c app -- \
  grep -oE "\[Node [0-9]+\] Dropping message with invalid payload \(Reason: Duplicate" \
  /usr/src/app/store/logs/zwavejs_current.log | sort | uniq -c | sort -rn | head
```

In the week to 2026-12-29 it was node 41, a battery temperature and humidity sensor
(Zooz ZSE44). It repeated the same message up to 8 times a second, for up to 51
seconds, about eight times a day. Every controller failure of that week fell into one
of those bursts. A person at the house can give it a new battery, then interview it
again, and replace it if the bursts go on.

## When a restart is right

1. **The ESP32 (`button.restart_the_esp32_device_2`)**: not for a jam. The driver
   keeps its queue and its status through it. It is for the other fault, where the board answers
   pings but the driver has lost its TCP connection. The checker does it by itself, at
   most 3 times in 24 hours. Do not add restarts by hand.
2. **The driver** (`kubectl rollout restart deploy/zwave -n home-automation`): only
   when pings of two different nodes did not change the status, and the log shows no
   burst at that moment. It empties the queue. The upstream
   issue reports that this ended a jam of 15 hours. It was not needed here so far. All Z-Wave entities go unavailable for some minutes, and no firmware
   update may be running
   ([zwave-firmware-updates.md](zwave-firmware-updates.md)). Declare it first with
   `declare-activity`.
3. **Neither** while the background noise is high or a device is still repeating. The
   next jam follows at once.

## Never

- Power-cycle or PoE-cycle the board, or its switch port.
- Update the controller's firmware as a repair.
- Restart the ESP32 again and again. Three restarts did nothing on 2026-12-28.
- Exclude, reset or heal devices from a distance while the status is `jammed`.

## Not built: a ping by the responder

On 2026-12-29 the responder diagnosed the alert, but could only page. It is read-only
by design: no Home Assistant access, no `pod exec`, and the driver log is not in Loki.
No runbook matched, so it named a PoE power cycle, which is the one thing never to do.
This file closes that gap. Two further steps would need the owner's decision:

- **A narrow way to press one of the three ping buttons** from the `rem-*` lane. Home
  Assistant has no tokens for a single action, so this needs its own small endpoint.
  From 1.37.0 the checker pings by itself, so the gain is small.
- **The driver's own warnings in Loki**, so that the responder can tell the two cases
  apart without a person.
