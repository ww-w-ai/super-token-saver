/**
 * How much of a conversation a restore keeps: the one place that holds these numbers. The Node scripts
 * read them through visible-text.js, and the super-compact module (hooks/super-compact.ts) imports this
 * file. The hooks loader reads every file as an ES module, which has no `module`, and an `export` would
 * stop `require` on older Node versions, so the numbers are handed over on `globalThis` as well.
 *
 * tooLong  Legacy ledger and the host’s explicit /compact only.
 * start    Characters kept of a message that gives way for room, and of a teammate or subagent message.
 * manual   Both hosts use these lengths only for older turns filling a short span.
 */
const VISIBLE_LIMITS = Object.freeze({
  tooLong: Object.freeze({ over: 16_000, head: 11_000, tail: 4_000 }),
  start: 600,
  manual: Object.freeze({ fillUser: 200, fillReply: 100, turns: 5 }),
});

globalThis.superTokenSaverVisibleLimits = VISIBLE_LIMITS;
if (typeof module !== "undefined") module.exports = VISIBLE_LIMITS;
