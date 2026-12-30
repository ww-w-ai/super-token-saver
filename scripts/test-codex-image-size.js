#!/usr/bin/env node
/**
 * test-codex-image-size.js — a picture or a sound in a tool result must not start the preparation.
 *
 * A picture stands in a rollout as base64, one million characters and more, and costs the model about 2,000
 * tokens. The rows behind the last response are counted from their JSON, so a hook that runs between that
 * result and the next usage record sees a conversation hundreds of thousands of tokens too large. The
 * summary is then written far too early, stays until the compaction, and everything after it comes back.
 *
 * Usage: node scripts/test-codex-image-size.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const W = require("./precompact-watch.js");
// Synthetic sessions never inherit the test runner's Codex command line.
const decide = (args) => W.decide({ ...args, readLaunch: () => ({ isRead: false, unread: require("./lib/codex-launch.js").NOT_FOUND }) });

let failures = 0;
function check(name, cond, detail) {
  if (!cond) failures++;
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond ? "" : `\n       ${JSON.stringify(detail)}`}`);
}

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sts-codex-image-")));
const ROLLOUT = path.join(ROOT, ".codex", "sessions", "2026", "12", "26", "rollout-x.jsonl");
fs.mkdirSync(path.dirname(ROLLOUT), { recursive: true });
fs.writeFileSync(path.join(ROOT, ".codex", "config.toml"), "model_auto_compact_token_limit = 479600\n");

let clock = Date.parse("2026-12-26T00:00:00Z");
const row = (type, payload) => ({ timestamp: new Date((clock += 1000)).toISOString(), type, payload });
const item = (payload) => row("response_item", payload);
const open = () => [row("session_meta", { id: "s", cwd: ROOT }), row("turn_context", { model: "gpt-6-astra" }), count(20000)];
const call = (id, name) => item({ type: "function_call", name, arguments: "{}", call_id: id });
const usage = (input) => row("token_usage_record", { response_id: "r", usage: { input_tokens: input, output_tokens: 100, total_tokens: input + 100 } });
const count = (input) => row("event_msg", { type: "token_count", info: { last_token_usage: { input_tokens: input, output_tokens: 100, total_tokens: input + 100 }, model_context_window: 828400 } });
const picture = (id) => item({ type: "function_call_output", call_id: id, output: [{ type: "input_image", image_url: `data:image/png;base64,${"A".repeat(3_700_000)}` }] });

/** What the watcher does at the end of tool `b`, whose own result `response` is not written yet. */
function atToolEnd(rows, response = "ok") {
  fs.rmSync(path.join(ROOT, ".claude"), { recursive: true, force: true });
  fs.writeFileSync(ROLLOUT, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const result = decide({
    input: { hook_event_name: "PostToolUse", session_id: "s", transcript_path: ROLLOUT, cwd: ROOT, turn_id: "t", tool_use_id: "b", tool_response: response },
    env: { SUPER_TOKEN_SAVER_CODEX_SYSTEM: path.join(ROOT, "etc") }, home: ROOT, now: (clock += 1000), launch: () => {},
  });
  const { tokens: withResponse } = JSON.parse(fs.readFileSync(W.seenPath(ROOT, "s"), "utf8"));
  return { result, tokens: W.measureTranscript(ROLLOUT, W.codexContextTokens).tokens, withResponse };
}
const isRight = ({ result, tokens }) => result === "below" && tokens < 60000;

const parallel = atToolEnd([...open(), call("a", "view_image"), call("b", "exec"), usage(30000), picture("a")]);
check("two calls of one response: the picture is written while the other tool still runs", isRight(parallel), parallel);

const streaming = atToolEnd([...open(), call("a", "view_image"), usage(30000), picture("a"), count(30000), call("b", "exec")]);
check("the next response's tool ends before its usage record is written", isRight(streaming), streaming);

const older = atToolEnd([...open(), call("a", "view_image"), picture("a"), count(30000), call("b", "exec")]);
check("a Codex without usage records: the step behind every picture", isRight(older), older);

const base64 = "A".repeat(3_700_000);
const sent = atToolEnd([...open(), usage(30000), count(30000), item({ type: "message", role: "user", content: [{ type: "input_text", text: "look" }, { type: "input_image", image_url: `data:image/png;base64,${base64}` }] })]);
check("a picture the person sends", isRight(sent) && sent.tokens > 31000, sent);

const drawn = atToolEnd([...open(), usage(30000), count(30000), item({ type: "image_generation_call", id: "g", status: "completed", result: base64 }), call("b", "exec")]);
check("a picture Codex draws in the response still running", isRight(drawn) && drawn.tokens > 31000, drawn);

const own = atToolEnd([...open(), call("b", "view_image"), usage(30000)], { content: [{ type: "image", data: base64, mimeType: "image/png" }] });
check("a picture in the result the hook is given", own.result === "below" && own.withResponse > 31000 && own.withResponse < 33000, own);

const sound = atToolEnd([...open(), call("a", "record"), call("b", "exec"), usage(30000), item({ type: "function_call_output", call_id: "a", output: [{ type: "input_audio", audio_url: `data:audio/wav;base64,${base64}` }] })]);
check("a sound in a tool result", isRight(sound) && sound.tokens > 31000, sound);

const heard = atToolEnd([...open(), call("b", "record"), usage(30000)], { content: [{ type: "audio", data: base64, mimeType: "audio/wav" }] });
check("a sound in the result the hook is given", heard.result === "below" && heard.withResponse > 31000 && heard.withResponse < 33000, heard);

const text = atToolEnd([...open(), call("a", "exec"), usage(30000), item({ type: "function_call_output", call_id: "a", output: [{ type: "input_text", text: "x".repeat(40000) }, { type: "input_image", image_url: `data:image/png;base64,${base64}` }] })]);
check("the text beside a picture counts by its length, the picture by its flat price", text.tokens > 42000 && text.tokens < 43000, text);

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
