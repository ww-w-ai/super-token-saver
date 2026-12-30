#!/usr/bin/env node
/**
 * test-precompact-watch.js — gate for scripts/precompact-watch.js and scripts/precompact-prepare.js,
 * the hook that starts the super-compact summary at the first crossing of the arm point.
 *
 * Pins: the threshold matches Claude Code's formula (window from env / settings / model, minus
 * min(max output, 20,000), minus 13,000, the pct override); the context size matches
 * tokenCountWithEstimation (usage incl. output, anchored at the first split of the last response,
 * chars/4 for later rows, non-API rows 0, sidechain and synthetic rows skipped); a last line larger
 * than the first tail window still measures the same as a full parse; a PostToolUse result not yet
 * in the transcript is added once; 8 hooks crossing at the same moment start exactly one
 * preparation; a held marker is not re-armed until the context falls under half the threshold; a
 * failed preparation is retried up to 3 attempts; the fork and subagents never arm; the preparer
 * forks with --resume <sid> --fork-session --max-turns 1 and writes ready / failed; a marker of another
 * version of the plugin is made again at the arm point and never waited for.
 *
 * Usage: node scripts/test-precompact-watch.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");

const W = require("./precompact-watch.js");
// Synthetic sessions never inherit the test runner's Codex command line.
const P = require("./precompact-prepare.js");
const { version } = require("../.claude-plugin/plugin.json");
const WATCH = path.join(__dirname, "precompact-watch.js");
const PREPARE = path.join(__dirname, "precompact-prepare.js");

let failures = 0;
function check(name, cond, detail) {
  if (!cond) failures++;
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond || !detail ? "" : `\n       ${detail}`}`);
}

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), "sts-precompact-"));
const HOME = path.join(ROOT, "home");
const CWD = path.join(ROOT, "proj");
fs.mkdirSync(path.join(HOME, ".claude"), { recursive: true });
fs.mkdirSync(CWD, { recursive: true });
fs.writeFileSync(path.join(HOME, ".claude", "settings.json"), JSON.stringify({ autoCompactWindow: 550000 }));

// ── threshold ──
const th = (env, settings, model) => W.autoCompactThreshold({ env, settings, model }).threshold;
check("settings 550,000 → 550,000 − 20,000 − 13,000", th({}, { autoCompactWindow: 550000 }) === 517000);
check("env window beats settings", th({ CLAUDE_CODE_AUTO_COMPACT_WINDOW: "300000" }, { autoCompactWindow: 550000 }) === 267000);
check("pct override takes the lower value", th({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "80" }, { autoCompactWindow: 550000 }) === 424000);
check("pct override never raises past the buffer", th({ CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "100" }, { autoCompactWindow: 550000 }) === 517000);
check("auto with an unknown model → 200,000 window", th({}, {}) === 167000);
check("auto with a [1m] model → 1,000,000 window", th({}, { model: "opus[1m]" }) === 967000);
check("configured window capped by a known model window", th({}, { autoCompactWindow: 1200000, model: "opus[1m]" }) === 967000);
check("byModel picks the matching key", th({}, { autoCompactWindow: { default: 400000, byModel: { opus: 600000 } } }, "claude-opus-5-5") === 567000);
check("small max output shrinks the reserve", th({ CLAUDE_CODE_MAX_OUTPUT_TOKENS: "8000" }, { autoCompactWindow: 550000 }) === 529000);

// ── context size ──
const usage = (input, read, write, out) => ({ input_tokens: input, cache_read_input_tokens: read, cache_creation_input_tokens: write, output_tokens: out });
const asst = (id, content, u) => ({ type: "assistant", message: { id, model: "claude-opus-5-5", role: "assistant", content, ...(u && { usage: u }) } });
const user = (content) => ({ type: "user", message: { role: "user", content } });
const toolResult = (id, text) => user([{ type: "tool_result", tool_use_id: id, content: text }]);
/** A picture as the hook and the transcript hold it: a million characters and more, which the model does not pay by length. */
const BASE64 = "A".repeat(3_700_000);
const isOnePicture = (tokens) => tokens >= 2000 && tokens < 2100;

