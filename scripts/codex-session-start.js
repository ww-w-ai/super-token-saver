#!/usr/bin/env node
/**
 * codex-session-start.js — SessionStart hook on Codex. Notes where the config files put the session's provider, before
 * the session sends its first request. precompact-prepare.js sends the conversation for a summary only when they still
 * say the same (lib/codex-fork.js).
 *
 * Nothing else writes this note. A session without one was started before the plugin had this hook, or the hook was not
 * allowed to run: it gets no summary, because a config read later may not be the one it was started with. Codex runs
 * the hook for a new session, a resumed one, a fork and /clear, each of which has just read the config, so the note is
 * written anew. It also runs it behind a compaction, which reads no config: the note stays as it is.
 *
 * Writes <data>/.super-compact/<sid>.start.json: { pid, address }, or { pid, unread } with the reason why there is no
 * address. `address` is a digest. `pid` is the Codex the session runs under; under another one the note does not count.
 */

const fs = require("fs");
const { providerAddress, sessionRun } = require("./lib/codex-fork.js");
const { runningLaunch, sessionEnvironment } = require("./lib/codex-launch.js");
const hostPaths = require("./lib/host-paths.js");
const { startPath, writeJson } = require("./precompact-watch.js");

function startNote({ transcript, launch }) {
  const { env, unread } = sessionEnvironment(launch);
  if (unread) return { pid: launch.pid, unread };
  const found = providerAddress({ env, home: hostPaths.homeDir(env), profile: launch.profile, provider: sessionRun(transcript).provider });
  return { pid: launch.pid, ...(found.unread ? { unread: `${found.unread} could not be read when the session started` } : found) };
}

/** Notes the start of the session that `input` names; `launch` is that of its Codex. */
function noteStart({ input, home, launch }) {
  const { session_id: sid, transcript_path: transcript, source } = input;
  if (source === "compact" || !sid || !transcript) return;
  const file = startPath(home, sid);
  fs.rmSync(file, { force: true });
  const { pid } = launch;
  if (pid && fs.existsSync(transcript)) writeJson(file, startNote({ transcript, launch }));
}

function main() {
  if (process.env.SUPER_COMPACT_FORK) return;
  try {
    noteStart({ input: JSON.parse(fs.readFileSync(0, "utf8")), home: hostPaths.homeDir(), launch: runningLaunch() });
  } catch {
    /* never fail the start of a session */
  }
}

if (require.main === module) main();

module.exports = { noteStart };
