'use strict';
/**
 * Provider adapters + reliability layer (retry, fallback, circuit breaker).
 *
 * Adapters: sim-primary / sim-secondary (built-in simulated providers, always
 * available so the demo responds with zero keys), openai and anthropic (real
 * HTTPS calls when OPENAI_API_KEY / ANTHROPIC_API_KEY are set; provider keys
 * live only in server env vars and are never returned to callers), and
 * local-embed for embeddings.
 *
 * Reliability policy:
 * - Each provider gets up to RETRY_MAX retries with exponential backoff
 *   (100ms, 200ms, … + jitter) on transient failures.
 * - If a provider still fails, the next provider in the model's route list
 *   is tried (fallback). The caller is told via headers/metadata which
 *   provider actually answered and whether fallback happened.
 * - Circuit breaker per provider: after CIRCUIT_FAILURE_THRESHOLD
 *   consecutive failures the circuit opens for CIRCUIT_COOLDOWN_MS and
 *   requests skip straight to the fallback instead of paying retry latency
 *   on a known-dead provider. After cooldown, one half-open trial request
 *   decides whether to close again.
 * - /admin/simulate-outage forces a provider down so reviewers can prove
 *   fallback live instead of taking it on faith.
 */
const { config } = require('./config');
const { countTokens, messagesTokens, contentToText, embed } = require('./tokens');

const outage = new Map(); // provider -> true when simulated down
const circuits = new Map(); // provider -> { failures, openedAt }

function setOutage(provider, down) {
  outage.set(provider, Boolean(down));
}

function providerStatus() {
  const names = ['sim-primary', 'sim-secondary', 'openai', 'anthropic', 'local-embed'];
  return names.map((name) => {
    const c = circuits.get(name) || { failures: 0, openedAt: 0 };
    const open = c.openedAt > 0 && Date.now() - c.openedAt < config.circuitCooldownMs;
    return {
      provider: name,
      simulatedOutage: Boolean(outage.get(name)),
      circuit: open ? 'open' : c.openedAt > 0 ? 'half-open' : 'closed',
      consecutiveFailures: c.failures,
      configured: name === 'openai' ? Boolean(config.openaiKey)
        : name === 'anthropic' ? Boolean(config.anthropicKey)
        : true,
    };
  });
}

function circuitOpen(provider) {
  const c = circuits.get(provider);
  if (!c || !c.openedAt) return false;
  return Date.now() - c.openedAt < config.circuitCooldownMs;
}

function recordFailure(provider) {
  const c = circuits.get(provider) || { failures: 0, openedAt: 0 };
  c.failures += 1;
  if (c.failures >= config.circuitFailureThreshold) c.openedAt = Date.now();
  circuits.set(provider, c);
}

