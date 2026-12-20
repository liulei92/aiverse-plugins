'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const store = require('./store');

const MAX_ACCOUNTS = 100;
const FILE_VERSION = 2;
// 1.0.24 的积分快照估算字段，1.0.27 已移除；读入时删除，下次落盘自然清掉
const SNAPSHOT_FIELDS = ['consumed', 'consumedSince', 'lastCredit', 'packCount', 'lastPackSignature', 'lastExpiringAt', 'lastExpiringPoints'];
let cache = null;
let loadError = '';
let loadPromise = null;
let writeChain = Promise.resolve();
let logSink = null;

function accountsFile() {
  return path.join(config.dataDir(), 'accounts.json');
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

function find(list, uid) {
  return list.find((a) => String(a.uid) === String(uid)) || null;
}

function normalizeList(value) {
  if (!Array.isArray(value)) throw new Error('账号文件格式损坏：预期账号数组');
  const seen = new Set();
  for (const account of value) {
    const uid = account && typeof account === 'object' && !Array.isArray(account) ? String(account.uid || '').trim() : '';
    if (!uid || seen.has(uid)) throw new Error('账号文件格式损坏：账号标识缺失或重复');
    seen.add(uid);
  }
  return value;
}

function stripSnapshotFields(account) {
  if (account && typeof account === 'object') {
    for (const key of SNAPSHOT_FIELDS) delete account[key];
  }
  return account;
}

function secretKey(uid, version) {
  const digest = crypto.createHash('sha256').update(String(uid)).digest('hex').slice(0, 24);
  return `a${digest}${version}`;
}

function writeMetadata(metadata) {
  const file = accountsFile();
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(metadata, null, 2), { encoding: 'utf8', mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, file);
  } catch (error) {
    try { fs.unlinkSync(tmp); } catch (ignored) {}
    throw error;
  }
}

function readFile() {
  try {
    return fs.readFileSync(accountsFile(), 'utf8');
  } catch (error) {
    if (error && error.code === 'ENOENT') return '';
    throw error;
  }
}

async function migrateLegacy(parsed) {
  const legacy = normalizeList(parsed);
  const migrated = [];
  const createdKeys = [];
  try {
    for (const account of legacy) {
      const cookies = Array.isArray(account.cookies) ? clone(account.cookies) : [];
      const version = crypto.randomBytes(16).toString('hex');
      const key = secretKey(account.uid, version);
      const text = JSON.stringify(cookies);
      createdKeys.push(key);
      await store.set(key, text);
      const verified = await store.get(key);
      if (verified !== text) throw new Error(`账号 ${String(account.uid).slice(-4)} 凭据读回核验失败`);
      const metadata = Object.assign({}, stripSnapshotFields(account), { credentialRef: version });
      delete metadata.cookies;
      migrated.push(metadata);
    }
    writeMetadata({ version: FILE_VERSION, accounts: migrated });
  } catch (error) {
    for (const key of createdKeys) {
      try { await store.remove(key); } catch (cleanupError) { log('warn', `清理未完成迁移的凭据失败：${cleanupError.message}`); }
    }
    throw error;
  }
  cache = legacy.map((account, index) => Object.assign({}, stripSnapshotFields(account), { credentialRef: migrated[index].credentialRef }));
  loadError = '';
}

async function loadOnce() {
  if (cache) return cache;
  try {
    const raw = readFile();
    if (!raw.trim()) {
      cache = [];
      loadError = '';
      return cache;
    }
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      await migrateLegacy(parsed);
      return cache;
    }
    if (!parsed || parsed.version !== FILE_VERSION || !Array.isArray(parsed.accounts)) {
      throw new Error('账号文件格式损坏或版本不受支持');
    }
    const metadata = normalizeList(parsed.accounts);
    const hydrated = [];
    for (const account of metadata) {
      if (!account.credentialRef) throw new Error(`账号 ${String(account.uid).slice(-4)} 缺少凭据引用`);
      const rawCookies = await store.get(secretKey(account.uid, account.credentialRef));
      if (!rawCookies) throw new Error(`账号 ${String(account.uid).slice(-4)} 的凭据缺失`);
      const cookies = JSON.parse(rawCookies);
      if (!Array.isArray(cookies)) throw new Error(`账号 ${String(account.uid).slice(-4)} 的凭据格式损坏`);
      hydrated.push(Object.assign({}, stripSnapshotFields(account), { cookies }));
    }
    cache = hydrated;
    loadError = '';
    return cache;
  } catch (error) {
    const failure = error instanceof SyntaxError ? new Error('账号文件或加密凭据格式损坏，原数据保持不变') : error;
    loadError = String((failure && failure.message) || failure);
    throw failure;
  }
}

function load() {
  if (cache) return Promise.resolve(cache);
  if (!loadPromise) {
    loadPromise = loadOnce().finally(() => { loadPromise = null; });
  }
  return loadPromise;
}

async function warm() {
  try {
    store.assertReady();
    await load();
    return { count: cache.length, storageError: '', storageBackend: store.backendKind() };
  } catch (error) {
    loadError = String((error && error.message) || error);
    return { count: 0, storageError: loadError, storageBackend: store.backendKind() };
  }
}

function listAll() {
  return cache ? clone(cache) : [];
}

function storageError() {
  return loadError;
}

function reportStorageError(error) {
  loadError = String((error && error.message) || error || '账号存储错误');
}

function storageBackend() {
  return store.backendKind();
}

function ensureReady() {
  if (loadError) {
    const error = new Error(`账号存储错误，拒绝服务或覆盖数据：${loadError}`);
    error.code = 'STORAGE_ERROR';
    throw error;
  }
  if (!cache) {
    const error = new Error('账号存储尚未预热');
    error.code = 'STORAGE_NOT_READY';
    throw error;
  }
}

