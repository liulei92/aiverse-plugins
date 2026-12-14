'use strict';

/**
 * 插件配置持久化。
 *
 * 存到宿主注入的插件私有目录（~/.aiverse/plugins/data/<id>），卸载时自动清除。
 * 与账号文件分开放：账号是凭证，配置是偏好，能单独重置。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PLUGIN_ID = 'liulei92.dumate-gateway';

const DEFAULTS = {
  port: 8937,
  // false=只监听回环（127.0.0.1）；true=监听 0.0.0.0，同一局域网可访问
  lan: false,
  // 宿主提供商必须填一个非空 Key，否则连 /v1/models 都拉不出来；首次启动自动生成一个
  apiKeys: [],
  autoStart: true,
  autoCheckin: true,
  // credit=积分最高优先（个人积分制对症，默认）/ roundrobin=轮转 / order=按添加顺序
  strategy: 'credit',
  rateLimitCooldownMinutes: 10,
  firstByteTimeoutSeconds: 300,
};

const STRATEGIES = ['credit', 'roundrobin', 'order'];
const FIRST_BYTE_MAX_SECONDS = 900;

let cachedDir = null;

function dataDir() {
  if (cachedDir) return cachedDir;
  const injected = process.env.AICODE_DATA_DIR;
  if (injected) {
    try {
      fs.mkdirSync(injected, { recursive: true });
      cachedDir = injected;
      return injected;
    } catch (e) {
      // 落到下面的兜底
    }
  }
  // 裸 node 调试时按插件 id 隔离到临时目录
  const fallback = path.join(
    os.tmpdir(),
    'aiverse-plugin-data',
    process.env.AICODE_PLUGIN_ID || PLUGIN_ID,
  );
  fs.mkdirSync(fallback, { recursive: true });
  cachedDir = fallback;
  return fallback;
}

function configFile() {
  return path.join(dataDir(), 'config.json');
}

function read() {
  try {
    const raw = fs.readFileSync(configFile(), 'utf8');
    if (!raw.trim()) return Object.assign({}, DEFAULTS);
    const obj = JSON.parse(raw);
    return Object.assign({}, DEFAULTS, obj && typeof obj === 'object' ? obj : {});
  } catch (e) {
    return Object.assign({}, DEFAULTS);
  }
}

function write(cfg) {
  const file = configFile();
  const tmp = file + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(cfg, null, 2), 'utf8');
    fs.renameSync(tmp, file);
    return true;
  } catch (e) {
    return false;
  }
}

/** 当前调度策略；非法值回落到默认（积分优先）。 */
function strategy() {
  const s = read().strategy;
  return STRATEGIES.includes(s) ? s : DEFAULTS.strategy;
}

function setStrategy(s) {
  if (!STRATEGIES.includes(s)) throw new Error(`未知调度策略：${s}`);
  const cfg = read();
  cfg.strategy = s;
  return write(cfg);
}

function rateLimitCooldownMinutes() {
  const value = Number(read().rateLimitCooldownMinutes);
  return Number.isInteger(value) && value >= 1 && value <= 1440 ? value : DEFAULTS.rateLimitCooldownMinutes;
}

function firstByteTimeoutMs() {
  const value = Number(read().firstByteTimeoutSeconds);
  const seconds = Number.isInteger(value) && value >= 1 && value <= FIRST_BYTE_MAX_SECONDS
    ? value : DEFAULTS.firstByteTimeoutSeconds;
  return seconds * 1000;
}

/**
 * 访问密钥。
 *
 * 留空即不校验（回环自用）；填了才强制校验 Bearer / x-api-key。
 * 宿主提供商编辑页要求 API Key 非空，所以不设密钥时页面提示填任意值即可。
 */
function apiKeys() {
  return (read().apiKeys || []).map((k) => String(k || '').trim()).filter(Boolean);
}

/** 生成一个随机密钥并写入配置，返回新密钥。 */
function generateApiKey() {
  const cfg = read();
  const key = 'dm-' + crypto.randomBytes(12).toString('hex');
  cfg.apiKeys = [key];
  write(cfg);
  return key;
}

/** 清空密钥（关闭访问校验）。 */
function clearApiKeys() {
  const cfg = read();
  cfg.apiKeys = [];
  return write(cfg);
}

/** 校验请求携带的 Key；没配密钥时放行。 */
function verifyApiKey(presented) {
  const keys = apiKeys();
  if (keys.length === 0) return true;
  return keys.includes(String(presented || '').trim());
}

module.exports = {
  PLUGIN_ID,
  DEFAULTS,
  STRATEGIES,
  FIRST_BYTE_MAX_SECONDS,
  dataDir,
  configFile,
  read,
  write,
  strategy,
  setStrategy,
  rateLimitCooldownMinutes,
  firstByteTimeoutMs,
  apiKeys,
  generateApiKey,
  clearApiKeys,
  verifyApiKey,
};