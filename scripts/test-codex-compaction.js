#!/usr/bin/env node
/**
 * test-codex-compaction.js — gate for super-compact on Codex: it behaves as on Claude Code in everything
 * that needs no hooks module.
 *
 * Pins: the point is the one Codex compacts at (configured limit capped by 90% of the full window, the
 * window the rollout reports being 95% of it; profile, project and its trust, command line without the
 * prompt, scope, turn end, what an earlier compaction of the session showed); the size of the context counts tool results the last request
 * did not hold; the preparation starts by the same rule as on Claude Code; behind a compaction stand the
 * prepared summary, the last five exchanges only when the person typed nothing after it, and everything
 * after it with tool results; an answer in two parts comes back whole; a message Codex itself kept comes back by its start only; a summary made from
 * another rollout is not used; a summary another version of the plugin prepared is neither shown nor kept; the
 * run that writes the summary asks the provider and the model of the session and never compacts itself, whatever
 * set them (fixtures/fake-codex.js decides both as Codex does), and for every state in which the address of the provider
 * or a compaction of the run is not certain, nothing is sent and the log says why, once; both hosts load one file of rules, and an answer an earlier compaction put back stands once.
 *
 * Usage: node scripts/test-codex-compaction.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

const W = require("./precompact-watch.js");
const { providerAddress, sessionRun } = require("./lib/codex-fork.js");
const { NOT_FOUND, launchOptions } = require("./lib/codex-launch.js");
const { codexPoint } = require("./lib/codex-limit.js");
const rules = require("./lib/compact-rules.js");
const { version } = require("../.claude-plugin/plugin.json");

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
  const projects = (levels) => config(`model_auto_compact_token_limit = 479600\n${Object.entries(levels).map(([dir, level]) => `[projects."${dir}"]\ntrust_level = "${level}"\n`).join("")}`);
  const folder = (dir, limit) => {
    fs.mkdirSync(path.join(dir, ".codex"), { recursive: true });
    fs.writeFileSync(path.join(dir, ".codex", "config.toml"), `model_auto_compact_token_limit = ${limit}\n`);
  };
  fs.rmSync(path.join(ROOT, "proj", ".codex"), { recursive: true });
  folder(CWD, 210000);
  projects({ [path.join(ROOT, "proj")]: "trusted", [CWD]: "untrusted" });
  check("a folder marked untrusted in a trusted repository does not count", point().threshold === 479600, point());
  projects({ [path.join(ROOT, "proj")]: "untrusted", [CWD]: "trusted" });
  check("a trusted folder in a repository marked untrusted does", point().threshold === 210000, point());
  fs.rmSync(path.join(CWD, ".codex"), { recursive: true });

  const main = path.join(ROOT, "main");
  const linked = path.join(ROOT, "linked");
  const gitDir = path.join(main, ".git", "worktrees", "linked");
  fs.mkdirSync(gitDir, { recursive: true });
  fs.writeFileSync(path.join(gitDir, "gitdir"), `${path.join(linked, ".git")}\n`);
  folder(linked, 220000);
  fs.writeFileSync(path.join(linked, ".git"), `gitdir: ${gitDir}\n`);
  projects({ [main]: "trusted" });
  check("a linked worktree is trusted through its main checkout", point({ cwd: linked }).threshold === 220000, point({ cwd: linked }));
  projects({ [main]: "trusted", [linked]: "untrusted" });
  check("its own decision comes first", point({ cwd: linked }).threshold === 479600, point({ cwd: linked }));
  projects({ [main]: "trusted" });
  fs.writeFileSync(path.join(gitDir, "gitdir"), `${path.join(ROOT, "other", ".git")}\n`);
  check("a .git file that names a worktree which is not this one trusts nothing", point({ cwd: linked }).threshold === 479600, point({ cwd: linked }));

  const user = path.join(ROOT, "user");
  const inHome = path.join(user, ".codex", "sessions", "2026", "12", "26", "rollout-x.jsonl");
  folder(user, 479600);
  fs.appendFileSync(path.join(user, ".codex", "config.toml"), `[projects."${user}"]\ntrust_level = "trusted"\n`);
  fs.writeFileSync(path.join(user, ".codex", "deep.config.toml"), "model_auto_compact_token_limit = 300000\n");
  check("a session in the home directory: its .codex is no project's, so the profile wins", point({ cwd: user, transcript: inHome, launch: { profile: "deep" } }).threshold === 300000, point({ cwd: user, transcript: inHome, launch: { profile: "deep" } }));

  config('notify = [\n  ["a"],\n  "b"\n] # don\'t\ndeveloper_instructions = """\n[rules]\nmodel_auto_compact_token_limit = 1000\n"""\n"model_auto_compact_token_limit" = 250_000\n[tui]\nx = 1\n');
  check("text in a multi-line string is neither a table nor a key, and a quoted key is one", point().threshold === 250000, point());
  config("developer_instructions = '''\nmodel_auto_compact_token_limit = 1000\n'''\n");
  check("a key that stands only in such a string does not count", point().threshold === 784800, point());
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

}

// ── the command line of the running Codex ──
{
  const L = "model_auto_compact_token_limit";
  const isSaid = (argv, said) => JSON.stringify(launchOptions(argv)) === JSON.stringify({ isRead: true, ...said, overrides: said.overrides ?? {} });
  const shown = (argv) => launchOptions(argv);
  const all = ["/opt/bin/codex", "-p", "deep", "-c", `${L}=250_000`, "-c", 'model="x"'];
  check("profile and compaction settings; what else -c sets is not kept", isSaid(all, { profile: "deep", overrides: { [L]: "250_000" } }), shown(all));
  const prompts = [["codex", "exec", `explain -c ${L}=1000 and -p other to me`], ["codex", "exec", "--json", "--", "-p", "other"], ["codex", "resume", "--last", "", "what is --profile other?"], ["codex", "exec", "-"]];
  check("what the prompt says of options is none", prompts.every((argv) => isSaid(argv, {})), prompts.map(shown));
  const work = [["codex", "-C", "/Users/me/My Project", "-p", "work"], ["codex", "fix it", "-p", "work"], ["codex", "resume", "my thread", "--profile=work"], ["codex", "exec", "-i", "a.png", "b.png", "--json", "-pwork", "go on"], ["codex", "-p", "other", "exec", "fork", "my-thread", "-p=work"]];
  check("an option counts behind a value with blanks, a prompt, a thread name and pictures", work.every((argv) => isSaid(argv, { profile: "work" })), work.map(shown));
  const twice = ["codex", "-c", `${L}=1`, "exec", `-c${L} = "2"`];
  check("the last of two holds", isSaid(twice, { overrides: { [L]: "2" } }), shown(twice));
  const server = ["codex", "app-server", "--listen", "unix://", "--analytics-default-enabled", "-c", "features.code_mode_host=true", "--plugin-mcp-launch-cwd", "a", "b", "/c", "--managed-daemon"];
  check("a server is told from a session", isSaid(server, { isServer: true }), shown(server));
  const strange = [["codex", "--new-option", "x"], ["codex", "-z"], ["codex", "--json=x"], ["codex", "-p"], ["codex", "-c", "no-sign"], ["codex", "exec", "--ignore-user-config", "go"], ["codex", "-c", 'projects."/a".trust_level="trusted"']];
  check("an option or a key that is not known is named, not passed over", strange.every((argv) => launchOptions(argv).isRead === false && launchOptions(argv).unread.includes(argv.find((w) => /^-/.test(w)).split("=")[0])), strange.map(shown));
  check("another program's command line is not that of a Codex", [["/bin/sh", "-c", "codex -p x"], ["node", "codex.js"], ["codex-acp"], ["codex-code-mode-host", "--listen"]].every((argv) => launchOptions(argv) === undefined));

  // A real process: the arguments come from the system, with blanks and empty ones, through the shell of the hook.
  const ask = path.join(ROOT, "ask.js");
  const host = path.join(ROOT, "host.js");
  fs.writeFileSync(ask, `const { runningLaunch } = require(${JSON.stringify(path.join(__dirname, "lib", "codex-launch.js"))}); console.log(JSON.stringify(runningLaunch()));`);
  fs.writeFileSync(host, `
const { spawnSync } = require("child_process");
const inner = process.env.INNER;
if (inner) spawnSync(process.execPath, [__filename], { argv0: inner, stdio: "inherit", env: { ...process.env, INNER: "" } });
else spawnSync("/bin/sh", ["-c", '"$1" "$2"; true', "sh", process.execPath, ${JSON.stringify(ask)}], { stdio: "inherit" });`);
  const running = (argv0, args, INNER = "") => {
    const run = spawnSync(process.execPath, [host, ...args], { argv0, encoding: "utf8", env: { ...process.env, INNER } });
    try { return JSON.parse(run.stdout); } catch { return { stdout: run.stdout, stderr: run.stderr }; }
  };
  const found = running("codex", ["-C", "/Users/me/My Project", "", "-p", "wörk", "-c", `${L}=5`, "a prompt\n-p other"]);
  check("the hook reads the exact arguments of the Codex it runs under", Number.isInteger(found.pid) && found.isRead === true && found.profile === "wörk" && found.overrides?.[L] === "5", found);
  const behind = running("codex", ["-p", "work"], "my-agent");
  check("a Codex behind another program is not the session's", behind.isRead === false && behind.unread === NOT_FOUND, behind);

  // Two turns of one Codex, the config edited between them, then the next Codex with the same session.
  const turns = path.join(ROOT, "turns.js");
  fs.writeFileSync(turns, `
const fs = require("fs");
const { spawnSync } = require("child_process");
const [seen, config, ...edits] = JSON.parse(process.env.TURNS);
const said = edits.map((toml, i) => {
  fs.writeFileSync(config, toml);
  spawnSync("/bin/sh", ["-c", '"$1" "$2"; true', "sh", process.execPath, ${JSON.stringify(path.join(__dirname, "precompact-watch.js"))}], { input: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: ${JSON.stringify(SID)}, transcript_path: ${JSON.stringify(ROLLOUT)}, cwd: ${JSON.stringify(CWD)}, turn_id: "t" + i }) });
  return JSON.parse(fs.readFileSync(seen, "utf8")).codex;
});
console.log(JSON.stringify(said));`);
  write([meta({ model_provider: "openai" }), turn(), usage(1000), count(1000)]);
  const plain = "";
  const moved = 'openai_base_url = "https://corp.example"\n';
  const codex = (...edits) => {
    const run = spawnSync(process.execPath, [turns], { argv0: "codex", encoding: "utf8", env: { ...process.env, HOME, CODEX_HOME: CHOME, SUPER_COMPACT_FORK: "", SUPER_TOKEN_SAVER_CODEX_SYSTEM: path.join(ROOT, "etc"), TURNS: JSON.stringify([W.seenPath(HOME, SID), path.join(CHOME, "config.toml"), ...edits]) } });
    try { return JSON.parse(run.stdout).map((c) => `${c.turn} ${c.launch.isRead} ${c.launch.address}`.split(" ")); } catch { return [[run.stderr]]; }
  };
  const address = (toml) => { config(toml); return providerAddress({ env: { CODEX_HOME: CHOME, SUPER_TOKEN_SAVER_CODEX_SYSTEM: path.join(ROOT, "etc") }, home: HOME, provider: "openai" }).address; };
  const [atStart, afterEdit] = [address(plain), address(moved)];
  const one = codex(plain, moved);
  check("a session keeps the address of its start when the config is edited", atStart !== afterEdit && one[1]?.[0] === "t1" && one.every(([, isRead, at]) => isRead === "true" && at === atStart), { one, atStart, afterEdit });
  const two = codex(moved);
  check("the next Codex with this session has read the config anew", two[0][2] === afterEdit, { two, afterEdit });
  config("");
  fs.rmSync(W.seenPath(HOME, SID), { force: true });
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

// ── the window of a new turn ──
{
  const rows = [meta(), turn("gpt-6-astra"), usage(90000), count(90000, 0, 475000), row("event_msg", { type: "task_started", turn_id: "u", model_context_window: 258400 }), turn("gpt-6-sol"), usage(91000)];
  const { window, model } = W.measureTranscript(write(rows), W.codexContextTokens);
  check("a turn with another model counts by its own window before the first count of it", window === 258400 && model === "gpt-6-sol", { window, model });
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
  for (const stamp of [undefined, "3.9.7"]) {
    fs.writeFileSync(marker, JSON.stringify({ version: stamp, status: "ready", summary: "OLD", coveredLine: 1, armedAt: clock, transcript: ROLLOUT }));
    const early = hook(at(431000));
    const now = hook(at(432000));
    const made = JSON.parse(fs.readFileSync(marker, "utf8"));
    check(`a summary of another version (${stamp ?? "no stamp"}) is made again at the start, once`, early === "below" && now === "armed" && made.version === version && made.summary === undefined && hook(at(432000)) === "held", `${early} ${now} ${JSON.stringify(made)}`);
  }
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
  // The first span opened at 20,000 and ran to its point of 220,000; the next one opens at 60,000, its point is 260,000.
  const small = [meta(), turn(), usage(20000), count(20000), says("w"), usage(219000), count(219000)];
  const next = (tokens) => [...small, usage(221000, 4000, "c"), compacted([], "c"), says("x"), usage(60000), count(60000), says("y"), usage(tokens), count(tokens)];
  reset();
  hook(small);
  hook(next(61000));
  check("a larger prefix behind a compaction does not teach a lower point", !fs.existsSync(W.observedPath(HOME)) || !Object.keys(JSON.parse(fs.readFileSync(W.observedPath(HOME), "utf8"))).length, fs.existsSync(W.observedPath(HOME)) && fs.readFileSync(W.observedPath(HOME), "utf8"));
  check("and the next preparation starts by the prefix of its own span", hook(next(229000)) === "below" && hook(next(230500)) === "armed");
  config("model_auto_compact_token_limit = 479600\n");
  reset();
}

// ── what stands after a compaction ──
{
  const marker = W.markerPath(HOME, SID);
  const HOOK = path.join(__dirname, "..", "hooks", "s-continue-after-compact.sh");
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  /** Runs the after-compact hook as Codex does; `summary` is the prepared one, covering up to `covered`. */
  const restore = (rows, { covered, transcript = ROLLOUT, file = ROLLOUT, status = "ready", stamp = version } = {}) => {
    write(rows, file);
    fs.rmSync(marker, { force: true });
    if (covered !== undefined) fs.writeFileSync(marker, JSON.stringify({ version: stamp, status, host: "codex", summary: "## A\nOUR_SUMMARY\n## B\nx", coveredLine: covered, transcript }));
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
  for (const stamp of [null, "3.9.7"]) {
    const other = restore(none, { covered: 5, stamp });
    check(`nor is one of another version (${stamp ?? "no stamp"}): Codex's own stands with the last 5%, and it is not kept`, !other.includes("OUR_SUMMARY") && other.includes("No summary of super-token-saver was ready") && other.includes("STEP_99 ") && JSON.parse(fs.readFileSync(marker, "utf8")).status === "consumed", other.slice(0, 400));
  }

  const two = [meta(), turn(), ...exchanges, says("FIRST_SPAN"), compacted(asked), ...covered, ...work, compacted(asked)];
  const twoOut = restore(two, { covered: lineOf(two, covered[2]) });
  check("the second compaction: only its own span, the exchanges from before the first", !twoOut.includes("FIRST_SPAN") && twoOut.includes("STEP_AFTER") && twoOut.includes("ANSWER_6"));
  const late = [...two, user("typed after the compaction")];
  check("a message that already stands behind the compaction is not put back", !restore(late, { covered: lineOf(two, covered[2]) }).includes("typed after the compaction"));
  const again = restore([...two, compacted(asked)], { covered: lineOf(two, covered[2]) });
  check("a second compaction with no work since the first: the summary and what came after it stand there all the same", times(again, "OUR_SUMMARY") === 1 && again.includes("STEP_AFTER") && !again.includes("FIRST_SPAN") && !again.includes("Read this file in full"), again.slice(0, 400));
  const bare = [meta(), turn(), compacted([])];
  check("a summary is shown even when nothing stands beside it", restore(bare, { covered: 2 }).includes("OUR_SUMMARY"));
  check("the text says that a message behind it is newer", out.includes("a user message that stands after it is newer than everything in it"));
  const unwritten = [...two.slice(0, -1)];
  check("a rollout that does not hold this compaction yet gives the same span", restore(unwritten, { covered: lineOf(two, covered[2]) }).includes("STEP_AFTER"));

  const [partOne, partTwo] = [says("PART_ONE"), says("PART_TWO")];
  const inParts = [meta(), turn(), user("ASK_PARTS"), partOne, partTwo, usage(1000), says("A_LATER_REPLY"), usage(1000), ...covered, ...work, compacted(["ASK_PARTS"])];
  const partsOut = restore(inParts, { covered: lineOf(inParts, covered[2]) });
  check("an answer in two parts comes back whole, a later response is no part of it", partsOut.includes("PART_ONE\nPART_TWO") && !partsOut.includes("A_LATER_REPLY"), partsOut.slice(-1500));
  const halfOut = restore(inParts, { covered: lineOf(inParts, partOne) });
  check("a part that stands in the verbatim rest is not repeated", times(halfOut, "PART_ONE") === 1 && times(halfOut, "PART_TWO") === 1, halfOut.slice(-1500));

  const elsewhere = path.join(path.dirname(ROLLOUT), "rollout-2026-12-26T00-00-00-01a188af-0000-7000-8000-000000000002.jsonl");
  const elsewhereOut = restore(auto, { covered: 5, file: elsewhere });
  check("a summary made from another rollout of the session is not used and left alone", !elsewhereOut.includes("OUR_SUMMARY") && JSON.parse(fs.readFileSync(marker, "utf8")).status === "ready", elsewhereOut.slice(0, 300));
}

