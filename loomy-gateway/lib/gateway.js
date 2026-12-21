'use strict';

/**
 * 本地 OpenAI 兼容网关（P1 范围）。
 *
 *   GET /health               健康检查（不鉴权）
 *   GET /v1/models            模型目录（静态表 + 实时目录 + 图像模型并集）
 *   GET /v1/me                账号池概览（只出脱敏信息）
 *
 * 对话与生图路由在 P2/P3 接入，鉴权、读体与响应工具先备好。
 */

const http = require('http');
const os = require('os');

const config = require('./config');
const accounts = require('./accounts');
const loomy = require('./loomy');
const models = require('./models');
const accountLock = require('./account-lock');
const logs = require('./logs');

const MAX_BODY_BYTES = 8 * 1024 * 1024;
// 目录缓存有效期：超过就顺手刷一次，失败保留旧结果
const CATALOG_TTL_MS = 5 * 60 * 1000;
// 一次请求最多换几个账号（不超可用账号数-1）
const MAX_SWITCHES = 2;
// 5xx / 网络错误只冷却一小段，不让同一账号被连续打爆
const NETWORK_COOLDOWN_MS = 60 * 1000;
const RATE_LIMIT_MIN_MS = 60 * 1000;
const RATE_LIMIT_MAX_MS = 1440 * 60 * 1000;

// Loomy 用中文说「内容太长」，宿主只认英文短语（见方案 4.7），只改写文案不改状态码
const TOO_LONG_SAID = /内容太长(了)?|内容过长/;
const TOO_LONG_REWORDED = 'maximum context length exceeded';

/**
 * 请求体上限：超了上游回 400 加「请求有误，请重试；若多次出现请更新应用版本」。
 * 这句既不指上下文也不指参数错，照原话透传宿主只会当成普通 400。上游实测
 * 计的是送给模型的全部内容（含 system 与工具 schema），按字节不按字符：
 * 一条消息 3,145,476 字节能过、3,145,477 被拒。本网关量的是自己发出去的
 * 整个 body，比上游数的多几百字节，故取 3 MiB 减 4096 留余量。
 */
const BODY_CAP = 3 * 1024 * 1024 - 4096;
const CAP_SAID = /请求有误，请重试|若多次出现请更新应用版本/;

let server = null;
let listenPort = 0;
let listenHost = '127.0.0.1';
let starting = null;

// 宿主发的 token 上限字段与上游不认的参数名，遇到一次就永久降级（进程内）
let tokenParamMode = 'max_completion_tokens';
let streamUsageMode = 'on';
let roundRobinCursor = 0;

// ── 鉴权 ──────────────────────────────────────────────────────

function presentedKey(req) {
  const header = String(req.headers.authorization || '');
  if (header) {
    const idx = header.indexOf(' ');
    if (idx > 0 && header.slice(0, idx).toLowerCase() === 'bearer') {
      return header.slice(idx + 1).trim();
    }
  }
  return String(req.headers['x-api-key'] || '').trim();
}

function authorized(req) {
  return config.verifyApiKey(presentedKey(req));
}

// ── 响应工具 ──────────────────────────────────────────────────

function sendJson(res, status, obj, headers) {
  if (res.destroyed || res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(
    status,
    Object.assign(
      {
        'Content-Type': 'application/json; charset=utf-8',
        'Content-Length': body.length,
        'Access-Control-Allow-Origin': '*',
      },
      headers || {},
    ),
  );
  res.end(body);
}

function sendError(res, status, message, type, code, headers) {
  sendJson(
    res,
    status,
    {
      error: {
        message: String(message || '请求失败'),
        type: type || 'proxy_error',
        code: code === undefined ? null : code,
      },
    },
    headers,
  );
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        const err = new Error('请求体过大');
        err.code = 'BODY_TOO_LARGE';
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
    req.on('close', () => {
      if (!req.complete) {
        const err = new Error('请求已中断');
        err.code = 'REQUEST_ABORTED';
        reject(err);
      }
    });
  });
}

// ── 对话 ──────────────────────────────────────────────────────

/** 宿主偶尔会在模型名后带 `@昵称`，剥掉再匹配。 */
function stripOwnerSuffix(raw) {
  const text = String(raw || '');
  const at = text.lastIndexOf('@');
  return at > 0 ? text.slice(0, at) : text;
}

/** 可用积分低于账号保留值时不再调度；余额未知不拦截。 */
function reservedOff(account) {
  const reserve = Number(account && account.reserveCredit) || 0;
  if (reserve <= 0) return false;
  const credit = account && account.credit;
  if (credit === null || credit === undefined) return false;
  return Number(credit) - reserve <= 0;
}

function isPickable(account, now, model) {
  if (!account || account.enabled === false) return false;
  if (account.valid === 'invalid') return false;
  if (!account.session) return false;
  if (reservedOff(account)) return false;
  if (Number(account.cooldownUntil) > now) return false;
  const cooldowns = account.modelCooldowns && typeof account.modelCooldowns === 'object' ? account.modelCooldowns : {};
  if (model && Number(cooldowns[model]) > now) return false;
  return true;
}

function isPickableCooldown(account, model) {
  const now = Date.now();
  return Number(account.cooldownUntil) > now || Boolean(model && Number((account.modelCooldowns || {})[model]) > now);
}

function pickable(model) {
  const now = Date.now();
  return accounts.listAllCache().filter((a) => isPickable(a, now, model));
}

