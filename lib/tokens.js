'use strict';
/**
 * Token approximation + deterministic local embeddings.
 *
 * Token counting: real tokenisers are model-specific and heavy. For budget
 * enforcement an approximation is fine and honest — we estimate ~4 chars per
 * token (English average) with a floor of 1, and when a real provider returns
 * exact usage we prefer that. The README documents this trade-off.
 *
 * Local embeddings: a hashed bag-of-words vector (128 dims). Each content
 * word is hashed to a dimension with a signed weight, then the vector is
 * L2-normalised so cosine similarity is a plain dot product. This is not a
 * semantic model like text-embedding-3 — it measures lexical overlap — but it
 * is deterministic, free, offline, and good enough to demonstrate semantic
 * caching end-to-end. The interface (embed(text) -> unit vector) is exactly
 * what a real embedding provider would slot into.
 */
const crypto = require('node:crypto');

function countTokens(text) {
  if (!text) return 0;
  return Math.max(1, Math.ceil(String(text).length / 4));
}

function messagesTokens(messages) {
  // +4 tokens per message approximates role/formatting overhead (OpenAI-style).
  return (messages || []).reduce((sum, m) => sum + 4 + countTokens(contentToText(m.content)), 0);
}

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map((p) => (p && typeof p.text === 'string' ? p.text : '')).join(' ');
  }
  return '';
}

const STOPWORDS = new Set(('a an the is are was were be been to of in on for and or with as at by from ' +
  'what why how when where which who whom this that these those it its i you he she we they me my your ' +
  'please tell explain describe give write can could would should do does did using use used via').split(' '));

const EMBED_DIMS = 128;

function embed(text) {
  const vec = new Float64Array(EMBED_DIMS);
  const words = String(text || '').toLowerCase().match(/[a-z0-9]+/g) || [];
  for (const raw of words) {
    if (STOPWORDS.has(raw)) continue;
    // Crude stemming so "plants"/"plant" land in the same dimension.
    const word = raw.length > 3 && raw.endsWith('s') ? raw.slice(0, -1) : raw;
    const hash = crypto.createHash('sha256').update(word).digest();
    const dim = hash[0] % EMBED_DIMS;
    const sign = hash[1] % 2 === 0 ? 1 : -1;
    vec[dim] += sign;
  }
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm);
  if (norm === 0) return Array.from(vec);
  return Array.from(vec, (v) => v / norm);
}

function cosine(a, b) {
  let dot = 0;
  const n = Math.min(a.length, b.length);
  for (let i = 0; i < n; i++) dot += a[i] * b[i];
  return dot; // both vectors are unit-normalised
}

module.exports = { countTokens, messagesTokens, contentToText, embed, cosine, EMBED_DIMS };
