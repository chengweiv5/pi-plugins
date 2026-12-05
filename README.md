# pi-autoname

Automatic, subject-focused session names for [Pi Coding Agent](https://pi.dev).

New sessions start unnamed, so the session picker has to show the first message, truncated. This extension makes one cheap side call after the first settled turn and sets a short title with `pi.setSessionName()`:

```text
OAuth callback validation
前缀缓存机制
Memory leak in worker pool
```

It states the **subject of the work**, the way a commit subject would — not a narration of progress and not a summary of the answer.

## Install

```bash
pi install git:github.com/chengweiv5/pi-plugins
# try for one session
pi -e git:github.com/chengweiv5/pi-plugins
```

Restart Pi or run `/reload` afterwards.

## When it fires

- Once per session, after the agent goes **fully** settled (`agent_settled`), so retries, auto-compaction retries, and queued messages cannot trigger it twice.
- Only when the session has no name yet. `/name`, `--name`, a resumed or forked session, and your own titles are never overwritten.
- Only when the first request is long enough to carry a subject (or a second request exists). "继续" alone does not produce a title.
- Never in subagent sessions (`PI_SUBAGENT_ID` / `PI_SUBAGENT_SESSION`).

The attempt is recorded as a session entry, so reload, fork, tree navigation, and compaction cannot make it run again.

## Command

| Command | Description |
| --- | --- |
| `/autoname` | Draft and apply a name now, even if the session is already named or the extension is disabled |

## Configuration

In `~/.pi/agent/settings.json` (or a trusted project's `.pi/settings.json`):

```json
{
  "autoName": {
    "enabled": true,
    "model": "fakemodel/deepseek-flash",
    "maxWords": 6
  }
}
```

| Key | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Turn automatic naming off; `/autoname` still works |
| `model` | active model | `provider/modelId` for the naming call — point it at a cheap model |
| `maxWords` | `6` | Word cap for space-separated titles; CJK titles are capped by characters (24) instead |

## Cost and privacy

- One request per session, bounded: the first request, the latest request, and the last reply, clipped to ~3k characters.
- No system prompt, no tools, no skills, no prompt-cache write (`cacheRetention: "none"`).
- Lowest thinking level is requested; if a model refuses the explicit off state the call retries with a larger budget rather than inheriting your reasoning setting.
- A failed, aborted, truncated, or unusable answer is skipped silently. A missing name is a small problem; a wrong name is a bigger one.
- Names longer than 60 characters (or 24 CJK characters) are rejected, never truncated mid-word.

## Debugging

```bash
PI_AUTONAME_DEBUG=1 pi
```

Prints the skip reason, the model call, the raw answer, and the normalized result to stderr. Useful when a session goes unnamed and you want to know which gate stopped it.

## License

MIT
