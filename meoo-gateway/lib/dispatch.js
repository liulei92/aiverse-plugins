'use strict';

/**
 * 账号调度与冷却。
 *
 * 从 gateway.js 抽出来，职责收敛成「给一个模型，挑一个能用的账号」+「按结果
 * 冷某个号 / 某个模型 / 标失效」。写成独立模块是为了让 gateway 只关心 HTTP。
 *
 * 冷却分两层：
 *   · 账号级 cooldownUntil —— 401/403/5xx/网络错误触发的整体冷却；
 *   · 模型级 modelCooldowns[model] —— 429（限流）通常只针对某个模型，冷整号太重，
 *     按模型冷，别的模型不受影响。
 *
 * 参考 dumate-gateway 的调度设计（同一作者，MIT）。
 */

const registry = require('./registry');
const config = require('./config');

// 统一走 registry 内存池，不直连 accounts.listAll（否则两套数据会互相覆盖）
const listAll = () => registry.listAccounts('meoo');
const save = () => registry.savePool();

const NETWORK_COOLDOWN_MS = 60 * 1000; // 5xx / 网络错误：短冷却
const RATE_LIMIT_MIN_MS = 60 * 1000; // 429 冷却下限
const RATE_LIMIT_MAX_MS = 30 * 60 * 1000; // 429 冷却上限
const MODEL_COOLDOWN_KEYS_CAP = 64; // 单账号模型冷却键上限，防恶意刷模型名撑爆

/** 账号此刻能否参与某模型的调度。 */
function isPickable(account, now, model) {
  if (!account) return false;
  if (account.enabled === false) return false;
  if (account.valid === 'invalid') return false;
  if (account.cooldownUntil && account.cooldownUntil > now) return false;
  if (model) {
    const until = modelCooldownUntil(account, model);
    if (until > now) return false;
  }
  return true;
}

function modelCooldownUntil(account, model) {
  const map = account && account.modelCooldowns;
  if (!map || typeof map !== 'object') return 0;
  if (!Object.prototype.hasOwnProperty.call(map, model)) return 0;
  const v = Number(map[model]);
  return Number.isFinite(v) ? v : 0;
}

/** 该模型下所有可调度账号。 */
function pickable(model) {
  const now = Date.now();
  return listAll().filter((a) => isPickable(a, now, model));
}

/** 按策略挑一个账号：credit 积分最高 / roundrobin 轮转 / order 顺序。 */
let rrCursor = 0;
function pickAccount(excluded, model) {
  const list = pickable(model).filter((a) => !excluded || !excluded.has(a.uid));
  if (list.length === 0) return null;
  const strategy = config.getStrategy('meoo');
  if (strategy === 'credit') {
    return list.slice().sort((a, b) => (Number(b.credit) || 0) - (Number(a.credit) || 0))[0];
  }
  if (strategy === 'roundrobin') {
    rrCursor = (rrCursor + 1) % list.length;
    return list[rrCursor];
  }
  return list[0];
}

/** 账号池里最早的冷却解除时间（毫秒）；都没有冷却返回 0。 */
function nextCooldownAt(list, model) {
  const now = Date.now();
  let earliest = 0;
  for (const a of list) {
    const modelUntil = model ? modelCooldownUntil(a, model) : 0;
    const until = Math.max(modelUntil, Number(a.cooldownUntil) || 0);
    if (until > now && (!earliest || until < earliest)) earliest = until;
  }
  return earliest;
}

/** 429 冷却时长：优先用上游 Retry-After，钳在 1–30 分钟；没给用默认 1 分钟。 */
function rateLimitCooldownMs(retryAfterMs) {
  const fromUpstream = Number(retryAfterMs) || 0;
  if (fromUpstream > 0) return Math.min(RATE_LIMIT_MAX_MS, Math.max(RATE_LIMIT_MIN_MS, fromUpstream));
  return RATE_LIMIT_MIN_MS;
}

/** 账号级冷却（整体断开某号）。 */
function cooldown(uid, ms) {
  const list = listAll();
  const target = list.find((a) => a.uid === uid);
  if (!target) return;
  target.cooldownUntil = Date.now() + (ms || NETWORK_COOLDOWN_MS);
  save();
}

/** 模型级冷却（429 限流只冷这个模型）。 */
function modelCooldown(uid, model, ms) {
  const key = String(model || '').trim();
  if (!key || key.length > 128) return;
  const list = listAll();
  const target = list.find((a) => a.uid === uid);
  if (!target) return;
  if (!target.modelCooldowns || typeof target.modelCooldowns !== 'object' || Array.isArray(target.modelCooldowns)) {
    target.modelCooldowns = {};
  }
  const now = Date.now();
  // 顺手清掉已过期的键，再按上限淘汰最旧
  for (const [k, until] of Object.entries(target.modelCooldowns)) {
    if (!Number.isFinite(Number(until)) || Number(until) <= now) delete target.modelCooldowns[k];
  }
  if (!Object.prototype.hasOwnProperty.call(target.modelCooldowns, key) && Object.keys(target.modelCooldowns).length >= MODEL_COOLDOWN_KEYS_CAP) {
    const oldest = Object.entries(target.modelCooldowns).sort((a, b) => Number(a[1]) - Number(b[1]))[0];
    if (oldest) delete target.modelCooldowns[oldest[0]];
  }
  target.modelCooldowns[key] = now + (ms || RATE_LIMIT_MIN_MS);
  save();
}

/** 标记账号失效（凭证失效，需要重登）。 */
function markInvalid(uid) {
  const list = listAll();
  const target = list.find((a) => a.uid === uid);
  if (!target) return;
  target.valid = 'invalid';
  target.checkedAt = Date.now();
  target.invalidAt = Date.now();
  save();
}

/** 标记账号本次检查正常（清掉失效状态）。 */
function markValid(uid) {
  const list = listAll();
  const target = list.find((a) => a.uid === uid);
  if (!target) return;
  target.valid = 'ok';
  target.checkedAt = Date.now();
  save();
}

module.exports = {
  NETWORK_COOLDOWN_MS,
  RATE_LIMIT_MIN_MS,
  RATE_LIMIT_MAX_MS,
  isPickable,
  modelCooldownUntil,
  pickable,
  pickAccount,
  nextCooldownAt,
  rateLimitCooldownMs,
  cooldown,
  modelCooldown,
  markInvalid,
  markValid,
};
