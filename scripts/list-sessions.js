#!/usr/bin/env node
/**
 * List JSONL transcript sessions, filtering to "main" sessions only.
 * A main session has at least 1 genuine user message (not subtask/meta).
 *
 * Usage: node list-sessions.js [transcripts-dir] [--limit N] [--offset N] [--exclude SESSION_ID]
 *                                [--source claude|codex|all] [--cwd PATH]
 *                                [--current-source claude|codex]
 *
 * Default: latest 10 main sessions, sorted by mtime descending.
 *
 * Search each host’s account roots. Normalize Codex sessions before analysis.
 * Each result carries `source` plus, for Codex, `originalPath`.
 */

const fs = require("fs");
const path = require("path");
const { SUMMARY_HEAD, queuedText, textBlocks, typedText, copyFilter } = require("./lib/visible-text.js");
const readline = require("readline");
const codex = require("./lib/codex-transcript");
const { projectFiles } = require("./lib/transcript-roots");
const { projectNameFromCwd } = require("./lib/cache-paths");

// Tags to strip before checking user message content.
// NOTE: <command-name> and <command-args> are intentionally NOT stripped —
// slash-command invocations without extra text (e.g. /continue, /clear) would
// otherwise collapse to empty strings and get filtered out as "not genuine",
// which broke current-session detection when the newest JSONL held only a
// /continue call. Keeping the raw tags preserves intent with minimal noise.
const STRIP_PATTERNS = [
  /<system-reminder>[\s\S]*?<\/system-reminder>/g,
  /<task-notification>[\s\S]*?<\/task-notification>/g,
  /<command-message>[\s\S]*?<\/command-message>/g,
  /<local-command-stdout>[\s\S]*?<\/local-command-stdout>/g,
  /<local-command-caveat>[\s\S]*?<\/local-command-caveat>/g,
  // Codex injects this to drive a goal forward. Like CC's <task-notification>,
  // the user never typed it — a turn that is only this strips to empty and so
  // is not counted as genuine, while preprocess still keeps the content.
  /<codex_internal_context[\s\S]*?<\/codex_internal_context>/g,
];

// Subtask message prefixes to exclude
const SUBTASK_PREFIXES = [
  "Read the preprocessed transcript",
  "Read the file /tmp/preprocessed",
  "Read the file /tmp/continue-",
  "CRITICAL: Respond with TEXT ONLY",
  "Write the word",
  // Spawned by the built-in /security-review and /code-review commands, which
  // run as separate headless sessions with their own JSONL. The user never
  // typed these — they're programmatic review prompts, not genuine turns.
  "Review this change for security vulnerabilities",
  "Review the following code changes",
  "You are reviewing a pull request",
];

function extractText(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((b) => b.type === "text" && b.text)
      .map((b) => b.text)
      .join("\n");
  }
  return "";
}

function stripTags(text) {
  let cleaned = text;
  for (const pat of STRIP_PATTERNS) {
    cleaned = cleaned.replace(pat, "");
  }
  return cleaned.trim();
}

function isGenuineUserMessage(text) {
  if (text.length === 0) return false;
  for (const prefix of SUBTASK_PREFIXES) {
    if (text.startsWith(prefix)) return false;
  }
  if (text.startsWith("[User ")) return false;
  // ESC-interrupt markers injected by CC as user messages — the user never
  // typed these. Covers both "[Request interrupted by user]" and
  // "[Request interrupted by user for tool use]". Left unfiltered, they leak
  // into firstMsg/lastMsg and mask the real last typed message.
  if (text.startsWith("[Request interrupted by user")) return false;
  return true;
}


function formatLocalTime(date) {
  const now = new Date();
  const hh = String(date.getHours()).padStart(2, "0");
  const mm = String(date.getMinutes()).padStart(2, "0");
  const isToday = date.toDateString() === now.toDateString();
  if (isToday) return `today ${hh}:${mm}`;
  const months = [
    "Jan",
    "Feb",
    "Mar",
    "Apr",
    "May",
    "Jun",
    "Jul",
    "Aug",
    "Sep",
    "Oct",
    "Nov",
    "Dec",
  ];
  return `${months[date.getMonth()]} ${date.getDate()} ${hh}:${mm}`;
}

