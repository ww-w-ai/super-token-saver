#!/usr/bin/env node
/**
 * test-restore-ledger.js — gate for the after-compact restore path (scripts/restore-ledger.js).
 *
 * Runs against a synthetic transcript under a throwaway HOME, so it needs no real session and
 * never touches the user's cache tree. It pins the four properties the path exists for:
 *
 *   1. The window is cursor-based, not boundary-based. The hook runs before Claude Code writes
 *      the compact_boundary record, so a boundary-anchored window handed
 *      back the segment before the one just dropped. Here the boundary is deliberately absent
 *      from the transcript at hook time, and the restore must still cover up to the last line.
 *   2. What is kept verbatim in the newest segment: human turns, assistant text, teammate
 *      messages, subagent task notifications, and SendMessage bodies. What is dropped: tool_use /
 *      tool_result traffic, local-command echoes, meta records, and the injected compact summary
 *      (flagged at the record level, which is where Claude Code puts it).
 *   3. Successive compactions append successive segments; the newest is verbatim and the older
 *      ones are folded with every human turn whole and an L{n} marker on every entry.
 *   4. The token budget holds even when the newest segment alone exceeds it, and the
 *      restore never comes back empty while there is anything to restore.
 *
 * Usage: node scripts/test-restore-ledger.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const REPO = path.resolve(__dirname, "..");
const SCRIPT = path.join(REPO, "scripts", "restore-ledger.js");

let failures = 0;
function check(name, cond, detail) {
  if (!cond) failures++;
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond || !detail ? "" : `\n       ${detail}`}`);
}

// ── synthetic transcript ─────────────────────────────────────────────────────

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "sts-ledger-"));
const PROJECT = "-Users-test-proj";
const SID = "11111111-2222-3333-4444-555555555555";
const projDir = path.join(HOME, ".claude", "projects", PROJECT);
fs.mkdirSync(projDir, { recursive: true });
const transcript = path.join(projDir, `${SID}.jsonl`);

let t = 0;
const ts = () => new Date(Date.UTC(2026, 8, 6, 0, 0, t++)).toISOString();
const user = (text, extra = {}) => JSON.stringify({ type: "user", timestamp: ts(), sessionId: SID, message: { role: "user", content: text }, ...extra });
const assistant = (blocks) => JSON.stringify({ type: "assistant", timestamp: ts(), sessionId: SID, message: { role: "assistant", content: blocks } });
const toolResult = () => JSON.stringify({ type: "user", timestamp: ts(), sessionId: SID, message: { role: "user", content: [{ type: "tool_result", tool_use_id: "x", content: "TOOL_RESULT_BODY" }] } });
const boundary = () => JSON.stringify({ type: "system", subtype: "compact_boundary", timestamp: ts(), sessionId: SID, compactMetadata: { trigger: "auto" } });

const seg1 = [
  user("first human turn: verify all three sample colors"),
  assistant([{ type: "text", text: "reply one " + "x".repeat(600) }, { type: "tool_use", id: "1", name: "Bash", input: { command: "echo TOOL_USE_INPUT" } }]),
  toolResult(),
  user("Another Claude session sent a message:\n<teammate-message teammate_id=\"qa-sol\">QA PASS on gate 6 " + "y".repeat(700) + "</teammate-message>"),
  assistant([{ type: "tool_use", id: "2", name: "SendMessage", input: { to: "qa-sol", message: "SENDMESSAGE_BODY run the mutation check" } }]),
  user("<task-notification>\n<task-id>abc</task-id>\n<summary>Agent finished</summary>\n</task-notification>"),
  user("<local-command-stdout>ignored echo</local-command-stdout>"),
  user("meta record", { isMeta: true }),
  user("LONGHUMAN_HEAD " + "h".repeat(300) + " " + "m".repeat(600) + " " + "t".repeat(190) + " LONGHUMAN_TAIL"),
];
const summary = JSON.stringify({ type: "user", timestamp: ts(), sessionId: SID, isCompactSummary: true, message: { role: "user", content: "This session is being continued from a previous conversation. COMPACT_SUMMARY_BODY" } });
const seg2 = [user("second human turn: keep the blue sample"), assistant([{ type: "text", text: "reply two, short" }])];

function write(lines) {
  fs.writeFileSync(transcript, lines.join("\n") + "\n");
}
function run(args) {
  const r = spawnSync(process.execPath, [SCRIPT, transcript, ...args], { encoding: "utf8", env: { ...process.env, HOME } });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const cacheDir = path.join(HOME, ".claude", "super-token-saver-data", PROJECT, SID);

// ── 1. first compaction: boundary NOT yet written ────────────────────────────

write(seg1);
let r = run(["--append"]);
check("first append exits 0", r.code === 0, r.err);
check("cursor covers the last line", fs.readFileSync(path.join(cacheDir, "restore-cursor"), "utf8").trim() === String(seg1.length));
check("human turn kept verbatim", r.out.includes("verify all three sample colors"));
check("assistant text kept verbatim (600+ chars)", r.out.includes("reply one " + "x".repeat(600)));
check("teammate message kept verbatim (700+ chars)", r.out.includes("y".repeat(700)));
check("SendMessage body kept", r.out.includes("SENDMESSAGE_BODY"));
check("task notification kept", r.out.includes("<task-notification>"));
check("tool_use input dropped", !r.out.includes("TOOL_USE_INPUT"));
check("tool_result dropped", !r.out.includes("TOOL_RESULT_BODY"));
check("local-command echo dropped", !r.out.includes("ignored echo"));
check("meta record dropped", !r.out.includes("meta record"));
check("every entry carries an L{n} marker", (r.out.match(/^\[Session:[0-9a-f]{8} \S+ L\d+\] \w+:$/gm) || []).length === 6);
check("one segment header", (r.out.match(/^### ▶ segment 1 — /m) || []).length === 1);

// ── 2. second compaction: boundary + summary now on disk, then new turns ─────

write([...seg1, boundary(), summary, ...seg2]);
r = run(["--append"]);
check("second append exits 0", r.code === 0, r.err);
check("compact summary dropped (record-level flag)", !r.out.includes("COMPACT_SUMMARY_BODY"));
check("boundary rendered as a marker", r.out.includes("[auto-compact boundary]"));
check("newest segment (2) verbatim", r.out.includes("reply two, short") && /^### ▶ segment 2 — /m.test(r.out));
check("older segment (1) present and folded: its teammate message keeps 600 characters", /^### ▶ segment 1 — /m.test(r.out) && /\.\.\[\+\d+ chars, read L\d+\]/.test(r.out));
check("folded segment keeps the human turn whole", r.out.includes("verify all three sample colors"));
check("a reply of an older segment is whole", r.out.includes("reply one " + "x".repeat(600) + "\n"));
const longHuman = "LONGHUMAN_HEAD " + "h".repeat(300) + " " + "m".repeat(600) + " " + "t".repeat(190) + " LONGHUMAN_TAIL";
check("a long human turn of an older segment is whole", r.out.includes(longHuman + "\n"));
check("sections newest first: segment 2 under section 1, segment 1 under section 2",
  r.out.indexOf("## 1. This session: newest segment") < r.out.indexOf("### ▶ segment 2") &&
  r.out.indexOf("### ▶ segment 2") < r.out.indexOf("## 2. This session: earlier segments") &&
  r.out.indexOf("## 2. This session: earlier segments") < r.out.indexOf("### ▶ segment 1"));
check("dry render (no --append) is identical", run([]).out === r.out);
check("ledger holds both segments", (fs.readFileSync(path.join(cacheDir, "restore-ledger.md"), "utf8").match(/^### ▶ segment \d+ — /gm) || []).length === 2);

// ── 3. budget: newest segment alone larger than the budget ───────────────────

const big = [];
for (let i = 0; i < 40; i++) big.push(user(`bulk turn ${i}`), assistant([{ type: "text", text: `bulk reply ${i} ` + "z".repeat(900) }]));
write([...seg1, boundary(), summary, ...seg2, boundary(), ...big]);
r = run(["--append", "--budget", "2500"]);
check("tight budget still exits 0", r.code === 0, r.err);
check("output within budget", require(SCRIPT).estimateTokens(r.out) <= 2500, `got ${require(SCRIPT).estimateTokens(r.out)} tokens`);
check("tail of the newest segment kept, not the head", r.out.includes("bulk turn 39") && !r.out.includes("bulk turn 0\n"));
check("earlier-entries note present", /\(\d+ earlier entries in this segment left on disk/.test(r.out));

// ── 4. earlier sessions: only the ones this session names, folded, label first ──
// SID2 has a ledger of two segments; SID3 is a sibling transcript that never compacted; SID4 is
// still being written after this session began. None is named yet.

const SID2 = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const older = path.join(HOME, ".claude", "super-token-saver-data", PROJECT, SID2);
fs.mkdirSync(older, { recursive: true });
fs.writeFileSync(path.join(older, "restore-ledger.md"), `# restore-ledger — session ${SID2}\n\n` +
  `### ▶ segment 1 — L1..L1 — a → a\n\n[Session:aaaaaaaa 2026-09-04T00:00:00.000Z L1] User:\nEARLIER_SEG1_TURN\n\n` +
  `### ▶ segment 2 — L2..L3 — a → b\n\n[Session:aaaaaaaa 2026-09-05T00:00:00.000Z L2] User:\nEARLIER_SESSION_HUMAN_TURN\n\n[Session:aaaaaaaa 2026-09-05T00:00:01.000Z L3] Assistant:\n${"w".repeat(500)}\n`);
const past = Date.UTC(2026, 8, 5, 18) / 1000;
fs.utimesSync(path.join(older, "restore-ledger.md"), past, past);
fs.writeFileSync(path.join(HOME, ".claude", "super-token-saver-data", PROJECT, "handoff.md"), "HANDOFF_BODY from /s-compact");

const SID3 = "33333333-3333-3333-3333-333333333333";
const sib = path.join(projDir, `${SID3}.jsonl`);
fs.writeFileSync(sib, [
  JSON.stringify({ type: "user", timestamp: "2026-09-05T10:00:00.000Z", sessionId: SID3, message: { role: "user", content: "NEVER_COMPACTED_SIBLING_TURN" } }),
  JSON.stringify({ type: "assistant", timestamp: "2026-09-05T10:00:01.000Z", sessionId: SID3, message: { role: "assistant", content: [{ type: "text", text: "sibling reply" }] } }),
].join("\n") + "\n");
const before = Date.UTC(2026, 8, 5, 12) / 1000; // stopped changing before this session's first record (2026-09-06)
fs.utimesSync(sib, before, before);
const SID4 = "44444444-4444-4444-4444-444444444444";
fs.writeFileSync(path.join(projDir, `${SID4}.jsonl`), JSON.stringify({ type: "user", timestamp: "2026-09-06T00:00:00.000Z", sessionId: SID4, message: { role: "user", content: "PARALLEL_SESSION_TURN" } }) + "\n");
// Legacy handoff has no writer ID. Set a deterministic timestamp after both sibling files.
fs.utimesSync(path.join(HOME, ".claude", "super-token-saver-data", PROJECT, "handoff.md"), past, Date.now() / 1000 + 2);
r = run([]);
check("handoff.md included", r.out.includes("HANDOFF_BODY") && r.out.includes("## 3. Handoff written by /s-compact"));
check("unnamed earlier session with a ledger is left out", !r.out.includes("EARLIER_SESSION_HUMAN_TURN") && !r.out.includes("earlier session " + SID2));
check("unnamed sibling transcript is left out and not appended", !r.out.includes("NEVER_COMPACTED_SIBLING_TURN") && !fs.existsSync(path.join(HOME, ".claude", "super-token-saver-data", PROJECT, SID3, "restore-ledger.md")));

// Now this session names SID2 by full id, SID3 by a ledger header's 8-char prefix, SID4 by full id.
const named = [user(`continue the work of session ${SID2} and ${SID4}`), assistant([{ type: "text", text: "picked up [Session:33333333 L1] as well" }])];
write([...seg1, boundary(), summary, ...seg2, boundary(), ...big, boundary(), ...named]);
r = run(["--append"]);
check("named earlier session (full id) included", r.out.includes("EARLIER_SESSION_HUMAN_TURN") && r.out.includes("earlier session " + SID2));
check("named earlier session: its reply is whole", r.out.includes("w".repeat(500) + "\n"));
check("named sibling (8-char prefix) appended lazily and included", r.out.includes("NEVER_COMPACTED_SIBLING_TURN") && fs.existsSync(path.join(HOME, ".claude", "super-token-saver-data", PROJECT, SID3, "restore-ledger.md")));
check("named session still being written after this one began is left out", !r.out.includes("PARALLEL_SESSION_TURN"));
check("earlier sessions rendered oldest first", r.out.indexOf("NEVER_COMPACTED_SIBLING_TURN") < r.out.indexOf("EARLIER_SESSION_HUMAN_TURN"));
check("earlier sessions come after this session's segments", r.out.indexOf("[Session:11111111") < r.out.indexOf("## 4. Earlier sessions"));
const label2 = r.out.indexOf("### earlier session " + SID2);
check("label precedes every segment of its session", label2 >= 0 && label2 < r.out.indexOf("EARLIER_SEG1_TURN") && r.out.indexOf("EARLIER_SEG1_TURN") < r.out.indexOf("EARLIER_SESSION_HUMAN_TURN"));
check("no other session's label sits inside SID2's group", r.out.slice(label2 + 1, r.out.indexOf("EARLIER_SESSION_HUMAN_TURN")).indexOf("### earlier session ") === -1);

// ── 4c. the hook end to end: JSON out, restored text in, no f-string casualty ─

const hook = path.join(REPO, "hooks", "s-continue-after-compact.sh");
const { HOOK_CHAR_CAP } = require(SCRIPT);
const preloader = path.join(HOME, "intercept.js");
fs.writeFileSync(preloader, `
  const child = require("child_process");
  const fs = require("fs");
  const read = fs.readSync;
  fs.readSync = (fd, buffer, offset, length, position) => {
    if (process.env.FORBID_PREFIX && fs.fstatSync(fd).ino === fs.statSync(process.env.FORBID_FILE).ino &&
        (position === null || position < Number(process.env.FORBID_PREFIX)))
      throw new Error("read before snapshot");
    return read(fd, buffer, offset, length, position);
  };
  child.spawn = (bin, args, options) => {
    if (!options.detached || options.stdio !== "ignore" || !args.includes("--ledger-update"))
      throw new Error("unexpected spawn");
    return { on() {}, unref() {} };
  };
`);
function runHook(sid, transcriptPath) {
  const hk = spawnSync("bash", [hook], { input: JSON.stringify({ source: "compact", session_id: sid, transcript_path: transcriptPath }), encoding: "utf8", env: { ...process.env, HOME, NODE_OPTIONS: "--require=" + preloader } });
  let ctx = "";
  try { ctx = JSON.parse(hk.stdout).hookSpecificOutput.additionalContext; } catch {}
  return { status: hk.status, stdout: hk.stdout, ctx };
}
let hk = runHook(SID, transcript);
let ctx = hk.ctx;
const restoreFile = path.join(cacheDir, "restore.md");
check("hook emits SessionStart JSON with additionalContext", hk.status === 0 && ctx.length > 0, hk.stdout.slice(0, 200));
check("hook delivered the restore, not the fallback instruction", ctx.startsWith("# Restored:") && ctx.includes("picked up [Session:33333333"));
check("hook text keeps the literal L{n} placeholder", ctx.includes("L{n}"));
check("unhandled: original path, last line, search and single-line read once", ctx.includes(transcript) &&
  /through L\d+/.test(ctx) && ctx.includes("offset N, limit 1") && ctx.split("grep -nF").length === 2);
check("hook output under the 9,000-char cap", ctx.length < HOOK_CHAR_CAP, `got ${ctx.length}`);
check("hook names restore.md and it holds the full restore", ctx.includes(restoreFile) && fs.existsSync(restoreFile) && fs.readFileSync(restoreFile, "utf8").includes("bulk turn 0\n"));
const idx = /- lines (\d+)-(\d+): (1\. This session: newest segment)/.exec(ctx);
const restoreLines = fs.existsSync(restoreFile) ? fs.readFileSync(restoreFile, "utf8").split("\n") : [];
check("section index line numbers point at the section titles", !!idx && restoreLines[Number(idx[1]) - 1] === "## " + idx[3] && /- lines \d+-\d+: 4\. Earlier sessions/.test(ctx));

// ── 4c'. a newest segment far over the cap: output still under 9,000, newest turn kept ──

const HUGE_SID = "77777777-7777-7777-7777-777777777777";
const hugeT = path.join(projDir, `${HUGE_SID}.jsonl`);
const huge = [];
for (let i = 0; i < 100; i++) huge.push(user(`huge turn ${i} ` + "h".repeat(3000)), assistant([{ type: "text", text: `huge reply ${i} ` + "r".repeat(3000) }]));
fs.writeFileSync(hugeT, huge.join("\n") + "\n");
hk = runHook(HUGE_SID, hugeT);
const hugeFile = path.join(HOME, ".claude", "super-token-saver-data", PROJECT, HUGE_SID, "restore.md");
check("huge newest segment: hook output under the cap", hk.ctx.startsWith("# Restored:") && hk.ctx.length < HOOK_CHAR_CAP, `got ${hk.ctx.length}`);
// The file is under the 60K-token budget too, so it keeps the newest ~70 turns of this segment.
check("huge newest segment: newest reply in the output, older turns only in the file", hk.ctx.includes("huge reply 99") && !hk.ctx.includes("huge turn 50 ") && fs.readFileSync(hugeFile, "utf8").includes("huge turn 50 "));

const ONE_SID = "88888888-8888-8888-8888-888888888888";
const oneT = path.join(projDir, `${ONE_SID}.jsonl`);
fs.writeFileSync(oneT, [user("one giant reply follows"), assistant([{ type: "text", text: "GIANT_HEAD " + "g".repeat(30000) }])].join("\n") + "\n");
hk = runHook(ONE_SID, oneT);
check("single entry over the cap: cut, marked, output under the cap", hk.ctx.length < HOOK_CHAR_CAP && hk.ctx.includes("GIANT_HEAD") && hk.ctx.includes("…[cut here;"), `got ${hk.ctx.length}`);

// A quadratic walk over the segment took minutes here; the hook stops the restore after 30 s.
const LONG_SID = "99999999-9999-9999-9999-999999999999";
const longT = path.join(projDir, `${LONG_SID}.jsonl`);
const longFile = path.join(HOME, ".claude", "super-token-saver-data", PROJECT, LONG_SID, "restore.md");
const long = [];
for (let i = 0; i < 12000; i++) long.push(user(`long turn ${i} ` + "h".repeat(400)), assistant([{ type: "text", text: `long reply ${i} ` + "r".repeat(400) }]));
fs.writeFileSync(longT, long.join("\n").replaceAll(SID, LONG_SID) + "\n");
hk = runHook(LONG_SID, longT);
check("a segment of 24,000 messages: recent reply and guide without stale file or invented lines",
  hk.ctx.startsWith("# Restored:") && hk.ctx.includes("long reply 11999") && hk.ctx.includes("grep -nF") &&
  !hk.ctx.includes(longFile) && !hk.ctx.includes("through L"));

const prepare = path.join(REPO, "scripts", "transcript-lines.js");
const snapshot = spawnSync(process.execPath, ["-e",
  "require(process.argv[1]).prepareSnapshot(process.argv[2],process.argv[3])",
  prepare, longT, LONG_SID], { env: { ...process.env, HOME }, encoding: "utf8" });
check("a saved cut exists for the large synthetic file", snapshot.status === 0, snapshot.stderr);
const end = fs.statSync(longT).size;
const queued = JSON.stringify({ type: "attachment", timestamp: ts(), attachment: {
  type: "queued_command", commandMode: "prompt", prompt: "QUEUED_AFTER_CUT"
} });
const team = user("<teammate-message teammate_id=\"a\">AFTER_CUT</teammate-message>", { sessionId: LONG_SID });
fs.appendFileSync(longT, queued + "\n" + team + "\n");
process.env.FORBID_PREFIX = String(end);
process.env.FORBID_FILE = longT;
hk = runHook(LONG_SID, longT);
delete process.env.FORBID_PREFIX;
delete process.env.FORBID_FILE;
check("saved cut: no prefix read, original lines, dates and new machine and queued messages",
  hk.ctx.includes("through L24002") && hk.ctx.includes("long reply 11999") &&
  hk.ctx.includes("L24001] User:") && hk.ctx.includes("QUEUED_AFTER_CUT") &&
  hk.ctx.includes("L24002] Teammate:") && hk.ctx.includes("AFTER_CUT") && hk.ctx.includes("2026-09-06"));
fs.appendFileSync(longT, '{"type":"user"');
hk = runHook(LONG_SID, longT);
check("incomplete final JSONL row cannot prove coverage", !hk.ctx.includes("through L") &&
  hk.ctx.includes("QUEUED_AFTER_CUT") && hk.ctx.includes("grep -nF"));
fs.writeFileSync(longT, user("REPLACEMENT") + "\n");
hk = runHook(LONG_SID, longT);
check("truncated file loses the old cut", hk.ctx.includes("through L1") && hk.ctx.includes("REPLACEMENT") &&
  !hk.ctx.includes("long reply 11999"));

// ── 4c''. super-compact handled the compaction: pointer only, marker consumed ──

const markerDir = path.join(HOME, ".claude", "super-token-saver-data", ".super-compact");
const marker = path.join(markerDir, `${SID}.json`);
fs.mkdirSync(markerDir, { recursive: true });
// Intercept the actual CLI in a synthetic home. A read of the transcript, ledger or restore
// is a failure even if the hook exits successfully or catches the exception.
const probe = String.raw`
  const fs = require("fs"), child = require("child_process");
  const [script, file, cache] = process.argv.slice(1);
  const open = fs.openSync;
  fs.openSync = (name, ...args) => {
    if (name === file || name.startsWith(cache)) {
      process.stderr.write("unexpected read: " + name);
      throw new Error("blocked");
    }
    return open(name, ...args);
  };
  child.spawn = (bin, args, options) => {
    if (options.detached && options.stdio === "ignore" && args.includes("--ledger-update"))
      process.stderr.write("detached");
    return {on() {}, unref() { process.stderr.write(" unref"); }};
  };
  process.argv = [process.execPath, script, file, "--append", "--hook", "--handled"];
  require("module").runMain();
`;
const fast = spawnSync(process.execPath, ["-e", probe, SCRIPT, longT, path.dirname(longFile)], {
  encoding: "utf8", env: { ...process.env, HOME }
});
check("handled: never opens transcript or ledger, starts and releases one worker",
  fast.status === 0 && fast.stderr === "detached unref" && fast.stdout.includes(longT) &&
  !fast.stdout.includes(longFile) && !fast.stdout.includes("long reply"), fast.stderr);
fs.writeFileSync(marker, "{}");
hk = runHook(SID, transcript);
check("handled marker: original pointer only, no second guide or turns", hk.ctx.startsWith("# Compaction handled by super-compact") &&
  hk.ctx.includes(transcript) && !hk.ctx.includes("grep -n") && !hk.ctx.includes(restoreFile) &&
  !hk.ctx.includes("picked up [Session:33333333"));
check("handled marker consumed", !fs.existsSync(marker));
const ledger = path.join(cacheDir, "restore-ledger.md");
const lock = ledger + ".lock";
const cursorFile = path.join(cacheDir, "restore-cursor");
const beforeUpdate = Number(fs.readFileSync(cursorFile, "utf8"));
fs.appendFileSync(transcript, user("LATE_REQUEST") + "\n");
fs.writeFileSync(lock, "holder");
const worker = () => run(["--ledger-update", "-"]);
const busy = worker();
check("busy worker returns without changing the cursor and leaves a request", busy.code === 0 &&
  Number(fs.readFileSync(cursorFile, "utf8")) === beforeUpdate && fs.existsSync(ledger + ".pending"));
fs.writeFileSync(lock, JSON.stringify({ pid: 2147483647, token: require("crypto").randomUUID() }));
const updated = worker();
check("a crashed ledger owner cannot block subsequent updates", updated.code === 0 && !fs.existsSync(lock));
const replay = worker();
check("worker and retry append the pending turn once and publish its restore", updated.code === 0 && replay.code === 0 &&
  Number(fs.readFileSync(cursorFile, "utf8")) === beforeUpdate + 1 &&
  fs.readFileSync(ledger, "utf8").split("LATE_REQUEST").length === 2 &&
  fs.readFileSync(restoreFile, "utf8").includes("LATE_REQUEST") && !fs.existsSync(ledger + ".pending"));
const replacement = user("REPLACED_SOURCE");
const fileBefore = fs.readFileSync(transcript, "utf8");
fs.writeFileSync(transcript + ".replacement", replacement + "\n" + '{"type":"user"');
fs.renameSync(transcript + ".replacement", transcript);
const rebuilt = worker();
check("worker preserves the previous ledger and stops at the last complete line", rebuilt.code === 0 &&
  fs.readFileSync(cursorFile, "utf8") === "1" && fs.readFileSync(ledger, "utf8").includes("REPLACED_SOURCE") &&
  !fs.readFileSync(ledger, "utf8").includes("LATE_REQUEST") &&
  fs.readdirSync(cacheDir).some((name) => name.startsWith("restore-ledger.md.previous-") &&
    fs.readFileSync(path.join(cacheDir, name), "utf8").includes("LATE_REQUEST")));
fs.writeFileSync(transcript, fileBefore);
const restored = worker();
check("retry after a source replacement rebuilds the full ledger", restored.code === 0 &&
  fs.readFileSync(ledger, "utf8").includes("LATE_REQUEST") && !fs.readFileSync(ledger, "utf8").includes("REPLACED_SOURCE"));
fs.appendFileSync(transcript, user("NEW_UNHANDLED_TURN") + "\n");
fs.writeFileSync(marker, "{}");
const stale = Date.UTC(2026, 8, 5) / 1000;
fs.utimesSync(marker, stale, stale);
hk = runHook(SID, transcript);
check("stale handled marker ignored and removed", hk.ctx.startsWith("# Restored:") && !fs.existsSync(marker));

// ── 4c'''. path 2 (no mod): a ready prepared summary leads the restore once, then is consumed ──

const { version } = require("../.claude-plugin/plugin.json");
const preparedFile = path.join(markerDir, `${SID}.prepared.json`);
const identity = { version, schema: 1, sid: SID, transcript, host: "claude", source: fs.statSync(transcript) };
for (const missing of ["", path.join(HOME, "missing.jsonl")]) {
  fs.writeFileSync(preparedFile, JSON.stringify({ ...identity, transcript: missing || transcript, status: "ready", summary: "MISSING", coveredLine: 1 }));
  const fallback = runHook(SID, missing);
  check("the claim is retired before missing transcript fallback with one guide", fallback.ctx.includes("automatic restore did not run") &&
    fallback.ctx.split("grep -nF").length === 2 && fallback.ctx.includes(SID) &&
    JSON.parse(fs.readFileSync(preparedFile, "utf8")).status === "retired");
}
fs.writeFileSync(preparedFile, JSON.stringify({ ...identity, status: "ready", summary: "STALE_BODY", coveredLine: 1 }));
hk = runHook(SID, transcript);
check("a stale claim is retired without restoring it", !fs.readFileSync(restoreFile, "utf8").includes("STALE_BODY") &&
  JSON.parse(fs.readFileSync(preparedFile, "utf8")).status === "retired");
const coveredLine = fs.readFileSync(transcript, "utf8").trimEnd().split("\n").length;
fs.writeFileSync(preparedFile, JSON.stringify({ ...identity, status: "ready", summary: "PAST_EOF", coveredLine: coveredLine + 1 }));
hk = runHook(SID, transcript);
check("reject a claim past the actual end of the transcript", !fs.readFileSync(restoreFile, "utf8").includes("PAST_EOF") &&
  JSON.parse(fs.readFileSync(preparedFile, "utf8")).status === "retired");
fs.writeFileSync(preparedFile, JSON.stringify({ ...identity, status: "ready", summary: "## A\nPREPARED_SUMMARY_BODY\n## B\nx", coveredLine }));
hk = runHook(SID, transcript);
const preparedRestore = fs.readFileSync(restoreFile, "utf8");
check("path 2: the prepared summary leads the restore", preparedRestore.includes("PREPARED_SUMMARY_BODY"));
check("path 2: prepared summary retired after use, guide once", JSON.parse(fs.readFileSync(preparedFile, "utf8")).status === "retired" &&
  hk.ctx.split("grep -nF").length === 2 && !hk.ctx.includes("No summary for"));
hk = runHook(SID, transcript);
check("path 2: the next compaction does not lead with it again", !fs.readFileSync(restoreFile, "utf8").includes("PREPARED_SUMMARY_BODY"));
fs.writeFileSync(preparedFile, JSON.stringify({ version, status: "running", pid: 1 }));
hk = runHook(SID, transcript);
check("path 2: a running preparation is retired and the uncovered range named", JSON.parse(fs.readFileSync(preparedFile, "utf8")).status === "retired" &&
  hk.ctx.includes("No summary for") && hk.ctx.includes("grep -nF"));
for (const stamp of [undefined, "3.9.7"]) {
  fs.writeFileSync(preparedFile, JSON.stringify({ version: stamp, ...{ status: "ready", summary: "OTHER_VERSION_BODY", coveredLine } }));
  hk = runHook(SID, transcript);
  check(`path 2: a summary of another version (${stamp ?? "no stamp"}) does not lead the restore`, hk.ctx.startsWith("# Restored:") && !fs.readFileSync(restoreFile, "utf8").includes("OTHER_VERSION_BODY"));
}
fs.rmSync(preparedFile, { force: true });

// Newer clients have already written the boundary and compact summary before SessionStart.
const switchedSid = "55555555-5555-5555-5555-555555555555";
const switchedFile = path.join(projDir, switchedSid + ".jsonl");
const switchedMarker = path.join(markerDir, switchedSid + ".prepared.json");
const switchedRestore = path.join(HOME, ".claude", "super-token-saver-data", PROJECT, switchedSid, "restore.md");
fs.writeFileSync(switchedFile, [user("old"), boundary(), summary, user("just dropped"), boundary(), summary].join("\n") + "\n");
const generation = "12345678-abcd-4321-abcd-123456789abc";
fs.writeFileSync(switchedMarker, JSON.stringify({ version, schema: 1, source: fs.statSync(switchedFile), status: "ready", coveredLine: 4, summary: "VALID_PREVIOUS_SEGMENT",
  generation, sid: switchedSid, host: "claude", transcript: switchedFile, armedAt: 12345, attempts: 1 }));
hk = runHook(switchedSid, switchedFile);
check("already-written boundary: valid preparation covers the segment ending before the switch", hk.ctx.includes("through L4") &&
  hk.ctx.split("grep -nF").length === 2 && fs.readFileSync(switchedRestore, "utf8").includes("VALID_PREVIOUS_SEGMENT"));
hk = runHook(switchedSid, switchedFile);
check("already-written boundary: last complete summary survives as earlier work", hk.ctx.includes("since the last complete summary through L4") && hk.ctx.includes("VALID_PREVIOUS_SEGMENT") &&
  !fs.readFileSync(switchedRestore, "utf8").includes("VALID_PREVIOUS_SEGMENT"));
const timings = JSON.parse(fs.readFileSync(switchedMarker + ".timings", "utf8"));
check("timings contain only the generation, reasons and sizes", timings.at(-2).reason === "ready" &&
  timings.at(-2).generation === generation &&
  timings.at(-1).reason === "retired" && timings.every((row) => row.bytesRead > 0 && row.ledgerMs >= 0) &&
  !JSON.stringify(timings).includes("VALID_PREVIOUS_SEGMENT"), JSON.stringify(timings));

// ── 4d. a Codex rollout is normalized first and lands in the codex cache tree ─

const codexHome = path.join(HOME, "codex-home");
fs.mkdirSync(path.join(codexHome, "sessions"), { recursive: true });
const CSID = "cccccccc-cccc-cccc-cccc-cccccccccccc";
const rollout = path.join(codexHome, "sessions", `rollout-${CSID}.jsonl`);
const crow = (o) => JSON.stringify(o);
fs.writeFileSync(rollout, [
  crow({ timestamp: "2026-09-06T01:00:00Z", type: "session_meta", payload: { id: CSID, session_id: CSID, cwd: "/Users/test/codexproj", timestamp: "2026-09-06T01:00:00Z" } }),
  crow({ timestamp: "2026-09-06T01:00:01Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: "CODEX_HUMAN_TURN keep the ledger" }] } }),
  crow({ timestamp: "2026-09-06T01:00:02Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "CODEX_REPLY" }] } }),
  crow({ timestamp: "2026-09-06T01:00:03Z", type: "event_msg", payload: { type: "token_count", info: {} } }),
].join("\n") + "\n");
const cx = spawnSync(process.execPath, [SCRIPT, rollout, "--append"], { encoding: "utf8", env: { ...process.env, HOME, CODEX_HOME: codexHome } });
check("codex rollout restores its human turn and reply", cx.status === 0 && cx.stdout.includes("CODEX_HUMAN_TURN") && cx.stdout.includes("CODEX_REPLY"), cx.stderr);
check("codex entries keep the rollout's own line numbers", /L2\] User:/.test(cx.stdout) && /L3\] Assistant:/.test(cx.stdout));
const codexLedgers = [];
(function walk(d) { let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch { return; } for (const e of es) { const f = path.join(d, e.name); if (e.isDirectory()) walk(f); else if (e.name === "restore-ledger.md") codexLedgers.push(f); } })(path.join(HOME, ".claude", "super-token-saver-data", "codex"));
check("codex ledger lives under the codex cache subtree", codexLedgers.length === 1 && codexLedgers[0].includes(CSID));

// ── 4e. only the hosts' own tags make a machine note; a message of the person may open with any other ─

const { classify } = require(SCRIPT);
const roleOf = (text) => classify({ type: "user", message: { role: "user", content: text } }).role;
check("a paste, an answer to a question and a prompt built from tags are the person's",
  ["<pasted_content id=\"1\">x</pasted_content>", "<send_user_message_question_reply>\n[{\"answer\":\"yes\"}]", "<context>x</context> do it", "<bash-input>ls</bash-input>", "<div> is not closed, why?"].every((t) => roleOf(t) === "User"));
check("notes of Claude Code and Codex are machine notes",
  ["<command-message>x</command-message>", "<system-reminder>x</system-reminder>", "<bash-stdout>x</bash-stdout>", "<turn_aborted>x", "<codex_internal_context source=\"x\">"].every((t) => roleOf(t) === "Machine"));

// ── 5. nothing to restore is an error, never an empty success ────────────────
// A different project dir, so no handoff.md or earlier ledger is there to be restored.

const emptyProj = path.join(HOME, ".claude", "projects", "-Users-test-other");
fs.mkdirSync(emptyProj, { recursive: true });
const EMPTY = path.join(emptyProj, "99999999-0000-0000-0000-000000000000.jsonl");
fs.writeFileSync(EMPTY, toolResult() + "\n");
const e = spawnSync(process.execPath, [SCRIPT, EMPTY, "--append"], { encoding: "utf8", env: { ...process.env, HOME } });
check("tool-only transcript exits 2 with no stdout", e.status === 2 && e.stdout === "");

fs.rmSync(HOME, { recursive: true, force: true });
console.log(failures === 0 ? "\nrestore-ledger gate: PASS" : `\nrestore-ledger gate: ${failures} FAIL`);
process.exit(failures === 0 ? 0 : 1);