/** 策略：credit 可用积分降序（未知排最后）/ roundrobin / order。 */
function pickAccount(excluded, model, includeCooldown = false) {
  const list = (includeCooldown
    ? accounts.listAllCache().filter((a) => a.enabled !== false && a.valid !== 'invalid' && a.session && !isPickableCooldown(a, model) && !reservedOff(a))
    : pickable(model)
  ).filter((a) => !excluded.has(String(a.uid)))
  if (!list.length) return null;
  const strategy = config.strategy();
  if (strategy === 'credit') {
    return list.slice().sort((a, b) => {
      const av = a.credit === null || a.credit === undefined ? -1 : Number(a.credit) || 0;
      const bv = b.credit === null || b.credit === undefined ? -1 : Number(b.credit) || 0;
      return bv - av;
    })[0];
  }
  if (strategy === 'roundrobin') {
    roundRobinCursor = (roundRobinCursor + 1) % list.length;
    return list[roundRobinCursor];
  }
  return list[0];
}

async function cooldown(uid, ms) {
  return accounts.update((list) => {
    const target = accounts.find(list, uid);
    if (!target) return;
    target.cooldownUntil = Math.max(Number(target.cooldownUntil) || 0, Date.now() + ms);
  });
}

async function modelCooldown(uid, model, ms) {
  if (!model || String(model).length > 128) return;
  return accounts.update((list) => {
    const target = accounts.find(list, uid);
    if (!target) return;
    if (!target.modelCooldowns || typeof target.modelCooldowns !== 'object' || Array.isArray(target.modelCooldowns)) {
      target.modelCooldowns = {};
    }
    const now = Date.now();
    for (const [key, until] of Object.entries(target.modelCooldowns)) {
      if (!Number.isFinite(Number(until)) || Number(until) <= now) delete target.modelCooldowns[key];
    }
    target.modelCooldowns[model] = Math.max(Number(target.modelCooldowns[model]) || 0, now + ms);
  });
}

function rateLimitCooldownMs(retryAfter) {
  const value = String(retryAfter || '').trim();
  let fromUpstream = /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : NaN;
  if (!Number.isFinite(fromUpstream) && value) {
    const date = Date.parse(value);
    if (Number.isFinite(date)) fromUpstream = date - Date.now();
  }
  if (Number.isFinite(fromUpstream) && fromUpstream > 0) {
    return Math.min(RATE_LIMIT_MAX_MS, Math.max(RATE_LIMIT_MIN_MS, fromUpstream));
  }
  return Math.max(RATE_LIMIT_MIN_MS, config.rejectCooldownMinutes() * 60 * 1000);
}

function reservedText(list) {
  const detail = list
    .slice(0, 3)
    .map((a) => `${a.name || '···' + String(a.uid).slice(-4)} 保留 ${Number(a.reserveCredit)}（可用 ${a.credit === null || a.credit === undefined ? '未知' : a.credit}）`)
    .join('，');
  return `账号可用积分已低于保留值，暂不使用：${detail}。可调低保留值或刷新积分后再试`;
}

function formatWait(seconds) {
  return seconds >= 120 ? `约 ${Math.round(seconds / 60)} 分钟` : `约 ${seconds} 秒`;
}

/** 请求体适配：思考档折叠 + 旧版 deepseek 图片标记 + token 字段降级。 */
function prepareBody(payload, model) {
  const body = JSON.parse(JSON.stringify(payload));
  body.model = model;
  loomy.foldReasoning(body);
  if (loomy.prefersTagFormat(model)) loomy.rewriteImagesToTags(body);
  if (tokenParamMode === 'max_tokens' && body.max_completion_tokens != null) {
    body.max_tokens = body.max_completion_tokens;
    delete body.max_completion_tokens;
  }
  if (streamUsageMode === 'off' && body.stream_options) delete body.stream_options;
  return JSON.stringify(body);
}

/** 从上游 4xx 响应里判断哪个字段要降级；返回 null 表示不降级。 */
function degradeReason(status, text) {
  if (![400, 413, 422].includes(Number(status))) return null;
  const said = String(text || '').toLowerCase();
  if (tokenParamMode !== 'max_tokens' && /max_completion_tokens/.test(said)) return 'max_completion_tokens';
  if (streamUsageMode !== 'off' && /stream_options/.test(said)) return 'stream_options';
  return null;
}

function applyDegrade(bodyText, reason) {
  let body;
  try {
    body = JSON.parse(bodyText);
  } catch (e) {
    return null;
  }
  if (reason === 'max_completion_tokens' && body.max_completion_tokens != null) {
    body.max_tokens = body.max_completion_tokens;
    delete body.max_completion_tokens;
    tokenParamMode = 'max_tokens';
    return JSON.stringify(body);
  }
  if (reason === 'stream_options' && body.stream_options) {
    delete body.stream_options;
    streamUsageMode = 'off';
    return JSON.stringify(body);
  }
  return null;
}

/**
 * 首帧计时包装：只在等上游响应头期间计时，拿到响应即撤销，不切断已开始输出的流。
 * 运行时不支持 AbortSignal.any 或超时设为 0 时直接返回原信号（等于不限）。
 */
/** 上游 envelope 里自己说了什么；读不懂就取正文前 200 字。 */
function vendorSaid(raw) {
  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch (e) {
    parsed = null;
  }
  const nested = parsed && parsed.error && parsed.error.message;
  if (typeof nested === 'string' && nested.trim()) return nested.trim();
  const said = loomy.messageOf(parsed);
  if (said) return said;
  const words = String(raw == null ? '' : raw).replace(/\s+/g, ' ').trim();
  return words ? words.slice(0, 200) : '未说明原因';
}

/** 是不是请求体超限被拒；不是就返回 null（上游 0.1.19 同口径：状态码、体积、原话三个条件）。 */
function bodyCapRefusal(status, raw, sent) {
  if (![400, 413, 422].includes(Number(status))) return null;
  if (!(sent > BODY_CAP)) return null;
  if (!CAP_SAID.test(String(raw || ''))) return null;
  return {
    message: `request body is too large: the request is ${(sent / 1048576).toFixed(1)} MB, over the 3 MB Loomy takes in one request (Loomy said: ${vendorSaid(raw)})`,
    bytes: sent,
    vendorStatus: Number(status),
  };
}