{
  const rows = [
    user("hello"),
    asst("m1", [{ type: "text", text: "x" }], usage(10, 1000, 100, 50)),
    asst("m2", [{ type: "tool_use", id: "t1", name: "Bash", input: { command: "ls" } }], usage(5, 2000, 0, 7)),
    toolResult("t1", "a".repeat(400)),
    asst("m2", [{ type: "tool_use", id: "t2", name: "Read", input: { file: "f" } }], usage(5, 2000, 0, 30)),
    toolResult("t2", "b".repeat(800)),
    { type: "system", subtype: "informational", content: "z".repeat(4000) },
    { type: "progress", data: "p".repeat(4000) },
  ];
  const got = W.contextTokens(rows, true);
  const toolUse2 = Math.round(("Read" + JSON.stringify({ file: "f" })).length / 4);
  const expected = 5 + 2000 + 0 + 30 + 100 + toolUse2 + 200;
  check("anchors at the first split of the last response; output counted; non-API rows 0", got.tokens === expected, `got ${got.tokens}, expected ${expected}`);
  const withSide = [...rows, { ...asst("s1", [], usage(1, 999999, 0, 0)), isSidechain: true }, asst("syn", [], { ...usage(1, 999999, 0, 0) })];
  withSide[withSide.length - 1].message.model = "<synthetic>";
  const side = W.contextTokens(withSide, true).tokens;
  check("sidechain and synthetic usage rows are not anchors", side === expected + 0, `got ${side}`);
  check("an incomplete window that cannot see the anchor's start asks to widen", W.contextTokens(rows.slice(4), false) === undefined);

  const att = (a) => ({ type: "attachment", attachment: a });
  const base = [asst("m9", [], usage(0, 1000, 0, 0))];
  const after = (a) => W.contextTokens([...base, att(a)], true).tokens - 1000;
  check("PostToolUse hook_success sends nothing", after({ type: "hook_success", hookEvent: "PostToolUse", hookName: "PostToolUse:Bash", content: "x".repeat(4000) }) === 0);
  check("SessionStart hook_success is counted", after({ type: "hook_success", hookEvent: "SessionStart", hookName: "SessionStart:startup", content: "x".repeat(4000) }) > 1000);
  check("empty hook_success sends nothing", after({ type: "hook_success", hookEvent: "UserPromptSubmit", hookName: "UserPromptSubmit", content: "" }) === 0);
  check("already_read_file sends nothing", after({ type: "already_read_file", filename: "f", content: "x".repeat(4000) }) === 0);
  const queued = after({ type: "queued_command", prompt: [{ type: "text", text: "look" }, { type: "image", source: { type: "base64", media_type: "image/png", data: BASE64 } }] });
  check("a picture the person sends while Claude works counts by its flat price", isOnePicture(queued), String(queued));
  const named = after({ type: "file", filename: "a.png", content: { type: "image", file: { base64: BASE64, type: "image/png", originalSize: 2_775_000 } } });
  check("a picture named with @ counts by its flat price", isOnePicture(named), String(named));
}

// ── tail window ──
{
  const file = path.join(ROOT, "big.jsonl");
  const rows = [user("start"), asst("m1", [{ type: "tool_use", id: "t9", name: "Bash", input: {} }], usage(1, 300000, 0, 20)), toolResult("t9", "q".repeat(300 * 1024))];
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const measured = W.measureTranscript(file);
  const full = W.contextTokens(rows, true);
  check("a last line larger than the first tail window measures like a full parse", measured.tokens === full.tokens, `tail ${measured.tokens} vs full ${full.tokens}`);
}

// ── pending tool result ──
{
  const input = { hook_event_name: "PostToolUse", tool_use_id: "t5", tool_response: "r".repeat(400) };
  check("unwritten tool result is added", W.pendingToolTokens(input, []) === 100);
  check("written tool result is not added twice", W.pendingToolTokens(input, [toolResult("t5", "x")]) === 0);
  check("Stop adds nothing", W.pendingToolTokens({ hook_event_name: "Stop" }, []) === 0);
  // The shapes that hold base64: FileReadOutput and BashOutput of the Agent SDK's sdk-tools.d.ts, a notebook's cell, blocks over MCP.
  const pending = (tool_response) => W.pendingToolTokens({ ...input, tool_response }, []);
  const picture = { type: "image", source: { type: "base64", media_type: "image/png", data: BASE64 } };
  for (const [name, response] of [
    ["Read of a picture", { type: "image", file: { base64: BASE64, type: "image/png", originalSize: 2_775_000 } }],
    ["Read of a PDF", { type: "pdf", file: { filePath: "/a.pdf", base64: BASE64, originalSize: 2_775_000 } }],
    ["Read of a notebook with a plot", { type: "notebook", file: { filePath: "/a.ipynb", cells: [{ cellType: "code", source: "plot()", outputs: [{ output_type: "display_data", image: { image_data: BASE64, media_type: "image/png" } }] }] } }],
    ["Bash that prints a picture", { stdout: `data:image/png;base64,${BASE64}`, stderr: "", interrupted: false, isImage: true }],
    ["a picture over MCP, Claude's block", [{ type: "text", text: "done" }, picture]],
    ["a picture over MCP, the protocol's block", { content: [{ type: "image", data: BASE64, mimeType: "image/png" }] }],
  ]) check(`${name} counts by its flat price`, isOnePicture(pending(response)), String(pending(response)));
  const two = pending([picture, picture]);
  check("two pictures count twice", two >= 4000 && two < 4100, String(two));
  const plain = { stdout: "x".repeat(4000), stderr: "", interrupted: false, isImage: false };
  check("a result without a picture counts by its JSON", pending(plain) === Math.round(JSON.stringify(plain).length / 4), String(pending(plain)));
}

// ── decide ──
const SID = "11111111-2222-3333-4444-555555555555";
const TRANSCRIPT = path.join(ROOT, "t.jsonl");
const THRESHOLD = 517000;
function writeTranscript(contextTokens) {
  fs.writeFileSync(TRANSCRIPT, [user("go"), asst("mx", [{ type: "text", text: "" }], usage(0, contextTokens, 0, 0))].map((r) => JSON.stringify(r)).join("\n") + "\n");
}
const marker = W.markerPath(HOME, SID);
fs.mkdirSync(path.dirname(marker), { recursive: true });
const stopInput = { hook_event_name: "Stop", session_id: SID, transcript_path: TRANSCRIPT, cwd: CWD };
let launches = 0;
const decide = (extra = {}, env = {}) => W.decide({ input: { ...stopInput, ...extra }, env, home: HOME, now: Date.now(), launch: () => launches++ });

