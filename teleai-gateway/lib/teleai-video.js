'use strict';

/**
 * 星辰 MaaS Xing-Video2.0（算法编码 8005400045）视频生成适配器。
 *
 * 协议依据：星辰 MaaS「Xing-Video2.0 接口文档」（2026-12-15 更新）。
 * 与生图 Xing-Image2.0 是两套接口：这里只有 Bearer 鉴权（无 X-APP-ID / Device-Uuid），
 * 任务查询是统一的 GET /v1/tasks/{task_id}，model 固定传 Xing-Video2.1（产品名 Xing-Video2.0）。
 * 异步协议：提交（POST）→ 轮询 task_status → output.video_url 签名路径拼 FILE_BASE 下载。
 *
 * 上游错误经 UpstreamError 上抛，kind 决定网关 HTTP 状态码：
 * client → 400（业务错误码 10903 / HTTP 400）、auth → 401、forbidden → 403、
 * not_found → 404、rate_limit → 429 + Retry-After、其余 → 502。
 */

const httpx = require('./http');
const { UpstreamError } = require('./errors');

// ── 协议常量（上游协议变更只改这里） ──────────────────────────

const SUBMIT_URL = 'https://api-maas.teleai.com.cn/v1/services/aigc/video-generation/video-synthesis';
const TASK_URL_BASE = 'https://api-maas.teleai.com.cn/v1/tasks/';
const FILE_BASE = 'https://api-maas.teleai.com.cn/aipaas-file/lm';
const MODEL = 'Xing-Video2.1';
const RESOLUTIONS = ['720P', '480P'];
const RATIOS = ['16:9', '4:3', '1:1', '3:4', '9:16', '21:9'];
const DURATION_MIN = 5;
const DURATION_MAX = 15;
const POLL_INTERVAL_MS = 5000;
const POLL_MAX = 120; // 10 分钟兜底超时

// 提交阶段可重试的 HTTP 状态（文档：429 降频重试，500/503 稍后重试）
const RETRYABLE_STATUS = new Set([429, 500, 503]);
const SUBMIT_RETRY = { baseMs: 2000, factor: 2, capMs: 30000, max: 2 };

// 轮询连续可恢复错误（429 / 5xx）上限，超过才上抛
const POLL_MAX_ERRORS = 3;

// ── 传输层（测试可注入 mock，真实走 lib/http） ────────────────

let transport = null;

/** 注入自定义传输（opts → Promise<{status, text, raw}>），仅供 harness 用。 */
function setTransport(fn) {
  transport = typeof fn === 'function' ? fn : null;
}

