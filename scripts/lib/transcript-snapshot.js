/** A prepared JSONL position and a bounded, newline-aligned reader shared by compaction and restoration. */
const fs = require("fs");
const path = require("path");
const { createHash } = require("crypto");
const { dataBase } = require("./host-paths.js");

const VERSION = 1;
const MAX_WINDOW = 8 << 20;
class TranscriptChanged extends Error {
  constructor(bytesRead) {
    super("transcript changed during read");
    this.bytesRead = bytesRead;
  }
}

const digest = (data) => createHash("sha256").update(data).digest("hex");

function snapshotPath(sid) {
  if (!/^[A-Za-z0-9_-]+$/.test(sid)) throw new Error("invalid session id");
  return path.join(dataBase(), ".super-compact", sid + ".lines.json");
}

function identity(stat) {
  return { dev: stat.dev, ino: stat.ino, birthtimeMs: stat.birthtimeMs, size: stat.size, mtimeMs: stat.mtimeMs };
}

// An append can move the end, but a replacement, shrink or rewrite at the same size invalidates the cut.
function extendsFile(old, stat) {
  return old.dev === stat.dev && old.ino === stat.ino && old.birthtimeMs === stat.birthtimeMs &&
    (old.size < stat.size || (old.size === stat.size && old.mtimeMs === stat.mtimeMs));
}

// Check the opening bytes too. A truncate-and-rewrite can grow in place and keep the inode.
// Never rescan a long transcript at the switch.
function sameSource(source, file) {
  if (!source || !extendsFile(source, fs.statSync(file))) return false;
  if (!source.prefix) return true;
  const buf = Buffer.alloc(Math.min(source.size, 65536));
  const fd = fs.openSync(file, "r");
  try {
    return fs.readSync(fd, buf, 0, buf.length, 0) === buf.length && digest(buf) === source.prefix;
  } finally { fs.closeSync(fd); }
}

/** Save only a complete prefix. Readers see the previous or the new file, never a half-written one. */
function writeSnapshot(file, sid, window, state, io = fs) {
  const target = snapshotPath(sid);
  const tmp = target + ".tmp-" + process.pid;
  const data = JSON.stringify({ version: VERSION, path: file, sid, source: window.source, offset: window.offset, ...state });
  io.mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 });
  io.writeFileSync(tmp, digest(data) + "\n" + data, { mode: 0o600 });
  io.renameSync(tmp, target);
}

/** Missing, damaged and stale snapshots all mean the caller must decline to trust line numbers. */
function readSnapshot(file, sid, io = fs) {
  try {
    const raw = io.readFileSync(snapshotPath(sid), "utf8");
    const data = raw.slice(65);
    if (raw.slice(0, 65) !== digest(data) + "\n") return null;
    const saved = JSON.parse(data);
    const { offset, lineCount, boundaryLine, source } = saved;
    if (saved.version !== VERSION || saved.sid !== sid || saved.path !== file ||
        !Number.isSafeInteger(offset) || !Number.isSafeInteger(lineCount) || !Number.isSafeInteger(boundaryLine) ||
        boundaryLine < 0 || boundaryLine > lineCount || lineCount > offset || offset > source.size ||
        !extendsFile(source, io.statSync(file))) return null;
    return saved;
  } catch {
    return null;
  }
}

/**
 * Read up to the end observed on open. The caller supplies a known line boundary or requests a
 * tail with unknown line numbers. A suffix that exceeds the limit reports a partial read.
 * Only newline-terminated rows reach onLine. Offset is a byte count, including the last newline.
 */
function readWindow(file, { offset = 0, limit = MAX_WINDOW, tail = false, io = fs, source }, onLine) {
  const fd = io.openSync(file, "r");
  try {
    const start = identity(io.fstatSync(fd));
    if (source && !extendsFile(source, start)) throw new TranscriptChanged(0);
    const from = tail ? Math.max(0, start.size - limit) : offset;
    const end = Math.min(start.size, from + limit);
    const buf = Buffer.allocUnsafe(Math.min(1 << 20, end - from));
    let position = from;
    let complete = from;
    let skip = tail && from > 0;
    let pending = [];
    while (position < end) {
      const size = io.readSync(fd, buf, 0, Math.min(buf.length, end - position), position);
      if (!size) throw new TranscriptChanged(position - from);
      const chunk = buf.subarray(0, size);
      if (!position && size >= Math.min(start.size, 65536)) start.prefix = digest(chunk.subarray(0, 65536));
      let first = 0;
      for (let nl = chunk.indexOf(10); nl >= 0; nl = chunk.indexOf(10, first)) {
        if (!skip) {
          pending.push(chunk.subarray(first, nl));
          onLine(Buffer.concat(pending).toString("utf8"));
        }
        pending = [];
        skip = false;
        first = nl + 1;
        complete = position + first;
      }
      if (!skip && first < size) pending.push(Buffer.from(chunk.subarray(first)));
      position += size;
    }
    const current = io.statSync(file);
    if (!extendsFile(start, current)) throw new TranscriptChanged(position - from);
    return { offset: complete, source: start, bytesRead: position - from,
      partial: (tail && from > 0) || complete !== current.size };
  } finally {
    io.closeSync(fd);
  }
}

module.exports = { sameSource, TranscriptChanged, MAX_WINDOW, snapshotPath, readSnapshot, writeSnapshot, readWindow };
