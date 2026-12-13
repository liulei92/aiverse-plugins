'use strict';

/**
 * 秒悟（meoo.com / api.meoo.host）OpenAI 兼容网关 provider。
 *
 * 与 pojia-gateway 里那份 meoo provider 不同：这里走 Meoo 官方的 **OpenAI 兼容
 * 网关**（`api.meoo.host/meoo-ai/compatible-mode/v1`），用**项目 AK** 调
 * `/chat/completions` 与 `/models`，会话本身是真流式 SSE，不需要 start/query/stop
 * 三步拼装。
 *
 * 三类凭据分开、互不混用：
 *   · 个人 AK（apiKey）     —— CLI 兼容通道，查身份、查积分、开项目；
 *   · 项目 AK（projectAk）  —— 只用于模型网关（/models、/chat/completions）；
 *   · 网页 Cookie（cookie） —— 仅用于每日登录积分（签到）与积分批次明细。
 * 项目 AK 缺失时**绝不**把个人 AK 发到模型网关，而是明确报「请先开通项目」。
 *
 * 协议端点与响应形状来自上游 @magpie-community/opencode-meoo-auth（MIT，固定
 * 提交 b2116249）的 src/meoo.mjs，这里改成 CommonJS 并按宿主 provider 接口收敛。
 */

const https = require('https');
const { URL } = require('url');

const http = require('../lib/http');
const compress = require('../lib/compress');
const { makeAccount, parseSecret } = require('../lib/accounts');
const { CAP } = require('../lib/registry');

const ORIGIN = 'https://meoo.com';
const GATEWAY = 'https://api.meoo.host/meoo-ai/compatible-mode/v1';
const CLI = '/open/v1/cli-compat';
const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';
const CLIENT_HEADERS = { 'X-Meoo-Client': 'cli' };

const DEFAULT_MODEL = 'qwen3.8-flash';

// 请求超时
const T_TIMEOUT = 60000;
const T_STREAM = 300000;

class MeooError extends Error {
  constructor(message, { status, signIn } = {}) {
    super(message);
    this.name = 'MeooError';
    if (status) this.status = status;
    if (signIn) this.signIn = signIn;
  }
}

const expired = (message = 'Meoo 登录已失效，请重新授权') =>
  new MeooError(message, { signIn: 'expired', status: 401 });

// ── 基础工具 ──────────────────────────────────────────────────

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

const bearer = (ak, extra = {}) => ({ Authorization: `Bearer ${ak}`, ...CLIENT_HEADERS, ...extra });

/** 统一断言 2xx + 业务成功，失败抛 MeooError。 */
function assertOk(res, body, what) {
  if (res.status === 401 || res.status === 403) throw expired();
  const ok = res.status >= 200 && res.status < 300 && (body?.success === undefined || body?.success !== false);
  if (!ok) {
    const code = String(body?.error?.code || body?.errCode || body?.code || '');
    const message = body?.error?.message || body?.message || `HTTP ${res.status}`;
    // 业务层登录失效：HTTP 200 + success:false + NEED_LOGIN 一类码，归到 401 让上层标账号失效
    if (AUTH_FAIL_CODES.has(code)) throw new MeooError(`${what}失败: ${message}`, { status: 401, signIn: 'expired' });
    throw new MeooError(`${what}失败: ${message}`, { status: res.status });
  }
}

const AUTH_FAIL_CODES = new Set(['NEED_LOGIN', 'LOGIN_INVALID', 'UNAUTHORIZED', 'TOKEN_EXPIRED', 'AK_EXPIRED']);

// ── 凭据解析 ──────────────────────────────────────────────────

function parse(account) {
  const obj = parseSecret(account);
  if (!obj) return null;
  return {
    apiKey: String(obj.apiKey || '').trim(),
    projectAk: String(obj.projectAk || '').trim(),
    project: String(obj.project || '').trim(),
    cookie: String(obj.cookie || '').trim(),
    userId: String(obj.userId || obj.uid || (account && account.uid) || '').trim(),
    username: String(obj.username || (account && account.nickname) || '').trim(),
  };
}

function hashShort(text) {
  const crypto = require('crypto');
  return crypto.createHash('sha256').update(String(text)).digest('hex').slice(0, 10);
}

