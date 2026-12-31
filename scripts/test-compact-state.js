const { test } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { version } = require("../.claude-plugin/plugin.json");
const sid = "11111111-aaaa-4444-bbbb-111111111111";
const user = text => ({ type: "user", message: { role: "user", content: text } });
const cut = { type: "system", subtype: "compact_boundary" };
const item = payload => ({ type: "response_item", payload });
const asked = text => item({ type: "message", role: "user", content: [{ type: "input_text", text }] });
const compacted = { type: "compacted", payload: {} };

function fixture(t, rows, codex = false) {
  const prior = process.env.HOME;
  const home = fs.mkdtempSync(path.join(require("node:os").tmpdir(), "recover-"));
  process.env.HOME = home;
  t.after(() => { process.env.HOME = prior; });
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, ".claude", "projects", "-project");
  const file = path.join(dir, (codex ? "rollout-test-" : "") + sid + ".jsonl");
  const marker = path.join(home, ".claude", "super-token-saver-data", ".super-compact", sid + ".prepared.json");
  const env = { ...process.env, HOME: home, CLAUDE_CONFIG_DIR: path.join(home, ".claude"), CODEX_HOME: home };
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.mkdirSync(dir, { recursive: true });
  const append = (...entries) => fs.appendFileSync(file, entries.map(x => JSON.stringify(x)).join("\n") + "\n");
  append(...rows);
  const hook = () => {
    const run = spawnSync("bash", [path.join(__dirname, "../hooks/s-continue-after-compact.sh"), ...(codex ? ["--codex"] : [])],
      { env, encoding: "utf8", input: JSON.stringify({ source: "compact", session_id: sid, transcript_path: file }) });
    return JSON.parse(run.stdout).hookSpecificOutput.additionalContext;
  };
  return { home, file, marker, hook, append, env };
}

