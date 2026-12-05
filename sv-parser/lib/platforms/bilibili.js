'use strict';

const { CODES, fail } = require('../errors');
const { createMediaItem, buildResource, formatDuration } = require('../media');
const { DEFAULT_UA, ensureNotLimited } = require('../http');

const API = 'https://api.bilibili.com';
const REFERER = 'https://www.bilibili.com';
const MAX_PARTS = 20;
// fnval=3 是 html5 平台的 mp4 单文件入口；fnval=16 的 DASH 直链实测 403（upsig 校验失败）。
const PLAYURL_QUERY = 'otype=json&fnver=0&fnval=3&player=3&qn=112&platform=html5&high_quality=1';

function toHttps(url) {
  return typeof url === 'string' && url.startsWith('http://') ? `https://${url.slice(7)}` : url;
}

function apiHeaders(credential) {
  const headers = {
    'User-Agent': DEFAULT_UA,
    Referer: REFERER,
    Accept: 'application/json, text/plain, */*'
  };
  if (credential) headers.Cookie = `SESSDATA=${credential}`;
  return headers;
}

function parseVideoRef(url) {
  const text = String(url);
  const bvid = text.match(/BV[0-9A-Za-z]{10}/);
  if (bvid) return { bvid: bvid[0] };
  const aid = text.match(/\/av(\d+)/i) || text.match(/[?&](?:aid|avid)=(\d+)/);
  if (aid) return { aid: aid[1] };
  return null;
}

async function readCredential(ctx) {
  if (!ctx.host || typeof ctx.host.call !== 'function') return '';
  try {
    const result = await ctx.host.call('host.secrets.get', { key: 'sv.credential.bilibili' });
    return result && typeof result.value === 'string' ? result.value.trim() : '';
  } catch {
    return '';
  }
}

function parseJson(response, label) {
  try {
    return JSON.parse(response.body);
  } catch {
    throw fail(CODES.PARSE_FAILED, `${label} 返回的不是 JSON（HTTP ${response.status}）`);
  }
}

async function resolve({ url, page }, ctx) {
  const http = ctx.http;
  const credential = await readCredential(ctx);
  const headers = apiHeaders(credential);

  let target = url;
  let ref = parseVideoRef(target);
  if (!ref) {
    const host = (() => {
      try {
        return new URL(target).hostname.toLowerCase();
      } catch {
        return '';
      }
    })();
    if (/(^|\.)(b23\.tv|bili2233\.cn)$/.test(host)) {
      const followed = await http.follow(target, { headers, timeoutMs: 15000, maxRedirects: 5 });
      target = followed.url;
      ref = parseVideoRef(target);
    }
  }
  if (!ref) throw fail(CODES.LINK_UNSUPPORTED, '没能从链接里找到 BV 号或 av 号');

  const query = ref.bvid ? `bvid=${encodeURIComponent(ref.bvid)}` : `aid=${encodeURIComponent(ref.aid)}`;
  const view = parseJson(
    ensureNotLimited(await http.request(`${API}/x/web-interface/view?${query}`, { headers }), 'view 接口'),
    'view 接口'
  );
  if (view.code === -412) throw fail(CODES.RATE_LIMITED, 'view 接口被风控拦截（code=-412）');
  if (view.code !== 0 || !view.data) {
    throw fail(CODES.PLATFORM_REJECTED, `view 接口拒绝：code=${view.code} ${view.message || ''}`.trim());
  }

  const info = view.data;
  // view 会回带 bvid；playurl 用 bvid 查比 aid 稳（av 号链接实测用 aid 查拿不到 durl）。
  const playQuery = info.bvid ? `bvid=${encodeURIComponent(info.bvid)}` : query;
  const pages = Array.isArray(info.pages) && info.pages.length > 0
    ? info.pages
    : [{ cid: info.cid, page: 1, part: info.title, duration: info.duration }];

  if (page !== undefined && (page < 1 || page > pages.length)) {
    throw fail(CODES.PARAM_INVALID, `page 超出范围：该视频共 ${pages.length} P`);
  }

  // 指定了 page 就只解析那一 P；没指定则把前 MAX_PARTS 个分 P 都解析出来。
  const selected = page !== undefined ? [pages[page - 1]] : pages.slice(0, MAX_PARTS);
  const degraded = [];
  if (page === undefined && pages.length > MAX_PARTS) {
    degraded.push({ reason: `分 P 共 ${pages.length} 个，只解析了前 ${MAX_PARTS} 个` });
  }

  const media = [];
  for (const part of selected) {
    const qs = `${PLAYURL_QUERY}&${playQuery}&cid=${part.cid}`;
    const playurl = parseJson(
      ensureNotLimited(await http.request(`${API}/x/player/playurl?${qs}`, { headers }), 'playurl 接口'),
      'playurl 接口'
    );
    if (playurl.code === -412) throw fail(CODES.RATE_LIMITED, 'playurl 接口被风控拦截（code=-412）');
    if (playurl.code !== 0 || !playurl.data) {
      degraded.push({ part: part.page, code: playurl.code, message: playurl.message || '' });
      continue;
    }
    const durl = Array.isArray(playurl.data.durl) ? playurl.data.durl : [];
    if (durl.length === 0) {
      degraded.push({ part: part.page, reason: 'playurl 没有返回 durl（可能只有 DASH 流）' });
      continue;
    }
    if (durl.length > 1) {
      degraded.push({ part: part.page, reason: `durl 有 ${durl.length} 段，按段建模，下载后需拼接` });
    }
    durl.forEach((segment, index) => {
      media.push(createMediaItem({
        url: toHttps(segment.url),
        headers: { 'User-Agent': DEFAULT_UA, Referer: REFERER },
        mime: 'video/mp4',
        role: 'video',
        // 多分 P × 多段时保证 segment 唯一：P 号做高位，段索引做低位。
        segment: part.page * 100 + index + 1
      }));
    });
  }

  if (media.length === 0) {
    const reasons = degraded.map((item) => item.reason || `code=${item.code} ${item.message || ''}`.trim());
    throw fail(CODES.PARSE_FAILED, `没有解析到可下载的视频流${reasons.length ? `：${reasons.join('；')}` : ''}`);
  }

  const resource = buildResource({
    platform: 'bilibili',
    title: info.title || '',
    author: (info.owner && info.owner.name) || '',
    cover: toHttps(info.pic || ''),
    kind: 'video',
    // 未登录只有 fnval=3 的 720p mp4，不承诺原画。
    quality: 'compressed',
    media
  });

  return {
    resource,
    meta: {
      // 指定了分 P 就报该 P 的时长，否则报整部视频的时长。
      duration: formatDuration(page !== undefined ? (selected[0].duration ?? info.duration) : info.duration),
      parts: pages.length
    },
    degraded
  };
}

module.exports = { resolve, parseVideoRef, formatDuration, PLAYURL_QUERY, MAX_PARTS };