// ── 设备授权（个人 AK）────────────────────────────────────────

async function deviceSessionCreate() {
  const res = await http.request({
    method: 'POST',
    url: `${ORIGIN}/api/v1/cli/auth/session`,
    headers: { 'Content-Type': 'application/json', ...CLIENT_HEADERS },
    body: JSON.stringify({}),
    timeout: 15000,
  });
  const body = safeJson(res.text);
  assertOk(res, body, '创建授权会话');
  const sessionId = body?.data?.sessionId;
  if (typeof sessionId !== 'string' || !sessionId) throw new MeooError('授权响应缺少 sessionId');
  return sessionId;
}

async function deviceSessionPoll(sessionId) {
  const res = await http.request({
    method: 'GET',
    url: `${ORIGIN}/api/v1/cli/auth/session/${encodeURIComponent(sessionId)}`,
    headers: CLIENT_HEADERS,
    timeout: 15000,
  });
  const body = safeJson(res.text);
  assertOk(res, body, '查询授权状态');
  const data = body?.data ?? {};
  const status = String(data.status || 'pending');
  if (status === 'approved') {
    if (typeof data.apiKey !== 'string' || !data.apiKey) throw new MeooError('授权响应缺少个人凭证');
    return { status, apiKey: data.apiKey, userId: String(data.userId || ''), username: String(data.username || '') };
  }
  if (!['pending', 'expired', 'denied'].includes(status)) throw new MeooError(`授权响应状态无效: ${status}`);
  return { status };
}

const loginPageUrl = (sessionId) => `${ORIGIN}/cli/login?session_id=${encodeURIComponent(sessionId)}`;

// ── 已登录账号读取（个人 AK）─────────────────────────────────

async function identity(ak, { cookie = '' } = {}) {
  const res = await http.request({
    method: 'GET',
    url: `${ORIGIN}/open/v1/cli-compat/account/identity`,
    headers: cookie ? { ...bearer(ak), Cookie: cookie } : bearer(ak),
    timeout: 15000,
  });
  if (res.status === 401 || res.status === 403) throw expired();
  if (res.status < 200 || res.status >= 300) throw new MeooError(`身份读取失败: HTTP ${res.status}`, { status: res.status });
  const body = safeJson(res.text) || {};
  return body?.data ?? body ?? {};
}

async function points(ak) {
  const res = await http.request({
    method: 'GET',
    url: `${ORIGIN}/open/v1/cli-compat/account/points`,
    headers: bearer(ak),
    timeout: 15000,
  });
  const body = safeJson(res.text);
  assertOk(res, body, '积分查询');
  const value = Number(body?.data?.account?.availableBalance);
  return Number.isFinite(value) ? value : null;
}

const CN_OFFSET = '+08:00';
function cnIso(value) {
  const s = String(value || '').trim();
  if (!s) return '';
  if (/(?:Z|[+-]\d{2}:?\d{2})$/i.test(s)) {
    const d = new Date(s);
    return Number.isNaN(d.getTime()) ? '' : d.toISOString();
  }
  const d = new Date(`${s}${CN_OFFSET}`);
  return Number.isNaN(d.getTime()) ? '' : d.toISOString();
}

const SOURCE_WINDOW_NAMES = { DAILY_LOGIN: '登录赠送（7天）', SUBSCRIPTION: '订阅赠送（本周期）' };

async function pointGrants(cookie) {
  const res = await http.request({
    method: 'GET',
    url: `${ORIGIN}/api/mc/entitlement/get`,
    headers: { Cookie: String(cookie || ''), Referer: `${ORIGIN}/`, Accept: 'application/json', 'User-Agent': UA },
    timeout: 15000,
  });
  if (res.status === 401 || res.status === 403) throw expired();
  const body = safeJson(res.text) || {};
  const grants = body?.data?.userPointInfo?.activeGrants;
  if (!Array.isArray(grants)) return [];
  const out = [];
  for (const g of grants) {
    const source = String(g?.sourceType || 'OTHER');
    const rawName = String(g?.sourceTypeName || source);
    const name = SOURCE_WINDOW_NAMES[source.toUpperCase()] || rawName;
    for (const gd of Array.isArray(g?.grantDetails) ? g.grantDetails : []) {
      const remaining = Number(gd?.remainingAmount);
      const expires = cnIso(gd?.expiresDate);
      if (!Number.isFinite(remaining) || remaining <= 0) continue;
      out.push({ source, name, remaining, ...(expires ? { expires } : {}) });
    }
  }
  return out;
}

