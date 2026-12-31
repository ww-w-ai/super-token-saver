#!/usr/bin/env node
// Execute the actual lookup in default Bash. Hooks run without Node in an isolated home.
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { spawnSync } = require("node:child_process");
const { test, after } = require("node:test");
const { originalGuide } = require("./lib/compact-rules.js");

const home = fs.mkdtempSync(path.join(os.tmpdir(), "lookup-"));
after(() => fs.rmSync(home, { recursive: true, force: true }));
const odd = "Sam's $HOME \"notes\" `echo wrong` \\ [*] !\nnext";
const env = { HOME: home, CLAUDE_CONFIG_DIR: path.join(home, odd), CODEX_HOME: path.join(home, odd), PATH: "/usr/bin:/bin" };
const hook = path.resolve(__dirname, "../hooks/s-continue-after-compact.sh");
const noNode = path.join(home, "bin");
fs.mkdirSync(noNode);
for (const bin of ["/bin/cat", "/usr/bin/dirname", "/usr/bin/python3"]) fs.symlinkSync(bin, path.join(noNode, path.basename(bin)));

function pasted(text, file, retry = "") {
  assert.match(text, /earlier switch may have left requests only in the original/i);
  assert.equal(text.split("original transcript").length, 2);
  const shell = text.match(/```bash\n([\s\S]*?)\n```/)?.[1];
  assert.ok(shell, "self-contained shell example");
  const run = spawnSync("/bin/bash", ["--noprofile", "--norc", "-eu", "-c", shell + '\nprintf "%s" "$FILE"\n' + retry], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stdout, "1:term found\nterm found\n" + file);
}

for (const dir of ["projects", "sessions", "archived_sessions"]) {
  const codex = dir !== "projects";
  const host = codex ? "codex" : "claude";
  const sid = "sid-" + dir;
  const file = path.join(home, odd, dir, "2026/12/31", (codex ? "rollout-date-" : "") + sid + ".jsonl");
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, "term found\n");
  fs.writeFileSync(file + ".other.jsonl", "wrong transcript\n");
  for (const known of [true, false]) {
    test(dir + (known ? " quoted path" : " recursive lookup"), () =>
      pasted(originalGuide({ host, sid, path: known ? file : undefined, lineCount: 1 }), file));
    test(dir + " without Node, " + (known ? "known" : "missing") + " path and exact retry", () => {
      const run = spawnSync("/bin/bash", [hook, ...(codex ? ["--codex"] : [])], {
        env: { ...env, PATH: noNode }, encoding: "utf8",
        input: JSON.stringify({ source: "compact", session_id: sid, transcript_path: known ? file : file + ".obsolete" }),
      });
      const text = JSON.parse(run.stdout).hookSpecificOutput.additionalContext;
      const retry = text.match(/Retry the restore with `(.*)`\./)?.[1];
      assert.ok(retry);
      const args = path.join(home, sid + ".argv");
      pasted(text, file, 'node() { printf "%s\\0" "$@" > "$HOME/' + sid + '.argv"; }\n' + retry);
      const [script, ...rest] = fs.readFileSync(args, "utf8").split("\0");
      assert.equal(path.resolve(script), path.resolve(__dirname, "restore-ledger.js"));
      assert.deepEqual(rest, [file, "--append", "--hook", "--session-id", sid, ...(codex ? ["--codex"] : []),
        "--prepared-json", path.join(home, ".claude/super-token-saver-data/.super-compact", sid + ".prepared.json"), ""]);
    });
  }
}

for (const host of ["claude", "codex"]) {
  for (const launcher of ["vmux", "ai.ww-w.vmux"]) {
    test(host + " emergency lookup in " + launcher + " under another account", () => {
      const codex = host === "codex";
      const sid = "other-" + host + "-" + (launcher === "vmux" ? "new" : "old");
      const dir = path.join(home, "Library", "Application Support", launcher, "accounts", odd,
        codex ? "archived_sessions" : "projects", "nested");
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, (codex ? "rollout-date-" : "") + sid + ".jsonl");
      fs.writeFileSync(file, "term found\n");
      pasted(originalGuide({ host, sid }), file);
      const run = spawnSync("/bin/bash", [hook, ...(codex ? ["--codex"] : [])], {
        env: { ...env, PATH: noNode }, encoding: "utf8",
        input: JSON.stringify({ source: "compact", session_id: sid }),
      });
      pasted(JSON.parse(run.stdout).hookSpecificOutput.additionalContext, file);
    });
  }
}
