# super-token-saver for Codex

[English](./README-CODEX.md) · [한국어](./README-CODEX.ko.md) · [日本語](./README-CODEX.ja.md) · [简体中文](./README-CODEX.zh-Hans.md)

> Your last session ran out of budget mid-sprint. Everything it learned is still on disk — in a file no tool will read for you.

The plugin searches for this project in the active account first, then the default folder, extra folders and both vmux layouts. Aliases of the same folder count once. The picker includes a background session when it wrote the stamped project handoff.

`CLAUDE_CONFIG_DIR` · `CODEX_HOME` · `SUPER_TOKEN_SAVER_CONFIG_DIRS`

`/s-continue` extracts dialogue without a summarization call. Restored text uses context. Each `L{n}` points to the original transcript.

## What you get

| Skill | Use it when you need to… |
|---|---|
| `s-continue` | Restore a previous Claude Code **or** Codex session — pick from a list, or jump straight to the last one. |
| `s-compact` | Write a handoff before you clear, capturing what the transcript cannot hold: subagent findings, tool-output numbers, killed approaches. |
| `usage-view` | See where your Codex usage went: an interactive HTML dashboard with an AI analysis, built from your rollouts. |
| `report-limit` | Share your Codex limit data: each limit window Codex reports, paired with the tokens you spent in it, as a pre-filled GitHub Discussion. |

`/s-compact` → `/s-continue last`

Combine the last handoff, dialogue and key tool findings into a project handoff.

## Why it fits Codex

- `/s-continue last` restores the last completed span of the running session or the last span of a past session. Choose older spans or a start time. If there are fewer than five user turns, earlier excerpts fill the gap. A handoff must match the selected span and its author.
- **Subagent rollouts are excluded.** Sessions use `payload.id`.
- The restore includes the compact result and your full messages. Each turn keeps the first and last replies and other replies with at least three nonblank lines. A count and line range mark shorter replies. Earlier excerpts show up to 200 characters of your message and 100 of the reply. Use `L{n}` to find the original.
- **One parser, both tools.** A Codex rollout is rewritten into the shape Claude Code writes, one output line per input line, so the same code path serves both and line numbers still point at your original file.
- **Host-specific hooks.** Codex receives Codex-native session guidance and compact restoration without running Claude Code's prompt-cache, statusline, or git-context hooks.
- **No install step.** Node only — no npm dependencies, no build.

Measured on a real rollout: a 12 MB, 1,540-line Codex session preprocesses in 0.13 s.

## Install

```
codex plugin marketplace add ww-w-ai/marketplace
codex plugin add super-token-saver@ww-w-ai
```

Verify and upgrade:

```
codex plugin list
codex plugin marketplace upgrade ww-w-ai
```

## Use

```
/s-continue           list this project's sessions from both tools, pick what to restore
/s-continue last      restore the most recent one
/s-continue codex     restrict the list to Codex sessions
/s-continue codex : rust migration      restore the turns that match a topic, in full
/s-compact            write the handoff for whoever comes next
/usage-view           usage dashboard for the last month
/usage-view last 7 days
/report-limit          report limit windows of the last 7 days
/report-limit blocked  only windows that reached 100%
```

## Usage dashboard

`/usage-view` builds the same dashboard Claude Code gets, from Codex's own numbers. A Codex subscription bills in purchased credits rather than per token, so it reports tokens and their credit equivalent, not a dollar bill. The calendar follows the rate-limit windows Codex reports instead of assuming five hours.

- **One tab per login account.** Codex CLI 0.157 and later record the login account in each rollout. With two or more accounts on record, each gets its own tab, labeled with its token total. The account is stored as a short one-way hash, never the id itself.
- **Every call counted once.** Forks point at their parent's history instead of copying it, and a parent's running total leaves out its subagents, so nothing is summed twice. A call that follows a restart of Codex's token counter is counted too.
- **Rollouts of any size.** A rollout is read line by line, so a file of several hundred megabytes does not stop the dashboard or `/s-continue`.

## Restored after compaction, without being asked

Both Claude Code and Codex prepare a summary under the same rule as each approaches its own compaction limit. Automatic compaction keeps the dialogue since the previous compaction. Only when you sent fewer than five messages does it add older excerpts to reach five. Uncovered messages and tool results stay intact unless they would overflow the session. Omissions point to the original lines. Each prepared summary is used once.

**Codex can still pause for its own compaction.** The plugin never waits for the background writer. Codex can wait for its own summary even when it starts asynchronously. When a summary is late, the continuation and the next summary request include the last complete summary and directions to the original transcript.

Codex keeps its native summary too. If preparation is unavailable, it uses the native summary, the last 5% verbatim and the history. The full session record remains on disk.

`/s-continue last` · `/s-continue codex` · `/s-continue 1 --span 2`

`/s-continue last --span 2,4` · `/s-continue last --since 09:30`

`CODEX_HOME` is honoured if you keep Codex state somewhere other than `~/.codex`.

The skill names are the same on both hosts, so a command you learn in one works in the other.

## What it does not do

`setup-statusline` stays Claude Code only: Codex already has its own status line, configured through `status_line` in `config.toml`.

## License

Apache-2.0. See [LICENSE](./LICENSE).

## Antigravity · 3.11.1

Includes s-compact, s-continue, usage-view and report-limit for Claude Code and Codex data. No native Antigravity transcript parser, hooks or status-line installer.

[Antigravity ZIP](https://github.com/ww-w-ai/super-token-saver/releases/download/v3.11.1/super-token-saver-antigravity.zip) · [Install and verify](https://github.com/ww-w-ai/marketplace#antigravity)
