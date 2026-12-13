'use strict';

/**
 * 本地 OpenAI 兼容网关。
 *
 * 路由：
 *   GET  /health                 健康检查
 *   GET  /v1/models              模型清单（源自 Meoo 项目 AK 目录，带 `@Meoo（秒悟）` 后缀）
 *   GET  /v1/me                  账号与积分概览
 *   POST /v1/chat/completions    对话：透传 Meoo 兼容网关（流式 SSE 或非流式 JSON）
 *
 * 与 pojia 版的关键差异：Meoo 的兼容网关本身就是 OpenAI 格式，所以对话不再做
 * 帧翻译，直接按上游 content-type 原样回传给客户端；failover、冷却、模型 ID
 * 编解码沿用 pojia 骨架。
 */

const http = require('http');
const crypto = require('crypto');
const registry = require('./registry');
const config = require('./config');
const accounts = require('./accounts');

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const DEFAULT_PORT = 19011;

let server = null;
let listenPort = 0;
let listenHost = '127.0.0.1';
let apiKeys = [];
let starting = null;

// ── 鉴权 ──────────────────────────────────────────────────────

function authorized(req) {
  const expected = apiKeys.filter((k) => String(k || '').trim());
  if (expected.length === 0) return true;
  const header = String(req.headers.authorization || '');
  let presented = '';
  if (header) {
    const idx = header.indexOf(' ');
    if (idx > 0 && header.slice(0, idx).toLowerCase() === 'bearer') {
      presented = header.slice(idx + 1).trim();
    }
  }
  if (!presented) presented = String(req.headers['x-api-key'] || '').trim();
  if (!presented) return false;
  return expected.includes(presented);
}

// ── 响应工具 ──────────────────────────────────────────────────

function sendJson(res, status, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Access-Control-Allow-Origin': '*',
  });
  res.end(body);
}

