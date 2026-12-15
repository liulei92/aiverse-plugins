'use strict';
const models = require('./models');
const accounts = require('./accounts');
const accountPool = require('./account-pool');
const { DoubaoSession } = require('./doubao-work');
const { buildDrawPayload } = require('./protocol');

const DRAW_PREFIX = '请调用图片生成能力（Seedream 5.5）根据下面的描述生成一张图片，不要用文字描述画面，生成后简要说明即可。图片描述：';
const DRAW_TIMEOUT_MS = 300000;
const DOWNLOAD_TIMEOUT_MS = 60000;
const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const ALLOWED_QUALITY = new Set(['auto', 'low', 'medium', 'high', 'standard', 'hd']);
const QUALITY_LABELS = { auto: '自动', low: '低', medium: '中', high: '高', standard: '标准', hd: '高清' };
const RESPONSE_FORMATS = new Set(['url', 'b64_json']);

function imageError(status, code, message, extra = {}) {
  const error = new Error(String(message || '').slice(0, 500));
  error.status = status;
  error.code = code;
  error.type = code;
  Object.assign(error, extra);
  return error;
}

function parseSize(value) {
  if (value === undefined || value === null || String(value).trim() === '') return '';
  const raw = String(value).trim().toLowerCase();
  if (raw === 'auto') return 'auto';
  const match = raw.match(/^(\d{2,4})x(\d{2,4})$/);
  if (!match) throw imageError(400, 'invalid_request_error', 'size 格式无效，应为 auto 或 宽x高（如 1024x1024）');
  const width = Number(match[1]);
  const height = Number(match[2]);
  if (width < 64 || width > 4096 || height < 64 || height > 4096) throw imageError(400, 'invalid_request_error', 'size 宽高必须在 64–4096 之间');
  return `${width}x${height}`;
}

function ratioOf(size) {
  const [width, height] = String(size).split('x').map(Number);
  const common = {
    '512x512': '1:1', '1024x1024': '1:1', '1024x1536': '2:3', '1536x1024': '3:2',
    '1024x1792': '9:16', '1792x1024': '16:9', '768x1024': '3:4', '1024x768': '4:3',
  };
  if (common[`${width}x${height}`]) return common[`${width}x${height}`];
  const gcd = (a, b) => (b ? gcd(b, a % b) : a);
  const divisor = gcd(width, height) || 1;
  return `${width / divisor}:${height / divisor}`;
}

function parseQuality(value) {
  if (value === undefined || value === null || String(value).trim() === '') return '';
  const raw = String(value).trim().toLowerCase();
  if (!ALLOWED_QUALITY.has(raw)) throw imageError(400, 'invalid_request_error', `quality 取值不支持：${raw}（可选：${[...ALLOWED_QUALITY].join(' / ')}）`);
  return raw;
}

function parseResponseFormat(value) {
  if (value === undefined || value === null || String(value).trim() === '') return 'url';
  const raw = String(value).trim().toLowerCase();
  if (!RESPONSE_FORMATS.has(raw)) throw imageError(400, 'invalid_request_error', `response_format 取值不支持：${raw}（可选：url / b64_json）`);
  return raw;
}

function buildDrawPrompt(prompt, { size = '', quality = '' } = {}) {
  const hints = [];
  if (size && size !== 'auto') hints.push(`画面尺寸：${size}（${ratioOf(size)}）`);
  if (quality) hints.push(`画质：${QUALITY_LABELS[quality] || quality}`);
  const tail = hints.length ? `\n${hints.join('；')}。` : '';
  return DRAW_PREFIX + String(prompt) + tail;
}

