'use strict';

const { CODES, fail } = require('../errors');
const { createMediaItem, buildResource, formatDuration, imageMime } = require('../media');
const { ensureNotLimited } = require('../http');

const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36';
const REFERER = 'https://www.douyin.com/';
const DETAIL_API = 'https://api.amemv.com/aweme/v1/aweme/detail/';
// 原画唯一可靠入口：302 到高码率 CDN。play_addr 直连只有 2.4 MB 压缩版。
const ORIGINAL_PLAY = 'https://aweme.snssdk.com/aweme/v1/play/';
// 无 Cookie 恒 403 的那条 play 入口，必须过滤掉。
const BLOCKED_HOST = 'www.douyin.com';

function toHttps(url) {
  return typeof url === 'string' && url.startsWith('http://') ? `https://${url.slice(7)}` : url;
}

function headers() {
  return {
    'User-Agent': MOBILE_UA,
    Referer: REFERER,
    Accept: 'application/json, text/plain, */*'
  };
}

function extractAwemeId(url) {
  const text = String(url || '');
  const pathId = text.match(/\/(?:video|note|share\/video|share\/note)\/(\d{15,20})/);
  if (pathId) return pathId[1];
  const modal = text.match(/[?&]modal_id=(\d{15,20})/);
  return modal ? modal[1] : null;
}

function parseJson(response, label) {
  try {
    return JSON.parse(response.body);
  } catch {
    throw fail(CODES.PARSE_FAILED, `${label} 返回的不是 JSON（HTTP ${response.status}）`);
  }
}

async function fetchDetail(http, awemeId, requestHeaders) {
  const query = `aweme_id=${encodeURIComponent(awemeId)}&aid=6383&device_platform=web&version_code=190500&version_name=19.5.0`;
  const body = parseJson(
    ensureNotLimited(await http.request(`${DETAIL_API}?${query}`, { headers: requestHeaders }), '详情接口'),
    '详情接口'
  );
  if (body.status_code !== 0) {
    throw fail(CODES.PLATFORM_REJECTED, `详情接口拒绝：status_code=${body.status_code}`);
  }
  // 假 id 也回 status_code=0，必须再看 aweme_detail 是否为空。
  const detail = body.aweme_detail;
  if (!detail || !detail.aweme_id) {
    throw fail(CODES.PARSE_FAILED, '详情接口没有返回作品数据（作品可能已删除或不可见）');
  }
  if (String(detail.aweme_id) !== String(awemeId)) {
    throw fail(CODES.PARSE_FAILED, '详情接口返回的作品与请求的不一致');
  }
  return detail;
}

/** 图片取 url_list（无水印）；download_url_list 带 tplv-dy-water 水印，禁用。 */
function pickImageUrl(image) {
  const list = Array.isArray(image && image.url_list) ? image.url_list : [];
  return list.find((url) => typeof url === 'string' && url) || '';
}

function pickLiveVideoUrl(image) {
  const live = image && image.video;
  const list = live && live.play_addr && Array.isArray(live.play_addr.url_list) ? live.play_addr.url_list : [];
  return list.find((url) => typeof url === 'string' && url) || '';
}

function playableUrls(video) {
  const list = video && video.play_addr && Array.isArray(video.play_addr.url_list) ? video.play_addr.url_list : [];
  return list.filter((url) => {
    if (typeof url !== 'string' || !url) return false;
    try {
      return new URL(url).hostname.toLowerCase() !== BLOCKED_HOST;
    } catch {
      return false;
    }
  });
}

