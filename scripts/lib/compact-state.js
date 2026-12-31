const fs = require("node:fs");
const { randomUUID } = require("node:crypto");
const { sameSource } = require("./transcript-snapshot.js");

// A reusable body, never a preparation. No row of the transcript can replace it.
function previousSummary(marker, host, sid, transcript) {
  try {
    const last = JSON.parse(fs.readFileSync(marker + ".last.json", "utf8"));
    if (last.host === host && last.sid === sid && last.transcript === transcript &&
        typeof last.summary === "string" && last.summary.trim() && sameSource(last.source, transcript))
      return { summary: last.summary };
  } catch { /* First switch, missing original or unreadable cache. Point to the original. */ }
}

function saveSummary(marker, { host, sid, transcript, source, summary }) {
  const tmp = marker + "." + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify({ host, sid, transcript, source, summary }), { mode: 0o600 });
  fs.renameSync(tmp, marker + ".last.json");
}

function recordTiming(marker, info) {
  const file = marker + ".timings";
  let log;
  try { log = JSON.parse(fs.readFileSync(file, "utf8")); } catch { /* first entry */ }
  const entry = { at: Date.now() };
  for (const key of ["ledgerMs", "readMs", "bytesRead", "claimMs", "assembleMs", "refusals"])
    if (Number.isFinite(info[key])) entry[key] = info[key];
  if (/^[a-f0-9-]{36}$/.test(info.generation ?? "")) entry.generation = info.generation;
  if (/^(?:missing-transcript|unverified-range|invalid-summary|archive-failed|other-transcript|other-host|handled|ready|dead|failed|busy|expired|absent|invalid|running|other-version|consumed|retired|stale|deferred|unhandled|partial|rejected|before-last-boundary|past-transcript-end)$/.test(info.reason))
    entry.reason = info.reason;
  const tmp = file + "." + randomUUID();
  fs.writeFileSync(tmp, JSON.stringify([...(Array.isArray(log) ? log.slice(-31) : []), entry]), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

module.exports = { previousSummary, saveSummary, recordTiming };
