#!/usr/bin/env node
/**
 * test-transcript-lines.js — gate for scripts/transcript-lines.js, the line pointers super-compact
 * puts on the messages it hands back.
 *
 * Runs against a synthetic transcript under a throwaway HOME. Pins: the path is resolved from the
 * cwd with every non-alphanumeric char replaced by '-'; a session filed under another project dir
 * is still found; line numbers are 1-based JSONL lines; only rows after the last compaction boundary
 * are printed, so the output of a very long session stays small; what the person typed is marked; the covered span and at least five exchanges come from originals across boundaries; a row without
 * text carries its tool id; each assistant content block row stands alone; head is the first 120 chars
 * with whitespace collapsed; a message a person queued comes whole, a queued notification does not; a
 * missing transcript exits 1.
 *
 * Usage: node scripts/test-transcript-lines.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const SCRIPT = path.join(__dirname, "transcript-lines.js");

let failures = 0;
function check(name, cond, detail) {
  if (!cond) failures++;
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond || !detail ? "" : `\n       ${detail}`}`);
}

const HOME = fs.mkdtempSync(path.join(os.tmpdir(), "sts-lines-"));
const CWD = "/Users/test/my_proj.v2";
const SID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
const projDir = path.join(HOME, ".claude", "projects", "-Users-test-my-proj-v2");
fs.mkdirSync(projDir, { recursive: true });

const queued = (commandMode, prompt) => ({ type: "attachment", attachment: { type: "queued_command", commandMode, prompt } });
const rows = [
  { type: "user", message: { role: "user", content: "before the last boundary" } },
  queued("prompt", "queued before the last boundary"),
  { type: "system", subtype: "compact_boundary" },
  { type: "user", message: { role: "user", content: "first   question\n\nwith gaps" } },
  { type: "user", isMeta: true, message: { role: "user", content: "meta row" } },
  { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "block one" }] } },
  { type: "assistant", message: { role: "assistant", content: [{ type: "tool_use", id: "t1", name: "Bash", input: {} }] } },
  { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t1", content: "out" }] } },
  queued("prompt", "typed  while\nit worked"),
  queued("prompt", [{ type: "text", text: "with a picture" }, { type: "image" }]),
  queued("task-notification", "<task-notification>done</task-notification>"),
  { type: "assistant", message: { role: "assistant", content: [{ type: "text", text: "x".repeat(300) }] } },
  { type: "user", message: { role: "user", content: [{ type: "tool_result", tool_use_id: "t2", content: "o" }, { type: "text", text: "typed while running" }] } },
];
fs.writeFileSync(path.join(projDir, `${SID}.jsonl`), rows.map((r) => JSON.stringify(r)).join("\n") + "\nnot json\n");

function run(args, env = {}) {
  const r = spawnSync("node", [SCRIPT, ...args], { env: { ...process.env, CLAUDE_CONFIG_DIR: "", HOME, ...env }, encoding: "utf8" });
  return { code: r.status, out: r.stdout, err: r.stderr };
}

const direct = run([SID, CWD]);
check("exits 0 for a resolvable transcript", direct.code === 0, direct.err);
const parsed = JSON.parse(direct.out || "{}");
check("path resolved from the cwd", parsed.path === path.join(projDir, `${SID}.jsonl`), parsed.path);
const got = (parsed.rows || []).map((r) => `${r.line}:${r.role}:${r.head}${r.tool ? `#${r.tool}` : ""}${r.typed ? "!typed" : ""}`);
const want = ["4:user:first question with gaps!typed", "5:user:meta row", "6:assistant:block one", "7:assistant:#t1", "8:user:#t1", `12:assistant:${"x".repeat(120)}`, "13:user:typed while running!typed"];
check("rows since the last boundary: 1-based lines, what the person typed marked, tool ids, head collapsed and cut to 120", JSON.stringify(got) === JSON.stringify(want), JSON.stringify(got));
const sent = JSON.stringify([{ line: 9, text: "typed  while\nit worked" }, { line: 10, text: "with a picture" }]);
check("messages the person queued come whole; notifications do not", JSON.stringify(parsed.queued) === sent, JSON.stringify(parsed.queued));

// ── the last exchanges ──
const EX_SID = "dddddddd-bbbb-cccc-dddd-eeeeeeeeeeee";
let clock = 0;
const at = () => new Date(Date.UTC(2026, 0, 1) + 1000 * clock++).toISOString();
const person = (text, more = {}) => ({ type: "user", timestamp: at(), message: { role: "user", content: text }, ...more });
const text = (id, body, model = "m") => ({ type: "assistant", timestamp: at(), message: { id, model, role: "assistant", content: [{ type: "text", text: body }] } });
const use = (id) => ({ type: "assistant", timestamp: at(), message: { id, model: "m", role: "assistant", content: [{ type: "tool_use", id: `u-${id}`, name: "Bash", input: {} }] } });
const result = (id, more = []) => ({ type: "user", timestamp: at(), message: { role: "user", content: [{ type: "tool_result", tool_use_id: `u-${id}`, content: "out" }, ...more] } });
/** A compaction: its boundary, the summary, the copies it writes with their own older time, one of them built. */
const compaction = (copies) => [
  { type: "system", subtype: "compact_boundary", timestamp: at() },
  person("This session is being continued from a previous conversation that ran out of context. S"),
  ...copies,
];
function exchangesFor(list) {
  fs.writeFileSync(path.join(projDir, `${EX_SID}.jsonl`), list.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const out = JSON.parse(run([EX_SID, CWD]).out).exchanges;
  return out.map((x) => `${x.person.map((p) => `${p.line}:${p.text}`).join("+")}=>${x.answer ? `${x.answer.line}:${x.answer.text}` : "open"}`);
}
const same = (name, list, wanted) => {
  const out = exchangesFor(list);
  check(name, JSON.stringify(out) === JSON.stringify(wanted), JSON.stringify(out));
};
same("an exchange: what the person typed in a row, and the first text whose response called no tool; later reports are not it", [
  person("one"), text("a", "let me look"), use("a"), result("a"), { ...queued("prompt", "and this"), timestamp: at() }, text("b", "part one"), text("b", "part two"),
  person("<task-notification>x</task-notification>"), text("c", "a report"), person("scheduled", { isMeta: true }), text("d", "another report"),
  person("two"), text("e", "on it"), use("e"),
], ["1:one+5:and this=>6:part one\npart two", "12:two=>open"]);
same("not typed: notices, agents, reminders, local commands, interruptions, host errors, another origin", [
  person("one"), text("a", "API Error", "<synthetic>"), text("b", "answer"), person('<teammate-message from="b">x</teammate-message>'), person("Another Claude session sent a message:\n<cross-session-message>x</cross-session-message>"),
  person("<system-reminder>x</system-reminder>"), person("<command-name>/login</command-name>"), person("<local-command-stdout>x</local-command-stdout>"), person("[Request interrupted by user]"),
  person("text of a producer", { origin: { kind: "task-notification" } }), person("<command-message>skill</command-message>", { origin: { kind: "human" } }),
], ["1:one=>3:answer", "11:<command-message>skill</command-message>=>open"]);
same("words typed on the row of a tool result are the person's", [person("one"), text("a", "x"), use("a"), result("a", [{ type: "text", text: "stop that" }])], ["1:one+4:stop that=>open"]);

const q1 = person("q1");
const a1 = text("a1", "to q1");
const old = [q1, a1, person("q2"), text("a2", "to q2")];
const copies = [person("[L1] (already handled) q1"), text("s", "[L2] to q1", "<synthetic>"), old[2], old[3]];
same("a compaction's copies are not new exchanges: each stands once, with the line of the original", [...old, ...compaction(copies), text("w", "working"), use("w")], ["1:q1=>2:to q1", "3:q2=>4:to q2"]);
const copiedRows = JSON.parse(run([EX_SID, CWD]).out).exchanges;
check("live copies point back to originals by line marker or preserved timestamp",
  copiedRows[0].person[0].liveLine === 7 && copiedRows[0].answer.liveLine === 8 &&
  copiedRows[1].person[0].liveLine === 9 && copiedRows[1].answer.liveLine === 10);
same("an unnumbered rebuild at compaction time has one source", [
  q1, a1, ...compaction([]), person("(already handled) q1"), text("s", "to q1", "<synthetic>"),
], ["1:q1=>2:to q1"]);
check("an unnumbered marked copy with a new timestamp still links to the source",
  JSON.parse(run([EX_SID, CWD]).out).exchanges[0].person[0].liveLine === 5);
const autonomous = (n) => Array.from({ length: n }, (_, i) => [...compaction(copies), text(`w${i}`, `report ${i}`)]).flat();
same("they are found across many compactions without a word of the person", [...old, ...autonomous(7)], ["1:q1=>2:to q1", "3:q2=>4:to q2"]);
const many = Array.from({ length: 6 }, (_, i) => [person(`n${i}`), text(`m${i}`, `to n${i}`)]).flat();
const late = exchangesFor([...old, ...autonomous(7), ...many]);
check("all six exchanges in the current span are kept", late.length === 6 && late[0].includes("n0=>") && late[5].includes("n5=>"), JSON.stringify(late));
const lateRows = JSON.parse(run([EX_SID, CWD]).out);
check("the latest boundary and both original timestamps are present", lateRows.boundaryLine === 47 && lateRows.lineCount === old.length + 7 * 7 + many.length &&
  lateRows.exchanges[0].person[0].timestamp === many[0].timestamp && lateRows.exchanges[0].answer.timestamp === many[1].timestamp);
const beforeLate = JSON.parse(run([EX_SID, CWD, "53"]).out);
check("new live exchanges do not displace covered ones", beforeLate.exchanges[0].person[0].line === 1);

const across = exchangesFor([person("before"), ...compaction([]), person("follow up"), text("end", "done"), ...many]);
check("a follow-up in the covered span keeps its earlier question", across.length === 7 && across[0].includes("before+") && across[0].includes("follow up=>"));

const spanning = exchangesFor([person("open"), ...Array.from({ length: 6 }, () => compaction([])).flat(),
  person("follow up"), text("done", "answer"), ...many]);
check("an exchange starting before the window survives even with more than five current exchanges",
  spanning.length === 7 && spanning[0].startsWith("1:open+") && spanning[0].includes("follow up=>"), JSON.stringify(spanning));

// Each boundary can carry a different copy whose original precedes the four-span window.
// Four genuine new pairs plus one mistaken copy would wrongly suppress the full read.
for (let i = 0; i < 4; i++) {
  const first = [person("original"), text("r", "original answer")];
  const rebuilt = [person("[L1] (already handled) original"), text("s", "[L2] original answer", "<synthetic>")];
  const spans = Array.from({ length: 4 }, (_, k) => [
    ...compaction(k === i ? rebuilt : []), person(`real${k}`), text(`a${k}`, `reply${k}`),
  ]).flat();
  const got = exchangesFor([...first, ...spans]);
  check(`rebuilt rows after window boundary ${i + 1} cannot fill the fifth slot`, got.length === 5 &&
    got[0] === "1:original=>2:original answer" && got.slice(1).every((x, k) => x.includes(`real${k}=>`)), JSON.stringify(got));
}

same("in a session forked after a compaction the built messages are the originals", [...compaction([person("[L90] (already handled) q1"), text("s", "[L91] to q1", "<synthetic>")]), person("new")], ["3:q1=>4:to q1", "5:new=>open"]);
// A rebuild that could not read the transcript has no [L{n}]: the replies stand plain, as <synthetic>.
const plainCopies = [person("(already handled) q1"), text("s", "to q1", "<synthetic>"), person("(already handled) q2"), text("s", "to q2", "<synthetic>")];
const fork = compaction(plainCopies);
check("rebuilt replies retain timestamps from before their boundary", plainCopies.every(row => row.timestamp < fork[0].timestamp));
same("in a fork of a session whose rebuild had no pointers, an answered question stays answered", fork, ["3:q1=>4:to q1", "5:q2=>6:to q2"]);
const apiError = { ...text("s", "API Error", "<synthetic>"), isApiErrorMessage: true };
same("there a host's line is no answer, and texts below a question without the mark do not answer it", [
  ...compaction([person("(already handled) q1"), apiError, text("msg_1", "No response requested.", "<synthetic>"), text("s", "to q1", "<synthetic>"), person("q2"), text("s", "line 1", "<synthetic>")]),
], ["3:q1=>6:to q1", "7:q2=>open"]);
same("nor is a host's line written after the compaction", [...compaction([person("(already handled) q1")]), text("s", "a host line", "<synthetic>"), text("w", "working")], ["3:q1=>5:working"]);

// The host gives "No response requested." a plain id as well (20 of 20 in real transcripts), not only msg_.
same("nor is a host's line with a plain id that the compaction kept", [...compaction([person("(already handled) q1"), text("5f0c", "No response requested.", "<synthetic>"), text("w", "to q1")])], ["3:q1=>5:to q1"]);

const elsewhere = run([SID, "/some/other/cwd"]);
check("session under another project dir is found by id", elsewhere.code === 0 && JSON.parse(elsewhere.out).path === parsed.path, elsewhere.err);

const SEPARATOR_SID = "cccccccc-bbbb-cccc-dddd-eeeeeeeeeeee";
fs.writeFileSync(path.join(projDir, `${SEPARATOR_SID}.jsonl`), [{ type: "user", message: { role: "user", content: "a\u2028b\rc" } }, rows[3]].map((r) => JSON.stringify(r)).join("\n") + "\n");
const separated = JSON.parse(run([SEPARATOR_SID, CWD]).out || "{}");
check("a U+2028 inside a row does not count as a line", JSON.stringify((separated.rows || []).map((r) => r.line)) === "[1,2]", JSON.stringify(separated.rows));

// A launcher with one config dir per account keeps the transcript outside ~/.claude.
const OTHER = path.join(HOME, "account-1");
const OTHER_SID = "bbbbbbbb-bbbb-cccc-dddd-eeeeeeeeeeee";
const otherFile = path.join(OTHER, "projects", "-Users-test-my-proj-v2", `${OTHER_SID}.jsonl`);
fs.mkdirSync(path.dirname(otherFile), { recursive: true });
fs.writeFileSync(otherFile, JSON.stringify(rows[3]) + "\n");
const byEnv = run([OTHER_SID, CWD], { CLAUDE_CONFIG_DIR: OTHER });
check("session under CLAUDE_CONFIG_DIR is found", byEnv.code === 0 && JSON.parse(byEnv.out).path === otherFile, byEnv.err);
const superDir = path.join(HOME, ".claude", "super-token-saver-data", ".super-compact");
fs.mkdirSync(superDir, { recursive: true });
const seenFile = path.join(superDir, `${OTHER_SID}.seen.json`);
fs.writeFileSync(seenFile, JSON.stringify({ tokens: 1, transcript: otherFile }));
const bySeen = run([OTHER_SID, "/unrelated"]);
check("the path the watcher's hook was given is used, without the variable", bySeen.code === 0 && JSON.parse(bySeen.out).path === otherFile, bySeen.err);
fs.writeFileSync(seenFile, JSON.stringify({ tokens: 1, transcript: `${otherFile}.gone` }));
check("a recorded path that is gone falls back to the roots", run([OTHER_SID, CWD], { CLAUDE_CONFIG_DIR: OTHER }).code === 0);

const missing = run(["ffffffff-0000-0000-0000-000000000000", CWD]);
check("missing transcript exits 1 with a message", missing.code === 1 && missing.err.includes("not found"), missing.err);

const usage = run([]);
check("missing arguments exit 1", usage.code === 1, usage.err);

fs.rmSync(HOME, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILED` : "\nPASS");
process.exit(failures ? 1 : 0);
