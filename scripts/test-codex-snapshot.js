#!/usr/bin/env node
/** Synthetic, in-memory rollout. Reading before the prepared byte offset fails the test. */
const assert = require("node:assert/strict");
const { test } = require("node:test");
const { prepareRollout, readFastRollout, restoreText } = require("./lib/codex-conversation.js");
const file = "/fake/rollout-session.jsonl";
const sid = "session";
let tick = 0;
const row = (type, payload) => ({ timestamp: new Date(Date.UTC(2026, 11, 1) + tick++ * 1000).toISOString(), type, payload });
const item = (payload) => row("response_item", payload);
const message = (role, text) => ({ type: "message", role, content: [{ type: "input_text", text }] });
const user = (text) => item(message("user", text));
const reply = (text) => item(message("assistant", text));
const call = (id) => item({ type: "function_call", name: "exec", call_id: id, arguments: '{"cmd":"SHOW_CALL"}' });
const result = (id) => item({ type: "function_call_output", call_id: id, output: "SHOW_RESULT" });
const end = () => row("token_usage_record", {});
const compact = (kept = []) => row("compacted", { replacement_history: kept.map((text) => message("user", text)) });
const pairs = (n) => Array.from({ length: n }, (_, i) => [user("Ask " + i), reply("Answer " + i), end()]).flat();
const old = [...pairs(9), item({ type: "reasoning", encrypted_content: "x".repeat(9 << 20) }), compact()];

function fake(rows) {
  const encode = (list) => Buffer.from(list.map((r) => JSON.stringify(r) + "\n").join(""));
  const cache = new Map();
  return {
    data: encode(rows), floor: 0, bytes: 0, ino: 1, mtimeMs: 1,
    append(list) { this.data = Buffer.concat([this.data, encode(list)]); this.mtimeMs++; },
    openSync: () => 1,
    closeSync() {},
    fstatSync() { return { dev: 1, ino: this.ino, birthtimeMs: 1, mtimeMs: this.mtimeMs, size: this.data.length }; },
    statSync() { return this.fstatSync(); },
    readSync(fd, buf, start, size, at) {
      assert.ok(at >= this.floor, "read old bytes at " + at);
      const n = this.data.copy(buf, start, at, at + size);
      this.bytes += n;
      if (this.onRead) this.onRead();
      return n;
    },
    mkdirSync() {},
    writeFileSync(path, value) { cache.set(path, value); },
    renameSync(from, to) { cache.set(to, cache.get(from)); cache.delete(from); },
    readFileSync(path) { return cache.get(path); },
    cached() { return [...cache.values()].join(""); },
    prepare() {
      const line = prepareRollout(file, sid, this).lineCount;
      this.floor = this.data.length;
      this.bytes = 0;
      return line;
    },
    fast() { return readFastRollout(file, sid, this); },
  };
}

const render = (snapshot, args) => restoreText({ rollout: file, sid, snapshot, ...args });
test("the writer keeps recent exchanges, not the old rollout or encrypted data", () => {
  const io = fake([...old, user("New question"), reply("one"), reply("two"), end(), call("a")]);
  const coveredLine = io.prepare();
  assert.equal(coveredLine, old.length + 5);
  assert.ok(io.cached().length < 10000);
  assert.doesNotMatch(io.cached(), /encrypted_content/);
  assert.equal(io.fast().bytesRead, 0);
  io.append([result("a"), reply("live 🧭"), compact()]);
  const snapshot = io.fast();
  assert.equal(snapshot.lineCount, coveredLine + 2);
  assert.equal(snapshot.boundaryLine, old.length);
  assert.equal(snapshot.number, 2);
  assert.equal(snapshot.bytesRead, io.data.length - io.floor);
  assert.equal(snapshot.bytesRead, io.bytes);
  assert.equal(snapshot.partial, false);
  const { text, report } = render(snapshot, { prepared: { summary: "READY", coveredLine } });
  assert.match(text, /one\n\n\[L32\] Assistant .*\ntwo/);
  assert.match(text, /\[L25\] User \| 2026-12-/);
  assert.match(text, /Answer 5/);
  assert.doesNotMatch(text, /Ask [0-4]/);
  assert.match(text, /SHOW_CALL[\s\S]*SHOW_RESULT[\s\S]*live 🧭/);
  assert.equal(text.split("\nFILE=").length, 2);
  assert.ok(text.includes(file) && text.includes("(through L" + snapshot.lineCount + ")"));
  assert.equal(report.host, "codex");
  assert.equal(report.sid, sid);
});

test("a repeated compaction keeps the same work but retires the previous coverage", () => {
  const io = fake([user("open"), reply("before"), end(), call("a"), result("a"), compact()]);
  const coveredLine = io.prepare();
  io.append([compact()]);
  const snapshot = io.fast();
  assert.equal(snapshot.boundaryLine, coveredLine);
  assert.equal(snapshot.lineCount, coveredLine);
  assert.equal(snapshot.number, 2);
  assert.equal(snapshot.span.length, 4);
  const { text } = render(snapshot, { prepared: { summary: "STALE", coveredLine: 4 } });
  assert.doesNotMatch(text, /STALE/);
  assert.match(text, /No summary of super-token-saver was ready[\s\S]*No summary for/);
});

