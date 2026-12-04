'use strict';

/**
 * 本地 OpenAI 兼容网关。
 *
 * 路由：
 *   GET  /health                 健康检查
 *   GET  /v1/models              模型清单（begamob 两个 + goatchat-image）
 *   POST /v1/chat/completions    对话：goatchat-image → 生图（markdown 图链），其余 → begamob
 *   POST /v1/images/generations  OpenAI images 格式，透传 goatchat 图片 URL
 *
 * 鉴权与 CORS fork 自 pojia-gateway 的 lib/gateway.js（MIT）。
 * 宿主请求带 X-AiCode-Session-Id 头，上游适配器用白名单头，天然不透传。
 */

const http = require('http');
const begamob = require('./begamob');
const goatchat = require('./goatchat');
const config = require('./config');
const sse = require('./sse');
const httpx = require('./http');
const { UpstreamError } = require('./errors');

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const DEFAULT_PORT = 8917;
const DEFAULT_HOST = '127.0.0.1';

// goatchat 图片 CDN：证书经常过期，统一走本机代理下载（仅允许该域名前缀，防开放代理）
const IMAGE_CDN_PREFIX = 'https://assets.goatchat.ai/';

const MODEL_LIST = [
  { id: 'gpt-5-mini', object: 'model', created: 0, owned_by: 'begamob' },
  { id: 'gpt-5', object: 'model', created: 0, owned_by: 'begamob' },
  { id: 'gpt-4o', object: 'model', created: 0, owned_by: 'begamob' },
  { id: 'gpt-4o-mini', object: 'model', created: 0, owned_by: 'begamob' },
  { id: 'gemini-2.5-pro', object: 'model', created: 0, owned_by: 'begamob' },
  { id: 'goatchat-image', object: 'model', created: 0, owned_by: 'goatchat' },
];

let server = null;
let listenPort = 0;
let listenHost = DEFAULT_HOST;
let apiKeys = [];
let starting = null;

// ── 鉴权 ──────────────────────────────────────────────────────

/**
 * 校验 API Key：没配密钥时放行（本机回环自用）；配了就强制校验。
 * 支持 `Authorization: Bearer xxx` 与 `x-api-key: xxx`。
 */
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

function sendError(res, status, message, type, code, retryAfterSec) {
  const headers = { 'Access-Control-Allow-Origin': '*' };
  if (retryAfterSec > 0) headers['Retry-After'] = String(Math.ceil(retryBody(retryAfterSec)));
  const body = Buffer.from(
    JSON.stringify({
      error: {
        message: String(message || '请求失败'),
        type: type || 'proxy_error',
        code: code === undefined ? null : code,
      },
    }),
    'utf8',
  );
  res.writeHead(status, Object.assign({ 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length }, headers));
  res.end(body);
}

function retryBody(sec) {
  return Math.max(1, Math.min(60, Number(sec) || 1));
}

