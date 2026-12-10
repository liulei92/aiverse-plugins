'use strict';

/**
 * 账号持久化。
 *
 * 存到插件私有目录的 accounts.json，内容是 bce-sessionid / BDUSS 明文，等于账号口令：
 * 文件写 0600，日志与工具返回只出 uid 尾号与昵称，不出 cookie 值。
 */

const fs = require('fs');
const path = require('path');
const config = require('./config');

function accountsFile() {
  return path.join(config.dataDir(), 'accounts.json');
}

function listAll() {
  try {
    const raw = fs.readFileSync(accountsFile(), 'utf8');
    if (!raw.trim()) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((a) => a && a.uid) : [];
  } catch (e) {
    if (e && e.code === 'ENOENT') return [];
    log('warn', `读账号文件失败：${e.message}`);
    return [];
  }
}

function saveAll(list) {
  const file = accountsFile();
  const tmp = file + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    log('error', `写账号文件失败：${e.message}`);
    return false;
  }
}

function find(list, uid) {
  return list.find((a) => String(a.uid) === String(uid)) || null;
}

/** 新建一条账号记录。cookies 只存 name/value，domain 缺省即匹配所有目标域。 */
function makeAccount(info) {
  const i = info || {};
  return {
    uid: String(i.uid || ''),
    name: String(i.name || ''),
    cookies: Array.isArray(i.cookies) ? i.cookies : [],
    enabled: true,
    valid: 'ok',
    checkedAt: Date.now(),
    modelCooldowns: {},
    lastCheckinDate: '',
    checkinAt: 0,
    credit: null,
    creditText: '',
    creditAt: 0,
    addedAt: Date.now(),
    // 会话寿命观察用：入库时间、被标失效的时间
    lastLoginAt: Date.now(),
    invalidAt: 0,
  };
}

/** 展示与工具返回用：只出昵称和 uid 尾号。 */
function publicView(account) {
  const a = account || {};
  return {
    uid: String(a.uid || ''),
    uidSuffix: String(a.uid || '').slice(-4),
    name: a.name || String(a.uid || '').slice(-4),
    enabled: a.enabled !== false,
    valid: a.valid || '',
    credit: a.credit,
    creditText: a.creditText || '',
    creditAt: a.creditAt || 0,
    // 其它产品池（comate 等）与未生效分期：只展示，不进余额与调度
    otherPools: a.otherPools && typeof a.otherPools === 'object' ? a.otherPools : {},
    futurePoints: Number(a.futurePoints) || 0,
    lastCheckinDate: a.lastCheckinDate || '',
    addedAt: a.addedAt || 0,
    lastLoginAt: a.lastLoginAt || 0,
    invalidAt: a.invalidAt || 0,
  };
}

/**
 * 调整账号顺序（就地改数组，顺序就是调度顺序）。
 *
 * direction: top / up / down；已在端点时返回 moved=false 而不是报错。
 */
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

/** 老数据回填：缺 lastLoginAt 用 addedAt，缺 invalidAt 用 checkedAt。返回是否有改动。 */
function backfillTimes(list) {
  let changed = false;
  for (const acc of Array.isArray(list) ? list : []) {
    if (!acc.lastLoginAt && acc.addedAt) {
      acc.lastLoginAt = acc.addedAt;
      changed = true;
    }
    if (acc.valid === 'invalid' && !acc.invalidAt && acc.checkedAt) {
      acc.invalidAt = acc.checkedAt;
      changed = true;
    }
  }
  return changed;
}

let logSink = null;

function setLogSink(sink) {
  logSink = sink;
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
  accountsFile,
  listAll,
  saveAll,
  find,
  makeAccount,
  publicView,
  move,
  markInvalid,
  backfillTimes,
  setLogSink,
  log,
};