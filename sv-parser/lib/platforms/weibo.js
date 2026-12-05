'use strict';

const { CODES, fail } = require('../errors');
const { createMediaItem, buildResource, formatDuration } = require('../media');
const { ensureNotLimited } = require('../http');

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/114.0.0.0 Safari/537.36';
const GEN_VISITOR = 'https://passport.weibo.com/visitor/genvisitor';
const VISITOR = 'https://passport.weibo.com/visitor/visitor';
const API = 'https://weibo.com/tv/api/component';
const COOKIE_TTL_MS = 6 * 60 * 60 * 1000;
const QUALITY_RANK = [
  { match: /2K/i, rank: 4 },
  { match: /1080/i, rank: 3 },
  { match: /720/i, rank: 2 },
  { match: /480/i, rank: 1 }
];

// 访客 Cookie 缓存在插件进程内存里，过期再换；不落盘。
let visitorCache = { cookie: '', expiresAt: 0 };

function toHttps(url) {
  if (typeof url !== 'string' || !url) return '';
  return url.startsWith('//') ? `https:${url}` : url.replace(/^http:/, 'https:');
}

function baseHeaders(cookie) {
  const headers = {
    'User-Agent': DESKTOP_UA,
    Referer: 'https://weibo.com/',
    Accept: 'application/json, text/plain, */*'
  };
  if (cookie) headers.Cookie = cookie;
  return headers;
}

function extractVideoId(url) {
  const text = String(url || '');
  const fid = text.match(/[?&]fid=([^&]+)/);
  if (fid) return decodeURIComponent(fid[1]);
  const pathId = text.match(/weibo\.com\/tv\/(?:show|v)\/([^?&#]+)/);
  if (pathId) return pathId[1];
  const colonId = text.match(/\d+:\d+/);
  return colonId ? colonId[0] : null;
}

async function readCredential(ctx) {
  if (!ctx.host || typeof ctx.host.call !== 'function') return '';
  try {
    const result = await ctx.host.call('host.secrets.get', { key: 'sv.credential.weibo' });
    return result && typeof result.value === 'string' ? result.value.trim() : '';
  } catch {
    return '';
  }
}

/**
 * 微博 TV 接口现在要求访客 Cookie：先 genvisitor 拿 tid，再 incarnate 换 SUB/SUBP。
 * 不这么做会 302 到 passport 授权页，拿不到 JSON。
 */
async function ensureVisitorCookie(http, now) {
  if (visitorCache.cookie && visitorCache.expiresAt > now()) return visitorCache.cookie;

  const fingerprint = JSON.stringify({
    os: '1',
    browser: 'Chrome114',
    fonts: 'undefined',
    screenInfo: '1920*1080*24',
    plugins: ''
  });
  const generated = await http.request(GEN_VISITOR, {
    method: 'POST',
    headers: {
      'User-Agent': DESKTOP_UA,
      Referer: 'https://passport.weibo.com/visitor/visitor',
      'Content-Type': 'application/x-www-form-urlencoded'
    },
    body: `cb=gen_callback&fp=${encodeURIComponent(fingerprint)}`
  });
  const tid = (String(generated.body).match(/"tid":"([^"]+)"/) || [])[1];
  if (!tid) throw fail(CODES.PARSE_FAILED, '微博访客授权失败：没有拿到 tid');

  const incarnate = await http.request(
    `${VISITOR}?a=incarnate&t=${encodeURIComponent(tid)}&w=2&c=095&gc=&cb=cross_domain&from=weibo&_rand=${Math.random()}`,
    { headers: { 'User-Agent': DESKTOP_UA } }
  );
  const rawCookies = incarnate.headers['set-cookie'] || [];
  const jar = rawCookies
    .map((line) => String(line).split(';')[0])
    .filter((pair) => /^(SUB|SUBP|SVB|SRT)=/.test(pair));
  if (jar.length === 0) throw fail(CODES.PARSE_FAILED, '微博访客授权失败：没有下发 Cookie');

  visitorCache = { cookie: jar.join('; '), expiresAt: now() + COOKIE_TTL_MS };
  return visitorCache.cookie;
}

function rankOf(label) {
  for (const entry of QUALITY_RANK) {
    if (entry.match.test(label)) return entry.rank;
  }
  return 0;
}

function pickUrls(urls) {
  const list = [];
  for (const label of Object.keys(urls || {})) {
    const url = toHttps(urls[label]);
    if (!url) continue;
    list.push({ label, url, rank: rankOf(label) });
  }
  list.sort((a, b) => b.rank - a.rank);
  return list;
}

async function resolve({ url }, ctx) {
  const http = ctx.http;
  const now = () => Date.now();
  const credential = await readCredential(ctx);
  const cookie = credential || await ensureVisitorCookie(http, now);

  let target = url;
  let videoId = extractVideoId(target);
  if (!videoId) {
    const followed = await http.follow(target, { headers: baseHeaders(''), timeoutMs: 15000, maxRedirects: 5 });
    target = followed.url;
    videoId = extractVideoId(target);
  }
  if (!videoId) throw fail(CODES.LINK_UNSUPPORTED, '没能从链接里找到微博视频 id');

  const headers = baseHeaders(cookie);
  headers['Content-Type'] = 'application/x-www-form-urlencoded';
  const page = encodeURIComponent(`/tv/show/${videoId}`);
  const body = `data=${encodeURIComponent(JSON.stringify({ Component_Play_Playinfo: { oid: videoId } }))}`;
  const response = ensureNotLimited(
    await http.request(`${API}?page=${page}`, { method: 'POST', headers, body }),
    '微博视频接口'
  );

  let payload;
  try {
    payload = JSON.parse(response.body);
  } catch {
    throw fail(CODES.PARSE_FAILED, `微博接口返回的不是 JSON（HTTP ${response.status}）`);
  }
  // code 现在是字符串 "100000"，老代码按数字比会漏判。
  if (String(payload.code) !== '100000') {
    throw fail(CODES.PLATFORM_REJECTED, `微博接口拒绝：code=${payload.code} ${payload.msg || ''}`.trim());
  }

  const info = payload.data && payload.data.Component_Play_Playinfo;
  if (!info) throw fail(CODES.PARSE_FAILED, '微博视频不存在、已删除或需要登录');

  const urls = pickUrls(info.urls);
  if (urls.length === 0) throw fail(CODES.PARSE_FAILED, '微博接口没有返回可用的视频地址');

  const [best, ...rest] = urls;
  const media = [createMediaItem({
    url: best.url,
    headers: baseHeaders(''),
    mime: 'video/mp4',
    role: 'video',
    segment: 1,
    candidates: rest.map((item) => ({ url: item.url, mime: 'video/mp4', note: item.label }))
  })];

  const seconds = Number(info.duration_time) || 0;
  const resource = buildResource({
    platform: 'weibo',
    title: String(info.title || '').trim(),
    author: String(info.author || '').trim(),
    cover: toHttps(info.cover_image),
    kind: 'video',
    quality: 'compressed',
    media
  });

  return {
    resource,
    meta: { duration: seconds > 0 ? formatDuration(seconds) : '', parts: 1 },
    degraded: credential ? [] : [{ reason: '未配置 Cookie，使用访客身份访问，画质以接口返回为准' }]
  };
}

module.exports = { resolve, extractVideoId, pickUrls, ensureVisitorCookie };