function validateRequest(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) throw imageError(400, 'invalid_request_error', '请求体必须是 JSON 对象');
  const modelName = typeof body.model === 'string' ? body.model.trim() : '';
  if (!modelName) throw imageError(400, 'invalid_request_error', "'model' is required.");
  const drawModel = models.resolveDrawModel(modelName);
  if (!drawModel) throw imageError(400, 'invalid_request_error', `模型 ${modelName} 不支持图像生成；可用绘画模型：${models.DRAW_MODEL.id}`);
  const prompt = typeof body.prompt === 'string' ? body.prompt.trim() : '';
  if (!prompt) throw imageError(400, 'invalid_request_error', "'prompt' is required.");
  let n = 1;
  if (body.n !== undefined && body.n !== null && body.n !== '') {
    n = Number(body.n);
    if (!Number.isInteger(n) || n < 1 || n > 4) throw imageError(400, 'invalid_request_error', 'n 必须是 1–4 的整数');
  }
  const size = parseSize(body.size);
  const quality = parseQuality(body.quality);
  const responseFormat = parseResponseFormat(body.response_format);
  return { model: drawModel, modelName, prompt, n, size, quality, responseFormat, enrichedPrompt: buildDrawPrompt(prompt, { size, quality }) };
}

function normalizeEscapes(text) {
  return String(text || '')
    .replace(/\\+u002[fF]/g, '/')
    .replace(/\\+u0026/g, '&')
    .replace(/\\+\//g, '/');
}

function scanUrls(text) {
  const source = normalizeEscapes(text);
  const matches = source.match(/https?:\/\/[^\s"'<>\\]+/g) || [];
  const out = [];
  for (const raw of matches) {
    const url = raw.replace(/[),.;\]}，。；）]+$/g, '');
    if (url && !out.includes(url)) out.push(url);
  }
  return out;
}

function pickImages(urls) {
  const byKey = new Map();
  (urls || []).forEach((url) => {
    if (!/rc_gen_image|image_raw|cgen|dwm3|downsize|image_ori/.test(url)) return;
    const match = url.match(/\/([0-9a-f]{20,})\.[a-z]+~/i);
    if (!match) return;
    const rank = /image_raw/.test(url) ? 0 : /image_ori(?!_raw)/.test(url) ? 1 : /cgen|downsize|cthumb|dwm3/.test(url) ? 2 : 3;
    const current = byKey.get(match[1]);
    if (!current || rank < current.rank) byKey.set(match[1], { url, rank });
  });
  return [...byKey.values()].sort((a, b) => a.rank - b.rank).map((item) => item.url);
}

function readDecision(payload) {
  const raw = payload?.extra?.decision ?? payload?.decision;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return undefined; }
  }
  if (raw && typeof raw === 'object') return raw;
  return undefined;
}

function extractErrorPayload(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const inner = obj.data && typeof obj.data === 'object' && !Array.isArray(obj.data) ? obj.data : undefined;
  const directCode = obj.error_code ?? obj.error?.code ?? inner?.error_code;
  const fallbackCode = obj.message === 'error' || inner?.description || obj.error ? obj.code : undefined;
  const rawCode = directCode !== undefined ? directCode : fallbackCode;
  const codeNumber = rawCode === undefined || rawCode === null ? undefined : Number(rawCode);
  const hasCode = codeNumber !== undefined && Number.isFinite(codeNumber) && codeNumber !== 0;
  const messageParts = [obj.error_msg, obj.error?.message, inner?.description, inner?.error_msg, inner?.message, obj.message !== 'error' ? obj.message : '']
    .filter((part) => typeof part === 'string' && part.trim());
  const message = messageParts.join('；') || '豆包返回错误';
  if (hasCode) return { code: rawCode, message, decision: readDecision(obj) };
  if (obj.error_details?.has_error) return { code: undefined, message: obj.error_details.error_message || message, decision: readDecision(obj) };
  if (obj.error && typeof obj.error === 'string') return { code: undefined, message: obj.error, decision: readDecision(obj) };
  return null;
}

