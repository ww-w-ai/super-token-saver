#!/usr/bin/env node
/**
 * fake-codex.js — `codex exec … fork <id>` as far as it decides whom it asks, as whom, and whether it compacts itself, by
 * the rules of openai/codex rust-v0.177.1: the config layers (user, profile, `-c`, managed), load_auth of `codex exec`
 * (CODEX_API_KEY, CODEX_ACCESS_TOKEN, the saved login), to_api_provider, built_in_model_providers,
 * with_config_overrides, ModelInfo::auto_compact_token_limit, context_window_token_status,
 * maybe_run_previous_model_inline_compact and async_compaction::maybe_start.
 *
 * Reads CODEX_HOME, managed_config.toml in SUPER_TOKEN_SAVER_CODEX_SYSTEM and the rollout FAKE_ROLLOUT. Adds one line to FAKE_ASKED for each conversation it sends:
 * { address, login, given, model, compacts: ["before" | "after" | "background"] }; `given` holds what of GIVEN its
 * environment has. A run that Codex refuses adds none.
 */

const fs = require("fs");
const path = require("path");
const { statements } = require("../lib/toml.js");

const FALLBACK = { context_window: 272000, max_context_window: 272000 };
const BACKGROUND_PERCENT = 65;
/** The variables that say as whom, for whom and by which way a request goes. */
const GIVEN = ["OPENAI_ORGANIZATION", "OPENAI_PROJECT", "HTTPS_PROXY", "CORP_TEST_KEY"];

const args = process.argv.slice(2);
const options = args.slice(0, args.indexOf("fork"));
const values = (name) => options.flatMap((o, i) => (o === name ? [options[i + 1]] : []));
const read = (name, folder = process.env.CODEX_HOME) => { try { return fs.readFileSync(path.resolve(folder, name), "utf8"); } catch { return ""; } };
const layer = (toml) => statements(toml).map((s) => [s.path.join("."), s.value]);
const config = new Map([
  ...layer(read("config.toml")),
  ...values("-p").flatMap((name) => layer(read(`${name}.config.toml`))),
  ...layer(values("-c").join("\n")),
  ...layer(read("managed_config.toml", process.env.SUPER_TOKEN_SAVER_CODEX_SYSTEM ?? "/etc/codex")),
]);
const number = (key) => (config.has(key) ? Number(config.get(key)) : undefined);

const provider = config.get("model_provider") ?? "openai";
const login = ["CODEX_API_KEY", "CODEX_ACCESS_TOKEN"].find((name) => process.env[name]?.trim()) ?? (read("auth.json") ? "saved" : undefined);
const own = config.get("openai_base_url");
if (provider === "openai" && !own && !login) {
  process.stderr.write("Error: Not logged in. Run `codex login` or set CODEX_API_KEY.\n");
  process.exit(1);
}
const byLogin = login === "CODEX_API_KEY" ? "https://api.openai.com/v1" : "https://chatgpt.com/backend-api/codex";
const builtIn = { openai: own ?? byLogin, ollama: "http://localhost:11434", lmstudio: "http://localhost:1234" };
const address = builtIn[provider] ?? config.get(`model_providers.${provider}.base_url`);
if (!address) {
  process.stderr.write(`Error loading config.toml: Model provider \`${provider}\` not found\n`);
  process.exit(1);
}
const key = config.get(`model_providers.${provider}.env_key`);
if (key && !process.env[key]) {
  process.stdout.write(`${JSON.stringify({ type: "turn.failed", error: { message: `Missing environment variable: \`${key}\`.` } })}\n`);
  process.exit(1);
}

const catalog = JSON.parse(read(config.get("model_catalog_json") ?? "models_cache.json") || '{"models":[]}').models;
/** A model of the catalog with the settings applied: { slug, window, usable, limit }. */
function modelInfo(slug) {
  const entry = catalog.find((m) => m.slug === slug) ?? FALLBACK;
  const window = Math.min(number("model_context_window") ?? entry.context_window, entry.max_context_window);
  const own = number("model_auto_compact_token_limit") ?? entry.auto_compact_token_limit ?? Infinity;
  return { slug, window, usable: Math.floor((window * (entry.effective_context_window_percent ?? 95)) / 100), limit: Math.min(own, Math.floor((window * 9) / 10)) };
}

const rows = fs.readFileSync(process.env.FAKE_ROLLOUT, "utf8").trim().split("\n").map((l) => JSON.parse(l));
const usages = (from) => rows.slice(from).map((r) => r.payload?.info?.last_token_usage).filter(Boolean);
const active = usages(0).pop().total_tokens;
const prefix = usages(rows.findLastIndex((r) => r.type === "compacted") + 1)[0]?.input_tokens ?? active;
const previous = modelInfo(rows.findLast((r) => r.type === "turn_context").payload.model);
const model = modelInfo(values("-m").pop() ?? config.get("model") ?? "gpt-6-astra");

const isScoped = config.get("model_auto_compact_token_limit_scope") === "body_after_prefix";
const isReached = isScoped
  ? active - prefix >= (number("model_auto_compact_token_limit") ?? model.limit) || active >= model.usable
  : active >= model.limit || active >= model.usable;
const isDownshift = previous.slug !== model.slug && previous.usable > model.usable && (active >= model.usable || (!isScoped && active > model.limit));
const turnEnd = number("model_post_turn_compact_threshold_percent") ?? 0;
const compacts = [
  ...(isReached || isDownshift ? ["before"] : []),
  ...(turnEnd > 0 && (isReached || active * 100 >= model.usable * turnEnd) ? ["after"] : []),
  ...(config.get("features.async_compaction") === "true" && !isReached && active * 100 >= model.window * BACKGROUND_PERCENT ? ["background"] : []),
];
fs.appendFileSync(process.env.FAKE_ASKED, `${JSON.stringify({ address, login, given: Object.fromEntries(GIVEN.filter((name) => process.env[name]).map((name) => [name, process.env[name]])), model: model.slug, compacts })}\n`);
fs.writeFileSync(values("-o")[0], "S\nLAST SEEN: x\n");
