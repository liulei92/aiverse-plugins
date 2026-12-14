'use strict';

/**
 * 日志存储：页面用的文本行进内存环，同时与结构化请求行一起追加到 calls.jsonl。
 *
 * - 环里只放 `kind: 'log'` 的行（页面按 t / level / message 渲染），请求行只落盘不进环，
 *   否则页面会出现同一次请求的两条记录；
 * - 单文件超 256 KB 裁到尾部 1000 行，写入攒批（满 10 条或 200ms），不拖慢请求；
 * - 启动时 `load()` 把文件尾部读回环，进程被宿主重载后页面仍有历史；
 * - 落盘内容只有模型名、账号尾号、状态码、耗时与 token 数，不含 session、手机号与回复正文。
 */

const fs = require('fs');
const path = require('path');
const config = require('./config');

const MAX_ENTRIES = 200;
const MAX_LINES = 1000;
const MAX_BYTES = 256 * 1024;
const FLUSH_DELAY_MS = 200;
const FLUSH_BATCH = 10;
const FIELD_MAX = 64;

const ring = [];
let pending = [];
let timer = null;
let writing = null;

function file() {
  return path.join(config.dataDir(), 'calls.jsonl');
}

function writeLines(entries) {
  pending.push(...entries);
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

/** 页面可见的文本行：进环也进文件。 */
function push(entry) {
  if (!entry) return;
  const item = Object.assign({ t: Date.now(), kind: 'log' }, entry);
  item.level = String(item.level || 'info');
  // 消息里的模型名来自请求体，不限长能把单行撑爆，落盘前截断
  item.message = String(item.message || '').slice(0, 400);
  ring.push(item);
  if (ring.length > MAX_ENTRIES) ring.splice(0, ring.length - MAX_ENTRIES);
  writeLines([item]);
}

/** 一次上游调用的结构化行：只进文件，不进页面环。 */
function pushCall(fields) {
  const item = Object.assign({ t: Date.now(), kind: 'call' }, fields || {});
  if (item.model !== undefined) item.model = String(item.model).slice(0, FIELD_MAX);
  if (item.account !== undefined) item.account = String(item.account).slice(0, FIELD_MAX);
  if (item.error !== undefined) item.error = String(item.error).slice(0, 240);
  writeLines([item]);
}

/** 把待写条目刷到磁盘；返回 Promise，便于测试与退出前等待。 */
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
    // appendFile 的 mode 只在创建时生效，文件已被旧版本以 644 建过时补一次
    .then(() => fs.promises.chmod(file(), 0o600).catch(() => null))
    .then(rotate)
    .finally(() => {
      writing = null;
      if (pending.length > 0) return flush();
      return undefined;
    });
  return writing;
}

/** 单文件超限时只保留尾部 MAX_LINES 行。 */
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
    // 轮转失败不影响主流程，下次超限再试
  }
}

/** 从文件尾部读最多 bytes 字节（可能从半行开始，调用方负责丢掉首行）。 */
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

/** 启动回填：把尾部文本行读回环；超大文件顺手裁一次。返回回填条数。 */
function load() {
  try {
    const stat = fs.statSync(file());
    try {
      fs.chmodSync(file(), 0o600);
    } catch (e) {
      // 权限改不了不影响读
    }
    const text = stat.size > MAX_BYTES * 2 ? readTail(file(), MAX_BYTES * 2) : fs.readFileSync(file(), 'utf8');
    let lines = text.split('\n').filter(Boolean);
    if (stat.size > MAX_BYTES * 2 && lines.length > 0) lines = lines.slice(1);
    const logs = lines
      .map((line) => {
        try {
          return JSON.parse(line);
        } catch (e) {
          return null;
        }
      })
      .filter((item) => item && typeof item === 'object' && item.kind !== 'call');
    for (const item of logs.slice(-MAX_ENTRIES)) ring.push(item);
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

/**
 * 清空环与文件。
 *
 * 必须等在途写盘落地再截断，否则清完会被旧批次写回去（页面看着空了，重启又冒出来）。
 * 清空瞬间新到的几条会丢，可接受。
 */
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
    } catch (e) {
      // 在途写失败也无所谓，下面直接截断
    }
  }
  pending = [];
  ring.length = 0;
  try {
    fs.writeFileSync(file(), '', { mode: 0o600 });
  } catch (e) {
    // 目录不可写时只清内存
  }
}

module.exports = {
  MAX_ENTRIES,
  MAX_LINES,
  MAX_BYTES,
  file,
  push,
  pushCall,
  flush,
  load,
  list,
  clear,
  // 仅供测试：只清内存与待写队列，不动文件
  __reset: () => {
    ring.length = 0;
    pending = [];
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  },
};
