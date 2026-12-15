'use strict';
const MAX_VALUE_BYTES = 64 * 1024;
let hostCall = null;
let memory = null;
function attach(fn) { hostCall = typeof fn === 'function' ? fn : null; memory = null; }
function attachMemory() { hostCall = null; memory = new Map(); }
function backendKind() { return hostCall ? 'host' : memory ? 'memory' : 'unavailable'; }
function assertReady() { if (!hostCall && !memory) { const e = new Error('凭据存储尚未连接宿主通道'); e.code = 'STORAGE_UNAVAILABLE'; throw e; } }
async function get(key) { assertReady(); if (memory) return memory.get(key) || ''; const r = await hostCall('host.secrets.get', { key }); return String(r && r.value || ''); }
async function set(key, value) { assertReady(); const text = String(value ?? ''); if (Buffer.byteLength(text, 'utf8') > MAX_VALUE_BYTES) { const e = new Error('凭据超过宿主 host.secrets 的 64 KiB 限制'); e.code = 'TOO_LARGE'; throw e; } if (memory) memory.set(key, text); else await hostCall('host.secrets.set', { key, value: text }); return true; }
async function remove(key) { assertReady(); if (memory) memory.delete(key); else await hostCall('host.secrets.delete', { key }); return true; }
async function keys() { assertReady(); if (memory) return [...memory.keys()]; const r = await hostCall('host.secrets.list', {}); return Array.isArray(r && r.keys) ? r.keys : []; }
module.exports = { MAX_VALUE_BYTES, attach, attachMemory, backendKind, assertReady, get, set, remove, keys };