function sendError(res, status, message, type, code) {
  sendJson(res, status, {
    error: {
      message: String(message || '请求失败'),
      type: type || 'proxy_error',
      code: code === undefined ? null : code,
    },
  });
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        reject(new Error('请求体过大'));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// ── 模型 ID 编解码 ────────────────────────────────────────────

const OWNER = 'Meoo（秒悟）';

function publicId(modelId) {
  return `${modelId}@${OWNER}`;
}

function splitModelId(raw) {
  const text = String(raw || '');
  const at = text.lastIndexOf('@');
  if (at <= 0) return { model: text, owner: '' };
  return { model: text.slice(0, at), owner: text.slice(at + 1) };
}

// ── 路由：模型清单 ────────────────────────────────────────────

let modelsCache = { sig: '', data: [], at: 0 };
const MODELS_CACHE_TTL = 5 * 60 * 1000;

function accountsSignature() {
  const parts = [];
  registry.pool.forEach((bucket) => {
    for (const a of bucket) {
      parts.push(`${a.providerId}:${a.uid}:${a.valid || ''}:${a.enabled !== false ? 1 : 0}`);
    }
  });
  parts.push('models:' + JSON.stringify(config.read().enabledModels || {}));
  return parts.join('|');
}

async function handleModels(req, res) {
  if (!authorized(req)) return sendError(res, 401, 'A valid proxy API key is required');

  const sig = accountsSignature();
  if (modelsCache.sig === sig && Date.now() - modelsCache.at < MODELS_CACHE_TTL) {
    return sendJson(res, 200, { object: 'list', data: modelsCache.data });
  }

  const provider = registry.provider('meoo');
  const account = registry.pickAccount('meoo');
  if (!provider || !account) {
    modelsCache = { sig, data: [], at: Date.now() };
    return sendJson(res, 200, { object: 'list', data: [] });
  }

  let data = [];
  try {
    const list = await provider.fetchModels(account);
    const allow = config.getModels('meoo');
    const picked = allow.length === 0 ? list : list.filter((m) => allow.includes(m.id));
    data = picked.map((m) => ({
      id: publicId(m.id),
      object: 'model',
      created: 0,
      owned_by: OWNER,
      provider: 'meoo',
      name: m.name || m.id,
      context_length: m.contextWindow || 0,
      context_window: m.contextWindow || 0,
      max_context_tokens: m.contextWindow || 0,
      capabilities: { tools: m.supportsTools === true, tool_calls: m.supportsTools === true, reasoning: m.supportsReasoning === true, thinking: m.supportsReasoning === true },
      supports_tools: m.supportsTools === true,
      supports_reasoning: m.supportsReasoning === true,
    }));
    if (data.length === 0) accounts.log('warn', 'Meoo 模型目录返回 0 条或被白名单过滤');
  } catch (e) {
    accounts.log('warn', `Meoo 模型目录失败：${e.message}`);
  }
  modelsCache = { sig, data, at: Date.now() };
  sendJson(res, 200, { object: 'list', data });
}

// ── 路由：账号概览 ────────────────────────────────────────────

function handleMe(req, res) {
  if (!authorized(req)) return sendError(res, 401, 'A valid proxy API key is required');
  const list = registry.listAccounts('meoo');
  sendJson(res, 200, {
    object: 'proxy.me',
    providers: [
      {
        id: 'meoo',
        name: OWNER,
        accounts: list.length,
        enabled: list.filter((a) => a.enabled !== false).length,
        capabilities: ['creditRefresh', 'checkin'],
      },
    ],
    listenPort,
    uptime: Math.floor(process.uptime()),
  });
}

// ── 路由：对话 ────────────────────────────────────────────────

function switchableStatus(status) {
  const s = Number(status);
  if (!s) return true;
  return s === 401 || s === 403 || s === 429 || s >= 500;
}

function cooldownForStatus(status) {
  const s = Number(status);
  return s === 429 || s === 403 ? 600000 : 0;
}

async function handleChat(req, res, rawBody) {
  const reqId = 'req-' + crypto.randomBytes(3).toString('hex');
  const startedAt = Date.now();
  let firstFrameAt = 0;
  let servedModel = '';
  let servedAccount = '';
  let switched = 0;
  let lastError = null;
  let reqLogged = false;
  const logRequest = (overrideStatus) => {
    if (reqLogged) return;
    reqLogged = true;
    const status = overrideStatus || res.statusCode || 0;
    const bits = [`[${reqId}] 对话 ${status}`];
    if (servedModel) bits.push(`meoo/${servedModel}`);
    if (servedAccount) bits.push(`账号 ${servedAccount}`);
    const ms = Date.now() - startedAt;
    bits.push((ms / 1000).toFixed(1) + 's' + (firstFrameAt ? `（首字 ${((firstFrameAt - startedAt) / 1000).toFixed(1)}s）` : ''));
    if (status >= 400 && lastError && lastError.message) bits.push(String(lastError.message).slice(0, 120));
    if (switched) bits.push(`重试 ${switched} 次`);
    accounts.log(status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info', bits.join(' · '));
  };
  res.on('finish', () => logRequest());
  res.on('close', () => logRequest(res.writableFinished ? undefined : 499));

  if (!authorized(req)) return sendError(res, 401, 'A valid proxy API key is required');

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch (e) {
    return sendError(res, 400, '请求体不是合法 JSON', 'invalid_request_error');
  }

  const { model } = splitModelId(payload.model);
  servedModel = model || '';
  const inner = Object.assign({}, payload, model ? { model } : {});
  const innerText = JSON.stringify(inner);

  const provider = registry.provider('meoo');
  if (!provider) return sendError(res, 404, 'Meoo provider 未注册', 'model_not_found');

  const usable = registry.listAccounts('meoo').filter((a) => a.enabled !== false && a.valid !== 'invalid');
  if (usable.length === 0) {
    const all = registry.listAccounts('meoo');
    let reason;
    if (all.length === 0) reason = '没有可用账号';
    else if (all.every((a) => a.valid === 'invalid')) reason = '账号已失效，请在插件里重新登录';
    else if (all.every((a) => a.enabled === false)) reason = '账号已停用，请在插件里重新启用';
    else reason = '账号不可用，请在插件里检查账号状态';
    return sendError(res, 404, `Meoo（秒悟）：${reason}`, 'model_not_found');
  }

  const maxSwitches = Math.min(usable.length - 1, 2);
  const excluded = new Set();

  let clientAborted = false;
  const abortController = typeof AbortController === 'function' ? new AbortController() : null;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientAborted = true;
      if (abortController) abortController.abort();
    }
  });

  let account;
  while ((account = registry.pickAccount('meoo', { exclude: excluded })) && !excluded.has(account.uid)) {
    servedAccount = String(account.uid).slice(-4);

    let headersSent = false;
    let upstreamType = 'sse';

    const emitChunk = (chunk) => {
      if (clientAborted || res.destroyed) return;
      if (!headersSent) {
        firstFrameAt = Date.now();
        res.writeHead(200, upstreamHeaders(upstreamType));
        headersSent = true;
      }
      res.write(chunk);
    };

    try {
      const result = await provider.chatStream(
        account,
        innerText,
        emitChunk,
        {
          signal: abortController && abortController.signal,
          onHeaders: (h) => {
            upstreamType = contentTypeOf(h);
          },
        },
      );

      if (clientAborted) return;

      if (result.error) {
        lastError = { status: result.error.status || 502, message: result.error.message };
        if (!headersSent && switchableStatus(result.error.status) && switched < maxSwitches) {
          const cd = cooldownForStatus(result.error.status);
          if (cd) registry.cooldown('meoo', account.uid, cd);
          if (result.error.status === 401 || result.error.status === 403) {
            account.valid = 'invalid';
            account.checkedAt = Date.now();
            registry.savePool();
          }
          excluded.add(account.uid);
          switched++;
          accounts.log('info', `[${reqId}] Meoo 账号请求失败（${result.error.status || '网络'}），换号重试 ${switched}/${maxSwitches}`);
          continue;
        }
        return sendError(res, lastError.status, lastError.message, 'upstream_error');
      }

      // 成功：若还没发过头（空流），补一个 200 空 body
      if (!headersSent) {
        res.writeHead(200, upstreamHeaders(upstreamType));
        headersSent = true;
      }
      res.end();
      return;
    } catch (e) {
      accounts.log('error', `[${reqId}] Meoo 对话失败：${String(e.message || e).slice(0, 240)}`);
      lastError = { status: 502, message: e.message || '上游请求失败' };
      if (!headersSent && switched < maxSwitches) {
        excluded.add(account.uid);
        switched++;
        continue;
      }
      if (!headersSent) {
        sendError(res, 502, e.message || '上游请求失败', 'upstream_error');
      } else {
        try {
          res.end();
        } catch (e2) {}
      }
      return;
    }
  }

  if (lastError) return sendError(res, lastError.status, lastError.message, 'upstream_error', lastError.status);
}