// Run the real writer, including both CLI prompt transports. Substitute only the host environment and executables.
function prepare(f, host, reply) {
  const executable = path.join(f.home, "fake");
  const preload = path.join(f.home, "host.js");
  fs.writeFileSync(preload, "require(" + JSON.stringify(require.resolve("./lib/codex-fork.js")) +
    ").forkSettings = () => ({ args: [] });");
  fs.writeFileSync(executable, [
    "#!/usr/bin/env node",
    "const fs = require('fs'), args = process.argv.slice(2);",
    "const prompt = fs.readFileSync(0, 'utf8') || (args.includes('fork') ? args.at(-1) : args[1]);",
    "fs.writeFileSync(__dirname + '/prompt', prompt);",
    "const result = " + JSON.stringify(reply + "\nLAST SEEN: final request") + ";",
    "if (args.includes('fork')) fs.writeFileSync(args[args.indexOf('-o')+1], result);",
    "else console.log(JSON.stringify({type:'result',result}));",
  ].join("\n"), { mode: 0o700 });
  const generation = require("crypto").randomUUID();
  fs.writeFileSync(f.marker, JSON.stringify({ version, status: "running", sid, host, transcript: f.file,
    generation, pid: process.pid, attempts: 1, armedAt: Date.now() }));
  const run = spawnSync(process.execPath, [path.join(__dirname, "precompact-prepare.js"), sid, f.file, f.home, f.marker, host, generation],
    { env: { ...f.env, SUPER_COMPACT_CLAUDE: executable, SUPER_COMPACT_CODEX: executable, NODE_OPTIONS: "--require=" + preload }, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  const result = JSON.parse(fs.readFileSync(f.marker));
  assert.equal(result.status, "ready", result.reason);
  return fs.readFileSync(path.join(f.home, "prompt"), "utf8");
}

for (const host of ["claude", "codex"]) test(host + " carries a complete summary through a missed switch into the third prompt", t => {
  const codex = host === "codex";
  const request = codex ? asked : user;
  const boundary = codex ? compacted : cut;
  const f = fixture(t, [...(codex ? [{ type: "session_meta", payload: { id: sid, cwd: "/project" } }] : []), request("first")], codex);
  const original = "STANDING_RULE " + "keep ".repeat(800) + "UNTIL_DONE";
  prepare(f, host, original);
  f.append(boundary);
  const first = f.hook();
  assert.ok(first.includes(original), first.slice(0, 300));
  const paste = "This session is being continued from a previous conversation that ran out of context.\n\nFAKE_HEAD\n\nSummary covers through L1.\n\nLive messages follow. Continue from where the conversation left off.";
  f.append(request("BEFORE_DAMAGE"), request(paste));
  fs.appendFileSync(f.file, '{"torn":\n');
  f.append(request("AFTER_DAMAGE"), boundary);
  const second = f.hook();
  assert.ok(second.includes(original));
  assert.match(second, /No summary for .*since the last complete summary/);
  assert.ok(second.includes(f.file) && second.includes("grep -nF"));
  f.append(request("final request"));
  const prompt = prepare(f, host, "THIRD_SUMMARY");
  assert.ok(prompt.includes(original) && prompt.includes(f.file) && prompt.includes("grep -nF"));
  assert.match(prompt, /carry .*pointer/i);
  assert.doesNotMatch(prompt, /most recent message that begins/);
  assert.doesNotMatch(prompt, /FAKE_HEAD|BEFORE_DAMAGE|AFTER_DAMAGE|Summary covers through/);
  f.append(boundary);
  const third = f.hook();
  assert.ok(third.includes("THIRD_SUMMARY") && third.includes(f.file));
  assert.match(third, /earlier switch may have left requests only in the original/i);
  assert.doesNotMatch(third, /gives each request’s state/);
  assert.ok(!third.includes(original));
});

test("a queued request without a reply is still pending after restore", t => {
  const f = fixture(t, [user("first"), { type: "attachment", attachment: {
    type: "queued_command", commandMode: "prompt", prompt: "PENDING_REQUEST"
  } }, cut]);
  const text = f.hook();
  assert.match(text, /PENDING_REQUEST/);
  assert.match(text, /not answered yet/);
  assert.doesNotMatch(text, /assistant already answered/);
});

test("adjacent Codex switches leave the latest physical boundary for preparation", t => {
  const f = fixture(t, [asked("earlier"), compacted], true);
  fs.appendFileSync(f.file, '{"type":"compacted"');
  assert.match(f.hook(), /No summary/);
  fs.appendFileSync(f.file, ',"payload":{}}\n');
  f.append(asked("current request"));
  const next = require("./lib/codex-conversation.js").prepareRollout(f.file, sid);
  assert.equal(next.boundaryLine, 3);
  assert.equal(next.lineCount, 4);
});

test("an in-place rewrite with more rows cannot use a ready summary", t => {
  const f = fixture(t, [user("old")]);
  prepare(f, "claude", "WRONG_BODY");
  fs.writeFileSync(f.file, "");
  f.append(user("different first request"), user("more rows"));
  assert.doesNotMatch(f.hook(), /WRONG_BODY/);
});

test("wrong session metadata stops a writer before dispatch", t => {
  const f = fixture(t, [{ ...user("private"), sessionId: "another" }]);
  assert.throws(() => require("./transcript-lines.js").prepareSnapshot(f.file, sid), /other-session/);
  const other = fixture(t, [{ type: "session_meta", payload: { id: "another" } }], true);
  assert.throws(() => require("./lib/codex-conversation.js").prepareRollout(other.file, sid), /other-session/);
});

test("B3 a long Claude summary is on disk before shortening with a full original lookup", t => {
  const f = fixture(t, [user("earlier question"), cut, user("new request")]);
  const snap = spawnSync(process.execPath, ["-e", "require(process.argv[1]).prepareSnapshot(process.argv[2],process.argv[3])",
    path.join(__dirname, "transcript-lines.js"), f.file, sid], { env: f.env });
  assert.equal(snap.status, 0);
  fs.writeFileSync(f.marker, JSON.stringify({ version, schema: 1, source: fs.statSync(f.file), transcript: f.file, sid, host: "claude", status: "ready", coveredLine: 3, summary: "a".repeat(10000) + "FINAL_SUFFIX" }));
  f.append(user("tail request"));
  const fail = path.join(f.home, "no-spawn.js");
  fs.writeFileSync(fail, 'require("child_process").spawn = () => { throw Error("no worker"); };');
  f.env.NODE_OPTIONS = "--require=" + fail;
  const out = f.hook();
  assert.ok(out.length < 9000 && out.includes("tail request") && out.includes("Full summary"), out.slice(0, 250));
  const pointer = out.match(/Full summary[^`]*`([^`]+)`/)[1];
  const saved = fs.readFileSync(pointer, "utf8");
  assert.match(saved, /FINAL_SUFFIX/);
  assert.equal(saved.split("grep -nF").length, 2);
});

for (const broken of ["{", '{"through":900}']) test("B4 bad legacy state cannot break this or the next restore " + broken, t => {
  const f = fixture(t, [user("first missing request"), cut, user("second missing request")]);
  fs.writeFileSync(f.marker + ".gap", broken);
  assert.match(f.hook(), /No summary for L1–L3/);
  f.append(cut, user("next request"));
  assert.match(f.hook(), /No summary for L1–L5/);
  assert.equal(fs.readFileSync(f.marker + ".gap", "utf8"), broken);

});

test("boundary timestamp survives resumed conversation and a saved cut", t => {
  const f = fixture(t, [user("a"), { ...cut, timestamp: "2026-10-01T00:00:00Z" }, user("later")]);
  const lines = require("./transcript-lines.js");
  lines.prepareSnapshot(f.file, sid);
  f.append(user("again"));
  assert.equal(lines.readFast(f.file, sid).boundaryAt, Date.parse("2026-10-01T00:00:00Z"));
});
test("bounded diagnostics store no conversation text", t => {
  const { recordTiming } = require("./lib/compact-state.js");
  const { marker } = fixture(t, []);
  for (let i=0; i<40; i++) recordTiming(marker, { ledgerMs: i, reason: "dead", summary: "SECRET" });
  const log = JSON.parse(fs.readFileSync(marker + ".timings"));
  assert.equal(log.length, 32);
  assert.equal(log.at(-1).ledgerMs, 39);
  assert.doesNotMatch(JSON.stringify(log), /SECRET/);
});
test("both host registries restore without a pre-compact wait", () => {
  for (const host of ["hooks", "hooks-codex"]) {
    const { hooks } = require("../hooks/" + host + ".json");
    assert.equal(hooks.PreCompact, undefined);
    assert.ok(hooks.SessionStart.some(h => h.matcher === "compact"));
  }
});

test("fast growth eleven minutes after a switch saves queued requests before it arms", t => {
  const w = require("./precompact-watch.js");
  const now = Date.parse("2026-12-31T09:08:00Z");
  const f = fixture(t, [user("OLD"), {...cut, timestamp: new Date(now).toISOString()}, user("first")]);
  const input = { session_id: sid, transcript_path: f.file, cwd: f.home, hook_event_name: "PostToolUse" };
  const launches = [];
  const at = (minutes, tokens) => {
    f.append({ type: "assistant", message: { model: "claude-opus-5-5", id: "id"+minutes,
      usage: { input_tokens: tokens }, content: "answer " + minutes } });
    return w.decide({ home: f.home, env: f.env, input, now: now + minutes * 60000,
      launch: () => { launches.push(minutes); return process.pid; } });
  };
  const queue = prompt => ({ type: "attachment", attachment: { type: "queued_command", commandMode: "prompt", prompt } });
  w.writeJson(w.enginePath(f.home, sid), { threshold: 367000 });
  assert.equal(at(5, 270000), "below");
  f.append(queue("one"), queue("two"));
  assert.equal(at(7, 305000), "armed");
  f.append({ type: "progress", pad: "x".repeat(2 << 20) }, queue("three"));
  assert.equal(at(11, 370000), "held");
  assert.deepEqual(launches, [7]);
  const backup = () => JSON.parse(fs.readFileSync(path.join(path.dirname(f.marker), sid + ".dialogue.json")));
  assert.deepEqual(backup().queued.map(m => m.text), ["one", "two", "three"]);
  assert.deepEqual(backup().exchanges.flatMap(x => x.person.map(m => m.text)), ["OLD", "first", "one", "two", "three"]);
  f.append({ ...cut, timestamp: new Date(now + 660001).toISOString() }, user("next"));
  at(12, 50000);
  assert.deepEqual(backup().queued, []);
  assert.deepEqual(backup().exchanges.flatMap(x => x.person.map(m => m.text)), ["first", "one", "two", "three", "next"]);
  assert.equal(backup().boundaries.length, 2);
});

for (const host of ["claude", "codex"]) for (const count of [0, 3, 5, 7]) {
  test(host + " automatic record fills to five only, current requests: " + count, t => {
    const codex = host === "codex";
    const rows = [];
    const stamp = obj => rows.push({ ...obj, timestamp: new Date(1800000000000 + rows.length * 1000).toISOString() });
    function say(request, reply) {
      if (request) stamp(codex ? asked(request) : user(request));
      stamp(codex ? item({ type: "message", role: "assistant", content: [{ type: "output_text", text: reply }] }) :
        { type: "assistant", message: { content: reply } });
    }
    for (let i = 1; i <= 8; i++) {
      say("old-" + i + " " + "q".repeat(300) + "OLD_USER_END", "reply-" + i + " " + "r".repeat(200) + "OLD_REPLY_END");
      if (i % 2 === 0) stamp(codex ? compacted : cut);
    }
    const start = rows.length;
    for (let i = 1; i <= count; i++) say("current-" + i, "answer-" + i + " " + "b".repeat(10000) + " END_" + i);
    say(null, "Autonomous report");
    const f = fixture(t, rows, codex);
    const prepared = { summary: "S", coveredLine: rows.length };
    const adapter = codex ? require("./lib/codex-conversation.js") : require("./transcript-lines.js");
    if (codex) {
      adapter.prepareRollout(f.file, sid);
      f.append(compacted);
    } else adapter.prepareSnapshot(f.file, sid);
    if (count === 3) {
      const rules = require("./lib/compact-rules.js");
      const exchanges = Array.from({ length: 8 }, (_, i) => ({ person: [{ text: "msg-" + i, line: i + 1 }] }));
      const live = [7, 8].map(line => ({ role: "user", text: "msg-" + (line - 1), toolUses: [] }));
      const result = rules.assemble(live, { source: "prepared", text: "S", coveredLine: 6, anchor: 0 },
        { host, trigger: "auto", threshold: 100000 }, { exchanges, boundaryLine: 3, lines: [7, 8], queued: [] });
      assert.doesNotMatch(result[0].text, /msg-[012]/);
      assert.deepEqual(result.slice(1), live);
    }
    const render = threshold => {
      if (codex) return adapter.restoreText({ snapshot: adapter.readFastRollout(f.file, sid), rollout: f.file, threshold, prepared }).text;
      const msgs = rows.slice(start).map(r => ({ role: r.type, text: r.message.content, toolUses: [] }));
      const pointer = { ...adapter.readFast(f.file, sid), lines: msgs.map((_, i) => start + i + 1), typed: [] };
      return require("./lib/compact-rules.js").assemble(msgs, { source: "prepared", anchor: msgs.length, text: "S", ...prepared },
        { trigger: "auto", threshold }, pointer)[0].text;
    };
    const full = render(367000);
    assert.equal((full.match(/\nold-\d/g) || []).length, Math.max(0, 5 - count));
    assert.doesNotMatch(full, /OLD_USER_END|OLD_REPLY_END/);
    if (count < 5) {
      assert.match(full, /old-8 q{194}…/);
      assert.match(full, /reply-8 r{92}…/);
    }
    assert.equal((full.match(/Autonomous report/g) || []).length, 1);
    for (let i = 1; i <= count; i++) assert.ok(full.includes("answer-" + i + " " + "b".repeat(10000) + " END_" + i));
    if (count === 7) {
      const small = render(10000);
      assert.match(small, /answer-7 /);
      assert.doesNotMatch(small, /answer-1 /);
      for (let i = 1; i <= count; i++) assert.ok(small.includes("current-" + i));
      assert.match(small, /omitted.*L\d+–L\d+/);
      assert.ok(require("./lib/compact-rules.js").estimateTokens(small) < require("./lib/compact-rules.js").safeLimit(10000));
    }
  });
}

for (const host of ["claude", "codex"]) test(host + " fork receives the explicit writer input", t => {
  const codex = host === "codex";
  const f = fixture(t, codex ? [{ type: "session_meta", payload: { id: sid, cwd: "/project" } }, asked("current")] : [user("current")], codex);
  const project = require("./lib/cache-paths").projectNameFromCwd(f.home);
  const prior = path.join(f.home, ".claude", "projects", project, "44444444-0000-4000-8000-000000000004.jsonl");
  fs.mkdirSync(path.dirname(prior), {recursive:true});
  fs.writeFileSync(prior, [cut, {...user("EARLIER_RESULT"), isCompactSummary:true}, user("CARRIED_DIALOGUE")]
    .map(row => JSON.stringify(row)).join("\n")+"\n");
  const prompt = prepare(f, host, "MERGED");
  assert.match(prompt, /EARLIER_RESULT/);
  assert.match(prompt, /CARRIED_DIALOGUE/);
  assert.equal(prompt, require("./lib/writer-input").writerInput(f.home, sid));
});