for (const [P, start] of [[367000, 330300], [300000, 270000], [167000, 137000], [40000, 20000], [undefined, Infinity], [0, Infinity]]) {
  check(`a threshold of ${P} starts the preparation at ${start}`, W.armPoint(P) === start, String(W.armPoint(P)));
}
writeTranscript(100000);
const onPicture = decide({ hook_event_name: "PostToolUse", tool_use_id: "t5", tool_response: { type: "image", file: { base64: BASE64, type: "image/png", originalSize: 2_775_000 } } });
check("a picture just read does not start the preparation at 100,000 tokens", onPicture === "below" && !fs.existsSync(marker) && launches === 0, `${onPicture}, launches ${launches}`);
writeTranscript(Math.floor(0.9 * THRESHOLD) - 1);
check("one token under 90% stays below", decide() === "below" && !fs.existsSync(marker) && launches === 0);
writeTranscript(Math.ceil(0.9 * THRESHOLD));
check("reaching 90% arms and launches once", decide() === "armed" && launches === 1 && JSON.parse(fs.readFileSync(marker, "utf8")).status === "running");
check("a later call is held", decide() === "held" && launches === 1);
check("the fork never arms", decide({}, { SUPER_COMPACT_FORK: "1" }) === "skip:fork");
check("a subagent hook never arms", decide({ agent_id: "a1" }) === "skip:subagent");

fs.writeFileSync(marker, JSON.stringify({ version, status: "ready", attempts: 1, armedAt: Date.now() }));
writeTranscript(Math.floor(0.7 * THRESHOLD));
check("between half and 90% a ready marker is kept", decide() === "below" && fs.existsSync(marker));
writeTranscript(Math.floor(0.3 * THRESHOLD));
fs.appendFileSync(stopInput.transcript_path, JSON.stringify({ type: "system", subtype: "compact_boundary", timestamp: new Date().toISOString(), compactMetadata: { trigger: "manual" } }) + "\n");
check("a compaction newer than the marker clears it", decide() === "rearmed" && !fs.existsSync(marker));
fs.writeFileSync(marker, JSON.stringify({ status: "consumed" }));
writeTranscript(Math.floor(0.7 * THRESHOLD));
check("a marker a compaction used clears however much came back", decide() === "rearmed" && !fs.existsSync(marker));
writeTranscript(Math.ceil(0.96 * THRESHOLD));
check("the next crossing arms again", decide() === "armed" && launches === 2);

fs.writeFileSync(marker, JSON.stringify({ version, status: "failed", attempts: 1, armedAt: Date.now() }));
check("a failed preparation is retried", decide() === "retried" && launches === 3 && JSON.parse(fs.readFileSync(marker, "utf8")).attempts === 2);
fs.writeFileSync(marker, JSON.stringify({ version, status: "failed", attempts: 2, armedAt: 5, durationMs: 7, reason: "second", failures: [{ reason: "first" }] }));
decide();
check("the reasons of the failed attempts are kept", JSON.stringify(JSON.parse(fs.readFileSync(marker, "utf8")).failures) === JSON.stringify([{ reason: "first" }, { reason: "second", armedAt: 5, durationMs: 7 }]));
launches--;
fs.writeFileSync(marker, JSON.stringify({ version, status: "failed", attempts: 3, armedAt: Date.now() }));
check("no retry after 3 attempts", decide() === "held" && launches === 3);
fs.writeFileSync(marker, JSON.stringify({ version, status: "failed", attempts: 1, armedAt: Date.now(), retry: false }));
check("a failure marked retry:false is not retried", decide() === "held" && launches === 3);
fs.writeFileSync(marker, JSON.stringify({ version, status: "running", attempts: 1, armedAt: Date.now() - 16 * 60_000 }));
check("a running marker older than 15 minutes is retried", decide() === "retried" && launches === 4);
fs.writeFileSync(marker, JSON.stringify({ version, status: "running", attempts: 1, armedAt: Date.now(), pid: Number(spawnSync(process.execPath, ["-p", "process.pid"], { encoding: "utf8" }).stdout) }));
check("a running marker whose process is gone is retried at once", decide() === "retried" && launches === 5);
launches = 4;