function sendUpstreamError(res, e) {
  if (e instanceof UpstreamError) {
    const retryAfter = e.kind === 'rate_limit' ? (e.retryAfterMs || 5000) / 1000 : 0;
    return sendError(res, e.status, e.message, e.kind, e.kind, retryAfter);
  }
  return sendError(res, 502, String((e && e.message) || e), 'upstream_error');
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

function sseHeaders() {
  return {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  };
}

// ── 路由：模型清单 ────────────────────────────────────────────

function handleModels(req, res) {
  if (!authorized(req)) return sendError(res, 401, 'A valid proxy API key is required');
  sendJson(res, 200, { object: 'list', data: MODEL_LIST });
}

// ── 路由：对话 ────────────────────────────────────────────────

async function handleChat(req, res, rawBody) {
  if (!authorized(req)) return sendError(res, 401, 'A valid proxy API key is required');

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch (e) {
    return sendError(res, 400, '请求体不是合法 JSON', 'invalid_request_error');
  }

  const model = String((payload && payload.model) || '');
  const messages = Array.isArray(payload && payload.messages) ? payload.messages : [];
  if (messages.length === 0) {
    return sendError(res, 400, 'messages 不能为空', 'invalid_request_error');
  }

  const streaming = payload.stream === true;
  const cfg = config.read();

  let aggregator = null;
  if (!streaming) aggregator = sse.createAggregator(model || begamob.DEFAULT_MODEL);

  let headersSent = false;
  let doneSent = false;

  const writeFrame = (frameStr) => {
    if (aggregator) {
      aggregator.push([frameStr]);
      return;
    }
    if (!headersSent) {
      res.writeHead(200, sseHeaders());
      headersSent = true;
    }
    if (frameStr === '[DONE]') {
      res.write('data: [DONE]\n\n');
      doneSent = true;
    } else {
      res.write(`data: ${frameStr}\n\n`);
    }
  };

  try {
    if (model === 'goatchat-image') {
      await chatViaImage(messages, writeFrame, aggregator, res);
    } else {
      await begamob.chat({
        messages,
        model,
        tools: payload.tools,
        nudgeEnabled: cfg.nudgeEnabled !== false,
        nudgeText: cfg.nudgeText || config.DEFAULT_NUDGE_TEXT,
        onFrame: writeFrame,
      });
    }

    if (aggregator) {
      if (aggregator.isEmpty()) {
        return sendError(res, 502, '上游返回了空内容', 'upstream_error');
      }
      return sendJson(res, 200, aggregator.result());
    }

    if (!headersSent) {
      res.writeHead(200, sseHeaders());
      headersSent = true;
    }
    if (!doneSent) res.write('data: [DONE]\n\n');
    res.end();
  } catch (e) {
    if (!headersSent || aggregator) {
      return sendUpstreamError(res, e);
    }
    // 流已开始：无法改状态码，截断交给客户端
    try {
      res.end();
    } catch (e2) {
      // 连接已断
    }
  }
}

/** goatchat-image 聊天生图：最后一条 user 消息为 prompt，回 markdown 图链。 */
async function chatViaImage(messages, writeFrame, aggregator, res) {
  let prompt = '';
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i] && messages[i].role === 'user') {
      prompt = textOf(messages[i].content);
      break;
    }
  }
  if (!prompt) {
    return sendError(res, 400, 'goatchat-image 需要至少一条 user 消息作为提示词', 'invalid_request_error');
  }

  const imgs = await goatchat.generateImage(prompt, 1);
  const content = imgs.map((img) => `![generated image](${toProxyUrl(img.url)})`).join('\n\n');

  if (aggregator) {
    aggregator.push([imageChunk(content, false), imageChunk('', true)]);
    return;
  }
  writeFrame(imageChunk(content, false));
  writeFrame(imageChunk('', true));
  writeFrame('[DONE]');
}

function imageChunk(content, finish) {
  return JSON.stringify({
    id: sse.newId('chatcmpl'),
    object: 'chat.completion.chunk',
    created: Math.floor(Date.now() / 1000),
    model: 'goatchat-image',
    choices: [
      {
        index: 0,
        delta: finish ? {} : { role: 'assistant', content },
        finish_reason: finish ? 'stop' : null,
      },
    ],
  });
}

function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n');
  }
  return '';
}

// ── 路由：images/generations ──────────────────────────────────

async function handleImages(req, res, rawBody) {
  if (!authorized(req)) return sendError(res, 401, 'A valid proxy API key is required');

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch (e) {
    return sendError(res, 400, '请求体不是合法 JSON', 'invalid_request_error');
  }

  const prompt = String((payload && payload.prompt) || '').trim();
  if (!prompt) return sendError(res, 400, 'prompt 不能为空', 'invalid_request_error');
  const n = Math.max(1, Math.min(4, Number(payload.n) || 1));
  const fmt = String(payload.response_format || '').toLowerCase();

  try {
    const imgs = await goatchat.generateImage(prompt, n);
    const data = [];
    for (const img of imgs) {
      if (fmt === 'b64_json') {
        const bin = await downloadImage(img.url);
        data.push({ b64_json: bin.toString('base64'), revised_prompt: img.revised_prompt });
      } else {
        // url 形式也指向本机代理：assets.goatchat.ai 证书过期，宿主直连下载会失败
        data.push({ url: toProxyUrl(img.url), revised_prompt: img.revised_prompt });
      }
    }
    sendJson(res, 200, { created: Math.floor(Date.now() / 1000), data });
  } catch (e) {
    sendUpstreamError(res, e);
  }
}

/** 把 goatchat CDN 图片 URL 换成网关代理 URL（聊天图链与 url 形式共用）。 */
function toProxyUrl(imageUrl) {
  const raw = String(imageUrl || '');
  if (!raw.startsWith(IMAGE_CDN_PREFIX)) return raw;
  return `http://127.0.0.1:${port() || DEFAULT_PORT}/proxy/image?url=${encodeURIComponent(raw)}`;
}

