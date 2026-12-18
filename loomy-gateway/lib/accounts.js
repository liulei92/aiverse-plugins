'use strict';

/**
 * 账号池持久化。
 *
 * 整池 JSON 存 `host.secrets` 的 `accounts` 键（加密落盘，卸载即清除）；
 * 进程内缓存一份，避免每次请求都解一次 Keystore。写入串行化，登录
 * 同时落库不会互相覆盖。
 *
 * session 只在存储里；对页面、工具、日志、网关响应一律只出掩码与尾号。
 */

const store = require('./store');

const ACCOUNTS_KEY = 'accounts';
// 64 KiB 单值上限下每账号约 350 字节，留出余量后把软上限压到 100
const MAX_ACCOUNTS = 100;

function maskPhoneLocal(phone) {
  const text = String(phone || '');
  if (text.length !== 11) return text;
  return `${text.slice(0, 3)}****${text.slice(-4)}`;
}

let cache = null;
let writeChain = Promise.resolve();
let loadError = '';

function normalizeList(parsed) {
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((a) => a && String(a.uid || '').trim());
}

/** 读整池；首次成功后一直走内存。读失败标 loadError，不把账号池当空池清掉。 */
async function listAll() {
  if (cache) return cache.map((a) => Object.assign({}, a));
  try {
    const raw = await store.get(ACCOUNTS_KEY);
    loadError = '';
    if (!raw || !raw.trim()) {
      cache = [];
      return [];
    }
    cache = normalizeList(JSON.parse(raw));
    return cache.map((a) => Object.assign({}, a));
  } catch (e) {
    loadError = String((e && e.message) || e);
    return [];
  }
}

/** 同步读内存快照：调度这类高频路径用，启动预热后才有内容。 */
function listAllCache() {
  return cache ? cache.map((a) => Object.assign({}, a)) : [];
}

/** 启动时预热一次，后续请求不再等解密。 */
async function warm() {
  await listAll();
  return { count: cache ? cache.length : 0, loadError };
}

function storageError() {
  return loadError;
}

function invalidateCache() {
  cache = null;
  loadError = '';
}

/** 串行落库；线上状态修改使用 update，避免旧快照覆盖并发变更。 */
function cloneAccounts(list) {
  return normalizeList(list).map((a) => JSON.parse(JSON.stringify(a)));
}

function persistSnapshot(snapshot) {
  return store.set(ACCOUNTS_KEY, JSON.stringify(snapshot));
}

function saveAll(list) {
  const snapshot = cloneAccounts(list);
  const run = writeChain.catch(() => {}).then(async () => {
    try {
      await persistSnapshot(snapshot);
      cache = snapshot;
      loadError = '';
    } catch (e) {
      if (e && e.code === 'TOO_LARGE') {
        const err = new Error(`账号过多，无法保存（上限 ${MAX_ACCOUNTS} 个）`);
        err.code = 'TOO_MANY';
        throw err;
      }
      throw e;
    }
  });
  writeChain = run.catch(() => {});
  return run;
}

/** 在串行事务里读取最新内存快照、应用修改、写入并提交缓存。 */
function update(mutator) {
  const run = writeChain.catch(() => {}).then(async () => {
    if (!cache) await listAll();
    if (!cache && loadError) throw new Error(`账号池读取失败，拒绝覆盖原数据：${loadError}`);
    const draft = cloneAccounts(cache || []);
    const result = await mutator(draft);
    try {
      await persistSnapshot(draft);
    } catch (e) {
      if (e && e.code === 'TOO_LARGE') {
        const err = new Error(`账号过多，无法保存（上限 ${MAX_ACCOUNTS} 个）`);
        err.code = 'TOO_MANY';
        throw err;
      }
      throw e;
    }
    cache = draft;
    loadError = '';
    return result;
  });
  writeChain = run.catch(() => {});
  return run;
}

function find(list, uid) {
  return list.find((a) => String(a.uid) === String(uid)) || null;
}

function makeAccount(info) {
  const i = info || {};
  return {
    uid: String(i.uid || ''),
    userId: String(i.userId || ''),
    name: String(i.name || ''),
    // 手机号只随账号池存在 Keystore 加密区，为的是失效后能一键重登；对外一律掩码
    phone: String(i.phone || ''),
    session: String(i.session || ''),
    // 网页会话 loomy_web_session：每日签到用，与网关 session 两套独立凭证
    webSession: String(i.webSession || ''),
    lastCheckinDate: String(i.lastCheckinDate || ''),
    deviceId: String(i.deviceId || ''),
    enabled: true,
    valid: 'ok',
    checkedAt: Date.now(),
    invalidAt: 0,
    signedInAt: Number.isFinite(Number(i.signedInAt)) ? Number(i.signedInAt) : Date.now(),
    addedAt: Date.now(),
    credit: null,
    creditDaily: null,
    creditPermanent: null,
    creditText: '',
    creditAt: 0,
    cooldownUntil: 0,
    modelCooldowns: {},
    reserveCredit: 0,
  };
}