function recordSuccess(provider) {
  circuits.set(provider, { failures: 0, openedAt: 0 });
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/* ------------------------------------------------------ simulated models */
/**
 * Deterministic simulated completion. It summarises what was asked (using the
 * already-redacted messages) so guardrail behaviour is visible in the output,
 * and it is honest about being simulated. A tiny artificial delay (5-25ms)
 * keeps latency percentiles realistic without slowing the demo.
 */
async function simulatedChat(provider, model, messages) {
  if (outage.get(provider)) {
    throw providerError(provider, 503, `Simulated outage: ${provider} is down`);
  }
  await sleep(5 + Math.floor(Math.random() * 20));
  const lastUser = [...messages].reverse().find((m) => m.role === 'user');
  const prompt = contentToText(lastUser?.content || '');
  const flavour = model === 'tomato-smart'
    ? 'Here is a careful, structured answer'
    : 'Here is a fast answer';
  const text =
    `${flavour} from ${model} (via ${provider}, simulated provider).\n\n` +
    `You asked: "${prompt.slice(0, 240)}"\n\n` +
    'In a production deployment this response comes from the routed model provider; ' +
    'the gateway around it — virtual keys, budgets, rate limits, caching, guardrails, ' +
    'fallback and observability — is fully real and is what this platform demonstrates. ' +
    'Set OPENAI_API_KEY or ANTHROPIC_API_KEY on the server and gpt-*/claude-* models ' +
    'route to the real providers with no code change.';
  return {
    text,
    tokensIn: messagesTokens(messages),
    tokensOut: countTokens(text),
    finishReason: 'stop',
  };
}

/* -------------------------------------------------------- real providers */
async function fetchWithTimeout(url, options) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.providerTimeoutMs);
  try {
    return await fetch(url, { ...options, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function openaiChat(model, messages, params) {
  if (outage.get('openai')) throw providerError('openai', 503, 'Simulated outage: openai is down');
  if (!config.openaiKey) throw providerError('openai', 503, 'OPENAI_API_KEY not configured on server');
  const res = await fetchWithTimeout('https://api.openai.com/v1/chat/completions', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${config.openaiKey}` },
    body: JSON.stringify({ model, messages, temperature: params.temperature, max_tokens: params.max_tokens }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw providerError('openai', res.status, data?.error?.message || `OpenAI HTTP ${res.status}`);
  return {
    text: data.choices?.[0]?.message?.content || '',
    tokensIn: data.usage?.prompt_tokens ?? messagesTokens(messages),
    tokensOut: data.usage?.completion_tokens ?? 0,
    finishReason: data.choices?.[0]?.finish_reason || 'stop',
  };
}

async function anthropicChat(model, messages, params) {
  if (outage.get('anthropic')) throw providerError('anthropic', 503, 'Simulated outage: anthropic is down');
  if (!config.anthropicKey) throw providerError('anthropic', 503, 'ANTHROPIC_API_KEY not configured on server');
  // Anthropic takes system separately and requires max_tokens.
  const system = messages.filter((m) => m.role === 'system').map((m) => contentToText(m.content)).join('\n');
  const turns = messages
    .filter((m) => m.role !== 'system')
    .map((m) => ({ role: m.role === 'assistant' ? 'assistant' : 'user', content: contentToText(m.content) }));
  const res = await fetchWithTimeout('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': config.anthropicKey,
      'anthropic-version': '2023-06-01',
    },
    body: JSON.stringify({
      model: 'claude-3-5-sonnet-20241022',
      system: system || undefined,
      messages: turns.length ? turns : [{ role: 'user', content: '' }],
      max_tokens: params.max_tokens || 512,
      temperature: params.temperature,
    }),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw providerError('anthropic', res.status, data?.error?.message || `Anthropic HTTP ${res.status}`);
  const text = (data.content || []).filter((b) => b.type === 'text').map((b) => b.text).join('');
  return {
    text,
    tokensIn: data.usage?.input_tokens ?? messagesTokens(messages),
    tokensOut: data.usage?.output_tokens ?? countTokens(text),
    finishReason: data.stop_reason || 'stop',
  };
}

async function callChatProvider(provider, model, messages, params) {
  if (provider === 'sim-primary' || provider === 'sim-secondary') {
    return simulatedChat(provider, model, messages);
  }
  if (provider === 'openai') return openaiChat(model, messages, params);
  if (provider === 'anthropic') return anthropicChat(model, messages, params);
  throw providerError(provider, 500, `Unknown provider ${provider}`);
}

function providerError(provider, status, message) {
  const err = new Error(message);
  err.provider = provider;
  err.status = status;
  return err;
}

/**
 * Route a chat request through the provider list with retry + fallback +
 * circuit breaker. Returns { result, provider, retries, fallback, attempts }.
 * Throws only if every provider fails.
 */
async function routeChat(providers, model, messages, params) {
  let retries = 0;
  const attempts = [];
  let lastError = null;

  for (let i = 0; i < providers.length; i++) {
    const provider = providers[i];
    if (circuitOpen(provider)) {
      attempts.push({ provider, outcome: 'circuit-open' });
      continue;
    }
    for (let attempt = 0; attempt <= config.retryMax; attempt++) {
      try {
        const result = await callChatProvider(provider, model, messages, params);
        recordSuccess(provider);
        attempts.push({ provider, outcome: 'success', attempt });
        return { result, provider, retries, fallback: i > 0, attempts };
      } catch (err) {
        lastError = err;
        recordFailure(provider);
        attempts.push({ provider, outcome: 'error', attempt, error: err.message });
        if (attempt < config.retryMax) {
          retries += 1;
          const backoff = config.retryBaseMs * 2 ** attempt + Math.random() * 50;
          await sleep(backoff);
        }
      }
    }
    // Provider exhausted its retries -> fall through to next provider.
  }
  const err = new Error(`All providers failed. Last error: ${lastError?.message || 'none available'}`);
  err.attempts = attempts;
  err.retries = retries;
  throw err;
}

/** Embeddings: real OpenAI when configured, deterministic local otherwise. */
async function routeEmbeddings(providers, model, inputs) {
  let lastError = null;
  for (let i = 0; i < providers.length; i++) {
    const provider = providers[i];
    try {
      if (provider === 'openai') {
        if (outage.get('openai')) throw providerError('openai', 503, 'Simulated outage: openai is down');
        if (!config.openaiKey) throw providerError('openai', 503, 'OPENAI_API_KEY not configured on server');
        const res = await fetchWithTimeout('https://api.openai.com/v1/embeddings', {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${config.openaiKey}` },
          body: JSON.stringify({ model, input: inputs }),
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw providerError('openai', res.status, data?.error?.message || `OpenAI HTTP ${res.status}`);
        return {
          vectors: data.data.map((d) => d.embedding),
          tokensIn: data.usage?.prompt_tokens ?? inputs.reduce((s, t) => s + countTokens(t), 0),
          provider, fallback: i > 0,
        };
      }
      // local-embed
      if (outage.get('local-embed')) throw providerError('local-embed', 503, 'Simulated outage: local-embed is down');
      return {
        vectors: inputs.map((t) => embed(t)),
        tokensIn: inputs.reduce((s, t) => s + countTokens(t), 0),
        provider, fallback: i > 0,
      };
    } catch (err) {
      lastError = err;
      recordFailure(provider);
    }
  }
  throw lastError || new Error('No embedding provider available');
}

module.exports = { routeChat, routeEmbeddings, setOutage, providerStatus };
