#!/usr/bin/env node
/**
 * test-host-paths.js — the plugin in isolated environments: where it looks and what it does without.
 *
 * Cases: no variable set; CLAUDE_CONFIG_DIR; HOME changed; both; CODEX_HOME; a transcript outside every
 * known folder; a data folder that cannot be written; two environments at once; a session resumed in
 * another environment; a path with blanks and through a symbolic link. The watcher and the line lookup
 * run as the host runs them, as processes with the hook's JSON on stdin. No preparation is started.
 *
 * Usage: node scripts/test-host-paths.js
 */

const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");
const P = require("./lib/host-paths.js");
const W = require("./precompact-watch.js");

let failures = 0;
function check(name, cond, detail) {
  if (!cond) failures++;
  console.log(`${cond ? "OK  " : "FAIL"} ${name}${cond || detail === undefined ? "" : `\n       ${JSON.stringify(detail)}`}`);
}

const ROOT = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "sts-paths-")));
const HOME = path.join(ROOT, "home with blanks");
const PREPARER = path.join(ROOT, "no-preparer.js");
fs.mkdirSync(HOME, { recursive: true });
fs.writeFileSync(PREPARER, "");

// ── where things are ──
const both = { HOME: "/h", CLAUDE_CONFIG_DIR: "/c", CODEX_HOME: "/x" };
check("no variable set: the home folder", P.claudeConfigDir({ HOME: "/h" }) === "/h/.claude" && P.claudeStateFile({ HOME: "/h" }) === "/h/.claude.json" && P.codexHome({ HOME: "/h" }) === "/h/.codex");
check("CLAUDE_CONFIG_DIR holds the settings and the state file", P.claudeConfigDir(both) === "/c" && P.claudeStateFile(both) === "/c/.claude.json");
check("CODEX_HOME holds the Codex files", P.codexHome(both) === "/x");
check("the plugin's data stay with the home folder", P.dataBase(P.homeDir(both)) === "/h/.claude/super-token-saver-data");
const files = P.settingsFiles({ ...both, CLAUDE_PROJECT_DIR: "/p", SUPER_TOKEN_SAVER_MANAGED_SETTINGS: "/m.json" }, "/h", "/p/sub");
check("settings: user, project, project local, managed", JSON.stringify(files) === JSON.stringify(["/c/settings.json", "/p/.claude/settings.json", "/p/.claude/settings.local.json", "/m.json"]), files);
check("the config folder is read off the transcript", P.configDirOf("/c/projects/-p/s.jsonl") === "/c" && P.configDirOf("/elsewhere/s.jsonl") === undefined);

// ── the watcher and the line lookup, as processes ──
const row = (r) => JSON.stringify(r);
function session(file, tokens) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, [
    row({ type: "user", message: { role: "user", content: "go" } }),
    row({ type: "assistant", message: { id: "m1", model: "claude-opus-5-5", role: "assistant", content: [{ type: "text", text: "x" }], usage: { input_tokens: tokens, output_tokens: 0 } } }),
  ].join("\n") + "\n");
}
function watch(sid, transcript, env, home = HOME) {
  const r = spawnSync(process.execPath, [path.join(__dirname, "precompact-watch.js")], {
    input: JSON.stringify({ hook_event_name: "Stop", session_id: sid, transcript_path: transcript, cwd: ROOT }), encoding: "utf8",
    env: { PATH: process.env.PATH, HOME: home, SUPER_COMPACT_WATCH_DEBUG: "1", SUPER_COMPACT_PREPARER: PREPARER, SUPER_TOKEN_SAVER_MANAGED_SETTINGS: "/none", ...env },
  });
  return { code: r.status, said: r.stderr.trim(), ms: r };
}
const lines = (sid, env, home = HOME) => spawnSync(process.execPath, [path.join(__dirname, "transcript-lines.js"), sid, ROOT], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: home, ...env } });
const windowOf = (dir, n) => { fs.mkdirSync(dir, { recursive: true }); fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ autoCompactWindow: n })); };

windowOf(path.join(HOME, ".claude"), 600000);
const A = path.join(ROOT, "account a");
const B = path.join(ROOT, "account-b");
windowOf(A, 400000);
windowOf(B, 200000);
const inside = (dir, sid) => path.join(dir, "projects", "-p", `${sid}.jsonl`);