function contentTypeOf(headers) {
  const ct = String((headers && headers['content-type']) || '').toLowerCase();
  if (ct.includes('text/event-stream')) return 'sse';
  if (ct.includes('application/json')) return 'json';
  return 'sse';
}

function upstreamHeaders(type) {
  if (type === 'json') {
    return { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' };
  }
  return {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  };
}

// ── 服务生命周期 ──────────────────────────────────────────────

function createHandler() {
  return async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, x-api-key',
      });
      res.end();
      return;
    }

    const url = String(req.url || '/').split('?')[0];

    try {
      if (req.method === 'GET' && (url === '/health' || url === '/')) {
        return sendJson(res, 200, {
          ok: true,
          service: 'meoo-gateway',
          accounts: registry.listAccounts('meoo').length,
        });
      }
      if (req.method === 'GET' && url === '/v1/models') return handleModels(req, res);
      if (req.method === 'GET' && url === '/v1/me') return handleMe(req, res);
      if (req.method === 'POST' && url === '/v1/chat/completions') {
        const body = await readBody(req);
        return handleChat(req, res, body);
      }
      return sendError(res, 404, `未知路由 ${req.method} ${url}`, 'not_found');
    } catch (e) {
      accounts.log('error', `处理 ${url} 失败：${e.message}`);
      if (!res.headersSent) sendError(res, 500, e.message || '内部错误');
    }
  };
}

function start(port, keys, host) {
  if (server) return Promise.resolve({ port: listenPort, host: listenHost, already: true });
  if (starting) return starting;

  apiKeys = Array.isArray(keys) ? keys : [];
  const p = Number(port) || DEFAULT_PORT;
  const h = String(host || '127.0.0.1');

  const run = () =>
    new Promise((resolve, reject) => {
      const instance = http.createServer(createHandler());
      instance.on('error', (e) => {
        server = null;
        listenPort = 0;
        reject(e);
      });
      instance.listen(p, h, () => {
        server = instance;
        listenPort = p;
        listenHost = h;
        accounts.log('info', `网关已启动：http://${h}:${p}/v1`);
        resolve({ port: p, host: h });
      });
    });

  starting = run()
    .catch((e) => {
      if (e.code !== 'EADDRINUSE') throw e;
      return new Promise((resolve) => setTimeout(resolve, 500)).then(run).catch((e2) => {
        throw new Error(e2.code === 'EADDRINUSE' ? `端口 ${p} 已被占用，可换 ${p + 1}～${p + 10} 之间的空闲端口重试` : e2.message);
      });
    })
    .finally(() => {
      starting = null;
    });
  return starting;
}

function stop() {
  return new Promise((resolve) => {
    if (starting) {
      starting.then(
        () => resolve(closeServer()),
        () => resolve({ stopped: false }),
      );
      return;
    }
    resolve(closeServer());
  });
}

function closeServer() {
  return new Promise((resolve) => {
    if (!server) return resolve({ stopped: false });
    const instance = server;
    server = null;
    listenPort = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve({ stopped: true });
    };
    try {
      instance.closeAllConnections?.();
    } catch (e) {}
    instance.close(finish);
    setTimeout(finish, 2000);
  });
}

function isRunning() {
  return server !== null;
}

function port() {
  return listenPort;
}

function host() {
  return listenHost;
}

function setApiKeys(keys) {
  apiKeys = Array.isArray(keys) ? keys : [];
}

module.exports = {
  start,
  stop,
  isRunning,
  port,
  host,
  setApiKeys,
  publicId,
  splitModelId,
  DEFAULT_PORT,
  OWNER,
};
