'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');
const store = require('./store');
const VERSION = 1;
let cache = null;
let loadError = '';
let loadPromise = null;
let chain = Promise.resolve();
let logSink = null;
function accountsFile() { return path.join(config.dataDir(), 'accounts.json'); }
function clone(value) { return JSON.parse(JSON.stringify(value)); }
function key(uid, ref) { return `c${crypto.createHash('sha256').update(String(uid)).digest('hex').slice(0, 24)}${ref}`; }
function readRaw() { try { return fs.readFileSync(accountsFile(), 'utf8'); } catch (e) { if (e.code === 'ENOENT') return ''; throw e; } }
function writeMetadata(accounts) { const file = accountsFile(), tmp = `${file}.${process.pid}.${crypto.randomBytes(5).toString('hex')}.tmp`; try { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(tmp, JSON.stringify({ version: VERSION, accounts }, null, 2), { encoding: 'utf8', mode: 0o600 }); fs.chmodSync(tmp, 0o600); fs.renameSync(tmp, file); } catch (e) { try { fs.unlinkSync(tmp); } catch {} throw e; } }
function setLogSink(fn) { logSink = fn; }
function log(level, message) { try { logSink && logSink(level, String(message)); } catch {} }
async function hydrate() {
  const raw = readRaw();
  if (!raw.trim()) return [];
  const parsed = JSON.parse(raw);
  if (!parsed || parsed.version !== VERSION || !Array.isArray(parsed.accounts)) throw new Error('豆包姐账号元数据格式损坏');
  const seen = new Set(), list = [];
  for (const meta of parsed.accounts) {
    const uid = String(meta.uid || '').trim();
    if (!uid || seen.has(uid) || !meta.credentialRef) throw new Error('豆包姐账号 UID 或凭据引用无效');
    seen.add(uid);
    const rawCookies = await store.get(key(uid, meta.credentialRef));
    if (!rawCookies) throw new Error(`账号 ${uid.slice(-4)} 的凭据缺失`);
    const cookies = JSON.parse(rawCookies);
    if (!cookies || typeof cookies !== 'object' || Array.isArray(cookies)) throw new Error(`账号 ${uid.slice(-4)} 的 Cookie 格式损坏`);
    list.push({ ...meta, uid, cookies });
  }
  return list;
}
function load() { if (cache) return Promise.resolve(cache); if (!loadPromise) loadPromise = hydrate().then((items) => { cache = items; loadError = ''; return cache; }).catch((e) => { loadError = e.message; throw e; }).finally(() => { loadPromise = null; }); return loadPromise; }
async function warm() { try { store.assertReady(); const list = await load(); return { count: list.length, storageError: '', storageBackend: store.backendKind() }; } catch (e) { return { count: 0, storageError: e.message, storageBackend: store.backendKind() }; } }
function ensureReady() { if (loadError) { const e = new Error(`账号存储错误，拒绝覆盖数据：${loadError}`); e.code = 'STORAGE_ERROR'; throw e; } if (!cache) { const e = new Error('账号存储尚未预热'); e.code = 'STORAGE_NOT_READY'; throw e; } }
function listAll() { return cache ? clone(cache) : []; }
function find(list, uid) { return list.find((a) => String(a.uid) === String(uid)) || null; }
function publicView(a) { return { uid: String(a.uid), uidSuffix: String(a.uid).slice(-4), name: a.name || String(a.uid).slice(-4), enabled: a.enabled !== false, valid: a.valid || 'ok', lastLoginAt: a.lastLoginAt || 0, invalidAt: a.invalidAt || 0, lastUsedAt: a.lastUsedAt || 0, credit: a.credit == null ? null : Number(a.credit), creditAt: a.creditAt || 0, creditText: a.creditText || '', networkCooldownUntil: a.networkCooldownUntil || 0, cooldownReason: a.cooldownReason || '', modelCooldowns: a.modelCooldowns && typeof a.modelCooldowns === 'object' ? clone(a.modelCooldowns) : {} }; }
async function persist(draft) {
  ensureReady();
  const seen = new Set(); for (const a of draft) { const uid = String(a.uid || '').trim(); if (!uid || seen.has(uid)) throw new Error('账号 UID 缺失或重复'); seen.add(uid); }
  const old = new Map(cache.map((a) => [String(a.uid), a]));
  const next = [], created = [], retired = [];
  try {
    for (const source of draft) {
      const a = clone(source), uid = String(a.uid), prior = old.get(uid), cookies = a.cookies || {};
      const unchanged = prior && JSON.stringify(prior.cookies) === JSON.stringify(cookies);
      if (unchanged) a.credentialRef = prior.credentialRef;
      else {
        const ref = crypto.randomBytes(16).toString('hex'), secretKey = key(uid, ref), text = JSON.stringify(cookies);
        created.push(secretKey); await store.set(secretKey, text);
        if (await store.get(secretKey) !== text) throw new Error(`账号 ${uid.slice(-4)} 凭据读回核验失败`);
        a.credentialRef = ref;
        if (prior && prior.credentialRef) retired.push(key(uid, prior.credentialRef));
      }
      delete a.cookies; next.push(a);
    }
    for (const prior of cache) if (!seen.has(String(prior.uid)) && prior.credentialRef) retired.push(key(prior.uid, prior.credentialRef));
    writeMetadata(next);
  } catch (e) {
    for (const secretKey of created) try { await store.remove(secretKey); } catch (cleanup) { log('error', `清理未提交凭据失败：${cleanup.message}`); }
    throw e;
  }
  cache = draft.map((a, i) => ({ ...clone(a), credentialRef: next[i].credentialRef }));
  loadError = '';
  for (const secretKey of new Set(retired)) try { await store.remove(secretKey); } catch (e) { log('error', `账号元数据已提交但旧凭据清理失败：${e.message}`); }
}
function update(mutator) { const run = chain.catch(() => {}).then(async () => { ensureReady(); const draft = clone(cache); const result = await mutator(draft); await persist(draft); return result; }); chain = run.catch(() => {}); return run; }
function makeAccount({ uid, name, cookies }) { return { uid: String(uid), name: String(name || ''), cookies: clone(cookies), enabled: true, valid: 'ok', addedAt: Date.now(), lastLoginAt: Date.now(), invalidAt: 0, lastUsedAt: 0, credit: null, creditAt: 0, networkCooldownUntil: 0, modelCooldowns: {} }; }
function markInvalid(uid) { return update((list) => { const a = find(list, uid); if (!a) return false; a.valid = 'invalid'; a.invalidAt = Date.now(); return true; }); }
function move(list, uid, direction) { const index = list.findIndex((a) => String(a.uid) === String(uid)); if (index < 0) return { ok: false, reason: 'not_found' }; let target = index; if (direction === 'top') target = 0; else if (direction === 'up') target = Math.max(0, index - 1); else if (direction === 'down') target = Math.min(list.length - 1, index + 1); else return { ok: false, reason: 'bad_direction' }; if (target === index) return { ok: true, moved: false }; const [item] = list.splice(index, 1); list.splice(target, 0, item); return { ok: true, moved: true }; }
module.exports = { VERSION, accountsFile, warm, load, listAll, find, publicView, update, makeAccount, markInvalid, move, setLogSink, log, storageError: () => loadError, storageBackend: () => store.backendKind(), _resetForTest: () => { cache = null; loadError = ''; loadPromise = null; chain = Promise.resolve(); } };
