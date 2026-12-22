'use strict';
const http = require('http');
const config = require('./config');
const models = require('./models');
const MAX_BODY_BYTES = 8 * 1024 * 1024;
let server = null;
let runningPort = 0;
let runningHost = '127.0.0.1';
let startPromise = null;
let apiKeyProvider = async () => '';
let modelProvider = () => models.openAiModels(models.BASELINE, { includeImage: hasImageHandler() });
let logSink = null;
let imageHandler = null;
let chatHandler = null;
let responsesHandler = null;
let quotaHandler = null;

function emitLog(entry) {
  if (logSink) return logSink(entry);
  try { require('./logs').call(entry); } catch {}
}

function tokenFields(usage) {
  if (!usage || typeof usage !== 'object') return {};
  const input = usage.prompt_tokens ?? usage.input_tokens;
  const output = usage.completion_tokens ?? usage.output_tokens;
  return {
    ...(input !== undefined && input !== null && Number.isFinite(Number(input)) ? { inputTokens: Number(input) } : {}),
    ...(output !== undefined && output !== null && Number.isFinite(Number(output)) ? { outputTokens: Number(output) } : {}),
  };
}

function isRunning() { return !!server; }
function port() { return runningPort; }
function localAddresses(bindHost) {
  if (bindHost !== '0.0.0.0' && bindHost !== '::') return [];
  const os = require('os');
  const out = [];
  const ifaces = os.networkInterfaces();
  const rank = (name) => /^wlan/i.test(name) ? 0 : /^(eth|en)/i.test(name) ? 1 : /^(ap|swlan|softap|wifi)/i.test(name) ? 2 : /^(rmnet|pdp|ccwifi|ccmni|wwan)/i.test(name) ? 9 : 5;
  for (const name of Object.keys(ifaces)) for (const item of ifaces[name] || []) {
    if (!item || item.family !== 'IPv4' || item.internal) continue;
    if (/^169\\.254\\./.test(item.address) || /^198\\.(18|19)\\./.test(item.address) || /^100\\.(6[4-9]|[7-9]\\d|1[01]\\d|12[0-7])\\./.test(item.address) || item.address === '0.0.0.0') continue;
    out.push({ iface: name, address: item.address });
  }
  return out.sort((a, b) => rank(a.iface) - rank(b.iface));
}
function bindHost() { return runningHost; }
function setApiKeyProvider(fn) { apiKeyProvider = typeof fn === 'function' ? fn : async () => ''; }
function setLogSink(fn) { logSink = typeof fn === 'function' ? fn : null; }
function setModelProvider(fn) { modelProvider = typeof fn === 'function' ? fn : () => models.openAiModels(models.BASELINE, { includeImage: hasImageHandler() }); }
function setImageHandler(fn) { imageHandler = typeof fn === 'function' ? fn : null; }
function hasImageHandler() { return typeof imageHandler === 'function'; }
function setChatHandler(fn) { chatHandler = typeof fn === 'function' ? fn : null; }
function hasChatHandler() { return typeof chatHandler === 'function'; }
function setResponsesHandler(fn) { responsesHandler = typeof fn === 'function' ? fn : null; }
function hasResponsesHandler() { return typeof responsesHandler === 'function'; }
function setQuotaHandler(fn) { quotaHandler = typeof fn === 'function' ? fn : null; }
function hasQuotaHandler() { return typeof quotaHandler === 'function'; }

function send(res, status, value, headers) {
  const body = Buffer.from(JSON.stringify(value));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Access-Control-Allow-Origin': '*',
    ...(headers || {}),
  });
  res.end(body);
}

function sendError(res, status, type, message, headers) {
  send(res, status, { error: { message: String(message || '').slice(0, 500), type, code: type } }, headers);
}

function extractKey(req) {
  const header = String(req.headers.authorization || '');
  const bearer = /^Bearer\s+/i.test(header) ? header.replace(/^Bearer\s+/i, '').trim() : '';
  return bearer || String(req.headers['x-api-key'] || '').trim();
}

