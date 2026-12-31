/**
 * host-paths.js — where the host and this plugin keep things, for the scripts that prepare and place the
 * summary of a compaction. A session may run in an isolated environment, with its own CLAUDE_CONFIG_DIR,
 * CODEX_HOME or HOME, in a container, or for another account.
 *
 * Order for the live session: what the hook input names (transcript_path, cwd) comes first and is
 * the caller's to use; then the host's variable or default. Historical lookup across accounts
 * goes through transcript-roots.js.
 *
 * The plugin's own data is shared by all environments of one home folder, on purpose: /usage-view and
 * /s-continue show one person's sessions, whichever account ran them. Nothing collides there: a marker is
 * named after its session id, and holds the transcript it was made from; a learned value is keyed by
 * config folder and model.
 */

const fs = require("fs");
const os = require("os");
const path = require("path");

/** The home folder: HOME, else the account's; "" when neither can be told (a container without either). */
function homeDir(env = process.env) {
  if (env.HOME) return env.HOME;
  try { return os.homedir(); } catch { return ""; }
}

/** Claude Code's config folder: settings.json, projects/, plugins/. */
const claudeConfigDir = (env = process.env, home = homeDir(env)) => env.CLAUDE_CONFIG_DIR || path.join(home, ".claude");

/** Claude Code's state file: inside CLAUDE_CONFIG_DIR when that is set, else beside ~/.claude. */
const claudeStateFile = (env = process.env, home = homeDir(env)) => path.join(env.CLAUDE_CONFIG_DIR || home, ".claude.json");

const codexHome = (env = process.env, home = homeDir(env)) => env.CODEX_HOME || path.join(home, ".codex");

/** The plugin's data, shared by every environment under this home folder. */
const dataBase = (home = homeDir()) => path.join(home, ".claude", "super-token-saver-data");

/** Settings an organization sets for the machine; they win over every other file. */
const managedSettingsFile = (platform = process.platform) =>
  platform === "darwin" ? "/Library/Application Support/ClaudeCode/managed-settings.json"
    : platform === "win32" ? "C:\\Program Files\\ClaudeCode\\managed-settings.json"
      : "/etc/claude-code/managed-settings.json";

/**
 * The settings files Claude Code merges, lowest precedence first: user, project, project local, managed.
 * The command line stands between the last two and no hook can read it; the engine's own figure, which
 * the hooks module writes, holds what it changed.
 */
function settingsFiles(env, home, cwd) {
  const project = env.CLAUDE_PROJECT_DIR || cwd;
  return [
    path.join(claudeConfigDir(env, home), "settings.json"),
    ...(project ? [path.join(project, ".claude", "settings.json"), path.join(project, ".claude", "settings.local.json")] : []),
    env.SUPER_TOKEN_SAVER_MANAGED_SETTINGS || managedSettingsFile(),
  ];
}

/** The config folder a transcript lies in: <config>/projects/<project>/<session>.jsonl. */
function configDirOf(transcript) {
  const projects = path.dirname(path.dirname(transcript));
  return path.basename(projects) === "projects" ? path.dirname(projects) : undefined;
}

/** The Codex home a rollout lies in: <home>/sessions/YYYY/MM/DD/rollout-….jsonl, or <home>/archived_sessions/…. */
function codexHomeOf(rollout) {
  const parts = path.dirname(rollout).split(path.sep);
  const at = Math.max(parts.lastIndexOf("sessions"), parts.lastIndexOf("archived_sessions"));
  return at > 0 ? parts.slice(0, at).join(path.sep) : undefined;
}

module.exports = { homeDir, claudeConfigDir, claudeStateFile, codexHome, codexHomeOf, dataBase, settingsFiles, configDirOf };
