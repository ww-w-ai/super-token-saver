/**
 * The version of this copy of the plugin, and whether it made a given prepared summary.
 *
 * precompact-watch.js stamps the version into every marker it creates (<sid>.prepared.json), and
 * precompact-prepare.js keeps the stamp when it writes the summary. The rules for the summary change
 * between versions, so one of another version, or one without a stamp, which is from before the stamp, is
 * neither used nor waited for; the watcher makes it again at the start point. hooks/super-compact.ts
 * cannot `require` and reads the same plugin.json.
 */

const { version } = require("../../.claude-plugin/plugin.json");

const isOwn = (marker) => marker?.version === version;

module.exports = { version, isOwn };
