'use strict';
/**
 * 聊天图片输入上传。
 *
 * 豆包图片不走内联 base64，要走四步：
 *   ① POST /alice/resource/prepare_upload 拿 imagex 临时凭据
 *   ② GET  ?Action=ApplyImageUpload 拿 TOS 上传地址
 *   ③ POST 上传地址直传二进制（带 Content-CRC32 与 X-Storage-U）
 *   ④ POST ?Action=CommitImageUpload 提交并拿最终 Uri
 * imagex 接口签名是 AWS S3 V4（service=imagex，region=cn-north-1）。
 */
const { createHash, createHmac, randomUUID } = require('node:crypto');
const { basename } = require('node:path');
const { ProviderError } = require('./errors');

const IMAGEX_SERVICE = 'a9rns2rl98';
const PREPARE_PATH = '/alice/resource/prepare_upload';
const PREPARE_BODY = { tenant_id: '5', scene_id: '5', resource_type: 2 };
const REGION = 'cn-north-1';
const SERVICE = 'imagex';
const IMAGEX_VERSION = '2018-08-01';
const MAX_BYTES = 20 * 1024 * 1024;

function sniffImage(buffer) {
  if (buffer.length < 12) return undefined;
  if (buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
    if (buffer.length >= 24) {
      return { format: 'png', mime: 'image/png', width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }
    return { format: 'png', mime: 'image/png', width: 0, height: 0 };
  }
  if (buffer[0] === 0xff && buffer[1] === 0xd8) {
    let at = 2;
    while (at + 9 < buffer.length) {
      if (buffer[at] !== 0xff) { at += 1; continue; }
      const marker = buffer[at + 1];
      if ([0xc0, 0xc1, 0xc2, 0xc3, 0xc5, 0xc6, 0xc7, 0xc9, 0xca, 0xcb, 0xcd, 0xce, 0xcf].includes(marker)) {
        return { format: 'jpeg', mime: 'image/jpeg', height: buffer.readUInt16BE(at + 5), width: buffer.readUInt16BE(at + 7) };
      }
      at += 2 + buffer.readUInt16BE(at + 2);
    }
    return { format: 'jpeg', mime: 'image/jpeg', width: 0, height: 0 };
  }
  if (buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
    return { format: 'webp', mime: 'image/webp', width: 0, height: 0 };
  }
  if (buffer.subarray(0, 3).toString('ascii') === 'GIF') {
    return { format: 'gif', mime: 'image/gif', width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
  }
  return undefined;
}

function crc32(buffer) {
  let crc = 0xffffffff;
  for (let i = 0; i < buffer.length; i += 1) {
    crc ^= buffer[i];
    for (let bit = 0; bit < 8; bit += 1) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return ((crc ^ 0xffffffff) >>> 0).toString(16).padStart(8, '0');
}

const hmac = (key, str) => createHmac('sha256', key).update(str, 'utf8').digest();
const sha256hex = (data) => createHash('sha256').update(data).digest('hex');

function signS3V4({ accessKeyId, secretAccessKey, sessionToken, method, host, path = '/', query = {}, body = Buffer.alloc(0), date = new Date() }) {
  const amzDate = date.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const shortDate = amzDate.slice(0, 8);
  const payloadHash = sha256hex(Buffer.isBuffer(body) ? body : Buffer.from(body ?? ''));
  const baseHeaders = { host, 'x-amz-date': amzDate };
  if (sessionToken) baseHeaders['x-amz-security-token'] = sessionToken;
  const names = Object.keys(baseHeaders).sort();
  const canonicalHeaders = `${names.map((k) => `${k}:${baseHeaders[k]}`).join('\n')}\n`;
  const signedHeaders = names.join(';');
  const canonicalQuery = Object.entries(query)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
    .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
    .join('&');
  const canonicalRequest = [method.toUpperCase(), path, canonicalQuery, canonicalHeaders, signedHeaders, payloadHash].join('\n');
  const scope = `${shortDate}/${REGION}/${SERVICE}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${secretAccessKey}`, shortDate);
  const kRegion = hmac(kDate, REGION);
  const kService = hmac(kRegion, SERVICE);
  const kSigning = hmac(kService, 'aws4_request');
  const signature = hmac(kSigning, stringToSign).toString('hex');
  const headers = {
    'x-amz-date': amzDate,
    'x-amz-content-sha256': payloadHash,
  };
  if (sessionToken) headers['x-amz-security-token'] = sessionToken;
  headers.Authorization = `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
  return { headers, canonicalQuery };
}

async function imagexCall(fetcher, token, host, action, extraQuery, body = Buffer.alloc(0), method = 'POST', signal) {
  const query = { Action: action, Version: IMAGEX_VERSION, ...extraQuery };
  const { headers } = signS3V4({
    accessKeyId: token.access_key,
    secretAccessKey: token.secret_key,
    sessionToken: token.session_token,
    method,
    host,
    path: '/',
    query,
    body,
  });
  const qs = Object.entries(query).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`).join('&');
  const init = { method, headers: { ...headers } };
  if (method !== 'GET') {
    init.headers['Content-Type'] = 'application/json';
    init.body = body;
  }
  if (signal) init.signal = signal;
  const response = await fetcher(`https://${host}/?${qs}`, init);
  const text = await response.text();
  let json;
  try { json = JSON.parse(text); } catch { json = undefined; }
  if (!response.ok || json?.ResponseMetadata?.Error) {
    const code = json?.ResponseMetadata?.Error?.Code ?? response.status;
    const msg = json?.ResponseMetadata?.Error?.Message ?? text.slice(0, 200);
    throw new ProviderError(`图片${action === 'ApplyImageUpload' ? '上传申请' : '提交'}失败：${code} ${msg}`, 502, 'image_upload_failed');
  }
  return json?.Result ?? {};
}

/** 把 data: / http(s): / 本地路径读成字节 */
async function loadImage(url, signal, fetcher = fetch) {
  const text = String(url || '');
  if (!text) throw new ProviderError('图片地址为空。', 400, 'invalid_image');

  const dataMatch = text.match(/^data:([^;,]+)?(;base64)?,(.*)$/s);
  if (dataMatch) {
    const mime = dataMatch[1] || 'image/png';
    if (!/^image\//.test(mime)) throw new ProviderError(`不支持的内容类型 ${mime}。`, 400, 'unsupported_image');
    const data = dataMatch[2]
      ? Buffer.from(dataMatch[3], 'base64')
      : Buffer.from(decodeURIComponent(dataMatch[3]), 'utf8');
    if (data.length > MAX_BYTES) throw new ProviderError('图片超过 20MB。', 400, 'image_too_large');
    return { data, name: `image.${mime.split('/')[1] || 'png'}` };
  }

  if (/^https?:\/\//i.test(text)) {
    const response = await fetcher(text, { signal: signal ?? AbortSignal.timeout(60_000) });
    if (!response.ok) throw new ProviderError(`下载图片失败（${response.status}）。`, 400, 'image_download_failed');
    const length = Number(response.headers.get('content-length') || 0);
    if (length > MAX_BYTES) throw new ProviderError('图片超过 20MB。', 400, 'image_too_large');
    const data = Buffer.from(await response.arrayBuffer());
    if (data.length > MAX_BYTES) throw new ProviderError('图片超过 20MB。', 400, 'image_too_large');
    const name = basename(new URL(text).pathname) || 'image.png';
    return { data, name };
  }

  const { readFile } = require('node:fs/promises');
  const filePath = text.startsWith('file://') ? new URL(text).pathname : text;
  try {
    const data = await readFile(filePath);
    if (data.length > MAX_BYTES) throw new ProviderError('图片超过 20MB。', 400, 'image_too_large');
    return { data, name: basename(filePath) || 'image.png' };
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    throw new ProviderError(`读取本地图片失败：${error.message}`, 400, 'image_read_failed');
  }
}

/** 上传一张图片，返回可放进 attachment_block 的附件对象 */
async function uploadImage(session, image, signal) {
  const fetcher = session.fetcher || fetch;
  let buffer;
  if (Buffer.isBuffer(image?.data)) buffer = image.data;
  else if (image?.data && typeof image.data === 'string') buffer = (await loadImage(image.data, signal, fetcher)).data;
  else buffer = (await loadImage(image, signal, fetcher)).data;
  if (buffer.length > MAX_BYTES) throw new ProviderError('图片超过 20MB。', 400, 'image_too_large');
  const info = sniffImage(buffer);
  if (!info) throw new ProviderError('不认识的图片格式，只支持 png / jpeg / webp / gif。', 400, 'unsupported_image');

  const prepared = await session.json(PREPARE_PATH, PREPARE_BODY);
  const token = prepared?.upload_auth_token ?? prepared?.data?.upload_auth_token;
  const host = prepared?.upload_host ?? prepared?.data?.upload_host;
  const serviceId = prepared?.service_id ?? prepared?.data?.service_id ?? IMAGEX_SERVICE;
  if (!token?.access_key || !token?.secret_key || !host) {
    throw new ProviderError('豆包没有返回图片上传凭据，可能是接口变了。', 502, 'image_upload_failed');
  }

  const applied = await imagexCall(
    fetcher, token, host, 'ApplyImageUpload',
    {
      ServiceId: serviceId,
      NeedFallback: 'true',
      FileSize: String(buffer.length),
      FileExtension: `.${info.format === 'jpeg' ? 'jpg' : info.format}`,
    },
    Buffer.alloc(0), 'GET', signal,
  );
  const address = applied.UploadAddress;
  const store = address?.StoreInfos?.[0];
  const uploadHost = address?.UploadHosts?.[0];
  if (!store?.StoreUri || !store?.Auth || !uploadHost || !address?.SessionKey) {
    throw new ProviderError('豆包没有返回图片上传地址，可能是接口变了。', 502, 'image_upload_failed');
  }

  const putHeaders = {
    'Content-CRC32': crc32(buffer),
    'Content-Type': 'application/octet-stream',
    Authorization: store.Auth,
  };
  const uid = session.uid || session.identity?.uid;
  if (uid) putHeaders['X-Storage-U'] = String(uid);
  const putResponse = await fetcher(`https://${uploadHost}/upload/v1/${store.StoreUri}`, {
    method: 'POST',
    headers: putHeaders,
    body: buffer,
    signal,
  });
  const putText = await putResponse.text();
  if (!putResponse.ok) {
    throw new ProviderError(`图片上传到 TOS 失败：HTTP ${putResponse.status} ${putText.slice(0, 160)}`, 502, 'image_upload_failed');
  }

  const committed = await imagexCall(
    fetcher, token, host, 'CommitImageUpload',
    { ServiceId: serviceId },
    Buffer.from(JSON.stringify({ SessionKey: address.SessionKey, SuccessOids: [store.StoreUri] })),
    'POST', signal,
  );
  const imageUri = committed?.Results?.[0]?.Uri
    ?? committed?.PluginResult?.[0]?.ImageUri
    ?? store.StoreUri;
  if (!imageUri) throw new ProviderError('图片提交后没拿到地址，可能是接口变了。', 502, 'image_upload_failed');

  const plugin = committed?.PluginResult?.[0];
  const width = plugin?.ImageWidth ?? info.width;
  const height = plugin?.ImageHeight ?? info.height;
  const format = String(plugin?.ImageFormat ?? info.format).toLowerCase();
  const name = (image && typeof image === 'object' && image.name) || `image.${format}`;

  return {
    type: 1,
    identifier: randomUUID(),
    image: {
      name,
      uri: imageUri,
      image_ori: { url: '', width, height, format, url_formats: {} },
    },
    parse_state: 0,
    review_state: 1,
    upload_status: 1,
    progress: 100,
    src: '',
  };
}

module.exports = {
  MAX_BYTES,
  sniffImage,
  crc32,
  signS3V4,
  loadImage,
  uploadImage,
  _internal: { crc32, signS3V4, IMAGEX_SERVICE, PREPARE_PATH, PREPARE_BODY },
};
