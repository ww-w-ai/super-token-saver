# Codex port backlog — the rest of the dual-host surface

`s-continue`, `s-compact`, `usage-view` and `report-limit` ship to both hosts. The remaining skill
does not, and it is a deliberate stop rather than a task.

## What Codex actually records

An `event_msg` with type `token_count` reports cumulative and last-turn token usage under `info`.
The `rate_limits` lanes report `used_percent`, `window_minutes` and `resets_at`. Read the model,
working directory and permission settings from `turn_context`.

**This is more than Claude Code gives us, not less.** Claude Code makes the plugin reconstruct a
window from token counts and pricing; Codex states the used percentage and the reset instant
outright.

## 1. `usage-view` → Codex (shipped in 3.3.0)

The timeline consumes running-total deltas (`createSessionUsageTracker` in `scripts/lib/codex-usage.js`), cost is
reported as a purchased-credit equivalent, and the window length is data, not a constant. The
rules live in `CLAUDE.md` under the dual-host skills.

## 2. `report-limit` → Codex (shipped in 3.7.1)

Codex reports each limit's used percent, window length and reset time, but not how many tokens one
percent is — so there is still something to crowd-source. `report-limit --host codex`
(`scripts/lib/report-limit-codex.js`) pairs every recorded window with the tokens spent inside it and
submits it to the same Discussion. Windows are read from `summary.rateLimitSamples`, never inferred;
the window length comes from each sample. See `scripts/test-report-limit-codex.js`.

## 3. `setup-statusline` → research, not a port

Codex configures fixed status-line segments through `status_line` and `status_line_use_colors`.
The Claude Code integration requires the host to run an arbitrary command.

**Research question, in order:**

1. Does any Codex status-line segment execute a user command or read a user-supplied file? If not,
   this skill has no Codex form and should say so permanently instead of staying "not yet ported".
2. If a custom segment exists, what is it fed and how often is it invoked? `statusline-logger.sh`
   assumes Claude Code's JSON-on-stdin contract and a 60-second idle timeout.
3. Failing both, is there anything worth doing at all? Codex's built-in segments already cover
   context used, the five-hour limit, the weekly limit and the context window — most of what
   `setup-statusline` installs. **A port that adds nothing is not a port.** Record that verdict
   rather than leaving the question open.

Do this research BEFORE promising a Codex status line anywhere user-visible.
