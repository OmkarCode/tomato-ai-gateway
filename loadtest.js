'use strict';
/**
 * Load test — plain Node, no dependencies.
 *
 * Usage:
 *   node server.js &            # terminal 1
 *   node loadtest.js            # terminal 2
 *   BASE_URL=https://your-app.onrender.com CONCURRENCY=50 REQUESTS=500 node loadtest.js
 *
 * It creates its own high-limit team/key via the admin API (so demo rate
 * limits don't distort results), then fires REQUESTS unique prompts (unique
 * so the cache cannot shortcut them — this measures the full pipeline:
 * auth, guardrails, rate limit, budget reservation, provider, logging)
 * with CONCURRENCY requests in flight, and reports throughput, latency
 * percentiles and error rate.
 */
const BASE = process.env.BASE_URL || 'http://127.0.0.1:3000';
const CONCURRENCY = Number(process.env.CONCURRENCY || 50);
const REQUESTS = Number(process.env.REQUESTS || 500);
const ADMIN_KEY = process.env.ADMIN_KEY || 'admin-demo-key-change-me';

function percentile(sorted, p) {
  if (!sorted.length) return 0;
  return sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)];
}

async function main() {
  const teamRes = await fetch(`${BASE}/admin/teams`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'x-admin-key': ADMIN_KEY },
    body: JSON.stringify({ name: 'Load Test Team', budgetUsd: 100000, rpm: 1000000 }),
  });
  if (!teamRes.ok) throw new Error(`Could not create load-test team (HTTP ${teamRes.status}). Is the server running at ${BASE}?`);
  const { key } = await teamRes.json();

  console.log(`Load test: ${REQUESTS} requests, concurrency ${CONCURRENCY}, target ${BASE}`);
  const latencies = [];
  let errors = 0;
  let next = 0;
  const started = Date.now();

  async function worker() {
    while (next < REQUESTS) {
      const i = next++;
      const t0 = Date.now();
      try {
        const res = await fetch(`${BASE}/v1/chat/completions`, {
          method: 'POST',
          headers: { 'content-type': 'application/json', authorization: `Bearer ${key}` },
          body: JSON.stringify({
            model: 'tomato-fast',
            messages: [{ role: 'user', content: `Load test request number ${i} ${Math.random()}` }],
          }),
        });
        await res.text();
        if (!res.ok) errors++;
      } catch {
        errors++;
      }
      latencies.push(Date.now() - t0);
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, worker));
  const elapsedSec = (Date.now() - started) / 1000;
  latencies.sort((a, b) => a - b);
  console.log(`\nResults`);
  console.log(`  requests:      ${REQUESTS} (${errors} errors, ${(errors / REQUESTS * 100).toFixed(1)}% error rate)`);
  console.log(`  duration:      ${elapsedSec.toFixed(2)}s`);
  console.log(`  throughput:    ${(REQUESTS / elapsedSec).toFixed(1)} req/sec`);
  console.log(`  latency p50:   ${percentile(latencies, 50)} ms`);
  console.log(`  latency p95:   ${percentile(latencies, 95)} ms`);
  console.log(`  latency p99:   ${percentile(latencies, 99)} ms`);
}

main().catch((err) => { console.error(err.message); process.exitCode = 1; });