// Bare slash commands to skip in firstMsg/lastMsg display.
// Matches both "/clear" and plugin-namespaced "/plugin:clear".
const DISPLAY_SKIP_COMMANDS = ["clear", "exit", "compact", "continue"];

function isBareCommand(text) {
  const stripped = text
    .replace(/<command-name>([\s\S]*?)<\/command-name>/g, "$1")
    .replace(/<command-args>[\s\S]*?<\/command-args>/g, "")
    .trim();
  // Extract the final segment after any ":" or "/" prefix
  const cmd = stripped.replace(/^\//, "").split(":").pop();
  return DISPLAY_SKIP_COMMANDS.includes(cmd);
}

// Clean command tags for display (firstMsg/lastMsg only)
function cleanForDisplay(text) {
  return text
    .replace(/<command-name>([\s\S]*?)<\/command-name>/g, "$1")
    .replace(/<command-args>[\s\S]*?<\/command-args>/g, "")
    .trim();
}

function truncateMsg(text, maxLen) {
  if (text.length <= maxLen) return text;
  return text.slice(0, maxLen) + "...";
}

async function analyzeSession(filePath, onMessage) {
  const stream = fs.createReadStream(filePath, { encoding: "utf-8" });
  const rl = readline.createInterface({ input: stream, crlfDelay: Infinity });

  const genuineMessages = [];
  let firstActiveTimestamp = null;
  let lastUserTimestamp = null;
  // Non-interactive `claude -p` runs stamp every row with entrypoint
  // "sdk-cli"; a human-opened session stamps "cli". Captured from the FIRST
  // row that carries the field at all (it rides on "attachment" rows, not
  // "user" rows, so this must run before the user-type filter below).
  let entrypoint = null;
  let sessionId;
  let lineNumber = 0;
  const contextLossEvents = { compactManual: false, compactAuto: false };
  const eventLines = [];
  const spans = [];
  let span;
  const copied = copyFilter();
  let result, boundaryAt;

  for await (const line of rl) {
    lineNumber++;
    const trimmed = line.trim();
    if (!trimmed) continue;

    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue;
    }

    if (!obj || obj.isSidechain) continue;
    if (obj.sessionId) sessionId = obj.sessionId;
    if (entrypoint === null && typeof obj.entrypoint === "string") entrypoint = obj.entrypoint;
    if (copied(obj, lineNumber)) continue;
    obj = copied.record;
    const body = obj.message?.content;
    const queued = queuedText(obj, lineNumber);
    const summary = obj.isCompactSummary || obj.message?.isCompactSummary ||
      (obj.type === "user" && textBlocks(body).trimStart().startsWith(SUMMARY_HEAD));
    // A command can be cancelled. Require an actual boundary or a summary.
    if ((obj.type === "system" && obj.subtype === "compact_boundary") ||
        summary) {
      contextLossEvents[obj.compactMetadata?.trigger === "manual" ? "compactManual" : "compactAuto"] = true;
      eventLines.push(lineNumber);
      // Codex can emit compacted and context_compacted for one switch.
      const value = summary ? textBlocks(body) : obj.summary;
      if (span || value) result = value ? { line: lineNumber, text: value } : undefined;
      boundaryAt = obj.timestamp ?? boundaryAt;
      if (span) { span.closed = true; span.closedAt = obj.timestamp; }
      if (onMessage && result && spans.length) spans.at(-1).endResult = result;
      span = null;
    } else {
      const request = typedText(obj, lineNumber);
      const reply = obj.type === "assistant" && !obj.isMeta && !obj.isApiErrorMessage &&
        obj.error !== "rate_limit" && textBlocks(body).trim();
      if (!request && !reply) continue;
      if (!span) {
        span = { number: spans.length + 1, first: lineNumber, start: obj.timestamp, closed: false };
        if (onMessage) Object.assign(span, { result, boundaryAt });
        spans.push(span);
      }
      span.last = lineNumber;
      span.end = obj.timestamp;
      onMessage?.({ line: lineNumber, ts: obj.timestamp, span, user: !!request, queued: !!queued, text: request || reply });
    }

    if (obj.type !== "user" && !queued) continue;

    const content = queued || obj.message?.content || obj.content;
    const raw = extractText(content);

    if (obj.timestamp) {
      lastUserTimestamp = obj.timestamp;
    }

    if (obj.isMeta === true) continue;

    const stripped = stripTags(raw);

    if (isGenuineUserMessage(stripped)) {
      if (firstActiveTimestamp === null && obj.timestamp) {
        firstActiveTimestamp = obj.timestamp;
      }
      genuineMessages.push(stripped);
    }
  }

  return {
    sessionId, contextLossEvents, eventLines, spans, trailingResult: !span && result,
    genuineMessages,
    firstActiveTimestamp,
    lastUserTimestamp,
    nonInteractive: entrypoint === "sdk-cli",
  };
}