function ensureUnique(draft) {
  const seen = new Set();
  for (const account of draft) {
    const uid = String(account.uid || '');
    if (!uid || seen.has(uid)) throw new Error('账号列表无效：uid 缺失或重复');
    seen.add(uid);
  }
}

async function persist(draft) {
  ensureUnique(draft);
  const oldByUid = new Map(cache.map((account) => [String(account.uid), account]));
  const currentUids = new Set(oldByUid.keys());
  const nextUids = new Set(draft.map((account) => String(account.uid)));
  const added = Array.from(nextUids).filter((uid) => !currentUids.has(uid)).length;
  if (added > 0 && (cache.length >= MAX_ACCOUNTS || draft.length > MAX_ACCOUNTS)) {
    const error = new Error(`账号容量上限为 ${MAX_ACCOUNTS} 个，当前操作不会新增账号`);
    error.code = 'TOO_MANY';
    throw error;
  }
  const next = clone(draft);
  const createdKeys = [];
  const removedRefs = [];
  try {
    for (let index = 0; index < next.length; index += 1) {
      const account = next[index];
      const prior = oldByUid.get(String(account.uid));
      const cookies = Array.isArray(account.cookies) ? clone(account.cookies) : [];
      const unchanged = prior && JSON.stringify(prior.cookies || []) === JSON.stringify(cookies);
      if (unchanged && prior.credentialRef) {
        account.credentialRef = prior.credentialRef;
      } else {
        const version = crypto.randomBytes(16).toString('hex');
        const key = secretKey(account.uid, version);
        const text = JSON.stringify(cookies);
        createdKeys.push(key);
        await store.set(key, text);
        const verified = await store.get(key);
        if (verified !== text) throw new Error(`账号 ${String(account.uid).slice(-4)} 凭据读回核验失败`);
        account.credentialRef = version;
        if (prior && prior.credentialRef) removedRefs.push(secretKey(prior.uid, prior.credentialRef));
      }
      delete account.cookies;
    }
    for (const prior of cache) {
      if (!next.some((account) => String(account.uid) === String(prior.uid)) && prior.credentialRef) {
        removedRefs.push(secretKey(prior.uid, prior.credentialRef));
      }
    }
    writeMetadata({ version: FILE_VERSION, accounts: next });
  } catch (error) {
    for (const key of createdKeys) {
      try { await store.remove(key); } catch (cleanupError) { log('warn', `清理未提交凭据失败：${cleanupError.message}`); }
    }
    throw error;
  }
  const committed = draft.map((account, index) => Object.assign({}, clone(account), { credentialRef: next[index].credentialRef }));
  cache = committed;
  loadError = '';
  for (const key of new Set(removedRefs)) {
    try { await store.remove(key); } catch (error) { log('error', `账号元数据已提交但旧凭据清理失败：${error.message}`); }
  }
}

function update(mutator) {
  const run = writeChain.catch(() => {}).then(async () => {
    ensureReady();
    const draft = clone(cache);
    const result = await mutator(draft);
    await persist(draft);
    return result;
  });
  writeChain = run.catch(() => {});
  return run;
}

function saveAll(list) {
  const snapshot = normalizeList(clone(list));
  return update((draft) => {
    draft.splice(0, draft.length, ...snapshot);
    return true;
  });
}

function makeAccount(info) {
  const value = info || {};
  return {
    uid: String(value.uid || ''),
    name: String(value.name || ''),
    cookies: Array.isArray(value.cookies) ? clone(value.cookies) : [],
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
    lastLoginAt: Date.now(),
    invalidAt: 0,
  };
}

function publicView(account) {
  const value = account || {};
  return {
    uid: String(value.uid || ''),
    uidSuffix: String(value.uid || '').slice(-4),
    name: value.name || String(value.uid || '').slice(-4),
    enabled: value.enabled !== false,
    valid: value.valid || '',
    credit: value.credit,
    creditText: value.creditText || '',
    creditAt: value.creditAt || 0,
    otherPools: value.otherPools && typeof value.otherPools === 'object' ? value.otherPools : {},
    futurePoints: Number(value.futurePoints) || 0,
    lastCheckinDate: value.lastCheckinDate || '',
    addedAt: value.addedAt || 0,
    lastLoginAt: value.lastLoginAt || 0,
    invalidAt: value.invalidAt || 0,
  };
}

function move(list, uid, direction) {
  const items = Array.isArray(list) ? list : [];
  const index = items.findIndex((account) => String(account.uid) === String(uid));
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

function markInvalid(list, uid, when) {
  const target = find(list, uid);
  if (!target) return false;
  target.valid = 'invalid';
  target.checkedAt = when || Date.now();
  target.invalidAt = target.checkedAt;
  return true;
}

function backfillTimes(list) {
  let changed = false;
  for (const account of Array.isArray(list) ? list : []) {
    if (!account.lastLoginAt && account.addedAt) {
      account.lastLoginAt = account.addedAt;
      changed = true;
    }
    if (account.valid === 'invalid' && !account.invalidAt && account.checkedAt) {
      account.invalidAt = account.checkedAt;
      changed = true;
    }
  }
  return changed;
}

function setLogSink(sink) { logSink = sink; }

function log(level, message) {
  if (logSink) {
    try { logSink(level, message); return; } catch (ignored) {}
  }
  try { process.stderr.write(`[${level}] ${message}\n`); } catch (ignored) {}
}

module.exports = {
  MAX_ACCOUNTS,
  accountsFile,
  listAll,
  warm,
  storageError,
  reportStorageError,
  storageBackend,
  update,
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
