'use strict';

const { CODES, fail } = require('../errors');
const { createMediaItem, buildResource, imageMime } = require('../media');
const { ensureNotLimited } = require('../http');

const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/123.0.0.0 Safari/537.36';
const FEED_API = 'https://www.douyin.com/aweme/v1/web/aweme/post/';
// 抖音网页 feed 的硬要求：Argus 风控缺 UIFID 就回 403 "Uifid Not Found"。
const REQUIRED_LOGIN_COOKIES = ['UIFID'];

// 登录页默认用直播站：移动 UA 直接 200 且带登录入口，而 www.douyin.com 系会落到
// 「打开抖音」引导页、/login 会 302 回首页（均已实测）。可在设置里改。
const LOGIN_URL = 'https://live.douyin.com/';
const LOGIN_TARGET_DOMAIN = 'douyin.com';
const CREDENTIAL_KEY = 'sv.credential.douyin_home';
// 首页一次拉多少条；接口上限 50，取 18 与上游默认一致。
const HOME_COUNT = 18;

function toHttps(url) {
  return typeof url === 'string' && url.startsWith('http://') ? `https://${url.slice(7)}` : url;
}

function headers(secUid, cookie) {
  return {
    'User-Agent': DESKTOP_UA,
    Referer: `https://www.douyin.com/user/${secUid}`,
    Accept: 'application/json, text/plain, */*',
    Cookie: cookie
  };
}

/**
 * 下载条目用的头：不带 Cookie。
 * 直链本身已签名，带上登录态只会把整串 Cookie 写进 curl 配置文件落盘。
 */
function mediaHeaders(secUid) {
  return {
    'User-Agent': DESKTOP_UA,
    Referer: `https://www.douyin.com/user/${secUid}`
  };
}

/** 主页链接形如 www.douyin.com/user/MS4wLjABAAAA...，短链要先跟随再取。 */
function extractSecUid(url) {
  const matched = String(url || '').match(/\/user\/([\w\-_]+)/);
  return matched ? matched[1] : null;
}

/** 主页 feed 接口必须带完整登录 Cookie；单 SESSDATA 不够，所以单独一个凭据键。 */
async function readCookie(ctx) {
  if (!ctx.host || typeof ctx.host.call !== 'function') return '';
  try {
    const result = await ctx.host.call('host.secrets.get', { key: CREDENTIAL_KEY });
    return result && typeof result.value === 'string' ? result.value.trim() : '';
  } catch {
    return '';
  }
}

function firstUrl(list) {
  if (!Array.isArray(list)) return '';
  const found = list.find((url) => typeof url === 'string' && url);
  return found || '';
}

function parseJson(response, label) {
  try {
    return JSON.parse(response.body);
  } catch {
    throw fail(CODES.PARSE_FAILED, `${label} 返回的不是 JSON（HTTP ${response.status}）`);
  }
}

/**
 * 作品展开成下载条目：图集作品每张图一条，其余取 play_addr 直链。
 * segment 用「作品序号 × 100 + 文件序号」，保证多作品多文件时全局唯一（与 B 站分 P 同一套做法）。
 */
function buildMedia(awemeList, requestHeaders) {
  const media = [];
  let skipped = 0;
  let works = 0;

  awemeList.forEach((aweme, workIndex) => {
    if (!aweme || typeof aweme !== 'object') return;
    const order = String(workIndex + 1).padStart(2, '0');
    const desc = String(aweme.desc || '').trim() || '无标题';
    // 条目自带标题：批量下载时每个作品才有独立文件名，否则会全挤成同一个基名。
    const title = `${order} ${desc}`;
    const images = Array.isArray(aweme.images) ? aweme.images : [];
    let added = 0;

    if (images.length > 0) {
      images.forEach((image, imageIndex) => {
        const url = firstUrl(image && image.url_list);
        if (!url) return;
        media.push(createMediaItem({
          url: toHttps(url),
          headers: requestHeaders,
          mime: imageMime(url),
          role: 'image',
          segment: (workIndex + 1) * 100 + imageIndex + 1,
          title
        }));
        added += 1;
      });
    } else {
      const playAddr = aweme.video && aweme.video.play_addr;
      const url = firstUrl(playAddr && playAddr.url_list);
      if (url) {
        media.push(createMediaItem({
          url: toHttps(url),
          headers: requestHeaders,
          mime: 'video/mp4',
          role: 'video',
          segment: (workIndex + 1) * 100 + 1,
          title
        }));
        added += 1;
      }
    }

    if (added === 0) skipped += 1;
    else works += 1;
  });

  return { media, skipped, works };
}

function pickCover(awemeList) {
  for (const aweme of awemeList) {
    if (!aweme || typeof aweme !== 'object') continue;
    const images = Array.isArray(aweme.images) ? aweme.images : [];
    if (images.length > 0) {
      const imageUrl = firstUrl(images[0] && images[0].url_list);
      if (imageUrl) return toHttps(imageUrl);
    }
    const cover = aweme.video && aweme.video.cover;
    const coverUrl = firstUrl(cover && cover.url_list);
    if (coverUrl) return toHttps(coverUrl);
  }
  return '';
}

