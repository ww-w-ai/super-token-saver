/**
 * codex-fork.js — whether a Codex session may be sent for its summary, and the settings of the run that writes it
 * (read from openai/codex rust-v0.177.1).
 *
 * `codex exec fork` takes over the conversation, not the settings: it asks the provider and the model of its own
 * config, and it checks the size it took over against its own limit before the first request. With a smaller
 * window or a lower limit it compacts itself, and our summary is written from Codex's.
 *
 * So the run gets what the session itself wrote into its rollout, whoever set it, the desktop app included:
 *   provider  the last `thread_settings_applied` of this thread, else the `session_meta` row
 *   model     the last `turn_context`; with another one the run would compact for the change of model
 *   window    the last `task_started` or `token_count`
 * and a limit it cannot reach. With the scope `body_after_prefix` Codex takes a limit as it stands, without its cap
 * of 90%, and the whole window is more than the model may ever use. The compactions at the end of a turn and in
 * the background are switched off. A conversation already past the usable window is still compacted first, and so is
 * one whose model got another compaction format in Codex's catalog meanwhile.
 *
 * The rollout names the provider, not its address: the run takes that from the config files. So a conversation is
 * sent only when all that can decide the address was read and understood, and forkSettings() names the reason in
 * every other state. A state it does not know is a reason, never a pass. Codex itself refuses a provider id it
 * cannot find and one whose key is not in the environment (precompact-prepare.js).
 *
 * What cannot be seen here: an edit of the address between the start of the session and the person's first message;
 * another login during the session, which the run takes; and that another program's server goes on with a session
 * begun by one of READABLE_CLIENTS, because the rollout names the first.
 */

const { createHash } = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { NOT_FOUND } = require("./codex-launch.js");
const { COMPACTION_KEYS, configFiles, fullWindow, real } = require("./codex-limit.js");
const { forEachLine } = require("./codex-transcript.js");
const hostPaths = require("./host-paths.js");
const { isUnderstood, statements } = require("./toml.js");

/** The providers of `codex --oss`: a model on this machine. */
const LOCAL_PROVIDERS = new Set(["ollama", "lmstudio"]);

/**
 * The programs that use a Codex server and leave an address readable, by the name the rollout gives them. The
 * terminal hands on a fixed list of settings without an address (tui launch_overrides.rs). The desktop app and the
 * editor extension put an address on the server's command line, or under a provider id of their own that Codex does
 * not find in the config (read in the desktop app, which holds the code of both). Any other program could set one
 * for a known id, and no file would say so.
 */
const READABLE_CLIENTS = new Set(["codex-tui", "Codex Desktop", "codex_vscode"]);

/** What an administrator's config sets above the options of the run. */
const ABOVE_THE_RUN = new Set([...COMPACTION_KEYS, "model_provider", "model_context_window", "model_catalog_json"]);

const RUN_ROW = /"type":"(?:session_meta|turn_context|thread_settings_applied|task_started|token_count)"/;
/** The types of a row stand in front of its content. */
const HEAD_CHARS = 200;

/** The window the model may use, from a row that reports it: the start of a turn, or a count of tokens. */
function reportedWindow(row) {
  if (row.type !== "event_msg") return undefined;
  if (row.payload?.type === "task_started") return row.payload.model_context_window ?? undefined;
  return row.payload?.type === "token_count" ? row.payload.info?.model_context_window ?? undefined : undefined;
}

function parsed(line) {
  try { return JSON.parse(line); } catch { return {}; }
}

/** What the session runs with, by its own rollout: { client, provider, model, window }, each undefined when no row says it. */
function sessionRun(transcript) {
  let thread;
  let client;
  let provider;
  let model;
  let window;
  forEachLine(transcript, (line) => {
    if (!RUN_ROW.test(line.slice(0, HEAD_CHARS))) return;
    const row = parsed(line);
    const payload = row.payload ?? {};
    // A fork copies rows of the thread it came from; the first session_meta is its own.
    if (row.type === "session_meta" && thread === undefined) {
      thread = payload.id;
      client = payload.originator;
      provider = payload.model_provider;
    }
    const isOwn = payload.type === "thread_settings_applied" && (payload.thread_id ?? thread) === thread;
    if (isOwn) provider = payload.thread_settings?.model_provider_id ?? provider;
    if (row.type === "turn_context") model = payload.model ?? model;
    window = reportedWindow(row) ?? window;
  });
  return { client, provider, model, window };
}

