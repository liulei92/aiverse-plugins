'use strict';
const config = require('./config');
const accounts = require('./accounts');

let roundRobinCursor = 0;
const challengeUntil = new Map();
const challengeProbeAt = new Map();
const lastRequestAt = new Map();
const CHALLENGE_COOLDOWN_MS = 5 * 60 * 1000;
const CHALLENGE_PROBE_INTERVAL_MS = 30 * 1000;
function challengeLeft(uid) { return Math.max(0, (challengeUntil.get(String(uid)) || 0) - Date.now()); }
function noteChallenge(uid, ms = CHALLENGE_COOLDOWN_MS) { const k = String(uid); challengeUntil.set(k, Math.max(challengeUntil.get(k) || 0, Date.now() + ms)); }
function clearChallenge(uid) { challengeUntil.delete(String(uid)); }
function claimChallengeProbe(uid) { const k = String(uid); const now = Date.now(); if (now - (challengeProbeAt.get(k) || 0) < CHALLENGE_PROBE_INTERVAL_MS) return false; challengeProbeAt.set(k, now); return true; }
function lastRequestTime(uid) { return lastRequestAt.get(String(uid)) || 0; }
function markRequestTime(uid) { lastRequestAt.set(String(uid), Date.now()); }

function cooldownUntilOf(account, model) {
  const modelUntil = model && account.modelCooldowns && typeof account.modelCooldowns === 'object'
    ? Number(account.modelCooldowns[model]) || 0 : 0;
  return Math.max(Number(account.networkCooldownUntil) || 0, modelUntil);
}

function eligible(account, model, excluded = new Set(), now = Date.now()) {
  if (!account || excluded.has(String(account.uid))) return false;
  if (account.enabled === false || account.valid === 'invalid') return false;
  if (!account.cookies || !Object.keys(account.cookies).length) return false;
  return cooldownUntilOf(account, model) <= now;
}

function ordered(model, excluded = new Set()) {
  const list = accounts.listAll().filter((account) => eligible(account, model, excluded));
  if (list.length < 2) return list;
  const strategy = config.strategy();
  if (strategy === 'credit') {
    const credit = (account) => {
      if (account.credit === null || account.credit === undefined || account.credit === '') return -1;
      const value = Number(account.credit);
      return Number.isFinite(value) && value >= 0 ? value : -1;
    };
    return list.slice().sort((a, b) => (credit(b) - credit(a)) || ((Number(a.lastUsedAt) || 0) - (Number(b.lastUsedAt) || 0)));
  }
  if (strategy === 'roundrobin') {
    const start = roundRobinCursor % list.length;
    roundRobinCursor = (roundRobinCursor + 1) % list.length;
    return list.slice(start).concat(list.slice(0, start));
  }
  return list;
}

async function markCooldown(uid, { model = '', reason = '', minutes, seconds, network = false } = {}) {
  const suppliedSeconds = Number(seconds);
  const ms = Number.isFinite(suppliedSeconds) && suppliedSeconds > 0
    ? suppliedSeconds * 1000
    : (Number(minutes) || config.rateLimitCooldownMinutes()) * 60 * 1000;
  const until = Date.now() + ms;
  return accounts.update((list) => {
    const account = accounts.find(list, uid);
    if (!account) return false;
    if (model && !network) {
      account.modelCooldowns = account.modelCooldowns && typeof account.modelCooldowns === 'object' ? account.modelCooldowns : {};
      account.modelCooldowns[model] = Math.max(Number(account.modelCooldowns[model]) || 0, until);
    } else {
      account.networkCooldownUntil = Math.max(Number(account.networkCooldownUntil) || 0, until);
    }
    account.cooldownReason = String(reason || '');
    account.cooldownAt = Date.now();
    return true;
  });
}

async function touch(uid, model = '') {
  return accounts.update((list) => {
    const account = accounts.find(list, uid);
    if (!account) return false;
    account.lastUsedAt = Date.now();
    account.networkCooldownUntil = 0;
    account.cooldownReason = '';
    if (model && account.modelCooldowns && typeof account.modelCooldowns === 'object') delete account.modelCooldowns[model];
    return true;
  });
}

function nextCooldownAt(model) {
  const now = Date.now();
  let earliest = 0;
  for (const account of accounts.listAll()) {
    if (account.enabled === false || account.valid === 'invalid' || !account.cookies || !Object.keys(account.cookies).length) continue;
    const until = cooldownUntilOf(account, model);
    if (until > now && (!earliest || until < earliest)) earliest = until;
  }
  return earliest;
}

function resetForTest() { roundRobinCursor = 0; challengeUntil.clear(); challengeProbeAt.clear(); lastRequestAt.clear(); }

module.exports = { ordered, eligible, cooldownUntilOf, nextCooldownAt, markCooldown, touch, resetForTest, challengeLeft, noteChallenge, clearChallenge, claimChallengeProbe, lastRequestTime, markRequestTime };
