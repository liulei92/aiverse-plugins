'use strict';

/**
 * 本地 OpenAI 兼容网关（星辰 Xing-Image2.0 + Xing-Video2.0）。
 *
 * 路由：
 *   GET  /health                 健康检查
 *   GET  /v1/models              模型清单（xing-image、xing-video）
 *   POST /v1/chat/completions    模型 xing-image：最后一条 user 消息为 prompt → 生图 → markdown 图链
 *   POST /v1/images/generations OpenAI images 格式：prompt 必填，n（batch_size），size → resolution_ratio
 *   POST /v1/videos/generations  视频提交（文生视频 / 首帧 / 首尾帧），返回 task_id
 *   GET  /v1/videos/{task_id}    视频任务查询，成功后返回代理视频地址
 *   GET  /proxy/image?url=       图片代理（仅星辰文件域前缀，防开放代理）
 *   GET  /proxy/video?url=       视频流式代理（仅星辰文件域前缀，中转 mp4）
 *
 * 鉴权、CORS、启动/停止生命周期 fork 自 gpt-gateway 的 lib/gateway.js（MIT）。
 * 宿主请求带 X-AiCode-Session-Id 头，上游适配器用白名单头，天然不透传。
 */

const http = require('http');
const httpx = require('./http');
const teleai = require('./teleai');
const teleaiVideo = require('./teleai-video');
const config = require('./config');
const sse = require('./sse');
const logger = require('./logger');
const { UpstreamError } = require('./errors');

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const DEFAULT_PORT = 8927;
const DEFAULT_HOST = '127.0.0.1';

// 星辰签名文件域：代理仅允许此前缀，防开放代理（图片与视频同一前缀）
const IMAGE_FILE_PREFIX = 'https://api-maas.teleai.com.cn/aipaas-file/lm/';
const VIDEO_FILE_PREFIX = IMAGE_FILE_PREFIX;

const MODEL_LIST = [
  { id: 'xing-image', object: 'model', created: 0, owned_by: 'teleai' },
  { id: 'xing-video', object: 'model', created: 0, owned_by: 'teleai' },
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
  if (retryAfterSec > 0) headers['Retry-After'] = String(Math.max(1, Math.min(60, Number(retryAfterSec) || 1)));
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

/** 从配置组装 teleai.generateImage 的选项。 */
function teleaiOptions(quality) {
  const cfg = config.read();
  return {
    n: 1,
    quality: quality || cfg.quality || 'normal',
    apiKey: cfg.apiKey || '',
    appId: cfg.appId || '',
    deviceUuid: cfg.deviceUuid || '',
  };
}

async function handleChat(req, res, rawBody) {
  if (!authorized(req)) return sendError(res, 401, 'A valid proxy API key is required');

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch (e) {
    return sendError(res, 400, '请求体不是合法 JSON', 'invalid_request_error');
  }

  const model = String((payload && payload.model) || '');
  if (model !== 'xing-image') {
    return sendError(res, 400, `对话入口只支持 xing-image 模型，收到：${model || '空'}（xing-video 请走 /v1/videos/generations）`, 'invalid_request_error');
  }
  const messages = Array.isArray(payload && payload.messages) ? payload.messages : [];
  if (messages.length === 0) {
    return sendError(res, 400, 'messages 不能为空', 'invalid_request_error');
  }

  const streaming = payload.stream === true;
  let aggregator = null;
  if (!streaming) aggregator = sse.createAggregator(model);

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
    await chatViaXingImage(messages, writeFrame, aggregator, res);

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
      logger.error(`聊天生图失败：${e.message}`);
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

/** xing-image 聊天生图：最后一条 user 消息为 prompt，回 markdown 图链。 */
async function chatViaXingImage(messages, writeFrame, aggregator, res) {
  let prompt = '';
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i] && messages[i].role === 'user') {
      prompt = textOf(messages[i].content);
      break;
    }
  }
  if (!prompt) {
    return sendError(res, 400, 'xing-image 需要至少一条 user 消息作为提示词', 'invalid_request_error');
  }

  logger.info(`POST /v1/chat/completions prompt=${prompt.slice(0, 40)}`);
  const imgs = await teleai.generateImage(prompt, teleaiOptions());
  logger.info('聊天生图成功 ×' + imgs.length);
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
    model: 'xing-image',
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
  const size = String(payload.size || '');

  logger.info(`POST /v1/images/generations n=${n} size=${size || 'auto'} prompt=${prompt.slice(0, 40)}`);
  try {
    const imgs = await teleai.generateImage(prompt, Object.assign(teleaiOptions(), {
      n,
      resolutionRatio: teleai.sizeToRatio(size),
    }));
    const data = [];
    for (const img of imgs) {
      if (fmt === 'b64_json') {
        const bin = await teleai.downloadImage(img.url);
        data.push({ b64_json: bin.toString('base64'), revised_prompt: img.revised_prompt });
      } else {
        // url 形式指向本机代理（签名链接有时效，宿主直连下载不保险）
        data.push({ url: toProxyUrl(img.url), revised_prompt: img.revised_prompt });
      }
    }
    logger.info(`生图成功 ×${data.length}（${fmt === 'b64_json' ? 'b64_json' : 'url'}）`);
    sendJson(res, 200, { created: Math.floor(Date.now() / 1000), data });
  } catch (e) {
    logger.error(`生图失败：${e.message}`);
    sendUpstreamError(res, e);
  }
}