// ── a marker another version of the plugin left, or one from before the stamp ──
{
  const sid = "88888888-2222-3333-4444-555555555555";
  const file = path.join(ROOT, "version.jsonl");
  const own = W.markerPath(HOME, sid);
  const read = () => JSON.parse(fs.readFileSync(own, "utf8"));
  const started = [];
  const at = (tokens) => {
    fs.writeFileSync(file, [user("go"), asst("mv", [{ type: "text", text: "" }], usage(0, tokens, 0, 0))].map((r) => JSON.stringify(r)).join("\n") + "\n");
    return W.decide({ input: { ...stopInput, session_id: sid, transcript_path: file }, env: {}, home: HOME, now: Date.now(), launch: (a) => started.push(a) });
  };
  const start = Math.ceil(0.9 * THRESHOLD);
  const left = { "one from before the stamp": undefined, "an older version": "3.9.7", "a newer version": "99.0.0" };
  for (const [name, stamp] of Object.entries(left)) {
    for (const marker of [
      { status: "ready", summary: "OLD", coveredLine: 1 },
      { status: "running", pid: process.pid },
      { status: "failed", attempts: 3, failures: [{ reason: "x" }] },
      { status: "failed", attempts: 1, retry: false },
    ]) {
      fs.writeFileSync(own, JSON.stringify({ version: stamp, attempts: 1, armedAt: Date.now(), transcript: file, ...marker }));
      started.length = 0;
      const early = at(start - 10_000);
      check(`${name}, ${marker.status}: nothing starts before the start point`, early === "below" && started.length === 0, early);
      const now = at(start);
      const m = read();
      check(`${name}, ${marker.status}: made again at the start point, once, with a count of its own`,
        now === "armed" && started.length === 1 && m.status === "running" && m.version === version && m.attempts === 1 && m.summary === undefined && at(start) === "held" && started.length === 1,
        `${now} ${JSON.stringify(m)}`);
    }
  }
  // The preparation of the old version goes on beside the new one; what it writes in the end must not stand.
  fs.writeFileSync(own, JSON.stringify({ version: "3.9.7", status: "ready", summary: "LATE", armedAt: Date.now(), transcript: file }));
  check("a late summary of the old version is made again", at(start) === "armed" && read().summary === undefined);
  // Two versions working on one session at the same time would replace each other's marker at every tool call.
  fs.rmSync(own);
  at(start);
  started.length = 0;
  for (let i = 0; i < 10; i++) {
    fs.writeFileSync(own, JSON.stringify({ ...read(), version: "99.0.0" }));
    at(start);
  }
  check("two versions at work on one session stop replacing each other's marker", started.length === W.MAX_ATTEMPTS, `${started.length} started`);
}

// ── the engine's own threshold, written by the module ──
{
  const sid = "77777777-2222-3333-4444-555555555555";
  const file = path.join(ROOT, "engine.jsonl");
  const run = (tokens, env = {}) => {
    fs.writeFileSync(file, [user("go"), asst(`m-${tokens}`, [{ type: "text", text: "" }], usage(0, tokens, 0, 0))].map((r) => JSON.stringify(r)).join("\n") + "\n");
    fs.rmSync(W.markerPath(HOME, sid), { force: true });
    return W.decide({ input: { ...stopInput, session_id: sid, transcript_path: file }, env, home: HOME, now: Date.now(), launch: () => {} });
  };
  check("without the engine's figure the settings decide", run(331000) === "below");
  fs.writeFileSync(W.enginePath(HOME, sid), JSON.stringify({ threshold: 367000 }));
  check("the engine's figure decides when the module wrote it", run(330000) === "below" && run(331000) === "armed" && JSON.parse(fs.readFileSync(W.markerPath(HOME, sid), "utf8")).thresholdSource === "engine");
  check("a percent override under the engine's figure decides", run(200000, { CLAUDE_AUTOCOMPACT_PCT_OVERRIDE: "40" }) === "armed");
  const account = path.join(ROOT, "account");
  fs.mkdirSync(account, { recursive: true });
  fs.writeFileSync(path.join(account, "settings.json"), JSON.stringify({ autoCompactWindow: 300000 }));
  fs.rmSync(W.enginePath(HOME, sid));
  check("the settings are those of CLAUDE_CONFIG_DIR", run(241000, { CLAUDE_CONFIG_DIR: account }) === "armed" && run(241000) === "below");
  fs.writeFileSync(path.join(account, ".claude.json"), JSON.stringify({ autoCompactEnabled: false }));
  check("auto-compact switched off there is off", run(241000, { CLAUDE_CONFIG_DIR: account }) === "skip:auto-compact-off");
  fs.writeFileSync(W.enginePath(HOME, sid), JSON.stringify({ threshold: 367000 }));
  const big = (rows) => {
    fs.writeFileSync(file, [user("go"), ...rows, asst("m-big", [{ type: "text", text: "" }], usage(0, 340000, 0, 0))].map((r) => JSON.stringify(r)).join("\n") + "\n");
    return W.decide({ input: { ...stopInput, session_id: sid, transcript_path: file }, env: {}, home: HOME, now: Date.now(), launch: () => {} });
  };
  fs.writeFileSync(W.markerPath(HOME, sid), JSON.stringify({ status: "consumed", consumedAt: Date.now() }));
  check("a used marker never holds the next summary back, however full the context is", big([]) === "armed");
  fs.writeFileSync(W.markerPath(HOME, sid), JSON.stringify({ version, status: "ready", armedAt: 5, transcript: file }));
  check("a summary older than the last compaction is not kept", big([{ type: "system", subtype: "compact_boundary", timestamp: new Date().toISOString(), compactMetadata: {} }]) === "armed");
  fs.writeFileSync(W.markerPath(HOME, sid), JSON.stringify({ version, status: "ready", armedAt: Date.now() + 9e5, transcript: "/elsewhere/projects/p/s.jsonl" }));
  check("a summary made from another environment's transcript is not kept", big([]) === "armed");
  check("the transcript the hook named is recorded for the line lookup", JSON.parse(fs.readFileSync(W.seenPath(HOME, sid), "utf8")).transcript === file);
}

fs.writeFileSync(marker, JSON.stringify({ version, status: "running", attempts: 1, armedAt: Date.now() }));
writeTranscript(Math.floor(0.3 * THRESHOLD));
check("a running marker is never cleared", decide() === "below" && fs.existsSync(marker));

