'use strict';

/**
 * 凭据存储的适配层。
 *
 * 生产：走宿主 `host.secrets.*`（Android Keystore AES-256-GCM 加密，按插件隔离，
 * 单值上限 64 KiB，插件页面与容器内进程只能看到密文）。
 * 测试：`attachMemory()` 换成内存实现，harness 因此不依赖宿主。
 *
 * 有意不做降级：拿到宿主通道但调用失败时如实抛错，绝不悄悄改存明文文件。
 */

const MAX_VALUE_BYTES = 64 * 1024;

let hostCall = null;
const memory = new Map();

function attach(fn) {
  hostCall = typeof fn === 'function' ? fn : null;
  memory.clear();
}

function attachMemory() {
  hostCall = null;
  memory.clear();
}

function backendKind() {
  return hostCall ? 'host' : 'memory';
}

function tooLarge(key) {
  const err = new Error(`密钥「${key}」超过 64 KiB 上限，无法保存`);
  err.code = 'TOO_LARGE';
  return err;
}

async function get(key) {
  if (!hostCall) return memory.get(key) || '';
  const result = await hostCall('host.secrets.get', { key });
  return String((result && result.value) || '');
}

async function set(key, value) {
  const text = String(value == null ? '' : value);
  if (Buffer.byteLength(text, 'utf8') > MAX_VALUE_BYTES) throw tooLarge(key);
  if (!hostCall) {
    memory.set(key, text);
    return true;
  }
  await hostCall('host.secrets.set', { key, value: text });
  return true;
}

async function remove(key) {
  if (!hostCall) {
    memory.delete(key);
    return true;
  }
  await hostCall('host.secrets.delete', { key });
  return true;
}

async function keys() {
  if (!hostCall) return Array.from(memory.keys());
  const result = await hostCall('host.secrets.list', {});
  return Array.isArray(result && result.keys) ? result.keys : [];
}

module.exports = {
  MAX_VALUE_BYTES,
  attach,
  attachMemory,
  backendKind,
  get,
  set,
  remove,
  keys,
};