function firstByteGuard(signal, ms) {
  if (!(ms > 0) || typeof AbortSignal.any !== 'function') {
    return { signal, clear() {}, timedOut: () => false, seconds: Math.round(ms / 1000) };
  }
  const ctrl = new AbortController();
  let fired = false;
  const timer = setTimeout(() => {
    fired = true;
    ctrl.abort(new Error('上游首帧超时'));
  }, ms);
  const linked = signal ? AbortSignal.any([signal, ctrl.signal]) : ctrl.signal;
  return {
    signal: linked,
    clear: () => clearTimeout(timer),
    timedOut: () => fired,
    seconds: Math.round(ms / 1000),
  };
}

/** 首帧超时归一成一个带 code 的错误，便于上层区分「卡住」与「连不上」。 */
function firstByteError(guard) {
  return Object.assign(
    new Error(`Loomy 上游 ${guard.seconds}s 内未返回响应（已中断并改试其它账号）`),
    { code: 'first_byte_timeout' },
  );
}

async function openUpstream(account, bodyText, signal, reqHeaders) {
  let text = bodyText;
  const budget = config.firstByteTimeoutMs();
  for (let attempt = 0; attempt < 3; attempt++) {
    const guard = firstByteGuard(signal, budget);
    let upstream;
    try {
      upstream = await fetch(`${loomy.modelBase()}/chat/completions`, {
        method: 'POST',
        headers: Object.assign(
          {
            // charset=utf-8 是硬要求：上游对无 charset 的 body 按 GBK 解，中文会乱
            'Content-Type': 'application/json;charset=utf-8',
            Accept: 'text/event-stream',
            token: account.session,
            Authorization: `Bearer ${account.session}`,
          },
          loomy.clientHeaders(account),
          loomy.chatHeaders(account, reqHeaders),
        ),
        body: text,
        signal: guard.signal,
      });
    } catch (e) {
      if (guard.timedOut()) throw firstByteError(guard);
      throw e;
    } finally {
      guard.clear();
    }
    if (upstream.ok) return { upstream, bodyText: text };
    const raw = await upstream.text().catch(() => '');
    const reason = degradeReason(upstream.status, raw);
    if (!reason) return { upstream, bodyText: text, errorText: raw };
    const next = applyDegrade(text, reason);
    if (!next || next === text) return { upstream, bodyText: text, errorText: raw };
    text = next;
  }
  return { upstream: null, bodyText: text, errorText: '降级重试次数用尽' };
}

/**
 * 解析模型 id；实时目录还没拉过（进程刚起、宿主先发对话）时先拉一次再解析——
 * 带日期后缀的新 id（如 deepseek-v4.1-flash-1214）只在实时目录里有，静态表里没有，
 * 不补这一下拉就会在冷启动窗口里把正在用的模型拒成 400。目录已有就不重拉。
 */
async function resolveModelWithWarmup(id) {
  const first = models.resolve(id);
  if (first) return first;
  if (models.liveInfo()) return null;
  await refreshCatalog().catch(() => null);
  return models.resolve(id);
}

function sendRaw(res, status, contentType, body) {
  if (res.destroyed || res.writableEnded) return;
  const buf = Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
  res.writeHead(status, {
    'Content-Type': contentType,
    'Content-Length': buf.length,
    'Access-Control-Allow-Origin': '*',
  });
  res.end(buf);
}

const STREAM_TAIL_BYTES = 8 * 1024;

/** 从尾部文本里抠出最后一个 usage 对象（SSE 末尾的 usage 帧）。 */
function extractUsage(text) {
  const at = text.lastIndexOf('"usage":');
  if (at < 0) return null;
  const start = text.indexOf('{', at);
  if (start < 0) return null;
  let depth = 0;
  let inStr = false;
  let esc = false;
  for (let i = start; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === '"') inStr = false;
      continue;
    }
    if (ch === '"') inStr = true;
    else if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) {
        try {
          return JSON.parse(text.slice(start, i + 1));
        } catch (e) {
          return null;
        }
      }
    }
  }
  return null;
}

function elapsedText(ms) {
  const seconds = Number(ms) / 1000;
  return seconds >= 10 ? Math.round(seconds) + 's' : seconds.toFixed(1) + 's';
}

/** 日志尾巴：+185积分 / +1积分 40t，无数据就返回空串。 */
function usageNote(usage) {
  if (!usage || typeof usage !== 'object') return '';
  const parts = [];
  if (usage.points_consumed != null) parts.push('+' + usage.points_consumed + '积分');
  if (usage.total_tokens != null) parts.push(usage.total_tokens + 't');
  return parts.length ? ' ' + parts.join(' ') : '';
}

/** 把上游 SSE 按字节透传给客户端；客户端断开时取消上游，不继续扣积分。 */
async function pipeStream(upstream, res) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache',
    Connection: 'keep-alive',
    'Access-Control-Allow-Origin': '*',
  });
  if (!upstream.body) {
    res.end();
    return null;
  }
  const reader = upstream.body.getReader();
  let tail = Buffer.alloc(0);
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (res.destroyed || res.writableEnded) {
        await reader.cancel().catch(() => {});
        break;
      }
      const buf = Buffer.from(value);
      res.write(buf);
      tail = Buffer.concat([tail, buf]);
      if (tail.length > STREAM_TAIL_BYTES) tail = tail.subarray(tail.length - STREAM_TAIL_BYTES);
    }
  } catch (e) {
    // 中断不写脏帧，客户端会按截断处理
  } finally {
    if (!res.writableEnded) res.end();
  }
  return extractUsage(tail.toString('utf8'));
}

