# pi-last-output

Keeps the time of the last assistant output in Pi's footer, so several open Pi
windows stop looking identical.

```
⏱ 09:14:02            just replied
⏱ 09:14:02 · 3 分钟前   a little while ago
⏱ 09:14:02 · 2 小时前    this one is stale
⏱ 09:14:02 · 输出中…     still working in this window
```

On return, the footer answers "is this the window I was just talking to?"
without re-reading the transcript.

## Why the footer and not focus detection

The obvious implementation is "show something when the terminal regains focus".
Pi does not expose that: it enables terminal focus reporting (`?1004`, `CSI I` /
`CSI O`) only as part of mouse mode and consumes those sequences in its own
input loop, so an extension never sees them.

A footer time refreshed on a timer is the next best thing and works in every
terminal: the value is correct even for a window you have not touched, it is
already on screen when you switch back, and it doubles as a "how long has this
been sitting idle" cue.

## Behavior

- Timestamp comes from the assistant message (`message.timestamp`), not from the
  handler's clock, so a resumed session shows real history: on `session_start`
  the newest assistant message on the current branch is read back.
- `agent_start` appends `· 输出中…` and keeps the previous time visible;
  `agent_settled` removes it.
- Nothing is written before the first assistant output, and nothing at all in
  non-TUI modes (`-p`, `--json`, RPC): the footer is a TUI surface.
- After `session_shutdown` the refresh timer is cleared.

## Configuration

Optional, in Pi's settings under `lastOutput`. Every key is optional and a
usable default applies.

```json
{
  "lastOutput": {
    "enabled": true,
    "format": "both",
    "intervalSeconds": 15
  }
}
```

| Key | Default | Notes |
| --- | --- | --- |
| `enabled` | `true` | `false` registers no handlers at all. |
| `format` | `"both"` | `"absolute"` (clock only), `"relative"` (age only), or `"both"`. |
| `intervalSeconds` | `15` | How often the age text is recomputed; clamped to 2–3600. |

## Limits

- The clock can lag by up to `intervalSeconds`, so the screen is never more than
  one interval stale; the absolute time is exact once painted.
- "Last output" means the last assistant message — a turn that only called tools
  still counts as activity.
- The footer status is one line among Pi's statuses: long footers truncate it
  on a narrow terminal.

## Install

```bash
pi install ~/Code/pi-plugins/packages/last-output   # one extension
pi install git:github.com/chengweiv5/pi-plugins     # whole repository
```