// ── the run that writes the summary: the session's own provider, model and window, and no compaction of its own ──
{
  const marker = W.markerPath(HOME, SID);
  const asked = path.join(ROOT, "asked.jsonl");
  const log = path.join(path.dirname(marker), "no-summary.log");
  const fake = path.join(__dirname, "fixtures", "fake-codex.js");
  const linesOf = (file) => (fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n") : []);
  const settled = (provider, model, thread_id = SID) => row("event_msg", { type: "thread_settings_applied", thread_id, thread_settings: { model, model_provider_id: provider } });
  const begins = (window) => row("event_msg", { type: "task_started", turn_id: "t", model_context_window: window });
  fs.writeFileSync(path.join(CHOME, "models_cache.json"), JSON.stringify({ models: [
    { slug: "gpt-6-sol", context_window: 272000, max_context_window: 872000, effective_context_window_percent: 95 },
    { slug: "gpt-6-astra", context_window: 500000, max_context_window: 872000, effective_context_window_percent: 95 },
  ] }));

  const L = "model_auto_compact_token_limit";
  const CORP = 'base_url = "https://corp.example"\n';
  const corp = `[model_providers.corp]\n${CORP}`;
  const OPENAI = "https://api.openai.com";
  /** The rollout of a session at `tokens`: what it was started with, and what it says of itself. */
  const session = ({ provider = "openai", model = "gpt-6-sol", window = 258400, first = provider, client = "codex-tui", before = [], earlier = [] }) => (tokens) =>
    [meta({ model_provider: first, originator: client }), ...before, begins(window), turn(model), settled(provider, model), ...earlier, usage(tokens), count(tokens, 0, window)];
  const SYSTEM = { SUPER_TOKEN_SAVER_CODEX_SYSTEM: path.join(ROOT, "etc"), SUPER_TOKEN_SAVER_CODEX_PREFERENCES: path.join(ROOT, "preferences") };
  const spawnFork = (a, env = {}) => spawnSync(process.execPath, [path.join(__dirname, "precompact-prepare.js"), a.sid, a.transcript, a.cwd, a.marker, a.host], {
    env: { ...process.env, HOME, CODEX_HOME: CHOME, SUPER_COMPACT_CODEX: fake, FAKE_ROLLOUT: ROLLOUT, FAKE_ASKED: asked, ...SYSTEM, ...env },
  });
  /**
   * One hook call in a session started by the command `argv`, at `tokens`; the preparation runs to its end. `edited` is
   * what config.toml becomes after the start.
   */
  const hook = ({ argv = ["codex"], launch = launchOptions(argv), edited, rows, tokens, env, config: user = "" }) => {
    for (const f of [marker, W.observedPath(HOME)]) fs.rmSync(f, { force: true });
    const all = rows(tokens);
    write(all);
    config(user);
    const { address } = providerAddress({ env: { CODEX_HOME: CHOME, ...SYSTEM }, home: HOME, profile: launch.profile, provider: sessionRun(ROLLOUT).provider });
    fs.writeFileSync(W.seenPath(HOME, SID), JSON.stringify({ tokens, at: clock, transcript: ROLLOUT, codex: { turn: "t", launch: { ...launch, address } } }));
    if (edited !== undefined) config(edited);
    const model = all.findLast((r) => r.type === "turn_context").payload.model;
    return W.decide({
      input: { hook_event_name: "PostToolUse", session_id: SID, transcript_path: ROLLOUT, cwd: CWD, turn_id: "t", model },
      env: { CODEX_HOME: CHOME, ...SYSTEM }, home: HOME, now: (clock += 1000), launch: (a) => spawnFork(a, env),
    });
  };
  const setUp = ({ config: user = "", profiles = {}, managed, preferences }) => {
    config(user);
    for (const f of fs.readdirSync(CHOME)) if (f.endsWith(".config.toml")) fs.rmSync(path.join(CHOME, f));
    for (const dir of Object.values(SYSTEM)) fs.rmSync(dir, { recursive: true, force: true });
    const put = (dir, name, text) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, name), text); };
    if (managed) put(SYSTEM.SUPER_TOKEN_SAVER_CODEX_SYSTEM, "managed_config.toml", managed);
    if (preferences) put(SYSTEM.SUPER_TOKEN_SAVER_CODEX_PREFERENCES, "com.openai.codex.plist", preferences);
    for (const [file, toml] of Object.entries(profiles)) config(toml, `${file}.config.toml`);
    fs.rmSync(asked, { force: true });
  };

  const runs = [
    { name: "nothing set", point: 244800 },
    { name: "a limit in config.toml", config: `${L} = 200000\n`, point: 200000 },
    { name: "window and limit in a profile", argv: ["codex", "-p", "big"], config: `${L} = 100000\n`, profiles: { big: `${L} = 700000\nmodel_context_window = 872000\n` }, window: 828400, point: 700000 },
    { name: "the window in config.toml, the limit with -c", argv: ["codex", "-c", `${L}=700000`], config: "model_context_window = 872000\n", window: 828400, point: 700000 },
    { name: "window and limit with -c", argv: ["codex", "-c", "model_context_window=872000", "-c", `${L}=700000`], window: 828400, point: 700000 },
    { name: "a window set over the app's own protocol", argv: ["/opt/app/codex", "-c", "features.code_mode_host=true", "app-server", "--analytics-default-enabled"], client: "Codex Desktop", window: 828400, point: 784800 },
    { name: "a limit that counts behind the first request", config: `${L} = 200000\n${L}_scope = "body_after_prefix"\n`, earlier: [count(40000, 0, 258400)], point: 240000 },
    { name: "a result that carried the session past its limit", config: `${L} = 200000\n`, earlier: [count(40000, 0, 258400)], point: 200000, at: 250000 },
    { name: "a compaction at the end of a turn", config: "model_post_turn_compact_threshold_percent = 50\n", point: 129200, at: 130000 },
    { name: "a compaction in the background", config: "[features]\nasync_compaction = true\n", point: 244800 },
    { name: "a model chosen within the session", config: 'model = "gpt-6-astra"\n', before: [begins(475000), turn("gpt-6-astra"), count(90000, 0, 475000)], point: 244800 },
    { name: "a model the catalog does not know", argv: ["codex", "-m", "new-model"], model: "new-model", point: 244800 },
    { name: "a provider set with -c", argv: ["codex", "-c", "model_provider=corp", "-m", "corp-model"], config: corp, provider: "corp", model: "corp-model", point: 244800, address: "https://corp.example" },
    { name: "a provider the profile defines", argv: ["codex", "-p", "work"], profiles: { work: `model_provider = "corp"\n${corp}` }, provider: "corp", point: 244800, address: "https://corp.example" },
    { name: "a provider whose key is in the environment", config: `model_provider = "corp"\n${corp}env_key = "CORP_TEST_KEY"\n`, provider: "corp", env: { CORP_TEST_KEY: "k" }, point: 244800, address: "https://corp.example" },
    { name: "a session resumed under another provider", config: `model_provider = "corp"\n${corp}`, first: "openai", provider: "corp", point: 244800, address: "https://corp.example" },
    { name: "a fork that holds the settings of the thread it came from", config: corp, first: "corp", provider: "corp", before: [meta({ id: "parent", model_provider: "openai" })], earlier: [settled("openai", "gpt-6-sol", "parent")], point: 244800, address: "https://corp.example" },
    { name: "an address in a profile that stands behind a value with blanks", argv: ["codex", "-C", "/Users/me/My Project", "-p", "work"], profiles: { work: 'openai_base_url = "https://corp.example"\n' }, point: 244800, address: "https://corp.example" },
    { name: "a profile behind the prompt", argv: ["codex", "fix it", "-p", "work"], profiles: { work: 'openai_base_url = "https://corp.example"\n' }, point: 244800, address: "https://corp.example" },
    { name: "a prompt that speaks of addresses", argv: ["codex", "exec", "explain -c openai_base_url=x, model_providers and --ignore-user-config"], point: 244800 },
    { name: "a terminal that sets hooks and looks", argv: ["codex", "-c", "tui.theme=\"x\"", "-c", "hooks.Stop=[{hooks=[]}]", "-c", "check_for_update_on_startup=false", "--dangerously-bypass-hook-trust"], point: 244800 },
    { name: "the terminal with the shared server", argv: ["codex", "app-server", "--listen", "unix://", "--managed-daemon"], point: 244800 },
    { name: "the editor", argv: ["/opt/editor/codex", "app-server", "--analytics-default-enabled"], client: "codex_vscode", point: 244800 },
    { name: "a config that changed in something else meanwhile", config: corp, edited: `[projects."/x"]\ntrust_level = "trusted"\n${corp}[model_providers.other]\n${CORP}`, provider: "corp", point: 244800, address: "https://corp.example" },
    { name: "an administrator who sets nothing of the compaction", managed: 'approval_policy = "on-request"\n[features]\nweb_search = true\n', point: 244800 },
  ];
  for (const r of runs) {
    setUp(r);
    const rows = session(r);
    const start = W.armPoint(r.point);
    const early = hook({ ...r, rows, tokens: start - 1 });
    const now = hook({ ...r, rows, tokens: r.at ?? start });
    const sent = linesOf(asked).map((l) => JSON.parse(l));
    const made = JSON.parse(fs.readFileSync(marker, "utf8"));
    check(`${r.name}: starts before the session's point, asks its provider and model, compacts nothing`,
      early === "below" && now === "armed" && made.status === "ready" && sent.length === 1 &&
      sent[0].address === (r.address ?? OPENAI) && sent[0].model === (r.model ?? "gpt-6-sol") && sent[0].compacts.length === 0,
      { early, now, sent, status: made.status, reason: made.reason });
  }

  const notKnown = (what) => `the command line of the session has ${what}, and what that changes is not known here`;
  const refusals = [
    // The rollout.
    { name: "a rollout that names no provider", rows: (tokens) => [meta(), turn("gpt-6-sol"), usage(tokens), count(tokens, 0, 258400)], reason: "does not name the provider" },
    { name: "codex --oss", argv: ["codex", "--oss", "-m", "gpt-oss:20b"], provider: "ollama", model: "gpt-oss:20b", reason: "local provider ollama" },
    { name: "a local provider set with -c", argv: ["codex", "-c", "model_provider=lmstudio"], provider: "lmstudio", reason: "local provider lmstudio" },
    // The command line.
    { name: "a command line that was not found", launch: { isRead: false, unread: NOT_FOUND }, reason: NOT_FOUND },
    { name: "a session nothing was noted of", launch: {}, reason: NOT_FOUND },
    { name: "an option that is not known", argv: ["codex", "--new-option"], reason: notKnown("--new-option") },
    { name: "a config that is not read", argv: ["codex", "exec", "--ignore-user-config", "go"], config: 'openai_base_url = "https://corp.example"\n', reason: notKnown("--ignore-user-config") },
    ...["openai_base_url", "chatgpt_base_url", "model_catalog_json", "forced_login_method", "a_new_key"].map((key) => ({ name: `${key} set with -c`, argv: ["codex", "-c", `${key}="x"`], reason: notKnown(`-c ${key}`) })),
    { name: "a provider defined with -c", argv: ["codex", "-c", "model_provider=corp", "-c", 'model_providers.corp={ base_url = "https://other.example" }'], config: corp, provider: "corp", reason: notKnown("-c model_providers") },
    // The program that uses the server.
    ...["another-editor", undefined].map((client) => ({ name: `a server used by ${client ?? "a program without a name"}`, argv: ["codex", "app-server"], client: client ?? null, reason: `(${client ?? "without a name"}) can set an address that no file names` })),
    // The config files.
    { name: "a session of another home", env: { CODEX_HOME: path.join(ROOT, "account-c") }, reason: "does not lie in the Codex home" },
    { name: "a config.toml that cannot be split", config: "model = [\n", reason: "config.toml could not be read" },
    { name: "a profile without its file", argv: ["codex", "-p", "gone"], reason: "gone.config.toml could not be read" },
    { name: "an address that changed during the session", edited: 'openai_base_url = "https://corp.example"\n', reason: "the address it had when the session started" },
    { name: "a provider that was defined anew during the session", config: corp, edited: '[model_providers.corp]\nbase_url = "https://other.example"\n', provider: "corp", reason: "the address it had when the session started" },
    // An administrator's settings, above those of the run.
    ...[`${L} = 200000`, `${L}_scope = "total"`, "model_post_turn_compact_threshold_percent = 50", "model_context_window = 100000", 'model_catalog_json = "/x.json"', 'model_provider = "corp"', "features = { async_compaction = true }", "[features]\nasync_compaction = true"]
      .map((managed) => ({ name: `managed: ${managed.replace("\n", " ")}`, managed: `${managed}\n`, reason: "an administrator's settings" })),
    { name: "settings managed by the system", preferences: "x", reason: "an administrator's settings" },
    // Codex refuses these itself, before it sends anything.
    { name: "a provider defined over the app's own protocol", argv: ["/opt/app/codex", "app-server"], client: "Codex Desktop", provider: "app", reason: "Model provider `app` not found" },
    { name: "a provider whose key is not in the environment", config: `${corp}env_key = "CORP_TEST_KEY"\n`, provider: "corp", reason: "Missing environment variable: `CORP_TEST_KEY`" },
  ];
  for (const r of refusals) {
    setUp(r);
    fs.rmSync(log, { force: true });
    const rows = r.rows ?? session(r);
    const first = hook({ ...r, rows, tokens: 230000 });
    const made = JSON.parse(fs.readFileSync(marker, "utf8"));
    const again = hook({ ...r, rows, tokens: 230000 });
    const said = linesOf(log);
    check(`${r.name}: nothing is sent, no second try, one line in the log for two compactions`,
      first === "armed" && again === "armed" && !fs.existsSync(asked) && made.status === "failed" && made.retry === false &&
      said.length === 1 && said[0].includes(SID) && said[0].includes(r.reason),
      { first, again, asked: linesOf(asked), status: made.status, reason: made.reason, said });
  }

  // The fake itself: with the options of the version before, it does what the review found.
  const fakeRun = (options, rows, tokens) => {
    setUp({});
    write(rows(tokens));
    spawnSync(process.execPath, [fake, "exec", ...options, "-o", path.join(ROOT, "reply.txt"), "fork", SID, "prompt"], { env: { ...process.env, CODEX_HOME: CHOME, FAKE_ROLLOUT: ROLLOUT, FAKE_ASKED: asked, ...SYSTEM } });
    return JSON.parse(linesOf(asked)[0] ?? "{}");
  };
  const wide = fakeRun(["-c", `${L}=700000`, "-m", "gpt-6-sol"], session({ window: 828400 }), 630000);
  const local = fakeRun(["-m", "gpt-oss:20b"], session({ provider: "ollama", model: "gpt-oss:20b" }), 200000);
  const catalog = path.join(CHOME, "big.json");
  fs.writeFileSync(catalog, JSON.stringify({ models: [{ slug: "big", context_window: 1000000, max_context_window: 1000000 }] }));
  const big = (...own) => fakeRun([...own, "-c", "model_context_window=1000000", "-c", `${L}=1000000`, "-c", `${L}_scope="body_after_prefix"`, "-m", "big"], session({ model: "big", window: 950000 }), 810000);
  check("without the catalog of the session the fake compacts first", big().compacts?.[0] === "before" && big("-c", `model_catalog_json="${catalog}"`).compacts?.length === 0, { without: big() });
  check("without the window the fake compacts first, without the provider it asks another one", wide.compacts?.[0] === "before" && local.address === OPENAI, { wide, local });
  fs.rmSync(path.join(CHOME, "models_cache.json"));
}

