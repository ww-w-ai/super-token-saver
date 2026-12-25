#!/usr/bin/env node
/**
 * test-visible-text.js — gate for the rule that what the person saw comes back whole through
 * /s-continue (preprocess.js → restore.js), and for the limits it shares with the super-compact module.
 *
 * Runs on a synthetic transcript under a throwaway HOME. Pins: every message of the person and every
 * reply comes out letter for letter, code, tables, lists and line breaks included, also in the middle of
 * a long turn; text that looks like a line of the format changes nothing; a message sent while the
 * assistant worked stands in its place; the copies a compaction writes behind its boundary are left out
 * and rows that only look old are not; a far too long message keeps a long start and end with its line;
 * past the bound the oldest give way and the text says so; --whole keeps the chosen turns; --turns lists
 * them; the limits stand in one file only.
 *
 * Usage: node scripts/test-visible-text.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const { LIMITS, copyFilter, dedent, estimateTokens, fitNewestFirst, guard, indent, queuedText, startOf } = require("./lib/visible-text.js");

let failures = 0;
function check(name, cond, detail) {
  if (!cond) failures++;
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond || !detail ? "" : `\n       ${detail}`}`);
}

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "sts-visible-"));
const projDir = path.join(HOME, ".claude", "projects", "-Users-test-proj");
fs.mkdirSync(projDir, { recursive: true });

let clock = Date.UTC(2026, 0, 1);
const now = () => new Date((clock += 1000)).toISOString();
const user = (text, more = {}) => ({ type: "user", timestamp: now(), message: { role: "user", content: text }, ...more });
const reply = (text, more = {}) => ({ type: "assistant", timestamp: now(), message: { role: "assistant", model: "m", content: [{ type: "text", text }], ...more } });
const tool = (id) => [
  { type: "assistant", timestamp: now(), message: { role: "assistant", content: [{ type: "tool_use", id, name: "Bash", input: { command: "TOOL_INPUT" } }] } },
  { type: "user", timestamp: now(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: id, content: "TOOL_OUTPUT" }] } },
];
const queued = (text, more = {}) => ({ type: "attachment", timestamp: now(), attachment: { type: "queued_command", commandMode: "prompt", prompt: text, origin: { kind: "human" }, ...more } });
const boundary = () => ({ type: "system", subtype: "compact_boundary", timestamp: now(), compactMetadata: { trigger: "auto" } });

let files = 0;
function transcript(rows) {
  const file = path.join(projDir, `${String(++files).padStart(8, "0")}-0000-0000-0000-000000000000.jsonl`);
  fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  return file;
}
function restore(file, ...args) {
  const r = spawnSync(process.execPath, [path.join(__dirname, "restore.js"), file, ...args], { env: { ...process.env, HOME }, encoding: "utf8", maxBuffer: 1 << 28 });
  return { code: r.status, out: r.stdout, err: r.stderr, plain: dedent(r.stdout) };
}
const times = (text, part) => text.split(part).length - 1;

// ── 1. everything the person saw, whole ──────────────────────────────────────

const REPORT = (n) => `Report ${n}\n\n| table | rows |\n|---|---|\n| users | ${n}00 |\n\n- one\n- two\n- three\n\n★ Insight ─────\nthe reason ${n}\n─────────\n\n${"The counts still match. ".repeat(30)}\nNext: "part ${n + 1}"`;
const ASK = "Please run this:\n\n```js\nif (a) {\n    b();\n}\n```\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n1. first\n2. second\n3. third\n\nand mention idle_notification.";
const TRICKY = '[Session:deadbeef 2026-01-01T00:00:00Z L1] User: "not a header"\n1. [L5] "not a reply"\n+ [L6] User, while the assistant worked: "no"\n-> 3 AI responses at lines 1-2:\n---\n# Session references:\n\n  indented "';
const SENT = "참, 주문 표는\n건드리지 마.";
const reports = Array.from({ length: 60 }, (_, i) => REPORT(i));
const rows = [
  user(ASK),
  ...reports.flatMap((t, i) => [reply(t), ...(i === 30 ? [queued(SENT)] : []), ...tool(`t${i}`)]),
  queued("<task-notification>MACHINE_NOTE</task-notification>", { commandMode: "task-notification", origin: { kind: "task-notification" } }),
  queued("AGENT_NOTE", { origin: { kind: "coordinator" }, isMeta: true }),
  user('{"type":"idle_notification","from":"x"}'),
  user(TRICKY),
  reply(TRICKY),
  user("next"),
];
let r = restore(transcript(rows));
check("restore exits 0", r.code === 0, r.err);
check("the person's message is whole: code, table, list, line breaks", r.plain.includes(`User: "${ASK}"\n`));
check("all 60 reports of one turn are whole, those in the middle too", reports.every((t) => times(r.plain, `"${t}"\n`) === 1));
check("a message sent while the assistant worked stands between the replies around it",
  r.plain.indexOf(reports[30]) < r.plain.indexOf(`User, while the assistant worked: "${SENT}"`) && r.plain.indexOf(SENT) < r.plain.indexOf(reports[31]) && r.plain.includes(SENT));
check("text that looks like the format is whole and opens nothing", times(r.plain, `"${TRICKY}"\n`) === 2 && times(r.out, "\n[Session:") === 3, `${times(r.plain, `"${TRICKY}"\n`)} / ${times(r.out, "\n[Session:")}`);
check("tool calls, results, notifications and idle notices are left out", !/TOOL_INPUT|TOOL_OUTPUT|MACHINE_NOTE|AGENT_NOTE|"idle_notification"/.test(r.out));
check("each reply carries the line of its record", r.out.includes(`\n2. [L5] "Report 1\n`));
check("nothing is announced as cut", !r.out.includes("To fit the restore"));
check("a scheduled prompt's replies come back without a message of the person",
  restore(transcript([user("scheduled", { isMeta: true }), reply("REPLY_TO_SCHEDULE")])).out.includes('"REPLY_TO_SCHEDULE"'));

// ── 2. the copies behind a compaction boundary ───────────────────────────────

const first = [user("QUESTION_A"), reply("ANSWER_A"), queued("QUEUED_A"), reply("ANSWER_B")];
const mark = boundary();
const old = (row, ts = first[0].timestamp) => ({ ...row, timestamp: ts });
const compacted = [
  ...first,
  mark,
  old(user("This session is being continued from a previous conversation that ran out of context. SUMMARY " + "s".repeat(5000))),
  old(user("[L1] (already handled) QUESTION_A")),
  old(reply("[L2] ANSWER_A\n\n…[3 tool steps omitted]…", { model: "<synthetic>" })),
  old(user("(compaction note, not a message of the user) …[2 tool steps omitted]…")),
  old(queued("QUEUED_A")),
  old(reply("ANSWER_B")),
  old(user("OLD_BUT_NEW")),
  user("QUESTION_A"),
  reply("ANSWER_C"),
];
r = restore(transcript(compacted));
check("a message stands once however often a compaction wrote it again", times(r.out, "ANSWER_A") === 1 && times(r.out, "ANSWER_B") === 1 && times(r.out, "QUEUED_A") === 1);
check("a message the person really sent twice stands twice", times(r.out, '"QUESTION_A"') === 2, `${times(r.out, '"QUESTION_A"')}`);
check("an old row that is no copy stays", r.out.includes("OLD_BUT_NEW"));
check("no built message or note is taken for the person's", !/already handled\) |compaction note, not/.test(r.out));
check("a compaction's summary is a mark, no message of the person", r.out.includes('System: "[summary of a compaction]"') && !r.out.includes("SUMMARY"));
r = restore(transcript(compacted), "--before-boundary");
check("--before-boundary leaves out what follows the last boundary", r.out.includes("ANSWER_B") && !r.out.includes("ANSWER_C"));
const isCopy = copyFilter();
check("before the first boundary nothing is a copy", !isCopy(user("x")) && !isCopy(user("x")));

// Builds before 3.9 wrote only pointers, and some versions of Claude Code gave the copies the compaction's own time.
const LONG = "A long question about the order table and the way its totals are counted, asked once.";
for (const [name, at] of [["with the time of the original", first[0].timestamp], ["with the time of the compaction", undefined]]) {
  const row = (r) => (at ? old(r, at) : r);
  r = restore(transcript([
    user(LONG), reply("ANSWER_LONG"), boundary(),
    row(user("This session is being continued from a previous conversation that ran out of context. SUMMARY")),
    row(user(`[L9] [L1] ${LONG.slice(0, 66)} ... once.`)), row(reply("[L2] ANSWER_LONG", { model: "<synthetic>" })),
    user("NEW_QUESTION"), user("[L1] typed by the person"), reply("NEW_ANSWER"),
  ]));
  check(`a message an older build shortened is left out, ${name}`, times(r.out, "A long question") === 1 && r.out.includes(LONG) && times(r.out, "ANSWER_LONG") === 1);
  check(`what the person typed after it stays as typed, ${name}`, r.out.includes('User: "[L1] typed by the person"') && r.out.includes("NEW_QUESTION") && r.out.includes("NEW_ANSWER"));
}
r = restore(transcript([
  user("yes"), reply("ONE"), boundary(), user("go on"), old(user("yes")), reply("TWO"),
]));
check("behind the first new row nothing is a copy", times(r.out, '"yes"') === 2);
const forked = [
  boundary(),
  old(user("This session is being continued from a previous conversation that ran out of context. SUMMARY_OF_ALL")),
  old(user("[L1] (already handled) FORK_QUESTION\n\n[L4] (already handled) FORK_SECOND")),
  old(reply("[L2] FORK_ANSWER\n\n…[3 tool steps omitted]…\n\n[L3] FORK_REPORT", { model: "<synthetic>" })),
  user("FORK_NEW"), reply("FORK_DONE"),
];
r = restore(transcript(forked));
check("a session forked after a compaction keeps the messages it got, without their marks",
  r.plain.includes('User: "FORK_QUESTION\n\nFORK_SECOND"') && r.plain.includes('"FORK_ANSWER\n\nFORK_REPORT"') && !/already handled\)|tool steps omitted/.test(r.out));
check("and its summary, since nothing else tells what was before", /System: "This session is being continued[^"]*SUMMARY_OF_ALL"/.test(r.out));

// ── 2b. what is not the person's, and what only looks like it is not ─────────

const PEER = 'Another Claude session sent a message:\n<teammate-message teammate_id="x">\nPEER_REPORT\n</teammate-message>\n\nThis came from another Claude session, not typed by your user.';
const MENTION = "Why does <task-notification>a pasted notice</task-notification> show up, and <teammate-message>this</teammate-message>, or <command-name>/x</command-name>?";
r = restore(transcript([
  user("start"), user(PEER), user("<task-notification>NOTICE</task-notification>"),
  { type: "user", timestamp: now(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: "s", content: "" }, { type: "text", text: "Tool loaded." }] } },
  user("SIDE_PROMPT", { isSidechain: true }), reply("done"), user(MENTION), user("<pasted_content id=\"1\">\nPASTE\n</pasted_content>"),
]));
check("reports of other agents, notices, a subagent's rows and tool notes are not the person's", !/PEER_REPORT|Another Claude session|NOTICE|SIDE_PROMPT|Tool loaded/.test(r.out));
check("a message that only mentions such tags is whole, a paste too", r.out.includes(`User: "${MENTION}"`) && r.out.includes("PASTE"));

// ── 2c. Codex ────────────────────────────────────────────────────────────────

const codexId = "019f0000-0000-7000-8000-00000000c0de";
const codexDir = path.join(HOME, ".codex", "sessions", "2026", "01", "01");
fs.mkdirSync(codexDir, { recursive: true });
const codexFile = path.join(codexDir, `rollout-2026-01-01T00-00-00-${codexId}.jsonl`);
const item = (payload) => ({ timestamp: now(), type: "response_item", payload });
const said = (role, text) => item({ type: "message", role, content: [{ type: role === "user" ? "input_text" : "output_text", text }] });
fs.writeFileSync(codexFile, [
  { timestamp: now(), type: "session_meta", payload: { id: codexId, cwd: "/tmp/visible-codex", source: "cli" } },
  said("user", ASK),
  ...reports.slice(0, 30).flatMap((t) => [said("assistant", t), item({ type: "function_call", name: "shell", arguments: '{"command":"TOOL_INPUT"}' }), item({ type: "function_call_output", output: "TOOL_OUTPUT" })]),
  { timestamp: now(), type: "compacted", payload: { message: "CODEX_SUMMARY" } },
  said("user", "after"),
].map((x) => JSON.stringify(x)).join("\n") + "\n");
r = restore(codexFile);
check("Codex: the person's message and all 30 reports of a turn are whole, tool traffic is not there",
  r.plain.includes(`User: "${ASK}"\n`) && reports.slice(0, 30).every((t) => times(r.plain, `"${t}"\n`) === 1) && !/TOOL_INPUT|TOOL_OUTPUT/.test(r.out));
check("Codex: each reply names the line of the rollout", r.out.includes('1. [L3] "Report 0') && r.out.includes(codexFile));
const hook = spawnSync("bash", [path.join(__dirname, "..", "hooks", "s-continue-after-compact.sh")], {
  env: { ...process.env, HOME, CODEX_HOME: path.join(HOME, ".codex") }, encoding: "utf8",
  input: JSON.stringify({ source: "compact", session_id: codexId, transcript_path: codexFile }),
});
const context = JSON.parse(hook.stdout || "{}").hookSpecificOutput?.additionalContext || "";
const restoreFile = (context.match(/\/\S+restore\.md/) || [])[0];
const full = restoreFile && fs.existsSync(restoreFile) ? fs.readFileSync(restoreFile, "utf8") : "";
check("Codex: the restore after a compaction holds every report whole", full.includes(ASK) && reports.slice(0, 30).every((t) => full.includes(t)), context.slice(0, 200));

// ── 3. the guard and the bound ───────────────────────────────────────────────

const { over, head, tail } = LIMITS.tooLong;
const long = (n) => "a".repeat(n - 3) + "END";
check("a message at the limit is whole", guard(long(over), 7) === long(over));
check("a longer one keeps a long start and end and names its line", guard(long(over + 1), 7) === `${"a".repeat(head)}..[${over + 1 - head - tail} chars omitted, read L7]..${long(tail)}`);
check("guarding twice changes nothing", guard(guard(long(over * 3), 7), 7) === guard(long(over * 3), 7));
check("a cut never splits a surrogate pair", !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(guard("a" + "😀".repeat(over), 1) + startOf("a" + "😀".repeat(over), 1)));
check("indent and dedent give the text back", dedent(indent(TRICKY)) === TRICKY && dedent(indent(ASK)) === ASK);
check("a queued message of the person only", queuedText(queued("x")) === "x" && queuedText(queued("x", { isMeta: true })) === null && queuedText(queued("x", { origin: { kind: "peer" } })) === null);

const many = Array.from({ length: 400 }, (_, i) => [user(`ask ${i} ${"u".repeat(1000)}`), reply(`said ${i} ${"r".repeat(1500)}`)]).flat();
const manyFile = transcript(many);
r = restore(manyFile);
const note = /\(To fit the restore, (\d+) older messages keep only their start and (\d+) are left out/.exec(r.out);
check("past the bound the text says how many are cut and left out", Boolean(note) && Number(note[1]) > 0 && Number(note[2]) > 0);
check("the newest are whole, the oldest gone", r.out.includes(`said 399 ${"r".repeat(1500)}`) && !r.out.includes("said 0 "));
check("the restore stays within its bound", estimateTokens(r.out) <= (LIMITS.restore.whole + LIMITS.restore.starts) * 1.05, `${estimateTokens(r.out)}`);
const half = restore(manyFile, "--sessions", "2");
check("--sessions 2 halves the bound", Math.abs(estimateTokens(half.out) / estimateTokens(r.out) - 0.5) < 0.05);
const turns = JSON.parse(restore(manyFile, "--turns").out);
check("--turns lists every message of the person with its line", turns.length === 400 && turns[2].line === 5 && turns[2].text.startsWith("ask 2 ") && turns[2].text.length === 300);
r = restore(manyFile, "--whole", "5,L7");
check("--whole keeps old turns whole", r.out.includes(`ask 2 ${"u".repeat(1000)}`) && r.out.includes(`said 3 ${"r".repeat(1500)}`) && !r.out.includes("said 4 "));
const fitted = fitNewestFirst([{ text: "old", line: 1 }, { text: "new", line: 2 }], { whole: 14, starts: 0 });
check("the older message gives way first", fitted.texts[0] === null && fitted.texts[1] === "new" && fitted.leftOut === 1);

// ── 4. one place for the limits ──────────────────────────────────────────────

const read = (rel) => fs.readFileSync(path.join(__dirname, "..", rel), "utf8");
check("the super-compact module reads the limits from the shared file", /^import '\.\.\/scripts\/lib\/visible-limits\.js'$/m.test(read("hooks/super-compact.ts")));
for (const rel of ["hooks/super-compact.ts", "scripts/lib/visible-text.js", "scripts/preprocess.js", "scripts/restore.js", "scripts/restore-ledger.js"])
  check(`${rel} holds no limit of its own`, !/\b(16_?000|11_?000|80_?000, starts|over: \d|head: \d|tail: \d)/.test(read(rel).replace(/IMMEDIATE_MAX_TOKENS = 16_000/, "")));

fs.rmSync(HOME, { recursive: true, force: true });
console.log(`\nvisible-text gate: ${failures ? `${failures} FAIL` : "PASS"}`);
process.exit(failures ? 1 : 0);
