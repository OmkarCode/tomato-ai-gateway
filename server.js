'use strict';
/**
 * Tomato AI Platform — an OpenAI-compatible LLM gateway for 40 teams.
 *
 * Zero dependencies: only node: builtins, so `node server.js` runs anywhere
 * (Render/Railway/Fly/Docker/a laptop) with no install step.
 *
 * Request pipeline for POST /v1/chat/completions (order is deliberate):
 *   1. Authenticate virtual key            -> 401
 *   2. Model exists + key allowlist        -> 404 / 403
 *   3. Prompt-injection screening          -> 400 (blocked, never forwarded)
 *   4. PII redaction (or block, by config) -> flags in metadata
 *   5. Rate limit (sliding window)         -> 429 rate_limit_exceeded
 *   6. Exact/semantic cache lookup         -> hit = free, no budget spent
 *   7. Budget reservation (pre-call)       -> 429 budget_exceeded
 *   8. Provider routing: retry + fallback + circuit breaker
 *   9. Output filtering, cost settlement, structured log, response
 *
 * Cache before budget is intentional: a cached answer costs nothing, so a
 * team that exhausted its budget can still be served repeats for free —
 * while any new spend is hard-capped before the provider is called.
 */
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const { MODELS, config, costUsd } = require('./lib/config');
const store = require('./lib/store');
const cache = require('./lib/cache');
const guardrails = require('./lib/guardrails');
const providers = require('./lib/providers');
const stats = require('./lib/stats');
const { messagesTokens, countTokens, contentToText } = require('./lib/tokens');

store.seed();
const dashboardHtml = fs.readFileSync(path.join(__dirname, 'public', 'index.html'), 'utf8');

/* ------------------------------------------------------------ http utils */
function sendJson(res, status, obj, headers = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(status, {
    'content-type': 'application/json',
    'access-control-allow-origin': '*',
    ...headers,
  });
  res.end(body);
}