function collectStructuredImages(value, out, depth = 0) {
  if (!value || depth > 12) return;
  if (Array.isArray(value)) {
    value.forEach((item) => collectStructuredImages(item, out, depth + 1));
    return;
  }
  if (typeof value !== 'object') return;
  if (typeof value.b64_json === 'string' && value.b64_json.length) out.push({ b64_json: value.b64_json });
  for (const key of ['url', 'image_url', 'imageUrl', 'image_uri', 'uri']) {
    const raw = value[key];
    const url = typeof raw === 'string' ? raw : (raw && typeof raw === 'object' && typeof raw.url === 'string' ? raw.url : '');
    if (/^https?:\/\//i.test(url)) out.push({ url });
  }
  for (const [key, item] of Object.entries(value)) {
    if (key === 'b64_json') continue;
    if (item && typeof item === 'object') collectStructuredImages(item, out, depth + 1);
  }
}

function dedupeImages(list) {
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (item.b64_json) {
      const key = `b64:${item.b64_json.length}:${item.b64_json.slice(0, 48)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ b64_json: item.b64_json });
      continue;
    }
    if (item.url) {
      const key = `url:${item.url}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({ url: item.url });
    }
  }
  return out;
}

function parseJsonResponse(raw) {
  let obj;
  try { obj = JSON.parse(raw); } catch { return { images: [], error: null }; }
  const structured = [];
  collectStructuredImages(obj, structured);
  const strict = pickImages(scanUrls(raw)).map((url) => ({ url }));
  const images = dedupeImages([...structured, ...strict]);
  return { images, error: extractErrorPayload(obj) };
}

function extractFromEvent(obj) {
  const code = obj.error_code ?? obj.code;
  const message = obj.error_msg || obj.message || obj.error_details?.error_message || obj.description || '豆包返回错误';
  return {
    code: code !== undefined && Number(code) !== 0 ? code : undefined,
    message: String(message || '豆包返回错误'),
    decision: readDecision(obj),
  };
}

function parseSseResponse(raw) {
  const images = [];
  let error = null;
  let eventName = '';
  let dataLines = [];
  const flush = () => {
    if (!dataLines.length) { eventName = ''; return; }
    const payloadText = dataLines.join('\n');
    let obj = null;
    try { obj = JSON.parse(payloadText); } catch { obj = null; }
    const candidates = obj && typeof obj === 'object'
      ? [obj, obj.obj].filter((item) => item && typeof item === 'object' && !Array.isArray(item))
      : [];
    const primary = candidates[0] || {};
    if (eventName === 'gateway-error') {
      error = { code: primary.code, message: `网关拒绝：code=${primary.code ?? ''} ${primary.message ?? ''}`.trim(), decision: readDecision(primary) };
    } else if (!error && candidates.length) {
      for (const source of candidates) {
        if (eventName === 'STREAM_ERROR' || (source.error_code !== undefined && Number(source.error_code) !== 0) || source.error_details?.has_error) {
          error = extractFromEvent(source);
          break;
        }
      }
    }
    eventName = '';
    dataLines = [];
  };
  for (const line of raw.split(/\r?\n/)) {
    if (!line) { flush(); continue; }
    if (line.startsWith('event:')) { eventName = line.slice(6).trim(); continue; }
    if (line.startsWith('data:')) dataLines.push(line.slice(5).replace(/^ /, ''));
  }
  flush();
  for (const url of pickImages(scanUrls(raw))) images.push({ url });
  return { images, error };
}

