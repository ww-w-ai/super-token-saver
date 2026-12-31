#!/bin/bash
# SessionStart(source=compact) — put back what compaction dropped, without asking the model to.
#
# super-compact paths: ① (Claude Code, mod on) the mod rebuilt the conversation and left a handled
# marker — this hook consumes it and injects only a pointer to the original. ② (Codex) this hook injects
# what the mod builds on Claude Code: the prepared summary, dated exchanges within the history budget, and everything after it word for word. ③ (Claude Code, mod off) restore-ledger.js
# reads the dropped turns from the transcript, led by the prepared summary when one is ready.
#
# Auto-compact keeps the session id and keeps writing the SAME transcript, so the pre-compact
# turns are still on disk; the model just cannot see them any more. The compact summary is a
# paraphrase, and during an autonomous run (cowork-sprint, pdca-wf, a Workflow) that is not
# enough — decisions, measured numbers and file:line anchors get flattened out of it.
#
# This hook USED to emit an instruction telling the model to run the s-continue skill. That was
# not enough: the instruction landed in context, said "there is no exception", and was skipped
# anyway. An instruction the model may decline is not a
# guarantee. So the hook now does the restore itself and injects the RESULT. There is nothing
# left to comply with.
#
# It calls scripts/restore-ledger.js, which owns what an after-compact restore contains and keeps
# a per-session ledger of every segment it has put back. Nothing is reimplemented here: a second
# copy is exactly how this hook once derived a cache path nothing wrote and died silently for
# months.
#
# This path is NOT the user-invoked /s-continue, and it does not read compact.txt. That path is
# asked for and is allowed to be cheap. This one is not asked for and must not lose the thread of
# an autonomous run, so it spends tokens: human turns, the model's own replies, teammate messages
# and subagent completion notices come back verbatim; only tool traffic is left out. The window is
# "everything since this ledger last appended", not "since the last compaction boundary" — the
# boundary record is written AFTER this hook runs, and reading it as the
# last boundary once handed back the segment before the one that had just been dropped.
#
# The restore itself does not fit in a hook's output: Claude Code caps additionalContext at 10,000
# characters and shows the model a 2 KB preview past that. restore-ledger.js --hook therefore
# writes the full restore to restore.md beside the ledger and prints under 9,000 characters: an
# instruction to Read that file first, its section index, and the newest turns that fit. Codex sets no
# cap for this hook (additionalContextLimit 0 in hooks-codex.json), so path ② is injected whole.
#
# When the super-compact hooks module (Claude Code 2.1.287+) rebuilt the conversation itself, it
# leaves a marker named after the session id; this hook consumes it and starts the ledger in the background.
#
# additionalContext is the ONLY compaction-adjacent hook output that reaches the model. On Claude
# Code, PostCompact is absent from the hookSpecificOutput union. On Codex, PostCompact returns a
# StatelessHookOutcome with no context field, while SessionStart carries additional_contexts —
# so SessionStart(source=compact) is the one event that works on both.
#
# Fails open, always. Any failure falls back to the old instruction text, and any error at all
# prints nothing and exits 0 — a broken hook must never block a session.

set -uo pipefail

payload="$(cat)"
[ -n "$payload" ] || exit 0

HERE="$(dirname "${BASH_SOURCE[0]}")"
RESTORE="${HERE}/../scripts/restore-ledger.js"

python3 - "$payload" "$RESTORE" "${1:-}" <<'PY' 2>/dev/null
import json, os, shlex, subprocess, sys, time

try:
    payload = json.loads(sys.argv[1])
    if payload.get("source") != "compact":
        sys.exit(0)
except Exception:
    sys.exit(0)

restore_js = sys.argv[2]
sid = payload.get("session_id") or ""
transcript = payload.get("transcript_path") or ""
if not isinstance(sid, str) or (sid and not sid.replace("-", "").replace("_", "").isalnum()):
    sys.exit(0)
is_codex = sys.argv[3] == "--codex" or os.path.basename(transcript).startswith("rollout-")


# The super-compact hooks module (Claude Code 2.1.287+) writes this marker when it rebuilt the
# conversation itself. Then the dialogue is already back in context, and a second restore would
# put it there twice: the marker is consumed and only a pointer to the original is injected. A marker
# older than HANDLED_MAX_AGE belongs to a compaction whose SessionStart never reached this hook.
HANDLED_MAX_AGE = 300
_super_dir = os.path.join(os.path.expanduser("~"), ".claude", "super-token-saver-data", ".super-compact")
handled_marker = os.path.join(_super_dir, f"{sid}.json") if sid else ""
# Paths 2 and 3: restore-ledger claims the preparation once before rendering. In path 1 the mod overwrote it with status
# "consumed" and wrote the handled marker, so this is only read when no mod ran.
prepared_marker = os.path.join(_super_dir, f"{sid}.prepared.json") if sid else ""


def consume_handled():
    """True when super-compact handled this compaction; the marker is removed either way."""
    if is_codex or not handled_marker:
        return False
    claimed = handled_marker + ".claimed-" + str(os.getpid())
    try:
        os.rename(handled_marker, claimed)
        try:
            return time.time() - os.path.getmtime(claimed) <= HANDLED_MAX_AGE
        finally:
            os.remove(claimed)
    except Exception:
        return False


def options(handled):
    args = ["--append", "--hook"]
    if sid:
        args += ["--session-id", sid]
    if is_codex:
        args.append("--codex")
    if handled:
        args.append("--handled")
    if prepared_marker:
        args += ["--prepared-json", prepared_marker]
    return args


def restored(handled):
    if not sid:
        return None
    try:
        run = subprocess.run(["node", restore_js, transcript, *options(handled)],
                             capture_output=True, text=True, timeout=30)
        return run.stdout.strip() if run.returncode == 0 else None
    except Exception:
        return None


def instruction():
    """No Node available. The lookup must work even when the restore itself cannot run."""
    if os.path.isabs(transcript) and os.path.isfile(transcript):
        file = shlex.quote(transcript)
    else:
        host = "codex" if is_codex else "claude"
        session = sid or '${SID:?Set SID to the session ID}'
        pattern = ("rollout-*-" if is_codex else "") + session + ".jsonl"
        with open(os.path.join(os.path.dirname(restore_js), "lib", "transcript-lookup.sh"), encoding="utf-8") as script:
            file = f'$(set -- {host} "{pattern}"\n{script.read().strip()}\n)'
    return ("# The automatic restore did not run\n\n"
            "An earlier switch may have left requests only in the original. "
            "For anything missing, search the original transcript (through the last line before this compaction) before guessing or asking again. "
            "Replace term and 1 with the search text and line number.\n"
            f"```bash\nFILE={file}\ngrep -nF -- 'term' \"$FILE\"\nsed -n '1p' \"$FILE\"\n```")


handled = consume_handled()
text = restored(handled)
if handled and not text:
    sys.exit(0)  # the dialogue is already back; a failed pointer is not worth an instruction
if not text:
    text = instruction()
if text.startswith("# The automatic restore did not run"):
    flags = shlex.join(options(False))
    if not sid:
        flags += ' --session-id "${SID:?Set SID to the session ID}" --prepared-json "$HOME/.claude/super-token-saver-data/.super-compact/$SID.prepared.json"'
    text += f'\n\nRetry the restore with `node {shlex.quote(restore_js)} "$FILE" {flags}`.'
print(json.dumps({
    "hookSpecificOutput": {
        "hookEventName": "SessionStart",
        "additionalContext": text,
    }
}))
PY
exit 0
