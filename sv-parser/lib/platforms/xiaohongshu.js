'use strict';

const { CODES, fail } = require('../errors');
const { createMediaItem, buildResource, formatDuration, imageMime } = require('../media');
const { ensureNotLimited } = require('../http');

// 实测：移动 UA 能拿到笔记数据，桌面 UA 被 302 挡掉。桌面 UA 只作兜底。
const MOBILE_UA =
  'Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Mobile Safari/537.36';
const DESKTOP_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const REFERER = 'https://www.xiaohongshu.com';
const SHORT_HOST = /(^|\.)xhslink\.(cn|com)$/;

function toHttps(url) {
  return typeof url === 'string' && url.startsWith('http://') ? `https://${url.slice(7)}` : url;
}

/** 把小红书图集地址的 mime 判断从平台层搬到 media 层，这里保留导出供单测使用。 */

function baseHeaders(ua, credential) {
  const headers = {
    'User-Agent': ua,
    Referer: REFERER,
    Accept: 'text/html,application/xhtml+xml,application/json;q=0.9,*/*;q=0.8',
    'Accept-Language': 'zh-CN,zh;q=0.9'
  };
  if (credential) headers.Cookie = `web_session=${credential}`;
  return headers;
}

async function readCredential(ctx) {
  if (!ctx.host || typeof ctx.host.call !== 'function') return '';
  try {
    const result = await ctx.host.call('host.secrets.get', { key: 'sv.credential.xiaohongshu' });
    return result && typeof result.value === 'string' ? result.value.trim() : '';
  } catch {
    return '';
  }
}

/** 从页面里抠出 window.__INITIAL_STATE__；原页面里带裸 undefined，先换成 null 再解析。 */
function extractState(html) {
  const match = String(html || '').match(/window\.__INITIAL_STATE__\s*=\s*(\{[\s\S]*?\})<\/script>/i);
  if (!match) return null;
  try {
    return JSON.parse(match[1].replace(/\bundefined\b/g, 'null'));
  } catch {
    return null;
  }
}

const looksLikeNote = (value) =>
  Boolean(value) &&
  typeof value === 'object' &&
  (Boolean(value.noteId) || Boolean(value.type) || Array.isArray(value.imageList) || Boolean(value.video));

/**
 * 笔记位置有两处：上游主路径 note.noteDetailMap，实测样本走的是 noteData.data.noteData。
 * 两个都试，先命中先用。
 */
function findNote(state) {
  const direct = state && state.noteData && state.noteData.data && state.noteData.data.noteData;
  if (looksLikeNote(direct)) return direct;

  const map = state && state.note && state.note.noteDetailMap;
  if (map && typeof map === 'object') {
    for (const key of Object.keys(map)) {
      const note = map[key] && map[key].note;
      if (looksLikeNote(note)) return note;
    }
  }
  return null;
}

function pickStreams(streams) {
  const list = [];
  for (const codec of Object.keys(streams || {})) {
    for (const item of streams[codec] || []) {
      if (item && typeof item.masterUrl === 'string' && item.masterUrl) list.push({ ...item, codec });
    }
  }
  list.sort((a, b) => (Number(b.videoBitrate) || 0) - (Number(a.videoBitrate) || 0));
  return list;
}

function mediaFromStreams(list, headers, segment) {
  const [best, ...rest] = list;
  return createMediaItem({
    url: toHttps(best.masterUrl),
    headers,
    mime: 'video/mp4',
    role: 'video',
    segment,
    candidates: rest.map((item) => ({
      url: toHttps(item.masterUrl),
      mime: 'video/mp4',
      note: `${item.codec} ${item.width}x${item.height}`
    }))
  });
}

