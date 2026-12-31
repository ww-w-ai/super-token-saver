// Transcript discovery only. Host settings and credentials stay with the running account.
const fs = require("node:fs");
const path = require("node:path");
const { homeDir, claudeConfigDir, codexHome } = require("./host-paths");

function children(parent) {
  try { return fs.readdirSync(parent).map(name => path.join(parent, name)); }
  catch { return []; }
}

// Keep the first spelling. Hooks and snapshots compare a path with the host's original.
function directories(paths) {
  const seen = new Set();
  const result = [];
  for (const dir of paths) {
    try {
      if (!fs.statSync(dir).isDirectory()) continue;
      const real = fs.realpathSync(dir);
      if (seen.has(real)) continue;
      seen.add(real);
      result.push(dir);
    } catch { /* An inaccessible account does not hide the others. */ }
  }
  return result;
}

function transcriptRoots(host, env = process.env) {
  const home = homeDir(env);
  const codex = host === "codex";
  const configs = [
    codex ? codexHome(env, home) : claudeConfigDir(env, home),
    path.join(home, codex ? ".codex" : ".claude"),
    ...(env.SUPER_TOKEN_SAVER_CONFIG_DIRS || "").split(path.delimiter).filter(Boolean),
  ];
  for (const launcher of ["vmux", "ai.ww-w.vmux"]) {
    configs.push(...children(path.join(home, "Library", "Application Support", launcher, "accounts")));
  }
  const folders = codex ? ["sessions", "archived_sessions"] : ["projects"];
  return directories(configs.flatMap(base => folders.map(folder => path.join(base, folder))));
}

const claudeProjectRoots = env => transcriptRoots("claude", env);
const codexSessionRoots = env => transcriptRoots("codex", env);

// A supplied directory can also be an exported transcript folder outside any known root.
function projectDirs(hash, extra) {
  const dirs = claudeProjectRoots().map(root => path.join(root, hash));
  if (extra) dirs.push(extra);
  return directories(dirs);
}

function projectFiles(hash, extra) {
  const files = new Map();
  for (const dir of projectDirs(hash, extra)) {
    for (const file of children(dir)) {
      const name = path.basename(file);
      if (!name.endsWith(".jsonl") || files.has(name)) continue;
      try { if (fs.statSync(file).isFile()) files.set(name, file); } catch {}
    }
  }
  return files;
}

module.exports = { claudeProjectRoots, codexSessionRoots, projectDirs, projectFiles };
