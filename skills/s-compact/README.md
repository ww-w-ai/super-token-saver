# /s-compact

Run `/s-compact` at the end of a session. In the next session, use [`/s-continue last`](../s-continue/README.md#s-continue) to load the handoff and the last span of dialogue.

## What gets saved

Claude Code and Codex use the same input helper and instructions as the background writer. The writer merges the preceding session’s compact result or handoff and last span of dialogue with the current work. It includes important findings from tools and delegated work that the dialogue alone would miss.

The instructions exclude saving, copying and displaying the handoff from unfinished project work. The writer looks for the preceding session in the [same account folders as the picker](../s-continue/README.md#finding-a-project).

The skill saves one project handoff at `~/.claude/super-token-saver-data/<project>/handoff.md`, shows it in the conversation and copies it to the clipboard when macOS `pbcopy` is available. The session ID and timestamp let the restore check that the handoff belongs to the selected history.
