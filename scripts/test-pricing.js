#!/usr/bin/env node
/**
 * test-pricing.js — gate for scripts/model-pricing.json and lib/pricing.js.
 *
 * Pins: the rates of the models released since 2026-10 as published on the page `_source` names (read
 * 2026-12-26); every entry has all six fields; a model priced by the length of its prompt costs its higher
 * rates over the limit, the whole request, cache reads and writes counted in the length; every other
 * model costs the same at any length; an unknown model still fails; and build-report.js, which works the
 * cost out again from the tokens, prices each request by its own length.
 *
 * Usage: node scripts/test-pricing.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { execFileSync } = require("child_process");
const { PRICING_DATA, UnknownModelError, calcCost, getRates } = require("./lib/pricing.js");

let failures = 0;
function check(name, cond, detail) {
  if (!cond) failures++;
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond || detail === undefined ? "" : `\n       ${detail}`}`);
}
const near = (a, b) => Math.abs(a - b) < 1e-9;
const FIELDS = ["input", "cacheCreate5m", "cacheCreate1h", "cacheRead", "output"];

// input, 5m write, 1h write, cache read, output; USD per million tokens
const PUBLISHED = {
  "claude-fable-5-2": [8, 10, 16, 0.2, 40],
  "claude-mythos-5-2": [8, 10, 16, 0.2, 40],
  "claude-mythos-5-1": [10, 12.5, 20, 0.25, 50],
  "claude-mythos-5": [10, 12.5, 20, 1, 50],
  "claude-opus-5-6": [4, 5, 8, 0.2, 20],
  "claude-sonnet-5-6": [2, 2.5, 4, 0.1, 10],
  "claude-sonnet-5-5": [2, 2.5, 4, 0.1, 10],
  "claude-haiku-5-5": [0.1, 0.125, 0.2, 0.01, 0.5],
};
const HAIKU_LONG = [0.5, 0.625, 1, 0.05, 2.5];

for (const [model, wanted] of Object.entries(PUBLISHED)) {
  const entry = PRICING_DATA.models[model];
  check(`${model} has the published rates and a 1M window`, entry && JSON.stringify(FIELDS.map((f) => entry[f])) === JSON.stringify(wanted) && entry.contextWindow === 1_000_000, JSON.stringify(entry));
}
for (const [model, entry] of Object.entries(PRICING_DATA.models)) {
  if (![...FIELDS, "contextWindow"].every((f) => entry[f] > 0)) check(`${model} has all six fields`, false, JSON.stringify(entry));
}

const haiku = (...tokens) => { try { return calcCost(...tokens, "claude-haiku-5-5"); } catch (err) { return err.message; } };
const costOf = ([input, w5, w1, read, output], [i, a, b, r, o]) => (i * input + a * w5 + b * w1 + r * read + o * output) / 1e6;
const at = [1_000, 2_000, 7_000, 90_000, 500];
const over = [1_001, 2_000, 7_000, 90_000, 500];
check("Haiku 5.5: a prompt of exactly 100,000 tokens costs the lower rates", near(haiku(...at), costOf(PUBLISHED["claude-haiku-5-5"], at)), haiku(...at));
check("one token more costs the higher rates, for the whole request", near(haiku(...over), costOf(HAIKU_LONG, over)), haiku(...over));
check("the reply does not count to the length", near(haiku(1_000, 0, 0, 0, 120_000), costOf(PUBLISHED["claude-haiku-5-5"], [1_000, 0, 0, 0, 120_000])));
check("every other model costs the same at any length", near(calcCost(900_000, 0, 0, 0, 0, "claude-opus-5-5"), 3.6) && getRates("claude-opus-5-5", 900_000) === getRates("claude-opus-5-5"));
let thrown;
try { calcCost(1, 0, 0, 0, 1, "claude-made-up-9"); } catch (err) { thrown = err; }
check("an unknown model still fails", thrown instanceof UnknownModelError);

// ── the report: one short and one long request of the same session ──
const home = fs.mkdtempSync(path.join(os.tmpdir(), "sts-pricing-"));
try {
  const base = path.join(home, ".claude", "super-token-saver-data");
  const [project, sid] = ["-Users-me-proj", "11111111-2222-4333-8444-555555555555"];
  // Large outputs, so that the report's rounding to cents does not hide the difference.
  const requests = [[1_000, 0, 9_000, 90_000, 1_000_000], [1_000, 0, 9_000, 900_000, 1_000_000]];
  const expected = costOf(PUBLISHED["claude-haiku-5-5"], requests[0]) + costOf(HAIKU_LONG, requests[1]);
  const dir = path.join(base, project, sid);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, "timeline.csv"), "ts,model,input,cc,cc5m,cc1h,cr,out,cost,win,rl,evt,line,req\n" +
    requests.map(([i, a, b, r, o], n) => `${1788500000 + 600 * n},claude-haiku-5-5,${i},${a + b},${a},${b},${r},${o},0,1788498000,,,${10 * n + 1},req_${n}`).join("\n") + "\n");
  fs.writeFileSync(path.join(dir, "summary.json"), JSON.stringify({ sessionId: sid, costUSD: expected }));
  const [from, to] = ["2026-09-04T00:00:00.000Z", "2026-09-04T01:00:00.000Z"];
  const sum = (k) => requests.reduce((s, r) => s + r[k], 0);
  const files = Object.fromEntries(["in.json", "out.json", "out.html"].map((f) => [f, path.join(home, f)]));
  fs.writeFileSync(files["in.json"], JSON.stringify({
    summary: { totalTokens: 3_010_000, sessionCount: 1, dateRange: { from, to }, host: "claude", hasCostData: true },
    sessions: [{
      sessionId: sid, filePath: path.join(home, ".claude", "projects", project, `${sid}.jsonl`), firstTs: from, lastTs: to,
      firstUserMsg: "x", lastUserMsg: "x", userMsgs: 2, asstMsgs: 2, model: "claude-haiku-5-5",
      tokens: { input: sum(0), cacheCreation: sum(1) + sum(2), cacheCreate5m: sum(1), cacheCreate1h: sum(2), cacheRead: sum(3), output: sum(4) },
      costUSD: expected, rateLimitEvents: [], contextEvents: [], userMessageLog: [],
    }],
  }));
  execFileSync(process.execPath, [path.join(__dirname, "build-report.js"), "--data", files["in.json"], "--export-data", files["out.json"], "--output", files["out.html"], "--locale", "en"],
    { env: { ...process.env, HOME: home }, stdio: ["ignore", "ignore", "pipe"] });
  const report = JSON.parse(fs.readFileSync(files["out.json"], "utf8"));
  const cents = Math.round(expected * 100) / 100;
  const daily = report.dailyCosts.reduce((s, d) => s + d.input + d.cacheCreate + d.cacheRead + d.output, 0);
  check("the report prices each request by its own length", Math.abs(report.summary.totalCost - cents) <= 0.02, `${report.summary.totalCost}, expected ${cents}`);
  check("so does its cost per day", Math.abs(daily - cents) <= 0.02, `${daily}, expected ${cents}`);
} finally {
  fs.rmSync(home, { recursive: true, force: true });
}

console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
