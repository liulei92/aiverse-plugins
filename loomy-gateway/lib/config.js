'use strict';

/**
 * 插件配置持久化。
 *
 * 存到宿主注入的插件私有目录（~/.aiverse/plugins/data/<id>），卸载时自动清除。
 * 与账号池分开放：账号是凭据（存 host.secrets），配置是偏好，能单独重置。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const PLUGIN_ID = 'liulei92.loomy-gateway';

const DEFAULTS = {
  port: 8947,
  // false=只监听回环（127.0.0.1）；true=监听 0.0.0.0，同一局域网可访问
  lan: false,
  // 宿主提供商必须填一个非空 Key，否则连 /v1/models 都拉不出来；首次启动自动生成一个
  apiKeys: [],
  autoStart: true,
  // credit=可用积分最高优先 / roundrobin=轮转 / order=按添加顺序
  strategy: 'credit',
  // 上游拒绝（非登录失效）后的账号冷却：分钟
  rejectCooldownMinutes: 10,
  // 等上游响应头的上限：秒，0=不限。挂死的请求会占住该账号的 FIFO 队列，宁可断掉换号
  firstByteTimeoutSeconds: 45,
};

const STRATEGIES = ['credit', 'roundrobin', 'order'];
const FIRST_BYTE_MAX_SECONDS = 600;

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

function rejectCooldownMinutes() {
  const value = Number(read().rejectCooldownMinutes);
  return Number.isInteger(value) && value >= 1 && value <= 1440
    ? value
    : DEFAULTS.rejectCooldownMinutes;
}

/** 上游首帧超时（毫秒）；0 表示不限，非法值回到默认。 */
function firstByteTimeoutMs() {
  const raw = Number(read().firstByteTimeoutSeconds);
  if (raw === 0) return 0;
  const sec = Number.isInteger(raw) && raw >= 1 && raw <= FIRST_BYTE_MAX_SECONDS
    ? raw
    : DEFAULTS.firstByteTimeoutSeconds;
  return sec * 1000;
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
  const key = 'lm-' + crypto.randomBytes(12).toString('hex');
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
  const value = String(presented || '').trim();
  return keys.some((k) => k === value);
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
  rejectCooldownMinutes,
  firstByteTimeoutMs,
  apiKeys,
  generateApiKey,
  clearApiKeys,
  verifyApiKey,
};