session(inside(path.join(HOME, ".claude"), "s-home"), 340000);
check("no variable set: the settings of the home folder decide", watch("s-home", inside(path.join(HOME, ".claude"), "s-home"), {}).said === "below");
session(inside(A, "s-a"), 340000);
check("CLAUDE_CONFIG_DIR: its settings decide", watch("s-a", inside(A, "s-a"), { CLAUDE_CONFIG_DIR: A }).said === "armed");
check("its transcript is found without the variable once a hook ran", lines("s-a", {}).status === 0);
session(inside(B, "s-b"), 140000);
check("two environments at once: each has its own threshold and marker", watch("s-b", inside(B, "s-b"), { CLAUDE_CONFIG_DIR: B }).said === "armed" && JSON.parse(fs.readFileSync(W.markerPath(HOME, "s-b"), "utf8")).threshold === 167000 && JSON.parse(fs.readFileSync(W.markerPath(HOME, "s-a"), "utf8")).threshold === 367000);

const HOME2 = path.join(ROOT, "home2");
windowOf(path.join(HOME2, ".claude"), 200000);
session(inside(path.join(HOME2, ".claude"), "s-h2"), 140000);
check("HOME changed: its settings and its data", watch("s-h2", inside(path.join(HOME2, ".claude"), "s-h2"), {}, HOME2).said === "armed" && fs.existsSync(W.markerPath(HOME2, "s-h2")) && !fs.existsSync(W.markerPath(HOME, "s-h2")));
session(inside(A, "s-both"), 340000);
check("HOME and CLAUDE_CONFIG_DIR changed: settings from one, data in the other", watch("s-both", inside(A, "s-both"), { CLAUDE_CONFIG_DIR: A }, HOME2).said === "armed" && fs.existsSync(W.markerPath(HOME2, "s-both")));

const outside = path.join(ROOT, "somewhere", "s-out.jsonl");
session(outside, 540000);
check("a transcript outside every known folder: the path the hook names is used", watch("s-out", outside, {}).said === "armed" && JSON.parse(lines("s-out", {}).stdout).path === outside);

session(inside(B, "s-a"), 340000);
fs.writeFileSync(W.markerPath(HOME, "s-a"), JSON.stringify({ status: "ready", armedAt: Date.now(), transcript: inside(A, "s-a"), coveredLine: 9000 }));
check("a session resumed in another environment: the summary of the other transcript is dropped, a new one starts", watch("s-a", inside(B, "s-a"), { CLAUDE_CONFIG_DIR: B }).said === "armed" && JSON.parse(fs.readFileSync(W.markerPath(HOME, "s-a"), "utf8")).transcript === inside(B, "s-a"));

const LINK = path.join(ROOT, "link");
fs.symlinkSync(A, LINK);
session(inside(A, "s-link"), 340000);
check("through a symbolic link", watch("s-link", inside(LINK, "s-link"), { CLAUDE_CONFIG_DIR: LINK }).said === "armed" && lines("s-link", {}).status === 0);

const LOCKED = path.join(ROOT, "locked");
windowOf(path.join(LOCKED, ".claude"), 200000);
session(inside(path.join(LOCKED, ".claude"), "s-lock"), 140000);
fs.chmodSync(path.join(LOCKED, ".claude"), 0o500);
const locked = watch("s-lock", inside(path.join(LOCKED, ".claude"), "s-lock"), {}, LOCKED);
check("a data folder that cannot be written: the hook ends well", locked.code === 0, locked.said);
fs.chmodSync(path.join(LOCKED, ".claude"), 0o700);
const gone = watch("s-gone", inside(path.join(HOME, ".claude"), "s-home"), {}, path.join(ROOT, "no", "home"));
check("a home folder that does not exist: the hook ends well", gone.code === 0, gone.said);

const CHOME = path.join(ROOT, "codex home");
fs.mkdirSync(CHOME);
fs.writeFileSync(path.join(CHOME, "config.toml"), "model_auto_compact_token_limit = 100000\n");
const rollout = path.join(CHOME, "sessions", "r.jsonl");
fs.mkdirSync(path.dirname(rollout));
fs.writeFileSync(rollout, [row({ type: "session_meta", payload: { id: "s-codex" } }), row({ type: "event_msg", payload: { type: "token_count", info: { last_token_usage: { input_tokens: 80000, output_tokens: 0 }, model_context_window: 400000 } } })].join("\n") + "\n");
check("the home a rollout lies in decides, whatever CODEX_HOME says", ["s-codex", "s-codex2"].every((sid, i) => watch(sid, rollout, i ? { CODEX_HOME: path.join(ROOT, "other") } : {}).said === "armed"));
const loose = path.join(ROOT, "loose.jsonl");
fs.copyFileSync(rollout, loose);
check("a rollout outside every home: the config of CODEX_HOME decides", watch("s-codex3", loose, { CODEX_HOME: CHOME }).said === "armed" && watch("s-codex4", loose, {}).said === "below");

fs.rmSync(ROOT, { recursive: true, force: true });
console.log(failures ? `\n${failures} failed` : "\nall passed");
process.exit(failures ? 1 : 0);
