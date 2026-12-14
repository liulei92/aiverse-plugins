'use strict';

/**
 * Loomy 协议核心（P1 范围：账号域签名登录、会话请求、模型目录、请求适配纯函数）。
 *
 * 请求形态移植自：
 *   - Loomy 2.0 桌面客户端的模型请求头与账号域签名（见下）
 *   - aimod-cc/agent2api 的 providers/loomy（MIT）
 *   - magpie-community/plugins packages/loomy@0.1.14（固定提交 b2116249）
 *
 * 端点（全部由固定提交核实）：
 *   POST {account}/login/phone/sendMsgCode   发短信验证码（HMAC-SHA1 签名）
 *   POST {account}/login/phone/checkCode     校验验证码换 session（14 天）
 *   GET  {gateway}/api/v1/models             模型目录
 *   POST {gateway}/api/v1/chat/completions   对话
 *   POST {gateway}/api/v1/images/generations 生图
 *   GET  {gateway}/api/v2/points/records     积分记录（含双钱包余额）
 *   POST {gateway}/api/v1/points/first-login 每日首登（签到）
 */

const crypto = require('crypto');

const env = (name, fallback) => {
  const v = process.env[name];
  const text = typeof v === 'string' ? v.trim() : '';
  return text ? text.replace(/\/+$/, '') : fallback;
};

// 积分/模型/对话网关
const integrationBase = () => env('LOOMY_POINTS_BASE_URL', 'https://loomyad.xunfei.cn');
// 账号域（讯飞 CAccount）；签名常量是客户端安装包内置值，只在此处使用
const xfyunBase = () => env('LOOMY_XFYUN_BASE_URL', 'https://account.xfinfr.com');
const accessKeyId = () => env('LOOMY_XFYUN_ACCESS_KEY_ID', '2thryby66wxi53sk');
const accessKeySecret = () => env('LOOMY_XFYUN_ACCESS_KEY_SECRET', 'zsak6eadrbawz683wf5r3m2snrwj868r');
const appId = () => env('LOOMY_XFYUN_APP_ID', 'GM3LOOMY');
const modelBase = () => `${integrationBase()}/api/v1`;

// 业务码：000000 成功；020002 / 100002 登录态失效
const OK = '000000';
const AUTH_CODES = new Set(['020002', '100002']);
const REQUEST_TIMEOUT = 20_000;

// 客户端登录时申请的时长（14 天）；服务端不提供续期
const SESSION_TTL = 14 * 86400e3;

const CLIENT_VERSION = '2.0.0';
const KERNEL = 'pi/1.4.0';

// ── 账号域签名 ────────────────────────────────────────────────

function escapeSegment(segment) {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase(),
  );
}

function escapedPath(path) {
  let clean = path.startsWith('/') ? path : `/${path}`;
  if (clean.length > 1 && clean.endsWith('/')) clean = clean.slice(0, -1);
  return clean.split('/').map(escapeSegment).join('/');
}

function contentMD5(bodyString) {
  if (!bodyString) return '';
  return crypto.createHash('md5').update(bodyString).digest('base64');
}

/** 九段待签串；后两段（签名头、规范头）在此场景恒为空。 */
function stringToSign(method, path, bodyString, date, nonce) {
  return [
    String(method).toUpperCase(),
    escapedPath(path),
    '',
    contentMD5(bodyString),
    'application/json',
    date,
    nonce,
    '',
    '',
  ].join('\n');
}

/** 构建签名头；date/nonce 可注入，便于离线测试固定比对。 */
function signHeaders(method, path, bodyString, opts) {
  const o = opts || {};
  const date = o.date || new Date().toUTCString();
  const nonce = o.nonce || crypto.randomUUID();
  const signature = crypto
    .createHmac('sha1', accessKeySecret())
    .update(stringToSign(method, path, bodyString, date, nonce))
    .digest('base64');
  const headers = {
    Authorization: `account ${accessKeyId()}:${signature}`,
    Date: date,
    Nonce: nonce,
    'Content-Type': 'application/json',
  };
  const md5 = contentMD5(bodyString);
  if (md5) headers['Content-MD5'] = md5;
  return headers;
}

