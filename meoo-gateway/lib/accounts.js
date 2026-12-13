'use strict';

/**
 * 账号持久化。
 *
 * 存到 data://accounts.json —— 插件私有目录，卸载时自动清除，不进宿主备份。
 * 结构与 App 版导出的 JSON 兼容，方便直接把 App 里导出的账号贴进来。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const MAX_BODY = 8 * 1024 * 1024;

// ── data:// 路径解析 ─────────────────────────────────────────
//
// 宿主把插件私有存储映射到某个目录，但 runtime 侧没有 aicode.fs 便捷方法，
// 只能走 host.fs.* 的 RPC。为了不给每次账号读写都加一次往返，
// 这里把 data:// 解析成真实路径后直接用 node 的 fs。
//
// 解析顺序：环境变量（宿主注入）→ 已知默认位置 → 临时目录兜底。

function dataDir() {
  // 宿主注入的插件私有数据目录（~/.aiverse/plugins/data/<id>），卸载时自动清理
  const injected = process.env.AICODE_DATA_DIR;
  if (injected) {
    try {
      fs.mkdirSync(injected, { recursive: true });
      return injected;
    } catch (e) {
      // 落到下面的兜底
    }
  }
  // 宿主未注入（裸 node 调试）时按插件 id 隔离到临时目录
  const fallback = path.join(
    os.tmpdir(),
    'aiverse-plugin-data',
    process.env.AICODE_PLUGIN_ID || 'liulei92.meoo-gateway',
  );
  fs.mkdirSync(fallback, { recursive: true });
  return fallback;
}

let cachedDataDir = null;
function accountsFile() {
  if (!cachedDataDir) cachedDataDir = dataDir();
  return path.join(cachedDataDir, 'accounts.json');
}

// ── 读写 ──────────────────────────────────────────────────────

function listAll() {
  try {
    const raw = fs.readFileSync(accountsFile(), 'utf8');
    if (!raw.trim()) return [];
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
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
    fs.writeFileSync(tmp, JSON.stringify(list, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    log('error', `写账号文件失败：${e.message}`);
  }
}

// ── 账号对象 ──────────────────────────────────────────────────

/**
 * 构造一条账号记录。
 *
 * 字段对齐 App 版 ProviderAccount：providerId / uid / nickname / secret / enabled。
 * secret 是各供应商自己的凭证 JSON 串（cookie、token 的组合）。
 */
function makeAccount(providerId, uid, nickname, secret, extra) {
  const e = extra || {};
  return {
    providerId,
    uid,
    nickname: nickname || '',
    secret,
    enabled: e.enabled !== false,
    // 展示用：区域、积分、最后刷新时间
    region: e.region || '',
    credit: e.credit === undefined ? null : e.credit,
    creditText: e.creditText || '',
    creditAt: e.creditAt || 0,
    checkinAt: e.checkinAt || 0,
    cooldownUntil: 0,
    // 按模型维度冷却：{ 模型id: 解除时间ms }，429/限流只冷该模型而非整号
    modelCooldowns: e.modelCooldowns && typeof e.modelCooldowns === 'object' ? e.modelCooldowns : {},
    valid: e.valid || '',
    checkedAt: e.checkedAt || 0,
    invalidAt: e.invalidAt || 0,
    addedAt: e.addedAt || Date.now(),
  };
}

/** 对外展示用视图：不包含 secret 等敏感字段。 */
function publicView(account) {
  const a = account || {};
  return {
    uid: String(a.uid || ''),
    uidSuffix: String(a.uid || '').slice(-4),
    nickname: a.nickname || String(a.uid || '').slice(-4),
    enabled: a.enabled !== false,
    valid: a.valid || '',
    credit: a.credit,
    creditText: a.creditText || '',
    creditAt: a.creditAt || 0,
    checkinAt: a.checkinAt || 0,
    cooldownUntil: a.cooldownUntil || 0,
    addedAt: a.addedAt || 0,
    checkedAt: a.checkedAt || 0,
    invalidAt: a.invalidAt || 0,
  };
}

/** 把 secret（JSON 串）解析成对象，失败返回 null。 */
function parseSecret(account) {
  if (!account || !account.secret) return null;
  try {
    const obj = JSON.parse(account.secret);
    return obj && typeof obj === 'object' ? obj : null;
  } catch (e) {
    return null;
  }
}

// ── 日志 ──────────────────────────────────────────────────────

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
  MAX_BODY,
  listAll,
  saveAll,
  makeAccount,
  publicView,
  parseSecret,
  setLogSink,
  log,
  accountsFile,
};
