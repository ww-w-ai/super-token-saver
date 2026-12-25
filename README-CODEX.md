# super-token-saver for Codex

[English](./README-CODEX.md) · [한국어](./README-CODEX.ko.md) · [日本語](./README-CODEX.ja.md) · [简体中文](./README-CODEX.zh-Hans.md)

> Your last session ran out of budget mid-sprint. Everything it learned is still on disk — in a file no tool will read for you.

Codex writes every session to `~/.codex/sessions/`. Claude Code writes every session to `~/.claude/projects/`. Neither tool reads the other's, and the usual way back — asking the model to summarize what happened — costs a full context window before you have typed a single instruction.

**This plugin reads the transcripts instead.** `/s-continue` restores a prior session from either tool by parsing its JSONL directly: no summarization call, no token spend, and every restored turn carries a `L{n}` marker that addresses the exact line of the original rollout, so you can pull the full text of anything that was truncated.

## What you get

| Skill | Use it when you need to… |
|---|---|
| `s-continue` | Restore a previous Claude Code **or** Codex session — pick from a list, or jump straight to the last one. |
| `s-compact` | Write a handoff before you clear, capturing what the transcript cannot hold: subagent findings, tool-output numbers, killed approaches. |
| `usage-view` | See where your Codex usage went: an interactive HTML dashboard with an AI analysis, built from your rollouts. |
| `report-limit` | Share your Codex limit data: each limit window Codex reports, paired with the tokens you spent in it, as a pre-filled GitHub Discussion. |

The handoff is stored per project, not per tool. End a sprint in Codex, pick it up in Claude Code, and the file is already there. Go back the other way and it still is. No other plugin restores both tools' history, so when one side runs out of budget the other picks up from the same line.

## Why it fits Codex

- **Codex compaction is understood, not ignored.** A rollout that hit auto-compact is restored from its pre-compaction content — the part that is no longer in the model's head — instead of re-reading what it already knows.
- **Subagent rollouts are filtered out.** In Codex a spawned subagent inherits its parent's `session_id`, so three files can claim one id. Sessions are keyed on `payload.id` and only the ones you actually typed in appear in the list.
- **Goal-control prompts do not masquerade as your instructions.** `<codex_internal_context source="goal">` is machine-injected; it is kept in the restored context but never counted as a turn you wrote.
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

The plugin writes a summary in the background shortly before Codex compacts, at the point set for your
session: your config, profile, project and model. After the compaction the model goes on with that summary
and everything that came after it, word for word, tool results included. When you typed nothing after it, as
in an autonomous run, your last five exchanges stand before the work. If Codex compacts while the summary is
still being written, it waits for it.

Codex's own summary stays beside it, and Codex itself keeps your newest messages; those are not put back a
second time. The full record of the session is kept on disk, and the model is told where to look things up.

`/s-continue` brings back your messages and the model's replies word for word, without the tool calls.
One restore holds about 100K tokens: in a longer conversation the oldest messages keep only their
start, and still older ones are left out. `L{n}` leads to the original of each.

`CODEX_HOME` is honoured if you keep Codex state somewhere other than `~/.codex`.

The skill names are the same on both hosts, so a command you learn in one works in the other.

## What it does not do

`setup-statusline` stays Claude Code only: Codex already has its own status line, configured through `status_line` in `config.toml`.

## License

Apache-2.0. See [LICENSE](./LICENSE).

## Antigravity · 3.10.2

Includes s-compact, s-continue, usage-view and report-limit for Claude Code and Codex data. No native Antigravity transcript parser, hooks or status-line installer.

[Antigravity ZIP](https://github.com/ww-w-ai/super-token-saver/releases/download/v3.10.2/super-token-saver-antigravity.zip) · [Install and verify](https://github.com/ww-w-ai/marketplace#antigravity)