// ── 每日登录积分（网页 Cookie）───────────────────────────────

async function dailyLogin(cookie) {
  const jar = String(cookie || '').trim();
  if (!jar) return { granted: false, unsupported: true };

  const res = await http.request({
    method: 'GET',
    url: `${ORIGIN}/api/mc/entitlement/init`,
    headers: { Cookie: jar, Accept: 'application/json', Referer: `${ORIGIN}/`, 'User-Agent': UA },
    timeout: 20000,
  });
  if (res.status === 401 || res.status === 403) throw expired('Meoo 网页 Cookie 已失效，请补充新 Cookie');
  if (res.status >= 300 && res.status < 400) throw expired('Meoo 网页 Cookie 已失效（被重定向到登录页），请补充新 Cookie');
  const body = safeJson(res.text);
  if (res.status < 200 || res.status >= 300 || body?.success === false) {
    const message = body?.error?.message || `HTTP ${res.status}`;
    throw new MeooError(`每日积分领取失败: ${message}`, { status: res.status });
  }
  const data = body?.data ?? {};
  const amount = Number(data.dailyLoginGrantAmount);
  const balance = Number(data.dailyLoginBalanceAfter);
  return {
    granted: data.dailyLoginGranted === true,
    already: data.dailyLoginSkipReason === 'ALREADY_GRANTED_TODAY',
    ...(Number.isFinite(amount) ? { amount } : {}),
    ...(Number.isFinite(balance) ? { balanceAfter: balance } : {}),
  };
}

// ── 项目 AK（调模型网关的凭证）───────────────────────────────

async function cliGet(path, ak, what) {
  const res = await http.request({ method: 'GET', url: `${ORIGIN}${CLI}${path}`, headers: bearer(ak), timeout: 20000 });
  const body = safeJson(res.text);
  if (res.status === 401 || res.status === 403) throw expired();
  if (res.status < 200 || res.status >= 300) throw new MeooError(`${what}失败: HTTP ${res.status}`, { status: res.status });
  return body?.data ?? {};
}

const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function reusableProjectAk(ak, userId) {
  if (!userId) return null;
  let list = [];
  try {
    const data = await cliGet('/projects?page=1&page_size=20', ak, '读取已有项目');
    list = Array.isArray(data?.list) ? data.list : [];
  } catch {
    return null;
  }
  let seen = 0;
  for (const p of list) {
    if (seen >= 10) break;
    const urlId = String(p?.url_id || '');
    const access = p?.custom_conf?.service_access ?? {};
    if (!urlId || String(p?.creator_user_id || '') !== userId) continue;
    if (access?.enabled !== true || String(access?.ak_status || '') !== 'active') continue;
    seen += 1;
    try {
      const env = await cliGet(`/projects/${encodeURIComponent(urlId)}/cloud/environment`, ak, '读取项目凭证');
      const key = String(env?.meooProjectApiKey || '');
      if (key) return { project: urlId, projectAk: key };
    } catch {
      // 这个项目读不出凭证就换下一个
    }
  }
  return null;
}

/**
 * 开通/复用项目凭证。**显式动作**：只在配置页点「开通项目」时调用，绝不在
 * 对话路径里自动触发（避免失败后重复建项目、消耗云额度）。
 *
 * @returns {Promise<{projectAk:string, project:string, reused:boolean}>}
 */