function parseArgs(argv) {
  const args = argv.slice(2);
  let dir = null;
  let hash;
  let limit = 10;
  let offset = 0;
  let exclude = null;
  let all = false;
  let source = "claude";
  let cwd = process.cwd();
  let currentSource = null;

  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--project-hash" && i + 1 < args.length) {
      hash = args[++i];
    } else if (args[i] === "--limit" && i + 1 < args.length) {
      limit = parseInt(args[i + 1], 10) || 10;
      i++;
    } else if (args[i] === "--offset" && i + 1 < args.length) {
      offset = parseInt(args[i + 1], 10) || 0;
      i++;
    } else if (args[i] === "--exclude" && i + 1 < args.length) {
      exclude = args[i + 1];
      i++;
    } else if (args[i] === "--source" && i + 1 < args.length) {
      source = args[i + 1];
      i++;
    } else if (args[i] === "--cwd" && i + 1 < args.length) {
      cwd = args[i + 1];
      i++;
    } else if (args[i] === "--current-source" && i + 1 < args.length) {
      currentSource = args[i + 1];
      i++;
    } else if (args[i] === "--all") {
      all = true;
    } else if (!args[i].startsWith("--")) {
      dir = args[i];
    }
  }

  return { dir, hash, limit, offset, exclude, all, source, cwd, currentSource };
}

