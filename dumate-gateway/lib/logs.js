'use strict';

/**
 * 本地调用日志。
 *
 * 内存环 100 条给页面看，同时追加到 data 目录的 calls.jsonl：
 * - 只记元数据（模型、账号尾号、流式、状态码、耗时、首字、tokens、换号次数），不记请求体与回复正文
 * - 单文件上限 256 KB（约 1200 行）触发裁剪，裁完保留尾部 1000 行
 * - 写入攒批：满 10 条或 200ms 刷一次，不拖慢请求
 * - 启动时把文件尾部 200 条读回内存环，重启后页面仍能看到历史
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
  // 模型名来自请求体，长度不设限能把单行撑爆（进而撑爆文件），落盘前截断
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

/** 启动时回填：读文件尾部 MAX_ENTRIES 条；文件超行数顺手裁一次。 */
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
    for (const line of lines.slice(-MAX_ENTRIES)) {
      try {
        const item = JSON.parse(line);
        if (item && typeof item === 'object') ring.push(item);
      } catch (e) {
        // 坏行跳过
      }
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

/**
 * 清空内存环与文件。
 *
 * 必须等正在进行的写盘落地再截断，否则清空后旧日志会被在途 append 写回去
 * （页面看着空了，重启回填又冒出来）。清空瞬间新到的几条会丢，可接受。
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
  // 清空期间新到的条目既不在磁盘也不该留在内存，避免页面看得到、重启就没了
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
  flush,
  load,
  list,
  clear,
  // 仅供测试：只清内存环，不动文件
  __resetRing: () => {
    ring.length = 0;
    pending = [];
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  },
};