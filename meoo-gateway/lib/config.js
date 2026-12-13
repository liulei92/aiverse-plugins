'use strict';

/**
 * 插件配置持久化。
 *
 * 存到 data://config.json —— 宿主提供的插件私有目录，卸载时自动清除。
 * 与账号文件分开放：账号是敏感数据，配置是用户偏好，混在一起不好单独重置。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const DEFAULTS = {
  port: 19011,
  apiKeys: [],
  autoStart: true,
  // 局域网模式：监听 0.0.0.0（默认仅 127.0.0.1）。开启时强制要求访问令牌。
  lanMode: false,
  // 每家供应商的多账号调度策略：order=顺序优先 / roundrobin=轮询 / credit=积分优先
  providerStrategy: {},
  // 模型白名单：{ 供应商标识: ['model-id', ...] }；无键或空数组 = 该家全部开放
  enabledModels: {},
  disabledProviders: [],
};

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
  const fallback = path.join(
    os.tmpdir(),
    'aiverse-plugin-data',
    process.env.AICODE_PLUGIN_ID || 'liulei92.meoo-gateway',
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
  const merged = Object.assign({}, read(), cfg || {});
  const file = configFile();
  const tmp = file + '.tmp';
  try {
    fs.writeFileSync(tmp, JSON.stringify(merged, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  } catch (e) {
    // 写失败不致命：本次内存配置仍可用
  }
  return merged;
}

/** 该供应商是否被禁用。 */
function isDisabled(providerId) {
  const list = read().disabledProviders || [];
  return list.includes(providerId);
}

/** 启用 / 禁用供应商，持久化到配置。 */
function setEnabled(providerId, enabled) {
  const cfg = read();
  const list = new Set(cfg.disabledProviders || []);
  if (enabled) list.delete(providerId);
  else list.add(providerId);
  cfg.disabledProviders = [...list].sort();
  write(cfg);
  return true;
}

const STRATEGIES = ['order', 'roundrobin', 'credit'];

/** 该供应商的多账号调度策略，默认顺序优先。 */
function getStrategy(providerId) {
  const s = (read().providerStrategy || {})[providerId];
  return STRATEGIES.includes(s) ? s : 'order';
}

/** 设置调度策略，持久化到配置。 */
function setStrategy(providerId, strategy) {
  if (!STRATEGIES.includes(strategy)) throw new Error(`未知策略：${strategy}`);
  const cfg = read();
  cfg.providerStrategy = cfg.providerStrategy || {};
  if (strategy === 'order') delete cfg.providerStrategy[providerId];
  else cfg.providerStrategy[providerId] = strategy;
  write(cfg);
  return true;
}

/** 该供应商的模型白名单；空数组表示全部开放。 */
function getModels(providerId) {
  const list = (read().enabledModels || {})[providerId];
  return Array.isArray(list) ? list.filter((x) => typeof x === 'string' && x) : [];
}

/** 保存模型白名单；传空数组即恢复全部开放（删掉该家的键）。 */
function setModels(providerId, models) {
  const cfg = read();
  cfg.enabledModels = cfg.enabledModels || {};
  const list = Array.isArray(models)
    ? [...new Set(models.map((x) => String(x || '')).filter(Boolean))]
    : [];
  if (list.length === 0) delete cfg.enabledModels[providerId];
  else cfg.enabledModels[providerId] = list;
  write(cfg);
  return list.length;
}

module.exports = {
  DEFAULTS, read, write, configFile, dataDir, isDisabled, setEnabled,
  STRATEGIES, getStrategy, setStrategy, getModels, setModels,
};
