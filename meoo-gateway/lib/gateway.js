'use strict';

/**
 * 本地 OpenAI 兼容网关。
 *
 *   GET  /health               健康检查
 *   GET  /v1/models            模型清单（动态目录，ID 带 `@Meoo（秒悟）` 后缀）
 *   GET  /v1/me                账号与积分概览
 *   POST /v1/chat/completions  对话（流式/非流式），账号池调度 + failover
 *
 * 职责划分：
 *   · 调度与冷却 → lib/dispatch.js
 *   · 模型目录   → lib/models.js
 *   · 调用日志   → lib/logs.js
 *   · 本文件只做 HTTP 路由与对话主流程。
 *
 * 与 pojia 骨架的关键差异：Meoo 兼容网关本身就是 OpenAI 格式，对话按上游
 * content-type 原样透传（SSE / JSON），不做帧翻译。
 */

const http = require('http');
const crypto = require('crypto');
const config = require('./config');
const accounts = require('./accounts');
const registry = require('./registry');
const dispatch = require('./dispatch');
const models = require('./models');
const calllog = require('./logs');

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const DEFAULT_PORT = 19011;
const MAX_SWITCHES = 2;

let server = null;
let listenPort = 0;
let listenHost = '127.0.0.1';
let apiKeys = [];
let starting = null;

// ── 鉴权 ──────────────────────────────────────────────────────

function presentedKey(req) {
  const header = String(req.headers.authorization || '');
  if (header) {
    const idx = header.indexOf(' ');
    if (idx > 0 && header.slice(0, idx).toLowerCase() === 'bearer') return header.slice(idx + 1).trim();
  }
  return String(req.headers['x-api-key'] || '').trim();
}

function authorized(req) {
  const expected = apiKeys.filter((k) => String(k || '').trim());
  if (expected.length === 0) return true;
  const presented = presentedKey(req);
  if (!presented) return false;
  return expected.includes(presented);
}

// ── 响应工具 ──────────────────────────────────────────────────

