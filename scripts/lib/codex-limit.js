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
 * The window comes from the rollout. The limit, its scope and the compaction at the end of a turn stand in no
 * row of it, so these three alone are put together from Codex's config layers, lowest first: system, user, the
 * selected profile's file, trusted projects from the repository down to the cwd, the command line, managed. A
 * hook is told none of them. The home is the one the rollout lies in, and the profile and `-c` settings are read
 * off the command line of the Codex that runs the hook. What the desktop app sets over its own protocol no file
 * holds. Where this reading is wrong, the size an earlier compaction ran at lowers the point (observed thresholds
 * in precompact-watch.js), and the summary comes too early or too late, never from another provider or model:
 * the run that writes it does not depend on it (codex-fork.js).
 */

const { spawnSync } = require("child_process");
const fs = require("fs");
const path = require("path");
const hostPaths = require("./host-paths.js");
const { statements } = require("./toml.js");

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

/** The compaction keys of a config.toml; they stand at its top level. */
const settingsOf = (toml) =>
  Object.fromEntries(statements(toml).filter((s) => s.path.length === 1 && KEYS.includes(s.path[0])).map((s) => [s.path[0], s.value]));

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

/** A path as the file system spells it; as given when there is nothing there. */
function real(file) {
  try { return fs.realpathSync(file); } catch { return file; }
}

/**
 * The main checkout of the linked worktree `root`; undefined for any other directory. The worktree's `.git` is a
 * file that names a folder under `.git/worktrees` of the main checkout, and that folder names the worktree.
 */
function mainCheckout(root) {
  const named = /^gitdir:\s*(.+?)\s*$/m.exec(read(path.join(root, ".git")))?.[1];
  if (!named) return undefined;
  const gitDir = path.resolve(root, named);
  const back = read(path.join(gitDir, "gitdir")).trim();
  const isLinked = path.basename(path.dirname(gitDir)) === "worktrees" && back && real(path.dirname(path.resolve(gitDir, back))) === real(root);
  return isLinked ? path.resolve(gitDir, "../../..") : undefined;
}

/** What the config files save about directories: path -> trust level, a later file over an earlier one. */
const savedTrust = (tomls) =>
  new Map(tomls.flatMap(statements).filter((s) => s.path.length === 3 && s.path[0] === "projects" && s.path[2] === "trust_level").map((s) => [s.path[1], s.value]));

/**
 * The settings of the project's own `.codex` folders, from the repository down to `cwd`, as far as Codex reads
 * them. The first decision saved for the folder's directory, the repository, or the main checkout of a linked
 * worktree holds (decision_for_dir). The folder that is the Codex home itself is no project's.
 */
function projectSettings({ cwd, codexHome, tomls }) {
  if (!cwd) return [];
  const dirs = projectDirs(cwd);
  const trust = savedTrust(tomls);
  const isTrusted = (dir) =>
    [dir, dirs[0], mainCheckout(dirs[0])].filter(Boolean).flatMap((d) => [real(d), d]).map((d) => trust.get(d)).find(Boolean) === "trusted";
  return dirs
    .filter((dir) => real(path.join(dir, ".codex")) !== real(codexHome) && isTrusted(dir))
    .map((dir) => settingsOf(read(path.join(dir, ".codex", "config.toml"))));
}

