'use strict';
const accounts = require('./accounts');
const models = require('./models');
const { DoubaoSession } = require('./doubao-work');
const TTL_MS = 5 * 60 * 1000;
let snapshot = null;
let pending = null;
function view() {
  if (!snapshot) snapshot = { catalog: models.BASELINE, source: 'baseline', updatedAt: 0, errors: [] };
  return snapshot;
}
async function refresh({ force = false, fetcher } = {}) {
  if (!force && snapshot && Date.now() - snapshot.checkedAt < TTL_MS) return view();
  if (pending) return pending;
  pending = (async () => {
    const dynamic = [];
    const errors = [];
    const candidates = accounts.listAll().filter((a) => a.enabled !== false && a.valid !== 'invalid' && a.cookies && Object.keys(a.cookies).length);
    for (const account of candidates) {
      try {
        const session = new DoubaoSession(account.cookies, { fetcher });
        const identity = await session.ready();
        if (String(identity.uid) !== String(account.uid)) throw new Error('Cookie 对应的账号 UID 与保存记录不匹配');
        const result = await session.fetchModelCatalog();
        dynamic.push({ catalog: result.catalog, source: result.source, uid: account.uid });
      } catch (error) {
        errors.push({ uidSuffix: String(account.uid).slice(-4), message: String(error.message || error).slice(0, 180) });
      }
    }
    const merged = models.mergeCatalogs(...dynamic.map((x) => x.catalog), models.BASELINE);
    snapshot = {
      catalog: merged,
      source: dynamic.some((x) => x.source === 'live') ? 'live' : dynamic.length ? 'ssr' : 'baseline',
      updatedAt: Date.now(),
      checkedAt: Date.now(),
      accountCount: candidates.length,
      errors,
    };
    return view();
  })().finally(() => { pending = null; });
  return pending;
}
function current() { return view(); }
function resetForTest() { snapshot = null; pending = null; }
module.exports = { TTL_MS, refresh, current, resetForTest };