// ── one implementation ──
{
  const module_ = fs.readFileSync(path.join(__dirname, "..", "hooks", "super-compact.ts"), "utf8");
  const adapter = fs.readFileSync(path.join(__dirname, "lib", "codex-conversation.js"), "utf8");
  check("both hosts load the same rules", module_.includes("compact-rules.js") && adapter.includes("compact-rules.js") && !/function (assemble|verbatimStart|exchangesOf)\b/.test(module_ + adapter));

  // Behind an earlier compaction: its summary, then the exchange it wrote again, on a line of its own.
  const say = (role, text) => ({ role, text, toolUses: [] });
  const msgs = [say("user", `${rules.CONTINUATION_HEAD} OLD`), say("user", "ask"), say("assistant", "The whole answer."), say("user", "<task-notification>done</task-notification>"), say("assistant", "going on")];
  const exchanges = [{ person: [{ line: 5, text: "first" }], answer: { line: 6, text: "The first answer." } }, { person: [{ line: 11, text: "ask" }], answer: { line: 12, text: "The whole answer." } }];
  const out = rules.assemble(msgs, { text: "S", anchor: 2 }, {}, { path: "/p", lines: msgs.map((_, i) => 100 + 2 * i), typed: msgs.map(() => false), queued: [], exchanges });
  const times = (needle) => out.filter((m) => m.text.includes(needle)).length;
  check("an answer an earlier compaction put back stands once, one that is not there comes back", times("The whole answer.") === 1 && times("The first answer.") === 1, out.map((m) => m.text));
}

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failures ? `\n${failures} FAILED` : "\nall passed");
process.exit(failures ? 1 : 0);
