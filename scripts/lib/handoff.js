// Keep the author and timestamp in the same file as the handoff.
const fs = require("node:fs");
const path = require("node:path");
const { spawnSync } = require("node:child_process");

const stamp = /^<!-- s-compact ([\w-]+) (\S+) -->\r?\n/;

// A deliberate handoff identifies a resumable writer even for SDK sessions.
// Read just the stamp when listing a project.
function handoffWriter(project) {
  const file = path.join(require("./cache-paths").CACHE_BASE, project, "handoff.md");
  let fd;
  try {
    fd = fs.openSync(file, "r");
    const head = Buffer.alloc(256);
    const header = stamp.exec(head.toString("utf8", 0, fs.readSync(fd, head)));
    if (header && Number.isFinite(Date.parse(header[2]))) return header[1];
  } catch { /* No readable stamp. */ }
  finally { if (fd !== undefined) fs.closeSync(fd); }
}

const ignored = "Handoff ignored — the selected session is not the immediate previous writer.";
function previousSession(project, running) {
  const result = spawnSync(process.execPath, [path.join(__dirname, "../list-sessions.js"), "--project-hash", project,
    "--source", "all", "--previous", "--exclude", running], { encoding: "utf8" });
  if (result.status !== 0) throw Error("Unable to identify the preceding session");
  return JSON.parse(result.stdout || "{}");
}

function ownHandoff(file, id, span) {
  if (!span || !fs.existsSync(file)) return "";
  const text = fs.readFileSync(file, "utf8").trim();
  const header = stamp.exec(text);
  if (!header || header[1] !== id) return "";
  const time = Date.parse(header[2]);
  return time >= Date.parse(span.boundaryAt ?? span.start) && time < Date.parse(span.closedAt) ? text.slice(header[0].length) : "";
}

function readHandoff(file, running, selected, span) {
  if (!fs.existsSync(file)) return "";
  if (!running || running === selected) return ignored;
  let previous;
  try { previous = previousSession(path.basename(path.dirname(file)), running); } catch { return ignored; }
  if (!previous.id || (selected && selected !== previous.id)) return ignored;
  const text = fs.readFileSync(file, "utf8").trim();
  const header = stamp.exec(text);
  const time = header ? Date.parse(header[2]) : fs.statSync(file).mtimeMs;
  if (span?.boundaryAt && time < Date.parse(span.boundaryAt)) return "";
  if (header) return header[1] === previous.id ? text.slice(header[0].length) : ignored;
  return previous.mtime <= fs.statSync(file).mtimeMs ? text : ignored;
}

module.exports = { handoffWriter, readHandoff, ownHandoff, previousSession };
if (require.main === module) {
  const [host, draft, file] = process.argv.slice(2);
  const id = host === "codex" ? process.env.CODEX_THREAD_ID : process.env.CLAUDE_CODE_SESSION_ID || process.env.CLAUDE_SESSION_ID;
  if (!id || !/^[\w-]+$/.test(id)) throw new Error("Missing session ID");
  const header = "<!-- s-compact " + id + " " + new Date().toISOString() + " -->\n";
  const temp = file + "." + process.pid;
  fs.writeFileSync(temp, header + fs.readFileSync(draft, "utf8"), { flag: "wx", mode: 0o600 });
  fs.renameSync(temp, file);
}