/** 客户端 `_makeBase()` 信封。 */
function makeBase() {
  const trace =
    [...crypto.createHash('md5').update(crypto.randomUUID()).digest().slice(0, 16)]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  return {
    appid: appId(),
    modelid: 'Web',
    version: '1.0.0',
    devid: 'web',
    ua: 'Loomy|Desktop|Electron|macOS',
    traceid: trace,
  };
}

// ── 响应解析 ──────────────────────────────────────────────────

const codeOf = (payload) => String((payload && payload.code) || '').trim();
const messageOf = (payload) =>
  String((payload && (payload.desc || payload.message)) || '').trim();

function expired(message) {
  const err = new Error(message || 'Loomy 登录态已失效，请重新登录');
  err.signIn = 'expired';
  return err;
}

function httpError(status, said) {
  const words = String(said == null ? '' : said)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
  return new Error(`Loomy 账号接口返回 HTTP ${status}${words ? `：${words}` : ''}`);
}

/**
 * 401/403 只有带登录失效业务码才算 session 结束。
 * 不带码的多是代理/防火墙拦了这次请求，账号保留有效。
 */
function deniedText(status, said) {
  const words = String(said == null ? '' : said)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
  return `Loomy 网关返回 HTTP ${status}，不是登录失效（Loomy 的登录失效是 HTTP 200 加业务码 100002），多半是代理或网络拦截了这次请求${words ? `：${words}` : ''}`;
}

function beijingDate(ts) {
  const d = new Date((ts || Date.now()) + 8 * 3600e3);
  return `${d.getUTCMonth() + 1} 月 ${d.getUTCDate()} 日`;
}

/** 失效提示里带上这次登录的日期；粘贴登录不知道日期就不提。 */
function lapsedText(account, said) {
  const at = Number(account && account.signedInAt);
  const when = Number.isFinite(at) && at > 0 ? `；这次登录在 ${beijingDate(at)}` : '';
  return `Loomy 登录态已失效（${said || 'code=100002'}${when}），请重新登录`;
}

// ── 账号域请求 ────────────────────────────────────────────────

/** 一次签名 POST；body 只序列化一次，签名覆盖实际发送的字节。 */
async function signedPost(pathname, body) {
  const bodyString = JSON.stringify(body);
  let res;
  try {
    res = await fetch(xfyunBase() + pathname, {
      method: 'POST',
      headers: signHeaders('POST', pathname, bodyString),
      body: bodyString,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    });
  } catch (e) {
    throw new Error(`连不上 Loomy 账号接口：${(e && e.message) || e}`);
  }
  const payload = await res.json().catch(() => null);
  if (!payload) throw new Error(`Loomy 账号接口返回了无法解析的内容（HTTP ${res.status}）`);
  if (!res.ok) throw httpError(res.status, messageOf(payload) || JSON.stringify(payload).slice(0, 200));
  return payload;
}

/** 手机号按客户端规则归一：去空白与横线、剥 +86 / 86，必须为中国大陆 11 位。 */
function normalizePhone(raw) {
  const trimmed = String(raw == null ? '' : raw).replace(/[\s-]/g, '');
  let digits = trimmed.replace(/^\+86/, '');
  if (digits.length === 13 && digits.startsWith('86')) digits = digits.slice(2);
  if (/^1[3-9]\d{9}$/.test(digits)) return digits;
  return null;
}

function maskPhone(phone) {
  const text = String(phone || '');
  if (text.length !== 11) return text;
  return `${text.slice(0, 3)}****${text.slice(-4)}`;
}

/** 发验证码，返回 msgid（后续校验用，5 分钟有效）。 */
async function sendMsgCode(phone) {
  const payload = await signedPost('/login/phone/sendMsgCode', {
    base: makeBase(),
    param: { ccode: '86', phone, expire: 300 },
  });
  const code = codeOf(payload);
  if (code !== OK) throw new Error(`验证码发送失败：${messageOf(payload) || 'code=' + code}`);
  const msgid = payload && payload.data && payload.data.msgid;
  if (!msgid) throw new Error('验证码已发送，但上游没有返回 msgid');
  return { msgid: String(msgid) };
}

