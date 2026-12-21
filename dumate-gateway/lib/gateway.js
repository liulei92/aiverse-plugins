'use strict';

/**
 * 本地 OpenAI 兼容网关。
 *
 *   GET  /health               健康检查
 *   GET  /v1/models            内置 22 模型清单（带 context_length / max_output_tokens / 能力标记）
 *   GET  /v1/me                账号与积分概览
 *   POST /v1/chat/completions  对话（流式/非流式），账号池调度 + failover
 *
 * 模型 ID 直接用原始 id（单供应商，不加 `@昵称` 后缀）；带后缀的请求会剥掉后缀再匹配。
 */

const http = require('http');
const os = require('os');
const config = require('./config');
const accounts = require('./accounts');
const dumate = require('./dumate');
const sse = require('./sse');
const calllog = require('./logs');
const accountLock = require('./account-lock');
const modelPermissions = require('./model-permissions');
const { MODELS, AS_OF, upstreamIdOf, displayNameOf } = require('./models');

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const MAX_SWITCHES = 2;
// 5xx / 网络错误只冷却一小段：既不让同一账号被连续打爆，也不至于永久停用
const NETWORK_COOLDOWN_MS = 60 * 1000;
// 429 冷却硬边界：上游给的时间可能超出设置页范围，仍钳在 1–1440 分钟
const RATE_LIMIT_MIN_MS = 60 * 1000;
const RATE_LIMIT_MAX_MS = 1440 * 60 * 1000;

let server = null;
let listenPort = 0;
let listenHost = '127.0.0.1';
let starting = null;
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
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Access-Control-Allow-Origin': '*',
  }, headers || {}));
  res.end(body);
}

