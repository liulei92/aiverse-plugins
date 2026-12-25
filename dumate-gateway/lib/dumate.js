'use strict';

/**
 * DuMate（百度搭子）协议核心。
 *
 * 移植自 R227BOUT/magpie-dumate（MIT）的 index.mjs / reasoning.mjs，只保留 Android 插件用得上的部分：
 * 桌面端 auth.json 解密、opencode 配置发现、magpie 宿主适配全部丢弃。
 *
 * 端点与请求约束（全部源码核实过）：
 *   GET  console.bce.baidu.com/api/dumate/app/token/get        Cookie → gateway token
 *   GET  console.bce.baidu.com/api/dumate/user/info            账号信息（登录验证）
 *   GET  console.bce.baidu.com/api/dumate/points/quota_overview 积分总览
 *   GET  console.bce.baidu.com/api/dumate/points/loginBonusInfo 签到状态
 *   POST console.bce.baidu.com/api/dumate/points/loginBonus     领签到（需 csrftoken 头）
 *   POST dumate-svc.baidu.com/gateway/apis/v1/chat/completions  对话（OpenAI 兼容 SSE）
 */

const { randomUUID } = require('crypto');
const config = require('./config');

const CONSOLE_BASE = 'https://console.bce.baidu.com';
const WEB_BASE = 'https://dumate.baidu.com';
// 网页端 H5 用浏览器 UA；故意不带 DuMate/<version>，否则会命中“当前版本无法参加活动”
const WEB_UA =
  'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';
// 网页端签到用的设备标识（H5 localStorage 同款格式）：进程内固定，riskContext.c 只放 uuid 部分
const WEB_DEVICE_ID = '1|web.' + randomUUID();
const WEB_DEVICE_UUID = WEB_DEVICE_ID.slice(6);
// 桌面客户端身份头：2026-12-20 起 console 签到接口校验版本，缺这两个头回 410105。
// 可用环境变量 DUMATE_APP_VERSION 覆盖；设备 ID / Channel 可选，不伪造。
const DESKTOP_APP_VERSION = String(process.env.DUMATE_APP_VERSION || '').trim() || '1.0.103';
const DESKTOP_HEADERS = Object.freeze({
  'dumate-version': DESKTOP_APP_VERSION,
  'X-Dumate-Client-Type': 'desktop',
});
const LOGIN_URL =
  'https://login.bce.baidu.com/?from=oa_dumate&redirect=https%3A%2F%2Fconsole.bce.baidu.com%2F';
const GATEWAY_BASE = 'https://dumate-svc.baidu.com/gateway/apis/v1';
const CHAT_URL = GATEWAY_BASE + '/chat/completions';

const UA =
  `Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) DuMate/${DESKTOP_APP_VERSION} Chrome/150.0.7871.114 Electron/43.1.1 Safari/537.36`;

// console 接口 20s；chat 只卡首字节（宿主首字节超时 300s），流开始后不再计时
const CONSOLE_TIMEOUT_MS = 20000;
// 服务端给 ~14h，magpie 按 1 小时主动刷新；有 expired_at 时以它为准
const TOKEN_TTL_MS = 60 * 60 * 1000;
const TOKEN_REFRESH_MARGIN_MS = 5 * 60 * 1000;

const REQUIRED_COOKIES = ['bce-sessionid'];
// 上游 0.5.x：chat 请求要带账号标识头；拿不到真实 bceAccountId 时上游回落 global，我们一样
const SEAT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
function seatIdOf(raw) {
  const text = String(raw || '').trim();
  return SEAT_ID_RE.test(text) ? text : 'global';
}
// 网页登录回传的是 baidu.com 全域 Cookie，只留 DuMate 需要的这几项，不让 passport/pan 等无关凭证落盘
const COOKIE_WHITELIST = ['bce-sessionid', 'bce-user-info', 'BDUSS', 'STOKEN'];
const REASONING_MODEL = 'deepseek-v41-flash';
const REASONING_EFFORTS = ['none', 'low', 'high', 'max'];
// PR #22：旧目录名 ernie-4.5-turbo-vl-32k 是自动路由别名；自动路由默认关思考，
// 避免普通聊天正文跑到 reasoning 字段导致 message.content 为空。
const AUTO_THINK_MODELS = new Set(['model-text', 'dm-auto-model/text.L0']);
const MODEL_ALIASES = new Map([['ernie-4.5-turbo-vl-32k', 'model-text']]);

// 上游是否接受 stream_options.include_usage：unknown 时先带，被 400 拒后永久降级（进程内）
let usageSupport = 'unknown';

// ── Cookie ────────────────────────────────────────────────────

function signInError(message) {
  const err = new Error(message || 'DuMate 登录态已失效，请重新登录');
  err.signIn = 'expired';
  return err;
}

