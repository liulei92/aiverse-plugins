'use strict';

const MAX_VALUE_BYTES = 64 * 1024;
let hostCall = null;
let memory = null;

function attach(fn) {
  hostCall = typeof fn === 'function' ? fn : null;
  memory = null;
}

function attachMemory() {
  hostCall = null;
  memory = new Map();
}

function backendKind() {
  return hostCall ? 'host' : memory ? 'memory' : 'unavailable';
}

function assertReady() {
  requireBackend();
}

function requireBackend() {
  if (hostCall) return 'host';
  if (memory) return 'memory';
  const error = new Error('凭据存储尚未连接宿主通道');
  error.code = 'STORAGE_UNAVAILABLE';
  throw error;
}

function checkSize(key, value) {
  if (Buffer.byteLength(value, 'utf8') <= MAX_VALUE_BYTES) return;
  const error = new Error(`凭据「${key}」超过 64 KiB 上限（UTF-8），无法保存`);
  error.code = 'TOO_LARGE';
  throw error;
}

async function get(key) {
  const backend = requireBackend();
  if (backend === 'memory') return memory.has(key) ? memory.get(key) : '';
  const result = await hostCall('host.secrets.get', { key });
  return String((result && result.value) || '');
}

async function set(key, value) {
  const text = String(value == null ? '' : value);
  checkSize(key, text);
  const backend = requireBackend();
  if (backend === 'memory') memory.set(key, text);
  else await hostCall('host.secrets.set', { key, value: text });
  return true;
}

async function remove(key) {
  const backend = requireBackend();
  if (backend === 'memory') memory.delete(key);
  else await hostCall('host.secrets.delete', { key });
  return true;
}

async function keys() {
  const backend = requireBackend();
  if (backend === 'memory') return Array.from(memory.keys());
  const result = await hostCall('host.secrets.list', {});
  if (Array.isArray(result)) return result;
  return Array.isArray(result && result.keys) ? result.keys : [];
}

module.exports = { MAX_VALUE_BYTES, attach, attachMemory, backendKind, assertReady, get, set, remove, keys };