/** 上游 200 但响应体是业务码拒绝：登录失效→401，其它→502。 */
function businessRefusal(payload, account) {
  const code = loomy.codeOf(payload);
  if (!code || code === loomy.OK) return null;
  const said = loomy.messageOf(payload);
  if (loomy.AUTH_CODES.has(code)) {
    return { status: 401, type: 'authentication_error', message: loomy.lapsedText(account, said || `code=${code}`), expired: true };
  }
  return { status: 502, type: 'upstream_error', message: `Loomy 拒绝了请求：${said || '无错误说明'}（code=${code}）`, expired: false };
}

async function handleChat(req, res, rawBody) {
  if (!authorized(req)) {
    return sendError(
      res,
      401,
      '访问密钥不匹配：请在插件页复制「访问密钥」填进宿主提供商，或在设置里关闭访问校验',
    );
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch (e) {
    return sendError(res, 400, '请求体不是合法 JSON', 'invalid_request_error');
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    return sendError(res, 400, '请求体必须是 JSON 对象', 'invalid_request_error');
  }

  const requested = stripOwnerSuffix(payload.model);
  const entry = await resolveModelWithWarmup(requested);
  if (!entry) {
    const names = models
      .current()
      .entries.slice(0, 5)
      .map((m) => m.id)
      .join('、');
    const message = `模型 ${requested || '(空)'} 不在 Loomy 当前目录里（可能刚被下线或改名），请重新拉取模型列表并改选；可用：${names || '(空)'}`;
    logs.pushCall({ model: requested || '(空)', stream: payload.stream === true, status: 400, ms: 0, error: message });
    return sendError(res, 400, message, 'invalid_request_error');
  }
  if (entry.modelType === 'image') {
    return sendError(
      res,
      400,
      `${entry.id} 是图像模型，请走 /v1/images/generations（宿主用生图工具）`,
      'invalid_request_error',
    );
  }

  const streaming = payload.stream === true;
  let bodyText = prepareBody(payload, entry.id);

  const startedAt = Date.now();
  let usedUid = '';
  let switched = 0;
  let firstFrameAt = 0;
  const excluded = new Set();
  const abort = new AbortController();
  res.on('close', () => {
    if (!res.writableEnded) abort.abort();
  });

  const all = accounts.listAllCache();
  const usable = pickable(entry.id);
  if (!usable.length) {
    const serviceable = all.filter((a) => a.enabled !== false && a.valid !== 'invalid' && a.session);
    if (serviceable.length) {
      const now = Date.now();
      const until = Math.min(
        ...serviceable
          .map((a) => Math.max(Number(a.cooldownUntil) || 0, Number((a.modelCooldowns || {})[entry.id]) || 0))
          .filter((t) => t > now),
      );
      if (Number.isFinite(until) && until > 0) {
        const retryAfter = Math.max(1, Math.ceil((until - Date.now()) / 1000));
        return sendError(
          res,
          429,
          `Loomy 账号正在限流冷却，${formatWait(retryAfter)}后自动恢复`, 
          'rate_limit_exceeded',
          'rate_limit_exceeded',
          { 'Retry-After': String(retryAfter) },
        );
      }
      const reserved = serviceable.filter(reservedOff);
      if (reserved.length === serviceable.length) {
        return sendError(res, 402, reservedText(serviceable), 'insufficient_quota', 'insufficient_quota');
      }
    }
    let reason = '没有可用账号，请先在插件里登录 Loomy 账号';
    if (all.length > 0 && all.every((a) => a.enabled === false)) reason = '账号已停用，请在插件里重新启用';
    else if (all.length > 0 && all.every((a) => a.valid === 'invalid')) reason = '账号登录态已失效，请在插件页重新登录';
    return sendError(res, 401, `Loomy：${reason}`, 'authentication_error');
  }

  const maxSwitches = Math.min(usable.length - 1, MAX_SWITCHES);

  for (;;) {
    let account = pickAccount(excluded, entry.id);
    if (!account) break;
    const releaseAccount = await accountLock.acquire(account.uid);
    try {
      if (abort.signal.aborted) return;
      // 排队后从最新快照读取，拿到前一请求写入的 cooldown 状态
      account = accounts.listAllCache().find((a) => String(a.uid) === String(account.uid)) || account;
      usedUid = String(account.uid).slice(-4);
      if (!isPickable(account, Date.now(), entry.id)) {
        const until = Math.max(Number(account.cooldownUntil) || 0, Number((account.modelCooldowns || {})[entry.id]) || 0);
        if (until > Date.now()) {
          const retryAfter = Math.max(1, Math.ceil((until - Date.now()) / 1000));
          return sendError(res, 429, `Loomy 账号正在限流冷却，${formatWait(retryAfter)}后重试`, 'rate_limit_exceeded', 'rate_limit_exceeded', { 'Retry-After': String(retryAfter) });
        }
        excluded.add(String(account.uid));
        continue;
      }
      // 排队期间可能已有请求触发账号级冷却；检查后直接返回，不再碰上游
      if (Number(account.cooldownUntil) > Date.now()) {
        const retryAfter = Math.max(1, Math.ceil((Number(account.cooldownUntil) - Date.now()) / 1000));
        return sendError(res, 429, `Loomy 账号正在限流冷却，${formatWait(retryAfter)}后重试`, 'rate_limit_exceeded', 'rate_limit_exceeded', { 'Retry-After': String(retryAfter) });
      }

    const fail = (status, message, type, headers) => {
      if (switched < maxSwitches) {
        excluded.add(String(account.uid));
        switched += 1;
        accounts.log('info', `Loomy 账号 ···${String(account.uid).slice(-4)} 失败（${status}），换号重试 ${switched}/${maxSwitches}`);
        return true;
      }
      sendError(res, status, message, type, status, headers);
      logs.pushCall({
        model: entry.id,
        stream: streaming,
        status,
        ms: Date.now() - startedAt,
        account: String(account.uid).slice(-4),
        switches: switched,
        error: message,
      });
      return false;
    };

    let opened;
    try {
      opened = await openUpstream(account, bodyText, abort.signal, req.headers);
    } catch (e) {
      if (abort.signal.aborted) return;
      await cooldown(account.uid, NETWORK_COOLDOWN_MS);
      const stalled = (e && e.code) === 'first_byte_timeout';
      if (fail(502, stalled ? e.message : `连不上 Loomy 网关：${(e && e.message) || e}`, 'upstream_error')) continue;
      return;
    }

    if (!opened.upstream) {
      if (fail(502, opened.errorText || '上游没有响应', 'upstream_error')) continue;
      return;
    }

    const upstream = opened.upstream;

    if (upstream.status === 401 || upstream.status === 403) {
      const raw = opened.errorText != null ? opened.errorText : await upstream.text().catch(() => '');
      let parsed = null;
      try {
        parsed = JSON.parse(raw);
      } catch (e) {
        parsed = null;
      }
      const code = loomy.codeOf(parsed);
      if (loomy.AUTH_CODES.has(code)) {
        await accounts.update((list) => accounts.markInvalid(list, account.uid)).catch(() => {});
        if (fail(401, loomy.lapsedText(account, loomy.messageOf(parsed) || `code=${code}`), 'authentication_error')) continue;
        return;
      }
      // 不带登录失效码的 401/403：代理或网络拦截，账号保留有效
      if (fail(502, loomy.deniedText(upstream.status, loomy.messageOf(parsed) || raw), 'upstream_error')) continue;
      return;
    }

    if (upstream.status >= 400) {
      const raw = opened.errorText != null ? opened.errorText : await upstream.text().catch(() => '');
      // 请求体超上限：换号也是同一份 body 被同样拒，按本意报 413 直接返回
      const capped = bodyCapRefusal(upstream.status, raw, Buffer.byteLength(opened.bodyText || '', 'utf8'));
      if (capped) {
        accounts.log('warn', `Loomy 请求体 ${(capped.bytes / 1048576).toFixed(1)} MB 超上游 3 MB 上限（原 HTTP ${capped.vendorStatus}），已按 413 报给宿主`);
        logs.pushCall({
          model: entry.id,
          stream: streaming,
          status: 413,
          ms: Date.now() - startedAt,
          account: usedUid,
          switches: switched,
          error: capped.message,
        });
        return sendJson(
          res,
          413,
          { error: { message: capped.message, type: 'request_too_large', param: null, code: 413 } },
          { 'x-loomy-vendor-status': String(capped.vendorStatus), 'x-loomy-body-bytes': String(capped.bytes) },
        );
      }
      // 超长：只把中文文案换成宿主认得的英文，状态码不动
      if ([400, 413, 422].includes(upstream.status) && TOO_LONG_SAID.test(raw)) {
        return sendRaw(res, upstream.status, 'application/json; charset=utf-8', raw.replace(TOO_LONG_SAID, TOO_LONG_REWORDED));
      }
      if (upstream.status === 429) {
        const retryAfter = upstream.headers.get('retry-after');
        const cooldownMs = rateLimitCooldownMs(retryAfter);
        await cooldown(account.uid, cooldownMs);
        await modelCooldown(account.uid, entry.id, cooldownMs);
        const retrySeconds = Math.max(1, Math.ceil(cooldownMs / 1000));
        accounts.log('warn', `Loomy 账号 ···${usedUid} 收到 429，账号与模型冷却 ${retrySeconds}s：${raw.slice(0, 160)}`);
        if (fail(429, `Loomy 账号限流：${raw.slice(0, 240) || '上游未说明'}`, 'rate_limit_exceeded', { 'Retry-After': String(retrySeconds) })) continue;
        return;
      }
      if (upstream.status >= 500) {
        await cooldown(account.uid, NETWORK_COOLDOWN_MS);
        if (fail(502, `Loomy 上游返回 ${upstream.status}：${raw.slice(0, 4096) || '无错误说明'}`, 'upstream_error')) continue;
        return;
      }
      // 其余 4xx：参数错之类，换号也是同样的错，直接透传
      return sendRaw(res, upstream.status, 'application/json; charset=utf-8', raw || '{}');
    }

    // 2xx
    const contentType = upstream.headers.get('content-type') || '';
    const isStream = /event-stream/i.test(contentType);

    if (isStream) {
      firstFrameAt = firstFrameAt || Date.now();
      const usage = await pipeStream(upstream, res);
      accounts.log(
        'info',
        `chat ${entry.id} 流式 ···${usedUid} ${elapsedText(Date.now() - startedAt)}${usageNote(usage)}${switched ? ' 换号' + switched : ''}`,
      );
      logs.pushCall({
        model: entry.id,
        stream: true,
        status: 200,
        ms: Date.now() - startedAt,
        ttftMs: firstFrameAt ? firstFrameAt - startedAt : 0,
        account: usedUid,
        switches: switched,
        points: usage && usage.points_consumed,
        tokens: usage && usage.total_tokens,
        inputTokens: usage && usage.prompt_tokens,
        outputTokens: usage && usage.completion_tokens,
      });
      return;
    }

    // 非流式：可能整包是业务码拒绝（尤其 session 失效时上游回 200 + JSON）
    const raw = await upstream.text().catch(() => '');
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      parsed = null;
    }
    const refusal = parsed ? businessRefusal(parsed, account) : null;
    if (refusal) {
      if (refusal.expired) {
        await accounts.update((list) => accounts.markInvalid(list, account.uid)).catch(() => {});
      }
      if (fail(refusal.status, refusal.message, refusal.type)) continue;
      return;
    }
    accounts.log('info', `chat ${entry.id} 非流式 ···${usedUid} ${elapsedText(Date.now() - startedAt)}${usageNote(parsed && parsed.usage)}`);
    logs.pushCall({
      model: entry.id,
      stream: false,
      status: 200,
      ms: Date.now() - startedAt,
      account: usedUid,
      switches: switched,
      points: parsed && parsed.usage && parsed.usage.points_consumed,
      tokens: parsed && parsed.usage && parsed.usage.total_tokens,
      inputTokens: parsed && parsed.usage && parsed.usage.prompt_tokens,
      outputTokens: parsed && parsed.usage && parsed.usage.completion_tokens,
    });
    return sendRaw(res, 200, contentType || 'application/json; charset=utf-8', raw);
    } finally {
      releaseAccount();
    }
  }

  if (!res.writableEnded && !abort.signal.aborted) {
    const remaining = accounts.listAllCache().filter((a) => isPickable(a, Date.now(), entry.id));
    if (!remaining.length) {
      const cooling = accounts.listAllCache().filter((a) => a.enabled !== false && a.valid !== 'invalid' && a.session);
      if (cooling.length) {
        const times = cooling.flatMap((a) => [Number(a.cooldownUntil) || 0, Number((a.modelCooldowns || {})[entry.id]) || 0]).filter((t) => t > Date.now());
        const until = times.length ? Math.min(...times) : Date.now() + RATE_LIMIT_MIN_MS;
        const retryAfter = Math.max(1, Math.ceil((until - Date.now()) / 1000));
        return sendError(res, 429, `Loomy 账号正在限流冷却，${formatWait(retryAfter)}后恢复`, 'rate_limit_exceeded', 'rate_limit_exceeded', { 'Retry-After': String(retryAfter) });
      }
    }
    sendError(res, 502, 'Loomy：没有可用账号（全部尝试失败）', 'upstream_error');
  }
}

