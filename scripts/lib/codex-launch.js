/**
 * codex-launch.js — what the command line of the running Codex says about the session (options of rust-v0.177.1).
 *
 * The run that writes the summary goes to the address and the model catalog of the config files. A command line can
 * set others, so it has to be understood whole: an option or a `-c` key that is not on the lists below is not passed
 * over but named in `unread`, and such a session gets no summary (codex-fork.js). A new option of Codex goes on a
 * list only after its source shows that it changes neither the provider's address, nor the login, nor the catalog,
 * nor which config files are read.
 */

const path = require("path");
const { COMPACTION_KEYS } = require("./codex-limit.js");
const { commandLineOf } = require("./command-line.js");
const { unquote } = require("./toml.js");

const SWITCHES = new Set([
  "--all", "--analytics-default-enabled", "--approve-for-me", "--dangerously-bypass-approvals-and-sandbox",
  "--dangerously-bypass-hook-trust", "--ephemeral", "--experimental-json", "--full-auto", "--ignore-rules",
  "--include-non-interactive", "--json", "--last", "--managed-daemon", "--no-alt-screen", "--no-daemon",
  "--not-so-yolo", "--oss", "--remote-control", "--search", "--skip-git-repo-check", "--stdio", "--strict-config",
  "--trust", "--uncommitted", "--worktree", "--yolo",
]);
/** Options with a value, and how many words it takes. Further pictures behind `-i` are words like those of a prompt. */
const VALUES = new Map([
  ...[
    "-a", "--ask-for-approval", "--add-dir", "--base", "-C", "--cd", "--code-mode-host", "--color", "--commit", "-c",
    "--config", "--disable", "--enable", "-i", "--image", "--listen", "--local-provider", "-m", "--model", "-o",
    "--output-last-message", "--output-schema", "-p", "--profile", "-s", "--sandbox", "--thread-source", "--title",
    "--ws-audience", "--ws-auth", "--ws-issuer", "--ws-max-clock-skew-seconds", "--ws-shared-secret-file",
    "--ws-token-file", "--ws-token-sha256",
  ].map((name) => [name, 1]),
  ["--mcp-launch-cwd", 3],
  ["--plugin-mcp-launch-cwd", 3],
]);

/**
 * The first part of the `-c` keys that change none of it. Left out on purpose: the addresses (`openai_base_url`,
 * `chatgpt_base_url`, `model_providers`), the catalog (`model_catalog_json`), the login (`forced_login_method`,
 * `cli_auth_credentials_store`), and what decides which project's config is read (`projects`, `project_root_markers`).
 */
const KEYS = new Set([
  "agents", "allow_login_shell", "analytics", "approval_policy", "approvals_reviewer", "apps", "audio", "auto_review",
  "background_terminal_max_timeout", "browser_use", "check_for_update_on_startup", "code_mode", "compact_prompt",
  "computer_use", "default_permissions", "developer_instructions", "disable_paste_burst",
  "experimental_compact_prompt_file", "experimental_use_unified_exec_tool", "features", "feedback", "file_opener",
  "ghost_snapshot", "goals", "hide_agent_reasoning", "history", "hooks", "include_apps_instructions",
  "include_collaboration_mode_instructions", "include_environment_context", "include_environment_context_time",
  "include_permissions_instructions", "instructions", "js_repl_node_module_dirs", "js_repl_node_path", "log_dir",
  "marketplaces", "mcp_enterprise_managed_auth", "mcp_oauth_callback_port", "mcp_oauth_callback_url",
  "mcp_oauth_credentials_store", "mcp_optional_startup_grace_ms", "mcp_servers", "memories", "model",
  "model_auto_compact_token_limit", "model_auto_compact_token_limit_scope", "model_context_window",
  "model_instructions_file", "model_post_turn_compact_threshold_percent", "model_provider", "model_reasoning_effort",
  "model_reasoning_summary", "model_verbosity", "notice", "notify", "oss_provider", "otel", "permissions",
  "personality", "plan_mode_reasoning_effort", "plugins", "project_doc_fallback_filenames", "project_doc_max_bytes",
  "review_model", "sandbox_mode", "sandbox_workspace_write", "service_tier", "shell_environment_policy",
  "show_raw_agent_reasoning", "skills", "suppress_unstable_features_warning", "thread_unload_delay_secs",
  "tool_output_token_limit", "tool_suggest", "tools", "tui", "use_legacy_landlock", "web_search", "windows",
]);

