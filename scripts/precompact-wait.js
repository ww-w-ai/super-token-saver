#!/usr/bin/env node
/**
 * Marker transitions for the watcher, the writer and both readers. --claim, --retry and --retire
 * return JSON immediately. A plain marker path prints the current status.
 */
const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const { isOwn, version } = require("./lib/plugin-version.js");
const { sameSource } = require("./lib/transcript-snapshot.js");

const FORK_TIMEOUT_MS = 10 * 60_000;
const MAX_ATTEMPTS = 2;

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return undefined;
  }
}

// Only a running generation can expose a staged result. A retired or superseded writer
// cannot change the current generation even if it finishes during a different transition.
const resultFile = (marker, m) => /^[a-f0-9-]{36}$/.test(m?.generation) ? `${marker}.result-${m.generation}` : undefined;

// A switch can arrive while publication owns the marker. Its one-generation fence always
// wins over the staged or published result. The next lock holder folds it into the marker.
function currentMarker(marker, locked = false) {
  const current = readJson(marker);
  const staged = resultFile(marker, current);
  if (!staged || !fs.existsSync(staged + ".retired")) return current;
  const retired = metadata(current, "retired");
  if (locked) {
    publish(marker, retired);
    fs.rmSync(staged + ".retired", { force: true });
  }
  return retired;
}

function readMarker(marker, locked = false) {
  const current = currentMarker(marker, locked);
  const staged = current?.status === "running" && resultFile(marker, current);
  if (!staged) return current;
  const result = readJson(staged);
  return matches(current, result) && ["ready", "failed"].includes(result.status) ? result : current;
}

function matches(current, body) {
  return isOwn(current) && isOwn(body) && current.status === "running" && current.generation === body.generation &&
    current.armedAt === body.armedAt && current.transcript === body.transcript && current.sid === body.sid && current.host === body.host;
}

