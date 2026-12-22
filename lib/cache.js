'use strict';
/**
 * Two-level response cache.
 *
 * Level 1 — exact: SHA-256 of (model + messages + sampling params). O(1)
 * Map lookup, zero false positives.
 *
 * Level 2 — semantic: the last user message is embedded (local hashed
 * bag-of-words, see tokens.js) and compared by cosine similarity against
 * cached prompts for the same model. Above the threshold (default 0.80,
 * SEMANTIC_THRESHOLD) the cached answer is served. This trades a small risk
 * of answering a slightly different question for real money saved — the
 * threshold is the knob, and every semantic hit is labelled in response
 * metadata/headers so it is never silent.
 *
 * Scope decisions (documented for the defence):
 * - Cache is shared across teams for identical prompts. That maximises hit
 *   rate, but a stricter deployment might namespace per team to avoid any
 *   cross-team information inference; the key function is the one place to
 *   change. PII is redacted before caching, so cached entries never contain
 *   raw PII.
 * - Streaming requests can hit the cache too: the stored full text is
 *   replayed as SSE chunks, so clients see identical behaviour.
 * - Bounded size with simple FIFO eviction (Map preserves insertion order).
 *   LRU would be marginally better; FIFO is predictable and explainable.
 */
const crypto = require('node:crypto');
const { config } = require('./config');
const { embed, cosine, contentToText } = require('./tokens');

const exact = new Map(); // hash -> entry
const semanticIndex = []; // { model, vector, entry }

function exactKey(model, messages, params) {
  const payload = JSON.stringify({
    model,
    messages,
    temperature: params.temperature ?? null,
    max_tokens: params.max_tokens ?? null,
  });
  return crypto.createHash('sha256').update(payload).digest('hex');
}

function lastUserText(messages) {
  for (let i = (messages || []).length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') return contentToText(messages[i].content);
  }
  return '';
}

function lookup(model, messages, params) {
  const key = exactKey(model, messages, params);
  const hit = exact.get(key);
  if (hit) return { type: 'exact', entry: hit, similarity: 1 };

  const text = lastUserText(messages);
  if (!text) return null;
  const vector = embed(text);
  let best = null;
  for (const item of semanticIndex) {
    if (item.model !== model) continue;
    const sim = cosine(vector, item.vector);
    if (!best || sim > best.similarity) best = { type: 'semantic', entry: item.entry, similarity: sim };
  }
  if (best && best.similarity >= config.semanticThreshold) return best;
  return null;
}

function store(model, messages, params, entry) {
  const key = exactKey(model, messages, params);
  if (!exact.has(key) && exact.size >= config.cacheMaxEntries) {
    const oldest = exact.keys().next().value;
    exact.delete(oldest);
  }
  exact.set(key, entry);
  const text = lastUserText(messages);
  if (text) {
    semanticIndex.push({ model, vector: embed(text), entry });
    if (semanticIndex.length > config.cacheMaxEntries) semanticIndex.shift();
  }
}

function clear() {
  exact.clear();
  semanticIndex.length = 0;
}

function size() {
  return exact.size;
}

module.exports = { lookup, store, clear, size };
