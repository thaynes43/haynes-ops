Rolls out the combined release of the wall panel (thaynes43/hass-sandbox#528), so that both displays reload only once for all of it.

## What it brings
- **Popups:** only the title while they wait. "Connecting" and "Loading…" come after 2.5 s, not at once.
- **Light mode:** a light dock in Princess and Christmas.
- **Long lists:** the tapped line stays under the finger, so a second tap no longer meets the volume bar.
- **Front Yard:** the list looks like every other room, and a quick second tap on "List" switches no light.
- **Forms:** what is typed in countdown, lunch, photos and the Board outlives a gateway restart.
- **Calendar:** when the month cannot be read, the week from Home stands in for it.
- **Camera wall:** sharper and smoother, no black tile, and the gateway gives its memory back when the wall closes. The running version can keep about 100 MiB per closed wall for a while.
- **Themes:** words that were too faint in light mode can be read.

No setting and no grant changes.

## Checks
The complete checks and the independent reviews are in the source pull request. After the rollout: running digest, `/healthz`, `/version.json`, the locks and timer chime lines, the builds the displays name, restarts and warnings.

## Not verified
The real wall displays and the real cameras before the rollout. No real lock, door, speaker, light or calendar event was operated.

## Rollback
Revert this commit. The previous image is "0.2.0-122a58614d7dbf9759f7e6a9a8ac5a0b44ae8064@sha256:b69667ba4f56885593262a0f555bdb67f7e14361a2b353e0d2c0b8f9057abb43".

🤖 Generated with [Claude Code](https://claude.com/claude-code)

https://claude.ai/code/session_016yhQPL8x6GrboQvaRYiYxz
