'use strict';

const { CODES, fail } = require('./errors');
const { DEFAULT_UA } = require('./http');

const RESOURCE_TTL_MS = 10 * 60 * 1000;
const RESOURCE_CAPACITY = 64;

const KINDS = ['video', 'images', 'live', 'audio'];
const ROLES = ['video', 'audio', 'image'];
const QUALITIES = ['original', 'compressed'];

function hasHeader(headers, name) {
  const target = name.toLowerCase();
  return Object.keys(headers).some((key) => key.toLowerCase() === target);
}

/**
 * 媒体项：每个条目自带请求头，下载时原样使用。
 * UA 在这里兜底补上——B 站 CDN 缺浏览器 UA 恒 403，漏了会让整条下载链失败。
 * title 只在批量场景用（抖音主页每个作品一个名字），单资源为空时回落到资源标题。
 */
function createMediaItem(input = {}) {
  const { url, headers = {}, mime = '', role = 'video', segment = 1, candidates = [], title = '' } = input;

  if (typeof url !== 'string' || !/^https?:\/\//.test(url)) {
    throw fail(CODES.PARSE_FAILED, `媒体地址无效: ${String(url).slice(0, 80)}`);
  }
  if (!ROLES.includes(role)) {
    throw fail(CODES.PARSE_FAILED, `role 非法: ${role}`);
  }
  if (!Number.isInteger(segment) || segment < 1) {
    throw fail(CODES.PARSE_FAILED, `segment 非法: ${segment}`);
  }

  const normalizedHeaders = { ...headers };
  if (!hasHeader(normalizedHeaders, 'user-agent')) {
    normalizedHeaders['User-Agent'] = DEFAULT_UA;
  }

  return {
    url,
    headers: normalizedHeaders,
    mime: typeof mime === 'string' ? mime : '',
    role,
    segment,
    title: typeof title === 'string' ? title : '',
    candidates: candidates
      .filter((item) => item && typeof item.url === 'string' && /^https?:\/\//.test(item.url))
      .map((item) => ({ url: item.url, mime: item.mime || '', note: item.note || '' }))
  };
}

/** 资源对象：直链、headers 只留在内存，工具侧只回 resourceId。 */
function buildResource(input = {}) {
  const {
    platform,
    title = '',
    author = '',
    cover = '',
    kind = 'video',
    quality = 'compressed',
    media = []
  } = input;

  if (typeof platform !== 'string' || platform.trim() === '') {
    throw fail(CODES.PARSE_FAILED, '资源缺少平台');
  }
  if (!KINDS.includes(kind)) {
    throw fail(CODES.PARSE_FAILED, `kind 非法: ${kind}`);
  }
  if (!QUALITIES.includes(quality)) {
    throw fail(CODES.PARSE_FAILED, `quality 非法: ${quality}`);
  }
  const items = media.map(createMediaItem);
  if (items.length === 0) {
    throw fail(CODES.PARSE_FAILED, '资源没有可下载条目');
  }

  return {
    platform: platform.trim(),
    title: String(title || ''),
    author: String(author || ''),
    cover: String(cover || ''),
    kind,
    quality,
    media: items
  };
}

/**
 * 内存资源表：TTL 10 分钟、容量 64 条 LRU。
 * now 可注入，方便测试过期与淘汰；生产用 Date.now。
 */
function createResourceTable(options = {}) {
  const ttlMs = options.ttlMs ?? RESOURCE_TTL_MS;
  const capacity = options.capacity ?? RESOURCE_CAPACITY;
  const now = options.now || (() => Date.now());

  let seq = 0;
  const entries = new Map();

  function newId() {
    seq += 1;
    return `res_${seq.toString(36)}${Math.random().toString(36).slice(2, 5)}`;
  }

  function touch(id) {
    const entry = entries.get(id);
    // 重新插入把该键挪到 Map 末尾，Map 的迭代顺序就是 LRU 顺序。
    entries.delete(id);
    entries.set(id, entry);
    return entry;
  }

  function put(resource) {
    const id = newId();
    const entry = {
      id,
      resource,
      createdAt: now(),
      expiresAt: now() + ttlMs
    };
    entries.set(id, entry);
    while (entries.size > capacity) {
      const oldest = entries.keys().next();
      if (oldest.done) break;
      entries.delete(oldest.value);
    }
    return { id, expiresAt: entry.expiresAt };
  }

  function get(id) {
    const entry = entries.get(id);
    if (!entry) throw fail(CODES.RESOURCE_EXPIRED, `资源不存在或已过期: ${id}`);
    if (entry.expiresAt <= now()) {
      entries.delete(id);
      throw fail(CODES.RESOURCE_EXPIRED, `资源已过期: ${id}`);
    }
    return touch(id).resource;
  }

  function prune() {
    const current = now();
    for (const [id, entry] of entries) {
      if (entry.expiresAt <= current) entries.delete(id);
    }
  }

  return {
    put,
    get,
    prune,
    clear: () => entries.clear(),
    size: () => entries.size,
    ttlMs,
    capacity
  };
}

/** 图片地址自带格式后缀（如 !h5_1080jpg 或 ~tplv-...:q75.webp），据此给 mime，不额外发 HEAD。 */
function imageMime(url) {
  // 只看 path + query：小红书图床域名 sns-webpic-qc.xhscdn.com 本身就带 webp 字样。
  let target = String(url || '');
  try {
    const parsed = new URL(target);
    target = `${parsed.pathname}${parsed.search}`;
  } catch {
    // 非法 URL 就按原串判断，交给上层报错。
  }
  const lower = target.toLowerCase();
  if (lower.includes('webp')) return 'image/webp';
  if (lower.includes('png')) return 'image/png';
  if (lower.includes('heic') || lower.includes('heif')) return 'image/heic';
  return 'image/jpeg';
}

/** 秒数转展示用时长：45 → 45s，213 → 3m33s。 */
function formatDuration(seconds) {
  const total = Math.max(0, Math.round(Number(seconds) || 0));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${minutes}m${String(rest).padStart(2, '0')}s`;
}

module.exports = {
  createMediaItem,
  buildResource,
  createResourceTable,
  formatDuration,
  imageMime,
  RESOURCE_TTL_MS,
  RESOURCE_CAPACITY,
  KINDS,
  ROLES,
  QUALITIES
};