function call(opts) {
  if (transport) return transport(opts);
  return httpx.request(opts);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function parseJson(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

// ── 入参归一化 ────────────────────────────────────────────────

/** 从上游响应体里取可读错误信息（兼容 message / msg / error.message / error 字符串）。 */
function errorMessageOf(data, text) {
  if (data) {
    if (typeof data.message === 'string' && data.message) return data.message;
    if (typeof data.msg === 'string' && data.msg) return data.msg;
    if (data.error !== undefined && data.error !== null) {
      if (typeof data.error === 'string' && data.error) return data.error;
      if (typeof data.error === 'object' && typeof data.error.message === 'string') return data.error.message;
    }
  }
  return String(text || '').replace(/\s+/g, ' ').trim().slice(0, 200);
}

/**
 * 归一化并校验业务参数。
 * @returns {{prompt,duration,resolution,ratio,seed,media,promptExtend,watermark,audio}}
 */
function normalize(opts) {
  const o = opts || {};
  const prompt = String(o.prompt || '').trim();
  if (!prompt) throw new UpstreamError('client', '视频提示词不能为空');

  const duration = o.duration === undefined || o.duration === null || o.duration === ''
    ? DURATION_MIN
    : Number(o.duration);
  if (!Number.isFinite(duration) || duration < DURATION_MIN || duration > DURATION_MAX) {
    throw new UpstreamError('client', `duration 必须在 ${DURATION_MIN}-${DURATION_MAX} 秒之间`);
  }

  const resolution = String(o.resolution || '720P').toUpperCase();
  if (!RESOLUTIONS.includes(resolution)) {
    throw new UpstreamError('client', `resolution 只支持 ${RESOLUTIONS.join(' / ')}`);
  }

  const ratio = String(o.ratio || '16:9');
  if (!RATIOS.includes(ratio)) {
    throw new UpstreamError('client', `ratio 只支持 ${RATIOS.join(' / ')}`);
  }

  let seed;
  if (o.seed !== undefined && o.seed !== null && o.seed !== '') {
    seed = Number(o.seed);
    if (!Number.isInteger(seed) || (seed !== -1 && (seed < 0 || seed > 2147483647))) {
      throw new UpstreamError('client', 'seed 只能是 -1 或 0-2147483647 的整数');
    }
  }

  const media = [];
  for (const [field, type] of [['first_frame_url', 'first_frame'], ['last_frame_url', 'last_frame']]) {
    const url = String(o[field] || '').trim();
    if (!url) continue;
    if (!/^https?:\/\/\S+$/i.test(url)) {
      throw new UpstreamError('client', `${field} 必须是 http(s) 公网图片地址`);
    }
    media.push({ type, url });
  }

  return {
    prompt,
    duration,
    resolution,
    ratio,
    seed,
    media,
    promptExtend: o.prompt_extend !== false,
    watermark: o.watermark === true,
    audio: o.audio !== false,
  };
}

/** 组装提交报文；带图时 ratio 由上游按图片自适应，不传。 */
function buildBody(p) {
  const input = { prompt: p.prompt };
  if (p.media.length) input.media = p.media;
  const parameters = {
    resolution: p.resolution,
    duration: p.duration,
    prompt_extend: p.promptExtend,
    watermark: p.watermark,
    audio: p.audio,
  };
  if (!p.media.length) parameters.ratio = p.ratio;
  if (p.seed !== undefined) parameters.seed = p.seed;
  return { model: MODEL, input, parameters };
}

// ── 鉴权头 ────────────────────────────────────────────────────

/** 视频协议只有 Bearer API Key，不带 X-APP-ID / Device-Uuid。 */
function buildHeaders(opts) {
  const apiKey = String((opts && opts.apiKey) || '').trim();
  if (!apiKey) throw new UpstreamError('client', '星辰 API Key 未配置');
  return { Authorization: `Bearer ${apiKey}` };
}

// ── 提交 ──────────────────────────────────────────────────────

/** HTTP 状态码 → UpstreamError（网关层拒绝结构带 code：10010021 / 10011013 / 10011001）。 */
function httpError(status, data, text) {
  const code = data && data.code != null ? String(data.code) : '';
  const message = errorMessageOf(data, text);
  if (status === 401 || code === '10010021') {
    return new UpstreamError('auth', `星辰视频鉴权失败：${message || status}`);
  }
  if (status === 403 || code === '10011013') {
    return new UpstreamError('forbidden', `星辰视频无访问权限（应用未开通该算法）：${message || status}`);
  }
  if (status === 429 || code === '10011001') {
    return new UpstreamError('rate_limit', `星辰视频请求过多：${message || status}`, 30000);
  }
  if (status === 404) {
    return new UpstreamError('not_found', `星辰视频任务不存在或已过期：${message || status}`);
  }
  if (status >= 500) {
    return new UpstreamError('upstream', `星辰视频服务异常 HTTP ${status}：${message}`);
  }
  if (status >= 400) {
    return new UpstreamError('client', `星辰视频请求错误 HTTP ${status}：${message}`);
  }
  return new UpstreamError('upstream', `星辰视频失败 HTTP ${status}：${message}`);
}

/**
 * 提交一次视频任务。
 * HTTP 200 里的业务失败：code 10903（入参校验）与网关校验失败（code -1 + respCode 990003/990004）
 * 都按 client 400 上抛；这里 10903 不做生图那种序列号重交。
 */
async function submitOnce(body, headers) {
  const res = await call({
    method: 'POST',
    url: SUBMIT_URL,
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
    body: JSON.stringify(body),
    timeout: 60000,
  });
  const data = parseJson(res.text);
  if (res.status !== 200) {
    const err = httpError(res.status, data, res.text);
    if (RETRYABLE_STATUS.has(res.status) || (data && String(data.code) === '10011001')) err.retryable = true;
    throw err;
  }
  const output = data && data.output;
  if (output && output.task_id) {
    return {
      taskId: String(output.task_id),
      taskStatus: String(output.task_status || 'PENDING'),
      requestId: String((data && data.request_id) || ''),
    };
  }
  if (data) {
    const code = data.code != null ? String(data.code) : '';
    const respCode = data.respCode != null ? String(data.respCode) : '';
    if (code === '10903' || code === '-1' || respCode === '990003' || respCode === '990004') {
      throw new UpstreamError(
        'client',
        `星辰视频入参校验失败（${code || respCode}）：${errorMessageOf(data, res.text) || '无详情'}`,
      );
    }
  }
  throw new UpstreamError('upstream', `星辰视频提交响应格式异常：${String(res.text || '').slice(0, 200)}`);
}

/** 可重试错误（429 / 5xx）按指数退避重交。 */
async function submitWithBackoff(body, headers, retry) {
  const cfg = retry || SUBMIT_RETRY;
  let delay = cfg.baseMs;
  for (let attempt = 0; attempt <= cfg.max; attempt++) {
    try {
      return await submitOnce(body, headers);
    } catch (e) {
      if (!e.retryable || attempt === cfg.max) throw e;
      await sleep(delay);
      delay = Math.min(delay * cfg.factor, cfg.capMs);
    }
  }
}

/**
 * 提交视频生成任务。
 * @param {object} opts prompt（必填）/ duration / resolution / ratio / seed /
 *                      first_frame_url / last_frame_url / prompt_extend / watermark / audio /
 *                      apiKey / retry（{baseMs, factor, capMs, max}，测试注入用）
 * @returns {Promise<{taskId: string, taskStatus: string, requestId: string}>}
 */
async function submitTask(opts) {
  const p = normalize(opts);
  const headers = buildHeaders(opts);
  const body = buildBody(p);
  return submitWithBackoff(body, headers, opts && opts.retry);
}

// ── 轮询 ──────────────────────────────────────────────────────

/**
 * 单次查询任务。
 * PENDING / RUNNING → {pending: true, status}；SUCCEEDED → {done: true, videoUrl, ...}；
 * FAILED → 上抛 output.code/message；UNKNOWN → not_found。
 * 429 / 5xx 标记 transient，供轮询循环吞掉重试。
 */
async function pollOnce(taskId, headers) {
  const id = String(taskId || '').trim();
  if (!id) throw new UpstreamError('client', '缺少 task_id');
  const res = await call({
    method: 'GET',
    url: TASK_URL_BASE + encodeURIComponent(id),
    headers,
    timeout: 60000,
  });
  const data = parseJson(res.text);
  if (res.status !== 200) {
    const err = httpError(res.status, data, res.text);
    if (res.status === 429 || res.status >= 500) err.transient = true;
    throw err;
  }
  if (!data) throw new UpstreamError('upstream', `星辰视频回查响应不是 JSON：${String(res.text || '').slice(0, 200)}`);

  const output = data.output && typeof data.output === 'object' ? data.output : {};
  const status = String(output.task_status || '');
  if (status === 'PENDING' || status === 'RUNNING') return { pending: true, status };

  if (status === 'SUCCEEDED') {
    if (data.code) {
      throw new UpstreamError('upstream', `星辰视频任务失败（${data.code}）：${errorMessageOf(data, res.text)}`);
    }
    const videoUrl = String(output.video_url || '');
    if (!videoUrl) throw new UpstreamError('upstream', '星辰视频回查成功但 video_url 为空');
    return {
      done: true,
      status,
      videoUrl,
      origPrompt: String(output.orig_prompt || ''),
      actualPrompt: String(output.actual_prompt || ''),
      usage: data.usage && typeof data.usage === 'object' ? data.usage : {},
    };
  }

  if (status === 'FAILED') {
    const code = String(output.code || data.code || '');
    const msg = String(output.message || data.message || '');
    throw new UpstreamError('upstream', `星辰视频生成失败${code ? '（' + code + '）' : ''}：${msg || '无详情'}`);
  }

  if (status === 'UNKNOWN') throw new UpstreamError('not_found', '星辰视频任务不存在或状态未知（UNKNOWN）');

  const message = errorMessageOf(data, res.text);
  throw new UpstreamError('upstream', `星辰视频回查异常${data.code ? '（' + data.code + '）' : ''}：${message || '缺少 task_status'}`);
}

/** 单次查询（供配置页轮询与 HTTP 路由调用）。 */
function pollTask(taskId, opts) {
  return pollOnce(taskId, buildHeaders(opts));
}

/** 轮询直到出结果；持续可恢复错误超过 POLL_MAX_ERRORS 或超过 pollMax 次上抛。 */
async function pollUntilDone(taskId, headers, intervalMs, pollMax) {
  let consecutiveErrors = 0;
  for (let i = 0; i < pollMax; i++) {
    let r;
    try {
      r = await pollOnce(taskId, headers);
      consecutiveErrors = 0;
    } catch (e) {
      if (!e.transient || ++consecutiveErrors > POLL_MAX_ERRORS) throw e;
      r = { pending: true };
    }
    if (r.done) return r;
    if (i < pollMax - 1) await sleep(intervalMs);
  }
  throw new UpstreamError('upstream', `星辰视频生成超时（${pollMax} 次回查未出结果）`);
}

// ── 签名 URL ──────────────────────────────────────────────────

/** 签名资源路径拼 FILE_BASE；已是完整 URL 则原样返回（与 teleai.buildSignedUrl 同款）。 */
function buildSignedUrl(resourcePath) {
  const p = String(resourcePath == null ? '' : resourcePath);
  if (!p) return '';
  if (/^https?:\/\//i.test(p)) return p;
  return p.startsWith('/') ? FILE_BASE + p : FILE_BASE + '/' + p;
}

module.exports = {
  submitTask,
  pollTask,
  pollOnce,
  pollUntilDone,
  buildSignedUrl,
  normalize,
  setTransport,
  SUBMIT_URL,
  TASK_URL_BASE,
  FILE_BASE,
  MODEL,
  RESOLUTIONS,
  RATIOS,
  DURATION_MIN,
  DURATION_MAX,
  POLL_INTERVAL_MS,
  POLL_MAX,
  SUBMIT_RETRY,
};
