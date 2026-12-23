'use strict';

/**
 * 账号模型权限缓存：来自网关 live `GET /gateway/apis/v1/models`（每账号实际权限集）。
 *
 * 桌面目录/静态清单不等于权限；权限集缓存 6h 刷新，最长保留 7d，过期或未拿到时视为未知
 * （未知不拦请求与模型列表，避免拿旧数据误杀）。
 */

const fs = require('fs');
const path = require('path');
const config = require('./config');
const dumate = require('./dumate');

const FILE_NAME = 'models.allowed.json';
const REFRESH_MS = 6 * 60 * 60 * 1000;
const MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000;
// PR #22 的旧模型名到自动路由的映射：权限按实际路由 id 判断
const MODEL_ALIASES = { 'ernie-4.5-turbo-vl-32k': 'model-text' };

function idsForPermission(modelId) {
  const id = String(modelId);
  const alias = MODEL_ALIASES[id];
  return alias ? [id, alias] : [id];
}

let cache = null;
let refreshing = null;

function filePath() {
  return path.join(config.dataDir(), FILE_NAME);
}

function load() {
  if (cache) return cache;
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath(), 'utf8'));
    cache =
      parsed && typeof parsed === 'object' && parsed.accounts && typeof parsed.accounts === 'object'
        ? parsed
        : { accounts: {} };
  } catch (e) {
    cache = { accounts: {} };
  }
  return cache;
}

function save() {
  const file = filePath();
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify({ version: 1, accounts: load().accounts }), { encoding: 'utf8', mode: 0o600 });
    fs.renameSync(tmp, file);
  } catch (e) {
    // 写盘失败不阻断内存缓存；下次刷新会重试
  }
}

function usableEntry(uid, now = Date.now()) {
  const entry = load().accounts[String(uid)];
  if (!entry || !Array.isArray(entry.ids) || !Number(entry.at)) return null;
  if (now - Number(entry.at) > MAX_AGE_MS) return null;
  return entry;
}

function allowedSet(uid) {
  const entry = usableEntry(uid);
  return entry ? new Set(entry.ids.map(String)) : null;
}

function hasData(uid) {
  return !!usableEntry(uid);
}

/** 权限未知时放行；已知则按清单判断。 */
function allows(uid, modelId) {
  const set = allowedSet(uid);
  if (!set) return true;
  return idsForPermission(modelId).some((id) => set.has(id));
}

function needsRefresh(uid, now = Date.now()) {
  const entry = load().accounts[String(uid)];
  if (!entry || !Array.isArray(entry.ids) || !Number(entry.at)) return true;
  return now - Number(entry.at) >= REFRESH_MS;
}

function dropModel(uid, modelId) {
  const entry = load().accounts[String(uid)];
  if (!entry || !Array.isArray(entry.ids)) return false;
  const ids = idsForPermission(modelId);
  const present = ids.filter((id) => entry.ids.includes(id));
  if (!present.length) return false;
  entry.ids = entry.ids.filter((x) => !present.includes(x));
  save();
  return true;
}

async function refreshAccount(account, opts) {
  if (!account || !Array.isArray(account.cookies) || !account.cookies.length) return false;
  const ids = await dumate.fetchLiveModelIds(account.cookies, { accountId: account.uid, signal: opts && opts.signal });
  load().accounts[String(account.uid)] = { ids: Array.from(new Set(ids)), at: Date.now() };
  save();
  return true;
}

/** 适龄账号逐个刷新（6h 内不重复）；错误只影响该账号缓存，不抛给调用方。 */
function refreshIfNeeded(list, opts) {
  const now = Date.now();
  const targets = (Array.isArray(list) ? list : []).filter(
    (a) =>
      a &&
      a.enabled !== false &&
      a.valid !== 'invalid' &&
      Array.isArray(a.cookies) &&
      a.cookies.length > 0 &&
      needsRefresh(a.uid, now),
  );
  if (!targets.length) return Promise.resolve([]);
  if (refreshing) return refreshing;
  refreshing = (async () => {
    const results = [];
    for (const account of targets) {
      try {
        await refreshAccount(account, opts);
        results.push({ uid: account.uid, ok: true });
      } catch (e) {
        results.push({ uid: account.uid, ok: false, message: String((e && e.message) || e) });
      }
    }
    return results;
  })().finally(() => {
    refreshing = null;
  });
  return refreshing;
}

/**
 * 对外的模型清单：池里所有可用账号都有权限数据时，取并集过滤；
 * 只要有账号权限未知（未刷新/失败），返回完整静态清单（始终只能隐藏确定无权限的）。
 */
function visibleModels(models, accountList) {
  const list = Array.isArray(models) ? models : [];
  const usable = (Array.isArray(accountList) ? accountList : []).filter(
    (a) => a && a.enabled !== false && a.valid !== 'invalid' && Array.isArray(a.cookies) && a.cookies.length > 0,
  );
  if (!usable.length) return list;
  let hasUnknown = false;
  const sets = [];
  for (const a of usable) {
    const set = allowedSet(a.uid);
    if (set) sets.push(set);
    else hasUnknown = true;
  }
  if (hasUnknown || !sets.length) return list;
  return list.filter((m) => sets.some((set) => idsForPermission(m.id).some((id) => set.has(id))));
}

function resetForTests() {
  cache = null;
  refreshing = null;
}

module.exports = {
  REFRESH_MS,
  MAX_AGE_MS,
  allowedSet,
  hasData,
  allows,
  needsRefresh,
  dropModel,
  refreshIfNeeded,
  visibleModels,
  resetForTests,
};