/** 把星辰签名 URL 换成网关代理 URL（聊天图链与 url 形式共用）。 */
function toProxyUrl(imageUrl) {
  const raw = String(imageUrl || '');
  if (!raw.startsWith(IMAGE_FILE_PREFIX)) return raw;
  return `http://127.0.0.1:${port() || DEFAULT_PORT}/proxy/image?url=${encodeURIComponent(raw)}`;
}

/** 把星辰视频签名 URL 换成网关代理 URL。 */
function toProxyVideoUrl(videoUrl) {
  const raw = String(videoUrl || '');
  if (!raw.startsWith(VIDEO_FILE_PREFIX)) return raw;
  return `http://127.0.0.1:${port() || DEFAULT_PORT}/proxy/video?url=${encodeURIComponent(raw)}`;
}

/** 代理下载星辰图片：域名白名单 + 魔数嗅探 MIME（上游返回头不可信）。 */
async function proxyImage(req, res, rawUrl) {
  const target = String(rawUrl || '');
  if (!target.startsWith(IMAGE_FILE_PREFIX)) {
    return sendError(res, 403, '仅允许代理星辰文件域图片', 'forbidden');
  }
  try {
    const bin = await teleai.downloadImage(target.slice(IMAGE_FILE_PREFIX.length));
    res.writeHead(200, {
      'Content-Type': sniffImageMime(bin),
      'Content-Length': bin.length,
      'Cache-Control': 'public, max-age=86400',
    });
    res.end(bin);
  } catch (e) {
    logger.error(`图片代理失败：${e.message}`);
    sendUpstreamError(res, e);
  }
}

/** 按魔数嗅探图片 MIME。 */
function sniffImageMime(buf) {
  if (buf.length > 8 && buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf.length > 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf.length > 12 && buf[8] === 0x57 && buf[9] === 0x45 && buf[10] === 0x42 && buf[11] === 0x50) return 'image/webp';
  return 'application/octet-stream';
}

// ── 路由：videos ──────────────────────────────────────────────

/** 视频提交入参：只接公网图片 URL（first_frame_url / last_frame_url），不接本地上传。 */
function videoOpts(payload, cfg) {
  const p = payload && typeof payload === 'object' ? payload : {};
  return {
    prompt: p.prompt,
    duration: p.duration,
    resolution: p.resolution,
    ratio: p.ratio,
    seed: p.seed,
    first_frame_url: p.first_frame_url,
    last_frame_url: p.last_frame_url,
    prompt_extend: p.prompt_extend,
    watermark: p.watermark,
    audio: p.audio,
    apiKey: cfg.apiKey || '',
  };
}

/** 把一次已出结果的任务拼成对外响应（HTTP 路由与工具共用）。 */
function videoResult(taskId, r) {
  const usage = r.usage || {};
  return {
    task_id: taskId,
    task_status: 'SUCCEEDED',
    video_url: toProxyVideoUrl(teleaiVideo.buildSignedUrl(r.videoUrl)),
    duration: Number(usage.output_video_duration) || 0,
    width: Number(usage.output_width) || 0,
    height: Number(usage.output_height) || 0,
    revised_prompt: r.actualPrompt || '',
  };
}

async function handleVideoSubmit(req, res, rawBody) {
  if (!authorized(req)) return sendError(res, 401, 'A valid proxy API key is required');

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch (e) {
    return sendError(res, 400, '请求体不是合法 JSON', 'invalid_request_error');
  }

  const cfg = config.read();
  const opts = videoOpts(payload, cfg);
  logger.info(`POST /v1/videos/generations dur=${payload && payload.duration != null ? payload.duration : 5} res=${(payload && payload.resolution) || '720P'} prompt=${String((payload && payload.prompt) || '').slice(0, 40)}`);
  try {
    const r = await teleaiVideo.submitTask(opts);
    logger.info(`视频任务已提交 task_id=${r.taskId}`);
    sendJson(res, 200, {
      task_id: r.taskId,
      task_status: r.taskStatus,
      model: 'xing-video',
      created: Math.floor(Date.now() / 1000),
    });
  } catch (e) {
    logger.error(`视频提交失败：${e.message}`);
    sendUpstreamError(res, e);
  }
}