async function authorized(req) {
  const expected = await apiKeyProvider();
  if (!expected) return true;
  return extractKey(req) === expected;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const error = new Error('请求体过大');
        error.status = 413;
        error.code = 'payload_too_large';
        reject(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

function createServer() {
  return http.createServer(async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Headers': 'authorization,content-type,x-api-key',
        'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
      });
      return res.end();
    }
    const url = new URL(req.url, 'http://localhost');
    const route = url.pathname;
    const started = Date.now();
    if (route === '/health' && req.method === 'GET') {
      emitLog({ route: '/health', status: 200, ms: Date.now() - started });
      return send(res, 200, { ok: true, service: 'doubao-jie-gateway', port: runningPort });
    }
    if (route === '/v1/models' && req.method === 'GET') {
      if (!(await authorized(req))) {
        emitLog({ route: '/v1/models', status: 401, ms: Date.now() - started });
        return sendError(res, 401, 'authentication_error', 'API key 不匹配');
      }
      try {
        const data = await modelProvider();
        emitLog({ route: '/v1/models', status: 200, ms: Date.now() - started });
        return send(res, 200, { object: 'list', data });
      } catch (error) {
        emitLog({ route: '/v1/models', status: 502, ms: Date.now() - started });
        return sendError(res, 502, 'upstream_error', `模型目录读取失败：${String(error.message || error).slice(0, 200)}`);
      }
    }
    if (route === '/v1/quota' && (req.method === 'GET' || req.method === 'POST')) {
      if (!(await authorized(req))) {
        emitLog({ kind: 'quota', route, status: 401, ms: Date.now() - started });
        return sendError(res, 401, 'authentication_error', 'API key 不匹配');
      }
      if (!hasQuotaHandler()) {
        emitLog({ kind: 'quota', route, status: 404, ms: Date.now() - started });
        return sendError(res, 404, 'not_found', '额度链路尚未启用');
      }
      let uid = '';
      if (req.method === 'GET') uid = url.searchParams.get('uid') || '';
      else {
        try { const raw = await readBody(req); const parsed = JSON.parse(raw); if (parsed && typeof parsed === 'object' && typeof parsed.uid === 'string') uid = parsed.uid.slice(0, 120); } catch {}
      }
      try {
        const result = await quotaHandler(uid);
        emitLog({ kind: 'quota', route, status: 200, account: uid.slice(-4), ms: Date.now() - started });
        return send(res, 200, result);
      } catch (error) {
        const status = Number(error && error.status) || 502;
        const type = String((error && (error.code || error.type)) || 'upstream_error');
        emitLog({ kind: 'quota', route, status, account: uid.slice(-4), ms: Date.now() - started });
        return sendError(res, status, type, (error && error.message) || '额度查询失败');
      }
    }
    if (route === '/v1/chat/completions' && req.method === 'POST') {
      if (!(await authorized(req))) {
        emitLog({ kind: 'chat', route, status: 401, ms: Date.now() - started });
        return sendError(res, 401, 'authentication_error', 'API key 不匹配');
      }
      if (!hasChatHandler()) {
        emitLog({ kind: 'chat', route, status: 404, ms: Date.now() - started });
        return sendError(res, 404, 'not_found', '聊天链路尚未启用');
      }
      let body;
      try {
        const raw = await readBody(req);
        body = JSON.parse(raw);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw Object.assign(new Error('请求体必须是 JSON 对象'), { status: 400, code: 'invalid_request_error' });
        }
      } catch (error) {
        const status = Number(error.status) || 400;
        const type = error.code || 'invalid_request_error';
        const message = error.status ? error.message : `Malformed JSON body: ${error.message}`;
        emitLog({ kind: 'chat', route, status, ms: Date.now() - started });
        return sendError(res, status, type, message);
      }
      const model = typeof body.model === 'string' ? body.model.slice(0, 120) : '';
      const clientAbort = new AbortController();
      let sseStarted = false;
      let clientClosed = false;
      const onClose = () => {
        if (!res.writableEnded) {
          clientClosed = true;
          clientAbort.abort();
        }
      };
      res.on('close', onClose);
      const writeHead = () => {
        if (sseStarted) return;
        sseStarted = true;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
          'Access-Control-Allow-Origin': '*',
        });
      };
      const writeData = (value) => {
        if (res.writableEnded || res.destroyed) return;
        res.write(`data: ${JSON.stringify(value)}\n\n`);
      };
      let ttftMs;
      try {
        const result = await chatHandler(body, {
          signal: clientAbort.signal,
          onStart() { writeHead(); },
          onChunk(chunk) { if (ttftMs === undefined) ttftMs = Date.now() - started; writeHead(); writeData(chunk); },
          onEnd() {
            if (res.writableEnded || res.destroyed) return;
            writeHead();
            res.write('data: [DONE]\n\n');
            res.end();
          },
          onError(error) {
            if (res.writableEnded || res.destroyed) return;
            writeHead();
            writeData({ error: { message: String(error.message || error).slice(0, 500), type: error.code || 'upstream_error', code: error.code || 'upstream_error' } });
            res.write('data: [DONE]\n\n');
            res.end();
          },
        });
        if (result && result.payload) {
          emitLog({ kind: 'chat', route, status: 200, model, account: result.account || '', ...tokenFields(result.payload.usage), ...(ttftMs === undefined ? {} : { ttftMs }), ms: Date.now() - started });
          return send(res, 200, result.payload);
        }
        const status = result && result.streamError ? (result.streamError.status || 502) : 200;
        emitLog({ kind: 'chat', route, status, model, account: (result && result.account) || '', ...tokenFields(result && result.usage), ...(ttftMs === undefined ? {} : { ttftMs }), ms: Date.now() - started });
        if (!sseStarted && !res.writableEnded && !clientClosed) {
          writeHead();
          res.write('data: [DONE]\n\n');
          res.end();
        }
        return;
      } catch (error) {
        const status = Number(error && error.status) || 502;
        const type = String((error && (error.code || error.type)) || 'upstream_error');
        const headers = error && error.retryAfter ? { 'Retry-After': String(error.retryAfter) } : undefined;
        emitLog({ kind: 'chat', route, status, model, account: (error && error.accountSuffix) || '', ...(ttftMs === undefined ? {} : { ttftMs }), ms: Date.now() - started });
        if (sseStarted || res.headersSent) {
          if (!res.writableEnded && !res.destroyed) {
            writeData({ error: { message: String(error?.message || error).slice(0, 500), type, code: type } });
            res.write('data: [DONE]\n\n');
            res.end();
          }
          return;
        }
        return sendError(res, status, type, (error && error.message) || '聊天请求失败', headers);
      } finally {
        res.removeListener('close', onClose);
      }
    }
    if (route === '/v1/responses' && req.method === 'POST') {
      if (!(await authorized(req))) {
        emitLog({ kind: 'responses', route, status: 401, ms: Date.now() - started });
        return sendError(res, 401, 'authentication_error', 'API key 不匹配');
      }
      if (!hasResponsesHandler()) {
        emitLog({ kind: 'responses', route, status: 404, ms: Date.now() - started });
        return sendError(res, 404, 'not_found', 'Responses 链路尚未启用');
      }
      let body;
      try {
        const raw = await readBody(req);
        body = JSON.parse(raw);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw Object.assign(new Error('请求体必须是 JSON 对象'), { status: 400, code: 'invalid_request_error' });
        }
      } catch (error) {
        const status = Number(error.status) || 400;
        const type = error.code || 'invalid_request_error';
        const message = error.status ? error.message : `Malformed JSON body: ${error.message}`;
        emitLog({ kind: 'responses', route, status, ms: Date.now() - started });
        return sendError(res, status, type, message);
      }
      const model = typeof body.model === 'string' ? body.model.slice(0, 120) : '';
      const clientAbort = new AbortController();
      let sseStarted = false;
      let clientClosed = false;
      const onClose = () => {
        if (!res.writableEnded) {
          clientClosed = true;
          clientAbort.abort();
        }
      };
      res.on('close', onClose);
      const writeHead = () => {
        if (sseStarted) return;
        sseStarted = true;
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
          'Access-Control-Allow-Origin': '*',
        });
      };
      let ttftMs;
      const writeEvent = (event, data) => {
        if (res.writableEnded || res.destroyed) return;
        if (ttftMs === undefined) ttftMs = Date.now() - started;
        writeHead();
        res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
      };
      const finishResponse = () => {
        if (res.writableEnded || res.destroyed) return;
        writeHead();
        res.end();
      };
      try {
        const result = await responsesHandler(body, {
          signal: clientAbort.signal,
          onStart() { writeHead(); },
          onEvent(event, data) { writeEvent(event, data); },
          onEnd() { finishResponse(); },
        });
        if (result && result.payload) {
          emitLog({ kind: 'responses', route, status: 200, model, account: result.account || '', ...tokenFields(result.payload.usage), ...(ttftMs === undefined ? {} : { ttftMs }), ms: Date.now() - started });
          return send(res, 200, result.payload);
        }
        const status = result && result.streamError ? (result.streamError.status || 502) : 200;
        emitLog({ kind: 'responses', route, status, model, account: (result && result.account) || '', ...tokenFields(result && result.usage), ...(ttftMs === undefined ? {} : { ttftMs }), ms: Date.now() - started });
        if (!sseStarted && !res.writableEnded && !clientClosed) finishResponse();
        return;
      } catch (error) {
        const status = Number(error && error.status) || 502;
        const type = String((error && (error.code || error.type)) || 'upstream_error');
        const headers = error && error.retryAfter ? { 'Retry-After': String(error.retryAfter) } : undefined;
        emitLog({ kind: 'responses', route, status, model, account: (error && error.accountSuffix) || '', ...(ttftMs === undefined ? {} : { ttftMs }), ms: Date.now() - started });
        if (sseStarted || res.headersSent) {
          if (!res.writableEnded && !res.destroyed) {
            writeEvent('response.failed', { type: 'response.failed', response: { id: 'resp_error', object: 'response', status: 'failed', model, error: { message: String(error?.message || error).slice(0, 500), type, code: type } } });
            finishResponse();
          }
          return;
        }
        return sendError(res, status, type, (error && error.message) || 'Responses 请求失败', headers);
      } finally {
        res.removeListener('close', onClose);
      }
    }
    if (route === '/v1/images/generations' && req.method === 'POST') {
      if (!(await authorized(req))) {
        emitLog({ kind: 'image', route, status: 401, ms: Date.now() - started });
        return sendError(res, 401, 'authentication_error', 'API key 不匹配');
      }
      if (!hasImageHandler()) {
        emitLog({ kind: 'image', route, status: 404, ms: Date.now() - started });
        return sendError(res, 404, 'not_found', '图像生成链路尚未启用');
      }
      let body;
      try {
        const raw = await readBody(req);
        body = JSON.parse(raw);
        if (!body || typeof body !== 'object' || Array.isArray(body)) {
          throw Object.assign(new Error('请求体必须是 JSON 对象'), { status: 400, code: 'invalid_request_error' });
        }
      } catch (error) {
        const status = Number(error.status) || 400;
        const type = error.code || 'invalid_request_error';
        const message = error.status ? error.message : `Malformed JSON body: ${error.message}`;
        emitLog({ kind: 'image', route, status, ms: Date.now() - started });
        return sendError(res, status, type, message);
      }
      const model = typeof body.model === 'string' ? body.model.slice(0, 120) : '';
      try {
        const result = await imageHandler(body);
        emitLog({ kind: 'image', route, status: 200, model, account: result.account || '', ms: Date.now() - started });
        return send(res, 200, { created: result.created, data: result.data });
      } catch (error) {
        const status = Number(error && error.status) || 502;
        const type = String((error && (error.code || error.type)) || 'upstream_error');
        const headers = error && error.retryAfter ? { 'Retry-After': String(error.retryAfter) } : undefined;
        emitLog({ kind: 'image', route, status, model, account: (error && error.accountSuffix) || '', ms: Date.now() - started });
        return sendError(res, status, type, (error && error.message) || '图像生成失败', headers);
      }
    }
    emitLog({ route, status: 404, ms: Date.now() - started });
    return sendError(res, 404, 'not_found', `Unknown endpoint: ${req.method} ${route}`);
  });
}

