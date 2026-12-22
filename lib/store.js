'use strict';
/**
 * In-memory store: teams, virtual keys, spend/rate counters and request logs.
 *
 * Concurrency model (important, and asked about in the brief):
 * Node runs JavaScript on a single thread, so any synchronous block of code
 * is atomic with respect to other requests — no other request can interleave
 * in the middle of it. Every counter mutation below (rate-limit check +
 * increment, budget reserve, budget settle) happens inside one synchronous
 * function with NO `await` between the check and the write. That gives the
 * same guarantee Redis INCR / a SQL transaction would: two concurrent
 * requests can never both pass a check that only one of them should pass.
 *
 * Budget uses a reservation pattern, like a card pre-authorisation:
 *   reserve(estimate) -> provider call (async) -> settle(actual)
 * The estimate is held against the budget while the provider call is in
 * flight, so 100 concurrent requests cannot collectively overspend a cap
 * that each one individually appeared to fit under.
 *
 * Scaling note: this module is the seam. In production the same interface
 * would be backed by Redis (counters, rate windows) + Postgres (teams, keys,
 * logs) so multiple gateway instances share state. Nothing outside this file
 * knows the state is in memory.
 */
const crypto = require('node:crypto');
const { config } = require('./config');

const teams = new Map(); // id -> team
const keys = new Map(); // virtual key string -> key record
const logs = []; // newest last, capped ring buffer

let idCounter = 0;
function nextId(prefix) {
  idCounter += 1;
  return `${prefix}_${idCounter.toString(36)}${crypto.randomBytes(3).toString('hex')}`;
}

function createTeam({ name, budgetUsd = 25, rpm = 60, models = null }) {
  const team = { id: nextId('team'), name, createdAt: new Date().toISOString() };
  teams.set(team.id, team);
  const key = createKey({ teamId: team.id, budgetUsd, rpm, models });
  return { team, key };
}

function createKey({ teamId, budgetUsd = 25, rpm = 60, models = null, fixedKey = null, label = '' }) {
  const value = fixedKey || `tomato-${crypto.randomBytes(18).toString('hex')}`;
  const record = {
    id: nextId('key'),
    key: value,
    teamId,
    label,
    budgetUsd, // hard monthly cap
    rpm, // requests-per-minute limit
    models, // allowlist array, or null = all models
    spentUsd: 0, // settled spend this month
    reservedUsd: 0, // in-flight reservations
    requestTimestamps: [], // sliding window for RPM
    createdAt: new Date().toISOString(),
  };
  keys.set(value, record);
  return record;
}

function getKey(value) {
  return keys.get(value) || null;
}

function getTeam(id) {
  return teams.get(id) || null;
}

function listTeams() {
  return [...teams.values()].map((t) => ({
    ...t,
    keys: [...keys.values()].filter((k) => k.teamId === t.id).map(publicKey),
  }));
}

function publicKey(k) {
  return {
    id: k.id,
    teamId: k.teamId,
    team: teams.get(k.teamId)?.name || k.teamId,
    label: k.label,
    // Demo keys are documented publicly on purpose; admin-created keys are
    // shown in full only to the admin who created them (see server routes).
    keyPreview: `${k.key.slice(0, 12)}…`,
    budgetUsd: k.budgetUsd,
    rpm: k.rpm,
    models: k.models,
    spentUsd: round6(k.spentUsd),
    reservedUsd: round6(k.reservedUsd),
    budgetUsedPercent: k.budgetUsd > 0 ? Math.round((k.spentUsd / k.budgetUsd) * 1000) / 10 : 100,
    alert: k.spentUsd >= k.budgetUsd ? '100%' : k.spentUsd >= 0.8 * k.budgetUsd ? '80%' : null,
  };
}

function listKeys() {
  return [...keys.values()].map(publicKey);
}

/**
 * Rate limit: sliding 60s window. Check-and-record is one synchronous step,
 * so concurrent requests cannot slip past the limit together.
 * Returns { ok } or { ok:false, retryAfterSec }.
 */
function checkRateLimit(keyRecord, now = Date.now()) {
  const windowStart = now - 60000;
  keyRecord.requestTimestamps = keyRecord.requestTimestamps.filter((t) => t > windowStart);
  if (keyRecord.requestTimestamps.length >= keyRecord.rpm) {
    const oldest = keyRecord.requestTimestamps[0];
    return { ok: false, retryAfterSec: Math.max(1, Math.ceil((oldest + 60000 - now) / 1000)) };
  }
  keyRecord.requestTimestamps.push(now);
  return { ok: true, remaining: keyRecord.rpm - keyRecord.requestTimestamps.length };
}

/**
 * Budget reservation. Synchronous check-and-hold: if settled + reserved +
 * this estimate would exceed the cap, the request is rejected BEFORE any
 * provider call. Returns true if reserved.
 */
function reserveBudget(keyRecord, estimateUsd) {
  if (keyRecord.spentUsd + keyRecord.reservedUsd + estimateUsd > keyRecord.budgetUsd) {
    return false;
  }
  keyRecord.reservedUsd += estimateUsd;
  return true;
}

/** Settle a reservation with the actual cost (0 for cache hits / errors). */
function settleBudget(keyRecord, estimateUsd, actualUsd) {
  keyRecord.reservedUsd = Math.max(0, keyRecord.reservedUsd - estimateUsd);
  keyRecord.spentUsd += actualUsd;
}

