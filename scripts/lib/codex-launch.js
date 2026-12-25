/**
 * codex-launch.js — what the command line and the environment of the running Codex say about the session (read from
 * openai/codex rust-v0.177.1).
 *
 * The run that writes the summary goes to the address and the model catalog of the config files. A command line can
 * set others, so it has to be understood whole: an option or a `-c` key that is not on the lists below is not passed
 * over but named in `unread`, and such a session gets no summary (codex-fork.js). A new option of Codex goes on a
 * list only after its source shows that it changes neither the provider's address, nor the login, nor the catalog,
 * nor which config files are read.
 *
 * Keys, tokens, organization and proxies can come from the environment. A hook does not have the session's: Codex runs
 * it through a login shell (`$SHELL -lc`), whose profile sets variables of its own. So the run gets the environment of
 * the Codex process itself (sessionEnvironment()).
 */

const path = require("path");
const { COMPACTION_KEYS } = require("./codex-limit.js");
const { commandLineOf, environmentOf } = require("./command-line.js");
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
/** The features that change where the login is read or of what kind it is. The run does not get the session's features. */
const LOGIN_FEATURES = /\b(secret_auth_storage|use_agent_identity)\b/;

/** The commands that read CODEX_API_KEY before any saved login; the terminal and the servers never read it. */
const KEY_COMMANDS = new Set(["exec", "e", "review"]);
/** The login of a workload. Codex takes these out of a hook's environment, so they are not handed on here either. */
const WORKLOAD_LOGIN = [
  "OPENAI_FEDERATION_RULE_ID", "OPENAI_IDENTITY_TOKEN_FILE", "OPENAI_IDENTITY_TOKEN_SOURCE", "OPENAI_SPIFFE_AUDIENCE",
  "OPENAI_SPIFFE_ID", "OPENAI_WORKLOAD_IDENTITY_CONTEXT",
];
/** What else Codex keeps from its child processes (NON_INHERITABLE_ENV_VARS). */
const KEPT_FROM_CHILDREN = ["CODEX_EXEC_SERVER_NOISE_AUTH_TOKEN", "NODE_REPL_AUTH_TOKEN", "CODEX_GUARDIAN_DECISIONS_API_KEY"];

/** `codex`, or the name with its platform that a download carries. */
const CODEX = /^codex(-(aarch64|x86_64)-[\w-]+)?$/;
/** Codex starts a hook through the person's shell, which can start another one. */
const SHELL = /^-?(sh|bash|zsh|dash|ksh|fish|csh|tcsh|nu)$/;
const MAX_ANCESTORS = 4;

const NOT_FOUND = "the command line of the session was not found";
const NO_ENVIRONMENT = "the environment of the session could not be read";
const BY_WORKLOAD = "the session is logged in as a workload, and a hook is not given that login";
const notKnown = (what) => `the command line of the session has ${what}, and what that changes is not known here`;

/** The options as [name, value] and the other words, as clap reads them: up to `--`, before and behind a prompt. */
function optionsOf(words) {
  const options = [];
  const others = [];
  const isOption = (word) => /^-./.test(word);
  for (let i = 0; i < words.length && words[i] !== "--"; i++) {
    if (!isOption(words[i])) {
      others.push(words[i]);
      continue;
    }
    const [, name, sign, rest] = /^(--[^=]*|-[^-])(=?)([\s\S]*)$/.exec(words[i]);
    const isJoined = sign !== "" || rest !== "";
    const count = VALUES.get(name);
    if (count === undefined ? !SWITCHES.has(name) || isJoined : !isJoined && i + count >= words.length) return { options, others, unread: notKnown(name) };
    options.push([name, isJoined ? rest : words[i + 1]]);
    if (count !== undefined && !isJoined) i += count;
    // Before a command `-i` takes every word up to the next option, also one that reads like a command.
    if (/^(-i|--image)$/.test(name) && !isJoined && !others.length) while (i + 1 < words.length && !isOption(words[i + 1])) i++;
  }
  return { options, others };
}

