/**
 * codex-fork.js — the settings of the Codex run that writes the summary (read from openai/codex rust-v0.177.1).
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
 * the background are switched off. Two reasons are left, and the session has them too: a conversation that is
 * already past the usable window, and a model whose compaction format Codex's catalog changed meanwhile.
 *
 * The conversation goes to the session's own provider or nowhere. Codex refuses a provider id it cannot find
 * before it sends anything; what it cannot notice is refused here.
 */

const { fullWindow } = require("./codex-limit.js");
const { forEachLine } = require("./codex-transcript.js");

/** The providers of `codex --oss`: a model on this machine. */
const LOCAL_PROVIDERS = new Set(["ollama", "lmstudio"]);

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

/** What the session runs with, by its own rollout: { provider, model, window }, each undefined when no row says it. */
function sessionRun(transcript) {
  let thread;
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
      provider = payload.model_provider;
    }
    const isOwn = payload.type === "thread_settings_applied" && (payload.thread_id ?? thread) === thread;
    if (isOwn) provider = payload.thread_settings?.model_provider_id ?? provider;
    if (row.type === "turn_context") model = payload.model ?? model;
    window = reportedWindow(row) ?? window;
  });
  return { provider, model, window };
}

/**
 * The options that stand before `fork`: { args }, or { unusable } with the reason why this session gets no summary.
 * `launch` is what only the command line of the session tells: its profile, which can define the provider, and
 * whether it says itself where a provider lies.
 */
function forkSettings({ env, home, transcript, launch = {} }) {
  const { provider, model, window } = sessionRun(transcript);
  if (!provider || !model || !window) return { unusable: "the rollout does not name the provider, the model and the window of the session" };
  if (LOCAL_PROVIDERS.has(provider)) return { unusable: `the session runs on the local provider ${provider}` };
  if (launch.setsAddress) return { unusable: "the command line of the session sets the address of a provider" };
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

module.exports = { forkSettings, reportedWindow, sessionRun };