function budgetState(keyRecord) {
  const percent = keyRecord.budgetUsd > 0
    ? Math.round((keyRecord.spentUsd / keyRecord.budgetUsd) * 1000) / 10
    : 100;
  return {
    spentUsd: round6(keyRecord.spentUsd),
    budgetUsd: keyRecord.budgetUsd,
    usedPercent: percent,
    alert: percent >= 100 ? '100%' : percent >= 80 ? '80%' : null,
  };
}

function addLog(entry) {
  logs.push({ id: nextId('req'), timestamp: new Date().toISOString(), ...entry });
  if (logs.length > config.maxLogs) logs.splice(0, logs.length - config.maxLogs);
}

function getLogs(limit = 100) {
  return logs.slice(-limit).reverse();
}

function allLogs() {
  return logs;
}

function round6(n) {
  return Math.round(n * 1e6) / 1e6;
}

/* ------------------------------------------------------------------ seed */
/**
 * Demo seed so the dashboard is alive on first load. Historical requests are
 * clearly flagged `seed: true` in logs/CSV and labelled in the UI. Demo keys
 * are public by design (documented in README + dashboard) so reviewers can
 * test auth, budgets and rate limits without any login.
 */
function seed() {
  const alpha = createTeam({ name: 'Team Alpha — Search', budgetUsd: 25, rpm: 60 });
  // Replace generated key with the documented demo key.
  keys.delete(alpha.key.key);
  const alphaKey = createKey({
    teamId: alpha.team.id, budgetUsd: 25, rpm: 60,
    models: ['tomato-fast', 'tomato-smart', 'tomato-auto', 'tomato-embed', 'gpt-4o-mini', 'claude-3-5-sonnet', 'text-embedding-3-small'],
    fixedKey: 'tomato-demo-key-alpha', label: 'demo',
  });

  const beta = createTeam({ name: 'Team Beta — Support', budgetUsd: 10, rpm: 30 });
  keys.delete(beta.key.key);
  const betaKey = createKey({
    teamId: beta.team.id, budgetUsd: 10, rpm: 30,
    models: ['tomato-fast', 'tomato-auto', 'tomato-embed'],
    fixedKey: 'tomato-demo-key-beta', label: 'demo (fast models only)',
  });

  const gamma = createTeam({ name: 'Team Gamma — Experiments', budgetUsd: 0.0001, rpm: 60 });
  keys.delete(gamma.key.key);
  const gammaKey = createKey({
    teamId: gamma.team.id, budgetUsd: 0.0001, rpm: 60,
    fixedKey: 'tomato-demo-key-tiny-budget', label: 'demo (budget already exhausted)',
  });
  gammaKey.spentUsd = gammaKey.budgetUsd; // seed: this team already burned its cap

  const delta = createTeam({ name: 'Team Delta — Mobile', budgetUsd: 25, rpm: 3 });
  keys.delete(delta.key.key);
  createKey({
    teamId: delta.team.id, budgetUsd: 25, rpm: 3,
    fixedKey: 'tomato-demo-key-ratelimit', label: 'demo (3 requests/minute)',
  });

  // Simulated history for the last ~6 hours (deterministic-ish spread).
  const models = ['tomato-fast', 'tomato-fast', 'tomato-smart', 'tomato-auto', 'tomato-embed'];
  const providers = { 'tomato-fast': 'sim-primary', 'tomato-smart': 'sim-secondary', 'tomato-auto': 'sim-primary', 'tomato-embed': 'local-embed' };
  let rngState = 42;
  const rand = () => { rngState = (rngState * 1103515245 + 12345) % 2147483648; return rngState / 2147483648; };
  const now = Date.now();
  for (let i = 0; i < 140; i++) {
    const keyRecord = rand() < 0.65 ? alphaKey : betaKey;
    const model = models[Math.floor(rand() * models.length)];
    const cacheHit = rand() < 0.22;
    const isError = rand() < 0.04;
    const tokensIn = 40 + Math.floor(rand() * 400);
    const tokensOut = model === 'tomato-embed' ? 0 : 60 + Math.floor(rand() * 500);
    const { costUsd } = require('./config');
    const cost = cacheHit || isError ? 0 : costUsd(model, tokensIn, tokensOut);
    const saved = cacheHit ? costUsd(model, tokensIn, tokensOut) : 0;
    keyRecord.spentUsd += cost;
    logs.push({
      id: nextId('req'),
      timestamp: new Date(now - Math.floor(rand() * 6 * 3600 * 1000)).toISOString(),
      seed: true,
      team: teams.get(keyRecord.teamId).name,
      teamId: keyRecord.teamId,
      keyId: keyRecord.id,
      model,
      provider: providers[model],
      tokensIn, tokensOut,
      latencyMs: Math.round(35 + rand() * (model === 'tomato-smart' ? 900 : 350)),
      costUsd: round6(cost),
      moneySavedUsd: round6(saved),
      cache: cacheHit ? (rand() < 0.5 ? 'exact' : 'semantic') : 'miss',
      status: isError ? 502 : 200,
      guardrails: [],
      fallback: rand() < 0.03,
      retries: 0,
    });
  }
  logs.sort((a, b) => a.timestamp.localeCompare(b.timestamp));
}

module.exports = {
  createTeam, createKey, getKey, getTeam, listTeams, listKeys, publicKey,
  checkRateLimit, reserveBudget, settleBudget, budgetState,
  addLog, getLogs, allLogs, seed, round6,
};
