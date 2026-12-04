'use strict';

/**
 * 插件配置持久化。
 *
 * 存到 AICODE_DATA_DIR/config.json —— 宿主提供的插件私有目录，卸载时自动清除。
 * 结构沿用 gpt-gateway 的 lib/config.js（MIT）：数据目录探测与读写不变，
 * 字段换成星辰网关的端口 / 凭证 / 生图参数。
 */

const fs = require('fs');
const path = require('path');
const os = require('os');

const DEFAULTS = {
  port: 8927,
  // 星辰平台凭证：API Key（Bearer）+ AppID（X-APP-ID），两者必填
  apiKey: '',
  appId: '',
  // 文档示例有、必填表未列；默认空串，提交 10304 时按 msg 补默认值
  deviceUuid: '',
  // 生图质量：lowres/midres/highres/normal；UI 只暴露 normal/midres/highres
  quality: 'normal',
  autoStart: true,
  // 局域网模式：监听 0.0.0.0（默认仅 127.0.0.1）。开启时强制要求访问令牌。
  lanMode: false,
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
    process.env.AICODE_PLUGIN_ID || 'liulei92.teleai-gateway',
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
  try {
    fs.writeFileSync(configFile(), JSON.stringify(merged, null, 2), 'utf8');
  } catch (e) {
    // 写失败不致命：本次内存配置仍可用
  }
  return merged;
}

module.exports = { read, write, dataDir, DEFAULTS };