function upstreamErrorSummary(text) {
  let summary = String(text || '').trim();
  try {
    const body = JSON.parse(summary);
    const error = body && body.error;
    const fields = [
      error && typeof error === 'object' ? error.code : null,
      error && typeof error === 'object' ? error.type : null,
      error && typeof error === 'object' ? error.message : error,
      body && body.code,
      body && body.message,
    ].filter((value) => typeof value === 'string' || typeof value === 'number');
    summary = fields.join(' | ');
  } catch (e) {
    summary = summary.replace(/<[^>]*>/g, ' ').replace(/\s+/g, ' ').trim();
  }
  return summary
    .replace(/(authorization\s*[:=]\s*)(?:bearer\s+)?[^\s,;]+/gi, '$1[redacted]')
    .replace(/(bearer\s+)[A-Za-z0-9._~+/-]+=*/gi, '$1[redacted]')
    .replace(/(["']?(?:cookie|set-cookie|token|access_token|refresh_token|api[_-]?key|secret|password|BDUSS|STOKEN|bce-sessionid|bce-user-info)["']?\s*[:=]\s*["']?)[^"'\s,;}]+/gi, '$1[redacted]')
    .replace(/\b[A-Fa-f0-9]{32,}\b/g, '[redacted]')
    .slice(0, 240);
}

function upstreamRequestId(headers) {
  for (const name of ['x-request-id', 'request-id', 'x-bce-request-id']) {
    const value = headers.get(name);
    if (value && /^[A-Za-z0-9._:-]{1,128}$/.test(value)) return value;
  }
  return '';
}

/** 统一成 [{name, value, domain?}]；字符串按 `name=value; ...` 解析，`[...]` 原样规整。 */
function normalizeCookies(raw) {
  if (Array.isArray(raw)) {
    return raw
      .map((c) => ({ name: String((c && c.name) || '').trim(), value: String((c && c.value) || ''), domain: (c && c.domain) || '' }))
      .filter((c) => c.name);
  }
  return parseCookieString(raw);
}

/**
 * 解析粘贴来的 `name=value; name2=value2`。
 *
 * 粘贴串不带 domain，统一记 `.baidu.com` —— 目标域（console.bce.baidu.com / dumate-svc.baidu.com）
 * 都是它的子域，过滤时一定命中。
 */
function parseCookieString(raw) {
  const out = [];
  for (const part of String(raw || '').split(/;\s*/)) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const name = part.slice(0, idx).trim();
    let value = part.slice(idx + 1).trim();
    if (!name) continue;
    if (value.startsWith('"') && value.endsWith('"')) value = value.slice(1, -1);
    out.push({ name, value, domain: '.baidu.com' });
  }
  return out;
}

/** 拼请求头用的 Cookie 串，按域名过滤；无 domain 的条目视为匹配所有目标域。 */
function buildCookieHeader(cookies, hostname) {
  return normalizeCookies(cookies)
    .filter((c) => {
      if (!c.domain) return true;
      const domain = c.domain.startsWith('.') ? c.domain.slice(1) : c.domain;
      return hostname === domain || hostname.endsWith('.' + domain);
    })
    .map((c) => {
      let value = String(c.value || '').replace(/^["']+|["']+$/g, '');
      if (/[:|;=\s]/.test(value)) value = `"${value}"`;
      return `${c.name}=${value}`;
    })
    .join('; ');
}

function cookieHeader(cookies) {
  return normalizeCookies(cookies)
    .map((c) => `${c.name}=${c.value}`)
    .join('; ');
}

/** 按白名单裁剪，保留 name/value；白名单以外的凭证不落盘、不发送。 */
function filterCookies(cookies) {
  return normalizeCookies(cookies).filter((c) => COOKIE_WHITELIST.includes(c.name));
}

/** console 请求信号：自带 20s 超时，传入的外部 signal 与之合并。 */
function requestSignal(extra) {
  const base = AbortSignal.timeout(CONSOLE_TIMEOUT_MS);
  if (!extra) return base;
  return typeof AbortSignal.any === 'function' ? AbortSignal.any([base, extra]) : extra;
}

/** csrftoken 取 bce-user-info 的值（签到 POST 必需）。 */
function extractCsrfToken(cookies, hostname) {
  const hit = normalizeCookies(cookies).find((c) => {
    if (c.name !== 'bce-user-info') return false;
    if (!hostname || !c.domain) return false;
    const domain = c.domain.startsWith('.') ? c.domain.slice(1) : c.domain;
    return hostname === domain || hostname.endsWith('.' + domain);
  });
  return hit ? String(hit.value || '').replace(/^["']+|["']+$/g, '') : '';
}

// ── console 接口 ──────────────────────────────────────────────

const LOGIN_TEXT_RE = /登录凭证|重新登录|请登录|登录已过期|登录态|login/i;

function isHtmlLoginPage(text) {
  return /登录|login|<!DOCTYPE|<html/i.test(String(text || '').slice(0, 500));
}

/**
 * console 接口统一请求。
 *
 * 关键点：全部 `redirect: "manual"`，绝不带凭据跟重定向；3xx 当登录失效而不是网络错误，
 * 否则「凭证过期」会被降级成冒烟 502。
 */

/**
 * 读 console/web 接口的 JSON 响应并归一结果。
 * 3xx 与 401 判登录失效；403 仅正文带登录文案才判失效（其余 403 多为 WAF/风控拦截，不标账号失效）。
 * 业务错误带 code，供上层区分（例如签到 410105）。
 */
async function readApiResult(res) {
  if (res.status >= 300 && res.status < 400) throw signInError();
  const text = await res.text();
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch (e) {
    payload = null;
  }
  if (payload === null || typeof payload !== 'object') {
    if (res.status === 401 || (res.status === 403 ? LOGIN_TEXT_RE.test(text) : isHtmlLoginPage(text))) throw signInError();
    const notJson = new Error(`DuMate 接口 HTTP ${res.status} 非 JSON 响应`);
    notJson.status = res.status;
    throw notJson;
  }
  if (!res.ok) {
    if (res.status === 401 || (res.status === 403 && LOGIN_TEXT_RE.test(text))) {
      const expired = signInError();
      expired.status = res.status;
      throw expired;
    }
    const httpErr = new Error(`DuMate 接口 HTTP ${res.status}`);
    httpErr.status = res.status;
    throw httpErr;
  }
  if (payload.code !== 0 || payload.success === false) {
    const raw = typeof payload.message === 'string' ? payload.message : JSON.stringify(payload.message || '');
    const err = new Error(`DuMate 接口错误：${raw || 'code=' + payload.code}`);
    // 业务错误说明域名是通的，换 host 没意义
    err.noRetry = true;
    if (payload.code !== undefined) err.code = payload.code;
    if (LOGIN_TEXT_RE.test(raw)) err.signIn = 'expired';
    throw err;
  }
  return payload.result;
}

async function consoleRequest(method, apiPath, cookies, body, opts) {
  const list = normalizeCookies(cookies);
  const isPost = method === 'POST';
  const base = (opts && opts.base) || CONSOLE_BASE;
  const host = new URL(base).hostname;
  const headers = {
    Cookie: isPost ? buildCookieHeader(list, host) : cookieHeader(list),
    'User-Agent': UA,
    Accept: 'application/json',
    Referer: base + '/',
    ...DESKTOP_HEADERS,
  };
  let payloadBody;
  if (isPost) {
    headers['Content-Type'] = 'application/json';
    headers['X-Requested-With'] = 'XMLHttpRequest';
    headers.Origin = base;
    const csrf = extractCsrfToken(list, host);
    if (csrf) headers.csrftoken = csrf;
    payloadBody = JSON.stringify(body || {});
  }
  const res = await fetch(base + apiPath, {
    method,
    headers,
    body: payloadBody,
    redirect: 'manual',
    signal: requestSignal(opts && opts.signal),
  });
  return readApiResult(res);
}

/**
 * 网页/移动端接口请求（dumate.baidu.com）。
 *
 * 双端签到规则下网页端可领 200 积分，请求头照 H5 浏览器端（只有 X-Dumate-Client-Type，
 * 不发 dumate-version）；POST 签到 body 要带 riskContext，照 H5 前端同构。
 */
function webRiskContext() {
  return {
    app: 'universe',
    js_env: 'h5',
    jt: '',
    z: '',
    oz: '',
    ver: '',
    ua: WEB_UA,
    c: WEB_DEVICE_UUID,
  };
}

async function webRequest(method, apiPath, cookies, body, opts) {
  const list = normalizeCookies(cookies);
  const isPost = method === 'POST';
  const host = new URL(WEB_BASE).hostname;
  const headers = {
    Cookie: buildCookieHeader(list, host),
    'User-Agent': WEB_UA,
    Accept: 'application/json',
    Referer: WEB_BASE + '/app',
    'X-Dumate-Client-Type': 'web',
  };
  let payloadBody;
  if (isPost) {
    headers['Content-Type'] = 'application/json';
    headers.Origin = WEB_BASE;
    payloadBody = JSON.stringify(body || {});
  }
  const res = await fetch(WEB_BASE + apiPath, {
    method,
    headers,
    body: payloadBody,
    redirect: 'manual',
    signal: requestSignal(opts && opts.signal),
  });
  return readApiResult(res);
}

// ── gateway token（单飞缓存）──────────────────────────────────

const tokenCache = new Map(); // cookieHeader -> { token, expiresAt }
const tokenPending = new Map(); // cookieHeader -> Promise

// token 发行备用入口：主域网络错误或 5xx 才换，登录失效/4xx 不换（换域名也一样）。
const TOKEN_HOSTS = [CONSOLE_BASE, 'https://dumate.baidu.com', 'https://www.dumate.cn'];

async function requestToken(list) {
  let lastError = null;
  for (const base of TOKEN_HOSTS) {
    try {
      return await consoleRequest('GET', '/api/dumate/app/token/get', list, undefined, { base });
    } catch (e) {
      if (e && (e.signIn === 'expired' || e.noRetry === true)) throw e;
      if (e && typeof e.status === 'number' && e.status < 500) throw e;
      lastError = e;
    }
  }
  throw lastError || new Error('DuMate token 接口不可用');
}

async function gatewayToken(cookies) {
  const list = normalizeCookies(cookies);
  const key = cookieHeader(list);
  const cached = tokenCache.get(key);
  if (cached && Date.now() < cached.expiresAt - TOKEN_REFRESH_MARGIN_MS) return cached;

  const pending = tokenPending.get(key);
  if (pending) return pending;

  const task = (async () => {
    const result = await requestToken(list);
    const token = String((result && result.token) || '');
    if (!token) throw new Error('DuMate 未返回 gateway token');
    const parsed = result.expired_at ? Date.parse(result.expired_at) : NaN;
    const expiresAt = Number.isFinite(parsed) && parsed > Date.now() ? parsed : Date.now() + TOKEN_TTL_MS;
    const cred = { token, expiresAt };
    tokenCache.set(key, cred);
    return cred;
  })();
  tokenPending.set(key, task);
  try {
    return await task;
  } finally {
    tokenPending.delete(key);
  }
}

function clearToken(cookies) {
  tokenCache.delete(cookieHeader(normalizeCookies(cookies)));
}

// ── 账号：验证 / 积分 / 签到 ──────────────────────────────────

/** 登录验证：确认 Cookie 可用，并取 uid 与昵称。 */
async function fetchUserInfo(cookies) {
  const info = await consoleRequest('GET', '/api/dumate/user/info', cookies);
  const uid = String((info && (info.bceAccountId || info.accountId)) || '');
  if (!uid) throw new Error('DuMate 未返回账号 ID');
  return { uid, name: String((info && info.displayName) || '') };
}

/**
 * 积分与签到状态。
 *
 * quota_overview 带 timezone=Asia/Shanghai 才按北京日结算签到；
 * loginBonusInfo 的 hasIssued 决定「今天签没签」，totalTimes 是累计天数。
 */
/** 积分池归属：product 缺省按 dumate（三个账号实测均带该字段）。 */
function isDumatePool(pack) {
  const product = pack && pack.product != null ? String(pack.product) : 'dumate';
  return product === 'dumate';
}

function numOf(value) {
  const n = parseFloat(value);
  return Number.isFinite(n) ? n : 0;
}

async function fetchPoints(cookies, opts) {
  const signal = opts && opts.signal;
  const [overview, bonus] = await Promise.all([
    consoleRequest(
      'GET',
      '/api/dumate/points/quota_overview?timezone=Asia%2FShanghai&clientType=desktop&ignoreLoginBonus=true',
      cookies,
      undefined,
      { signal },
    ),
    consoleRequest('GET', '/api/dumate/points/loginBonusInfo', cookies, undefined, { signal }).catch(() => null),
  ]);
  if (!overview) throw new Error('quota_overview 不可用');
  // 顶层 totalPoints/usedPoints 是全产品加总（实测混 comate 包），余额只算搭子池的 active 包；
  // status=used 是已用完的历史包，单独排除。
  const packs = [...(overview.subscription || []), ...(overview.incremental || [])].filter(
    (p) => p && typeof p === 'object',
  );
  const active = packs.filter((pack) => isDumatePool(pack) && pack.status === 'active');
  const total = active.reduce((sum, pack) => sum + numOf(pack.totalPoints), 0);
  const used = active.reduce((sum, pack) => sum + numOf(pack.usedPoints), 0);

  // 到期预警只算搭子池，否则其它产品的远期到期会污染「最早到期」
  let soonest = null;
  for (const pack of active) {
    const expMs = pack.expireDate == null ? NaN : Number(pack.expireDate) * 1000;
    if (!Number.isFinite(expMs) || expMs <= 0) continue;
    if (!soonest || expMs < soonest.ms) {
      soonest = { ms: expMs, points: numOf(pack.totalPoints) };
    }
  }

  // 其它产品池与未生效分期：只展示，不进余额、不进调度
  const otherPools = {};
  let futurePoints = 0;
  for (const pack of packs) {
    if (isDumatePool(pack)) {
      if (pack.status !== 'active' && pack.status !== 'used') futurePoints += numOf(pack.totalPoints);
    } else if (pack.status === 'active') {
      const name = String(pack.product);
      otherPools[name] = (otherPools[name] || 0) + Math.max(0, numOf(pack.totalPoints) - numOf(pack.usedPoints));
    }
  }

  return {
    total,
    used,
    credit: Math.round((total - used) * 100) / 100,
    checkinDone: !!(bonus && bonus.hasIssued),
    checkinDays: (bonus && bonus.totalTimes) || 0,
    expiringAt: soonest ? soonest.ms : 0,
    expiringPoints: soonest ? soonest.points : 0,
    packCount: active.length,
    packSignature: JSON.stringify(active.map((pack) => [
      String(pack.id || pack.packId || ''),
      numOf(pack.totalPoints),
      String(pack.expireDate || ''),
    ]).map((pack) => JSON.stringify(pack)).sort()),
    otherPools,
    futurePoints,
  };
}

function recordQuery(params) {
  const qs = new URLSearchParams();
  for (const key of ['page', 'limit', 'startAt', 'endAt', 'changeType', 'packageType']) {
    if (params[key] !== undefined && params[key] !== null && params[key] !== '') qs.set(key, String(params[key]));
  }
  const text = qs.toString();
  return text ? '?' + text : '';
}

function recordUnix(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * 积分账单（积分变化记录）：GET dumate.baidu.com/api/dumate/points/records/charge。
 * startAt/endAt 为 Unix 秒；只回传页面用得到的字段。
 */
async function fetchPointBills(cookies, opts) {
  const o = opts || {};
  const result = await webRequest(
    'GET',
    '/api/dumate/points/records/charge' + recordQuery(o),
    cookies,
    undefined,
    { signal: o.signal },
  );
  const list = Array.isArray(result && result.list) ? result.list : [];
  return {
    totalCount: Number(result && result.totalCount) || 0,
    list: list.map((item) => ({
      changeType: String((item && item.changeType) || ''),
      createdAt: recordUnix(item && item.createdAt),
      expiredAt: recordUnix(item && item.expiredAt),
      pointsChange: String(item && item.pointsChange != null ? item.pointsChange : '0'),
    })),
  };
}

/**
 * 消耗明细（按对话/请求）：GET dumate.baidu.com/api/dumate/points/records/usageByQuery。
 * startAt/endAt 为 Unix 秒；只回传页面用得到的字段。
 */
async function fetchPointUsage(cookies, opts) {
  const o = opts || {};
  const result = await webRequest(
    'GET',
    '/api/dumate/points/records/usageByQuery' + recordQuery(o),
    cookies,
    undefined,
    { signal: o.signal },
  );
  const list = Array.isArray(result && result.list) ? result.list : [];
  return {
    totalCount: Number(result && result.totalCount) || 0,
    consumedPoints: String(result && result.consumedPoints != null ? result.consumedPoints : '0.00'),
    list: list.map((item) => ({
      createdAt: recordUnix(item && item.createdAt),
      sessionId: String((item && item.sessionId) || ''),
      sessionName: String((item && item.sessionName) || ''),
      requestId: String((item && item.requestId) || ''),
      query: String((item && item.query) || '').slice(0, 200),
      pointsChange: String(item && item.pointsChange != null ? item.pointsChange : '0'),
      expectedPointsChange: String(
        item && (item.expectedPoints != null ? item.expectedPoints : item.expectedPointsChange) != null
          ? (item.expectedPoints != null ? item.expectedPoints : item.expectedPointsChange)
          : '0',
      ),
      reason: String((item && item.reason) || ''),
    })),
  };
}

/**
 * 消耗明细（按操作）：GET dumate.baidu.com/api/dumate/points/records/usage。
 * 官方标注为完整消耗清单；startAt/endAt 为 Unix 秒。
 */
async function fetchPointUsageOps(cookies, opts) {
  const o = opts || {};
  const result = await webRequest(
    'GET',
    '/api/dumate/points/records/usage' + recordQuery(o),
    cookies,
    undefined,
    { signal: o.signal },
  );
  const list = Array.isArray(result && result.list) ? result.list : [];
  return {
    totalCount: Number(result && result.totalCount) || 0,
    consumedPoints: String(result && result.consumedPoints != null ? result.consumedPoints : '0.00'),
    list: list.map((item) => ({
      createdAt: recordUnix(item && item.createdAt),
      operationName: String((item && item.operationName) || ''),
      skillAPICode: String((item && item.skillAPICode) || ''),
      conversationName: String((item && item.conversationName) || ''),
      requestId: String((item && item.requestId) || ''),
      pointsChange: String(item && item.pointsChange != null ? item.pointsChange : '0'),
    })),
  };
}

const CHECKIN_BLOCKED_CODE = 410105;
function isCheckinBlocked(e) {
  if (e && Number(e.code) === CHECKIN_BLOCKED_CODE) return true;
  return !!(e && /当前版本无法参加此活动/.test(String(e.message || '')));
}

/**
 * 每日签到，语义照 magpie 逐条移植。
 *
 * 2026-12-20 起官方改成双端规则：PC 端直接签到 500；先在网页/移动端签到领 200，再到 PC 端补领 300。
 * 当前 console PC 端会回 410105（版本校验），此时降级走 dumate.baidu.com 网页端领 200。
 *
 * 返回 outcome:
 *   done     今日已签过
 *   claimed  本次签到成功（delta 为实际到账积分）
 *   inactive POST 成功但积分未到账
 *   failed   失败（signIn=expired 表示要重新登录）
 */
async function checkin(cookies, opts) {
  const signal = opts && opts.signal;
  let before = null;
  try {
    before = await consoleRequest('GET', '/api/dumate/points/loginBonusInfo', cookies, undefined, { signal });
  } catch (e) {
    if (e && e.signIn === 'expired') throw e;
  }
  if (before && before.hasIssued === true) {
    return {
      outcome: 'done',
      message: `今日已签到（累计 ${before.totalTimes || '?'} 天）`,
    };
  }
  const beforePoints = parseFloat((before && before.totalPoints) || '0') || 0;
  let pcBlocked = null;
  try {
    await consoleRequest('POST', '/api/dumate/points/loginBonus', cookies, {}, { signal });
  } catch (e) {
    if (!isCheckinBlocked(e)) throw e;
    pcBlocked = e;
  }
  if (!pcBlocked) {
    let after = null;
    try {
      after = await consoleRequest('GET', '/api/dumate/points/loginBonusInfo', cookies, undefined, { signal });
    } catch (e) {
      after = null;
    }
    if (after && after.hasIssued === true) {
      const delta = Math.max(
        0,
        Math.round((parseFloat(after.totalPoints || '0') || 0) - beforePoints),
      );
      return {
        outcome: 'claimed',
        delta,
        message: `签到成功${delta ? ` +${delta} 积分` : ''}（累计 ${after.totalTimes || '?'} 天）`,
      };
    }
    return {
      outcome: 'inactive',
      message: '签到请求已提交，但今日积分尚未到账（可能延迟，稍后自动重试）',
    };
  }

  // PC 端被版本校验挡住：走网页端领 200，PC 端补领 300 暂不可用
  const pcLimit = 'PC 端补领 300 受限：您当前版本无法参加此活动，请更新成最新版本';
  let webBefore = null;
  try {
    webBefore = await webRequest('GET', '/api/dumate/points/loginBonusInfo', cookies, undefined, { signal });
  } catch (e) {
    if (e && e.signIn === 'expired') throw e;
  }
  if (webBefore && webBefore.hasIssued === true) {
    return {
      outcome: 'done',
      message: `今日已签到（网页端已签，累计 ${webBefore.totalTimes || '?'} 天）；${pcLimit}`,
    };
  }
  const webBeforePoints = parseFloat((webBefore && webBefore.totalPoints) || '0') || 0;
  try {
    await webRequest('POST', '/api/dumate/points/loginBonus', cookies, { riskContext: webRiskContext() }, { signal });
  } catch (e) {
    if (e && e.signIn === 'expired') throw e;
    if (e && e.noRetry === true) {
      const combined = new Error(`网页端签到失败（${e.message || '业务错误'}）；${pcLimit}`);
      combined.noRetry = true;
      if (e.code !== undefined) combined.code = e.code;
      throw combined;
    }
    throw e;
  }
  let webAfter = null;
  try {
    webAfter = await webRequest('GET', '/api/dumate/points/loginBonusInfo', cookies, undefined, { signal });
  } catch (e) {
    webAfter = null;
  }
  if (webAfter && webAfter.hasIssued === true) {
    const delta = Math.max(
      0,
      Math.round((parseFloat(webAfter.totalPoints || '0') || 0) - webBeforePoints),
    );
    return {
      outcome: 'claimed',
      delta,
      message: `签到成功${delta ? ` +${delta} 积分` : ''}（网页端，累计 ${webAfter.totalTimes || '?'} 天）；${pcLimit}`,
    };
  }
  return {
    outcome: 'inactive',
    message: `网页端签到请求已提交，但今日积分尚未到账（可能延迟，稍后自动重试）；${pcLimit}`,
  };
}

// ── 对话 ──────────────────────────────────────────────────────

/**
 * 推理档位改写（仅 deepseek-v41-flash）。
 *
 * DuMate 只认思考开/关：none → 删字段 + disabled；low → 归一为 high；high/max 保留 + enabled。
 */
function normalizeReasoningBody(text) {
  if (typeof text !== 'string' || !text) return text;
  let body;
  try {
    body = JSON.parse(text);
  } catch (e) {
    return text;
  }
  if (!body || typeof body !== 'object') return text;
  const alias = MODEL_ALIASES.get(body.model);
  if (alias) body.model = alias;
  if (AUTO_THINK_MODELS.has(body.model)) {
    const hasExplicitThinking = body.thinking !== undefined || body.enable_thinking !== undefined;
    if (!hasExplicitThinking && body.reasoning_effort === undefined) {
      body.thinking = { type: 'disabled' };
      body.enable_thinking = false;
    } else if (body.reasoning_effort === 'none') {
      delete body.reasoning_effort;
      body.thinking = Object.assign({}, body.thinking, { type: 'disabled' });
      body.enable_thinking = false;
    }
    return JSON.stringify(body);
  }
  if (body.model === REASONING_MODEL && REASONING_EFFORTS.includes(body.reasoning_effort)) {
    const enabled = body.reasoning_effort !== 'none';
    if (!enabled) delete body.reasoning_effort;
    else if (body.reasoning_effort === 'low') body.reasoning_effort = 'high';
    body.thinking = Object.assign({}, body.thinking, { type: enabled ? 'enabled' : 'disabled' });
    body.enable_thinking = enabled;
  }
  return JSON.stringify(body);
}

/**
 * 上游请求体整形。
 *
 * - 透传 stream_options（宿主固定发 include_usage=true）：上游回 usage，宿主才能算 ↑in ↓out 与均速
 * - 上游不认这个字段（400 + 未知参数）时，openChat 会剥掉重试一次并把结论记在 usageSupport，
 *   之后所有请求直接不带，不再浪费一次 400
 * - 强制 stream:true：上游只给流，非流式由本地聚合
 * - 推理档位改写
 */
function prepareChatBody(payload) {
  const body = Object.assign({}, payload);
  if (usageSupport === 'unsupported') {
    delete body.stream_options;
  } else if (!body.stream_options) {
    body.stream_options = { include_usage: true };
  }
  body.stream = true;
  return normalizeReasoningBody(JSON.stringify(body));
}

/** 去掉 stream_options 的最小改写，给 400 降级重试用。 */
function stripStreamOptions(bodyText) {
  try {
    const body = JSON.parse(bodyText);
    delete body.stream_options;
    return JSON.stringify(body);
  } catch (e) {
    return bodyText;
  }
}

/** 400 的报错是不是在说「不认识 stream_options」。 */
function looksLikeUnknownStreamOptions(text) {
  const t = String(text || '');
  if (/stream_options/i.test(t)) return true;
  const mentionsField = /(参数|字段|param|field|argument)/i.test(t);
  const mentionsUnknown = /(未知|不支持|无法识别|invalid|unknown|unsupported|unrecognized|not supported)/i.test(t);
  return mentionsField && mentionsUnknown;
}

/**
 * 上游返回 application/json（非 SSE）时，把标准 completion 转成一行 chunk 交给翻译器。
 *
 * 典型场景：上游忽略了 stream:true、或非流式错误体。裸 JSON 直接丢给翻译器会被当非 data 行丢弃，
 * 最终变成「空内容/断流」。
 */
function completionToChunkLine(text) {
  let obj;
  try {
    obj = JSON.parse(text);
  } catch (e) {
    return null;
  }
  if (!obj || typeof obj !== 'object') return null;
  if (obj.error) return 'data: ' + text;
  const choice = Array.isArray(obj.choices) ? obj.choices[0] : null;
  if (!choice || !choice.message) return 'data: ' + text;
  const chunk = {
    id: obj.id || 'chatcmpl-json',
    object: 'chat.completion.chunk',
    created: obj.created || Math.floor(Date.now() / 1000),
    model: obj.model || '',
    choices: [
      {
        index: choice.index || 0,
        delta: choice.message,
        finish_reason: choice.finish_reason || null,
      },
    ],
  };
  if (obj.usage) chunk.usage = obj.usage;
  return 'data: ' + JSON.stringify(chunk);
}

/**
 * 当前账号的网关模型权限集：GET dumate-svc.baidu.com/gateway/apis/v1/models（Bearer gateway token）。
 * 返回 id 列表；401/3xx 判登录失效，其余异常抛错由调用方回退。
 */
async function fetchLiveModelIds(cookies, opts) {
  const list = normalizeCookies(cookies);
  const cred = await gatewayToken(list);
  const res = await fetch(GATEWAY_BASE + '/models', {
    method: 'GET',
    headers: {
      Authorization: `Bearer ${cred.token}`,
      'User-Agent': UA,
      'X-Dumate-Api-Protocol': 'openai',
      'X-Dumate-Account-Id': seatIdOf(opts && opts.accountId),
      'X-Dumate-Prd-Source': 'personal',
      'X-Dumate-Client-Type': 'web',
      Accept: 'application/json',
    },
    redirect: 'manual',
    signal: requestSignal(opts && opts.signal),
  });
  if (res.status === 401 || (res.status >= 300 && res.status < 400)) throw signInError();
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch (e) {
    body = null;
  }
  if (!res.ok || !body || !Array.isArray(body.data)) {
    const err = new Error(`模型目录接口异常（HTTP ${res.status}）`);
    err.status = res.status;
    throw err;
  }
  return body.data.map((row) => String((row && row.id) || '')).filter(Boolean);
}

/**
 * 发起一次对话请求。
 *
 * 401/3xx 先清 token 缓存重取一次；仍失败返回 status=401 交给网关换号。
 * 首字节超时从配置读取，拿到响应头就撤掉计时器，长回答不会被掐断。
 */
async function openChat(cookies, bodyText, onLine, opts) {
  const options = opts || {};
  const list = normalizeCookies(cookies);
  let currentBody = bodyText;
  let usageFellBack = false;

  const attempt = async (body) => {
    const cred = await gatewayToken(list);
    const timer = new AbortController();
    const timerId = setTimeout(
      () => timer.abort(new Error('DuMate 上游首字节超时')),
      config.firstByteTimeoutMs(),
    );
    const signals = options.signal ? [options.signal, timer.signal] : [timer.signal];
    const signal = typeof AbortSignal.any === 'function' ? AbortSignal.any(signals) : signals[0];
    try {
      return await fetch(CHAT_URL, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${cred.token}`,
          'Content-Type': 'application/json',
          Accept: 'text/event-stream',
          // 上游 0.5.x 的 token 链路要求这几个头；缺了部分模型会 400 required headers invalid。
          // X-Dumate-Device-Id 需要桌面端 device_id.json 里的真值，Android 拿不到，伪造会被服务端拒，故不发。
          'X-Dumate-Client-Type': 'web',
          'X-Dumate-Prd-Source': 'personal',
          'X-Dumate-Account-Id': seatIdOf(options.accountId),
        },
        body,
        redirect: 'manual',
        signal,
      });
    } finally {
      clearTimeout(timerId);
    }
  };

  const sendWithAuth = async (body) => {
    try {
      return await attempt(body);
    } catch (e) {
      // 取 token 本身就报登录失效：不要当「上游错误」，交给网关标 invalid 换号
      if (e && e.signIn === 'expired') return null;
      throw e;
    }
  };

  let res = await sendWithAuth(currentBody);
  if (!res) return { status: 401, retried: false, signIn: true, usageFellBack: false };

  // 上游不认 stream_options：剥掉重试一次，并永久降级（进程内），之后不再白等一个 400
  if (res.status === 400 && usageSupport !== 'unsupported' && String(currentBody).includes('stream_options')) {
    const text = await res.text().catch(() => '');
    if (!looksLikeUnknownStreamOptions(text)) {
      return {
        status: 400,
        retried: false,
        errorText: text.slice(0, 300),
        upstreamError: upstreamErrorSummary(text),
        usageFellBack: false,
      };
    }
    usageSupport = 'unsupported';
    usageFellBack = true;
    currentBody = stripStreamOptions(currentBody);
    res = await sendWithAuth(currentBody);
    if (!res) return { status: 401, retried: true, signIn: true, usageFellBack };
  }

  let retried = usageFellBack;
  if (res.status === 401 || (res.status >= 300 && res.status < 400)) {
    clearToken(list);
    res = await sendWithAuth(currentBody);
    retried = true;
    if (!res || res.status === 401 || (res.status >= 300 && res.status < 400)) {
      return { status: 401, retried, signIn: true, usageFellBack };
    }
  }
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    const result = {
      status: res.status,
      retried,
      errorText: text.slice(0, 300),
      upstreamError: upstreamErrorSummary(text),
      usageFellBack,
    };
    if (res.status === 429) {
      const retryAfter = String(res.headers.get('retry-after') || '').trim();
      result.retryAfter = /^\d{1,10}$/.test(retryAfter) ? retryAfter : '';
      // 上游实际用的是自定义头 guard-retry-after-ms（毫秒），标准 retry-after 通常为空
      const guard = String(res.headers.get('guard-retry-after-ms') || '').trim();
      const guardMs = /^\d{1,12}$/.test(guard) ? Number(guard) : 0;
      result.retryAfterMs =
        guardMs > 0 ? guardMs : (result.retryAfter ? Number(result.retryAfter) * 1000 : 0);
      result.upstreamRequestId = upstreamRequestId(res.headers);
    }
    return result;
  }

  const contentType = String(res.headers.get('content-type') || '');
  if (contentType.includes('application/json')) {
    const text = await res.text();
    if (isHtmlLoginPage(text)) return { status: 401, retried, signIn: true, usageFellBack };
    onLine(completionToChunkLine(text) || text);
    return { status: res.status, retried, usageFellBack };
  }

  const reader = res.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      let idx;
      while ((idx = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, idx).replace(/\r$/, '');
        buffer = buffer.slice(idx + 1);
        onLine(line);
      }
    }
    if (buffer.trim()) onLine(buffer.replace(/\r$/, ''));
  } finally {
    try {
      reader.releaseLock();
    } catch (e) {
      // 忽略
    }
  }
  return { status: res.status, retried, usageFellBack };
}

module.exports = {
  CONSOLE_BASE,
  WEB_BASE,
  LOGIN_URL,
  GATEWAY_BASE,
  CHAT_URL,
  UA,
  upstreamErrorSummary,
  REQUIRED_COOKIES,
  COOKIE_WHITELIST,
  seatIdOf,
  filterCookies,
  signInError,
  normalizeCookies,
  parseCookieString,
  buildCookieHeader,
  cookieHeader,
  extractCsrfToken,
  consoleRequest,
  webRequest,
  gatewayToken,
  clearToken,
  fetchUserInfo,
  fetchPoints,
  fetchPointBills,
  fetchPointUsage,
  fetchPointUsageOps,
  fetchLiveModelIds,
  checkin,
  normalizeReasoningBody,
  prepareChatBody,
  openChat,
  // 仅供 harness 复位上游能力探测状态
  __resetUsageSupport: () => {
    usageSupport = 'unknown';
  },
  __usageSupport: () => usageSupport,
};