/** 目录刷新失败且无缓存时给个可用列表，避免宿主把模型全剔掉。 */

let catalogRefreshing = null;

/**
 * 用已登录账号刷一次实时目录；并发调用共用一次请求。
 * 失败返回 null（调用方保留缓存并标 stale），登录失效由上层处理。
 */
function refreshCatalog() {
  if (catalogRefreshing) return catalogRefreshing;
  const current = (async () => {
    let account = null;
    try {
      const list = await accounts.listAll();
      account = list.find((a) => a.enabled !== false && a.valid !== 'invalid' && a.session);
      if (!account) return null;
      const entries = await loomy.fetchCatalog(account.session);
      if (!entries) return null;
      models.setLive(entries);
      return entries;
    } catch (e) {
      if (e && e.signIn === 'expired' && account) {
        await accounts.update((all) => accounts.markInvalid(all, account.uid)).catch(() => {});
      }
      return null;
    } finally {
      if (catalogRefreshing === current) catalogRefreshing = null;
    }
  })();
  catalogRefreshing = current;
  return current;
}

async function catalogPayload() {
  const view = models.current();
  const info = models.liveInfo();
  const fresh = info && Date.now() - info.at < CATALOG_TTL_MS;
  if (!fresh) {
    const refreshed = await refreshCatalog();
    if (refreshed) return models.current();
    if (info) return models.staleView();
  }
  return view;
}