/** Publish the owner atomically, including its PID. Never mistake a half-written lock for a dead one. */
function acquire(lock) {
  const token = randomUUID();
  const owner = `${lock}.${token}`;
  fs.writeFileSync(owner, JSON.stringify({ pid: process.pid, token }), { flag: "wx", mode: 0o600 });
  try {
    try {
      fs.linkSync(owner, lock);
      return true;
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
    const old = readJson(lock);
    if (!Number.isSafeInteger(old?.pid) || old.pid <= 0 || !/^[a-f0-9-]{36}$/.test(old.token) || alive(old.pid)) return false;
    // Just one contender may remove this owner's lock. Check its token again before unlinking.
    const reap = `${lock}.reap-${old.token}`;
    fs.linkSync(owner, reap);
    try {
      if (readJson(lock)?.token !== old.token) return false;
      fs.unlinkSync(lock);
      fs.linkSync(owner, lock);
      return true;
    } finally {
      fs.unlinkSync(reap);
    }
  } catch (err) {
    if (err.code === "EEXIST" || err.code === "ENOENT") return false;
    throw err;
  } finally {
    fs.unlinkSync(owner);
  }
}

/** All changes recheck the current generation under the same nonblocking exclusion. */
function withMarker(marker, change) {
  const lock = `${marker}.lock`;
  if (!acquire(lock)) return undefined;
  try {
    const current = readMarker(marker, true);
    const value = change(current);
    const staged = resultFile(marker, current);
    if (staged && fs.existsSync(staged) && !matches(readJson(marker), current)) fs.rmSync(staged, { force: true });
    return value;
  } finally {
    fs.unlinkSync(lock);
  }
}

function publish(marker, body) {
  const tmp = `${marker}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(body), { flag: "wx", mode: 0o600 });
    fs.renameSync(tmp, marker);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

/** Stage outside the lock. If it is busy, the next reader can take this generation's result. */
function finish(marker, body) {
  if (!matches(currentMarker(marker), body)) return false;
  const staged = resultFile(marker, body);
  if (staged) publish(staged, body);
  const published = withMarker(marker, () => {
    if (!matches(currentMarker(marker), body)) return false;
    if (staged) fs.renameSync(staged, marker);
    else publish(marker, body);
    return true;
  });
  if (published !== undefined) return published;
  if (staged && matches(currentMarker(marker), body)) return true;
  if (staged) fs.rmSync(staged, { force: true });
  return false;
}

/** True while the process exists; EPERM means it exists under another user. */
function alive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err.code === "EPERM";
  }
}

function statusOf(m, now = Date.now()) {
  if (!m) return "absent";
  if (!isOwn(m) && m.status !== "consumed" && m.status !== "retired") return "other-version";
  if (m.status !== "running") return m.status ?? "invalid";
  if (now - m.armedAt >= FORK_TIMEOUT_MS) return "expired";
  if (!Number.isSafeInteger(m.pid) || m.pid <= 0) return "invalid";
  return alive(m.pid) ? "running" : "dead";
}

const state = (marker) => statusOf(readMarker(marker));

// A marker without a generation still needs an identity for retirement.
const identity = (m) => m?.generation ?? `legacy-${Number.isSafeInteger(m?.armedAt) ? m.armedAt : 0}`;
function metadata(m, status) {
  const { sid, version, host, transcript, attempts, armedAt, pid, threshold, retry } = m;
  return { status, generation: identity(m), sid, version, host, transcript, attempts, armedAt, pid, threshold, retry };
}

function validPreparation(m) {
  if (m.schema !== 1 || !m.source || typeof m.sid !== "string" || !m.sid ||
      !["claude", "codex"].includes(m.host) || typeof m.transcript !== "string" || !path.isAbsolute(m.transcript)) return false;
  try {
    return sameSource(m.source, m.transcript);
  } catch {
    return false;
  }
}

function claimPrepared(marker, transcript, sid, host) {
  if (!marker || !fs.existsSync(marker)) return undefined;
  const claim = (m, busy = false) => {
    if (!m) return { status: "absent" };
    if ((transcript && m.transcript && m.transcript !== transcript) || (sid && m.sid && m.sid !== sid) ||
        (host && m.host && m.host !== host)) return { status: "invalid" };
    if (m.generation && (!m.sid || !m.transcript || !Number.isSafeInteger(m.armedAt) ||
        !Number.isSafeInteger(m.attempts) || m.attempts < 1 || typeof m.generation !== "string")) return { status: "invalid" };
    if (busy) return metadata(m, "busy");
    const status = statusOf(m);
    if (m.status !== "ready") return metadata(m, status);
    // A reader from the preceding release may already be claiming this ready marker.
    const oldClaim = `${marker}.consume-${Number.isSafeInteger(m.armedAt) ? m.armedAt : 0}`;
    if (fs.existsSync(oldClaim)) return metadata(m, "busy");
    publish(marker, { ...metadata(m, "consumed"), consumedAt: Date.now() });
    if (status !== "ready") return metadata(m, status);
    return validPreparation(m) ? { ...m, generation: identity(m) } : metadata(m, "invalid");
  };
  return withMarker(marker, claim) ?? claim(readMarker(marker), true);
}

function retire(marker, generation) {
  if (!generation) return false;
  const retired = withMarker(marker, (m) => {
    if (!m || identity(m) !== generation) return false;
    publish(marker, { ...metadata(m, "retired"), retiredAt: Date.now() });
    return true;
  });
  if (retired !== undefined) return retired;
  const current = readJson(marker);
  const staged = resultFile(marker, current);
  if (!staged || current.generation !== generation) return false;
  fs.writeFileSync(staged + ".retired", "", { mode: 0o600 });
  return true;
}

function isRetryable(m, now, rejected = false) {
  if (!m) return false;
  if (!isOwn(m)) return (m.remade ?? 0) < MAX_ATTEMPTS;
  if (m.retry === false || (m.attempts ?? 1) >= MAX_ATTEMPTS) return false;
  const status = statusOf(m, now);
  return ["failed", "dead", "expired"].includes(status) || (rejected && status === "consumed");
}

function countsAfter(m, now) {
  if (!m) return { attempts: 1, failures: [] };
  if (!isOwn(m)) return { attempts: 1, failures: [], remade: (m.remade ?? 0) + 1 };
  const reason = m.reason ?? statusOf(m, now);
  const failure = { reason, armedAt: m.armedAt, durationMs: m.durationMs };
  return { attempts: (m.attempts ?? 1) + 1, failures: [...(m.failures ?? []), failure], remade: m.remade };
}

/** The watcher and the module reserve the same attempt before either launches a process. */
function arm(marker, body, launch, cwd, expected) {
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  const { sid, transcript, host, armedAt } = body;
  const reserved = withMarker(marker, (m) => {
    if (expected !== undefined) {
      if (expected === "-" ? !!m : !m || m.generation !== expected || !isOwn(m) ||
          m.sid !== sid || m.transcript !== transcript || m.host !== host) return undefined;
    }
    if (m && !isRetryable(m, armedAt, expected !== undefined)) return undefined;
    const next = { ...body, ...countsAfter(m, armedAt), version, status: "running", generation: randomUUID(), pid: process.pid };
    publish(marker, next);
    return next;
  });
  if (!reserved) return undefined;
  const { generation } = reserved;
  let pid;
  try { pid = launch({ sid, transcript, cwd, marker, host, generation }); }
  catch { /* A failed spawn still spent this reservation. */ }
  if (Number.isSafeInteger(pid) && pid > 0) {
    reserved.pid = pid;
    withMarker(marker, (m) => {
      if (m?.generation === generation && m.status === "running") publish(marker, reserved);
    });
  } else if (expected !== undefined) {
    finish(marker, { ...reserved, status: "failed", reason: "launch-failed" });
    return undefined;
  }
  return reserved;
}

function retry(marker, sid, transcript, cwd, generation, threshold, launch) {
  const denied = { status: "not-restarted" };
  if (!/^[a-zA-Z0-9_-]+$/.test(sid) || !generation || !path.isAbsolute(marker) || path.basename(marker) !== `${sid}.prepared.json` ||
      !path.isAbsolute(transcript) || !fs.existsSync(transcript) || !path.isAbsolute(cwd) ||
      !Number.isSafeInteger(threshold) || threshold <= 0) return denied;
  const seen = readMarker(path.join(path.dirname(marker), `${sid}.seen.json`));
  if (seen && (seen.transcript !== transcript || seen.codex)) return denied;
  const next = arm(marker, { sid, transcript, host: "claude", armedAt: Date.now(), threshold }, launch, cwd, generation);
  return next ? metadata(next, "running") : denied;
}

function main() {
  const [marker, action, ...args] = process.argv.slice(2);
  let result;
  if (action === "--claim") result = claimPrepared(marker, ...args) ?? { status: "absent" };
  else if (action === "--retire") result = { status: retire(marker, args[0]) ? "retired" : "not-retired" };
  else if (action === "--retry") {
    const [sid, transcript, cwd, generation, threshold] = args;
    result = retry(marker, sid, transcript, cwd, generation, Number(threshold), require("./precompact-watch.js").launchPreparer);
  } else {
    process.stdout.write(`${marker ? state(marker) : "absent"}\n`);
    return;
  }
  process.stdout.write(JSON.stringify(result));
}

if (require.main === module) {
  try { main(); } catch { process.stdout.write('{"status":"invalid"}'); }
}

module.exports = { acquire, claimPrepared, state, FORK_TIMEOUT_MS, MAX_ATTEMPTS,
  readMarker, withMarker, finish, retire, retry, arm, isRetryable, statusOf };
