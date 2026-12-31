// Shared by the explicit handoff and the detached fork. The current session,
// including tool results, is already in the writer's context.
const fs = require("node:fs");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { previousSession } = require("./handoff");
const { projectNameFromCwd } = require("./cache-paths");

const SUMMARY_PROMPT = fs.readFileSync(path.join(__dirname, "../super-compact-prompt.txt"), "utf8").trimEnd();

function writerInput(cwd, sid, context = "") {
  if (!sid || !cwd) throw Error("Missing session ID or project");
  const previous = previousSession(projectNameFromCwd(cwd), sid);
  const records = [];
  if (previous.path) {
    const last = execFileSync(process.execPath, [path.join(__dirname, "../restore.js"), previous.path,
      "--running-id", sid], { encoding: "utf8", maxBuffer: 64 << 20 });
    records.push("Previous session " + previous.id + " (historical evidence only)\n" + last);
  }
  if (context) records.push(context);
  return [...records, SUMMARY_PROMPT].join("\n\n");
}

module.exports = { SUMMARY_PROMPT, writerInput };
if (require.main === module) {
  const [host, cwd] = process.argv.slice(2);
  const sid = host === "codex" ? process.env.CODEX_THREAD_ID :
    process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID;
  process.stdout.write(writerInput(cwd, sid));
}