// ── 路由 ──────────────────────────────────────────────────────

function handleHealth(req, res) {
  sendJson(res, 200, {
    ok: true,
    running: isRunning(),
    port: listenPort,
  });
}

async function handleModels(req, res) {
  if (!authorized(req)) {
    return sendError(
      res,
      401,
      '访问密钥不匹配：请在插件页复制「访问密钥」填进宿主提供商，或在设置里关闭访问校验',
    );
  }
  const payload = await catalogPayload();
  sendJson(res, 200, {
    object: 'list',
    data: models.toOpenAI(payload.entries),
    as_of: payload.asOf,
    source: payload.source,
    stale: payload.stale === true,
  });
}

async function handleMe(req, res) {
  if (!authorized(req)) {
    return sendError(
      res,
      401,
      '访问密钥不匹配：请在插件页复制「访问密钥」填进宿主提供商，或在设置里关闭访问校验',
    );
  }
  const list = await accounts.listAll();
  sendJson(res, 200, {
    object: 'proxy.me',
    listenPort,
    listenHost,
    uptime: Math.floor(process.uptime()),
    catalog: models.liveInfo(),
    storageError: accounts.storageError() || undefined,
    accounts: list.map((a) => accounts.publicView(a)),
  });
}


const ROUTES = {
  'GET /health': handleHealth,
  'GET /v1/models': handleModels,
  'GET /v1/me': handleMe,
  'POST /v1/chat/completions': handleChat,
  'POST /v1/images/generations': handleImages,
  'POST /v1/images/edits': handleImageEdits,
};

async function dispatch(req, res) {
  const url = String(req.url || '/');
  const path = url.split('?')[0].replace(/\/+$/, '') || '/';
  const handler = ROUTES[`${req.method} ${path}`];
  if (!handler) return sendError(res, 404, `未知路由：${req.method} ${path}`, 'not_found');
  try {
    // 对话与生图要读原文（适配与鉴权都在原文上），GET 不读体
    const rawBody = req.method === 'POST' ? await readBody(req) : '';
    await handler(req, res, rawBody);
  } catch (e) {
    if (!res.writableEnded) {
      const status = e && e.code === 'BODY_TOO_LARGE' ? 413 : 502;
      sendError(res, status, (e && e.message) || '网关处理失败', 'upstream_error');
    }
  }
}

// ── 启停 ──────────────────────────────────────────────────────

function isRunning() {
  return !!(server && server.listening);
}

function port() {
  return listenPort;
}

function bindHost() {
  return listenHost;
}

function lanAddresses() {
  const out = [];
  const ifaces = os.networkInterfaces();
  for (const name of Object.keys(ifaces)) {
    for (const info of ifaces[name] || []) {
      if (info && info.family === 'IPv4' && !info.internal) {
        out.push({ name, address: info.address });
      }
    }
  }
  return out;
}

