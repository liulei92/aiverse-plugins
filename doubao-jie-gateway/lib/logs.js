'use strict';
const fs = require('fs');
const path = require('path');
const config = require('./config');

const MAX = 200;
const system = [];
const calls = [];
let loaded = false;

function fileOf(kind) {
  return path.join(config.dataDir(), kind === 'system' ? 'system.jsonl' : 'calls.jsonl');
}

function scrub(value) {
  return String(value || '')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted]')
    .replace(/((?:cookie|cookies|authorization|token|sessionid|sessionid_ss)[\s"':=]{1,3})[^\s,;"']+/gi, '$1[redacted]')
    .replace(/((?:[A-Za-z0-9_.-]{2,32})=)[^;\s]{8,}/g, '$1[redacted]');
}

function push(list, entry) {
  list.push({ t: Date.now(), ...entry });
  if (list.length > MAX) list.splice(0, list.length - MAX);
}

function loadFile(kind, list) {
  try {
    const lines = fs.readFileSync(fileOf(kind), 'utf8').split(/\r?\n/).filter(Boolean);
    for (const line of lines) {
      try {
        const value = JSON.parse(line);
        if (value && typeof value === 'object') list.push(value);
      } catch {}
    }
    if (list.length > MAX) list.splice(0, list.length - MAX);
  } catch {}
}

function ensureLoaded() {
  if (loaded) return;
  loaded = true;
  loadFile('system', system);
  loadFile('request', calls);
}

function append(kind, entry) {
  try {
    const file = fileOf(kind);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.appendFileSync(file, JSON.stringify(entry) + '\n', { encoding: 'utf8', mode: 0o600 });
  } catch {}
}

function systemLog(level, message) {
  ensureLoaded();
  const entry = { t: Date.now(), level: String(level || 'info'), message: scrub(message) };
  push(system, entry);
  append('system', entry);
}

function call(entry) {
  ensureLoaded();
  const value = {
    t: Date.now(),
    kind: String(entry?.kind || 'gateway'),
    status: entry?.status == null ? null : Number(entry.status),
    route: String(entry?.route || ''),
    model: String(entry?.model || ''),
    account: String(entry?.account || ''),
    ms: Number(entry?.ms) || 0,
  };
  if (entry?.ttftMs !== undefined && entry?.ttftMs !== null) value.ttftMs = Math.max(0, Number(entry.ttftMs) || 0);
  if (entry?.inputTokens !== undefined && entry?.inputTokens !== null) value.inputTokens = Math.max(0, Number(entry.inputTokens) || 0);
  if (entry?.outputTokens !== undefined && entry?.outputTokens !== null) value.outputTokens = Math.max(0, Number(entry.outputTokens) || 0);
  push(calls, value);
  append('request', value);
}

function list() {
  ensureLoaded();
  return { logs: system.slice(), calls: calls.slice() };
}

function removeFile(kind) {
  try { fs.unlinkSync(fileOf(kind)); } catch {}
}

function clear(kind = 'all') {
  ensureLoaded();
  if (kind !== 'request') { system.splice(0, system.length); removeFile('system'); }
  if (kind !== 'system') { calls.splice(0, calls.length); removeFile('request'); }
}

module.exports = { MAX, scrub, systemLog, call, list, clear, _resetForTest: () => { system.splice(0, system.length); calls.splice(0, calls.length); loaded = false; } };