/** The text of a config file; undefined when it is there and cannot be read or split into its settings. */
function settingsText(file) {
  let toml = "";
  try { toml = fs.readFileSync(file, "utf8"); } catch (err) { if (err.code !== "ENOENT" && err.code !== "ENOTDIR") return undefined; }
  return isUnderstood(toml) ? toml : undefined;
}

/**
 * Where the config files put the provider: { address }, a digest of every setting that says it, or { unread }, the
 * file that could not be read. The run reads the same files, so a session goes where its run goes as long as the
 * digest is that of its start.
 */
function providerAddress({ env, home, profile, provider }) {
  const { below, managed, requirements } = configFiles({ env, codexHome: hostPaths.codexHome(env, home), profile });
  const said = [];
  for (const file of [...below, managed, requirements]) {
    const toml = settingsText(file);
    if (toml === undefined) return { unread: path.basename(file) };
    const isAddress = ([first, id]) => /^(openai|chatgpt)_base_url$/.test(first) || (first === "model_providers" && (id === undefined || id === provider));
    said.push(statements(toml).filter((s) => isAddress(s.path)).map((s) => [s.path, s.value]));
  }
  if (profile && !fs.existsSync(below[below.length - 1])) return { unread: path.basename(below[below.length - 1]) };
  return { address: createHash("sha256").update(JSON.stringify(said)).digest("hex") };
}

/** The name of the person's account; empty in a container that has none for its user. */
function account() {
  try { return os.userInfo().username; } catch { return ""; }
}

/** Whether an administrator's settings, which stand above the options of the run, may make it compact first. */
function isManaged({ env, home }) {
  const preferences = env.SUPER_TOKEN_SAVER_CODEX_PREFERENCES || "/Library/Managed Preferences";
  const plist = "com.openai.codex.plist";
  if ([path.join(preferences, plist), path.join(preferences, account(), plist)].some((file) => fs.existsSync(file))) return true;
  const { managed } = configFiles({ env, codexHome: hostPaths.codexHome(env, home) });
  return statements(settingsText(managed) ?? "").some(({ path: [first, second] }) =>
    ABOVE_THE_RUN.has(first) || (first === "features" && (second === undefined || second === "async_compaction")));
}

/** Why the session must not be sent; undefined when all that decides where it goes was read. */
function reasonNotToSend({ env, home, transcript, launch, run }) {
  if (!run.provider || !run.model || !run.window) return "the rollout does not name the provider, the model and the window of the session";
  if (LOCAL_PROVIDERS.has(run.provider)) return `the session runs on the local provider ${run.provider}`;
  if (launch?.isRead !== true) return launch?.unread ?? NOT_FOUND;
  if (launch.isServer && !READABLE_CLIENTS.has(run.client)) return `the program that runs Codex (${run.client ?? "without a name"}) can set an address that no file names`;
  const lies = hostPaths.codexHomeOf(transcript);
  if (!lies || real(lies) !== real(hostPaths.codexHome(env, home))) return "the session does not lie in the Codex home its settings come from";
  const { address, unread } = providerAddress({ env, home, profile: launch.profile, provider: run.provider });
  if (unread) return `${unread} could not be read`;
  if (address !== launch.address) return "the config does not give the provider the address it had when the session started";
  if (isManaged({ env, home })) return "an administrator's settings for Codex can make it shorten the conversation first";
  return undefined;
}

/**
 * The one answer to whether the session is sent: { args }, the options that stand before `fork`, or { unusable }, the
 * reason why it gets no summary. `launch` is what the command line of its Codex said (codex-launch.js), with the
 * `address` providerAddress() gave when the session was first seen.
 */
function forkSettings({ env, home, transcript, launch }) {
  const run = sessionRun(transcript);
  const unusable = reasonNotToSend({ env, home, transcript, launch, run });
  if (unusable) return { unusable };
  const { provider, model, window } = run;
  const full = fullWindow({ env, home, transcript, model, window });
  const settings = {
    model_provider: JSON.stringify(provider),
    model_context_window: full,
    model_auto_compact_token_limit: full,
    model_auto_compact_token_limit_scope: '"body_after_prefix"',
    model_post_turn_compact_threshold_percent: 0,
    "features.async_compaction": false,
  };
  return {
    args: [
      ...(launch.profile ? ["-p", launch.profile] : []),
      ...Object.entries(settings).flatMap(([key, value]) => ["-c", `${key}=${value}`]),
      "-m", model,
    ],
  };
}

module.exports = { forkSettings, providerAddress, reportedWindow, sessionRun };
