'use strict';

const fs = require('node:fs');
const path = require('node:path');

const DEFAULT_COOLDOWN_MS = 10 * 60 * 1000;

/**
 * 平台冷却：解析触发频率限制后，该平台在冷却期内直接拒绝，不再打请求。
 * 状态单独落 cooldown.json，不和任务表共用一个文件，避免互相覆盖。
 */
function createCooldownStore(options = {}) {
  const dataDir = options.dataDir || '.';
  const now = options.now || (() => Date.now());
  const durationMs = options.durationMs ?? DEFAULT_COOLDOWN_MS;
  const file = path.join(dataDir, 'cooldown.json');

  let state = load();

  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  function persist() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      fs.writeFileSync(file, JSON.stringify(state));
    } catch {
      // 落盘失败只影响重启后的冷却记忆，不影响本次拦截。
    }
  }

  /** 剩余冷却秒数；0 表示可以请求。过期顺手清掉。 */
  function remaining(platform) {
    const until = Number(state[platform] || 0);
    if (!until) return 0;
    const left = until - now();
    if (left <= 0) {
      delete state[platform];
      persist();
      return 0;
    }
    return Math.ceil(left / 1000);
  }

  function record(platform, ms = durationMs) {
    state[platform] = now() + ms;
    persist();
  }

  function clear(platform) {
    if (!platform) return;
    delete state[platform];
    persist();
  }

  function snapshot() {
    const out = {};
    for (const platform of Object.keys(state)) {
      const left = remaining(platform);
      if (left > 0) out[platform] = left;
    }
    return out;
  }

  return { remaining, record, clear, snapshot, durationMs };
}

module.exports = { createCooldownStore, DEFAULT_COOLDOWN_MS };