function start(port_, lan) {
  if (starting) return starting;
  const wantPort = Number(port_);
  if (!Number.isInteger(wantPort) || wantPort < 1 || wantPort > 65535) {
    return Promise.reject(new Error('端口必须在 1-65535 之间'));
  }
  if (isRunning()) {
    return Promise.resolve({ port: listenPort, host: listenHost, reused: true });
  }
  const host = lan ? '0.0.0.0' : '127.0.0.1';
  starting = new Promise((resolve, reject) => {
    const s = http.createServer((req, res) => {
      dispatch(req, res).catch(() => {
        if (!res.writableEnded) sendError(res, 500, '网关内部错误', 'internal_error');
      });
    });
    s.on('error', (e) => {
      starting = null;
      server = null;
      const err = new Error(
        e && e.code === 'EADDRINUSE'
          ? `端口 ${wantPort} 已被占用，换一个端口再启动`
          : `网关启动失败：${(e && e.message) || e}`,
      );
      err.code = e && e.code;
      reject(err);
    });
    s.listen(wantPort, host, () => {
      server = s;
      listenPort = s.address().port;
      listenHost = host;
      starting = null;
      resolve({ port: listenPort, host });
    });
  });
  return starting;
}

function stop() {
  if (!server) return Promise.resolve({ stopped: false });
  const s = server;
  server = null;
  listenPort = 0;
  return new Promise((resolve) => {
    s.close(() => resolve({ stopped: true }));
    // 长连接（SSE）不主动断会一直挂着 close 回调
    setTimeout(() => {
      try {
        s.closeAllConnections();
      } catch (e) {
        // Node < 18.2 无此方法，交给 GC
      }
      resolve({ stopped: true });
    }, 300).unref();
  });
}

// ── 生图 ──────────────────────────────────────────────────────

/**
 * 只保留上游客户端会发的字段：宿主会带上 `response_format=b64_json`、`quality`、
 * `background` 等 OpenAI 专用参数，Loomy 未必认。多带一个就可能 400。
 */
function slimImageBody(payload) {
  const body = {
    model: String(payload.model || ''),
    prompt: String(payload.prompt || ''),
  };
  const n = Number(payload.n);
  if (Number.isFinite(n) && n >= 1) body.n = Math.min(Math.round(n), 4);
  const size = String(payload.size || '').trim();
  if (size) body.size = size;
  return body;
}