/** 只报键名不报值，用于把 403 归因到「缺哪个 Cookie」而不是抛个笼统的解析失败。 */
function cookieNames(cookie) {
  return String(cookie || '')
    .split(';')
    .map((pair) => pair.split('=')[0].trim())
    .filter(Boolean);
}

async function resolve({ url }, ctx) {
  const http = ctx.http;

  const cookie = await readCookie(ctx);
  if (!cookie) {
    throw fail(CODES.NEED_CREDENTIAL, '抖音主页批量需要登录 Cookie，请先在设置里粘贴（含 ttwid、msToken 的整段 Cookie）');
  }

  let target = String(url || '');
  let secUid = extractSecUid(target);
  if (!secUid) {
    const followed = await http.follow(target, { headers: {}, timeoutMs: 15000, maxRedirects: 8 });
    target = followed.url || target;
    secUid = extractSecUid(target);
  }
  if (!secUid) {
    throw fail(
      CODES.LINK_UNSUPPORTED,
      `这个链接跟随后不是主页地址（落点 ${String(target).slice(0, 80)}）；单个作品请改用「抖音」解析`
    );
  }

  const requestHeaders = headers(secUid, cookie);
  const downloadHeaders = mediaHeaders(secUid);
  const query = new URLSearchParams({
    device_platform: 'webapp',
    aid: '6383',
    channel: 'channel_pc_web',
    sec_user_id: secUid,
    max_cursor: '0',
    count: String(HOME_COUNT),
    version_code: '170400',
    version_name: '17.4.0',
    cookie_enabled: 'true',
    platform: 'PC'
  });
  const response = await http.request(`${FEED_API}?${query}`, { headers: requestHeaders, timeoutMs: 20000 });

  // 抖音 Argus 风控对 feed 接口要求正式 UIFID（UIFID_TEMP 不算），缺了直接 403 且响应体不是 JSON。
  if (response.status === 403) {
    const names = cookieNames(cookie);
    const missing = REQUIRED_LOGIN_COOKIES.filter((name) => !names.includes(name));
    throw fail(
      CODES.PLATFORM_REJECTED,
      missing.length
        ? `主页 feed 被抖音风控拒绝（HTTP 403），已存 Cookie 缺少 ${missing.join('、')}；现有键：${names.join(',') || '无'}。换一个能下发 UIFID 的登录地址重试`
        : `主页 feed 被抖音风控拒绝（HTTP 403），已存 Cookie 含 ${REQUIRED_LOGIN_COOKIES.join('、')}，应是接口签名限制；现有键：${names.join(',')}`
    );
  }

  const root = parseJson(ensureNotLimited(response, '主页 feed 接口'), '主页 feed 接口');

  if (typeof root.status_code === 'number' && root.status_code !== 0) {
    throw fail(CODES.PLATFORM_REJECTED, `主页 feed 接口拒绝：status_code=${root.status_code}`);
  }

  const awemeList = Array.isArray(root.aweme_list) ? root.aweme_list : [];
  if (awemeList.length === 0) {
    throw fail(CODES.PARSE_FAILED, '主页没有返回作品，Cookie 可能已失效或该账号作品不可见');
  }

  const built = buildMedia(awemeList, downloadHeaders);
  if (built.media.length === 0) {
    throw fail(CODES.PARSE_FAILED, '主页作品里没有可下载的直链');
  }

  const degraded = [];
  if (awemeList.length < HOME_COUNT) {
    degraded.push({ reason: `主页返回 ${awemeList.length} 个作品，不足请求的 ${HOME_COUNT} 条` });
  }
  if (built.skipped > 0) {
    degraded.push({ reason: `${built.skipped} 个作品没取到直链，已跳过` });
  }

  const author = (awemeList[0] && awemeList[0].author && awemeList[0].author.nickname) || '';
  const onlyImages = built.media.every((item) => item.role === 'image');

  const resource = buildResource({
    platform: 'douyin_home',
    title: `${author || '抖音主页'} · ${built.works} 个作品`,
    author,
    cover: pickCover(awemeList),
    kind: onlyImages ? 'images' : 'video',
    // play_addr 是压缩版；主页批量不逐条探原画，避免 18 次额外请求。
    quality: 'compressed',
    media: built.media
  });

  return {
    resource,
    meta: { duration: '', parts: built.works },
    degraded
  };
}

module.exports = { resolve, extractSecUid, buildMedia, cookieNames, HOME_COUNT, CREDENTIAL_KEY, LOGIN_URL, LOGIN_TARGET_DOMAIN, LOGIN_REQUIRED_COOKIES: REQUIRED_LOGIN_COOKIES, mediaHeaders };
