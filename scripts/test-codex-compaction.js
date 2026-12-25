#!/usr/bin/env node
/**
 * test-codex-compaction.js — gate for super-compact on Codex: it behaves as on Claude Code in everything
 * that needs no hooks module.
 *
 * Pins: the point is the one Codex compacts at (configured limit capped by 90% of the full window, the
 * window the rollout reports being 95% of it; profile, project, command line, scope, turn end, what an
 * earlier compaction of the session showed); the size of the context counts tool results the last request
 * did not hold; the preparation starts by the same rule as on Claude Code; behind a compaction stand the
 * prepared summary, the last five exchanges only when the person typed nothing after it, and everything
 * after it with tool results; a message Codex itself kept comes back by its start only; a compaction of a
 * subagent does not use its parent's summary; both hosts load one file of rules.
 *
 * Usage: node scripts/test-codex-compaction.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const W = require("./precompact-watch.js");
const { codexPoint, launchOptions } = require("./lib/codex-limit.js");

let failures = 0;
function check(name, cond, detail) {
  if (!cond) failures++;
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond || detail === undefined ? "" : `\n       ${typeof detail === "string" ? detail : JSON.stringify(detail)}`}`);
}

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sts-codex-compaction-")));
const HOME = path.join(ROOT, "home");
const CHOME = path.join(ROOT, "account-b");
const CWD = path.join(ROOT, "proj", "sub");
const SID = "01a188af-0000-7000-8000-000000000001";
const ROLLOUT = path.join(CHOME, "sessions", "2026", "12", "26", `rollout-2026-12-26T00-00-00-${SID}.jsonl`);
for (const d of [path.join(HOME, ".claude"), path.dirname(ROLLOUT), CWD, path.join(ROOT, "proj", ".git")]) fs.mkdirSync(d, { recursive: true });

// ── rows of a rollout ──
let clock = Date.parse("2026-12-26T00:00:00Z");
const row = (type, payload) => ({ timestamp: new Date((clock += 1000)).toISOString(), type, payload });
const item = (payload) => row("response_item", payload);
const meta = (extra = {}) => row("session_meta", { id: SID, session_id: SID, cwd: CWD, timestamp: "2026-12-26T00:00:00Z", ...extra });
const turn = (model = "gpt-6-astra", comp_hash = "3000") => row("turn_context", { model, comp_hash, cwd: CWD });
const user = (text) => item({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const says = (text) => item({ type: "message", role: "assistant", content: [{ type: "output_text", text }] });
const call = (id, name, args) => item({ type: "function_call", name, arguments: JSON.stringify(args), call_id: id });
const result = (id, output) => item({ type: "function_call_output", call_id: id, output });
const usage = (input, output = 0, response_id = "r") => row("token_usage_record", { response_id, usage: { input_tokens: input, output_tokens: output, total_tokens: input + output } });
const count = (input, output = 0, window = 828400) => row("event_msg", { type: "token_count", info: { last_token_usage: { input_tokens: input, output_tokens: output, total_tokens: input + output }, model_context_window: window } });
const compacted = (kept = [], response_id = "c") => row("compacted", { message: "", replacement_history: [...kept.map((t) => ({ type: "message", role: "user", content: [{ type: "input_text", text: t }] })), { type: "compaction", encrypted_content: "x" }], compaction_response_id: response_id });
const done = () => row("event_msg", { type: "task_complete" });
const write = (rows, file = ROLLOUT) => { fs.writeFileSync(file, rows.map((r) => JSON.stringify(r)).join("\n") + "\n"); return file; };
const lineOf = (rows, r) => rows.indexOf(r) + 1;
const config = (text, name = "config.toml") => fs.writeFileSync(path.join(CHOME, name), text);

// ── the point ──
{
  const env = { CODEX_HOME: "/nowhere", SUPER_TOKEN_SAVER_CODEX_SYSTEM: path.join(ROOT, "etc") };
  const point = (over = {}) => codexPoint({ env, home: HOME, cwd: CWD, transcript: ROLLOUT, model: "gpt-6-astra", window: 828400, launch: {}, ...over });
  config("");
  check("without a setting: 90% of the full window, of which the rollout reports 95%", point().threshold === 784800, point());
  config("model_auto_compact_token_limit = 479_600 # mine\n[features]\nmodel_auto_compact_token_limit = 9\n");
  check("the configured limit, read from the home the rollout lies in", point().threshold === 479600 && point().source === "codex-config", point());
  config("model_auto_compact_token_limit = 820000\n");
  check("a limit over 90% of the window is capped, as Codex caps it", point().threshold === 784800, point());
  config("model_auto_compact_token_limit = 479600\n");
  config("model_auto_compact_token_limit = 300000\n", "deep.config.toml");
  check("the profile the session was started with", point({ launch: { profile: "deep" } }).threshold === 300000);
  check("a -c on the command line wins over it", point({ launch: { profile: "deep", overrides: { model_auto_compact_token_limit: "250000" } } }).threshold === 250000);
  fs.mkdirSync(path.join(ROOT, "proj", ".codex"), { recursive: true });
  fs.writeFileSync(path.join(ROOT, "proj", ".codex", "config.toml"), "model_auto_compact_token_limit = 200000\n");
  check("a project not trusted does not count", point().threshold === 479600);
  config(`model_auto_compact_token_limit = 479600\n[projects."${path.join(ROOT, "proj")}"]\ntrust_level = "trusted"\n`);
  check("a trusted project's own limit does", point().threshold === 200000, point());
  fs.rmSync(path.join(ROOT, "proj", ".codex"), { recursive: true });
  config("");
  fs.writeFileSync(path.join(CHOME, "models_cache.json"), JSON.stringify({ models: [{ slug: "gpt-6-astra", effective_context_window_percent: 90, auto_compact_token_limit: 111000 }, { slug: "gpt-6-sol", effective_context_window_percent: 92 }] }));
  check("the model's own limit", point().threshold === 111000, point());
  check("the model's own share of the window it may use", point({ model: "gpt-6-sol", window: 460000 }).threshold === 450000);
  fs.rmSync(path.join(CHOME, "models_cache.json"));
  config('model_auto_compact_token_limit = 200000\nmodel_auto_compact_token_limit_scope = "body_after_prefix"\n');
  check("a limit that counts only what came after the first request", point({ prefix: () => 45000 }).threshold === 245000, point({ prefix: () => 45000 }));
  check("and never past the window the model may use", point({ prefix: () => 700000 }).threshold === 828400);
  config("model_post_turn_compact_threshold_percent = 50\n");
  check("a compaction at the end of a turn comes at that share of the usable window", point().threshold === 414200, point());
  config("");
  check("no window known: no point, and nothing is started for a guess", point({ window: undefined }).threshold === undefined && W.armPoint(undefined) === Infinity);

  check("the command line of the running Codex", JSON.stringify(launchOptions("/opt/bin/codex -p deep -c model_auto_compact_token_limit=250_000 -c model=\"x\"")) === JSON.stringify({ profile: "deep", overrides: { model_auto_compact_token_limit: "250_000" } }), launchOptions("/opt/bin/codex -p deep -c model_auto_compact_token_limit=250_000 -c model=\"x\""));
  check("another program's command line says nothing", launchOptions("/bin/sh -c node x.js") === undefined);
}

// ── the size of the context ──
{
  const size = (rows) => W.measureTranscript(write(rows), W.codexContextTokens).tokens;
  const big = "x".repeat(40000);
  check("a result written before the count of the request that lacked it is counted",
    size([meta(), turn(), call("a", "exec", {}), usage(100000, 500), result("a", big), count(100000, 500)]) >= 110000);
  check("the same without usage records (older Codex)",
    size([meta(), turn(), call("a", "exec", {}), result("a", big), count(100000, 500)]) >= 110000);
  check("right behind a compaction the size before it does not stand any more",
    size([meta(), turn(), usage(480000, 500), count(480000, 500), usage(484000, 4000, "c"), compacted([], "c"), row("event_msg", { type: "token_count", info: { last_token_usage: { input_tokens: 0, output_tokens: 0, total_tokens: 55000 }, model_context_window: 828400 } })]) < 60000);
}

// ── start, moved point, earlier compactions, next preparation ──
{
  const env = { SUPER_TOKEN_SAVER_CODEX_SYSTEM: path.join(ROOT, "etc") };
  const marker = W.markerPath(HOME, SID);
  let started = 0;
  const hook = (rows, event = "PostToolUse") => {
    write(rows);
    return W.decide({ input: { hook_event_name: event, session_id: SID, transcript_path: ROLLOUT, cwd: CWD }, env, home: HOME, now: (clock += 1000), launch: () => { started++; } });
  };
  const reset = () => { for (const f of [marker, W.seenPath(HOME, SID), W.observedPath(HOME)]) fs.rmSync(f, { force: true }); };
  const at = (tokens, model) => [meta(), turn(model), usage(tokens), count(tokens)];

  config("model_auto_compact_token_limit = 479600\n");
  reset();
  check("start: 10% before the point", hook(at(431000)) === "below" && hook(at(432000)) === "armed");
  config("model_auto_compact_token_limit = 200000\n");
  reset();
  check("start: at least 30,000 before it", hook(at(169000)) === "below" && hook(at(170500)) === "armed");
  config("model_auto_compact_token_limit = 40000\n");
  reset();
  check("start: never under half of it", hook(at(19000)) === "below" && hook(at(20500)) === "armed");

  config("model_auto_compact_token_limit = 200000\n");
  reset();
  hook(at(171000));
  fs.writeFileSync(marker, JSON.stringify({ ...JSON.parse(fs.readFileSync(marker, "utf8")), status: "ready", summary: "s", coveredLine: 3 }));
  config("model_auto_compact_token_limit = 479600\n");
  check("a point that moved within the session: the early summary is made again at the new start", hook(at(172000)) === "rearmed" && hook(at(432000)) === "armed");

  const first = at(478000);
  const after = (rest) => [...first, usage(484000, 4000, "c"), compacted([], "c"), ...rest];
  reset();
  hook(first);
  check("a compaction in the rollout: the next preparation is started again", hook(after([says("x"), usage(50000), count(50000)])) === "rearmed" && hook(after([says("x"), usage(440000), count(440000)])) === "armed");

  const early = (rest, m1, m2) => [meta(), turn(m1), usage(300000), count(300000), usage(303000, 4000, "c"), ...(m2 ? [turn(m2)] : []), compacted([], "c"), ...rest];
  reset();
  hook(at(300000));
  hook(early([says("x"), usage(50000), count(50000)]));
  check("a session that really compacted at 303,000 is prepared for that, whatever the files say", hook(early([says("x"), usage(275000), count(275000)])) === "armed");
  check("and the marker says where the point came from", JSON.parse(fs.readFileSync(marker, "utf8")).thresholdSource === "observed");
  reset();
  hook(at(300000));
  hook(early([done(), user("next"), says("x"), usage(50000), count(50000)]));
  check("a /compact says nothing about the point", hook(early([done(), user("next"), says("x"), usage(275000), count(275000)])) === "below");
  reset();
  hook(at(300000));
  hook(early([says("x"), usage(50000), count(50000)], "gpt-6-astra", "gpt-6-sol"));
  check("nor does one because the model changed", hook(early([says("x"), usage(275000), count(275000)], "gpt-6-astra", "gpt-6-sol")) === "below");
  reset();

  config('model_auto_compact_token_limit = 200000\nmodel_auto_compact_token_limit_scope = "body_after_prefix"\n');
  const scoped = (tokens) => [...first, compacted([], "c"), says("x"), usage(60000), count(60000), says("y"), usage(tokens), count(tokens)];
  check("a limit without its prefix, off the rollout: the first request behind the compaction counts", hook(scoped(229000)) === "below" && hook(scoped(230500)) === "armed");
  config("model_auto_compact_token_limit = 479600\n");
  reset();
}

// ── what stands after a compaction ──
{
  const marker = W.markerPath(HOME, SID);
  const HOOK = path.join(__dirname, "..", "hooks", "s-continue-after-compact.sh");
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  /** Runs the after-compact hook as Codex does; `summary` is the prepared one, covering up to `covered`. */
  const restore = (rows, { covered, transcript = ROLLOUT, file = ROLLOUT, status = "ready" } = {}) => {
    write(rows, file);
    fs.rmSync(marker, { force: true });
    if (covered !== undefined) fs.writeFileSync(marker, JSON.stringify({ status, host: "codex", summary: "## A\nOUR_SUMMARY\n## B\nx", coveredLine: covered, transcript }));
    const run = spawnSync("bash", [HOOK], { input: JSON.stringify({ source: "compact", session_id: SID, transcript_path: file }), encoding: "utf8", env: { ...process.env, HOME, CODEX_HOME: CHOME } });
    try { return JSON.parse(run.stdout).hookSpecificOutput.additionalContext; } catch { return `no output: ${run.stderr}`; }
  };
  const times = (text, needle) => text.split(needle).length - 1;

  const exchanges = Array.from({ length: 7 }, (_, i) => [user(`QUESTION_${i} ${"please look at this in detail ".repeat(4)}END_${i}`), says(`ANSWER_${i} done`), usage(1000)]).flat();
  const asked = exchanges.filter((r) => r.payload.role === "user").map((r) => r.payload.content[0].text);
  const longResult = `RESULT_HEAD ${"r".repeat(20000)} RESULT_TAIL`;
  const covered = [says("STEP_BEFORE"), call("b", "exec", { cmd: "OLD_CALL" }), result("b", "OLD_RESULT")];
  const work = [says("STEP_AFTER"), call("w", "exec", { cmd: "NEW_CALL" }), result("w", longResult)];

  const last = user("THE_LAST_REQUEST build it");
  const auto = [meta(), turn(), ...exchanges, last, ...covered, ...work, compacted([...asked, "THE_LAST_REQUEST build it"])];
  const out = restore(auto, { covered: lineOf(auto, covered[2]) });
  check("the prepared summary stands there once", times(out, "OUR_SUMMARY") === 1, out.slice(0, 400));
  check("everything after it word for word, tool results included", out.includes("STEP_AFTER") && out.includes("NEW_CALL") && out.includes(longResult));
  check("nothing of what it covers", !out.includes("STEP_BEFORE") && !out.includes("OLD_CALL") && !out.includes("OLD_RESULT"));
  check("the person typed nothing after it: the last five exchanges stand before the work",
    [3, 4, 5, 6].every((i) => out.includes(`ANSWER_${i} done`) && out.indexOf(`ANSWER_${i}`) < out.indexOf("STEP_AFTER")) && out.includes("THE_LAST_REQUEST") && !out.includes("ANSWER_2"));
  check("a message Codex kept itself comes back by its start only", out.includes("QUESTION_5") && !out.includes("END_5"));
  check("an answered one is marked as such, the open one is not", /\(already handled\)[^\n]*QUESTION_6/.test(out) && !/\(already handled\)[^\n]*THE_LAST_REQUEST/.test(out));
  check("the summary is used up", JSON.parse(fs.readFileSync(marker, "utf8")).status === "consumed");
  check("where the originals are, and no order to read a file first", out.includes(ROLLOUT) && !out.includes("Read this file in full"));

  const dropped = [...auto.slice(0, -1), compacted(asked.slice(-1))];
  check("a message Codex did not keep comes back whole", restore(dropped, { covered: lineOf(dropped, covered[2]) }).includes("END_5"));

  const typed = [meta(), turn(), ...exchanges, ...covered, says("STEP_AFTER"), user("TYPED_BEHIND now"), says("REPLY_BEHIND"), compacted([...asked, "TYPED_BEHIND now"])];
  const typedOut = restore(typed, { covered: lineOf(typed, covered[2]) });
  check("the person typed after it: no older exchange comes back", !typedOut.includes("ANSWER_6") && typedOut.includes("TYPED_BEHIND") && typedOut.includes("REPLY_BEHIND"));

  const tool = [meta(), turn(), ...exchanges, says("RUNNING"), call("t", "exec", { cmd: "THE_CALL" }), result("t", "THE_RESULT"), says("NEXT"), compacted(asked)];
  const toolOut = restore(tool, { covered: lineOf(tool, tool.find((r) => r.payload.call_id === "t")) });
  check("a result that came after the summary began brings its call along", toolOut.includes("THE_CALL") && toolOut.includes("THE_RESULT") && !toolOut.includes("RUNNING"));

  const agents = [meta(), turn(), ...exchanges, ...covered,
    item({ type: "agent_message", author: "/root/worker", recipient: "/root", content: [{ type: "input_text", text: "Message Type: FINAL_ANSWER\nSender: worker\nREPORT_BODY" }, { type: "encrypted_content", encrypted_content: "zz" }] }),
    item({ type: "custom_tool_call", name: "exec", input: "line one\nCUSTOM_CALL", call_id: "k" }),
    item({ type: "custom_tool_call_output", call_id: "k", output: [{ type: "input_text", text: "CUSTOM_RESULT" }, { type: "input_image", image_url: "data:image/png;base64,AAAA" }] }),
    item({ type: "reasoning", encrypted_content: "SECRET" }), item({ type: "message", role: "developer", content: [{ type: "input_text", text: "HOST_NOTE" }] }),
    item({ type: "message", role: "user", content: [{ type: "input_text", text: "# AGENTS.md instructions\nINJECTED" }] }), compacted(asked)];
  const agentsOut = restore(agents, { covered: lineOf(agents, covered[2]) });
  check("an agent's report, a free-form call and its result come back; pictures, reasoning and what Codex injects do not",
    ["REPORT_BODY", "line one\nCUSTOM_CALL", "CUSTOM_RESULT", "[image]"].every((t) => agentsOut.includes(t)) && ["base64", "SECRET", "HOST_NOTE", "INJECTED"].every((t) => !agentsOut.includes(t)), agentsOut);
  check("neither an agent nor what Codex injects counts as the person", agentsOut.includes("ANSWER_6"));

  const filler = Array.from({ length: 100 }, (_, i) => says(`STEP_${i} ${"word ".repeat(40)}`));
  const none = [meta(), turn(), ...exchanges, ...filler, compacted(asked)];
  const noneOut = restore(none);
  check("no summary ready: Codex's own stands for the rest, the last 5% comes back word for word", noneOut.includes("STEP_99 ") && !noneOut.includes("STEP_80 ") && noneOut.includes("ANSWER_6"));
  check("a preparation that failed is no summary", !restore(none, { covered: 5, status: "failed" }).includes("OUR_SUMMARY"));

  const two = [meta(), turn(), ...exchanges, says("FIRST_SPAN"), compacted(asked), ...covered, ...work, compacted(asked)];
  const twoOut = restore(two, { covered: lineOf(two, covered[2]) });
  check("the second compaction: only its own span, the exchanges from before the first", !twoOut.includes("FIRST_SPAN") && twoOut.includes("STEP_AFTER") && twoOut.includes("ANSWER_6"));
  const late = [...two, user("typed after the compaction")];
  check("a message that already stands behind the compaction is not put back", !restore(late, { covered: lineOf(two, covered[2]) }).includes("typed after the compaction"));
  const unwritten = [...two.slice(0, -1)];
  check("a rollout that does not hold this compaction yet gives the same span", restore(unwritten, { covered: lineOf(two, covered[2]) }).includes("STEP_AFTER"));

  const child = path.join(path.dirname(ROLLOUT), "rollout-2026-12-26T00-00-00-01a188af-0000-7000-8000-000000000002.jsonl");
  const childOut = restore(auto, { covered: 5, file: child });
  check("a compaction of a subagent leaves its parent's summary alone", !childOut.includes("OUR_SUMMARY") && JSON.parse(fs.readFileSync(marker, "utf8")).status === "ready", childOut.slice(0, 300));
}

// ── one implementation ──
{
  const module_ = fs.readFileSync(path.join(__dirname, "..", "hooks", "super-compact.ts"), "utf8");
  const adapter = fs.readFileSync(path.join(__dirname, "lib", "codex-conversation.js"), "utf8");
  check("both hosts load the same rules", module_.includes("compact-rules.js") && adapter.includes("compact-rules.js") && !/function (assemble|verbatimStart|exchangesOf)\b/.test(module_ + adapter));
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
