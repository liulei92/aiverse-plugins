'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const PLUGIN_ID = 'liulei92.doubao-jie-gateway';
const DEFAULTS = Object.freeze({ port: 6768, lan: false, autoStart: true, strategy: 'order', rateLimitCooldownMinutes: 10, firstByteTimeoutSeconds: 300, compactReuseDelta: true });
const STRATEGIES = Object.freeze(['order', 'roundrobin', 'credit']);
let cachedDir = null;
function dataDir() {
  if (cachedDir) return cachedDir;
  const injected = process.env.AICODE_DATA_DIR;
  const dir = injected || path.join(os.tmpdir(), 'aiverse-plugin-data', process.env.AICODE_PLUGIN_ID || PLUGIN_ID);
  fs.mkdirSync(dir, { recursive: true });
  cachedDir = dir;
  return dir;
}
function configFile() { return path.join(dataDir(), 'config.json'); }
function read() {
  try { const value = JSON.parse(fs.readFileSync(configFile(), 'utf8')); return { ...DEFAULTS, ...(value && typeof value === 'object' && !Array.isArray(value) ? value : {}) }; }
  catch { return { ...DEFAULTS }; }
}
function write(value) {
  const file = configFile(); const tmp = `${file}.${process.pid}.tmp`;
  try { fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 }); fs.renameSync(tmp, file); return true; }
  catch (error) { try { fs.unlinkSync(tmp); } catch {} throw error; }
}
function validatePort(value) { const port = Number(value); if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须在 1–65535 之间'); return port; }
function validateFirstByteTimeoutSeconds(value) { const seconds = Number(value); if (!Number.isInteger(seconds) || seconds < 1 || seconds > 900) throw new Error('首帧超时必须在 1–900 秒之间'); return seconds; }
function validateStrategy(value) { const strategy = String(value || '').trim(); if (!STRATEGIES.includes(strategy)) throw new Error(`账号策略必须是 ${STRATEGIES.join(' / ')} 之一`); return strategy; }
function strategy() { const value = read().strategy; return STRATEGIES.includes(value) ? value : DEFAULTS.strategy; }
function validateRateLimitCooldownMinutes(value) { const minutes = Number(value); if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error('账号冷却必须在 1–1440 分钟之间'); return minutes; }
function rateLimitCooldownMinutes() { try { return validateRateLimitCooldownMinutes(read().rateLimitCooldownMinutes ?? DEFAULTS.rateLimitCooldownMinutes); } catch { return DEFAULTS.rateLimitCooldownMinutes; } }
module.exports = { PLUGIN_ID, DEFAULTS, STRATEGIES, dataDir, configFile, read, write, validatePort, validateFirstByteTimeoutSeconds, validateStrategy, strategy, validateRateLimitCooldownMinutes, rateLimitCooldownMinutes };