/** The compaction settings that hold for the session, merged in Codex's order. */
function sessionSettings({ env, home, cwd, transcript, launch }) {
  const codexHome = hostPaths.codexHomeOf(transcript) ?? hostPaths.codexHome(env, home);
  const system = env.SUPER_TOKEN_SAVER_CODEX_SYSTEM || "/etc/codex";
  const tomls = [
    path.join(system, "config.toml"),
    path.join(codexHome, "config.toml"),
    ...(launch.profile ? [path.join(codexHome, `${launch.profile}.config.toml`)] : []),
  ].map(read);
  return Object.assign(
    {},
    ...tomls.map(settingsOf),
    ...projectSettings({ cwd, codexHome, tomls }),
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

/** The whole window of the model, of which the rollout reports the part it may use, rounded down. */
function fullWindow({ window, ...session }) {
  return Math.ceil((window * 100) / (catalogEntry(session).effective_context_window_percent || DEFAULT_EFFECTIVE_PERCENT));
}

/** The subcommands that run a session, and the options that take no value (Codex 0.177.1). */
const COMMANDS = new Set(["exec", "e", "resume", "fork", "review", "app-server"]);
const FLAGS = new Set([
  "--all", "--approve-for-me", "--dangerously-bypass-approvals-and-sandbox", "--dangerously-bypass-hook-trust",
  "--ephemeral", "--experimental-json", "--full-auto", "--ignore-rules", "--ignore-user-config", "--json", "--last",
  "--no-alt-screen", "--no-daemon", "--oss", "--search", "--skip-git-repo-check", "--strict-config", "--trust",
  "--uncommitted", "--worktree", "--yolo",
]);
const OVERRIDE = new RegExp(`^["']?(${KEYS.join("|")})=["']?(\\w+)`);
/**
 * A word of a command line; ps drops the shell's quotes, those inside a value, its brackets and its braces remain.
 * Braces are followed one table deep within another.
 */
const WORD = /(?:"[^"]*"|\[[^\]]*\]|\{(?:[^{}]|\{[^{}]*\})*\}|\S)+/g;

/**
 * The options in front of the prompt, as [name, value]. ps joins the arguments with blanks, so behind the first
 * word of the prompt nothing tells an option from what the person wrote, and reading ends there. A value with
 * blanks that carries no quotes of its own ends it too. The first word behind `resume` or `fork` is the session,
 * by its id or its name, unless `--last` stands before it.
 */
function optionsOf(words) {
  const options = [];
  let isExec = false;
  let isReopened = false;
  let isSessionNext = false;
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (!isReopened && COMMANDS.has(word)) {
      isExec ||= word === "exec" || word === "e";
      isReopened = isSessionNext = word === "resume" || word === "fork";
      continue;
    }
    if (isSessionNext && !word.startsWith("-")) {
      isSessionNext = false;
      continue;
    }
    const [, name, joined] = /^(--[\w-]+|-\w)=?([\s\S]*)$/.exec(word) ?? [];
    if (!name) break;
    if (name === "--last") isSessionNext = false;
    const hasOwnWord = !joined && !FLAGS.has(name) && words[i + 1] !== undefined && !words[i + 1].startsWith("-");
    options.push([name, hasOwnWord ? words[++i] : joined]);
    // The one option that takes several values; behind `exec resume` and `exec fork`, or joined to its value, it takes one.
    const takesSeveral = (name === "-i" || name === "--image") && hasOwnWord && !(isExec && isReopened);
    if (takesSeveral) while (words[i + 1] && !words[i + 1].startsWith("-")) i++;
  }
  return options;
}

/**
 * What says where a provider lies, or that the config that says it was not read. Looked for in the whole line, the
 * prompt too: a word too many costs a summary, one overlooked could send the conversation to another address.
 */
const PROVIDER_ADDRESS = /\bmodel_providers\b|\b(?:openai|chatgpt)_base_url\b|--ignore-user-config\b/;

/**
 * The profile and the compaction settings in a Codex command line, and whether it sets a provider's address;
 * undefined for another program's.
 */
function launchOptions(commandLine) {
  const [program = "", ...words] = commandLine.replace(/\s*=\s*/g, "=").match(WORD) ?? [];
  if (!/^codex\b/.test(path.basename(program))) return undefined;
  const options = optionsOf(words);
  const profile = options.filter(([name]) => name === "-p" || name === "--profile").pop()?.[1];
  const set = options.filter(([name]) => name === "-c" || name === "--config").map(([, value]) => OVERRIDE.exec(value)).filter(Boolean);
  return {
    ...(profile && { profile }),
    overrides: Object.fromEntries(set.map((m) => [m[1], m[2]])),
    ...(PROVIDER_ADDRESS.test(commandLine) && { setsAddress: true }),
  };
}

/** The options of the Codex this hook runs under, off the command lines of its ancestors; {} when none is found. */
function runningLaunch() {
  for (let pid = process.ppid, i = 0; pid > 1 && i < MAX_ANCESTORS; i++) {
    const line = /^\s*(\d+)\s+(.*)/.exec(spawnSync("ps", ["-ww", "-o", "ppid=,args=", "-p", String(pid)], { encoding: "utf8", timeout: 1_000 }).stdout ?? "");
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
 * counts. Without a reported window no request has been counted yet: there is no threshold, and nothing is
 * started.
 */
function codexPoint({ env, home, cwd, transcript, model, window, prefix, launch = runningLaunch() }) {
  if (!integer(window)) return { threshold: undefined, window: undefined, source: "unknown" };
  const settings = sessionSettings({ env, home, cwd, transcript, launch });
  const catalog = catalogEntry({ env, home, transcript, model });
  const share = Math.floor(LIMIT_SHARE * fullWindow({ env, home, transcript, model, window }));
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

module.exports = { codexPoint, fullWindow, launchOptions, runningLaunch };
