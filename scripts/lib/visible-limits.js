/**
 * How much of a conversation a restore keeps: the one place that holds these numbers. The Node scripts
 * read them through visible-text.js, and the super-compact module (hooks/super-compact.ts) imports this
 * file. The hooks loader reads every file as an ES module, which has no `module`, and an `export` would
 * stop `require` on older Node versions, so the numbers are handed over on `globalThis` as well.
 *
 * tooLong  What the person saw (their messages, the assistant's texts) comes back whole. Only a
 *          message of more than `over` characters keeps its first `head` and last `tail`. Measured on
 *          250 sessions: the longest reply has 13,974 characters, and the two messages over the limit
 *          are outlines the person pasted (16,861 and 19,613).
 * start    Characters kept of a message that gives way for room, and of a teammate or subagent message.
 * restore  Tokens one /s-continue restore may hold: the newest messages whole, then the start of older ones.
 */
const VISIBLE_LIMITS = Object.freeze({
  tooLong: Object.freeze({ over: 16_000, head: 11_000, tail: 4_000 }),
  start: 600,
  restore: Object.freeze({ whole: 80_000, starts: 20_000 }),
});

globalThis.superTokenSaverVisibleLimits = VISIBLE_LIMITS;
if (typeof module !== "undefined") module.exports = VISIBLE_LIMITS;