/** 代理下载 goatchat CDN 图片：域名白名单 + 放宽证书校验（仅此一处）。 */
async function proxyImage(req, res, rawUrl) {
  const target = String(rawUrl || '');
  if (!target.startsWith(IMAGE_CDN_PREFIX)) {
    return sendError(res, 403, '仅允许代理 goatchat 图片', 'forbidden');
  }
  try {
    const bin = await downloadImage(target);
    res.writeHead(200, {
      'Content-Type': sniffImageMime(bin),
      'Content-Length': bin.length,
      'Cache-Control': 'public, max-age=86400',
    });
    res.end(bin);
  } catch (e) {
    sendUpstreamError(res, e);
  }
}

/** 按魔数嗅探图片 MIME（CDN 返回头不可信，曾出现 PNG 数据标 image/jpeg）。 */
function sniffImageMime(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 12 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
  return 'application/octet-stream';
}

async function downloadImage(url) {
  const res = await httpx.request({ method: 'GET', url, timeout: 120000, rejectUnauthorized: true });
  if (res.status !== 200) throw new UpstreamError('upstream', `图片下载失败 HTTP ${res.status}`);
  return res.raw;
}

// ── 服务生命周期 ──────────────────────────────────────────────

function createHandler() {
  return async (req, res) => {
    // CORS 预检：浏览器里调试时会用上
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
          service: 'gpt-gateway',
          models: MODEL_LIST.length,
          uptime: Math.floor(process.uptime()),
        });
      }
      if (req.method === 'GET' && url === '/v1/models') return handleModels(req, res);
      if (req.method === 'GET' && url === '/proxy/image') {
        const target = new URL('http://x' + (req.url || '')).searchParams.get('url') || '';
        return proxyImage(req, res, target);
      }
      if (req.method === 'POST' && url === '/v1/chat/completions') {
        const body = await readBody(req);
        return handleChat(req, res, body);
      }
      if (req.method === 'POST' && url === '/v1/images/generations') {
        const body = await readBody(req);
        return handleImages(req, res, body);
      }
      return sendError(res, 404, `未知路由 ${req.method} ${url}`, 'not_found');
    } catch (e) {
      if (!res.headersSent) sendError(res, 500, e.message || '内部错误');
    }
  };
}

/**
 * 启动网关。
 *
 * 并发去重：autoStart / agent.request.started 钩子 / save_config 重启可能同时调进来，
 * 共用同一个 starting Promise，第二次进入时等第一次的结果，避免两个 listen 撞 EADDRINUSE。
 * 端口占用做一次 500ms 重试（stop 的 closeAllConnections 之后端口可能尚未完全释放）。
 *
 * @param {number} port 监听端口
 * @param {string[]} keys 访问令牌（空数组 = 本机免鉴权）
 * @param {string} host 监听地址：127.0.0.1（默认）或 0.0.0.0（局网模式）
 */
function start(port, keys, host) {
  if (server) return Promise.resolve({ port: listenPort, host: listenHost, already: true });
  if (starting) return starting;

  apiKeys = Array.isArray(keys) ? keys : [];
  const p = Number(port) || DEFAULT_PORT;
  const h = String(host || DEFAULT_HOST);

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
        resolve({ port: p, host: h });
      });
    });

  starting = run()
    .catch((e) => {
      if (e.code !== 'EADDRINUSE') throw e;
      // 端口刚被释放但内核尚未回收，500ms 后重试一次
      return new Promise((resolve, reject) => setTimeout(resolve, 500)).then(run).catch((e2) => {
        throw new Error(e2.code === 'EADDRINUSE' ? `端口 ${p} 已被占用，可换 ${p + 1}～${p + 10} 之间的空闲端口重试` : e2.message);
      });
    })
    .finally(() => {
      starting = null;
    });
  return starting;
}

/**
 * 停止网关。
 *
 * close() 只停监听、不关已有连接，1s 兜底会让 restart 时端口可能未释放；
 * closeAllConnections（Node 18+）主动切断存活连接，并等 close 回调真正落地。
 */
function stop() {
  return new Promise((resolve) => {
    if (starting) {
      // 有启动在途：等它落地（成功或失败）再关，避免 stop 返回后 server 又冒出来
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
    } catch (e) {
      // 旧版本 node 没有该方法，靠 close 回调兜底
    }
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
  toProxyUrl,
  downloadImage,
  sniffImageMime,
  MODEL_LIST,
};
