# /s-continue

Pick up a conversation from Claude Code or Codex. Each span runs between compactions.

| Type | Restore |
|---|---|
| `/s-continue` | Choose a session and span from the project list |
| `/s-continue last` | The last completed span of this conversation (#0), or the newest previous session’s final span if #0 is absent |
| `/s-continue 1 --span 2,4` | Two specific spans of session 1 |
| `/s-continue last --since 2026-12-31T09:00:00+09:00` | History from a specific time |
| `/s-continue 1 : rust migration` | Matching turns in full |

## Finding a project

Search begins in `CLAUDE_CONFIG_DIR` or `CODEX_HOME`, then checks the default directory, `SUPER_TOKEN_SAVER_CONFIG_DIRS` and accounts under both `vmux` and `ai.ww-w.vmux`. Aliases of a directory count once. A memory-only folder does not stop the search. The picker hides background jobs except the current session and the writer identified by a stamped handoff.

## What comes back

An explicit restore works even immediately after automatic compaction. It includes the applicable compact result or [saved handoff](../s-compact/README.md#what-gets-saved) and the selected dialogue.

- Your messages stay whole, including queued messages. Images have line references.
- Between your messages, the first and last replies stay whole. Middle replies with at least three nonblank lines stay whole too. Shorter ones leave a count and line range.
- If the span has fewer than five requests, earlier turns fill the gap with previews of up to 200 characters per request and 100 per reply.
- Tool results, notifications and duplicate copies stay out. Original transcript lines are marked with L numbers.

Restoring uses context. The extractor makes no model call.