/** `codex`, or the name with its platform that a download carries. */
const CODEX = /^codex(-(aarch64|x86_64)-[\w-]+)?$/;
/** Codex starts a hook through the person's shell, which can start another one. */
const SHELL = /^-?(sh|bash|zsh|dash|ksh|fish|csh|tcsh|nu)$/;
const MAX_ANCESTORS = 4;

const NOT_FOUND = "the command line of the session was not found";
const notKnown = (what) => `the command line of the session has ${what}, and what that changes is not known here`;

/** The options as [name, value] and the first other word, as clap reads them: up to `--`, before and behind a prompt. */
function optionsOf(words) {
  const options = [];
  let command;
  for (let i = 0; i < words.length && words[i] !== "--"; i++) {
    if (!/^-./.test(words[i])) {
      command ??= words[i];
      continue;
    }
    const [, name, sign, rest] = /^(--[^=]*|-[^-])(=?)([\s\S]*)$/.exec(words[i]);
    const isJoined = sign !== "" || rest !== "";
    const count = VALUES.get(name);
    if (count === undefined ? !SWITCHES.has(name) || isJoined : !isJoined && i + count >= words.length) return { options, command, unread: notKnown(name) };
    options.push([name, isJoined ? rest : words[i + 1]]);
    if (count !== undefined && !isJoined) i += count;
  }
  return { options, command };
}

/**
 * What the arguments of a Codex say: { isRead, unread, isServer, profile, overrides }; undefined for another program's.
 * Of the `-c` settings only those of the compaction are kept, because what is kept is written to a file.
 * `unread` names what was not understood, and `isRead` is true only when all of it was. A server (`codex app-server`)
 * takes the settings of a session from the program that uses it.
 */
function launchOptions(argv) {
  const [program = "", ...words] = argv;
  if (!CODEX.test(path.basename(program))) return undefined;
  const { options, command, unread } = optionsOf(words);
  const set = options.filter(([name]) => name === "-c" || name === "--config").map(([, text]) => {
    const at = text.indexOf("=");
    return at < 0 ? [text.trim(), ""] : [text.slice(0, at).trim(), unquote(text.slice(at + 1).trim())];
  });
  const strange = set.map(([key]) => key.split(".")[0]).find((key) => !KEYS.has(key));
  const reason = unread ?? (strange === undefined ? undefined : notKnown(`-c ${strange}`));
  const profile = options.filter(([name]) => name === "-p" || name === "--profile").pop()?.[1];
  return {
    isRead: reason === undefined,
    ...(reason && { unread: reason }),
    ...(command === "app-server" && { isServer: true }),
    ...(profile && { profile }),
    overrides: Object.fromEntries(set.filter(([key]) => COMPACTION_KEYS.includes(key))),
  };
}

/**
 * The launch of the Codex this hook runs under, with its pid. Only shells may stand between them: behind any other
 * program the next Codex would be one that this session does not belong to.
 */
function runningLaunch(first = process.ppid) {
  for (let pid = first, i = 0; pid > 1 && i < MAX_ANCESTORS; i++) {
    const found = commandLineOf(pid);
    if (!found) break;
    const launch = launchOptions(found.argv);
    if (launch) return { pid, ...launch };
    if (!SHELL.test(path.basename(found.argv[0]))) break;
    pid = found.ppid;
  }
  return { isRead: false, unread: NOT_FOUND };
}

module.exports = { NOT_FOUND, launchOptions, runningLaunch };
