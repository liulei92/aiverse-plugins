'use strict';

const MIME_EXT = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'audio/mp4': '.m4a',
  'audio/mpeg': '.mp3',
  'audio/flac': '.flac',
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/heic': '.heic',
  'image/gif': '.gif'
};

function extFromMime(mime) {
  const key = String(mime || '').toLowerCase().split(';')[0].trim();
  return MIME_EXT[key] || '';
}

/** 文件名清洗：取首行、去话题标记、限制长度，避免把整段文案当文件名。 */
function sanitizeFilename(title, fallback = 'svp') {
  const firstLine = String(title || '').split('\n')[0];
  const raw = firstLine
    .replace(/\[话题\]#/g, ' ')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/[/\\:*?"<>|]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^[.\s#]+|[.\s]+$/g, '');
  const sliced = raw.slice(0, 32).trim();
  return sliced || fallback;
}

/**
 * 批量命名：单条用「名称.后缀」，图集用「名称_1.jpg」，多段视频用「名称_part1.mp4」。
 * 返回 [{ mediaIndex, name }]，下标与 resource.media 对齐。
 * 条目自带 title（抖音主页每个作品一组）时按组命名，组内多文件的序号从 1 重新数，
 * 不把全局 segment（作品号×100+文件号）拼进文件名。
 */
function planNames(resource) {
  const fallback = resource.platform || 'svp';
  const media = resource.media || [];
  const images = media.filter((item) => item.role === 'image').length;
  const videos = media.filter((item) => item.role === 'video').length;

  const groupTotal = new Map();
  for (const item of media) {
    if (!item.title) continue;
    groupTotal.set(item.title, (groupTotal.get(item.title) || 0) + 1);
  }
  const groupSeen = new Map();

  const used = new Set();
  return media.map((item, index) => {
    const base = sanitizeFilename(item.title || resource.title, fallback);
    const ext = extFromMime(item.mime) || (item.role === 'video' ? '.mp4' : item.role === 'image' ? '.jpg' : '');
    const groupSize = item.title ? groupTotal.get(item.title) || 0 : 0;
    let name;
    if (groupSize > 1) {
      const seq = (groupSeen.get(item.title) || 0) + 1;
      groupSeen.set(item.title, seq);
      name = `${base}_${seq}${ext}`;
    } else if (groupSize === 1) name = `${base}${ext}`;
    else if (item.role === 'image' && images > 1) name = `${base}_${item.segment}${ext}`;
    else if (item.role === 'video' && videos > 1) name = `${base}_part${item.segment}${ext}`;
    else if (item.role === 'audio') name = `${base}_audio${ext}`;
    else name = `${base}${ext}`;

    let unique = name;
    let counter = 1;
    while (used.has(unique)) {
      const dot = name.lastIndexOf('.');
      unique = dot > 0 ? `${name.slice(0, dot)} (${counter})${name.slice(dot)}` : `${name} (${counter})`;
      counter += 1;
    }
    used.add(unique);
    return { mediaIndex: index, name: unique };
  });
}

function curlQuote(value) {
  // curl 配置文件用双引号包裹，内部 " 与 \ 需要转义。
  return `"${String(value).replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * 请求头 + 地址写进 curl 配置文件，命令里只引用配置文件：
 * URL 常有 & 和 ?，避免在 shell 里二次解释。
 */
function buildCurlConfig(url, headers, outputPath) {
  const lines = ['location', 'fail', 'silent', 'show-error', `url = ${curlQuote(url)}`];
  if (outputPath) lines.push(`output = ${curlQuote(outputPath)}`);
  for (const [name, value] of Object.entries(headers || {})) {
    if (value === undefined || value === null || value === '') continue;
    lines.push(`header = ${curlQuote(`${name}: ${value}`)}`);
  }
  return `${lines.join('\n')}\n`;
}

/** 执行环境里的命令行：跑 curl，再把退出码写进哨兵文件（宿主拿不到 exitCode）。 */
function buildCommand(configPath, rcPath) {
  return `curl -K ${curlQuote(configPath)}; echo $? > ${curlQuote(rcPath)}`;
}

/** 从 df -k 的输出里取可用 KB。 */
function parseDfAvailableKb(output) {
  const lines = String(output || '').trim().split('\n').filter(Boolean);
  const dataLine = lines.length > 1 ? lines[lines.length - 1] : lines[0];
  if (!dataLine) return null;
  const parts = dataLine.trim().split(/\s+/);
  if (parts.length < 4) return null;
  const available = Number(parts[3]);
  return Number.isFinite(available) ? available : null;
}

/** 用 Range 探测总大小（只下 1 字节）；失败返回 0，不拦截主流程。 */
async function probeSize(http, item, timeoutMs = 15000) {
  try {
    const response = await http.request(item.url, {
      headers: { ...item.headers, Range: 'bytes=0-0' },
      timeoutMs
    });
    const range = response.headers['content-range'] || '';
    const total = Number(String(range).split('/')[1]);
    if (Number.isFinite(total) && total > 0) return total;
    const length = Number(response.headers['content-length']);
    return Number.isFinite(length) && length > 0 ? length : 0;
  } catch {
    return 0;
  }
}

function formatSize(bytes) {
  const value = Number(bytes) || 0;
  if (value <= 0) return '';
  if (value < 1024) return `${value} B`;
  if (value < 1024 * 1024) return `${(value / 1024).toFixed(0)} KB`;
  return `${(value / 1024 / 1024).toFixed(1)} MB`;
}

module.exports = {
  extFromMime,
  sanitizeFilename,
  planNames,
  buildCurlConfig,
  buildCommand,
  parseDfAvailableKb,
  curlQuote,
  probeSize,
  formatSize
};