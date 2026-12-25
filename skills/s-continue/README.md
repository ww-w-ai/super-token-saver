# /s-continue

Restore context from previous sessions — smarter, cheaper alternative to `/compact`.

## Usage

```
/s-continue                    # show session list, pick which to restore
/s-continue last               # instantly restore the most recent session
```

## What a restore contains

Your messages and every reply of the assistant, letter for letter, code, tables and lists included.
Tool calls, their results and the messages of other agents are left out. Two limits:

- A message over 16,000 characters keeps its first 11,000 and last 4,000.
- One restore holds about 80,000 tokens of whole messages, newest first. Older ones keep their first
  600 characters (about 20,000 tokens of these), and the oldest are left out. A line at the top of the
  restore says how many.

A topic (`/s-continue 1 : rust migration`) brings the older turns that match it back whole.

Every message carries its `L{n}`, so whatever is cut or left out can be read in the original
transcript. A `--level N` argument from an older habit is accepted and ignored.

## How It Works

1. Lists main sessions in a table (subtask/system-only filtered out) — current session auto-excluded
2. User selects sessions by number (e.g., `1,3` or `1-4`). Type `more` for older sessions
3. Checks the cache of each session (format version and mtime)
4. Uncached sessions: preprocessed to compact text (no LLM call needed)
5. Fits the messages into the room of one restore, which the selected sessions share
6. Appends git history for the time range
7. Shows **Last 5 user messages** (verbatim) + **Session summary** so you instantly recall where you left off

All UI messages (session list, prompts, summary) are displayed in the user's detected language.

## Preprocessing

- `scripts/list-sessions.js` — finds the sessions
- `scripts/preprocess.js` — transcript to `compact.txt`
- `scripts/restore.js` — `compact.txt` to the restore
- `scripts/lib/visible-limits.js` — the limits above

Requires Node.js (Claude Code already requires it).

| Content | Treatment |
|---|---|
| User messages, those sent while the assistant worked included | Whole |
| Assistant messages | Whole |
| Tool calls and results | Left out |
| Messages of other agents, system tags, notifications | Left out |
| Copies a compaction writes into the transcript | Left out |

Each turn header includes `[Session:{sid} {ISO} L{n}]` — the session ID, timestamp, and original JSONL line number for direct seek.

## Caching

- Location: `~/.claude/super-token-saver-data/{projectName}/{sessionId}/compact.txt`
- Valid when: its format version is current and its mtime >= transcript mtime
- Plain text format, instant preprocessing (< 1s even for 60MB+ transcripts)
