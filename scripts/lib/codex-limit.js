/**
 * codex-limit.js — the context size at which Codex compacts this session, as Codex works it out
 * (openai/codex rust-v0.177.1: ModelInfo::auto_compact_token_limit, context_window_token_status):
 *
 *   full window  = the model's, or `model_context_window` of the config. A rollout reports the part the
 *                  model may use, `effective_context_window_percent` of it (95 unless the model says other)
 *   limit        = min(model_auto_compact_token_limit, 90% of the full window); the 90% is Codex's own
 *                  fraction and stands alone when nothing is configured
 *   scope        = with `model_auto_compact_token_limit_scope = "body_after_prefix"` the limit counts only
 *                  what came after the first request since the last compaction
 *   turn end     = `model_post_turn_compact_threshold_percent` of the usable window, when set
 *   never past the usable window.
 *
 * Codex's config layers, lowest first: system, user, the selected profile's file, trusted projects from
 * the repository down to the cwd, the command line, managed. A hook is told none of them. The home is the
 * one the rollout lies in, and the profile and `-c` settings are read off the command line of the Codex
 * that runs the hook. What the desktop app sets over its own protocol no file holds; there the size an
 * earlier compaction of the session ran at corrects the point (observed thresholds in precompact-watch.js).
 */

const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const hostPaths = require("./host-paths.js");

/** Codex's own: ModelInfo::auto_compact_token_limit takes context_window * 9 / 10. */
const LIMIT_SHARE = 0.9;
/** Codex's default for a model that names no effective_context_window_percent. */
const DEFAULT_EFFECTIVE_PERCENT = 95;

const LIMIT = "model_auto_compact_token_limit";
const SCOPE = "model_auto_compact_token_limit_scope";
const TURN_END = "model_post_turn_compact_threshold_percent";
const KEYS = [LIMIT, SCOPE, TURN_END];

/** Hook process, its shell, Codex; one more for a wrapper. */
const MAX_ANCESTORS = 4;

function read(file) {
  try { return fs.readFileSync(file, "utf8"); } catch { return ""; }
}

const KEY_LINE = new RegExp(`^\\s*(${KEYS.join("|")})\\s*=\\s*["']?([\\w]+)`, "gm");

/** The compaction keys of a config.toml; they stand at its top level, before the first table. */
const settingsOf = (toml) => Object.fromEntries(Array.from(toml.split(/^\s*\[/m)[0].matchAll(KEY_LINE), (m) => [m[1], m[2]]));

const integer = (v) => {
  const n = parseInt(String(v ?? "").replace(/_/g, ""), 10);
  return Number.isFinite(n) && n > 0 ? n : undefined;
};

/** The directories from the repository's root down to `cwd`; only `cwd` outside a repository. */
function projectDirs(cwd) {
  const dirs = [];
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    dirs.unshift(dir);
    if (fs.existsSync(path.join(dir, ".git"))) return dirs;
    if (path.dirname(dir) === dir) return [cwd];
  }
}

