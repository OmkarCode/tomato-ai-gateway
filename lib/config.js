'use strict';
/**
 * Central configuration: model catalogue, provider routing and pricing.
 *
 * Design decision: routing and pricing are data, not code. Adding a model or
 * changing a price is a one-line change here and never touches request logic.
 * Prices are USD per 1,000 tokens (input / output), approximating public
 * list prices at time of writing; simulated "tomato-*" models are priced so
 * budgets, caching savings and cost-aware routing are demonstrable offline.
 */
const MODELS = {
  // Built-in simulated providers — always available, no API key needed, so
  // the public demo can never be down because a provider key ran out.
  'tomato-fast':  { providers: ['sim-primary', 'sim-secondary'], priceIn: 0.0005, priceOut: 0.0015, kind: 'chat' },
  'tomato-smart': { providers: ['sim-secondary', 'sim-primary'], priceIn: 0.003,  priceOut: 0.009,  kind: 'chat' },
  // Cost-aware routing alias: resolved per-request in router (cheap first).
  'tomato-auto':  { providers: ['sim-primary', 'sim-secondary'], priceIn: 0.0005, priceOut: 0.0015, kind: 'chat', auto: true },
  // Real providers — used when the matching env key is set; otherwise the
  // adapter fails fast and the gateway falls back to a simulated provider,
  // which is exactly the reliability path reviewers can observe.
  'gpt-4o-mini':  { providers: ['openai', 'sim-primary'],    priceIn: 0.00015, priceOut: 0.0006, kind: 'chat' },
  'gpt-4o':       { providers: ['openai', 'sim-secondary'],  priceIn: 0.0025,  priceOut: 0.01,   kind: 'chat' },
  'claude-3-5-sonnet': { providers: ['anthropic', 'sim-secondary'], priceIn: 0.003, priceOut: 0.015, kind: 'chat' },
  // Embeddings.
  'tomato-embed': { providers: ['local-embed'], priceIn: 0.00002, priceOut: 0, kind: 'embedding' },
  'text-embedding-3-small': { providers: ['openai', 'local-embed'], priceIn: 0.00002, priceOut: 0, kind: 'embedding' },
};

const config = {
  port: Number(process.env.PORT || 3000),
  adminKey: process.env.ADMIN_KEY || 'admin-demo-key-change-me',
  openaiKey: process.env.OPENAI_API_KEY || '',
  anthropicKey: process.env.ANTHROPIC_API_KEY || '',
  // PII handling: 'redact' (default, request continues with redacted text)
  // or 'block' (request rejected). Per-deployment policy choice.
  piiMode: (process.env.PII_MODE || 'redact').toLowerCase(),
  semanticThreshold: Number(process.env.SEMANTIC_THRESHOLD || 0.8),
  cacheMaxEntries: Number(process.env.CACHE_MAX_ENTRIES || 1000),
  providerTimeoutMs: Number(process.env.PROVIDER_TIMEOUT_MS || 15000),
  retryMax: Number(process.env.RETRY_MAX || 2), // retries after first attempt
  retryBaseMs: Number(process.env.RETRY_BASE_MS || 100),
  circuitFailureThreshold: Number(process.env.CIRCUIT_FAILURE_THRESHOLD || 3),
  circuitCooldownMs: Number(process.env.CIRCUIT_COOLDOWN_MS || 30000),
  maxBodyBytes: 1024 * 1024,
  maxLogs: 5000, // ring buffer; a real deployment ships logs to Postgres/ClickHouse
};

function costUsd(model, tokensIn, tokensOut) {
  const m = MODELS[model];
  if (!m) return 0;
  return (tokensIn / 1000) * m.priceIn + (tokensOut / 1000) * m.priceOut;
}

module.exports = { MODELS, config, costUsd };
