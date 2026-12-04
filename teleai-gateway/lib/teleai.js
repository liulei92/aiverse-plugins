'use strict';

/**
 * 星辰 MaaS Xing-Image2.0（算法编码 8005400015）文生图适配器。
 *
 * 协议依据：星辰 MaaS「Xing-Image2.0 接口文档」与「回告数据结构-接口文档」
 * （2026-11-27 更新，出处见 plan/teleai-gateway-plan.md 附录）。
 * 异步协议：提交（POST）→ 回查轮询（GET requestId=seq_id）→ 签名 URL 下载。
 *
 * 上游错误经 UpstreamError 上抛，kind 决定网关 HTTP 状态码：
 * client → 400（入参错误）、rate_limit → 429 + Retry-After、其余 → 502。
 */

const crypto = require('crypto');
const httpx = require('./http');
const { UpstreamError } = require('./errors');

// ── 协议常量（上游协议变更只改这里） ──────────────────────────

const SUBMIT_URL = 'https://api-maas.teleai.com.cn/aipaas/mllm/v1/aiGeneratedImage/multimodal';
const QUERY_URL = 'https://api-maas.teleai.com.cn/aipaas/lm/v1/asyncResult/query';
const FILE_BASE = 'https://api-maas.teleai.com.cn/aipaas-file/lm';
const TASK_ID = 10001;
const TASK = 't2i';
const POLL_INTERVAL_MS = 3000;
const POLL_MAX = 60; // 3 分钟兜底超时

// 提交接口错误码（HTTP 200 包裹）：可重试的按指数退避重交
const RETRYABLE_CODES = new Set(['10100', '10202', '10203', '10401']);
const SUBMIT_RETRY = { baseMs: 1500, factor: 2, capMs: 30000, max: 5 };

const QUALITY_LEVELS = ['lowres', 'midres', 'highres', 'normal'];

// size → resolution_ratio 七档（plan 第四节）：按宽高比取最近档，
// 相对偏差超过 12% 视为不在七档内，落 [1,1] 并记日志（不拒绝请求）
const RATIO_BUCKETS = [
  { ratio: [1, 1], aspect: 1 },
  { ratio: [9, 16], aspect: 9 / 16 },
  { ratio: [16, 9], aspect: 16 / 9 },
  { ratio: [4, 3], aspect: 4 / 3 },
  { ratio: [3, 4], aspect: 3 / 4 },
  { ratio: [2, 3], aspect: 2 / 3 },
  { ratio: [3, 2], aspect: 3 / 2 },
];
const RATIO_TOLERANCE = 0.12;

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

// ── seq_id ────────────────────────────────────────────────────

let seqCounter = 0;

/**
 * 每次调用唯一的 seq_id（1~256 字符）：时间戳 + 进程内计数 + 随机段。
 * 进程重启计数归零，靠随机段避免与历史碰撞；撞 10903 时换新重交是最后防线。
 */
function newSeqId() {
  seqCounter += 1;
  const rand = crypto.randomBytes(8).toString('hex');
  const id = `img-${Date.now().toString(36)}-${seqCounter.toString(36)}-${rand}`;
  return id.length > 256 ? id.slice(0, 256) : id;
}

// ── size → resolution_ratio ───────────────────────────────────

/**
 * 解析 `WxH`（或 auto/缺省）并按宽高比分桶到七档。
 * @returns {number[]} 二元组；解析失败或比例不在七档内返回 [1,1]
 */
function sizeToRatio(size) {
  const raw = String(size == null ? '' : size).trim().toLowerCase();
  if (!raw || raw === 'auto') return [1, 1];
  const m = /^(\d+)\s*[x*]\s*(\d+)$/.exec(raw);
  if (!m) return [1, 1];
  const w = Number(m[1]);
  const h = Number(m[2]);
  if (!w || !h) return [1, 1];
  const aspect = w / h;
  let best = null;
  let bestDiff = Infinity;
  for (const b of RATIO_BUCKETS) {
    const diff = Math.abs(aspect - b.aspect) / b.aspect;
    if (diff < bestDiff) {
      bestDiff = diff;
      best = b;
    }
  }
  if (!best || bestDiff > RATIO_TOLERANCE) return [1, 1];
  return [best.ratio[0], best.ratio[1]];
}

// ── 凭证头 ────────────────────────────────────────────────────

/** 从 opts 组装鉴权头；缺凭证抛 client 错误。 */
function buildHeaders(opts) {
  const o = opts || {};
  const apiKey = String(o.apiKey || '').trim();
  const appId = String(o.appId || '').trim();
  if (!apiKey) throw new UpstreamError('client', '星辰 API Key 未配置');
  if (!appId) throw new UpstreamError('client', '星辰 AppID 未配置');
  return {
    Authorization: `Bearer ${apiKey}`,
    'X-APP-ID': appId,
    'Device-Uuid': String(o.deviceUuid || ''),
  };
}