// ── the compaction point moves within a session: the summary made for the old point does not stand for the new one ──
{
  const at = (sid, tokens, engine) => {
    const file = path.join(ROOT, `${sid}.jsonl`);
    fs.writeFileSync(file, [user("go"), asst("m1", [{ type: "text", text: "x" }], usage(tokens, 0, 0, 0))].map((r) => JSON.stringify(r)).join("\n") + "\n");
    if (engine) fs.writeFileSync(W.enginePath(HOME, sid), JSON.stringify({ threshold: engine }));
    return W.decide({ input: { ...stopInput, session_id: sid, transcript_path: file }, env: {}, home: HOME, now: Date.now(), launch: () => {} });
  };
  const ready = (sid) => {
    const file = W.markerPath(HOME, sid);
    fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, "utf8")), status: "ready", summary: "S", coveredLine: 2 }));
  };
  const first = at("s-raised", 340000, 367000);
  ready("s-raised");
  at("s-raised", 345000, 967000);
  check("window raised 400K to 1M: the summary of 340,000 is made again before 967,000", first === "armed" && at("s-raised", 900000, 967000) === "armed");

  const settings = path.join(HOME, ".claude", "settings.json");
  const kept = fs.existsSync(settings) ? fs.readFileSync(settings) : undefined;
  fs.rmSync(settings, { force: true });
  const guessed = at("s-guess", 140000);
  ready("s-guess");
  at("s-guess", 300000);
  check("1M window nobody named, no module: the summary made for the guessed 167,000 is made again before 967,000", guessed === "armed" && at("s-guess", 900000) === "armed");

  // A 200K session nobody named compacts at 167,000; a 1M session of the same model and folder has the engine's figure.
  const observed = () => JSON.parse(fs.readFileSync(W.observedPath(HOME), "utf8"));
  const before = fs.existsSync(W.observedPath(HOME)) ? fs.readFileSync(W.observedPath(HOME)) : "{}";
  const learned = path.join(ROOT, "s-learn.jsonl");
  const call = (rows, now) => {
    fs.writeFileSync(learned, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
    return W.decide({ input: { ...stopInput, session_id: "s-learn", transcript_path: learned }, env: {}, home: HOME, now, launch: () => {} });
  };
  const start = [user("go"), asst("m1", [{ type: "text", text: "x" }], usage(100000, 0, 0, 0))];
  call(start, Date.parse("2026-10-30T10:00:00Z"));
  call([...start, { type: "system", subtype: "compact_boundary", timestamp: "2026-10-30T10:01:00Z", compactMetadata: { trigger: "auto", preTokens: 167000 } }, asst("m2", [{ type: "text", text: "x" }], usage(50000, 0, 0, 0))], Date.parse("2026-10-30T10:02:00Z"));
  check("a point learned against a guess never caps the figure of the engine", observed()["|claude-opus-5-5"]?.preTokens === 167000 && at("s-1m", 200000, 967000) === "below" && at("s-1m", 900000, 967000) === "armed", JSON.stringify(observed()));
  fs.writeFileSync(W.observedPath(HOME), before);
  if (kept) fs.writeFileSync(settings, kept);
}

