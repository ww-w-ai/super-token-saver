/**
 * pricing.js — Shared model pricing utilities
 */

const fs = require('fs');
const path = require('path');

const PRICING_PATH = path.join(__dirname, '..', 'model-pricing.json');
const PRICING_DATA = JSON.parse(fs.readFileSync(PRICING_PATH, 'utf8'));
const MODEL_PRICING = { ...PRICING_DATA.models };
for (const [alias, target] of Object.entries(PRICING_DATA.aliases)) {
  MODEL_PRICING[alias] = MODEL_PRICING[target];
}
const DEFAULT_PRICING = MODEL_PRICING[PRICING_DATA.default];

/** The rates of `entry` for a request with a prompt of this many tokens: some models cost more over a length. */
function atLength(entry, promptTokens) {
  return entry.longPrompt && promptTokens > entry.longPrompt.over ? entry.longPrompt : entry;
}

/** `promptTokens` is the whole prompt of one request: input, cache writes and cache reads. */
function getRates(model, promptTokens = 0) {
  return atLength(MODEL_PRICING[model] || DEFAULT_PRICING, promptTokens);
}

class UnknownModelError extends Error {
  constructor(model) {
    super(`UNKNOWN_MODEL:${model}`);
    this.name = 'UnknownModelError';
    this.model = model;
  }
}

/** The cost of one request; the tokens of several added up would be priced as one long prompt. */
function calcCost(input, cc5m, cc1h, cacheRead, output, model) {
  if (model === 'unknown' || model === '<synthetic>' || !model) {
    return 0;
  }
  if (!MODEL_PRICING[model]) {
    throw new UnknownModelError(model);
  }
  const r = getRates(model, input + cc5m + cc1h + cacheRead);
  return (
    (input * r.input +
      cc5m * r.cacheCreate5m +
      cc1h * r.cacheCreate1h +
      cacheRead * r.cacheRead +
      output * r.output) /
    1_000_000
  );
}

module.exports = { PRICING_DATA, MODEL_PRICING, DEFAULT_PRICING, getRates, calcCost, UnknownModelError };