// ── 提交 ──────────────────────────────────────────────────────

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 提交一次生图任务。
 * @returns {Promise<object>} 上游 data（含 seq_id 回显）
 * @throws UpstreamError client（10304/400）/ rate_limit（可重试码耗尽）/ upstream
 */
async function submitOnce(seqId, body, headers) {
  const res = await call({
    method: 'POST',
    url: SUBMIT_URL,
    headers: Object.assign({ 'Content-Type': 'application/json' }, headers),
    body: JSON.stringify(body),
    timeout: 60000,
  });

  // 框架层类型错误：纯文本「参数校验失败」
  if (res.status === 400) {
    throw new UpstreamError('client', '星辰提交参数校验失败（HTTP 400）');
  }
  if (res.status !== 200) {
    throw new UpstreamError('upstream', `星辰提交 HTTP ${res.status}：${String(res.text || '').slice(0, 200)}`);
  }

  let data = null;
  try {
    data = JSON.parse(res.text);
  } catch (e) {
    data = null;
  }
  // 网关层校验失败以 respCode 包裹，与 code 同路处理
  const code = data ? String(data.code != null ? data.code : data.respCode) : '';
  const message = String((data && data.message) || '').slice(0, 200);

  if (code === '10000') return data;
  if (code === '10304') {
    throw new UpstreamError('client', `星辰入参错误（${code}）：${message || 'code 10304'}`);
  }
  if (code === '10903') {
    const err = new UpstreamError('client', `星辰拒绝提交：${message || 'code 10903'}`);
    err.teleaiCode = '10903';
    throw err;
  }
  if (RETRYABLE_CODES.has(code)) {
    const err = new UpstreamError('rate_limit', `星辰提交可重试失败（${code}）：${message}`, 30000);
    err.teleaiCode = code;
    throw err;
  }
  throw new UpstreamError('upstream', `星辰提交失败 code=${code || '未知'}：${message}`);
}

/** 可重试码按指数退避重交；耗尽抛 429。 */
async function submitWithBackoff(seqId, body, headers, retry) {
  const cfg = retry || SUBMIT_RETRY;
  let delay = cfg.baseMs;
  for (let attempt = 0; attempt <= cfg.max; attempt++) {
    try {
      return await submitOnce(seqId, body, headers);
    } catch (e) {
      if (!e.teleaiCode || !RETRYABLE_CODES.has(e.teleaiCode)) throw e;
      if (attempt === cfg.max) {
        throw new UpstreamError('rate_limit', `星辰提交持续失败（${e.teleaiCode}）：${e.message}`, 30000);
      }
      await sleep(delay);
      delay = Math.min(delay * cfg.factor, cfg.capMs);
    }
  }
}

/**
 * 提交任务（供网关整链与配置页轮询共用）。
 * @returns {Promise<{seqId: string, data: object}>}
 */
async function submitTask(prompt, opts) {
  const o = opts || {};
  const text = String(prompt || '').trim();
  if (!text) throw new UpstreamError('client', '生图提示词不能为空');
  const count = Math.max(1, Math.min(4, Number(o.n) || 1));
  const quality = QUALITY_LEVELS.includes(o.quality) ? o.quality : 'normal';
  const headers = buildHeaders(o);
  const ratio = Array.isArray(o.resolutionRatio) && o.resolutionRatio.length === 2
    ? [Number(o.resolutionRatio[0]), Number(o.resolutionRatio[1])]
    : [1, 1];

  const body = {
    seq_id: newSeqId(),
    task_id: TASK_ID,
    prompt: text,
    batch_size: count,
    resolution_ratio: ratio,
    add_logo: false,
    return_mode: 1,
    extra_message: [
      { key: 'quality', value: quality },
      { key: 'task', value: TASK },
    ],
  };

  let data = null;
  try {
    data = await submitWithBackoff(body.seq_id, body, headers, o.retry);
  } catch (e) {
    // 10903 序列号重复：换新 seq_id 重交一次（其余 10903 按 msg 上抛）
    if (e.teleaiCode === '10903' && /重复|duplicate|seq/i.test(String(e.message))) {
      body.seq_id = newSeqId();
      data = await submitWithBackoff(body.seq_id, body, headers, o.retry);
    } else {
      throw e;
    }
  }
  return { seqId: body.seq_id, data };
}

// ── 回查 ──────────────────────────────────────────────────────

/**
 * 单次回查。990003「任务处理中」与 status 0/1 是中间态，返回 pending；
 * status 2 成功返回 done；其余 code（992008 已过期、990015 缺 requestId、
 * 10903 非法/无记录等）上抛可读错误。
 */