async function start(port = config.DEFAULTS.port, lan = false) {
  if (server) return { port: runningPort, host: runningHost };
  if (startPromise) return startPromise;
  const targetPort = config.validatePort(port);
  const host = lan ? '0.0.0.0' : '127.0.0.1';
  startPromise = new Promise((resolve, reject) => {
    const instance = createServer();
    const onError = (error) => {
      instance.close();
      reject(error);
    };
    instance.once('error', onError);
    instance.listen(targetPort, host, () => {
      instance.removeListener('error', onError);
      server = instance;
      runningPort = targetPort;
      runningHost = host;
      resolve({ port: targetPort, host });
    });
  }).finally(() => { startPromise = null; });
  return startPromise;
}

async function stop() {
  if (!server) return { stopped: false };
  const instance = server;
  server = null;
  runningPort = 0;
  runningHost = '127.0.0.1';
  await new Promise((resolve) => instance.close(() => resolve()));
  return { stopped: true };
}

module.exports = {
  isRunning, port, bindHost, localAddresses,
  setApiKeyProvider, setModelProvider, setLogSink, setImageHandler, hasImageHandler, setChatHandler, hasChatHandler, setResponsesHandler, hasResponsesHandler, setQuotaHandler, hasQuotaHandler,
  start, stop,
};