async function handleImages(req, res, rawBody) {
  if (!authorized(req)) {
    return sendError(res, 401, '访问密钥不匹配：请在插件页复制「访问密钥」填进宿主提供商，或在设置里关闭访问校验');
  }
  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch (e) {
    return sendError(res, 400, '请求体不是合法 JSON', 'invalid_request_error');
  }
  const model = String(payload.model || '').trim();
  const imageEntry = await resolveModelWithWarmup(model);
  if (!imageEntry) {
    const names = models
      .current()
      .entries.filter((m) => m.modelType === 'image')
      .map((m) => m.id)
      .join(' / ');
    const message = `模型 ${model} 不在 Loomy 当前目录里（可能刚被下线或改名），请重新拉取模型列表并改选；可用图像模型：${names || '(空)'}`;
    logs.pushCall({ model, stream: false, status: 400, ms: 0, error: message });
    return sendError(res, 400, message, 'invalid_request_error');
  }
  const candidates = accounts.listAllCache().filter((a) => a.session && a.enabled !== false && a.valid !== 'invalid');
  let account = pickAccount(new Set(), model, true);
  if (!account || !account.session) {
    const reservedCandidates = candidates.filter(reservedOff);
    if (candidates.length && reservedCandidates.length === candidates.length) {
      return sendError(res, 402, reservedText(candidates), 'insufficient_quota', 'insufficient_quota');
    }
    if (candidates.length) {
      const times = candidates.flatMap((a) => [
        Number(a.cooldownUntil) || 0,
        Number((a.modelCooldowns || {})[model]) || 0,
      ]).filter((t) => t > Date.now());
      const until = times.length ? Math.min(...times) : Date.now() + 60_000;
      const retryAfter = Math.max(1, Math.ceil((until - Date.now()) / 1000));
      return sendError(res, 429, `Loomy 账号正在限流冷却，${formatWait(retryAfter)}后再生图`, 'rate_limit_exceeded', 'rate_limit_exceeded', { 'Retry-After': String(retryAfter) });
    }
    return sendError(res, 401, 'Loomy：没有可用的登录态，请在插件页登录', 'authentication_error');
  }

  const imageExcluded = new Set();
  const maxImageSwitches = Math.min(candidates.length - 1, MAX_SWITCHES);
  for (let attempt = 0; attempt <= maxImageSwitches; attempt++) {
  if (attempt > 0) {
    account = pickAccount(imageExcluded, model, true);
    if (!account) break;
  }
  const releaseAccount = await accountLock.acquire(account.uid);
  const imageAbort = new AbortController();
  const imageBudgetMs = config.firstByteTimeoutMs();
  let imageTimedOut = false;
  let imageClientGone = false;
  const imageTimer = imageBudgetMs > 0
    ? setTimeout(() => {
        imageTimedOut = true;
        imageAbort.abort();
      }, imageBudgetMs)
    : null;
  res.on('close', () => {
    if (!res.writableEnded) {
      imageClientGone = true;
      imageAbort.abort();
    }
  });
  try {
  const latest = accounts.listAllCache().find((a) => String(a.uid) === String(account.uid)) || account;
  if (latest.enabled === false || latest.valid === 'invalid' || !latest.session) {
    return sendError(res, 401, 'Loomy 账号当前不可用，请检查账号状态', 'authentication_error');
  }
  account = latest;
  if (Number(latest.cooldownUntil) > Date.now()) {
    const retryAfter = Math.max(1, Math.ceil((Number(latest.cooldownUntil) - Date.now()) / 1000));
    return sendError(res, 429, `Loomy 账号正在限流冷却，${formatWait(retryAfter)}后重试`, 'rate_limit_exceeded', 'rate_limit_exceeded', { 'Retry-After': String(retryAfter) });
  }
  const startedAt = Date.now();
  let upstream;
  try {
    upstream = await fetch(`${loomy.modelBase()}/images/generations`, {
      method: 'POST',
      headers: Object.assign(
        {
          'Content-Type': 'application/json;charset=utf-8',
          Accept: 'application/json',
          token: account.session,
          Authorization: `Bearer ${account.session}`,
        },
        loomy.clientHeaders(account, { kernel: false, purpose: 'image_generate' }),
      ),
      body: JSON.stringify(slimImageBody(payload)),
      signal: imageAbort.signal,
    });
  } catch (e) {
    if (res.destroyed || imageClientGone) return;
    await cooldown(account.uid, NETWORK_COOLDOWN_MS);
    imageExcluded.add(String(account.uid));
    if (attempt < maxImageSwitches) continue;
    return sendError(
      res,
      502,
      imageTimedOut
        ? `Loomy 上游 ${Math.round(imageBudgetMs / 1000)}s 内未返回响应`
        : `连不上 Loomy 网关：${(e && e.message) || e}`,
      'upstream_error',
    );
  }

  if (upstream.status === 401 || upstream.status === 403) {
    const raw = await upstream.text().catch(() => '');
    let parsed = null;
    try {
      parsed = JSON.parse(raw);
    } catch (e) {
      parsed = null;
    }
    const code = loomy.codeOf(parsed);
    if (loomy.AUTH_CODES.has(code)) {
      await accounts.update((list) => accounts.markInvalid(list, account.uid)).catch(() => {});
      imageExcluded.add(String(account.uid));
      if (attempt < maxImageSwitches) continue;
      return sendError(res, 401, loomy.lapsedText(account, loomy.messageOf(parsed) || `code=${code}`), 'authentication_error');
    }
    return sendError(res, 502, loomy.deniedText(upstream.status, loomy.messageOf(parsed) || raw), 'upstream_error');
  }

  if (!upstream.ok) {
    const raw = await upstream.text().catch(() => '');
    if (upstream.status === 429) {
      const cooldownMs = rateLimitCooldownMs(upstream.headers.get('retry-after'));
      await cooldown(account.uid, cooldownMs);
      await modelCooldown(account.uid, model, cooldownMs);
      const retryAfter = Math.max(1, Math.ceil(cooldownMs / 1000));
      accounts.log('warn', `Loomy 生图账号 ···${String(account.uid).slice(-4)} 收到 429，冷却 ${retryAfter}s：${raw.slice(0, 160)}`);
      imageExcluded.add(String(account.uid));
      if (attempt < maxImageSwitches) continue;
      return sendError(res, 429, `Loomy 生图账号限流：${raw.slice(0, 240) || '上游未说明'}`, 'rate_limit_exceeded', 'rate_limit_exceeded', { 'Retry-After': String(retryAfter) });
    }
    if (upstream.status >= 500) {
      await cooldown(account.uid, NETWORK_COOLDOWN_MS);
      imageExcluded.add(String(account.uid));
      if (attempt < maxImageSwitches) continue;
    }
    return sendError(res, upstream.status, `Loomy 生图返回 ${upstream.status}：${raw.slice(0, 4096) || '无错误说明'}`, 'upstream_error');
  }

  // 上游 200 + 业务码拒绝同样要当成错误；正常响应原样透传，宿主会自己下载 data[].url
  const text = await upstream.text();
  let parsed = null;
  try {
    parsed = JSON.parse(text);
  } catch (e) {
    parsed = null;
  }
  const refusal = parsed ? businessRefusal(parsed, account) : null;
  if (refusal) {
    if (refusal.expired) {
      await accounts.update((list) => accounts.markInvalid(list, account.uid)).catch(() => {});
      imageExcluded.add(String(account.uid));
      if (attempt < maxImageSwitches) continue;
    }
    return sendError(res, refusal.status, refusal.message, refusal.type);
  }
  accounts.log('info', `生图 ${model} ···${String(account.uid).slice(-4)} ${elapsedText(Date.now() - startedAt)}${usageNote({ points_consumed: parsed && parsed.points_consumed })}`);
  logs.pushCall({
    model,
    type: 'image',
    status: 200,
    ms: Date.now() - startedAt,
    account: String(account.uid).slice(-4),
    points: parsed && parsed.points_consumed,
  });
  return sendRaw(res, 200, 'application/json; charset=utf-8', text);
  } finally {
    clearTimeout(imageTimer);
    releaseAccount();
  }
  }
  return sendError(res, 502, 'Loomy 生图：没有可用账号（全部尝试失败）', 'upstream_error');
}

/** 改图未实测，固定说明而不是假装支持。 */
async function handleImageEdits(req, res) {
  if (!authorized(req)) {
    return sendError(res, 401, '访问密钥不匹配：请在插件页复制「访问密钥」填进宿主提供商，或在设置里关闭访问校验');
  }
  return sendError(res, 404, '本插件只转发文生图（/v1/images/generations）；改图未实测，不支持。', 'not_found');
}

module.exports = {
  MAX_BODY_BYTES,
  BODY_CAP,
  bodyCapRefusal,
  presentedKey,
  authorized,
  sendJson,
  sendError,
  readBody,
  refreshCatalog,
  catalogPayload,
  handleChat,
  handleImages,
  handleImageEdits,
  isRunning,
  port,
  bindHost,
  lanAddresses,
  start,
  stop,
};