async function pollOnce(seqId, headers) {
  const res = await call({
    method: 'GET',
    url: `${QUERY_URL}?requestId=${encodeURIComponent(seqId)}`,
    headers,
    timeout: 60000,
  });
  if (res.status !== 200) {
    throw new UpstreamError('upstream', `星辰回查 HTTP ${res.status}：${String(res.text || '').slice(0, 200)}`);
  }
  let data = null;
  try {
    data = JSON.parse(res.text);
  } catch (e) {
    data = null;
  }
  const code = data ? String(data.code != null ? data.code : data.respCode) : '';
  if (code === '990003') return { pending: true };
  if (code !== '10000') {
    throw new UpstreamError('upstream', `星辰回查失败 code=${code || '未知'}：${String((data && data.message) || '').slice(0, 200)}`);
  }
  const status = Number(data.data && data.data.status);
  if (status === 0 || status === 1) return { pending: true };
  if (status === 2) {
    const taskResult = (data.data && data.data.task_result) || {};
    const outImage = Array.isArray(taskResult.out_image) ? taskResult.out_image : [];
    if (!outImage.length) {
      throw new UpstreamError('upstream', '星辰回查成功但 out_image 为空');
    }
    // out_extra_message / out_text 文档未写明层级：task_result 内优先，data 层兜底
    const rawExtra = taskResult.out_extra_message != null
      ? taskResult.out_extra_message
      : (data.data && data.data.out_extra_message);
    const rawText = taskResult.out_text != null
      ? taskResult.out_text
      : (data.data && data.data.out_text);
    return {
      done: true,
      images: outImage,
      extra: rawExtra && typeof rawExtra === 'object' ? rawExtra : {},
      text: String(rawText || ''),
    };
  }
  throw new UpstreamError('upstream', `星辰任务失败（status=${status == null ? '未知' : status}）`);
}

/** 单次回查（供配置页轮询调用）。 */
function pollTask(seqId, opts) {
  return pollOnce(String(seqId || ''), buildHeaders(opts));
}

/** 轮询直到出结果；超过 pollMax 次上抛超时。 */
async function pollUntilDone(seqId, headers, intervalMs, pollMax) {
  for (let i = 0; i < pollMax; i++) {
    const r = await pollOnce(seqId, headers);
    if (r.done) return r;
    if (i < pollMax - 1) await sleep(intervalMs);
  }
  throw new UpstreamError('upstream', `星辰生成超时（${pollMax} 次回查未出结果）`);
}

// ── 下载 ──────────────────────────────────────────────────────

/** 签名资源路径拼 FILE_BASE；X-Amz-* 参数在路径里，原样拼接即保留。 */
function buildSignedUrl(resourcePath) {
  const p = String(resourcePath == null ? '' : resourcePath);
  if (!p) return '';
  return p.startsWith('/') ? FILE_BASE + p : FILE_BASE + '/' + p;
}

/** 下载签名图片字节（轮询成功后立即下载，不缓存路径）。 */
async function downloadImage(resourcePath) {
  const p = String(resourcePath == null ? '' : resourcePath);
  // 入参可能是原始资源路径（配置页测试轮询），也可能是 generateImage 已拼好的
  // 完整签名 URL（网关 b64_json 分支）——后者再走 buildSignedUrl 会双拼 FILE_BASE 前缀，上游 403。
  const url = /^https?:\/\//i.test(p) ? p : buildSignedUrl(p);
  if (!url) throw new UpstreamError('client', '星辰图片路径为空');
  const res = await call({ method: 'GET', url, timeout: 120000 });
  if (res.status !== 200) {
    throw new UpstreamError('upstream', `星辰图片下载失败 HTTP ${res.status}`);
  }
  return res.raw;
}

// ── 对外入口 ──────────────────────────────────────────────────

/**
 * 文生图整链：提交 → 轮询 → 返回签名 URL 列表（网关路由用）。
 * @param {string} prompt 提示词
 * @param {object} opts n / quality / resolutionRatio / apiKey / appId /
 *                     deviceUuid / retry / poll（{intervalMs, max}，测试注入用）
 * @returns {Promise<Array<{url, width, height, revised_prompt}>>}
 */
async function generateImage(prompt, opts) {
  const o = opts || {};
  const { seqId } = await submitTask(prompt, o);
  const poll = o.poll || {};
  const intervalMs = Number(poll.intervalMs) || POLL_INTERVAL_MS;
  const pollMax = Number(poll.max) || POLL_MAX;

  const result = await pollUntilDone(seqId, buildHeaders(o), intervalMs, pollMax);
  const extra = result.extra || {};
  return result.images.map((p) => ({
    url: buildSignedUrl(p),
    width: Number(extra.width) || 0,
    height: Number(extra.height) || 0,
    // out_text：星辰增强后的实际提示词（调用方记录进日志）
    revised_prompt: result.text || String(prompt || '').trim(),
  }));
}

module.exports = {
  generateImage,
  submitTask,
  pollTask,
  submitOnce,
  pollOnce,
  downloadImage,
  buildSignedUrl,
  sizeToRatio,
  newSeqId,
  setTransport,
  SUBMIT_URL,
  QUERY_URL,
  FILE_BASE,
  TASK_ID,
  TASK,
  POLL_INTERVAL_MS,
  POLL_MAX,
};