async function buildVideoMedia(http, detail, requestHeaders, degraded) {
  const video = detail.video || {};
  const uri = video.play_addr && video.play_addr.uri;
  const fallbacks = playableUrls(video);

  let direct = '';
  let quality = 'compressed';
  if (uri) {
    const entry = `${ORIGINAL_PLAY}?video_id=${encodeURIComponent(uri)}&ratio=default&line=0`;
    try {
      // 只取 1 字节：跟随 302 拿 CDN 直链，不把整个原画拖下来。
      const probe = await http.follow(entry, {
        headers: { ...requestHeaders, Range: 'bytes=0-0' },
        timeoutMs: 20000,
        maxRedirects: 3
      });
      if (probe.status >= 200 && probe.status < 300) {
        direct = probe.url;
        quality = 'original';
      } else {
        degraded.push({ reason: `原画入口返回 ${probe.status}，退到压缩版` });
      }
    } catch (error) {
      degraded.push({ reason: `原画入口失败（${error.code || error.message}），退到压缩版` });
    }
  } else {
    degraded.push({ reason: '缺少 play_addr.uri，无法请求原画' });
  }

  if (!direct) {
    if (fallbacks.length === 0) throw fail(CODES.PARSE_FAILED, '没有可用的播放地址');
    direct = toHttps(fallbacks[0]);
  }

  const candidates = fallbacks
    .map(toHttps)
    .filter((url) => url !== direct)
    .map((url) => ({ url, mime: 'video/mp4', note: 'compressed' }));

  return {
    media: [createMediaItem({
      url: direct,
      headers: requestHeaders,
      mime: 'video/mp4',
      role: 'video',
      segment: 1,
      candidates
    })],
    quality,
    duration: video.duration ? Math.round(Number(video.duration) / 1000) : 0
  };
}

function buildImageMedia(detail, requestHeaders) {
  const images = Array.isArray(detail.images) ? detail.images : [];
  const media = [];
  let hasLive = false;

  images.forEach((image, index) => {
    const url = pickImageUrl(image);
    if (!url) return;
    media.push(createMediaItem({
      url: toHttps(url),
      headers: requestHeaders,
      mime: imageMime(url),
      role: 'image',
      segment: index + 1
    }));
    const liveUrl = pickLiveVideoUrl(image);
    if (liveUrl) {
      hasLive = true;
      media.push(createMediaItem({
        url: toHttps(liveUrl),
        headers: requestHeaders,
        mime: 'video/mp4',
        role: 'video',
        segment: index + 1
      }));
    }
  });

  if (media.length === 0) throw fail(CODES.PARSE_FAILED, '图集里没有可下载的图片');

  // 图文作品的 video 字段是背景音乐（duration=0、audio/mp4），单独作为一条音频。
  const bgmList = playableUrls(detail.video);
  if (bgmList.length > 0) {
    media.push(createMediaItem({
      url: toHttps(bgmList[0]),
      headers: requestHeaders,
      mime: 'audio/mp4',
      role: 'audio',
      segment: images.length + 1
    }));
  }

  return { media, kind: hasLive ? 'live' : 'images' };
}

async function resolve({ url }, ctx) {
  const http = ctx.http;
  const requestHeaders = headers();

  let target = url;
  let awemeId = extractAwemeId(target);
  if (!awemeId) {
    const followed = await http.follow(target, { headers: requestHeaders, timeoutMs: 15000, maxRedirects: 5 });
    target = followed.url;
    awemeId = extractAwemeId(target);
    // 主页分享也常是 v.douyin.com 短链，落点能看出是主页，直接指路而不是报「找不到 id」。
    if (!awemeId && /\/user\//i.test(target)) {
      throw fail(CODES.LINK_UNSUPPORTED, '这是抖音主页链接，主页批量解析暂不支持；要存单个作品请粘该作品本身的分享链接');
    }
  }
  if (!awemeId) throw fail(CODES.LINK_UNSUPPORTED, '没能从链接里找到作品 id');

  const detail = await fetchDetail(http, awemeId, requestHeaders);
  const degraded = [];
  const images = Array.isArray(detail.images) ? detail.images : [];

  let built;
  let quality = 'compressed';
  let duration = 0;
  if (images.length > 0) {
    built = buildImageMedia(detail, requestHeaders);
  } else {
    const video = await buildVideoMedia(http, detail, requestHeaders, degraded);
    built = { media: video.media, kind: 'video' };
    quality = video.quality;
    duration = video.duration;
  }

  const cover = (Array.isArray(detail.images) && detail.images[0] && pickImageUrl(detail.images[0]))
    || (detail.video && detail.video.cover && Array.isArray(detail.video.cover.url_list) ? detail.video.cover.url_list[0] : '')
    || '';

  const resource = buildResource({
    platform: 'douyin',
    title: String(detail.desc || '').trim(),
    author: (detail.author && detail.author.nickname) || '',
    cover: toHttps(cover),
    kind: built.kind,
    quality,
    media: built.media
  });

  return {
    resource,
    meta: { duration: duration > 0 ? formatDuration(duration) : '', parts: 1 },
    degraded
  };
}

module.exports = { resolve, extractAwemeId, pickImageUrl, buildImageMedia };