async function ensureProjectAk(account) {
  const cred = parse(account);
  if (!cred) throw new MeooError('凭证无法解析');
  const ak = cred.apiKey;
  const userId = cred.userId;
  if (!ak) throw expired();
  if (cred.projectAk) return { projectAk: cred.projectAk, project: cred.project, reused: true };

  const reusable = await reusableProjectAk(ak, userId).catch(() => null);
  if (reusable) return { ...reusable, reused: true };

  const name = `aiverse-meoo-${userId.slice(-4) || 'x'}`;
  const createRes = await http.request({
    method: 'POST',
    url: `${ORIGIN}${CLI}/projects`,
    headers: { ...bearer(ak), 'Content-Type': 'application/json' },
    body: JSON.stringify({ name, type: 'create-desktop' }),
    timeout: 20000,
  });
  const createdBody = safeJson(createRes.text) || {};
  if (createRes.status === 401 || createRes.status === 403) throw expired();
  const biz = String(createdBody?.error?.code || createdBody?.code || '');
  if (biz === 'QUOTA_EXCEEDED') {
    const fallback = await reusableProjectAk(ak, userId).catch(() => null);
    if (fallback) return { ...fallback, reused: true };
    throw new MeooError('Meoo 云服务额度已满，且没有可复用的已开通项目');
  }
  if (createRes.status < 200 || createRes.status >= 300) {
    throw new MeooError(`建项目失败: HTTP ${createRes.status}`, { status: createRes.status });
  }
  const project = String(createdBody?.data?.url_id || '');
  if (!project) throw new MeooError('建项目响应缺少 url_id');

  const cloudRes = await http.request({
    method: 'POST',
    url: `${ORIGIN}${CLI}/projects/${encodeURIComponent(project)}/cloud`,
    headers: { ...bearer(ak), 'Content-Type': 'application/json' },
    body: JSON.stringify({ description: `${name} cloud` }),
    timeout: 30000,
  });
  if (cloudRes.status === 401 || cloudRes.status === 403) throw expired();
  if (![200, 201, 409].includes(cloudRes.status)) {
    throw new MeooError(`开通云服务失败: HTTP ${cloudRes.status}`, { status: cloudRes.status });
  }

  const delay = typeof ensureProjectAk.retryDelayMs === 'number' ? ensureProjectAk.retryDelayMs : 2000;
  const tries = typeof ensureProjectAk.tries === 'number' ? ensureProjectAk.tries : 5;
  let lastError = null;
  for (let attempt = 0; attempt <= tries; attempt += 1) {
    if (attempt > 0) await sleepMs(delay);
    try {
      const env = await cliGet(`/projects/${encodeURIComponent(project)}/cloud/environment`, ak, '读取项目凭证');
      const key = String(env?.meooProjectApiKey || '');
      if (key) return { project, projectAk: key, reused: false };
      lastError = new MeooError('项目凭证尚未生成（云服务初始化中）');
    } catch (e) {
      lastError = e;
    }
  }
  throw lastError ?? new MeooError('读取项目凭证失败');
}

// ── Cookie 登录（网页会话 → 个人 AK + Cookie 一步到位）────────

async function loginByCookie(cookie) {
  const jar = String(cookie || '').trim();
  if (!jar) throw new MeooError('没有输入 Cookie');
  const webHeaders = { Cookie: jar, Referer: `${ORIGIN}/`, Accept: 'application/json', 'User-Agent': UA };

  const meRes = await http.request({ method: 'GET', url: `${ORIGIN}/api/v1/user/me`, headers: webHeaders, timeout: 20000 });
  if (meRes.status === 401 || meRes.status === 403) throw expired('Cookie 无效或已过期（未登录态）');
  if (meRes.status >= 300 && meRes.status < 400) throw expired('Cookie 无效（被重定向到登录页）');
  const meBody = safeJson(meRes.text);
  if (meRes.status < 200 || meRes.status >= 300) throw new MeooError(`身份验证失败: HTTP ${meRes.status}`, { status: meRes.status });
  const me = meBody?.data ?? {};
  const redirectUrl = String(meBody?.redirectUrl || '');
  const userId = String(me?.userId || me?.id || me?.user_id || '');
  const username = String(me?.username || me?.nickname || me?.name || '');
  if (!userId) {
    if (redirectUrl || meBody?.data === null) throw expired('Cookie 不是登录态（页面未登录）');
    throw new MeooError('Cookie 有效但响应里没有 userId（页面结构变了？）');
  }

  // scopes 必须给全量词表：传 ["all"] 会建出缺 cli.compat 的残废 AK
  const scopes = [
    'cli.compat', 'project.read', 'project.write', 'cloud.read', 'cloud.write',
    'cloud.credentials.read', 'cloud.database.read', 'cloud.function.read',
    'credit.read', 'entitlement.read', 'user.read', 'release.read', 'source.read',
  ];
  let apiKey = '';
  try {
    const keyRes = await http.request({
      method: 'POST',
      url: `${ORIGIN}/api/v1/user/api-keys`,
      headers: { ...webHeaders, 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: 'aiverse-meoo', description: 'created by aiverse-meoo-gateway', scopes }),
      timeout: 30000,
    });
    const keyBody = safeJson(keyRes.text) || {};
    apiKey = String(keyBody?.data?.apiKey || '');
    if (!apiKey && (keyRes.status === 400 || keyRes.status === 422)) {
      const retry = await http.request({
        method: 'POST',
        url: `${ORIGIN}/api/v1/user/api-keys`,
        headers: { ...webHeaders, 'Content-Type': 'application/json' },
        body: JSON.stringify({ name: 'aiverse-meoo' }),
        timeout: 30000,
      });
      apiKey = String((safeJson(retry.text) || {})?.data?.apiKey || '');
    }
  } catch {
    // AK 建不了不挡登录：Cookie 仍可签到
  }
  return { userId, username, cookie: jar, apiKey };
}