/** Whether the user's config trusts `dir`. */
function isTrusted(toml, dir) {
  const at = toml.indexOf(`[projects.${JSON.stringify(dir)}]`);
  return at >= 0 && /^\s*trust_level\s*=\s*"trusted"/m.test(toml.slice(at).split(/\n\s*\[/)[0]);
}

function projectSettings(cwd, userToml) {
  if (!cwd) return [];
  const dirs = projectDirs(cwd);
  const layers = dirs.map((dir) => ({ dir, toml: read(path.join(dir, ".codex", "config.toml")) })).filter((l) => l.toml);
  return layers.filter((l) => isTrusted(userToml, l.dir) || isTrusted(userToml, dirs[0])).map((l) => settingsOf(l.toml));
}

/** The compaction settings that hold for the session, merged in Codex's order. */
function sessionSettings({ env, home, cwd, transcript, launch }) {
  const codexHome = hostPaths.codexHomeOf(transcript) ?? hostPaths.codexHome(env, home);
  const system = env.SUPER_TOKEN_SAVER_CODEX_SYSTEM || "/etc/codex";
  const userToml = read(path.join(codexHome, "config.toml"));
  return Object.assign(
    {},
    settingsOf(read(path.join(system, "config.toml"))),
    settingsOf(userToml),
    launch.profile ? settingsOf(read(path.join(codexHome, `${launch.profile}.config.toml`))) : {},
    ...projectSettings(cwd, userToml),
    launch.overrides ?? {},
    settingsOf(read(path.join(system, "managed_config.toml"))),
  );
}

/** What Codex's catalog says of the model: its own limit and the share of the window it may use. */
function catalogEntry({ env, home, transcript, model }) {
  try {
    const file = path.join(hostPaths.codexHomeOf(transcript) ?? hostPaths.codexHome(env, home), "models_cache.json");
    return JSON.parse(fs.readFileSync(file, "utf8")).models.find((m) => m.slug === model) ?? {};
  } catch {
    return {};
  }
}

/** The profile and the compaction settings in a Codex command line; undefined for another program's. */
function launchOptions(commandLine) {
  const program = commandLine.trim().split(/\s+/)[0] ?? "";
  if (!/^codex\b/.test(path.basename(program))) return undefined;
  const profile = /\s(?:-p|--profile)[ =]([\w.-]+)/.exec(commandLine)?.[1];
  const set = new RegExp(`\\s(?:-c|--config)[ =]["']?(${KEYS.join("|")})=["']?(\\w+)`, "g");
  return { ...(profile && { profile }), overrides: Object.fromEntries(Array.from(commandLine.matchAll(set), (m) => [m[1], m[2]])) };
}

/** The options of the Codex this hook runs under, off the command lines of its ancestors; {} when none is found. */
function runningLaunch() {
  for (let pid = process.ppid, i = 0; pid > 1 && i < MAX_ANCESTORS; i++) {
    const line = /^\s*(\d+)\s+(.*)/.exec(spawnSync("ps", ["-o", "ppid=,args=", "-p", String(pid)], { encoding: "utf8", timeout: 1_000 }).stdout ?? "");
    if (!line) return {};
    const options = launchOptions(line[2]);
    if (options) return options;
    pid = Number(line[1]);
  }
  return {};
}

/**
 * The point for this session: { threshold, window, source }. `window` is the usable window the rollout
 * reports, `prefix` gives the size of the first request since the last compaction, asked for only when it
 * counts. Without a reported window no
 * request has been counted yet: there is no threshold, and nothing is started.
 */
function codexPoint({ env, home, cwd, transcript, model, window, prefix, launch = runningLaunch() }) {
  if (!integer(window)) return { threshold: undefined, window: undefined, source: "unknown" };
  const settings = sessionSettings({ env, home, cwd, transcript, launch });
  const catalog = catalogEntry({ env, home, transcript, model });
  const full = Math.round((window * 100) / (catalog.effective_context_window_percent || DEFAULT_EFFECTIVE_PERCENT));
  const share = Math.floor(LIMIT_SHARE * full);
  const configured = integer(settings[LIMIT]) ?? integer(catalog.auto_compact_token_limit);
  const isScoped = settings[SCOPE] === "body_after_prefix";
  // Scoped, Codex takes a configured limit as it stands, without the cap.
  const limit = configured === undefined ? share : isScoped && settings[LIMIT] ? configured : Math.min(configured, share);
  const turnEnd = integer(settings[TURN_END]);
  const threshold = Math.min(
    window,
    limit + (isScoped ? prefix?.() ?? 0 : 0),
    turnEnd ? Math.floor((window * turnEnd) / 100) : Infinity,
  );
  return { threshold, window, source: configured !== undefined && limit < share ? "codex-config" : "codex-window" };
}

module.exports = { codexPoint, launchOptions, runningLaunch };