function buildFromNote(note, headers) {
  const images = Array.isArray(note.imageList) ? note.imageList : [];
  const streams = (note.video && note.video.media && note.video.media.stream) || {};
  const streamList = pickStreams(streams);
  const type = String(note.type || '').toLowerCase();

  // 视频笔记：imageList 只是封面，正文是一条 mp4。
  if (type === 'video' || (images.length === 0 && streamList.length > 0)) {
    if (streamList.length === 0) throw fail(CODES.PARSE_FAILED, '视频笔记没有可用的播放地址');
    return {
      kind: 'video',
      media: [mediaFromStreams(streamList, headers, 1)],
      duration: note.video && note.video.capa ? note.video.capa.duration : undefined
    };
  }

  // 图集 / 实况：每张图一条；带 stream 的再配一条视频，段号与图片对齐保留配对关系。
  const media = [];
  let hasLive = false;
  images.forEach((image, index) => {
    if (!image || typeof image.url !== 'string' || !image.url) return;
    media.push(createMediaItem({
      url: toHttps(image.url),
      headers,
      mime: imageMime(image.url),
      role: 'image',
      segment: index + 1
    }));
    const live = pickStreams(image.stream);
    if (live.length > 0) {
      hasLive = true;
      media.push(mediaFromStreams(live, headers, index + 1));
    }
  });

  if (media.length === 0) throw fail(CODES.PARSE_FAILED, '笔记里没有可下载的图片');
  return { kind: hasLive ? 'live' : 'images', media, duration: undefined };
}

function titleOf(note) {
  const title = typeof note.title === 'string' ? note.title.trim() : '';
  if (title) return title;
  // 小红书 title 常为空，回退到正文首行；正文里 [#xxx[话题]#] 这种标记会把截断点切得很碎，先清掉。
  const desc = typeof note.desc === 'string' ? note.desc.trim() : '';
  if (!desc) return '';
  const cleaned = desc.split('\n')[0].replace(/\[话题\]#/g, ' ').replace(/\s+/g, ' ').trim();
  return (cleaned || desc.split('\n')[0]).slice(0, 30);
}

async function resolve({ url }, ctx) {
  const http = ctx.http;
  const credential = await readCredential(ctx);
  const headers = baseHeaders(MOBILE_UA, credential);

  let target = url;
  const host = (() => {
    try {
      return new URL(target).hostname.toLowerCase();
    } catch {
      return '';
    }
  })();
  if (SHORT_HOST.test(host)) {
    const followed = await http.follow(target, { headers, timeoutMs: 15000, maxRedirects: 5 });
    target = followed.url;
  }

  const degraded = [];
  let html = ensureNotLimited(await http.request(target, { headers }), '笔记页').body;
  let note = findNote(extractState(html));

  if (!note) {
    const desktop = ensureNotLimited(await http.request(target, { headers: baseHeaders(DESKTOP_UA, credential) }), '笔记页（桌面 UA）');
    note = findNote(extractState(desktop.body));
    if (note) degraded.push({ reason: '移动 UA 未取到笔记数据，已用桌面 UA 兜底' });
  }
  if (!note) {
    throw fail(CODES.PARSE_FAILED, '页面里没有笔记数据（可能需要配置 Cookie，或链接缺少 xsec_token）');
  }

  const built = buildFromNote(note, headers);
  const cover = (Array.isArray(note.imageList) && note.imageList[0] && note.imageList[0].url)
    || (note.cover && note.cover.url)
    || '';

  const resource = buildResource({
    platform: 'xiaohongshu',
    title: titleOf(note),
    author: (note.user && (note.user.nickName || note.user.nickname)) || '',
    cover: toHttps(cover),
    kind: built.kind,
    // 实测视频最高 720×1280，图集是 1080 宽的压缩图，一律不承诺原画。
    quality: 'compressed',
    media: built.media
  });

  return {
    resource,
    meta: { duration: formatDuration(built.duration), parts: 1 },
    degraded
  };
}

module.exports = { resolve, extractState, findNote, imageMime, titleOf, MOBILE_UA, DESKTOP_UA };