async function handleVideoStatus(req, res, taskId) {
  if (!authorized(req)) return sendError(res, 401, 'A valid proxy API key is required');
  const cfg = config.read();
  try {
    const r = await teleaiVideo.pollTask(taskId, { apiKey: cfg.apiKey || '' });
    if (r.pending) {
      return sendJson(res, 200, { task_id: taskId, task_status: r.status || 'PENDING' });
    }
    sendJson(res, 200, videoResult(taskId, r));
  } catch (e) {
    logger.error(`视频查询失败：${e.message}`);
    sendUpstreamError(res, e);
  }
}

/** 按魔数嗅探视频 MIME（mp4：第 4-8 字节为 ftyp）。 */
function sniffVideoMime(buf) {
  if (buf && buf.length >= 8 && buf.slice(4, 8).toString('ascii') === 'ftyp') return 'video/mp4';
  return 'application/octet-stream';
}

/** 代理下载星辰视频：白名单 + 流式转发（不缓冲整包），透传 Range 支持拖动。 */
async function proxyVideo(req, res, rawUrl) {
  const target = String(rawUrl || '');
  if (!target.startsWith(VIDEO_FILE_PREFIX)) {
    return sendError(res, 403, '仅允许代理星辰文件域视频', 'forbidden');
  }
  const headers = {};
  if (req.headers.range) headers.Range = String(req.headers.range);
  let up;
  try {
    up = await httpx.open({ method: 'GET', url: target, headers, timeout: 60000 });
  } catch (e) {
    logger.error(`视频代理失败：${e.message}`);
    return sendError(res, 502, `星辰视频下载失败：${e.message}`, 'upstream_error');
  }
  if (up.status !== 200 && up.status !== 206) {
    up.stream.resume();
    return sendError(res, 502, `星辰视频下载 HTTP ${up.status}`, 'upstream_error');
  }

  let started = false;
  up.stream.on('data', (chunk) => {
    if (!started) {
      started = true;
      const head = {
        'Content-Type': sniffVideoMime(chunk),
        'Cache-Control': 'public, max-age=3600',
        'Accept-Ranges': 'bytes',
        'Access-Control-Allow-Origin': '*',
      };
      if (up.headers['content-range']) head['Content-Range'] = up.headers['content-range'];
      if (up.headers['content-length']) head['Content-Length'] = up.headers['content-length'];
      res.writeHead(up.status === 206 ? 206 : 200, head);
    }
    res.write(chunk);
  });
  up.stream.on('end', () => {
    if (!started) {
      res.writeHead(200, { 'Content-Type': 'video/mp4', 'Access-Control-Allow-Origin': '*' });
    }
    res.end();
  });
  up.stream.on('error', () => {
    try {
      res.destroy();
    } catch (e) {
      // 连接已断
    }
  });
  res.on('close', () => {
    if (!res.writableEnded) {
      try {
        up.abort();
      } catch (e) {
        // 已结束
      }
    }
  });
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
          service: 'teleai-gateway',
          models: MODEL_LIST.length,
          uptime: Math.floor(process.uptime()),
        });
      }
      if (req.method === 'GET' && url === '/v1/models') return handleModels(req, res);
      if (req.method === 'GET' && url === '/proxy/image') {
        const target = new URL('http://x' + (req.url || '')).searchParams.get('url') || '';
        return proxyImage(req, res, target);
      }
      if (req.method === 'GET' && url === '/proxy/video') {
        const target = new URL('http://x' + (req.url || '')).searchParams.get('url') || '';
        return proxyVideo(req, res, target);
      }
      if (req.method === 'POST' && url === '/v1/chat/completions') {
        const body = await readBody(req);
        return handleChat(req, res, body);
      }
      if (req.method === 'POST' && url === '/v1/images/generations') {
        const body = await readBody(req);
        return handleImages(req, res, body);
      }
      if (req.method === 'POST' && url === '/v1/videos/generations') {
        const body = await readBody(req);
        return handleVideoSubmit(req, res, body);
      }
      if (req.method === 'GET' && /^\/v1\/videos\/[^/]+$/.test(url)) {
        return handleVideoStatus(req, res, decodeURIComponent(url.slice('/v1/videos/'.length)));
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
 * 共用同一个 starting Promise，避免两个 listen 撞 EADDRINUSE。
 * 端口占用做一次 500ms 重试（stop 之后端口可能尚未完全释放）。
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
      return new Promise((resolve) => setTimeout(resolve, 500)).then(run).catch((e2) => {
        throw new Error(e2.code === 'EADDRINUSE' ? `端口 ${p} 已被占用` : e2.message);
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
 * close() 只停监听、不关已有连接；closeAllConnections（Node 18+）主动切断存活连接，
 * 并等 close 回调真正落地，restart 时端口不再滞留。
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
  toProxyVideoUrl,
  sniffImageMime,
  sniffVideoMime,
  videoResult,
  MODEL_LIST,
};