async function main() {
  const { dir, hash, limit, offset, exclude, all, source, cwd, currentSource } = parseArgs(process.argv);

  const previous = process.argv.includes("--previous");
  const wantClaude = source === "claude" || source === "all";
  const wantCodex = source === "codex" || source === "all";

  const project = hash ?? (dir ? path.basename(dir) : projectNameFromCwd(cwd));
  if (!project || project === "." || project === ".." || path.basename(project) !== project)
    throw new Error("Invalid project folder");

  const writer = require("./lib/handoff").handoffWriter(project);
  const hostId = currentSource === "claude" ? process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID
    : currentSource === "codex" ? process.env.CODEX_THREAD_ID : undefined;
  const entries = [];

  if (wantClaude) {
    for (const [name, file] of projectFiles(project, dir)) {
      const { mtime, size } = fs.statSync(file);
      entries.push({ name, path: file, mtime, size, source: "claude" });
    }
  }

  if (wantCodex) {
    for (const session of codex.listCodexSessions(previous ? null : cwd)) {
      if (previous && projectNameFromCwd(session.cwd || "") !== project) continue;
      entries.push({
        session,
        name: `${session.sessionId}.jsonl`,
        path: session.path,
        // Report the ORIGINAL's mtime and size. The normalized copy is an
        // artifact of this tool; the user is choosing between real sessions.
        mtime: session.mtime,
        size: session.size,
        source: "codex",
        originalPath: session.path,
        startedIso: session.started,
        // `codex exec` / SDK runs stamp session_meta.payload.source === "exec",
        // the same non-interactive signal `entrypoint: "sdk-cli"` is for
        // Claude Code — see codex-transcript.js readSessionMeta().
        nonInteractive: session.nonInteractive === true,
      });
    }
  }

  entries.sort((a, b) => b.mtime - a.mtime);

  // Collect all main sessions first
  const mainSessions = [];

  for (const entry of entries) {
    const id = path.basename(entry.name, ".jsonl");

    // Filter out excluded session
    if (exclude && id === exclude) continue;
    if (previous && entry.nonInteractive && id !== writer) continue;
    if (entry.session) {
      try {
        entry.path = codex.normalizeCodexTranscript(entry.session.path, entry.session);
      } catch (err) {
        throw new Error(`failed to normalize Codex session ${id}: ${err.message}`);
      }
    }

    const {
      sessionId, contextLossEvents, eventLines, spans,
      genuineMessages,
      firstActiveTimestamp,
      lastUserTimestamp,
      nonInteractive: claudeNonInteractive,
    } = await analyzeSession(entry.path);
    const isMain = genuineMessages.length >= 1;
    // Claude: from the JSONL's own entrypoint field. Codex: from session_meta,
    // already resolved onto the entry when it was pushed above.
    const nonInteractive = entry.source === "codex" ? entry.nonInteractive === true : claudeNonInteractive;

    const isCurrent = !!hostId && entry.source === currentSource && hostId === id &&
      (entry.source === "codex" || !sessionId || sessionId === id);
    if (!all && !isMain && !isCurrent) continue;

    if (previous) {
      if (nonInteractive && id !== writer) continue;
      process.stdout.write(JSON.stringify({ id, mtime: +entry.mtime, path: entry.originalPath || entry.path, source: entry.source }));
      return;
    }
    let firstActive = null;
    if (firstActiveTimestamp) {
      firstActive = formatLocalTime(new Date(firstActiveTimestamp));
    }

    const hasContextLoss = eventLines.length > 0;
    const lastContextLossLine = eventLines.at(-1) ?? null;

    const now = Date.now();
    const lastMsgAgeSeconds = lastUserTimestamp
      ? Math.max(0, Math.floor((now - new Date(lastUserTimestamp).getTime()) / 1000))
      : null;

    mainSessions.push({
      id,
      source: entry.source,
      path: entry.path,
      ...(entry.originalPath ? { originalPath: entry.originalPath } : {}),
      firstActive,
      lastActive: formatLocalTime(entry.mtime),
      size: entry.size,
      firstMsg: truncateMsg(cleanForDisplay(genuineMessages.find((m) => !isBareCommand(m)) || genuineMessages[0] || ""), 100),
      lastMsg: truncateMsg(cleanForDisplay([...genuineMessages].reverse().find((m) => !isBareCommand(m)) || genuineMessages[genuineMessages.length - 1] || ""), 100),
      userMsgCount: genuineMessages.length,
      isMain,
      isCurrent,
      nonInteractive,
      hasContextLoss,
      spans,
      contextLossEvents,
      lastContextLossLine,
      eventLines,
      lastMsgTimestamp: lastUserTimestamp,
      lastMsgAgeSeconds,
    });
  }

  // Keep the actual host transcript in the first page even when another
  // session wrote more recently. Never elect a replacement by timestamp.
  mainSessions.sort((a, b) => Number(b.isCurrent) - Number(a.isCurrent));

  // Preserve explicit handoffs across headless launches. Other jobs are diagnostic only.
  const visible = mainSessions.filter(s => all || s.isCurrent || !s.nonInteractive || s.id === writer);

  // Apply offset, then limit
  const results = visible.slice(offset, offset + limit);

  process.stdout.write(JSON.stringify(results, null, 2) + "\n");
}

module.exports = { analyzeSession };
if (require.main === module) main().catch((err) => {
  process.stderr.write(`Error: ${err.message}\n`);
  process.exit(1);
});