/** 展示与工具返回用：只出掩码名、尾号、积分与状态，不出 session。 */
function publicView(account) {
  const a = account || {};
  const uid = String(a.uid || '');
  return {
    uid,
    uidSuffix: uid.slice(-4),
    userId: a.userId ? String(a.userId).slice(-4) : '',
    name: a.name || ('账号 ' + uid.slice(-4)),
    // 对外只给掩码与「能否一键重登」，不回原文手机号
    phoneMask: a.phone ? maskPhoneLocal(a.phone) : '',
    canRelogin: !!a.phone,
    source: a.phone ? 'sms' : 'paste',
    // 网页会话只出「有没有填」，值不进页面与工具返回
    hasWebSession: !!String(a.webSession || '').trim(),
    lastCheckinDate: String(a.lastCheckinDate || ''),
    enabled: a.enabled !== false,
    valid: a.valid || '',
    credit: a.credit === null || a.credit === undefined ? null : Number(a.credit),
    creditDaily: a.creditDaily === null || a.creditDaily === undefined ? null : Number(a.creditDaily),
    creditPermanent:
      a.creditPermanent === null || a.creditPermanent === undefined ? null : Number(a.creditPermanent),
    creditText: a.creditText || '',
    creditAt: a.creditAt || 0,
    signedInAt: a.signedInAt || 0,
    addedAt: a.addedAt || 0,
    invalidAt: a.invalidAt || 0,
    reserveCredit: Number(a.reserveCredit) || 0,
    modelCooldowns: sanitizeCooldowns(a.modelCooldowns),
  };
}

function sanitizeCooldowns(value) {
  const out = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [key, until] of Object.entries(value)) {
    const at = Number(until);
    if (Number.isFinite(at) && at > Date.now()) out[String(key).slice(0, 128)] = at;
  }
  return out;
}

/** 调整账号顺序（就地改数组，顺序就是「顺序」策略的取号顺序）。 */
function move(list, uid, direction) {
  const items = Array.isArray(list) ? list : [];
  const index = items.findIndex((a) => String(a.uid) === String(uid));
  if (index < 0) return { ok: false, reason: 'not_found' };
  let target = index;
  if (direction === 'top') target = 0;
  else if (direction === 'up') target = Math.max(0, index - 1);
  else if (direction === 'down') target = Math.min(items.length - 1, index + 1);
  else return { ok: false, reason: 'bad_direction' };
  if (target === index) return { ok: true, moved: false };
  const [item] = items.splice(index, 1);
  items.splice(target, 0, item);
  return { ok: true, moved: true };
}

/** 标失效并记时间；返回是否找到该账号。 */
function markInvalid(list, uid, when) {
  const target = find(list, uid);
  if (!target) return false;
  target.valid = 'invalid';
  target.checkedAt = when || Date.now();
  target.invalidAt = target.checkedAt;
  return true;
}

/**
 * 同一 session 或同一 userId 入库时覆盖既有条目，保留启用状态、顺序与积分。
 * 返回 { account, updated }。
 */
function upsert(list, incoming) {
  const items = list;
  const target =
    find(items, incoming.uid) ||
    (incoming.userId ? items.find((a) => String(a.userId) === String(incoming.userId)) : null) ||
    (incoming.session ? items.find((a) => String(a.session) === String(incoming.session)) : null);
  if (target) {
    target.session = incoming.session;
    target.webSession = incoming.webSession || target.webSession;
    target.userId = incoming.userId || target.userId;
    target.deviceId = incoming.deviceId || target.deviceId;
    target.phone = incoming.phone || target.phone;
    target.name = incoming.name || target.name;
    target.signedInAt = Number.isFinite(Number(incoming.signedInAt)) ? Number(incoming.signedInAt) : Date.now();
    target.valid = 'ok';
    target.checkedAt = Date.now();
    target.invalidAt = 0;
    target.cooldownUntil = 0;
    target.modelCooldowns = {};
    return { account: target, updated: true };
  }
  const account = makeAccount(incoming);
  items.push(account);
  return { account, updated: false };
}

let logSink = null;

function setLogSink(sink) {
  logSink = typeof sink === 'function' ? sink : null;
}

function log(level, message) {
  if (logSink) {
    try {
      logSink(level, message);
      return;
    } catch (e) {
      // 落到 stderr
    }
  }
  try {
    process.stderr.write(`[${level}] ${message}\n`);
  } catch (e) {
    // 忽略
  }
}

module.exports = {
  ACCOUNTS_KEY,
  MAX_ACCOUNTS,
  listAll,
  listAllCache,
  warm,
  storageError,
  invalidateCache,
  saveAll,
  update,
  find,
  makeAccount,
  publicView,
  move,
  markInvalid,
  upsert,
  sanitizeCooldowns,
  setLogSink,
  log,
};