test("late user rows after a compaction stay out; Codex-kept text stays whole", () => {
  const kept = "a".repeat(80) + "end of kept message";
  const io = fake([user("past"), reply("done"), end()]);
  const coveredLine = io.prepare();
  io.append([user(kept), reply("new"), compact([kept]), user("later")]);
  const snapshot = io.fast();
  assert.equal(snapshot.lineCount, coveredLine + 2);
  const { text } = render(snapshot, { prepared: { summary: "READY", coveredLine } });
  assert.ok(text.includes(kept));
  assert.doesNotMatch(text, /later/);
});

for (const cached of [false, true]) {
  test(`long messages differing only in the middle are matched exactly (${cached ? "cached" : "direct"})`, () => {
    const first = "a".repeat(12000) + "FIRST_MIDDLE" + "z".repeat(5000);
    const second = "a".repeat(12000) + "OTHER_MIDDLE" + "z".repeat(5000);
    const io = fake([user("past"), reply("done")]);
    if (!cached) io.prepare();
    io.append([user(first), user(second), compact([second])]);
    if (cached) io.prepare();
    const { text } = render(io.fast(), { prepared: { summary: "READY", coveredLine: 1 } });
    for (const message of [first, second]) assert.equal(text.split(message).length, 2);
  });
}

test("a missing or stale position admits only complete recent rows without invented numbers", () => {
  const io = fake([...old, user("Recover"), reply("Recent"), compact()]);
  function partial() {
    io.floor = io.data.length - (1 << 20);
    io.bytes = 0;
    const snapshot = io.fast();
    assert.equal(snapshot.partial, true);
    assert.equal(snapshot.bytesRead, io.bytes);
    assert.ok(io.bytes <= 1 << 20);
    assert.equal(snapshot.lineCount, undefined);
    assert.equal(snapshot.boundaryLine, undefined);
    assert.equal(snapshot.number, undefined);
    assert.ok(snapshot.span.every((r) => r.line === undefined));
    assert.ok(snapshot.talk.lines.every((n) => n === undefined));
    assert.ok(snapshot.talk.messages.some((m) => m.text === "Recent"));
    const { text } = render(snapshot, { prepared: { summary: "UNVERIFIED", coveredLine: 2 } });
    assert.doesNotMatch(text, /UNVERIFIED|\[L\d+\]|through L\d+/);
  }
  partial();
  io.floor = 0;
  io.prepare();
  io.ino++;
  partial();
  io.ino--;
  io.data = io.data.subarray(0, io.data.length - 2);
  partial();
});

test("an incomplete row is outside the saved cut and concurrent append is read once", () => {
  const io = fake([user("q"), reply("a")]);
  const pending = JSON.stringify(compact());
  io.data = Buffer.concat([io.data, Buffer.from(pending.slice(0, -1))]);
  assert.equal(io.prepare(), 2);
  io.floor = io.data.length - Buffer.byteLength(pending.slice(0, -1));
  assert.equal(io.fast().partial, true);
  io.data = Buffer.concat([io.data, Buffer.from("}\n")]);
  const finished = io.fast();
  assert.equal(finished.lineCount, 2);
  assert.equal(finished.number, 1);
  io.onRead = () => { io.onRead = null; io.append([user("later")]); };
  assert.equal(io.fast().partial, true);
  assert.equal(io.fast().lineCount, 2);
});

test("the fallback includes the guide once with only a ledger path, even with no rows", () => {
  const snapshot = fake([]).fast();
  const { text } = restoreText({ sid, snapshot, guide: "/fake/restore.md" });
  assert.equal(text.split("\nFILE=").length, 2);
  assert.match(text, /rollout-\*-session\.jsonl/);
  assert.match(text, /sed -n '1p'/);
  assert.match(text, /No summary for/);
  assert.match(text, /\/fake\/restore\.md/);
});

test("a large completed tool result stays on disk, and an outstanding call survives", () => {
  const io = fake([row("session_meta", { id: sid, cwd: "/fake/project" }), user("check"),
    call("open"), call("closed"), item({ type: "function_call_output", call_id: "closed", output: "old".repeat(3 << 20) })]);
  const coveredLine = io.prepare();
  assert.ok(io.cached().length < 10000);
  io.append([result("open"), compact()]);
  const snapshot = io.fast();
  assert.deepEqual(snapshot.meta, { id: sid, cwd: "/fake/project" });
  const { text } = render(snapshot, { prepared: { summary: "READY", coveredLine } });
  assert.match(text, /SHOW_CALL[\s\S]*SHOW_RESULT/);
  assert.equal(text.split("SHOW_CALL").length, 2);
  assert.doesNotMatch(text, /oldold/);
});

test("a projected agent report survives without encrypted or image data", () => {
  const io = fake([user("question"), item({ type: "agent_message", content: [
    { type: "input_text", text: "AGENT_REPORT" }, { type: "encrypted_content", encrypted_content: "PRIVATE" },
    { type: "input_image", image_url: "IMAGE_BYTES" },
  ] }), reply("answer")]);
  const coveredLine = io.prepare();
  assert.doesNotMatch(io.cached(), /PRIVATE|IMAGE_BYTES/);
  io.append([compact()]);
  const { text } = render(io.fast(), { prepared: { summary: "READY", coveredLine: coveredLine - 2 } });
  assert.match(text, /AGENT_REPORT[\s\S]*\[image\][\s\S]*encrypted/);
  assert.doesNotMatch(text, /PRIVATE|IMAGE_BYTES/);
});