// ── observed thresholds: an auto-compaction under the computed threshold caps it per model ──
{
  let clock = Date.parse("2026-10-30T10:00:00.000Z");
  const sid = "99999999-2222-3333-4444-555555555555";
  const file = path.join(ROOT, "obs.jsonl");
  const obsMarker = W.markerPath(HOME, sid);
  const write = (tokens, boundary) => fs.writeFileSync(file, [
    user("go"),
    ...(boundary ? [{ type: "system", subtype: "compact_boundary", timestamp: new Date(clock + 500).toISOString(), compactMetadata: boundary }] : []),
    asst("m-" + tokens, [{ type: "text", text: "" }], usage(0, tokens, 0, 0)),
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  const run = () => W.decide({ input: { ...stopInput, session_id: sid, transcript_path: file }, env: {}, home: HOME, now: (clock += 1000), launch: () => launches++ });
  const observed = () => (JSON.parse(fs.readFileSync(W.observedPath(HOME), "utf8"))["|claude-opus-5-5"] ?? {}).preTokens;

  write(240000);
  check("under the computed threshold nothing arms", run() === "below");
  write(65000, { trigger: "auto", preTokens: 240000 });
  run();
  check("an auto-compaction at 240,000 is recorded for the model", observed() === 240000, `got ${observed()}`);
  write(Math.ceil(0.9 * 240000));
  check("the next crossing arms at 90% of the observed point", run() === "armed" && JSON.parse(fs.readFileSync(obsMarker, "utf8")).threshold === 240000);

  fs.rmSync(obsMarker, { force: true });
  write(230000);
  run();
  write(40000, { trigger: "manual", preTokens: 100000 });
  run();
  check("a manual compaction does not move the observed point", observed() === 240000, `got ${observed()}`);

  write(500000);
  run();
  write(60000, { trigger: "auto", preTokens: 500000 });
  run();
  check("an auto-compaction at the computed threshold removes the entry", observed() === undefined, `got ${observed()}`);

  // Idle compaction: trigger "auto" too, started about 54 minutes after the last request.
  const at = (iso, row) => ({ ...row, timestamp: iso });
  const writeTimed = (tokens, quietMin) => fs.writeFileSync(file, [
    at("2026-10-30T11:30:00.000Z", asst("m-last", [{ type: "text", text: "" }], usage(0, 280000, 0, 0))),
    at(new Date(Date.parse("2026-10-30T11:30:00.000Z") + quietMin * 60_000 + 60_000).toISOString(),
      { type: "system", subtype: "compact_boundary", compactMetadata: { trigger: "auto", preTokens: 280500, durationMs: 60000 } }),
    asst("m-" + tokens, [{ type: "text", text: "" }], usage(0, tokens, 0, 0)),
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");
  write(280000);
  run();
  writeTimed(70000, 55);
  run();
  check("an idle compaction (55 min quiet) is not recorded", observed() === undefined, `got ${observed()}`);
  write(280000);
  run();
  writeTimed(70000, 2);
  run();
  check("the same compaction 2 min after the last request is recorded", observed() === 280500, `got ${observed()}`);
}

// ── 8 hooks at once, real processes ──
async function concurrent() {
  fs.rmSync(marker, { force: true });
  writeTranscript(Math.ceil(0.97 * THRESHOLD));
  const log = path.join(ROOT, "launches.log");
  const stub = path.join(ROOT, "stub-preparer.js");
  fs.writeFileSync(stub, `require("fs").appendFileSync(${JSON.stringify(log)}, process.argv[2] + " " + process.env.SUPER_COMPACT_FORK + "\\n")`);
  const runs = Array.from({ length: 8 }, (_, i) => new Promise((resolve) => {
    const child = spawn(process.execPath, [WATCH], { env: { ...process.env, HOME, SUPER_COMPACT_PREPARER: stub, SUPER_COMPACT_FORK: "" } });
    child.on("exit", resolve);
    child.stdin.end(JSON.stringify({ ...stopInput, hook_event_name: "PostToolUse", tool_use_id: `c${i}`, tool_response: "ok" }));
  }));
  await Promise.all(runs);
  const deadline = Date.now() + 3000;
  while (!fs.existsSync(log) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
  await new Promise((r) => setTimeout(r, 300));
  const lines = fs.existsSync(log) ? fs.readFileSync(log, "utf8").trim().split("\n") : [];
  check("8 simultaneous hooks start exactly one preparation", lines.length === 1, `got ${lines.length}`);
  check("the preparation runs with SUPER_COMPACT_FORK=1", lines[0] === `${SID} 1`, lines[0]);
}

// ── preparer ──
function preparer() {
  check("reply split at LAST SEEN", JSON.stringify(P.splitReply("## A\nx\n## B\ny\nLAST SEEN: hello there")) === JSON.stringify({ summary: "## A\nx\n## B\ny", lastSeen: "hello there" }));
  check("a LAST SEEN copied with its line breaks still closes the reply", JSON.stringify(P.splitReply("## A\nx\n## B\ny\nLAST SEEN: hello\n\n- there\n")) === JSON.stringify({ summary: "## A\nx\n## B\ny", lastSeen: "hello - there" }));
  check("LAST SEEN inside a summary that goes on is no closing line", P.splitReply("## A\nLAST SEEN: x\n" + "y".repeat(500)) === undefined);
  check("reply without LAST SEEN is rejected", P.splitReply("## A\nx") === undefined);

  const argsLog = path.join(ROOT, "claude-args.json");
  const fake = path.join(ROOT, "fake-claude.js");
  fs.writeFileSync(fake, `#!/usr/bin/env node
require("fs").writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(process.argv.slice(2)));
const fail = process.env.FAKE_FAIL === "1";
const result = fail ? { is_error: true, result: "boom" } : { type: "result", is_error: false, result: "## A\\nold\\n## B\\nnew\\nLAST SEEN: the last line", session_id: "fork-1", total_cost_usd: 0.1, usage: { cache_read_input_tokens: 360000, cache_creation_input_tokens: 3600 } };
const verbose = [{ type: "system" }, { type: "assistant" }, { type: "rate_limit_event" }];
const out = { verbose: [...verbose, result], noresult: verbose }[process.env.FAKE_SHAPE] ?? result;
process.stdout.write(JSON.stringify(out));`);
  fs.chmodSync(fake, 0o755);
  writeTranscript(500000);
  fs.writeFileSync(marker, JSON.stringify({ version, status: "running", attempts: 1, armedAt: 1 }));
  spawnSync(process.execPath, [PREPARE, SID, TRANSCRIPT, CWD, marker], { env: { ...process.env, SUPER_COMPACT_CLAUDE: fake } });
  const ready = JSON.parse(fs.readFileSync(marker, "utf8"));
  const args = JSON.parse(fs.readFileSync(argsLog, "utf8"));
  check("fork args: --resume <sid> --fork-session, json, one turn",
    args[0] === "-p" && args.includes("--fork-session") && args[args.indexOf("--resume") + 1] === SID && args[args.indexOf("--max-turns") + 1] === "1" && args[args.indexOf("--output-format") + 1] === "json");
  check("ready marker carries summary, lastSeen, coveredLine and keeps attempts",
    ready.status === "ready" && ready.version === version && ready.summary === "## A\nold\n## B\nnew" && ready.lastSeen === "the last line" && ready.coveredLine === 2 && ready.attempts === 1 && ready.cacheReadTokens === 360000,
    JSON.stringify(ready));
  spawnSync(process.execPath, [PREPARE, SID, TRANSCRIPT, CWD, marker], { env: { ...process.env, SUPER_COMPACT_CLAUDE: fake, FAKE_FAIL: "1" } });
  const failed = JSON.parse(fs.readFileSync(marker, "utf8"));
  check("a failed fork writes failed with its reason", failed.status === "failed" && failed.reason === "exit 0: boom" && failed.retry === undefined, JSON.stringify(failed));
  check("fork settings turn verbose and hooks off",
    JSON.stringify(JSON.parse(args[args.indexOf("--settings") + 1])) === JSON.stringify({ verbose: false, disableAllHooks: true }));

  spawnSync(process.execPath, [PREPARE, SID, TRANSCRIPT, CWD, marker], { env: { ...process.env, SUPER_COMPACT_CLAUDE: fake, FAKE_SHAPE: "verbose" } });
  const verbose = JSON.parse(fs.readFileSync(marker, "utf8"));
  check("a verbose array reply is read from its result event",
    verbose.status === "ready" && verbose.lastSeen === "the last line" && verbose.forkSessionId === "fork-1", JSON.stringify(verbose));
  spawnSync(process.execPath, [PREPARE, SID, TRANSCRIPT, CWD, marker], { env: { ...process.env, SUPER_COMPACT_CLAUDE: fake, FAKE_SHAPE: "noresult" } });
  const shape = JSON.parse(fs.readFileSync(marker, "utf8"));
  check("an array with no result event fails without retry",
    shape.status === "failed" && shape.reason === "exit 0: unexpected output shape" && shape.retry === false, JSON.stringify(shape));
  check("the preparer records its own pid", Number.isInteger(ready.pid) && ready.pid > 0, JSON.stringify(ready));
}

// ── Codex: rollout detection, token_count measurement, config threshold, fork preparation ──
{
  const CHOME = path.join(ROOT, "codex-home");
  fs.mkdirSync(CHOME, { recursive: true });
  const sid = "01a188af-0000-7000-8000-000000000001";
  const rollout = path.join(CHOME, "sessions", "rollout.jsonl");
  fs.mkdirSync(path.dirname(rollout), { recursive: true });
  const tokenCount = (input, output) => ({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: input, output_tokens: output }, model_context_window: 828400 } } });
  const writeRollout = (input) => fs.writeFileSync(rollout, [
    { timestamp: "t", ordinal: 0, type: "session_meta", payload: { id: sid, session_id: sid, model_provider: "openai", originator: "codex-tui" } },
    { type: "turn_context", payload: { model: "gpt-6-astra" } },
    tokenCount(input, 500),
    tokenCount(0, 0),
  ].map((r) => JSON.stringify(r)).join("\n") + "\n");

  writeRollout(100000);
  check("a Codex rollout is recognised by its session_meta row", W.isCodexRollout(rollout) && !W.isCodexRollout(TRANSCRIPT));
  const m = W.measureTranscript(rollout, W.codexContextTokens);
  check("Codex context = the last non-empty token_count", m.tokens === 100500 && m.model === "gpt-6-astra" && m.window === 828400, JSON.stringify(m));

  fs.writeFileSync(path.join(CHOME, "config.toml"), 'model = "x"\nmodel_auto_compact_token_limit = 479600\n[profiles.big]\nmodel_auto_compact_token_limit = 9\n');
  const point = () => require("./lib/codex-limit.js").codexPoint({ env: { CODEX_HOME: CHOME }, home: HOME, transcript: rollout, window: 828400, launch: {} }).threshold;
  check("the threshold is the top-level model_auto_compact_token_limit", point() === 479600);
  fs.writeFileSync(path.join(CHOME, "config.toml"), 'model = "x"\n');
  check("without it, 90% of the full window (the rollout reports 95% of it)", point() === 784800);

  fs.writeFileSync(path.join(CHOME, "config.toml"), "model_auto_compact_token_limit = 479600\n");
  const codexMarker = W.markerPath(HOME, sid);
  fs.rmSync(codexMarker, { force: true });
  const hosts = [];
  const run = () => W.decide({ readLaunch: () => ({}), input: { hook_event_name: "PostToolUse", session_id: sid, transcript_path: rollout, cwd: CWD }, env: { CODEX_HOME: CHOME }, home: HOME, now: Date.now(), launch: (a) => hosts.push(a.host) });
  writeRollout(Math.floor(0.9 * 479600) - 600);
  check("a Codex session under 90% stays below", run() === "below");
  writeRollout(Math.ceil(0.9 * 479600));
  check("a Codex session at 90% arms a codex preparation", run() === "armed" && hosts[0] === "codex", JSON.stringify(hosts));

  const argsLog = path.join(ROOT, "codex-args.json");
  const fake = path.join(ROOT, "fake-codex.js");
  fs.writeFileSync(fake, `#!/usr/bin/env node
const args = process.argv.slice(2);
require("fs").writeFileSync(${JSON.stringify(argsLog)}, JSON.stringify(args));
if (process.env.FAKE_FAIL === "1") { process.stderr.write("boom"); process.exit(1); }
require("fs").writeFileSync(args[args.indexOf("-o") + 1], "## A\\nold\\n## B\\nnew\\nLAST SEEN: the last line\\n");
process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 61820, cached_input_tokens: 60000 } }) + "\\n");`);
  fs.chmodSync(fake, 0o755);
  const { address } = require("./lib/codex-fork.js").providerAddress({ env: { CODEX_HOME: CHOME }, home: HOME, provider: "openai" });
  /** The preparation for a session whose Codex, a process of its own, was started with `env`. */
  const prepare = (env = {}) => {
    const codex = spawn(process.execPath, ["-e", "setTimeout(() => {}, 60000)"], { stdio: "ignore", env: { ...process.env, CODEX_HOME: CHOME, ...env } });
    const { pid } = codex;
    fs.writeFileSync(codexMarker, JSON.stringify({ version, status: "running", attempts: 1, armedAt: 1, launch: { isRead: true, pid, start: { pid, address } } }));
    spawnSync(process.execPath, [PREPARE, sid, rollout, CWD, codexMarker, "codex"], { env: { ...process.env, SUPER_COMPACT_CODEX: fake } });
    codex.kill("SIGKILL");
  };
  prepare();
  const ready = JSON.parse(fs.readFileSync(codexMarker, "utf8"));
  const args = JSON.parse(fs.readFileSync(argsLog, "utf8"));
  const forkAt = args.indexOf("fork");
  check("codex fork args: exec options before fork, read-only, ephemeral, -o",
    args[0] === "exec" && forkAt > args.indexOf("-o") && args[forkAt + 1] === sid && args.includes("--ephemeral") && args[args.indexOf("-s") + 1] === "read-only",
    JSON.stringify(args.slice(0, -1)));
  check("a codex preparation writes ready with the summary and its usage",
    ready.status === "ready" && ready.summary === "## A\nold\n## B\nnew" && ready.host === "codex" && ready.cacheReadTokens === 60000 && Number.isInteger(ready.pid),
    JSON.stringify(ready));
  check("the reply file is removed", !fs.readdirSync(path.dirname(codexMarker)).some((f) => f.includes("codex-reply")));
  prepare({ FAKE_FAIL: "1" });
  const failed = JSON.parse(fs.readFileSync(codexMarker, "utf8"));
  check("a failed codex fork writes failed with its reason", failed.status === "failed" && failed.reason === "boom", JSON.stringify(failed));
}

// ── wait: a running marker whose process is gone ends the wait at once ──
{
  const WAIT = path.join(__dirname, "precompact-wait.js");
  const Wt = require("./precompact-wait.js");
  const waitMarker = path.join(ROOT, "wait.prepared.json");
  const gone = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  const deadPid = Number(gone.stdout);
  fs.writeFileSync(waitMarker, JSON.stringify({ version, status: "running", pid: process.pid }));
  check("a running marker whose process is alive is still running", Wt.state(waitMarker) === "running");
  fs.writeFileSync(waitMarker, JSON.stringify({ version, status: "running", pid: deadPid }));
  check("a running marker whose process is gone is dead", Wt.state(waitMarker) === "dead");
  const t0 = Date.now();
  fs.writeFileSync(waitMarker, JSON.stringify({ version, status: "running", pid: deadPid }));
  const out = spawnSync(process.execPath, [WAIT, waitMarker], { encoding: "utf8" }).stdout.trim();
  check("the wait ends at once on a dead preparation", out === "dead" && Date.now() - t0 < 5_000, `${out} after ${Date.now() - t0} ms`);
  for (const stamp of [undefined, "3.9.7"]) {
    fs.writeFileSync(waitMarker, JSON.stringify({ version: stamp, status: "running", pid: process.pid, armedAt: Date.now() }));
    const t = Date.now();
    const said = spawnSync(process.execPath, [WAIT, waitMarker], { encoding: "utf8", timeout: 4_000 }).stdout.trim();
    check(`a preparation still running from another version (${stamp ?? "no stamp"}) is not waited for`, said === "other-version" && Date.now() - t < 3_000, `${said} after ${Date.now() - t} ms`);
  }
  const now = 1_000_000_000;
  check("a running preparation is waited for up to 5 minutes", Wt.waitBudgetMs(now - 60_000, now) === 5 * 60_000 && Wt.waitBudgetMs(undefined, now) === 5 * 60_000);
  check("never past its fork's own timeout since arming", Wt.waitBudgetMs(now - 9 * 60_000, now) === 75_000 && Wt.waitBudgetMs(now - 20 * 60_000, now) === 0);
  const claim = () => JSON.parse(spawnSync(process.execPath, [WAIT, waitMarker, "--claim"], { encoding: "utf8" }).stdout);
  fs.writeFileSync(waitMarker, JSON.stringify({ version: "old", status: "ready", summary: "never" }));
  check("a module claim cannot expose an earlier plugin's summary", claim().status === "other-version" && Wt.state(waitMarker) === "consumed");
  const ready = { version, status: "ready", summary: "read once", coveredLine: 9, armedAt: 123 };
  fs.writeFileSync(waitMarker, JSON.stringify(ready));
  check("the first reader receives the ready summary", claim().summary === ready.summary);
  check("even if that reader stops, no second reader can restore it", Wt.state(waitMarker) === "consumed" && !claim().summary);
  fs.writeFileSync(waitMarker, JSON.stringify(ready));
  fs.writeFileSync(`${waitMarker}.consume-123`, "");
  check("a competing claim never exposes the summary", !claim().summary);
  check("a missing marker has no claim", Wt.claimPrepared(path.join(ROOT, "absent")) === undefined);
  const hookOut = spawnSync(process.execPath, [WAIT, "--hook"], { input: JSON.stringify({ session_id: "no-such-session" }), encoding: "utf8" });
  check("the PreCompact hook prints nothing and exits 0 with no marker", hookOut.status === 0 && hookOut.stdout === "");
}

concurrent().then(() => {
  preparer();
  fs.rmSync(ROOT, { recursive: true, force: true });
  console.log(failures ? `\n${failures} FAILED` : "\nall passed");
  process.exit(failures ? 1 : 0);
});
