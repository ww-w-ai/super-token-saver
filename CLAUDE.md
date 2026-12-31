# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What This Is

Claude Code plugin (super-token-saver) that automates token/cache management, cost tracking, session control, and research-backed thinking patterns. No npm dependencies, zero config. Pure Node.js + Bash (two pure-JS image codecs are vendored under `scripts/lib/vendor/`, still no install step).

## Architecture

```
hooks/          → Host-specific lifecycle registries plus their Bash commands and injected guidance.
skills/         → 5 SKILL.md-based skills invoked via /s-continue, /s-compact, /usage-view, /setup-statusline, /report-limit
scripts/        → Node.js processing pipeline (no npm, no build step)
                  + shrink-img.js — image downscaler for cheaper file attachments
scripts/lib/    → Shared utilities (pricing, cache paths, locale, window calculations)
scripts/lib/vendor/ → Vendored pure-JS third-party (pngjs MIT, jpeg-js BSD) for shrink-img; see THIRD-PARTY-NOTICES.md
locales/        → 23 language JSON files for dashboard UI strings
```

**Data flow**: transcripts (JSONL) → `preprocess.js` / `analyze-usage.js` → cached artifacts → skills consume them.

### Two transcript sources, one pipeline

`/s-continue` and `/s-compact` read Claude Code AND Codex sessions. A Codex rollout is not parsed
by a second parser — `scripts/lib/codex-transcript.js` rewrites it into the shape CC writes, **one
output line per input line**, and everything downstream runs unchanged.

- **Why line parity matters**: every `L{n}` marker must still address the Codex original's line. A
  normalizer that dropped non-message rows would silently shift them.
- **Key on `payload.id`, never `session_id`.** In Codex `session_id` is the THREAD id and a spawned
  subagent inherits its parent's, so three files can carry the same one and overwrite each other's
  cache. Subagent rollouts are excluded from the list, as CC subtask transcripts already are.
- **Codex compaction is translated into `system/compact_boundary`**, so a compacted Codex session
  gets the same `#0` pre-loss restore a compacted CC session gets.
- `CODEX_HOME` is honoured. **Everything Codex lives under `…-data/codex/`**: normalized copies in
  `codex/.normalized/{projectHash}/`, analysis cache and `compact.txt` in `codex/{projectHash}/{sid}/`.
  Claude Code stays at the root of the same base (the Bash statusline hook writes there). Get paths
  from `cache-paths.forHost('codex')`; the root getters and `listProjects()` are the Claude tree and
  never return `codex`. The one-time move of pre-split entries is `migrateCodexSubdir()` (it
  runs while `.codex-normalized` still exists at the root). Gate: `node scripts/test-cache-host-split.js`.
- Gate: `node scripts/test-codex-adapter.js` — synthetic fixture, no real transcript needed.
- **Never read a whole Codex rollout into one string.** A rollout can pass V8's max string length
  (~512 MB) and the throw stops usage-view and restoration alike. Use
  `forEachLine()` in `codex-transcript.js`; its chunk-boundary cases are in the adapter test.
- Keep Claude transcript rows byte-identical. The footer points to the exact source path printed above it, including custom accounts.

### One repo, two hosts

This plugin ships to Claude Code AND Codex from this single tree — the pattern `ai-native-cowork`
established (read that repo before changing anything here). There is no separate Codex build and no
second copy of the scripts; a forked copy is exactly how the earlier Codex port froze at 1.7.0 while
this repo moved to 2.4.x.

Three manifests, **one version between them**:

| File | Read by |
|---|---|
| `.claude-plugin/plugin.json` | Claude Code |
| `.codex-plugin/plugin.json` | Codex |
| `manifest.json` | Codex marketplace listing |

The hook registries are host-specific. Claude Code auto-discovers `hooks/hooks.json`, which keeps
the prompt-cache, statusline, git-context, architecture, super-compact (watch and mod) and compact-restoration hooks. Codex's manifest points to `hooks/hooks-codex.json`, which
injects `session-architecture-codex.md` and keeps the super-compact watch and
compact restoration, without loading the three Claude Code-only hook contracts. A super-compact
hook added to one registry goes into the other in the same change, or it silently never runs there.