/** What of the options and the `-c` settings is not understood; undefined when all of it is. */
function notUnderstood({ options, others, set }) {
  const strange = set.map(([key]) => key.split(".")[0]).find((key) => !KEYS.has(key));
  if (strange !== undefined) return notKnown(`-c ${strange}`);
  const features = [...options.filter(([name]) => /^--(en|dis)able$/.test(name)).map(([, value]) => value), ...set.filter(([key]) => /^features\b/.test(key)).map((s) => s.join("="))];
  const login = features.map((text) => LOGIN_FEATURES.exec(text)?.[0]).find(Boolean);
  if (login) return notKnown(`the feature ${login}`);
  // Behind a prompt clap still takes it for the command, behind the id of a thread for a prompt.
  const command = KEY_COMMANDS.has(others[0]) ? undefined : others.slice(1).find((word) => KEY_COMMANDS.has(word));
  return command && notKnown(`the word ${command} behind another one`);
}

/**
 * What the arguments of a Codex say: { isRead, unread, readsKey, profile, overrides }; undefined for another program's.
 * Of the `-c` settings only those of the compaction are kept, because what is kept is written to a file.
 * `unread` names what was not understood, and `isRead` is true only when all of it was. `readsKey` is true for a
 * command that takes CODEX_API_KEY before the saved login.
 */
function launchOptions(argv) {
  const [program = "", ...words] = argv;
  if (!CODEX.test(path.basename(program))) return undefined;
  const { options, others, unread } = optionsOf(words);
  const set = options.filter(([name]) => name === "-c" || name === "--config").map(([, text]) => {
    const at = text.indexOf("=");
    return at < 0 ? [text.trim(), ""] : [text.slice(0, at).trim(), unquote(text.slice(at + 1).trim())];
  });
  const reason = unread ?? notUnderstood({ options, others, set });
  const profile = options.filter(([name]) => name === "-p" || name === "--profile").pop()?.[1];
  return {
    isRead: reason === undefined,
    ...(reason && { unread: reason }),
    ...(KEY_COMMANDS.has(others[0]) && { readsKey: true }),
    ...(profile && { profile }),
    overrides: Object.fromEntries(set.filter(([key]) => COMPACTION_KEYS.includes(key))),
  };
}

/**
 * The launch of the Codex this hook runs under, with its pid. Only shells may stand between them: behind any other
 * program the next Codex would be one that this session does not belong to.
 */
function runningLaunch(first = process.ppid, read = commandLineOf) {
  // In a container Codex can be the first process.
  for (let pid = first, i = 0; pid > 0 && i < MAX_ANCESTORS; i++) {
    const found = read(pid);
    if (!found) break;
    const launch = launchOptions(found.argv);
    if (launch) return { pid, ...launch };
    if (!SHELL.test(path.basename(found.argv[0]))) break;
    pid = found.ppid;
  }
  return { isRead: false, unread: NOT_FOUND };
}

/**
 * The environment for the run that writes the summary: { env }, that of the session's Codex, or { unread }, the reason
 * why there is none. CODEX_API_KEY stays only when the session's command reads it. PATH, by which the run finds
 * `codex`, and the plugin's own variables come from the hook.
 */
function sessionEnvironment(launch, hook = process.env) {
  const env = environmentOf(launch.pid);
  if (!env) return { unread: NO_ENVIRONMENT };
  if (WORKLOAD_LOGIN.some((name) => env[name])) return { unread: BY_WORKLOAD };
  for (const name of [...KEPT_FROM_CHILDREN, ...(launch.readsKey ? [] : ["CODEX_API_KEY"])]) delete env[name];
  const own = Object.entries(hook).filter(([name]) => name === "PATH" || name.startsWith("SUPER_"));
  return { env: { ...env, ...Object.fromEntries(own) } };
}

module.exports = { BY_WORKLOAD, NO_ENVIRONMENT, NOT_FOUND, launchOptions, runningLaunch, sessionEnvironment };