// ── 模型目录（项目 AK）───────────────────────────────────────

async function modelCatalog(projectAk) {
  const res = await http.request({
    method: 'GET',
    url: `${GATEWAY}/models`,
    headers: { Authorization: `Bearer ${projectAk}`, Accept: 'application/json' },
    timeout: 15000,
  });
  if (res.status === 401 || res.status === 403) throw expired();
  if (res.status < 200 || res.status >= 300) {
    throw new MeooError(`拉取模型目录失败: HTTP ${res.status}`, { status: res.status });
  }
  const body = safeJson(res.text) || {};
  const rows = Array.isArray(body?.data) ? body.data : [];
  const out = [];
  const seen = new Set();
  for (const row of rows) {
    const id = String(row?.id ?? row?.key ?? '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({ id, name: String(row?.name || row?.display_name || id) });
  }
  for (const id of Array.isArray(body?.models) ? body.models : []) {
    const key = String(id ?? '').trim();
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push({ id: key, name: key });
  }
  return out;
}

// ── 对话转发（项目 AK + 请求体压缩）──────────────────────────

/**
 * 把一段 OpenAI 请求体转发到 Meoo 兼容网关，逐块回调原始响应字节。
 *
 * 响应本身就是 OpenAI 兼容格式（SSE 或 JSON），直接透传即可，不做二次翻译。
 * 非 2xx 时缓冲一小段错误体，抛成 error 供上层决定是否换号。
 *
 * @param {object} account
 * @param {string} openAiBody
 * @param {(chunk: Buffer) => void} onData
 * @param {{signal?: AbortSignal, onHeaders?: (h:object)=>void}} [opts]
 * @returns {Promise<{status:number, headers?:object, error?:object}>}
 */
async function chatStream(account, openAiBody, onData, opts) {
  const cred = parse(account);
  if (!cred) return { status: 401, error: { status: 401, message: '凭证无法解析' } };
  if (!cred.projectAk) {
    return {
      status: 400,
      error: { status: 400, message: '未开通项目凭证：请先在插件页「开通项目」再对话（不会把你的个人 AK 发到模型网关）' },
    };
  }

  const bodyText = compress.shrinkBodyText(String(openAiBody || ''), compress.MAX_BODY_BYTES);
  const bodyBuf = Buffer.from(bodyText, 'utf8');

  const target = new URL(`${GATEWAY}/chat/completions`);
  const headers = {
    Authorization: `Bearer ${cred.projectAk}`,
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'Accept-Encoding': 'identity',
    'Content-Length': bodyBuf.length,
  };

  return new Promise((resolve) => {
    let settled = false;
    const finish = (r) => {
      if (settled) return;
      settled = true;
      resolve(r);
    };

    const req = https.request(
      {
        method: 'POST',
        protocol: target.protocol,
        hostname: target.hostname,
        port: target.port || 443,
        path: target.pathname + target.search,
        headers,
      },
      (res) => {
        const status = res.statusCode || 0;
        if (status < 200 || status >= 300) {
          let raw = '';
          res.setEncoding('utf8');
          res.on('data', (c) => {
            if (raw.length < 4096) raw += c;
          });
          res.on('end', () => {
            let message = `Meoo 网关返回 HTTP ${status}`;
            const parsed = safeJson(raw);
            if (parsed?.error?.message) message = parsed.error.message;
            else if (raw) message = `Meoo 网关返回 HTTP ${status}：${raw.slice(0, 200)}`;
            finish({ status, headers: res.headers || {}, error: { status, message } });
          });
          res.on('error', (e) => finish({ status: status || 0, headers: res.headers || {}, error: { status: status || 502, message: e.message } }));
          return;
        }
        // 先交上游 headers（回传时据此选 SSE / JSON），再逐块回调
        if (opts && typeof opts.onHeaders === 'function') {
          try {
            opts.onHeaders(res.headers || {});
          } catch {}
        }
        res.on('data', (chunk) => {
          try {
            onData(chunk);
          } catch (e) {
            try {
              req.destroy();
            } catch {}
            finish({ status: 0, error: { status: 502, message: e.message } });
          }
        });
        res.on('end', () => finish({ status, headers: res.headers }));
        res.on('error', (e) => finish({ status, error: { status: 502, message: `读取上游流失败：${e.message}` } }));
      },
    );

    // 上游挂死保护：整个请求超过 T_STREAM 就主动断开，避免请求永不返回。
    // 用 setTimeout 而非信号，是因为长回答合法地可能跑很久，只垫一个粗兜底。
    req.setTimeout(T_STREAM, () => {
      try {
        req.destroy();
      } catch {}
      finish({ status: 0, error: { status: 504, message: `上游响应超时（${Math.round(T_STREAM / 1000)}s）` } });
    });

    req.on('error', (e) => finish({ status: 0, error: { status: 502, message: `请求 Meoo 网关失败：${e.message}` } }));
    if (opts && opts.signal) {
      opts.signal.addEventListener('abort', () => {
        try {
          req.destroy();
        } catch {}
        finish({ status: 0, error: { status: 499, message: '客户端已断开' } });
      });
    }
    req.write(bodyBuf);
    req.end();
  });
}

// ── provider 接口实现 ────────────────────────────────────────

/** 模型目录：需项目 AK；缺了就明确失败，不退回个人 AK。 */
async function fetchModels(account) {
  const cred = parse(account);
  if (!cred) throw new MeooError('凭证无法解析');
  if (!cred.projectAk) throw new MeooError('未开通项目凭证，请先在插件页「开通项目」');
  const list = await modelCatalog(cred.projectAk);
  return list.map((m) => ({ id: m.id, name: m.name || m.id, contextWindow: 0, supportsTools: false, supportsReasoning: false }));
}

/** 积分：优先个人 AK 总余额，失败再退 Cookie 批次合计，都没有明确未知。 */
async function fetchCredit(account) {
  const cred = parse(account);
  if (!cred) throw new MeooError('凭证无法解析');

  let lastAuthError = null;
  if (cred.apiKey) {
    try {
      const bal = await points(cred.apiKey);
      if (bal !== null) return { credit: bal, creditText: String(bal) };
    } catch (e) {
      // 认证类失败要往上抛，让上层能标账号失效；网络/服务端错误仍退 Cookie
      if (isAuthError(e)) lastAuthError = e;
    }
  }
  if (cred.cookie) {
    try {
      const grants = await pointGrants(cred.cookie);
      const total = grants.reduce((s, g) => s + (g.remaining || 0), 0);
      const earliest = grants.map((g) => g.expires).filter(Boolean).sort()[0] || '';
      let text = grants.length ? `${total}（批次合计）` : '0';
      if (earliest) text += ` · ${earliest.slice(0, 10)} 到期`;
      return { credit: total, creditText: text, grants };
    } catch (e) {
      if (isAuthError(e)) lastAuthError = e;
    }
  }
  // 两类凭据都试过：若至少一个报了登录失效，抛出（不能报成“未知”掩盖失效）
  if (lastAuthError) throw lastAuthError;
  return { credit: -1, creditText: '未知（积分接口不可用）' };
}

/** 是否登录/凭证失效类错误（用于决定能否标 invalid）。 */
function isAuthError(e) {
  if (!e) return false;
  if (e.signIn === 'expired') return true;
  const s = Number(e.status);
  return s === 401 || s === 403;
}

/** 签到：需要 Cookie；没有就明确不可用，绝不假装成功。 */
async function checkin(account) {
  const cred = parse(account);
  if (!cred) return { ok: false, message: '凭证无法解析' };
  if (!cred.cookie) return { ok: false, unsupported: true, message: '需要网页 Cookie 才能签到（设备授权不返回 Cookie）' };
  try {
    const r = await dailyLogin(cred.cookie);
    if (r.unsupported) return { ok: false, unsupported: true, message: '没有 Cookie，无法签到' };
    if (r.granted) return { ok: true, message: r.amount > 0 ? `领取成功，获得 ${r.amount} 积分` : '领取成功', gained: r.amount || 0 };
    if (r.already) return { ok: true, message: '今天已经领取过啦' };
    return { ok: true, message: '今天已经领取过啦' };
  } catch (e) {
    return { ok: false, message: e.message || '签到失败' };
  }
}

/** Cookie 登录：网页会话 → 个人 AK + Cookie。 */
async function loadAccountFromCookie(cookie) {
  const r = await loginByCookie(cookie);
  const uid = r.userId || 'meoo-' + hashShort(r.cookie);
  const nickname = r.username || 'Meoo ' + uid.slice(-6);
  const secret = JSON.stringify({
    apiKey: r.apiKey || '',
    projectAk: '',
    project: '',
    cookie: r.cookie,
    userId: uid,
    username: nickname,
  });
  return makeAccount('meoo', uid, nickname, secret);
}

/** 设备授权完成 → 账号（个人 AK，暂时没有项目 AK 与 Cookie）。 */
function accountFromDevice(r) {
  const uid = r.userId || 'meoo-' + hashShort(r.apiKey);
  const nickname = r.username || 'Meoo ' + uid.slice(-6);
  const secret = JSON.stringify({ apiKey: r.apiKey, projectAk: '', project: '', cookie: '', userId: uid, username: nickname });
  return makeAccount('meoo', uid, nickname, secret);
}

/** 导入 App 导出的账号 JSON 或裸凭证对象（同步）。 */
function importCredentials(raw) {
  const text = String(raw || '').trim();
  if (!text) return [];

  let items = [];
  try {
    const obj = JSON.parse(text);
    items = Array.isArray(obj) ? obj : [obj];
  } catch {
    // 非 JSON：当作裸 cookie 串，交给异步登录路径（这里同步不校验，直接拒）
    return [];
  }

  const out = [];
  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    let s = item.secret;
    if (typeof s === 'string') {
      try {
        s = JSON.parse(s);
      } catch {
        s = null;
      }
    }
    if (!s || typeof s !== 'object') s = item;
    const apiKey = String(s.apiKey || s.api_key || '').trim();
    const projectAk = String(s.projectAk || s.project_ak || '').trim();
    const cookie = String(s.cookie || s.Cookie || '').trim();
    if (!apiKey && !projectAk && !cookie) continue;
    const uid = String(s.userId || s.uid || item.uid || '').trim() || 'meoo-' + hashShort(apiKey || cookie || projectAk);
    const username = String(s.username || item.nickname || '').trim() || 'Meoo ' + uid.slice(-6);
    const secret = JSON.stringify({
      apiKey,
      projectAk,
      project: String(s.project || '').trim(),
      cookie,
      userId: uid,
      username,
    });
    out.push(makeAccount('meoo', uid, username, secret));
  }
  return out;
}

// ── 导出 ──────────────────────────────────────────────────────

module.exports = {
  id: 'meoo',
  displayName: 'Meoo（秒悟）',
  authKind: 'DEVICE',
  capabilities: [CAP.CREDIT_REFRESH, CAP.CHECKIN],
  defaultModel: DEFAULT_MODEL,

  parse,
  // provider 接口
  fetchModels,
  chatStream,
  fetchCredit,
  checkin,
  importCredentials,
  loadAccountFromCookie,
  // 登录辅助
  deviceSessionCreate,
  deviceSessionPoll,
  loginPageUrl,
  accountFromDevice,
  ensureProjectAk,
  // 内部（测试用）
  _internal: {
    ORIGIN, GATEWAY, CLI, DEFAULT_MODEL,
    identity, points, pointGrants, dailyLogin, loginByCookie, modelCatalog,
    reusableProjectAk, cnIso, MeooError,
  },
};