/** 校验验证码换 session；返回 { session, userId }。 */
async function checkCode(phone, mcode, msgid) {
  const payload = await signedPost('/login/phone/checkCode', {
    base: makeBase(),
    param: { ccode: '86', phone, mcode: String(mcode), msgid, expire: SESSION_TTL / 1000 },
  });
  const code = codeOf(payload);
  if (AUTH_CODES.has(code)) throw new Error('登录失败：登录态已失效，请重新获取验证码');
  if (code !== OK) throw new Error(`登录失败：${messageOf(payload) || 'code=' + code}`);
  const session = String((payload.data && payload.data.session) || '').trim();
  if (!session) throw new Error('登录成功但上游没有返回 session');
  return {
    session,
    userId: String((payload.data && payload.data.userid) || ''),
    signedInAt: Date.now(),
  };
}

// ── 会话请求与客户端身份头 ────────────────────────────────────

/**
 * `X-Loomy-Device-ID`：客户端每次安装一个，按账号稳定派生，让一个账号
 * 始终看起来是同一台机器。没有 userId 时不发这个头（上游同样处理）。
 */
function deviceIdOf(userId) {
  const who = String(userId || '').trim();
  if (!who) return '';
  const h = crypto.createHash('sha256').update(`loomy-device:${who}`).digest('hex');
  const v = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `desktop-${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${v}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const hex = (n) => crypto.randomUUID().replace(/-/g, '').slice(0, n);

/** 对话与生图共用的客户端身份头；生图不带 Kernel，带用途标记。 */
function clientHeaders(account, options) {
  const o = options || {};
  const device = (account && account.deviceId) || deviceIdOf(account && account.userId);
  const headers = {
    'X-Loomy-Client': `loomy-desktop/${CLIENT_VERSION}`,
    traceparent: `00-${hex(32)}-${hex(16)}-01`,
    TurnId: crypto.randomUUID(),
  };
  if (o.kernel !== false) headers['X-Loomy-Kernel'] = KERNEL;
  if (o.purpose) headers['X-Loomy-Request-Purpose'] = String(o.purpose);
  if (device) headers['X-Loomy-Device-ID'] = device;
  return headers;
}

/** 一次带 session 的网关请求；401/403 按业务码判定登录态。 */
async function tokenRequest(method, path, session, body, options) {
  const o = options || {};
  const text = String(session || '').trim();
  if (!text) throw expired('Loomy 账号缺少 session，请重新登录');
  const headers = { token: text, Authorization: `Bearer ${text}` };
  const init = { method, headers, signal: o.signal || AbortSignal.timeout(REQUEST_TIMEOUT) };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(integrationBase() + path, init);
  } catch (e) {
    if (e && (e.name === 'AbortError' || e.name === 'TimeoutError')) throw e;
    throw new Error(`连不上 Loomy 网关：${(e && e.message) || e}`);
  }
  if (res.status === 401 || res.status === 403) {
    const raw = await res.text().catch(() => '');
    let payload = null;
    try {
      payload = JSON.parse(raw);
    } catch (e) {
      payload = null;
    }
    if (AUTH_CODES.has(codeOf(payload))) throw expired(messageOf(payload) || `code=${codeOf(payload)}`);
    throw new Error(deniedText(res.status, messageOf(payload) || raw));
  }
  const payload = await res.json().catch(() => null);
  if (!res.ok) throw httpError(res.status, payload ? messageOf(payload) : '');
  if (!payload) throw new Error('Loomy 网关返回了无法解析的内容');
  return payload;
}

// ── 请求体适配（纯函数，可离线测） ────────────────────────────

/** 思考档折进客户端的 low / medium / high；更宽或未知的档位直接删掉。 */
function foldReasoning(body) {
  let changed = false;
  const fold = (v) => {
    if (v === 'minimal' || v === 'low') return 'low';
    if (v === 'medium') return 'medium';
    if (v === 'high' || v === 'max') return 'high';
    return null;
  };
  if (typeof body.reasoning_effort === 'string') {
    const folded = fold(body.reasoning_effort);
    if (folded !== body.reasoning_effort) {
      if (folded) body.reasoning_effort = folded;
      else delete body.reasoning_effort;
      changed = true;
    }
  }
  if (body.reasoning && typeof body.reasoning === 'object' && typeof body.reasoning.effort === 'string') {
    const folded = fold(body.reasoning.effort);
    if (folded !== body.reasoning.effort) {
      if (folded) body.reasoning.effort = folded;
      else delete body.reasoning.effort;
      changed = true;
    }
  }
  return changed;
}

/**
 * 只有旧版 deepseek 线（`deepseek-v4-flash` / `-0731`）读 `<image_base64>` 标记；
 * DeepSeek-V4.1-Flash 与 `-1017` 收 OpenAI `image_url`，转标记会变成纯文本。
 */
function prefersTagFormat(model) {
  const m = String(model || '')
    .toLowerCase()
    .replace(/^.*\//, '');
  return /^deepseek-v4-flash(?:-0731)?$/.test(m);
}

function toTagText(part) {
  const kind = String((part && part.type) || '').trim().toLowerCase();
  if (kind !== 'image_url' && kind !== 'input_image') return null;
  const url = typeof part.image_url === 'string' ? part.image_url : part.image_url && part.image_url.url;
  if (typeof url !== 'string' || !url.startsWith('data:')) return null;
  return `<image_base64>${url}</image_base64>`;
}

/** 把 data-URI 图片转成标记并并入相邻文本；返回转换数量。 */
function rewriteImagesToTags(body) {
  let converted = 0;
  for (const message of body.messages || []) {
    if (!Array.isArray(message.content)) continue;
    for (let i = message.content.length - 1; i >= 0; i--) {
      const tag = toTagText(message.content[i]);
      if (!tag) continue;
      message.content.splice(i, 1);
      const prev =
        i > 0 && message.content[i - 1] && message.content[i - 1].type === 'text'
          ? message.content[i - 1]
          : null;
      if (prev) prev.text += `\n${tag}`;
      else if (message.content[i] && message.content[i].type === 'text') {
        message.content[i].text = `${tag}\n${message.content[i].text}`;
      } else {
        message.content.splice(i, 0, { type: 'text', text: tag });
      }
      converted++;
    }
  }
  return converted;
}

// ── 模型目录 ──────────────────────────────────────────────────

/** 显示名尾部的点率 `(x3.0)` / `（x3.0）` 拆成独立字段。 */
function splitRateSuffix(name) {
  const trimmed = String(name == null ? '' : name).trimEnd();
  for (const [close, open] of [
    [')', '('],
    ['）', '（'],
  ]) {
    if (!trimmed.endsWith(close)) continue;
    const body = trimmed.slice(0, -1);
    const at = body.lastIndexOf(open);
    if (at < 0) continue;
    const inner = body.slice(at + 1).trim();
    if (!/^x\d+(\.\d+)?$/i.test(inner)) return { name: trimmed, rate: undefined };
    const bare = body.slice(0, at).trimEnd();
    return { name: bare || trimmed, rate: inner.toLowerCase() };
  }
  return { name: trimmed, rate: undefined };
}

const toNum = (v) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

/** 上游目录条目 → 中间结构（models.js 再拼成 OpenAI 形状）。 */
function catalogEntry(entry) {
  const id = String((entry && entry.id) || '').trim();
  if (!id) return null;
  const caps = (entry && entry.capabilities) || {};
  const split = splitRateSuffix((entry && (entry.name || entry.display_name)) || id);
  const context = toNum(entry && (entry.context_window || entry.context_length));
  const output = toNum(entry && (entry.max_tokens || entry.max_output_tokens));
  return {
    id,
    name: split.name || id,
    rate: split.rate,
    context: context == null ? null : context,
    output: output == null ? null : output,
    toolCall: caps.function_calling === true,
    reasoning: caps.reasoning === true,
    vision: caps.vision === true,
  };
}

/** 拉实时目录；200 + 业务码非 0 视为拒绝（返回 null 由调用方保留缓存）。 */
async function fetchCatalog(session) {
  const payload = await tokenRequest('GET', '/api/v1/models', session);
  const code = codeOf(payload);
  if (code && code !== OK) return null;
  const list = Array.isArray(payload && payload.data) ? payload.data : [];
  const entries = [];
  for (const item of list) {
    const entry = catalogEntry(item);
    if (entry) entries.push(entry);
  }
  return entries;
}

// ── 积分 ──────────────────────────────────────────────────────

const POINTS_PATH = '/api/v2/points/records?pageNo=1&pageSize=1&direction=debit&granularity=chat';

/**
 * 读双钱包。上游这个端点是「记录列表」，缺余额字段是常见情况：
 * 缺什么就留 null，调用方据此显示未知，不能当 0。
 */
async function fetchPoints(session) {
  const payload = await tokenRequest('GET', POINTS_PATH, session);
  const code = codeOf(payload);
  if (AUTH_CODES.has(code)) throw expired(messageOf(payload) || `code=${code}`);
  if (code !== OK) throw new Error(`积分查询失败：${messageOf(payload) || 'code=' + code}`);
  const data = (payload.data && payload.data.data) || payload.data || {};
  const daily = toNum(data.dailyBalance);
  const permanent = toNum(data.balance);
  const dailyLimit = toNum(data.dailyLimitPoints);
  const dailyRemaining = toNum(data.dailyRemainingPoints);
  const hasPair = dailyLimit != null && dailyRemaining != null;
  if (daily == null && permanent == null && !hasPair) {
    const err = new Error(`积分响应没有返回余额字段（${JSON.stringify(data).slice(0, 120)}）`);
    err.noBalance = true;
    throw err;
  }
  // 可用积分 = 每日剩余 + 永久；每日剩余优先用厂商自己的 dailyRemainingPoints
  const dailyLeft = hasPair ? Math.max(0, dailyRemaining) : daily == null ? null : Math.max(0, daily);
  const permanentLeft = permanent == null ? null : Math.max(0, permanent);
  const available =
    dailyLeft == null && permanentLeft == null ? null : (dailyLeft || 0) + (permanentLeft || 0);
  return {
    dailyBalance: daily,
    permanentBalance: permanent,
    dailyLimit,
    dailyRemaining,
    dailyLeft,
    permanentLeft,
    available,
    raw: data,
  };
}

/** 每日首登（客户端自己也会发单请求）：服务端按「当天是否第一次」刷回每日额度。 */
async function firstLogin(session) {
  const payload = await tokenRequest('POST', '/api/v1/points/first-login', session, {});
  const code = codeOf(payload);
  if (AUTH_CODES.has(code)) throw expired(messageOf(payload) || `code=${code}`);
  if (code !== OK) throw new Error(`每日刷新失败：${messageOf(payload) || 'code=' + code}`);
  return payload;
}

module.exports = {
  INTEGRATION_BASE: integrationBase,
  XFYUN_BASE: xfyunBase,
  modelBase,
  OK,
  AUTH_CODES,
  REQUEST_TIMEOUT,
  SESSION_TTL,
  codeOf,
  messageOf,
  expired,
  escapedPath,
  contentMD5,
  stringToSign,
  signHeaders,
  makeBase,
  beijingDate,
  lapsedText,
  deniedText,
  signedPost,
  normalizePhone,
  maskPhone,
  sendMsgCode,
  checkCode,
  deviceIdOf,
  clientHeaders,
  tokenRequest,
  foldReasoning,
  prefersTagFormat,
  rewriteImagesToTags,
  splitRateSuffix,
  catalogEntry,
  fetchCatalog,
  fetchPoints,
  firstLogin,
  POINTS_PATH,
  toNum,
};