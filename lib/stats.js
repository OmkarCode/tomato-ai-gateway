'use strict';
/**
 * Observability aggregation over the request log: spend by team/model,
 * latency percentiles, error rate, cache hit rate, money saved, budget
 * alerts, and CSV audit export. Computed on demand from the log — at demo
 * scale that is simpler and always consistent; at production scale these
 * become materialised aggregates in a metrics store.
 */
const store = require('./store');
const cache = require('./cache');
const { providerStatus } = require('./providers');

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return sorted[Math.max(0, idx)];
}

function computeStats() {
  const logs = store.allLogs();
  const total = logs.length;
  const errors = logs.filter((l) => l.status >= 400).length;
  const cacheHits = logs.filter((l) => l.cache === 'exact' || l.cache === 'semantic').length;
  const latencies = logs.map((l) => l.latencyMs).sort((a, b) => a - b);
  const totalCost = logs.reduce((s, l) => s + (l.costUsd || 0), 0);
  const moneySaved = logs.reduce((s, l) => s + (l.moneySavedUsd || 0), 0);

  const byTeam = {};
  const byModel = {};
  for (const l of logs) {
    byTeam[l.team] = byTeam[l.team] || { team: l.team, requests: 0, costUsd: 0 };
    byTeam[l.team].requests += 1;
    byTeam[l.team].costUsd += l.costUsd || 0;
    byModel[l.model] = byModel[l.model] || { model: l.model, requests: 0, costUsd: 0 };
    byModel[l.model].requests += 1;
    byModel[l.model].costUsd += l.costUsd || 0;
  }
  const round = (rows) => rows
    .map((r) => ({ ...r, costUsd: store.round6(r.costUsd) }))
    .sort((a, b) => b.costUsd - a.costUsd);

  const keys = store.listKeys();
  return {
    generatedAt: new Date().toISOString(),
    totals: {
      requests: total,
      errors,
      errorRatePercent: total ? Math.round((errors / total) * 1000) / 10 : 0,
      cacheHits,
      cacheHitRatePercent: total ? Math.round((cacheHits / total) * 1000) / 10 : 0,
      totalCostUsd: store.round6(totalCost),
      moneySavedUsd: store.round6(moneySaved),
      cacheEntries: cache.size(),
    },
    latencyMs: {
      p50: percentile(latencies, 50),
      p95: percentile(latencies, 95),
      p99: percentile(latencies, 99),
    },
    spendByTeam: round(Object.values(byTeam)),
    spendByModel: round(Object.values(byModel)),
    budgetAlerts: keys.filter((k) => k.alert).map((k) => ({
      team: k.team, keyId: k.id, alert: k.alert,
      spentUsd: k.spentUsd, budgetUsd: k.budgetUsd, usedPercent: k.budgetUsedPercent,
    })),
    keys,
    providers: providerStatus(),
    recent: store.getLogs(25),
  };
}

function csvEscape(value) {
  const s = String(value ?? '');
  return /[",\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** Audit export: metadata only — prompts and PII are never stored or exported. */
function logsToCsv() {
  const header = ['timestamp', 'request_id', 'team', 'key_id', 'model', 'provider',
    'tokens_in', 'tokens_out', 'latency_ms', 'cost_usd', 'money_saved_usd',
    'cache', 'status', 'fallback', 'retries', 'guardrails', 'seed'];
  const lines = [header.join(',')];
  for (const l of store.allLogs()) {
    lines.push([
      l.timestamp, l.id, l.team, l.keyId, l.model, l.provider,
      l.tokensIn, l.tokensOut, l.latencyMs, l.costUsd, l.moneySavedUsd || 0,
      l.cache, l.status, l.fallback ? 'yes' : 'no', l.retries || 0,
      (l.guardrails || []).map((g) => `${g.type}x${g.count}`).join(';'),
      l.seed ? 'yes' : 'no',
    ].map(csvEscape).join(','));
  }
  return lines.join('\n') + '\n';
}

module.exports = { computeStats, logsToCsv };