function parseDrawResponse(text, contentType = '') {
  const raw = String(text || '');
  const type = String(contentType || '').toLowerCase();
  if (type.includes('json') && !type.includes('event-stream')) return parseJsonResponse(raw);
  const trimmed = raw.trim();
  if (/^[\[{]/.test(trimmed) && !/^\s*(event:|data:)/m.test(trimmed)) {
    try { JSON.parse(trimmed); return parseJsonResponse(raw); } catch {}
  }
  return parseSseResponse(raw);
}

const CODE_MAP = {
  13: { status: 401, code: 'authentication_error', message: '豆包登录态已过期，请重新登录账号' },
  710012000: { status: 401, code: 'authentication_error', message: '豆包账号登录态无效，请重新登录账号' },
  710012001: { status: 401, code: 'authentication_error', message: '豆包登录态已过期，请重新登录账号' },
  710010202: { status: 400, code: 'invalid_request_error', message: '豆包拒绝了请求参数' },
  710020202: { status: 400, code: 'invalid_request_error', message: '豆包拒绝了请求参数' },
  710022004: { status: 403, code: 'captcha_required', message: '豆包要求人工验证：打开 https://www.doubao.com/chat/ 手动发一句话，过掉验证后再试' },
  710012004: { status: 429, code: 'rate_limit_exceeded', message: '豆包侧限流，稍等一会儿再试' },
};

function mapCode(code, decision) {
  const key = Number(code);
  const hit = CODE_MAP[key];
  if (!hit) return null;
  if (key === 710012004 && decision !== undefined) {
    return { status: 429, code: 'captcha_required', message: '豆包风控要求人工验证：停几分钟或打开 https://www.doubao.com/chat/ 过验证后再试' };
  }
  return { ...hit };
}

function formatMappedMessage(parsedError, mapped) {
  const upstream = String((parsedError && parsedError.message) || '').trim();
  const hint = mapped.message;
  const base = upstream && upstream !== hint ? `${upstream}（${hint}）` : hint;
  return `${base}${parsedError && parsedError.code !== undefined ? ` [code=${parsedError.code}]` : ''}`;
}

function classifyFailure({ status, text, retryAfter, parsedError }) {
  const body = String(text || '').replace(/\s+/g, ' ').trim();
  if (parsedError && parsedError.code !== undefined) {
    const mapped = mapCode(parsedError.code, parsedError.decision);
    if (mapped) {
      const extra = {};
      if (mapped.status === 401) extra.markInvalid = true;
      if (mapped.status === 429 && retryAfter) extra.retryAfter = retryAfter;
      return imageError(mapped.status, mapped.code, formatMappedMessage(parsedError, mapped), extra);
    }
  }
  if (/session_expired|without login|not login|未登录|会话过期/i.test(body) || status === 401) {
    return imageError(401, 'authentication_error', '豆包登录态已失效，请重新登录账号', { markInvalid: true });
  }
  if (status === 403) {
    return imageError(403, 'captcha_required', '豆包风控或权限拒绝（HTTP 403）：打开 https://www.doubao.com/chat/ 手动发一句话过验证后再试');
  }
  if (status === 429) {
    const message = `豆包生图限流（HTTP 429）${body ? `：${body.slice(0, 200)}` : ''}`;
    return imageError(429, 'rate_limit_exceeded', message, retryAfter ? { retryAfter } : {});
  }
  if (/额度不足|额度已用完|额度用完|quota|insufficient|套餐/i.test(body)) {
    return imageError(429, 'quota_exhausted', `豆包额度不足：${body.slice(0, 200) || '请稍后再试'}`);
  }
  if (parsedError && parsedError.message) {
    return imageError(502, 'upstream_error', parsedError.message.slice(0, 300));
  }
  if (status >= 400) {
    const target = status >= 500 ? 502 : status;
    const message = `豆包生图请求失败（HTTP ${status}）${body ? `：${body.slice(0, 200)}` : ''}`;
    return imageError(target, 'upstream_error', message, status === 429 && retryAfter ? { retryAfter } : {});
  }
  return imageError(502, 'upstream_error', '豆包未返回图片地址（可能触发风控或额度不足）');
}

async function downloadImageAsBase64(url, { fetcher, signal, timeoutMs = DOWNLOAD_TIMEOUT_MS } = {}) {
  const useFetch = fetcher || fetch;
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(Object.assign(new Error('下载图片超时'), { code: 'DOWNLOAD_TIMEOUT' }));
  }, timeoutMs);
  let onAbort = null;
  if (signal) {
    if (signal.aborted) controller.abort();
    else {
      onAbort = () => controller.abort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
  }
  try {
    const response = await useFetch(url, { method: 'GET', redirect: 'follow', signal: controller.signal });
    if (!response || response.ok === false) throw imageError(502, 'image_download_failed', `下载生成图片失败（HTTP ${response?.status || 'unknown'}）`);
    const contentLength = Number(response.headers && typeof response.headers.get === 'function' ? response.headers.get('content-length') || 0 : 0);
    if (contentLength > MAX_IMAGE_BYTES) throw imageError(502, 'image_download_failed', '生成图片超过 20MB 限制');
    let buffer;
    if (typeof response.arrayBuffer === 'function') buffer = Buffer.from(await response.arrayBuffer());
    else if (typeof response.buffer === 'function') buffer = await response.buffer();
    else throw imageError(502, 'image_download_failed', '上游图片响应无法读取');
    if (!buffer.length) throw imageError(502, 'image_download_failed', '上游图片为空');
    if (buffer.length > MAX_IMAGE_BYTES) throw imageError(502, 'image_download_failed', '生成图片超过 20MB 限制');
    return buffer.toString('base64');
  } catch (error) {
    if (error && error.code === 'image_download_failed') throw error;
    if (timedOut || error?.code === 'DOWNLOAD_TIMEOUT') throw imageError(502, 'image_download_failed', '下载生成图片超时');
    throw imageError(502, 'image_download_failed', `下载生成图片失败：${String(error?.message || error).slice(0, 160)}`);
  } finally {
    clearTimeout(timer);
    if (onAbort && signal) signal.removeEventListener('abort', onAbort);
  }
}

function usableAccounts(model) {
  return accountPool.ordered(model);
}

function uidSuffix(uid) {
  return String(uid || '').slice(-4);
}

async function generateOnce(request, options = {}) {
  const fetcher = options.fetcher || fetch;
  const timeoutMs = options.timeoutMs ?? DRAW_TIMEOUT_MS;
  const signal = options.signal;
  const candidates = usableAccounts(request.model.id);
  if (!candidates.length) {
    const all = accounts.listAll();
    const serviceable = all.some((account) => account.enabled !== false && account.valid !== 'invalid' && account.cookies && Object.keys(account.cookies).length);
    const retryAt = serviceable ? accountPool.nextCooldownAt(request.model.id) : 0;
    const retryAfter = retryAt ? Math.max(1, Math.ceil((retryAt - Date.now()) / 1000)) : undefined;
    throw imageError(serviceable ? 429 : 503, serviceable ? 'rate_limit_exceeded' : 'no_credential', serviceable ? '所有可用账号正在冷却，请稍后重试' : '没有可用账号，请先在插件里登录豆包账号', retryAfter ? { retryAfter } : {});
  }
  let lastError = null;
  let lastSuffix = '';
  for (const candidate of candidates) {
    const account = accounts.find(accounts.listAll(), candidate.uid) || candidate;
    if (account.enabled === false || account.valid === 'invalid' || !account.cookies) continue;
    const suffix = uidSuffix(account.uid);
    try {
      const session = new DoubaoSession(account.cookies, { fetcher });
      const identity = await session.ready();
      if (String(identity.uid) !== String(account.uid)) {
        accounts.log('warn', `绘画账号 ···${suffix} UID 校验失败`);
        lastError = imageError(401, 'authentication_error', 'Cookie 对应的账号 UID 与保存记录不匹配');
        lastSuffix = suffix;
        continue;
      }
      const payload = buildDrawPayload(request.enrichedPrompt, request.model, identity.bot);
      const raw = await session.sendCompletion(payload, { timeoutMs, signal });
      const parsed = parseDrawResponse(raw.text, raw.contentType);
      if (raw.status === 200 && !parsed.error && parsed.images.length) {
        await accountPool.touch(account.uid, request.model.id).catch(() => {});
        return { images: parsed.images, accountSuffix: suffix };
      }
      const error = classifyFailure({ status: raw.status, text: raw.text, retryAfter: raw.retryAfter, parsedError: parsed.error });
      if (error.markInvalid || raw.status === 401) {
        await accounts.markInvalid(account.uid).catch(() => {});
        accounts.log('warn', `绘画账号 ···${suffix} 登录态失效，已标记无效`);
      } else {
        accounts.log('warn', `绘画请求失败（账号 ···${suffix}）：${error.message.slice(0, 160)}`);
      }
      if (error.status === 429 || error.status === 403 || error.status >= 500) await accountPool.markCooldown(account.uid, { model: request.model.id, reason: error.code, seconds: error.retryAfter }).catch(() => {});
      lastError = error;
      lastSuffix = suffix;
      continue;
    } catch (error) {
      if (error && error.code === 'UPSTREAM_TIMEOUT') {
        accounts.log('warn', `绘画请求超时（账号 ···${suffix}）`);
        await accountPool.markCooldown(account.uid, { model: request.model.id, reason: 'upstream_timeout' }).catch(() => {});
        lastError = imageError(504, 'upstream_timeout', '豆包绘画请求超时');
        lastSuffix = suffix;
        continue;
      }
      if (error && (error.code === 'ABORTED' || error.name === 'AbortError')) {
        throw imageError(499, 'client_closed_request', '请求已取消');
      }
      if (error && error.status === 401) {
        await accounts.markInvalid(account.uid).catch(() => {});
        accounts.log('warn', `绘画账号 ···${suffix} 登录态失效，已标记无效`);
        lastError = imageError(401, 'authentication_error', error.message || '豆包登录态已失效，请重新登录账号', { markInvalid: true });
        lastSuffix = suffix;
        continue;
      }
      if (error && error.status === 429) {
        accounts.log('warn', `绘画请求限流（账号 ···${suffix}）`);
        await accountPool.markCooldown(account.uid, { model: request.model.id, reason: 'rate_limit_exceeded' }).catch(() => {});
        lastError = imageError(429, 'rate_limit_exceeded', error.message || '豆包侧限流，稍后再试');
        lastSuffix = suffix;
        continue;
      }
      if (error && error.status === 403) {
        accounts.log('warn', `绘画请求被风控或拒绝（账号 ···${suffix}）`);
        await accountPool.markCooldown(account.uid, { model: request.model.id, reason: 'captcha_required' }).catch(() => {});
        lastError = imageError(403, 'captcha_required', error.message || '豆包要求人工验证');
        lastSuffix = suffix;
        continue;
      }
      accounts.log('warn', `绘画请求异常（账号 ···${suffix}）：${String(error?.message || error).slice(0, 160)}`);
      lastError = error && error.status ? error : imageError(502, 'upstream_error', `豆包生图请求失败：${String(error?.message || error).slice(0, 200)}`);
      if (Number(lastError.status) >= 500) await accountPool.markCooldown(account.uid, { model: request.model.id, reason: lastError.code }).catch(() => {});
      lastSuffix = suffix;
      continue;
    }
  }
  const finalError = lastError || imageError(502, 'upstream_error', '豆包生图失败');
  if (lastSuffix) finalError.accountSuffix = lastSuffix;
  throw finalError;
}

async function generate(body, options = {}) {
  const request = validateRequest(body);
  const fetcher = options.fetcher || fetch;
  const timeoutMs = options.timeoutMs ?? DRAW_TIMEOUT_MS;
  const images = [];
  const usedAccounts = [];
  while (images.length < request.n) {
    const result = await generateOnce(request, { fetcher, timeoutMs, signal: options.signal });
    if (result.accountSuffix && !usedAccounts.includes(result.accountSuffix)) usedAccounts.push(result.accountSuffix);
    images.push(...result.images.slice(0, request.n - images.length));
    if (!result.images.length) break;
  }
  const account = usedAccounts.join(',');
  if (request.responseFormat === 'b64_json') {
    const data = [];
    for (const image of images) {
      const b64 = image.b64_json || await downloadImageAsBase64(image.url, { fetcher, signal: options.signal });
      data.push({ b64_json: b64, revised_prompt: request.prompt });
    }
    return { created: Math.floor(Date.now() / 1000), data, account };
  }
  const data = images.map((image) => (image.url
    ? { url: image.url, revised_prompt: request.prompt }
    : { b64_json: image.b64_json, revised_prompt: request.prompt }));
  return { created: Math.floor(Date.now() / 1000), data, account };
}

module.exports = {
  DRAW_PREFIX,
  DRAW_TIMEOUT_MS,
  DOWNLOAD_TIMEOUT_MS,
  MAX_IMAGE_BYTES,
  validateRequest,
  buildDrawPrompt,
  normalizeEscapes,
  scanUrls,
  pickImages,
  parseDrawResponse,
  classifyFailure,
  downloadImageAsBase64,
  generateOnce,
  generate,
  _internal: { ratioOf, extractErrorPayload, mapCode },
};