**The after-compact hook restores; it does not ask the model to.** It runs
`scripts/restore-ledger.js --append` and injects the result as `additionalContext`. Do not turn it
back into an instruction: an earlier version said "there is no exception" and was skipped anyway on
a real autonomous run, which is what a declinable instruction is worth. `SessionStart(source=compact)`
is the only event that carries injected context on both hosts — Codex's `PostCompact` returns an
outcome with no context field, Claude Code's is absent from the union — so neither host may be
moved to `PostCompact`.

**Manual and automatic restoration.** Manual restore selects the last finished span here or the
final span of a previous session. Restore the compact result and whole requests. The shared `dialogue` filter keeps the first and last assistant texts and all others with three or more nonblank lines. Below five user
turns fill just the gap with 200/100 starts. No total limit. Keep the automatic ledger independent.
Limits live in `scripts/lib/visible-limits.js`. Gate: `node scripts/test-continue-current.js`.
What the person typed is decided by `typedText` in `visible-text.js`, for every script.
A compaction writes the conversation again behind its boundary:
`copyFilter` there decides which rows are such copies, and no script may have a second rule for it.
Gate: `node scripts/test-visible-text.js`.

**Two restore paths, two implementations, on purpose.** The user-invoked `/s-continue` is asked for
and renders the selected sessions from the original numbered rows, one span by default: `scripts/restore.js`
owns that rendering and nothing else may copy it. There are no restore levels any more; a `--level N` from an
older habit is accepted and ignored. The after-compact hook is not asked for and must not lose the thread of an autonomous run,
so it spends tokens: `scripts/restore-ledger.js` keeps a per-session ledger
(`restore-ledger.md` + `restore-cursor` in the session cache dir) and each compaction appends
"everything since the cursor" — human turns, assistant text, teammate messages, task notifications
and SendMessage bodies verbatim, tool traffic excluded. The full restore (newest segment verbatim;
older segments, the project's `handoff.md` and earlier sessions folded; estimated 60K-token budget)
goes to `restore.md` beside the ledger, sections newest-first. **The hook output stays under 9,000
characters** (`--hook`): a Read-this-file-first instruction with the section index and the newest
turns that fit. Claude Code caps additionalContext at 10,000 characters and shows the model only a
2 KB preview past that, so an injected restore never reached the model. Codex spills hook text over 2,500
tokens unless the entry sets `additionalContextLimit: 0`, which ours does, so there the text itself is
injected (see super-compact on Codex below). **An earlier session is included only when this
session's ledger names it** (full id, or `Session:` + 8-char prefix); "same project, newest five"
once filled a restore with unrelated sessions. **Never anchor the hook's window on
`compact_boundary`**: the hook runs before Claude Code writes that record,
and a boundary-anchored window once handed back the segment before the one that had just been
dropped. Gate: `node scripts/test-restore-ledger.js`.

**super-compact prepares the summary before the threshold, on both hosts.** The trigger is a shell hook, not the
mod: `scripts/precompact-watch.js` (PostToolUse + Stop, registered for both hosts) measures the
context and, the first time it crosses the arm point, starts `scripts/precompact-prepare.js`
once per segment, with one replacement for a dead, failed, expired or rejected generation.
The lead is the greater of 10% and 30,000 tokens. Growth of half that lead in the past
120 seconds raises it to the greater of 18% and 40,000. Never arm below half the threshold. Claude Code is measured the way the engine's
auto-compact check does; Codex by the usage its rollout reports against the point of
`scripts/lib/codex-limit.js`.
prepare forks the session (`claude -p --resume … --fork-session`; Codex `codex exec … fork <id>`,
exec options BEFORE `fork` or they are refused) and writes
`~/.claude/super-token-saver-data/.super-compact/<sid>.prepared.json`
(`{status, summary, coveredLine, pid}`). `coveredLine` is the transcript's line count when
the fork began — every later line is newer than the summary. **The summary instruction lives ONLY in
`scripts/super-compact-prompt.txt`**, read by prepare and by the mod.

- **The threshold comes from the engine.** The mod writes it to `.super-compact/<sid>.engine.json` at the
  start of a turn whenever it moved: it does within a session (`/autocompact`, a setting, the model), and
  an early summary may spend the segment’s one replacement (`clearUsed`). The settings files cannot give it for sure: the engine may take the window from a
  server-side setting. The watcher's own calculation, from the settings of the running environment
  (`scripts/lib/host-paths.js`: `CLAUDE_CONFIG_DIR`, project, managed), is for hosts without the mod.
- **The transcript path comes from the hook, never from `~/.claude/projects`.** The watcher records the
  path its hook was given in `<sid>.seen.json` and `scripts/transcript-lines.js` reads it, else every
  root of `lib/transcript-roots.js`. Looking under `~/.claude` alone gave a session of another config dir
  no line pointers and no way to verify summary coverage.
- **A marker is cleared by a compaction, never by the size of the context.** A used marker, one older than
  the newest boundary, one made from another transcript and one made for another threshold are removed. The old rule, "under half of the
  threshold", kept a used marker when much of the conversation came back, and nothing was prepared.
- **The engine can compact under the threshold it reports** (auto covers "prompt too long"). The
  watcher records where such an auto-compaction ran, per config folder and model, in
  `.super-compact/observed-thresholds.json` and caps the threshold with it. On Codex the size is that of
  the request that wrote its summary; `codexCompactMetadata` leaves out a `/compact`, a compaction at the end
  of a turn and one for a change of model.
- **Idle compaction (Claude Code 2.1.299+) also arrives as `auto` and must not be learned.** A
  conversation over 200K tokens (`CLAUDE_CODE_IDLE_COMPACT_MIN_TOKENS`) quiet for about 54 minutes is
  compacted before its one-hour cache expires. `"idleCompaction": false` turns it off. The watcher
  skips a boundary that started 45+ minutes after the last user/assistant
  row. The mod handles it like any other compaction: in the terminal it is `auto` (no deferral after 45 quiet minutes); in VS Code and the desktop app it is `precompute`, a result the engine keeps
  and installs later.
- **A `precompute` is always declined** (`PRECOMPUTE_DECLINED`). The engine installs a kept result without
  calling the mod again, so no handled marker stood there and the after-compact hook restored the whole
  dialogue a second time. Declined, the compaction itself comes to the mod.
- **Claude Code never waits for a writer.** The mod can return a short skip message while
  the current writer is alive (under ten minutes), a new message has arrived, and the measured
  context is at or above the threshold but below the configured window. For any model, leave
  128,000 output and 64,000 input tokens in the reported model window. Unknown limits,
  a repeated message or an idle session prevent deferral. There is no refusal count limit.

| | ① CC, mod on | ② Codex | ③ CC before 2.1.287 |
|---|---|---|---|
| prepare at the arm point | fork → `prepared.json` | same | same |
| preparation still running | continue if safe, otherwise switch | continue to native compaction | engine default |
| compaction | prepared summary or local recovery on auto, immediate summary on explicit requests | Codex's own summary, encrypted; it keeps the person's newest messages | engine default |
| after-compact shell hook | handled marker → short pointer, detached ledger update. Otherwise restore from the verified range | claims a ready summary before restoring the three parts below | claims a ready summary before ledger restore; else the ledger as-is |
| machine messages (teammate reports, subagent notices) | their content in the summary; behind its boundary verbatim | same | summary layer when prepared, else re-injected verbatim |

**One set of rules, two adapters.** What stands after a compaction is decided in `scripts/lib/compact-rules.js`
alone: the boundary, the last exchanges, the order, the notes to the reader. `hooks/super-compact.ts` hands it
Claude Code's messages and returns the new conversation; `scripts/lib/codex-conversation.js` hands it a rollout's
rows and writes text for the hook. Never write a rule into an adapter. Gate for Codex:
`node scripts/test-codex-compaction.js`, `node scripts/test-codex-image-size.js`.

**super-compact on Codex.** Share all behavior that does not require the Claude Code module. Read from Codex 0.177.1 and local rollouts:
- **The point** (`scripts/lib/codex-limit.js`) is min(`model_auto_compact_token_limit`, 90% of the full
  window). A rollout reports the usable window, 95% of the full one, so 90% of the reported number is 5% too
  low. The window stands in the rollout; the limit, its scope and the compaction at the end of a turn stand in no
  row of it, so only these are read from Codex's own layers: system, the home the rollout lies in, the profile's
  `<name>.config.toml`, trusted projects, `-c` on the command line of the running Codex, managed. Claude Code's
  33,000 is no part of it. No window reported means no point, and nothing starts.
- **The command line** (`scripts/lib/codex-launch.js`) is read from the system with its arguments apart
  (`scripts/lib/command-line.js`: `/proc/<pid>/cmdline`, on macOS sysctl KERN_PROCARGS2 through `/usr/bin/perl`),
  never from `ps`, which joins them with blanks. Only shells may stand between the hook and its Codex.
- **The fork takes provider, model and window from the rollout** (`scripts/lib/codex-fork.js`), never from the
  config or the command line: `codex exec fork` asks the provider and model of its own config and checks the size
  it took over against its own limit, so with others it asked another provider, or compacted itself and wrote our summary
  from Codex's. It gets a limit it cannot reach (the whole window, scope `body_after_prefix`), and the compactions
  at the end of a turn and in the background are off. Never hand on a setting of the session key by key: three
  reviews each found the next one missing. Its reasoning effort and other settings are those of the config. A
  conversation already past the usable window is still compacted first.
- **A conversation is sent only when it is certain where it goes.** The rollout holds a provider's id, not its
  address, so `forkSettings` answers `{ args }` or `{ unusable: reason }`, and `reasonNotToSend` lists every reason. A
  state nobody thought of is a reason, never a pass: do not turn this into a list of what to refuse, four reviews
  each found a case missing from it. It needs a complete rollout, a provider that is not local, a command line
  whose every option and `-c` key is on the lists of `codex-launch.js`, the session's own home, the three things of the
  table, and no administrator's setting above those of the run. The marker fails without a retry and `no-summary.log`
  beside it says why once per session. When Codex gets a new option, read its source, then add it to a list: until
  then its sessions get no summary.

  | | known from | missing or different |
  |---|---|---|
  | address | the config files and `.env`. `scripts/codex-session-start.js` (SessionStart, and nothing else) notes a digest of what they say, with the pid of the Codex, in `<sid>.start.json`; the preparation compares it | no note, a note of another Codex, a file that cannot be read, another digest: nothing is sent, the log says why |
  | login | the environment of the session's Codex process (`sessionEnvironment`), in which the run is started; `CODEX_API_KEY` only when its command is `exec` or `review`; else the saved login, which the run reads itself | environment not readable, or the login of a workload: nothing is sent, the log says why. No login or no key: Codex refuses before it sends, the log says why. Codex ended meanwhile: nothing is sent, the next hook tries again |
  | client | the name in the rollout's first `session_meta`, for every session; it must be on `READABLE_CLIENTS` | another name or none: nothing is sent, the log says why |

- **Never note the address anywhere else.** The first tool call can already have changed the config. A session that runs
  when the plugin is updated has no note and gets no summary until Codex is started again. Resume, fork and `/clear`
  read the config and run the hook, so they note it anew; a compaction runs the hook too but reads no config, and leaves
  the note.
- **Never start the run in the hook's environment.** Codex runs a hook through `$SHELL -lc`, and the profile can set keys,
  tokens and proxies the session does not have. Only `PATH` and the plugin's own `SUPER_*` come from the hook. The
  environment is handed to a process and never written down.
- **What this cannot see:** an address edited between the start of Codex and the first message (the SessionStart hooks run
  with that message), a provider that an organization's cloud config changes during the session, another saved login during
  the session, and a session begun in the terminal, the desktop app or the editor and then resumed by another
  program's server, because the rollout names the first client. Gate: the rows of `test-codex-compaction.js` (one for each reason)
  against `scripts/fixtures/fake-codex.js`, which decides as Codex does.
- **The size** counts from the `token_usage_record` of the last response. `token_count` is written only after
  the results of that response's calls and does not hold them. The rows behind it count by their JSON, but a picture or a sound by `IMAGE_TOKENS`: counting base64 starts preparation too early. On both hosts all that is counted by its JSON goes
  through `jsonTokens`; a new shape that holds base64 is added to `isPicture`, nowhere else.
- **Codex may wait for its native compaction.** A veto aborts the turn. Keep both registries free
  of PreCompact waits. The plugin restores a single developer message at SessionStart.
  With no prepared summary, Codex’s own summary stands and the dated history and last 5% come back.
- **The person's newest messages stay in Codex's conversation** (`replacement_history` of the `compacted` row, on
  disk before the hook runs). Reserve their space and keep live messages whole.
- **The after-compact hook uses a summary only for the rollout its marker names.** A session resumed in another
  home writes another file under the same id, and `coveredLine` counts the lines of the first one (as in
  `clearUsed`). For a subagent Codex does not run this hook (`run_pending_session_start_hooks`): its compaction
  is Codex's alone.

**The mod is Claude Code-only** (2.1.287+). `hooks/hooks.json` lists `hooks/super-compact.ts` under
`modules` beside the shell `hooks` (older Claude Code strips the unknown key; `claude plugin
validate` reads both). It handles `/compact` and auto-compaction alike and rebuilds the conversation
as follows.

1. One continuation message contains sections A and B and a record of earlier exchanges.
   The [instruction](scripts/super-compact-prompt.txt) dates quotes and states what remains open.
   The record labels speakers, local times, original lines and the request awaiting a reply.
   Missing transcript metadata is marked unknown.
2. [Transcript lines](scripts/transcript-lines.js) finds originals across compactions.
   The background writer prepares a verified offset and recent exchanges. On a partial read
   at the switch, restore the available tail without inventing line numbers. Automatic compaction keeps the covered
   dialogue since the previous boundary using the same filter as explicit restore. Count
   live requests too. Only below five user turns, fill to five with older excerpts (first
   200 user and 100 assistant characters). Reserve the host prefix, summary and live turns.
   Leave the smaller of 13,000 tokens or 10% of the effective threshold free. Only when needed
   omit whole messages with references, retaining the newest requests first. An oversized live
   tool result may be replaced by its original line. Both writers use [writer-input](scripts/lib/writer-input.js)
   and [the same instructions](scripts/super-compact-prompt.txt).
3. Only messages after the cutoff stay live, including tool results.

Both the mod and the shell restore use [the same claim](scripts/precompact-wait.js). The ready
marker becomes consumed before either receives its text. A claim at or before the latest boundary or beyond the transcript end
is rejected. Codex restores its native fallback and Claude Code without the mod restores the ledger.

The boundary is behind the last message known to be covered (`coveredLine`): one whose transcript row is not
found counts as not covered. It moves back only to the call of a tool result that
arrived behind it (`verbatimStart`).
With no prepared summary the last 5% stays live. Preserve the last complete summary
separately from the single-use result. Carry its body, queued requests and a lookup
for work since then into the continuation. The next writer receives the body and
the pointer, even if the host recorded no continuation. Never infer coverage from
conversation text or replay a range of old rows. A shell hook with limited space
saves the full summary before returning its location.
Explicit commands can still call `$.model.complete` with the user's instructions.
If rebuilding cannot shrink the context safely, return `next(e)` without a handled marker.
The background writer saves a complete JSONL offset. The switch reads the suffix or a
bounded recent window with no guessed line numbers. The local timing logs keep 32 entries.

- **Messages sent while the assistant works are attachments, which the engine leaves out of what it hands
  the mod.** It writes one again by itself only behind the first verbatim message. So a summary written at
  the compaction gets them in its request (`withQueued`), and one that stands between `coveredLine` and the
  first verbatim message is put back (`sentBeforeVerbatim`).
- **Never rebuild around core's result.** Core's summary is an engine message with a `handle`, so a
  `!m.handle` filter drops it and the summary comes out empty. Running core inside the mod fires
  the after-compact hook before the handled marker is written and can inject the restore twice.

- **The mod hides the client's stale "Running SessionStart hooks…" text.** With a replacing module the
  client sends `compact_end` before the SessionStart(compact) hooks and none after, so the spinner
  keeps that text until the turn ends. A `ui.render` hook on `Spinner` draws it as `message: null`
  (`STALE_HOOKS_LABEL`); only the drawing changes. Do not "fix" it from a hook's registration or
  output: the text is set before any hook is looked up. Drop the hook once the client sends
  `compact_end` after those hooks.
- **A prepared summary is used by the version that made it, and by no other**. The
  watcher stamps the plugin's version into the marker (`scripts/lib/plugin-version.js`). One of another
  version, or without a stamp, is neither used nor waited for, by the mod, `precompact-wait.js` and
  `restore-ledger.js` alike; the watcher makes it again at the arm point, at most twice before one
  compaction, or two versions on one session would replace each other's marker at every tool call. A
  compaction that comes first finds no prepared summary. A change of the plugin without a new version keeps
  the stamp. A ready result also needs the current preparation schema and a matching source.
- **A transcript in which no message is found counts as unreadable** (`readTranscript`): nothing is known
  to be covered then, and the whole conversation would come back beside its summary.
- **Include the original transcript guide once in every continuation.** The common
  `originalGuide` supplies the path or lookup, range and single-line read. When the module
  handled compaction the shell hook does not repeat it.
- **Sizes are counted with a measured estimate.** `estimateTokens` in `scripts/lib/compact-rules.js` is ~2.1
  ASCII chars per token and ~1.35 tokens per other char. The ledger has a separate restore budget.

The mod writes the handled marker `~/.claude/super-token-saver-data/.super-compact/<sid>.json` (the
after-compact hook consumes it if under 300 s old → pointer only) and persists each accepted
summary to `<session cache>/super-compact/<n>.md`, which the next session's `/s-continue` loads
(the latest one with text; section A carries the rest). Gates: `claude plugin test .` (module),
`node scripts/test-precompact-watch.js` (watch, prepare, claim, Codex), `node scripts/test-host-paths.js` (isolated environments), and the handled-marker and
path-③ checks in `scripts/test-restore-ledger.js`.

**Known limits of automatic compaction**

- A session given another session’s transcript may restore that other conversation.
- Rewriting a transcript in place can leave stale dialogue in the restore.
- An edited cache that still parses can present altered text as a complete summary.
- A damaged transcript row can cause a live message between intact rows to disappear at the switch.

Codex agent dispatches and incoming agent envelopes use ledger-only normalized records. They do
not become user turns in manual restoration or usage reports. Earlier Codex sessions are discovered
from original rollouts, including archives, with exact project identity and original activity times.
Normalized-file creation times must never determine session order. Old Codex ledgers are backed up
before rebuilding to recover previously skipped messages. A truncated source cannot replace an old
ledger. Both hosts read the same project handoff path. Gate: `node scripts/test-codex-restore-parity.js`.

The Codex compact command sets `additionalContextLimit: 0`: the plugin decides what comes back, so
the host must not replace its output with a shorter spill preview. Both compact commands allow
35 seconds for the 30-second restore subprocess and its fallback. A failed automatic restore retries
the automatic ledger command against the exact transcript, without switching to manual restoration.

- **`s-continue`, `s-compact` and `usage-view` are dual-host.** `usage-view --host codex` reuses
  `scripts/lib/codex-transcript.js` for discovery/normalization and `scripts/lib/codex-usage.js` for
  the token-delta/rate-limit math, then renders through the **same** `build-report.js` →
  `skills/usage-view/template.html` pipeline Claude Code uses — Codex sessions land in the same cache
  tree and CSV shape (tagged `host: "codex"` in `summary.json`), so no second discovery path or
  template exists. `build-report.js` gates the handful of genuinely host-specific spots — cost math
  (`ratesFor()`, all-zero for Codex so `model-pricing.json`'s Anthropic rates never touch a Codex
  token count), the rate-limit window length (`WINDOW_SECONDS`, dynamic per Codex's own
  `rate_limits.primary.window_minutes` instead of the fixed 5h `FIVE_HOURS_S`), and plan resolution
  (`CODEX_PLAN_INFO`). `setup-statusline` stays single-host.
- **`report-limit` is one report on two hosts.** Both report one row and one CSV per 5h window,
  rows assigned by `assignWindows`. `--host codex` (`scripts/lib/report-limit-codex.js`) adds what
  Codex states in `summary.rateLimitSamples`: each row's limit rise, and a second table of the limit
  windows as Codex reports them (never inferred). Everything else is shared:
  `scripts/lib/report-window.js` (window totals, the Discussion table, the per-window CSV files) and
  `scripts/lib/report-publish.js` (zip, gist, Discussion, JSON, versions). Do not give Codex its own
  rows, table or file layout. Accounts are numbered in the report, never hashed: it is public.
- **A reset coupon ends a window early; both /usage-view and /report-limit split there.** Claude
  Code: `buildGlobalTsMapper(..., { splitOverlaps: true })`. Codex: the lane's windows as recorded
  (`scripts/lib/codex-limit-windows.js`), never tiled back from the latest reset. Merging put two
  windows' usage under one 5h label.
- **A dual-host skill must not hardcode one host's plugin root.** Claude Code exports
  `CLAUDE_PLUGIN_ROOT`; Codex does not reliably export `CODEX_PLUGIN_ROOT`. Use
  `PLUGIN_ROOT="${CLAUDE_PLUGIN_ROOT:-${CODEX_PLUGIN_ROOT}}"`, falling back to the skill's own
  directory. A bare `${CLAUDE_PLUGIN_ROOT}` resolves to nothing under Codex and the command silently
  runs against `/scripts/...`.
- **Gate**: `python3 scripts/test_product_parity.py` — skills set, manifest name/version agreement,
  the plugin-root rule, and the four exact install commands in every `README-CODEX.*`.
- **Codex reports its own limit windows.** Use the duration in each [Codex event](docs/CODEX-PORT-BACKLOG.md#what-codex-actually-records).
- **Codex publication needs the marketplace repo too**: `.agents/plugins/marketplace.json` plus a
  vendored copy under `plugins/<name>/` (Codex installs `source: local`, unlike Claude Code's git URL).

## No Build System

No npm dependencies. No package.json, no npm install, no build step. Scripts run directly with Node.js. The only third-party code is two pure-JS image codecs (pngjs, jpeg-js) vendored verbatim under `scripts/lib/vendor/` — they use Node built-ins only (`zlib`), so the "no install step" property holds; attribution is in `THIRD-PARTY-NOTICES.md`. Test by invoking skills in Claude Code.

## Before Any Release

A version bump touches 27 files across two repos (23 README locales, CHANGELOG, plugin.json, and
`marketplace.json` in the separate marketplace repo). **Read `docs/CONVENTION.md` §3 before
bumping** — it lists every surface with verification commands. Missing one ships a version
mismatch that no test catches.

## Critical Rules

### Hooks are latency-sensitive
- `cache-expiry-check.sh` runs on every user prompt (10s timeout). Must stay fast.
- `UserPromptSubmit` also fires for prompts CC enqueues itself (`<task-notification>` from background agents, `<tick>`, `<local-command-stdout>`). `cache-expiry-check.sh` exempts any prompt starting with `<` + a letter, before the flag/timestamp logic. Blocking one strands a subagent report — the notification is consumed off the queue. Match by shape, never by a tag list.
- All hooks receive JSON via stdin, output JSON decision to stdout.
- Hook stderr goes to user; stdout is parsed by CC. Never mix them.

### preprocess.js and analyze-usage.js parse transcripts independently
Both parse JSONL independently. Use [transcript roots](scripts/lib/transcript-roots.js) for discovery. Check the active configuration first, then the default, extra roots and both vmux layouts. Keep explicit paths from hook events. The [emergency lookup](scripts/lib/transcript-lookup.sh) also works without Node.

### Pricing lives in model-pricing.json
All model rates (input, cacheCreate5m, cacheCreate1h, cacheRead, output, contextWindow) in `scripts/model-pricing.json`. A model whose price rises with the length of the prompt (Haiku 5.5, over 100,000 tokens) has its higher rates under `longPrompt`; a cost is worked out per request, never from added-up tokens. When a new model appears, add it there from the official price page (`_source`) with a line in `scripts/test-pricing.js` — `pricing.js` auto-resolves aliases and warns on unknown models via stderr.

### i18n
- Bash hooks: hardcoded `case` statements per locale (23 languages).
- JS dashboard: loads `locales/{xx}.json` via `resolveLocale()`.
- Charts/graphs/tables must remain LTR even for RTL locales (ar, he).
- Calendar tooltips are intentionally English-only.

### Plugin installation paths
- Source repo: this directory (editable).
- Plugin cache: `~/.claude/plugin-cache/super-token-saver/` (read-only, overwritten on `plugin install`). **Always edit source repo, never plugin cache.**
- Dev mode symlink may exist — check with `ls -la ~/.claude/plugin-cache/super-token-saver`.

### Skills execute via LLM instruction
Skills have no runtime code — `SKILL.md` files contain the full execution plan that Claude follows. The LLM is the runtime.

### /usage-view runs as background agent
`/usage-view` launches a background Agent (SubTask) so the user can keep working. The agent runs `analyze-usage.js` → `build-report.js` → opens browser. Agent prompt is in `skills/usage-view/agent-prompt-template.txt`.

### /s-continue extracts dialogue without summarization
Reads original rows or line-preserving normalized Codex rows — no summarization call, but the selected text uses context. Topic matching (`/s-continue : topic`) loads only relevant sessions to save context size. `--current-source` and the host session ID identify the transcript so `isCurrent` marks the running session rather than whichever transcript is newest.

## Key Constants

- Prompt cache TTL: 3600s (1 hour). Warning threshold: 3590s (10s buffer).
- SubTask cache: 5 min, $6.25/MTok write. Main session: 1 hour, $10/MTok write.
- Statusline turn idle timeout: 60s.
- Cache guard mode: `CC_TOKEN_SAVER_CACHE_GUARD` = `off` (default) | `warn` | `block`. Off by default because of Remote Control: a hook block is rendered locally and never reaches the remote client, so the guard behaved differently by seat; re-enable the default once Remote Control forwards hook messages. `warn` passes the prompt and attaches `additionalContext` so Claude's reply announces the expiry; it is the mode that works under Remote Control, where a hook block is a local `system/informational` message the remote client never receives (`bridge/bridgeMessaging.ts` `isEligibleBridgeMessage`).
- Gate flag (block mode only): `$TMPDIR/claude-cache-warn-{SESSION_ID}` (one-time block per idle period). Machine-injected prompts never touch it — the exemption runs first.

## File Relationships

```
skills/usage-view/SKILL.md
  → calls scripts/run-usage-view.js
    → calls scripts/analyze-usage.js (per-session JSONL → timeline.csv)
    → calls scripts/build-report.js  (timeline CSVs → HTML via template.html)

skills/s-continue/SKILL.md
  → calls scripts/list-sessions.js   (enumerate sessions, both sources)
    → calls scripts/lib/codex-transcript.js (Codex rollout → CC-shaped JSONL)
  → calls scripts/restore.js         (numbered dialogue and matching summaries → the restore)

scripts/lib/visible-limits.js        (the limits of every restore)
  → read by scripts/lib/visible-text.js ← preprocess.js, restore.js, restore-ledger.js, transcript-lines.js
  → imported by hooks/super-compact.ts

scripts/test_product_parity.py
  → gates the three manifests + Codex READMEs + the dual-host skill rules

scripts/test-session-project-map.js
  → gates build-report's session→project resolution (a session id can sit under many
    project dirs because statusline-logger writes ratelimit.csv per cwd; only the
    transcript's project has timeline.csv)

scripts/test-cross-session-dedup.js
  → gates build-report's counting rule: one requestId counts once across all sessions
    (resumed/forked sessions copy history with original requestIds), and rows before
    the analyzer's cutoff are out of the period

scripts/test-account-changes.js
scripts/test-transcript-roots.js
scripts/test-report-limit-range.js
scripts/test-report-limit-exclusions.js
scripts/test-workflow-agent-ids.js
  → gates summary.accountChanges: login account per session read only from the
    `session_context` attachment, stored as a 12-hex sha256 hash, one entry per change

scripts/test-report-limit-codex.js
  → gates /report-limit --host codex: reset jitter is one window, an early reset ends the window
    where the next starts, a 0% lane is left out, accounts split, --blocked = reached 100%

scripts/test-usage-view-early-reset.js
  → gates /usage-view windows after a reset coupon: Claude Code and Codex both end the window
    where the next starts

scripts/test-window-account.js
  → gates per-account 5h windows: an account's tab takes window boundaries from its own
    ratelimit rows only; another account's overlapping resets would merge them past 5 hours

scripts/test-list-sessions-nonint.js
  → gates list-sessions on both hosts: `claude -p` (entrypoint "sdk-cli") and `codex exec`
    (session_meta source "exec") runs are hidden unless current, stamped as the handoff writer, or explicitly requested with --all

hooks/cache-expiry-check.sh
  → reads CC transcript JSONL directly (last assistant timestamp)

scripts/statusline-logger.sh
  → registered by /setup-statusline into user's settings.json
```