function sendJson(res, status, obj, headers) {
  if (res.destroyed || res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(
    status,
    Object.assign(
      { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, 'Access-Control-Allow-Origin': '*' },
      headers || {},
    ),
  );
  res.end(body);
}

function sendError(res, status, message, type, code, headers) {
  if (res.headersSent) {
    // 已发过响应头（流式已吐帧）：不能再 writeHead，直接干净收尾
    try {
      res.end();
    } catch (e) {}
    return;
  }
  sendJson(
    res,
    status,
    { error: { message: String(message || '请求失败'), type: type || 'proxy_error', code: code === undefined ? null : code } },
    headers,
  );
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let tooLarge = false;
    req.on('data', (c) => {
      size += c.length;
      if (tooLarge) return; // 已超限：继续读完不堆积，避免断连导致客户端拿不到 413
      if (size > MAX_BODY_BYTES) {
        tooLarge = true;
        chunks.length = 0;
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (tooLarge) reject(new Error('请求体过大'));
      else resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', reject);
    req.on('close', () => {
      if (!req.complete && !tooLarge) reject(new Error('请求已中断'));
    });
  });
}

// ── 429 退避头 ────────────────────────────────────────────────

function retryAfterHeader(ms) {
  if (!(ms > 0)) return undefined;
  return { 'Retry-After': String(Math.max(1, Math.ceil(ms / 1000))) };
}

// ── 路由：健康检查 ────────────────────────────────────────────

function handleHealth(res) {
  sendJson(res, 200, {
    ok: true,
    service: 'meoo-gateway',
    accounts: registry.listAccounts('meoo').length,
    uptime: Math.floor(process.uptime()),
  });
}

// ── 路由：模型清单 ────────────────────────────────────────────

async function handleModels(req, res) {
  if (!authorized(req)) return sendError(res, 401, '访问密钥不匹配：请在插件页复制「访问密钥」填进宿主提供商');
  if (config.isDisabled('meoo')) return sendJson(res, 200, { object: 'list', data: [] });

  const account = dispatch.pickAccount(null, null) || registry.listAccounts('meoo').find((a) => a.enabled !== false);
  if (!account) return sendJson(res, 200, { object: 'list', data: [] });

  const provider = registry.provider('meoo');
  if (!provider) return sendJson(res, 200, { object: 'list', data: [] });

  const { models: catalog, error } = await models.getCatalog({
    accountsList: registry.listAccounts('meoo'),
    fetchModels: () => provider.fetchModels(account),
    allowList: config.getModels('meoo'),
  });
  if (error) accounts.log('warn', `模型目录：${error}`);
  sendJson(res, 200, { object: 'list', data: catalog.map(models.toHostModel) });
}

// ── 路由：账号概览 ────────────────────────────────────────────

function handleMe(req, res) {
  if (!authorized(req)) return sendError(res, 401, '访问密钥不匹配');
  const list = registry.listAccounts('meoo');
  sendJson(res, 200, {
    object: 'proxy.me',
    accounts: list.map(accounts.publicView),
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

function upstreamHeaders(type) {
  if (type === 'json') return { 'Content-Type': 'application/json; charset=utf-8', 'Access-Control-Allow-Origin': '*' };
  return {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  };
}

function contentTypeOf(headers) {
  const ct = String((headers && headers['content-type']) || '').toLowerCase();
  if (ct.includes('application/json')) return 'json';
  return 'sse';
}

/** Retry-After（秒或 HTTP 日期）→ 毫秒；无或非法返回 0。 */
function parseRetryAfter(headers) {
  if (!headers) return 0;
  const raw = headers['retry-after'];
  if (raw === undefined || raw === null || raw === '') return 0;
  const asNum = Number(raw);
  if (Number.isFinite(asNum) && asNum >= 0) return Math.round(asNum * 1000);
  const asDate = Date.parse(String(raw));
  if (Number.isFinite(asDate)) {
    const ms = asDate - Date.now();
    return ms > 0 ? ms : 0;
  }
  return 0;
}

async function handleChat(req, res, rawBody) {
  // 调用日志：请求级统计，收尾一次性写进日志环。注册在鉴权/解析/404 之前，
  // 所以「key 不对」「无账号」「坏请求」都会留一条。
  let logged = false;
  let switched = 0;
  let firstFrameAt = 0;
  const requestStartedAt = Date.now();
  let usedAccount = '';
  let lastError = null;
  let logModel = '';
  let logStream = false;
  const logCall = (overrideStatus) => {
    if (logged) return;
    logged = true;
    calllog.push({
      model: logModel,
      stream: logStream,
      status: overrideStatus || res.statusCode || 0,
      ms: Date.now() - requestStartedAt,
      ttftMs: firstFrameAt ? firstFrameAt - requestStartedAt : 0,
      switches: switched,
      account: usedAccount,
      ...(lastError ? { error: String(lastError.message || '').slice(0, 240) } : {}),
    });
  };
  res.on('error', () => {});
  res.on('finish', () => logCall());
  res.on('close', () => logCall(res.writableFinished ? undefined : 499));

  if (!authorized(req)) return sendError(res, 401, '访问密钥不匹配：请在插件页复制「访问密钥」填进宿主提供商');
  if (config.isDisabled('meoo')) return sendError(res, 503, 'Meoo 供应商已在插件里禁用', 'provider_disabled');

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch (e) {
    logCall(400);
    return sendError(res, 400, '请求体不是合法 JSON', 'invalid_request_error');
  }
  if (!payload || typeof payload !== 'object') {
    logCall(400);
    return sendError(res, 400, '请求体不是 JSON 对象', 'invalid_request_error');
  }

  const model = models.stripOwnerSuffix(payload.model);
  logModel = model || '';
  logStream = payload.stream === true;
  const inner = Object.assign({}, payload, model ? { model } : {});
  const innerText = JSON.stringify(inner);

  const provider = registry.provider('meoo');
  if (!provider) {
    logCall(404);
    return sendError(res, 404, 'Meoo provider 未注册', 'model_not_found');
  }

  const all = registry.listAccounts('meoo');
  const usable = dispatch.pickable(model);
  if (usable.length === 0) {
    // 有可用号但都在冷却：回 429 + Retry-After 让宿主退避（404 会被宿主当成模型不存在而剔掉）
    const serviceable = all.filter((a) => a.enabled !== false && a.valid !== 'invalid');
    if (serviceable.length > 0) {
      const until = dispatch.nextCooldownAt(serviceable, model);
      if (until > 0) {
        logCall(429);
        return sendError(res, 429, '所有账号均在冷却中（上游限流），请稍后重试', 'rate_limit', null, retryAfterHeader(until - Date.now()));
      }
    }
    let reason;
    if (all.length === 0) reason = '没有可用账号';
    else if (all.every((a) => a.valid === 'invalid')) reason = '账号已失效，请在插件里重新登录';
    else if (all.every((a) => a.enabled === false)) reason = '账号已停用，请在插件里重新启用';
    else reason = '账号不可用，请在插件里检查账号状态';
    logCall(404);
    return sendError(res, 404, `Meoo（秒悟）：${reason}`, 'model_not_found');
  }

  let clientAborted = false;
  const abortController = typeof AbortController === 'function' ? new AbortController() : null;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientAborted = true;
      if (abortController) abortController.abort();
    }
  });

  const excluded = new Set();
  let headersSent = false;
  let upstreamType = 'sse';
  let account;
  while ((account = dispatch.pickAccount(excluded, model))) {
    usedAccount = String(account.uid).slice(-4);
    headersSent = false;
    upstreamType = 'sse';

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
      const result = await provider.chatStream(account, innerText, emitChunk, {
        signal: abortController && abortController.signal,
        onHeaders: (h) => {
          upstreamType = contentTypeOf(h);
        },
      });

      if (clientAborted) return;

      if (result.error) {
        const errStatus = result.error.status || 502;
        lastError = { status: errStatus, message: result.error.message };

        // 冷却 / 标失效：不管能不能换号都生效（单号也能进冷却/标失效）
        if (errStatus === 401) {
          dispatch.markInvalid(account.uid); // 401 确定失效
        } else if (errStatus === 403) {
          const cd = dispatch.rateLimitCooldownMs(parseRetryAfter(result.headers));
          dispatch.cooldown(account.uid, cd || dispatch.NETWORK_COOLDOWN_MS); // 403 可能 WAF，只冷却不标失效
        } else if (errStatus === 429) {
          const cd = dispatch.rateLimitCooldownMs(parseRetryAfter(result.headers));
          dispatch.modelCooldown(account.uid, model, cd); // 429 只冷这个模型
        } else if (errStatus >= 500 || errStatus === 0 || errStatus === 504) {
          dispatch.cooldown(account.uid, dispatch.NETWORK_COOLDOWN_MS); // 5xx/网络：短冷却
        }

        if (!headersSent && switchableStatus(errStatus) && switched < MAX_SWITCHES && dispatch.pickable(model).length > 0) {
          excluded.add(account.uid);
          switched++;
          continue;
        }
        return sendError(res, errStatus, lastError.message, 'upstream_error', errStatus, retryAfterHeader(parseRetryAfter(result.headers)));
      }

      // 成功：没有可换号判断了，直接收尾
      if (!headersSent) {
        firstFrameAt = firstFrameAt || Date.now();
        res.writeHead(200, upstreamHeaders(upstreamType));
        headersSent = true;
      }
      res.end();
      return;
    } catch (e) {
      accounts.log('error', `对话失败：${String(e.message || e).slice(0, 240)}`);
      lastError = { status: 502, message: e.message || '上游请求失败' };
      if (!headersSent && switched < MAX_SWITCHES) {
        excluded.add(account.uid);
        switched++;
        continue;
      }
      return sendError(res, 502, e.message || '上游请求失败', 'upstream_error');
    }
  }

  if (lastError) {
    return sendError(res, lastError.status, lastError.message, 'upstream_error', lastError.status);
  }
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
      if (req.method === 'GET' && (url === '/health' || url === '/')) return handleHealth(res);
      if (req.method === 'GET' && url === '/v1/models') return handleModels(req, res);
      if (req.method === 'GET' && url === '/v1/me') return handleMe(req, res);
      if (req.method === 'POST' && url === '/v1/chat/completions') {
        const body = await readBody(req);
        return handleChat(req, res, body);
      }
      return sendError(res, 404, `未知路由 ${req.method} ${url}`, 'not_found');
    } catch (e) {
      accounts.log('error', `处理 ${url} 失败：${e.message}`);
      if (!res.headersSent) {
        const tooLarge = /请求体过大/.test(String(e.message || ''));
        sendError(res, tooLarge ? 413 : 500, e.message || '内部错误', tooLarge ? 'request_too_large' : 'proxy_error');
      }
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
    const closedPort = listenPort;
    server = null;
    listenPort = 0;
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      accounts.log('info', `网关已停止（端口 ${closedPort}）`);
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
  DEFAULT_PORT,
  OWNER: models.OWNER,
};
