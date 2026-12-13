'use strict';

/**
 * 本地调用日志。
 *
 * 内存环给页面看，同时追加到 data 目录的 calls.jsonl：
 * - 只记元数据（模型、账号尾号、流式、状态码、耗时、首字、换号次数），不记请求体与回复正文；
 * - 单文件超 256 KB 触发裁剪，保留尾部 1000 行；
 * - 写入攒批：满 10 条或 200ms 刷一次，不拖慢请求；
 * - 启动时把文件尾部读回内存环，重启后页面仍能看到历史。
 *
 * 与 dumate-gateway 的 lib/logs.js 同构（同一作者，MIT）。
 */

const fs = require('fs');
const path = require('path');
const config = require('./config');

const MAX_ENTRIES = 200;
const MAX_LINES = 1000;
const MAX_BYTES = 256 * 1024;
const FLUSH_DELAY_MS = 200;
const FLUSH_BATCH = 10;

const ring = [];
let pending = [];
let timer = null;
let writing = null;

function file() {
  return path.join(config.dataDir(), 'calls.jsonl');
}

function push(entry) {
  if (!entry) return;
  const item = Object.assign({ t: Date.now() }, entry);
  if (item.model !== undefined) item.model = String(item.model).slice(0, 64);
  ring.push(item);
  if (ring.length > MAX_ENTRIES) ring.splice(0, ring.length - MAX_ENTRIES);
  pending.push(item);
  if (pending.length >= FLUSH_BATCH) {
    flush();
    return;
  }
  if (!timer) {
    timer = setTimeout(() => {
      timer = null;
      flush();
    }, FLUSH_DELAY_MS);
    if (typeof timer.unref === 'function') timer.unref();
  }
}

/** 把待写条目刷到磁盘；返回 Promise 方便测试与退出前等待。 */
function flush() {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (writing) return writing;
  if (pending.length === 0) return Promise.resolve();

  const batch = pending;
  pending = [];
  writing = fs.promises
    .appendFile(file(), batch.map((e) => JSON.stringify(e)).join('\n') + '\n', { mode: 0o600 })
    .catch(() => null)
    .then(rotate)
    .finally(() => {
      writing = null;
      if (pending.length > 0) return flush();
      return undefined;
    });
  return writing;
}

async function rotate() {
  try {
    const stat = await fs.promises.stat(file());
    if (stat.size <= MAX_BYTES) return;
    const text = await fs.promises.readFile(file(), 'utf8');
    const lines = text.split('\n').filter(Boolean).slice(-MAX_LINES);
    const tmp = file() + '.tmp';
    await fs.promises.writeFile(tmp, lines.join('\n') + '\n', { mode: 0o600 });
    await fs.promises.rename(tmp, file());
  } catch (e) {
    // 轮转失败不影响主流程
  }
}

function readTail(filePath, bytes) {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const length = size - start;
    const buf = Buffer.alloc(length);
    fs.readSync(fd, buf, 0, length, start);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

/** 启动时回填尾部记录。 */
function load() {
  try {
    const stat = fs.statSync(file());
    try {
      fs.chmodSync(file(), 0o600);
    } catch (e) {}
    const text = stat.size > MAX_BYTES * 2 ? readTail(file(), MAX_BYTES * 2) : fs.readFileSync(file(), 'utf8');
    let lines = text.split('\n').filter(Boolean);
    if (stat.size > MAX_BYTES * 2 && lines.length > 0) lines = lines.slice(1);
    for (const line of lines.slice(-MAX_ENTRIES)) {
      try {
        const item = JSON.parse(line);
        if (item && typeof item === 'object') ring.push(item);
      } catch (e) {}
    }
    if (ring.length > MAX_ENTRIES) ring.splice(0, ring.length - MAX_ENTRIES);
    if (lines.length > MAX_LINES) {
      fs.writeFileSync(file(), lines.slice(-MAX_LINES).join('\n') + '\n', { mode: 0o600 });
    }
  } catch (e) {
    // 文件不存在或读不了：从空开始
  }
  return ring.length;
}

function list() {
  return ring.slice();
}

/** 清空内存环与文件（等在途写落地再截断，避免旧日志被写回）。 */
async function clear() {
  ring.length = 0;
  pending = [];
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (writing) {
    try {
      await writing;
    } catch (e) {}
  }
  pending = [];
  ring.length = 0;
  try {
    fs.writeFileSync(file(), '', { mode: 0o600 });
  } catch (e) {}
}

module.exports = {
  MAX_ENTRIES,
  MAX_LINES,
  MAX_BYTES,
  file,
  push,
  flush,
  load,
  list,
  clear,
  __resetRing: () => {
    ring.length = 0;
    pending = [];
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  },
};
