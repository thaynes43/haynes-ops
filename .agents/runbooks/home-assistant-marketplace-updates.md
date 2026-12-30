# Home Assistant Marketplace updates: integrations and cards

The Marketplace (HACS until Home Assistant 2026.11) holds the custom integrations and
dashboard cards. Nothing updates them by itself: Renovate and the night lane do not see
them. This is their routine ([story 656][s656], [epic 640][e640]). It enables no
unattended runner.

## Who and when

The upkeep session, once a week, in one night step: one backup, at most one restart.
The Grafana page "Updates" shows one total for Home Assistant. The names and versions:

```jinja
{% for s in states.update if s.state == 'on' %}{{ s.name }}: {{ s.attributes.installed_version }} -> {{ s.attributes.latest_version }}
{% endfor %}
```

| Kind | Take it | Restart |
| --- | --- | --- |
| Card | 3 days after its release | no, reload the page |
| Integration | 7 days after its release | yes, one for all of them |
| Integration without a config entry | never: report it for removal | - |
| Device firmware | not part of this routine, and never without a named batch that Tom approved. Z-Wave end devices: [zwave-firmware-updates.md](zwave-firmware-updates.md). Zigbee has its own stories; Shelly has no procedure yet | - |

An open fault that touches our options stops an update. Read the notes of every release
in between and the newest issues of the repository first.

| Exception | Rule |
| --- | --- |
| Pentair IntelliCenter | only while the pool is open and someone is home |
| Vestaboard | first ask the session that works on the board (AppDaemon, hass-sandbox) |
| Calendar Card Pro | save the dashboards that use it first. From 7.2.0 on, the visual editor saves cards in a format that 7.1 cannot read |
| mini-graph-card | look at the tablet and the phone dashboards after it: custom CSS depends on its header |

## Before

1. The house is quiet: no media playing, no timer, nothing moving, no movement inside for
   20 minutes. The number of `person` entities at home is no proof, because not everyone
   has one.
2. No AppDaemon, Z-Wave or network change in the same night.
3. `declare-activity start`, then the configuration check of Home Assistant.
4. Make a Home Assistant backup and read back that it is complete.
5. Save the full config of each dashboard that uses a card you update.
6. Write down: all entities, unavailable entities, automations that are on, and the number
   of entities of each custom integration.

## Do

1. The cards. Reload their dashboards and look at them.
2. The integrations, then one restart. It takes about 2 minutes, and 3 to 11 more until
   everything has reported.

## After

- The numbers from step 6 are back, apart from what the update was meant to change.
- Each updated integration has fresh values, no request to sign in again, and no error of
  `custom_components.<name>` in the log.
- `declare-activity end`, and the result in the tracker.

**Way back:** in the Marketplace, "Install another version" with the old number. A card
needs a page reload, an integration a restart. If a dashboard was saved in a new format,
write the saved config back.

## Before each monthly Home Assistant release

Look in the system log for deprecation warnings of `custom_components.*` and at the repair
notices. Report each with the release in which it stops working.

| Integration | Read on 2026-12-30 |
| --- | --- |
| gecko 2.2.0 (hot tub) | uses climate temperature attributes that stop working in 2027.11; not fixed in its main branch |
| Pentair IntelliCenter 3.13.2 | switched off here; 3.14.0 removes similar warnings, so update it before 2027.11 if it comes back |
| KEF Connector 1.0.2, GE Home 2026.12.1 | none logged |

[s656]: https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/656
[e640]: https://work.haynesnetwork.com/projects/haynes-engineering/work_packages/640