function sendError(res, status, message, type, code, headers) {
  sendJson(res, status, {
    error: { message: String(message || '请求失败'), type: type || 'proxy_error', code: code === undefined ? null : code },
  }, headers);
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

// ── 账号调度 ──────────────────────────────────────────────────

function isPickable(account, now, model) {
  if (!account) return false;
  if (account.enabled === false) return false;
  if (account.valid === 'invalid') return false;
  if (account.networkCooldownUntil && account.networkCooldownUntil > now) return false;
  const cooldowns = account.modelCooldowns && typeof account.modelCooldowns === 'object' ? account.modelCooldowns : {};
  const modelCooldownUntil = model && Object.prototype.hasOwnProperty.call(cooldowns, model) ? Number(cooldowns[model]) : 0;
  if (modelCooldownUntil > now) return false;
  if (model && !modelPermissions.allows(account.uid, model)) return false;
  return Array.isArray(account.cookies) && account.cookies.length > 0;
}

function pickable(model) {
  const now = Date.now();
  return accounts.listAll().filter((a) => isPickable(a, now, model));
}

/** 策略：credit 积分最高优先 / roundrobin 轮转 / order 按添加顺序。 */
function pickAccount(excluded, model) {
  const list = pickable(model).filter((a) => !excluded.has(a.uid));
  if (list.length === 0) return null;
  const strategy = config.strategy();
  if (strategy === 'credit') {
    return list.slice().sort((a, b) => (Number(b.credit) || 0) - (Number(a.credit) || 0))[0];
  }
  if (strategy === 'roundrobin') {
    roundRobinCursor = (roundRobinCursor + 1) % list.length;
    return list[roundRobinCursor];
  }
  return list[0];
}

/** 账号池里最早的冷却解除时间（毫秒）；没有冷却返回 0。 */
function nextCooldownAt(list, model) {
  const now = Date.now();
  let earliest = 0;
  for (const a of list) {
    const cooldowns = a.modelCooldowns && typeof a.modelCooldowns === 'object' ? a.modelCooldowns : {};
    const modelUntil =
      model && Object.prototype.hasOwnProperty.call(cooldowns, model) ? Number(cooldowns[model]) || 0 : 0;
    const until = Math.max(modelUntil, Number(a.networkCooldownUntil) || 0);
    if (until > now && (!earliest || until < earliest)) earliest = until;
  }
  return earliest;
}

/** 429 冷却时长：优先用上游给的（guard-retry-after-ms），钳在 1–1440 分钟；没给才用配置值。 */
function rateLimitCooldownMs(result) {
  const fromUpstream = Number(result && result.retryAfterMs) || 0;
  if (fromUpstream > 0) return Math.min(RATE_LIMIT_MAX_MS, Math.max(RATE_LIMIT_MIN_MS, fromUpstream));
  return config.rateLimitCooldownMinutes() * 60 * 1000;
}

function formatWait(seconds) {
  return seconds >= 120 ? `约 ${Math.round(seconds / 60)} 分钟` : `约 ${seconds} 秒`;
}

async function cooldown(uid, ms) {
  await accounts.update((list) => {
    const target = accounts.find(list, uid);
    if (target) target.networkCooldownUntil = Date.now() + ms;
  });
}

async function modelCooldown(uid, model, ms) {
  await accounts.update((list) => {
    const target = accounts.find(list, uid);
    if (!target) return;
  if (model.length > 128) return;
  if (!target.modelCooldowns || typeof target.modelCooldowns !== 'object' || Array.isArray(target.modelCooldowns)) target.modelCooldowns = {};
  const now = Date.now();
  for (const [key, until] of Object.entries(target.modelCooldowns)) {
    if (!Number.isFinite(Number(until)) || Number(until) <= now) delete target.modelCooldowns[key];
  }
  if (!Object.prototype.hasOwnProperty.call(target.modelCooldowns, model) && Object.keys(target.modelCooldowns).length >= 64) {
    const oldest = Object.entries(target.modelCooldowns).sort((a, b) => Number(a[1]) - Number(b[1]))[0];
    if (oldest) delete target.modelCooldowns[oldest[0]];
  }
  Object.defineProperty(target.modelCooldowns, model, {
    value: now + ms,
    writable: true,
    enumerable: true,
    configurable: true,
  });
  });
}

async function markInvalid(uid) {
  await accounts.update((list) => {
    const target = accounts.find(list, uid);
    if (!target) return;
    target.valid = 'invalid';
    target.checkedAt = Date.now();
    target.invalidAt = Date.now();
  });
}

// ── 路由：模型清单 ────────────────────────────────────────────

function modelPayload() {
  const visible = modelPermissions.visibleModels(MODELS, accounts.listAll());
  return visible.map((m) => ({
    // id 用暴露名：宿主拿它去 models.dev 目录匹配上下文/能力；真实上游 id 放 internal_id。
    id: m.name || m.id,
    object: 'model',
    created: 0,
    owned_by: 'DuMate',
    name: m.name || m.id,
    internal_id: m.id,
    context_length: m.context,
    context_window: m.context,
    max_context_tokens: m.context,
    max_output_tokens: m.output,
    tool_call: m.toolCall,
    supports_tools: m.toolCall,
    supports_vision: m.vision,
    supports_reasoning: m.reasoning,
    member_only: m.memberOnly === true,
    capabilities: { tools: m.toolCall, vision: m.vision, reasoning: m.reasoning, member_only: m.memberOnly === true },
  }));
}

function handleModels(req, res) {
  if (!authorized(req)) return sendError(res, 401, '访问密钥不匹配：请在插件页复制「访问密钥」填进宿主提供商，或在设置里关闭访问校验');
  sendJson(res, 200, { object: 'list', data: modelPayload(), as_of: AS_OF });
}

function handleMe(req, res) {
  if (!authorized(req)) return sendError(res, 401, '访问密钥不匹配：请在插件页复制「访问密钥」填进宿主提供商，或在设置里关闭访问校验');
  const list = accounts.listAll();
  sendJson(res, 200, {
    object: 'proxy.me',
    accounts: list.map((a) => accounts.publicView(a)),
    listenPort,
    uptime: Math.floor(process.uptime()),
  });
}

// ── 路由：对话 ────────────────────────────────────────────────

function switchableStatus(status) {
  const s = Number(status);
  if (!s) return true;
  return s === 401 || s === 403 || s === 429 || s >= 500;
}

function stripOwnerSuffix(raw) {
  const text = String(raw || '');
  const at = text.lastIndexOf('@');
  return at > 0 ? text.slice(0, at) : text;
}

async function handleChat(req, res, rawBody) {
  // 调用日志：请求级统计，收尾时一次性写进内存环。
  // 注册在鉴权、解析与 404 判断之前，所以「key 不对」「无账号」「坏请求」都会留一条。
  let switched = 0;
  const upstreamErrors = [];
  const requestStartedAt = Date.now();
  let firstFrameAt = 0;
  let usedAccount = '';
  let translatorRef = null;
  let aggregatorRef = null;
  let logged = false;
  let logModel = '';
  let logStream = false;
  let lastError = null;
  const logCall = (overrideStatus) => {
    if (logged) return;
    logged = true;
    const tokens = aggregatorRef ? aggregatorRef.usage() : (translatorRef ? translatorRef.usage() : null);
    calllog.push({
      model: logModel,
      stream: logStream,
      status: overrideStatus || res.statusCode,
      ms: Date.now() - requestStartedAt,
      ttftMs: firstFrameAt ? firstFrameAt - requestStartedAt : 0,
      switches: switched,
      account: usedAccount,
      upstreamErrors,
      // 非 2xx 才写脱敏摘要（errorText 是上游原文，不落盘、不回宿主）
      ...(lastError
        ? { error: String(lastError.upstreamError || lastError.message || '').slice(0, 240) }
        : {}),
      // null = 上游没给 usage（不伪造成 0）
      inputTokens: tokens ? (tokens.prompt_tokens || 0) : null,
      outputTokens: tokens ? (tokens.completion_tokens || 0) : null,
    });
  };
  res.on('error', () => {});
  res.on('finish', () => logCall());
  // res.end() 会立刻置 writableEnded；连接在 finish 前断掉时只有 close，故用 writableFinished 判断
  res.on('close', () => logCall(res.writableFinished ? undefined : 499));

  if (!authorized(req)) {
    return sendError(res, 401, '访问密钥不匹配：请在插件页复制「访问密钥」填进宿主提供商，或在设置里关闭访问校验');
  }

  let payload;
  try {
    payload = JSON.parse(rawBody);
  } catch (e) {
    logCall(400);
    return sendError(res, 400, '请求体不是合法 JSON', 'invalid_request_error');
  }
  if (!payload || typeof payload !== 'object') {
    logCall(400);
    return sendError(res, 400, '请求体不是 JSON 对象', 'invalid_request_error');
  }

  const requested = stripOwnerSuffix(payload.model);
  // 发上游用真实 id；回给客户端与日志用暴露名（宿主目录认后者）
  const model = upstreamIdOf(requested);
  const visibleModel = displayNameOf(model);
  const streaming = payload.stream === true;
  logModel = visibleModel;
  logStream = streaming;
  const bodyText = dumate.prepareChatBody(Object.assign({}, payload, { model }));

  const all = accounts.listAll();
  const usable = pickable(model);
  if (usable.length === 0) {
    const hasCookies = (a) => Array.isArray(a.cookies) && a.cookies.length > 0;
    // 有能用的账号但都在冷却：回 429 + Retry-After 让宿主退避；
    // 404 会被宿主当成「模型不存在」而从列表里剔掉，语义错。
    const serviceable = all.filter((a) => a.enabled !== false && a.valid !== 'invalid' && hasCookies(a));
    if (serviceable.length > 0) {
      if (serviceable.every((a) => modelPermissions.hasData(a.uid) && !modelPermissions.allows(a.uid, model))) {
        return sendError(
          res,
          403,
          '当前账号没有该模型权限（model_access_denied），非会员账号可能不可用；请换用其他模型或登录会员账号',
          'permission_error',
          403,
        );
      }
      const until = nextCooldownAt(serviceable, model);
      if (until > 0) {
        const retryAfter = Math.max(1, Math.ceil((until - Date.now()) / 1000));
        return sendError(
          res,
          429,
          `DuMate：该模型正在限流冷却，${formatWait(retryAfter)}后自动恢复；其他模型不受影响`,
          'rate_limit_exceeded',
          'rate_limit_exceeded',
          { 'Retry-After': String(retryAfter) },
        );
      }
    }
    let reason = '没有可用账号，请先在插件里登录百度账号';
    if (all.length > 0 && all.every((a) => a.enabled === false)) reason = '账号已停用，请在插件里重新启用';
    else if (all.length > 0 && all.every((a) => a.valid === 'invalid')) reason = '账号已失效，请在插件里重新登录';
    else if (all.length > 0) reason = '账号缺少可用 Cookie，请在插件里重新登录';
    return sendError(res, 404, `DuMate：${reason}`, 'model_not_found');
  }

  const maxSwitches = Math.min(usable.length - 1, MAX_SWITCHES);
  const excluded = new Set();


  let clientAborted = false;
  const abortController = typeof AbortController === 'function' ? new AbortController() : null;
  res.on('close', () => {
    if (!res.writableEnded) {
      clientAborted = true;
      if (abortController) abortController.abort();
    }
  });

  for (;;) {
    const account = pickAccount(excluded, model);
    if (!account) break;
    usedAccount = String(account.uid).slice(-4);

    let headersSent = false;
    const aggregator = streaming ? null : sse.createAggregator(visibleModel);
    const translator = sse.createTranslator({ model: visibleModel });
    aggregatorRef = aggregator;
    translatorRef = translator;
    let emittedFrames = 0;

    const emit = (frames) => {
      if (clientAborted || res.destroyed) return;
      if (aggregator) {
        aggregator.push(frames);
        return;
      }
      for (const frame of frames) {
        // [DONE] 统一在收尾处补发：零帧时不能因为一个 [DONE] 就把响应头写出去
        if (frame === '[DONE]') continue;
        if (!headersSent) {
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'Access-Control-Allow-Origin': '*',
          });
          headersSent = true;
        }
        if (!firstFrameAt) firstFrameAt = Date.now();
        emittedFrames += 1;
        res.write(`data: ${frame}\n\n`);
      }
    };

    let releaseAccount = null;
    try {
      releaseAccount = await accountLock.acquire(account.uid, {
        signal: abortController && abortController.signal,
        timeoutMs: 30000,
      });
      const current = accounts.find(accounts.listAll(), account.uid);
      if (!isPickable(current, Date.now(), model)) {
        excluded.add(account.uid);
        continue;
      }
      const result = await dumate.openChat(
        current.cookies,
        bodyText,
        (line) => emit(translator.translate(line)),
        { signal: abortController && abortController.signal, accountId: account.uid },
      );
      if (clientAborted) return;

      if (result.usageFellBack) {
        accounts.log('info', '上游不认 stream_options，已关闭 usage 透传；用量与速度统计会缺失');
      }
      if (result.status === 429) {
        upstreamErrors.push({
          account: String(account.uid).slice(-4),
          status: 429,
          message: result.upstreamError || '',
          retryAfter: result.retryAfter || '',
          requestId: result.upstreamRequestId || '',
        });
      }

      if (result.status === 401) {
        // token 重取后仍 401：凭证已死，标失效再换号
        await markInvalid(account.uid);
        lastError = { status: 401, message: 'DuMate 登录态已失效，请在插件里重新登录' };
        if (!headersSent && switched < maxSwitches) {
          excluded.add(account.uid);
          switched += 1;
          accounts.log('info', `账号 ${String(account.uid).slice(-4)} 登录失效，换号重试 ${switched}/${maxSwitches}`);
          continue;
        }
        return sendError(res, lastError.status, lastError.message, 'authentication_error');
      }

      if (result.status < 200 || result.status >= 300) {
        const denied =
          result.status === 403 &&
          /model_access_denied/i.test(String(result.upstreamError || result.errorText || ''));
        lastError = {
          status: result.status,
          // 优先脱敏摘要：errorText 是上游原文，可能带请求 ID 与凭据片段
          upstreamError: result.upstreamError || '',
          message: denied
            ? '当前账号没有该模型权限（403 model_access_denied），非会员账号可能不可用；请换用其他模型或登录会员账号'
            : result.upstreamError || result.errorText || `DuMate 返回 HTTP ${result.status}`,
        };
        if (denied) modelPermissions.dropModel(account.uid, model);
        // 冷却与能不能换号无关：单账号也要避免立刻被再次选中
        if (result.status === 429) await modelCooldown(account.uid, model, rateLimitCooldownMs(result));
        else if (result.status >= 500) await cooldown(account.uid, NETWORK_COOLDOWN_MS);
        if (!headersSent && switchableStatus(result.status) && switched < maxSwitches) {
          excluded.add(account.uid);
          switched += 1;
          accounts.log('info', `DuMate HTTP ${result.status}，换号重试 ${switched}/${maxSwitches}`);
          continue;
        }
        return sendError(res, lastError.status, lastError.message, 'upstream_error', lastError.status);
      }

      if (aggregator) {
        const upstreamError = aggregator.error();
        if (upstreamError) {
          return sendError(res, 502, upstreamError.message, 'upstream_error', upstreamError.code);
        }
        if (!aggregator.complete()) {
          return sendError(res, 502, '上游流被截断（未收到结束标记）', 'upstream_error');
        }
        if (aggregator.isEmpty()) {
          return sendError(res, 502, '上游返回了空内容', 'upstream_error');
        }
        return sendJson(res, 200, aggregator.result());
      }

      // 流式：一帧正文都没出来就是失败，不能伪装成 200 + [DONE]
      if (!headersSent && emittedFrames === 0) {
        return sendError(res, 502, '上游没有返回任何内容', 'upstream_error');
      }

      if (!headersSent) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*',
        });
      }
      // 上游在流里回 error：HTTP 状态仍是 200，但日志按失败记，别让页面显示成成功
      if (translator.error()) logCall(502);
      // 收尾统一补一次 [DONE]：上游发完 finish_reason 就断连接、或不发 [DONE] 时都能收尾
      if (!res.destroyed) res.write('data: [DONE]\n\n');
      res.end();
      return;
    } catch (e) {
      if (e && e.code === 'ACCOUNT_QUEUE_TIMEOUT') {
        lastError = { status: 429, message: '该账号仍在处理上一条请求，请稍后重试' };
        excluded.add(account.uid);
        if (switched < maxSwitches && pickAccount(excluded, model)) {
          switched += 1;
          continue;
        }
        return sendError(res, 429, lastError.message, 'rate_limit_exceeded', 'account_busy', { 'Retry-After': '1' });
      }
      const aborted = e && (e.name === 'AbortError' || /aborted/i.test(String(e.message || '')));
      if (aborted) {
        if (!headersSent) sendError(res, 499, '请求已取消', 'client_closed');
        else {
          try {
            res.end();
          } catch (e2) {
            // 连接已断
          }
        }
        return;
      }
      accounts.log('error', `对话失败：${e.message}`);
      lastError = { status: 502, message: e.message || '上游请求失败' };
      // 网络类失败给 60s 冷却：credit 策略下否则下次请求又会稳定选到同一账号
      await cooldown(account.uid, NETWORK_COOLDOWN_MS);
      if (!headersSent && switched < maxSwitches) {
        excluded.add(account.uid);
        switched += 1;
        accounts.log('info', `网络错误，换号重试 ${switched}/${maxSwitches}`);
        continue;
      }
      if (!headersSent) return sendError(res, 502, lastError.message, 'upstream_error');
      logCall(502);
      // 已吐过头：补一个错误帧 + 终止标记，让宿主能报出原因，而不是看到半截断流
      try {
        if (res.destroyed) return;
        res.write(`data: ${sse.errorFrame(lastError.message)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      } catch (e2) {
        // 连接已断
      }
      return;
    } finally {
      if (releaseAccount) releaseAccount();
    }
  }

  if (lastError) {
    if (lastError.status === 429) return sendError(res, 429, lastError.message, 'rate_limit_exceeded', 'rate_limit_exceeded', { 'Retry-After': '1' });
    return sendError(res, lastError.status, lastError.message, 'upstream_error', lastError.status);
  }
  const currentAccounts = accounts.listAll();
  const serviceable = currentAccounts.filter((item) =>
    item.enabled !== false && item.valid !== 'invalid' && Array.isArray(item.cookies) && item.cookies.length > 0,
  );
  const until = nextCooldownAt(serviceable, model);
  if (serviceable.length && until > Date.now()) {
    const retryAfter = Math.max(1, Math.ceil((until - Date.now()) / 1000));
    return sendError(res, 429, `DuMate：该模型正在限流冷却，${formatWait(retryAfter)}后自动恢复；其他模型不受影响`,
      'rate_limit_exceeded', 'rate_limit_exceeded', { 'Retry-After': String(retryAfter) });
  }
  return sendError(res, 404, '没有可用账号', 'model_not_found');
}

// ── 服务生命周期 ──────────────────────────────────────────────

function createHandler() {
  return async (req, res) => {
    if (req.method === 'OPTIONS') {
      res.writeHead(204, {
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Authorization, Content-Type, x-api-key',
      });
      res.end();
      return;
    }

    const url = String(req.url || '/').split('?')[0];
    try {
      if (req.method === 'GET' && (url === '/health' || url === '/')) {
        return sendJson(res, 200, {
          ok: true,
          service: 'dumate-gateway',
          version: require('../plugin.json').version,
          accounts: accounts.listAll().length,
          usable: pickable().length,
        });
      }
      if (req.method === 'GET' && url === '/v1/models') return handleModels(req, res);
      if (req.method === 'GET' && url === '/v1/me') return handleMe(req, res);
      if (req.method === 'POST' && url === '/v1/chat/completions') {
        let body;
        try {
          body = await readBody(req);
        } catch (e) {
          const status = e.code === 'BODY_TOO_LARGE' ? 413 : e.code === 'REQUEST_ABORTED' ? 499 : 400;
          calllog.push({ model: '', stream: false, status, ms: 0, ttftMs: 0, switches: 0, account: '', inputTokens: null, outputTokens: null });
          if (status === 413) return sendError(res, 413, '请求体过大', 'invalid_request_error');
          return sendError(res, status, e.message || '请求读取失败', 'invalid_request_error');
        }
        return handleChat(req, res, body);
      }
      return sendError(res, 404, `未知路由 ${req.method} ${url}`, 'not_found');
    } catch (e) {
      accounts.log('error', `处理 ${url} 失败：${e.message}`);
      if (!res.headersSent) sendError(res, 500, e.message || '内部错误');
    }
  };
}

/**
 * 本机可供局域网访问的 IPv4，只用于页面展示与复制，不参与监听。
 * 排序：wlan > 有线 > 热点 > 其他 > 蜂窝（rmnet 走移动网络，别家设备连不上）。
 */
function lanAddresses() {
  const out = [];
  let ifaces = {};
  try {
    ifaces = os.networkInterfaces();
  } catch (e) {
    return out;
  }
  for (const name of Object.keys(ifaces)) {
    for (const item of ifaces[name] || []) {
      if (!item || item.family !== 'IPv4' || item.internal) continue;
      if (/^169\.254\./.test(item.address)) continue;
      // 198.18/15 是基准测试网段（VPN/tun 常用），100.64/10 是运营商 CGNAT，都不是局域网可用地址
      if (/^198\.(18|19)\./.test(item.address)) continue;
      if (/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(item.address)) continue;
      if (/^0\.0\.0\.0$/.test(item.address)) continue;
      out.push({ iface: name, address: item.address });
    }
  }
  const rank = (name) => {
    if (/^wlan/i.test(name)) return 0;
    if (/^(eth|en)/i.test(name)) return 1;
    if (/^(ap|swlan|softap|wifi)/i.test(name)) return 2;
    if (/^(rmnet|pdp|ccwifi|ccmni|wwan)/i.test(name)) return 9;
    return 5;
  };
  return out.sort((a, b) => rank(a.iface) - rank(b.iface));
}

/** 当前监听地址：0.0.0.0 表示局域网模式，未启动时回落回环。 */
function bindHost() {
  return listenHost;
}

/**
 * 启动网关。
 *
 * 并发去重：自动启动 / 钩子 / tools.start 可能同时调到，共用同一个 starting Promise；
 * EADDRINUSE 做一次 500ms 重试（stop 强关连接后端口可能还没完全释放）。
 */
function start(port, lan) {
  if (server) return Promise.resolve({ port: listenPort, host: listenHost, already: true });
  if (starting) return starting;

  const p = Number(port) || config.DEFAULTS.port;
  const host = lan ? '0.0.0.0' : '127.0.0.1';
  const run = () =>
    new Promise((resolve, reject) => {
      const instance = http.createServer(createHandler());
      instance.on('error', (e) => {
        server = null;
        listenPort = 0;
        reject(e);
      });
      instance.listen(p, host, () => {
        server = instance;
        listenPort = p;
        listenHost = host;
        const first = lan ? lanAddresses()[0] : null;
        accounts.log(
          'info',
          lan
            ? `网关已启动：监听 0.0.0.0:${p}，局域网入口 ${first ? `http://${first.address}:${p}/v1` : '未检测到本机 IP'}`
            : `网关已启动：http://127.0.0.1:${p}/v1`,
        );
        resolve({ port: p, host });
        modelPermissions.refreshIfNeeded(accounts.listAll()).catch(() => {});
      });
    });

  starting = run()
    .catch((e) => {
      if (e.code !== 'EADDRINUSE') throw e;
      return new Promise((resolve) => setTimeout(resolve, 500))
        .then(run)
        .catch((e2) => {
          throw new Error(
            e2.code === 'EADDRINUSE'
              ? `端口 ${p} 已被占用，可换 ${p + 1}～${p + 10} 之间的空闲端口重试`
              : e2.message,
          );
        });
    })
    .finally(() => {
      starting = null;
    });
  return starting;
}

function closeServer() {
  return new Promise((resolve) => {
    if (!server) return resolve({ stopped: false });
    const instance = server;
    server = null;
    listenPort = 0;
    listenHost = '127.0.0.1';
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      resolve({ stopped: true });
    };
    try {
      instance.closeAllConnections && instance.closeAllConnections();
    } catch (e) {
      // 旧 node 没有该方法，靠 close 回调兜底
    }
    instance.close(finish);
    setTimeout(finish, 2000);
  });
}

function stop() {
  return new Promise((resolve) => {
    if (starting) {
      starting.then(
        () => resolve(closeServer()),
        () => resolve({ stopped: false }),
      );
      return;
    }
    resolve(closeServer());
  });
}

function isRunning() {
  return server !== null;
}

function port() {
  return listenPort;
}

module.exports = {
  start,
  stop,
  isRunning,
  port,
  bindHost,
  lanAddresses,
  modelPayload,
};