function apiError(res, status, code, message, headers = {}) {
  // OpenAI-style error envelope so existing SDKs surface it correctly.
  sendJson(res, status, { error: { message, type: code, code } }, headers);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > config.maxBodyBytes) {
        reject(Object.assign(new Error('Request body too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(Object.assign(new Error('Invalid JSON body'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

function bearerKey(req) {
  const auth = req.headers.authorization || '';
  if (auth.toLowerCase().startsWith('bearer ')) return auth.slice(7).trim();
  return req.headers['x-api-key'] || null;
}

function isAdmin(req) {
  return req.headers['x-admin-key'] === config.adminKey || bearerKey(req) === config.adminKey;
}

/** Cost-aware routing for tomato-auto: cheap model unless prompt looks hard. */
function resolveModel(model, messages) {
  if (model !== 'tomato-auto') return { model, routed: null };
  const text = messages.map((m) => contentToText(m.content)).join(' ');
  const hard = text.length > 1200 ||
    /\b(architecture|design|debug|optimi[sz]e|prove|algorithm|refactor|analyse|analyze|strategy)\b/i.test(text);
  const chosen = hard ? 'tomato-smart' : 'tomato-fast';
  return { model: chosen, routed: { from: 'tomato-auto', to: chosen, reason: hard ? 'complex/long prompt' : 'simple prompt, cheapest model' } };
}

function tomatoHeaders(meta) {
  const headers = {
    'x-tomato-provider': meta.provider || 'cache',
    'x-tomato-cache': meta.cache,
    'x-tomato-cost-usd': String(meta.costUsd),
    'x-tomato-fallback': String(Boolean(meta.fallback)),
    'x-tomato-retries': String(meta.retries || 0),
  };
  if (meta.budget?.alert) headers['x-tomato-budget-alert'] = meta.budget.alert;
  return headers;
}

/* --------------------------------------------------------- chat pipeline */
async function handleChat(req, res, body) {
  const started = Date.now();
  const keyRecord = store.getKey(bearerKey(req) || '');
  if (!keyRecord) return apiError(res, 401, 'invalid_api_key', 'Missing or invalid virtual API key. Use a demo key from the dashboard/README.');
  const team = store.getTeam(keyRecord.teamId);
  const requestedModel = body.model || 'tomato-fast';
  const modelDef = MODELS[requestedModel];
  if (!modelDef || modelDef.kind !== 'chat') {
    return apiError(res, 404, 'model_not_found', `Model '${requestedModel}' not found. GET /v1/models lists available models.`);
  }
  if (keyRecord.models && !keyRecord.models.includes(requestedModel)) {
    return apiError(res, 403, 'model_not_allowed', `This key is not allowed to use '${requestedModel}'. Allowed: ${keyRecord.models.join(', ')}`);
  }
  const messages = Array.isArray(body.messages) ? body.messages : null;
  if (!messages || messages.length === 0) {
    return apiError(res, 400, 'invalid_request', 'Body must include a non-empty "messages" array.');
  }
  const params = { temperature: body.temperature, max_tokens: body.max_tokens };
  const stream = Boolean(body.stream);

  const logAnd = (entry) => store.addLog({
    team: team.name, teamId: team.id, keyId: keyRecord.id, model: requestedModel, ...entry,
  });

  // 3. Prompt-injection screening on the raw prompt.
  const rawText = messages.map((m) => contentToText(m.content)).join('\n');
  const injection = guardrails.screenInjection(rawText);
  if (injection.blocked) {
    logAnd({ provider: 'none', tokensIn: messagesTokens(messages), tokensOut: 0, latencyMs: Date.now() - started, costUsd: 0, moneySavedUsd: 0, cache: 'miss', status: 400, guardrails: [{ type: 'prompt_injection', count: injection.hits.length }], fallback: false, retries: 0 });
    return apiError(res, 400, 'guardrail_blocked', 'Request blocked by prompt-injection screening. Rephrase without instruction-override language.');
  }

  // 4. PII redaction before anything leaves the gateway.
  const { messages: cleanMessages, flags: piiFlags } = guardrails.redactMessages(messages);
  if (piiFlags.length && config.piiMode === 'block') {
    logAnd({ provider: 'none', tokensIn: messagesTokens(messages), tokensOut: 0, latencyMs: Date.now() - started, costUsd: 0, moneySavedUsd: 0, cache: 'miss', status: 400, guardrails: piiFlags, fallback: false, retries: 0 });
    return apiError(res, 400, 'pii_blocked', `Request blocked: PII detected (${piiFlags.map((f) => f.type).join(', ')}). PII_MODE=block on this deployment.`);
  }

  // 5. Rate limit.
  const rate = store.checkRateLimit(keyRecord);
  if (!rate.ok) {
    logAnd({ provider: 'none', tokensIn: messagesTokens(messages), tokensOut: 0, latencyMs: Date.now() - started, costUsd: 0, moneySavedUsd: 0, cache: 'miss', status: 429, guardrails: piiFlags, fallback: false, retries: 0 });
    return apiError(res, 429, 'rate_limit_exceeded',
      `Rate limit exceeded: ${keyRecord.rpm} requests/minute for this key. Retry in ${rate.retryAfterSec}s.`,
      { 'retry-after': String(rate.retryAfterSec) });
  }

  const { model: effectiveModel, routed } = resolveModel(requestedModel, cleanMessages);
  const effectiveDef = MODELS[effectiveModel];

  // 6. Cache (exact, then semantic). Hits are free and skip budget/provider.
  const cacheHit = cache.lookup(effectiveModel, cleanMessages, params);
  if (cacheHit) {
    const entry = cacheHit.entry;
    const meta = {
      provider: entry.provider, cache: cacheHit.type,
      similarity: Math.round(cacheHit.similarity * 1000) / 1000,
      costUsd: 0, moneySavedUsd: store.round6(entry.costUsd),
      fallback: false, retries: 0, guardrails: piiFlags,
      budget: store.budgetState(keyRecord), routed,
    };
    logAnd({ provider: entry.provider, tokensIn: entry.tokensIn, tokensOut: entry.tokensOut, latencyMs: Date.now() - started, costUsd: 0, moneySavedUsd: meta.moneySavedUsd, cache: cacheHit.type, status: 200, guardrails: piiFlags, fallback: false, retries: 0 });
    return respondChat(res, { stream, model: requestedModel, text: entry.text, tokensIn: entry.tokensIn, tokensOut: entry.tokensOut, meta });
  }

  // 7. Budget reservation, enforced BEFORE the provider call.
  const tokensInEstimate = messagesTokens(cleanMessages);
  const tokensOutEstimate = params.max_tokens || 256;
  const estimate = costUsd(effectiveModel, tokensInEstimate, tokensOutEstimate);
  if (!store.reserveBudget(keyRecord, estimate)) {
    const state = store.budgetState(keyRecord);
    logAnd({ provider: 'none', tokensIn: tokensInEstimate, tokensOut: 0, latencyMs: Date.now() - started, costUsd: 0, moneySavedUsd: 0, cache: 'miss', status: 429, guardrails: piiFlags, fallback: false, retries: 0 });
    return apiError(res, 429, 'budget_exceeded',
      `Monthly budget exceeded for ${team.name}: spent $${state.spentUsd} of $${state.budgetUsd}. ` +
      'Cached repeats are still served free; new spend needs a budget increase (admin).',
      { 'x-tomato-budget-alert': '100%' });
  }

  // 8. Provider routing with retry/fallback/circuit breaker.
  let routedResult;
  try {
    routedResult = await providers.routeChat(effectiveDef.providers, effectiveModel, cleanMessages, params);
  } catch (err) {
    store.settleBudget(keyRecord, estimate, 0);
    logAnd({ provider: 'none', tokensIn: tokensInEstimate, tokensOut: 0, latencyMs: Date.now() - started, costUsd: 0, moneySavedUsd: 0, cache: 'miss', status: 502, guardrails: piiFlags, fallback: true, retries: err.retries || 0 });
    return apiError(res, 502, 'provider_error', err.message);
  }

  // 9. Output filtering, settlement, caching, logging.
  const filtered = guardrails.filterOutput(routedResult.result.text);
  const flags = filtered.blocked ? [...piiFlags, { type: 'output_filtered', count: 1 }] : piiFlags;
  const tokensIn = routedResult.result.tokensIn;
  const tokensOut = countTokens(filtered.text);
  const actualCost = costUsd(effectiveModel, tokensIn, tokensOut);
  store.settleBudget(keyRecord, estimate, actualCost);

  const entry = { text: filtered.text, tokensIn, tokensOut, costUsd: actualCost, provider: routedResult.provider };
  if (!filtered.blocked) cache.store(effectiveModel, cleanMessages, params, entry);

  const meta = {
    provider: routedResult.provider, cache: 'miss',
    costUsd: store.round6(actualCost), moneySavedUsd: 0,
    fallback: routedResult.fallback, retries: routedResult.retries,
    attempts: routedResult.attempts, guardrails: flags,
    budget: store.budgetState(keyRecord), routed,
  };
  logAnd({ provider: routedResult.provider, tokensIn, tokensOut, latencyMs: Date.now() - started, costUsd: meta.costUsd, moneySavedUsd: 0, cache: 'miss', status: 200, guardrails: flags, fallback: routedResult.fallback, retries: routedResult.retries });
  return respondChat(res, { stream, model: requestedModel, text: filtered.text, tokensIn, tokensOut, meta });
}

function respondChat(res, { stream, model, text, tokensIn, tokensOut, meta }) {
  const id = `chatcmpl-${crypto.randomBytes(8).toString('hex')}`;
  const created = Math.floor(Date.now() / 1000);
  if (!stream) {
    return sendJson(res, 200, {
      id, object: 'chat.completion', created, model,
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: { prompt_tokens: tokensIn, completion_tokens: tokensOut, total_tokens: tokensIn + tokensOut },
      tomato: meta,
    }, tomatoHeaders(meta));
  }
  // SSE streaming. The full text is already known (provider call completed,
  // or cache replay), so we chunk it word-by-word — clients see standard
  // OpenAI chunk shapes either way, including for cache hits.
  res.writeHead(200, {
    'content-type': 'text/event-stream',
    'cache-control': 'no-cache',
    connection: 'keep-alive',
    'access-control-allow-origin': '*',
    ...tomatoHeaders(meta),
  });
  const words = text.split(/(?<=\s)/);
  let i = 0;
  const sendChunk = (delta, finishReason, extra = {}) => {
    res.write(`data: ${JSON.stringify({
      id, object: 'chat.completion.chunk', created, model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
      ...extra,
    })}\n\n`);
  };
  sendChunk({ role: 'assistant', content: '' }, null);
  const timer = setInterval(() => {
    // Send a few words per tick: visible streaming, still fast to finish.
    const slice = words.slice(i, i + 6).join('');
    i += 6;
    if (slice) sendChunk({ content: slice }, null);
    if (i >= words.length) {
      clearInterval(timer);
      sendChunk({}, 'stop', {
        usage: { prompt_tokens: tokensIn, completion_tokens: tokensOut, total_tokens: tokensIn + tokensOut },
        tomato: meta,
      });
      res.write('data: [DONE]\n\n');
      res.end();
    }
  }, 15);
  res.on('close', () => clearInterval(timer));
}

/* ----------------------------------------------------- embeddings route */
async function handleEmbeddings(req, res, body) {
  const started = Date.now();
  const keyRecord = store.getKey(bearerKey(req) || '');
  if (!keyRecord) return apiError(res, 401, 'invalid_api_key', 'Missing or invalid virtual API key.');
  const team = store.getTeam(keyRecord.teamId);
  const model = body.model || 'tomato-embed';
  const modelDef = MODELS[model];
  if (!modelDef || modelDef.kind !== 'embedding') {
    return apiError(res, 404, 'model_not_found', `Embedding model '${model}' not found.`);
  }
  if (keyRecord.models && !keyRecord.models.includes(model)) {
    return apiError(res, 403, 'model_not_allowed', `This key is not allowed to use '${model}'.`);
  }
  const inputs = Array.isArray(body.input) ? body.input.map(String) : body.input ? [String(body.input)] : null;
  if (!inputs || !inputs.length) return apiError(res, 400, 'invalid_request', 'Body must include "input" (string or string array).');

  const rate = store.checkRateLimit(keyRecord);
  if (!rate.ok) {
    return apiError(res, 429, 'rate_limit_exceeded', `Rate limit exceeded: ${keyRecord.rpm} requests/minute. Retry in ${rate.retryAfterSec}s.`, { 'retry-after': String(rate.retryAfterSec) });
  }
  const tokensInEstimate = inputs.reduce((s, t) => s + countTokens(t), 0);
  const estimate = costUsd(model, tokensInEstimate, 0);
  if (!store.reserveBudget(keyRecord, estimate)) {
    return apiError(res, 429, 'budget_exceeded', `Monthly budget exceeded for ${team.name}.`);
  }
  try {
    const result = await providers.routeEmbeddings(modelDef.providers, model, inputs);
    const actual = costUsd(model, result.tokensIn, 0);
    store.settleBudget(keyRecord, estimate, actual);
    store.addLog({
      team: team.name, teamId: team.id, keyId: keyRecord.id, model,
      provider: result.provider, tokensIn: result.tokensIn, tokensOut: 0,
      latencyMs: Date.now() - started, costUsd: store.round6(actual), moneySavedUsd: 0,
      cache: 'miss', status: 200, guardrails: [], fallback: result.fallback, retries: 0,
    });
    return sendJson(res, 200, {
      object: 'list',
      data: result.vectors.map((embedding, index) => ({ object: 'embedding', index, embedding })),
      model,
      usage: { prompt_tokens: result.tokensIn, total_tokens: result.tokensIn },
      tomato: { provider: result.provider, fallback: result.fallback, costUsd: store.round6(actual), budget: store.budgetState(keyRecord) },
    }, { 'x-tomato-provider': result.provider, 'x-tomato-cost-usd': String(store.round6(actual)) });
  } catch (err) {
    store.settleBudget(keyRecord, estimate, 0);
    return apiError(res, 502, 'provider_error', err.message);
  }
}

/* -------------------------------------------------------------- routing */
const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const route = `${req.method} ${url.pathname}`;
  try {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'access-control-allow-origin': '*',
        'access-control-allow-headers': 'authorization, content-type, x-api-key, x-admin-key',
        'access-control-allow-methods': 'GET, POST, OPTIONS',
      });
      return res.end();
    }
    if (route === 'GET /' || route === 'GET /dashboard') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      return res.end(dashboardHtml);
    }
    if (route === 'GET /health') {
      return sendJson(res, 200, { status: 'ok', service: 'tomato-ai-gateway', uptimeSec: Math.round(process.uptime()), providers: providers.providerStatus() });
    }
    if (route === 'GET /v1/models') {
      return sendJson(res, 200, {
        object: 'list',
        data: Object.entries(MODELS).map(([id, m]) => ({
          id, object: 'model', owned_by: 'tomato-ai', kind: m.kind,
          providers: m.providers, price_per_1k_tokens_usd: { input: m.priceIn, output: m.priceOut },
        })),
      });
    }
    if (route === 'GET /api/stats') return sendJson(res, 200, stats.computeStats());
    if (route === 'GET /api/logs') {
      return sendJson(res, 200, { logs: store.getLogs(Math.min(500, Number(url.searchParams.get('limit') || 100))) });
    }
    if (route === 'GET /api/export.csv') {
      // Metadata-only audit export (no prompts/PII are ever stored).
      res.writeHead(200, { 'content-type': 'text/csv', 'content-disposition': 'attachment; filename="tomato-audit.csv"' });
      return res.end(stats.logsToCsv());
    }
    if (route === 'POST /v1/chat/completions') return await handleChat(req, res, await readBody(req));
    if (route === 'POST /v1/embeddings') return await handleEmbeddings(req, res, await readBody(req));

    /* Admin — protected by ADMIN_KEY (demo default documented in README). */
    if (url.pathname.startsWith('/admin/')) {
      if (!isAdmin(req)) return apiError(res, 401, 'admin_unauthorized', 'Admin endpoints need header x-admin-key (see README for demo default).');
      if (route === 'GET /admin/teams') return sendJson(res, 200, { teams: store.listTeams() });
      if (route === 'GET /admin/keys') return sendJson(res, 200, { keys: store.listKeys() });
      if (route === 'GET /admin/providers') return sendJson(res, 200, { providers: providers.providerStatus() });
      if (route === 'POST /admin/teams') {
        const body = await readBody(req);
        if (!body.name) return apiError(res, 400, 'invalid_request', 'Body must include "name".');
        const { team, key } = store.createTeam({
          name: String(body.name),
          budgetUsd: Number(body.budgetUsd ?? 25),
          rpm: Number(body.rpm ?? 60),
          models: Array.isArray(body.models) ? body.models : null,
        });
        return sendJson(res, 201, { team, key: key.key, keyRecord: store.publicKey(key) });
      }
      if (route === 'POST /admin/keys') {
        const body = await readBody(req);
        if (!body.teamId || !store.getTeam(body.teamId)) return apiError(res, 400, 'invalid_request', 'Body must include a valid "teamId" (see GET /admin/teams).');
        const key = store.createKey({
          teamId: body.teamId,
          budgetUsd: Number(body.budgetUsd ?? 25),
          rpm: Number(body.rpm ?? 60),
          models: Array.isArray(body.models) ? body.models : null,
          label: String(body.label || ''),
        });
        return sendJson(res, 201, { key: key.key, keyRecord: store.publicKey(key) });
      }
      if (route === 'POST /admin/simulate-outage') {
        const body = await readBody(req);
        if (!body.provider) return apiError(res, 400, 'invalid_request', 'Body: { "provider": "sim-primary", "down": true }');
        providers.setOutage(String(body.provider), Boolean(body.down));
        return sendJson(res, 200, { provider: body.provider, down: Boolean(body.down), providers: providers.providerStatus() });
      }
      if (route === 'POST /admin/reset-cache') {
        cache.clear();
        return sendJson(res, 200, { cacheEntries: cache.size() });
      }
      return apiError(res, 404, 'not_found', `No admin route ${route}`);
    }

    return apiError(res, 404, 'not_found', `No route ${route}. Dashboard at /, API docs in README.`);
  } catch (err) {
    return apiError(res, err.status || 500, 'internal_error', err.message || 'Internal error');
  }
});

if (require.main === module) {
  server.listen(config.port, () => {
    console.log(`🍅 Tomato AI gateway listening on http://localhost:${config.port}`);
    console.log('   Dashboard: /  ·  Health: /health  ·  Models: /v1/models');
    console.log('   Demo key: tomato-demo-key-alpha');
  });
}

module.exports = { server };
