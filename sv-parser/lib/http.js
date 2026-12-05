'use strict';

const http = require('node:http');
const https = require('node:https');

const { CODES, fail } = require('./errors');

const DEFAULT_UA =
  'Mozilla/5.0 (Linux; Android 15; Pixel 9) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Mobile Safari/537.36';

const DEFAULT_TIMEOUT_MS = 15000;
const DEFAULT_MAX_BYTES = 8 * 1024 * 1024;
const DEFAULT_MAX_REDIRECTS = 5;

function httpError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function headerValue(headers, name) {
  const target = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === target) return headers[key];
  }
  return undefined;
}

/**
 * 单次请求，不跟随重定向：调用方拿 location 自己决定下一步。
 * 返回体按 UTF-8 文本给（解析目标是 JSON 与 HTML），超出 maxBytes 截断并标记 truncated。
 */
function request(rawUrl, options = {}) {
  const {
    method = 'GET',
    headers = {},
    body,
    timeoutMs = DEFAULT_TIMEOUT_MS,
    maxBytes = DEFAULT_MAX_BYTES
  } = options;

  return new Promise((resolve, reject) => {
    let target;
    try {
      target = new URL(rawUrl);
    } catch {
      reject(httpError('HTTP_INVALID_URL', `URL 无效: ${rawUrl}`));
      return;
    }
    if (target.protocol !== 'http:' && target.protocol !== 'https:') {
      reject(httpError('HTTP_INVALID_URL', `不支持的协议: ${target.protocol}`));
      return;
    }

    const outboundHeaders = { ...headers };
    if (!headerValue(outboundHeaders, 'user-agent')) {
      outboundHeaders['User-Agent'] = DEFAULT_UA;
    }

    const client = target.protocol === 'https:' ? https : http;
    const req = client.request(target, { method, headers: outboundHeaders }, (res) => {
      const chunks = [];
      let size = 0;
      let truncated = false;

      res.on('data', (chunk) => {
        if (size >= maxBytes) {
          truncated = true;
          return;
        }
        const remaining = maxBytes - size;
        if (chunk.length > remaining) {
          chunks.push(chunk.subarray(0, remaining));
          size = maxBytes;
          truncated = true;
          return;
        }
        chunks.push(chunk);
        size += chunk.length;
      });

      res.on('end', () => {
        const buffer = Buffer.concat(chunks);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: buffer.toString('utf8'),
          buffer,
          size,
          truncated,
          url: target.toString()
        });
      });
    });

    req.setTimeout(timeoutMs, () => {
      req.destroy(httpError('HTTP_TIMEOUT', `请求超时（${timeoutMs}ms）: ${rawUrl}`));
    });
    req.on('error', (error) => {
      reject(error && error.code ? error : httpError('HTTP_FAILED', String(error)));
    });

    if (body !== undefined && body !== null) req.write(body);
    req.end();
  });
}

function resolveLocation(base, location) {
  try {
    return new URL(location, base).toString();
  } catch {
    throw httpError('HTTP_INVALID_URL', `Location 无效: ${location}`);
  }
}

/**
 * 手动跟随重定向。上游用 followClient 自动跟随，这里显式展开是为了：
 * 短链终点要拿来做平台判定，跳转链本身也是排障证据。
 */
async function follow(rawUrl, options = {}) {
  const { maxRedirects = DEFAULT_MAX_REDIRECTS, ...rest } = options;
  const visited = new Set();
  const hops = [];
  let current = rawUrl;

  for (let step = 0; step <= maxRedirects; step += 1) {
    if (visited.has(current)) {
      throw httpError('HTTP_REDIRECT_LOOP', `重定向成环: ${current}`);
    }
    visited.add(current);

    const response = await request(current, rest);
    const location = response.headers.location;
    const isRedirect = response.status >= 300 && response.status < 400 && Boolean(location);

    if (!isRedirect) {
      return { ...response, url: current, hops };
    }

    const next = resolveLocation(current, location);
    hops.push({ from: current, status: response.status, to: next });
    current = next;
  }

  throw httpError('HTTP_TOO_MANY_REDIRECTS', `重定向超过 ${maxRedirects} 次: ${rawUrl}`);
}

const URL_PATTERN = /https?:\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+/g;
const TRAILING_NOISE = /[)\]）】」，。；：！？、,;:!?]+$/u;

/** 从整段分享文案里取第一个链接；取不到返回 null。 */
function extractUrl(text) {
  if (typeof text !== 'string' || text.trim() === '') return null;
  const matches = text.match(URL_PATTERN);
  if (!matches || matches.length === 0) return null;
  for (const match of matches) {
    const cleaned = match.replace(TRAILING_NOISE, '');
    if (cleaned.length > 'https://'.length) return cleaned;
  }
  return null;
}

/** 429 统一映射成 RATE_LIMITED，交给上层记平台冷却。 */
function ensureNotLimited(response, label) {
  if (response && response.status === 429) {
    throw fail(CODES.RATE_LIMITED, `${label} 触发频率限制（HTTP 429）`);
  }
  return response;
}

module.exports = {
  request,
  follow,
  extractUrl,
  ensureNotLimited,
  DEFAULT_UA,
  DEFAULT_TIMEOUT_MS,
  DEFAULT_MAX_BYTES,
  DEFAULT_MAX_REDIRECTS
};