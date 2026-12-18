'use strict';

/**
 * 插件 runtime 入口。
 *
 * 宿主通过 stdin/stdout 上的 JSON-RPC 单行消息调用：
 *   method ∈ tool.invoke / hook.invoke / ui.invoke，handler 名在 params.handler，参数在 params.args。
 */

const readline = require('readline');
const crypto = require('crypto');

const config = require('../lib/config');
const store = require('../lib/store');
const accounts = require('../lib/accounts');
const gateway = require('../lib/gateway');
const loomy = require('../lib/loomy');
const models = require('../lib/models');
const points = require('../lib/points');
const calllog = require('../lib/logs');

// ── 宿主通道 ──────────────────────────────────────────────────

const send = (msg) => {
  try {
    process.stdout.write(JSON.stringify(msg) + '\n');
  } catch (e) {
    // stdout 关闭即插件被结束，忽略
  }
};

let hostSeq = 0;
const hostPending = new Map();

/** 调宿主能力并等应答。 */
function hostCall(method, params, timeoutMs) {
  const id = 'host-' + ++hostSeq;
  return new Promise((resolve, reject) => {
    hostPending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params: params || {} });
    setTimeout(() => {
      if (hostPending.has(id)) {
        hostPending.delete(id);
        reject(new Error(`宿主方法 ${method} 超时`));
      }
    }, timeoutMs || 30000);
  });
}

function handleHostResponse(msg) {
  const pending = hostPending.get(msg.id);
  if (!pending) return;
  hostPending.delete(msg.id);
  if (msg.error) pending.reject(new Error(msg.error.message || '宿主调用失败'));
  else pending.resolve(msg.result);
}

// ── 日志 ──────────────────────────────────────────────────────

/**
 * 日志统一脱敏：session、手机号、验证码、Bearer 一律打码。
 * session 是账号口令，任何情况下都不进宿主日志与页面。
 */
function scrubLog(text) {
  return String(text || '')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted]')
    .replace(/((?:token|authorization|session)[\s"':=]{1,3})[^\s,;"']{8,}/gi, '$1[redacted]')
    .replace(/\b1[3-9]\d{9}\b/g, (m) => m.slice(0, 3) + '****' + m.slice(-4))
    .replace(/\b(\d{6})\b(?=[^\d]*$)/, '[code]');
}

function log(level, message) {
  const msg = scrubLog(message);
  calllog.push({ t: Date.now(), level: String(level || 'info'), message: msg });
  try {
    send({ jsonrpc: '2.0', id: 'log-' + ++hostSeq, method: 'host.log', params: { level, message: msg } });
  } catch (e) {
    try {
      process.stderr.write(`[${level}] ${msg}\n`);
    } catch (e2) {
      // 忽略
    }
  }
}

// ── 提供商注册（清单与运行时双写：旧宿主按清单建条目，新宿主靠运行时刷新端口）──

const PROVIDER_ID = 'loomy-local';
const PROVIDER_NAME = 'Loomy（插件内置）';

/** 旧版宿主没有 host.providers.register，失败只记日志，不影响网关启停。 */
function registerProvider(port) {
  return hostCall('host.providers.register', {
    providerId: PROVIDER_ID,
    name: PROVIDER_NAME,
    format: 'openai',
    baseUrl: `http://127.0.0.1:${port}/v1`,
  }).catch((e) => {
    log('info', `提供商注册跳过：${e.message}`);
    return null;
  });
}

// ── 网关启停（钩子与工具共用）────────────────────────────────

let stoppedByUser = false;

async function startGateway() {
  const cfg = config.read();
  const result = await gateway.start(cfg.port || config.DEFAULTS.port, cfg.lan === true);
  // 端口被占时 gateway.start 直接抛错，走到这里说明已监听成功，才刷新宿主条目
  await registerProvider(result.port);
  return result;
}

function lanUrlFor(port) {
  const first = gateway.lanAddresses()[0];
  return first ? `http://${first.address}:${port}/v1` : '';
}

async function ensureGateway() {
  if (stoppedByUser) return { running: false, skipped: 'stoppedByUser' };
  const cfg = config.read();
  if (cfg.autoStart === false) return { running: false, skipped: 'autoStart=off' };
  if (gateway.isRunning()) return { running: true, port: gateway.port() };
  const result = await startGateway();
  return { running: true, port: result.port };
}

/** 标失效并落库；登录失效时所有调用方共用这段。 */
async function markInvalidAccount(uid) {
  await accounts.update((all) => accounts.markInvalid(all, uid)).catch((e) => log('warn', `标失效落库失败：${e.message}`));
  log('info', `账号 ···${String(uid).slice(-4)} 登录态已失效，已标红待重登`);
}

// 先把上次的日志读回环（进程被宿主重载后页面仍有历史），再接 accounts 的日志汇
const restoredLogs = calllog.load();
accounts.setLogSink((level, message) => log(level, message));

// ── 登录流程 ──────────────────────────────────────────────────

/** 发码与验证是两次独立调用；msgid 只存进程内存，5 分钟后作废。 */
let pendingLogin = null;

function messageOf(err) {
  if (!err) return '未知错误';
  if (err.name === 'AbortError' || err.name === 'TimeoutError') return '请求超时，请重试';
  if (/aborted/i.test(String(err.message || ''))) return '请求超时或已取消';
  return String(err.message || err);
}

function pastedName(session) {
  return `手动粘贴 ···${String(session).slice(-6)}`;
}

function pastedUid(session) {
  return 'paste:' + crypto.createHash('sha256').update(String(session)).digest('hex').slice(0, 12);
}

/** 发码公共段：60 秒节流，msgid 只存内存，5 分钟后作废。 */
async function beginCodeFlow(phone, uid) {
  const at = Date.now();
  if (pendingLogin && at - pendingLogin.at < 60 * 1000) {
    const wait = Math.ceil((60 * 1000 - (at - pendingLogin.at)) / 1000);
    throw new Error(`发送太频繁，请等 ${wait} 秒后重试`);
  }
  try {
    const sent = await loomy.sendMsgCode(phone);
    pendingLogin = { phone, msgid: sent.msgid, at, uid: uid || null };
    log('info', `验证码已发送至 ${loomy.maskPhone(phone)}`);
    return { ok: true, maskedPhone: loomy.maskPhone(phone), expiresIn: 300, resendAfter: 60 };
  } catch (e) {
    throw new Error(messageOf(e));
  }
}

/**
 * 从积分响应里探测 userid（上游没单独的用户信息接口，这个响应最可能带）。
 * 探测不到就空串，粘贴账号继续用 session 哈希作主键。
 */
async function probeUserId(session) {
  try {
    const points = await loomy.fetchPoints(session);
    const raw = points && points.raw ? points.raw : {};
    return String(raw.userid || raw.userId || raw.uid || '');
  } catch (e) {
    if (e && e.signIn === 'expired') throw new Error('这条 session 已失效，Loomy 拒绝了它');
    return '';
  }
}

/**
 * 入库并返回可展示结果。
 * 同 uid / 同 userId / 同 session 覆盖既有条目；不同 session 是两个账号。
 */
async function saveAccount(incoming) {
  return accounts.update((list) => {
    const existing =
      accounts.find(list, incoming.uid) ||
      (incoming.userId ? list.find((a) => String(a.userId) === String(incoming.userId)) : null) ||
      (incoming.session ? list.find((a) => String(a.session) === String(incoming.session)) : null);
    if (!existing && list.length >= accounts.MAX_ACCOUNTS) {
      const err = new Error(`账号已达上限 ${accounts.MAX_ACCOUNTS} 个，请先删除不用的账号`);
      err.code = 'TOO_MANY';
      throw err;
    }
    const result = accounts.upsert(list, incoming);
    return { uid: result.account.uid, name: result.account.name, updated: result.updated };
  });
}

function loginDaysOf(account) {
  const at = Number(account && account.signedInAt);
  if (!Number.isFinite(at) || at <= 0) return 0;
  return Math.max(1, Math.floor((Date.now() - at) / 86400000) + 1);
}

/** 登录时可选带的网页会话；填了不像值的内容当场报错，不默默丢弃。 */
function webSessionArg(args) {
  const raw = String((args && args.webSession) || '').trim();
  if (!raw) return '';
  const cookie = loomy.webSessionOf(raw);
  if (!cookie) throw new Error('网页会话 loomy_web_session 看起来不对：只填 Cookie 里它的值，不要带空格与分号');
  return cookie;
}

const CHECKIN_TIMEOUT_MS = 20 * 1000;

/** 一个账号的签到：没填网页会话不发请求，确认入账后紧跟一次余额刷新。 */
async function checkinOne(account) {
  const base = { uid: account.uid, name: account.name || '' };
  const cookie = loomy.webSessionOf(account.webSession);
  if (!cookie) {
    return Object.assign(base, { ok: false, outcome: 'failed', message: loomy.NO_WEB_SESSION });
  }
  let answer;
  try {
    answer = await loomy.dailyCheckIn(cookie, { signal: AbortSignal.timeout(CHECKIN_TIMEOUT_MS) });
  } catch (e) {
    return Object.assign(base, { ok: false, outcome: 'failed', message: messageOf(e) });
  }
  const r = loomy.checkinOutcome(answer);
  if (r.outcome !== 'done') {
    return Object.assign(base, { ok: false, outcome: r.outcome, message: r.message, webSessionDead: !!r.webSessionDead });
  }
  await accounts
    .update((list) => {
      const target = accounts.find(list, account.uid);
      if (!target) return;
      target.lastCheckinDate = r.date;
      target.checkedAt = Date.now();
    })
    .catch(() => {});
  const refreshed = await points.refreshPoints(account).catch(() => null);
  log('info', `账号 ···${String(account.uid).slice(-4)} ${r.message}`);
  return Object.assign(base, {
    ok: true,
    outcome: r.outcome,
    message: r.message,
    amount: r.amount,
    until: r.until,
    credit: refreshed ? refreshed.credit : null,
    daily: refreshed ? refreshed.daily : null,
  });
}

// ── handlers ──────────────────────────────────────────────────

const handlers = {
  // ── 工具 ──
  'tools.status': async () => {
    const all = await accounts.listAll();
    const cfg = config.read();
    const port = gateway.port() || cfg.port;
    const lan = gateway.isRunning() ? gateway.bindHost() === '0.0.0.0' : cfg.lan === true;
    const catalog = models.liveInfo();
    return {
      running: gateway.isRunning(),
      port,
      host: gateway.bindHost(),
      lan,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      lanUrl: lan ? lanUrlFor(port) : '',
      accounts: all.length,
      enabled: all.filter((a) => a.enabled !== false).length,
      invalid: all.filter((a) => a.valid === 'invalid').length,
      models: models.current().entries.length,
      catalogAt: catalog ? catalog.at : 0,
      storageError: accounts.storageError() || undefined,
    };
  },

  'tools.start': async (args) => {
    const cfg = config.read();
    const port = Number(args && args.port) || cfg.port || config.DEFAULTS.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须在 1-65535 之间');
    const lan = args && args.lan !== undefined ? args.lan === true : cfg.lan === true;
    stoppedByUser = false;
    const wantHost = lan ? '0.0.0.0' : '127.0.0.1';
    if (gateway.isRunning() && (gateway.bindHost() !== wantHost || gateway.port() !== port)) {
      await gateway.stop();
    }
    const result = await gateway.start(port, lan);
    await registerProvider(result.port);
    if (!config.write(Object.assign({}, cfg, { port, lan }))) {
      await gateway.stop();
      throw new Error('网关已启动，但端口配置保存失败，请重试或检查插件数据目录');
    }
    return {
      ok: true,
      port: result.port,
      lan,
      baseUrl: `http://127.0.0.1:${result.port}/v1`,
      lanUrl: lan ? lanUrlFor(result.port) : '',
    };
  },

  'tools.stop': async () => {
    const result = await gateway.stop();
    stoppedByUser = true;
    return { ok: true, stopped: result.stopped };
  },

  'tools.points': async (args) => {
    return handlers['ui.points'](args);
  },

  // ── 钩子 ──
  'hooks.app_started': async () => {
    try {
      const info = await ensureGateway();
      log('info', `app.started：${JSON.stringify(info)}`);
      return info;
    } catch (e) {
      log('error', `app.started 启动网关失败：${e.message}`);
      return { running: false, error: e.message };
    }
  },

  'hooks.request_started': async () => {
    try {
      const info = await ensureGateway();
      return info;
    } catch (e) {
      log('error', `request.started 启动网关失败：${e.message}`);
      return { running: false, error: e.message };
    }
  },

  // ── 页面 ──
  'ui.state': async () => {
    const cfg = config.read();
    const all = await accounts.listAll();
    const port = gateway.port() || cfg.port;
    const lan = gateway.isRunning() ? gateway.bindHost() === '0.0.0.0' : cfg.lan === true;
    const catalog = models.current();
    return {
      running: gateway.isRunning(),
      port,
      host: gateway.bindHost(),
      lan,
      baseUrl: `http://127.0.0.1:${port}/v1`,
      lanUrl: lan ? lanUrlFor(port) : '',
      apiKey: config.apiKeys()[0] || '',
      apiKeyRequired: config.apiKeys().length > 0,
      strategy: config.strategy(),
      rejectCooldownMinutes: config.rejectCooldownMinutes(),
      firstByteTimeoutSeconds: Math.round(config.firstByteTimeoutMs() / 1000),
      autoStart: cfg.autoStart !== false,
      accounts: all.length,
      loggedIn: all.filter((a) => a.valid !== 'invalid' && a.session).length,
      invalid: all.filter((a) => a.valid === 'invalid').length,
      models: catalog.entries.length,
      modelsAsOf: catalog.asOf,
      modelsSource: catalog.source,
      storageError: accounts.storageError() || '',
      storageBackend: store.backendKind(),
    };
  },

  'ui.accounts': async () => {
    const list = await accounts.listAll();
    const today = loomy.businessDate();
    return {
      accounts: list.map((a) =>
        Object.assign(accounts.publicView(a), {
          loginDays: loginDaysOf(a),
          hasSession: !!a.session,
          checkinToday: String(a.lastCheckinDate || '') === today,
          cooldownUntil: Number(a.cooldownUntil) || 0,
          cooldowns: accounts.sanitizeCooldowns(a.modelCooldowns),
        }),
      ),
      storageError: accounts.storageError() || '',
    };
  },

  // 设置账号的保留积分（可用积分低于它时不再调度）
  'ui.set_reserve': async (args) => {
    const uid = String((args && args.uid) || '');
    if (!uid) throw new Error('缺少账号 uid');
    const reserve = Number(args && args.reserve);
    if (!Number.isInteger(reserve) || reserve < 0 || reserve > 1000000000) {
      throw new Error('保留积分必须是 0 或正整数');
    }
    await accounts.update((list) => {
      const target = accounts.find(list, uid);
      if (!target) throw new Error('账号不存在');
      target.reserveCredit = reserve;
    });
    return { ok: true, uid, reserve };
  },

  // 补填网页会话：已登录的账号不用为了签到重新跑一次短信验证；传空值即清除
  'ui.set_web_session': async (args) => {
    const uid = String((args && args.uid) || '');
    if (!uid) throw new Error('缺少账号 uid');
    const raw = String((args && args.webSession) || '').trim();
    const cookie = loomy.webSessionOf(raw);
    if (raw && !cookie) throw new Error('这不像 loomy_web_session 的值：只填 Cookie 里它的值，不要带空格与分号');
    await accounts.update((list) => {
      const target = accounts.find(list, uid);
      if (!target) throw new Error('账号不存在');
      target.webSession = cookie;
    });
    log('info', `账号 ···${uid.slice(-4)} ${cookie ? '已填入网页会话（每日签到可用）' : '已清除网页会话'}`);
    return { ok: true, uid, hasWebSession: !!cookie };
  },

  // 每日签到：走网页接口，要账号填了 loomy_web_session；成功后顺手刷一次余额
  'tools.checkin': async (args) => {
    const uid = String((args && args.uid) || '');
    const list = (await accounts.listAll()).filter((a) =>
      uid ? String(a.uid) === uid : a.enabled !== false,
    );
    if (!list.length) throw new Error(uid ? '账号不存在' : '没有启用的账号');
    const results = await points.runWithBudget(list, checkinOne);
    const done = results.filter((r) => r.outcome === 'done').length;
    log('info', `每日签到完成：已确认 ${done}、未确认 ${results.length - done}`);
    return { results, today: loomy.businessDate() };
  },

  // 单账号或全部：传 uid 刷单个，留空刷全部有 session 的账号
  'ui.points': async (args) => {
    const uid = String((args && args.uid) || '');
    const list = (await accounts.listAll()).filter((a) => (uid ? String(a.uid) === uid : true) && a.session);
    const results = await points.runWithBudget(list, async (account) => {
      try {
        const p = await points.refreshPoints(account);
        return { uid: account.uid, name: account.name, ok: true, credit: p.credit, daily: p.daily, permanent: p.permanent, message: p.text };
      } catch (e) {
        if (e && e.signIn === 'expired') await markInvalidAccount(account.uid);
        return { uid: account.uid, name: account.name, ok: false, message: messageOf(e) };
      }
    });
    return { results };
  },

  // 发验证码：只负责发，msgid 留在进程里，页面拿不到
  'ui.send_code': async (args) => {
    const phone = loomy.normalizePhone(args && args.phone);
    if (!phone) throw new Error('请填写 11 位中国大陆手机号');
    return beginCodeFlow(phone, null);
  },

  // 失效账号一键重登：用加密存储里的原号直接发码
  'ui.relogin_send': async (args) => {
    const uid = String((args && args.uid) || '');
    const list = await accounts.listAll();
    const target = accounts.find(list, uid);
    if (!target) throw new Error('账号不存在');
    if (!target.phone) throw new Error('这条是粘贴登录的账号，没有手机号，请手动输入号码重登');
    return beginCodeFlow(target.phone, target.uid);
  },

  // 校验验证码：6 位数字，msgid 必须来自本进程 5 分钟内的发码
  'ui.verify_code': async (args) => {
    const code = String((args && args.code) || '').trim();
    if (!/^\d{6}$/.test(code)) throw new Error('请输入 6 位数字验证码');
    if (!pendingLogin) throw new Error('没有待验证的登录，请先发送验证码');
    if (Date.now() - pendingLogin.at > 5 * 60 * 1000) {
      pendingLogin = null;
      throw new Error('验证码已过期，请重新发送');
    }
    const { phone, msgid, uid } = pendingLogin;
    const webSession = webSessionArg(args);
    let answer;
    try {
      answer = await loomy.checkCode(phone, code, msgid);
    } catch (e) {
      throw new Error(messageOf(e));
    }
    pendingLogin = null;
    const userId = answer.userId;
    const saved = await saveAccount({
      // 重登时按原 uid 归位，避免同一账号多出一条
      uid: uid || userId || 'sms:' + phone,
      userId,
      name: loomy.maskPhone(phone),
      phone,
      session: answer.session,
      webSession,
      signedInAt: answer.signedInAt,
      deviceId: loomy.deviceIdOf(userId),
    });
    log('info', `登录成功：${saved.name}${saved.updated ? '（覆盖原账号）' : ''}`);
    // 登录完就拉一次实时目录，否则模型页还挂着静态表，看着像没生效
    gateway
      .refreshCatalog()
      .then((entries) => {
        if (entries) log('info', `登录后已刷新目录：${entries.length} 个模型`);
      })
      .catch((e) => log('warn', `登录后刷新目录失败：${e.message}`));
    return { ok: true, uid: saved.uid, name: saved.name, updated: saved.updated };
  },

  'ui.login_with_session': async (args) => {
    const session = String((args && args.session) || '').trim();
    if (session.length < 16) throw new Error('session 看起来不完整，请粘贴完整的值');
    const webSession = webSessionArg(args);
    // 积分响应里带 userid 时用它当主键，让粘贴账号与短信账号归为同一条
    const userId = await probeUserId(session);
    const saved = await saveAccount({
      uid: userId || pastedUid(session),
      userId,
      name: pastedName(session),
      session,
      webSession,
      signedInAt: 0,
      deviceId: loomy.deviceIdOf(userId),
    });
    log('info', `已添加粘贴的 session：${saved.name}${saved.updated ? '（覆盖原账号）' : ''}`);
    gateway
      .refreshCatalog()
      .then((entries) => {
        if (entries) log('info', `登录后已刷新目录：${entries.length} 个模型`);
      })
      .catch(() => {});
    return { ok: true, uid: saved.uid, name: saved.name, updated: saved.updated };
  },

  'ui.models': async () => {
    const payload = await gateway.catalogPayload();
    return models.toOpenAI(payload.entries).map((m) => ({
      id: m.id,
      name: m.name,
      rate: m.rate,
      context: m.context_length || 0,
      output: m.max_output_tokens || 0,
      toolCall: m.tool_call,
      vision: m.supports_vision,
      reasoning: m.supports_reasoning,
      modelType: m.model_type,
    }));
  },

  'ui.refresh_models': async () => {
    const entries = await gateway.refreshCatalog();
    const payload = entries ? models.current() : models.staleView();
    return {
      ok: !!entries,
      source: payload.source,
      stale: payload.stale === true,
      asOf: payload.asOf,
      models: payload.entries.length,
      message: entries ? `已刷新 ${entries.length} 个模型` : '刷新失败，显示上次结果（可能未登录）',
    };
  },

  'ui.save_config': async (args) => {
    const cfg = config.read();
    const next = Object.assign({}, cfg);
    if (args && args.port !== undefined) {
      const port = Number(args.port);
      if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须在 1-65535 之间');
      next.port = port;
    }
    if (args && args.lan !== undefined) next.lan = args.lan === true;
    if (args && args.strategy !== undefined) {
      if (!config.STRATEGIES.includes(args.strategy)) throw new Error(`未知调度策略：${args.strategy}`);
      next.strategy = args.strategy;
    }
    if (args && args.rejectCooldownMinutes !== undefined) {
      const minutes = Number(args.rejectCooldownMinutes);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) {
        throw new Error('拒绝冷却时长必须在 1-1440 分钟之间');
      }
      next.rejectCooldownMinutes = minutes;
    }
    if (args && args.firstByteTimeoutSeconds !== undefined) {
      const seconds = Number(args.firstByteTimeoutSeconds);
      if (!Number.isInteger(seconds) || seconds < 0 || seconds > config.FIRST_BYTE_MAX_SECONDS) {
        throw new Error(`首帧超时必须是 0-${config.FIRST_BYTE_MAX_SECONDS} 秒的整数（0 表示不限）`);
      }
      next.firstByteTimeoutSeconds = seconds;
    }
    if (args && args.autoStart !== undefined) next.autoStart = args.autoStart !== false;
    if (!config.write(next)) throw new Error('设置保存失败，请检查插件数据目录后重试');

    // 监听地址与端口只在 listen 时生效；网关在跑就顺手重启，别让页面挂着旧地址
    const wasRunning = gateway.isRunning();
    const changed =
      (next.lan === true) !== (cfg.lan === true) ||
      Number(next.port) !== Number(gateway.port() || cfg.port);
    let restarted = false;
    if (wasRunning && changed) {
      const previousPort = gateway.port() || cfg.port;
      const previousLan = gateway.bindHost() === '0.0.0.0';
      await gateway.stop();
      try {
        const started = await gateway.start(next.port, next.lan === true);
        await registerProvider(started.port);
        restarted = true;
      } catch (e) {
        // 新端口启动失败时恢复旧监听与宿主 URL，避免页面保存了坏配置、网关却全停
        next.port = previousPort;
        next.lan = previousLan;
        if (!config.write(next)) log('error', '网关重启失败且旧配置恢复失败');
        const restored = await gateway.start(previousPort, previousLan).catch(() => null);
        if (restored) await registerProvider(restored.port);
        throw e;
      }
    }
    return {
      ok: true,
      port: next.port,
      lan: next.lan === true,
      strategy: next.strategy,
      rejectCooldownMinutes: next.rejectCooldownMinutes,
      firstByteTimeoutSeconds: next.firstByteTimeoutSeconds,
      restarted,
    };
  },

  'ui.set_api_key': async (args) => {
    const mode = String((args && args.mode) || 'generate');
    if (mode === 'clear') {
      config.clearApiKeys();
      return { ok: true, apiKey: '', apiKeyRequired: false };
    }
    const key = config.generateApiKey();
    return { ok: true, apiKey: key, apiKeyRequired: true };
  },

  'ui.logs': async () => ({ logs: calllog.list(), persisted: restoredLogs }),

  'ui.clear_logs': async () => {
    await calllog.clear();
    return { ok: true };
  },

  'ui.checkin': async (args) => handlers['tools.checkin'](args),

  'ui.copy_credentials': async (args) => {
    const uid = String((args && args.uid) || '');
    const account = accounts.find(await accounts.listAll(), uid);
    if (!account) throw new Error('账号不存在');
    const session = String(account.session || '');
    if (!session.trim()) throw new Error('该账号没有可复制的登录凭证');
    log('info', `账号 ···${uid.slice(-4)} 登录凭证已复制`);
    return { ok: true, cookie: session };
  },

  'ui.remove_account': async (args) => {
    const uid = String((args && args.uid) || '');
    await accounts.update((list) => {
      const rest = list.filter((a) => String(a.uid) !== uid);
      if (rest.length === list.length) throw new Error('账号不存在');
      list.splice(0, list.length, ...rest);
    });
    log('info', `已删除账号 ···${uid.slice(-4)}`);
    return { ok: true, removed: uid };
  },

  'ui.toggle_account': async (args) => {
    const uid = String((args && args.uid) || '');
    const enabled = !(args && args.enabled === false);
    await accounts.update((list) => {
      const target = accounts.find(list, uid);
      if (!target) throw new Error('账号不存在');
      target.enabled = enabled;
    });
    return { ok: true, uid, enabled };
  },

  // 顺序即「顺序」策略的取号顺序
  'ui.move_account': async (args) => {
    const uid = String((args && args.uid) || '');
    const direction = String((args && args.direction) || '');
    const result = await accounts.update((list) => {
      const moved = accounts.move(list, uid, direction);
      if (!moved.ok) throw new Error(moved.reason === 'not_found' ? '账号不存在' : '方向只能是 top / up / down');
      return moved;
    });
    return { ok: true, moved: result.moved };
  },

  'ui.reset_cooldown': async (args) => {
    const uid = String((args && args.uid) || '');
    await accounts.update((list) => {
      const target = accounts.find(list, uid);
      if (!target) throw new Error('账号不存在');
      target.cooldownUntil = 0;
      target.modelCooldowns = {};
    });
    log('info', `已清除账号 ···${uid.slice(-4)} 的冷却状态`);
    return { ok: true, uid: uid.slice(-4) };
  },

};

// ── 分发 ──────────────────────────────────────────────────────

const CALL_METHODS = ['tool.invoke', 'hook.invoke', 'ui.invoke'];

function handleHostRequest(id, method, params) {
  params = params || {};
  if (CALL_METHODS.indexOf(method) < 0) {
    return send({ jsonrpc: '2.0', id, error: { code: 'METHOD_UNKNOWN', message: String(method) } });
  }
  const name = params.handler;
  const handler = handlers[name];
  if (typeof handler !== 'function') {
    return send({ jsonrpc: '2.0', id, error: { code: 'HANDLER_NOT_FOUND', message: String(name) } });
  }
  Promise.resolve()
    .then(() => handler(params.args || {}))
    .then((result) => send({ jsonrpc: '2.0', id, result: result === undefined ? null : result }))
    .catch((error) =>
      send({
        jsonrpc: '2.0',
        id,
        error: { code: 'PLUGIN_ERROR', message: String((error && error.message) || error) },
      }),
    );
}

// ── 启动 ──────────────────────────────────────────────────────

process.on('uncaughtException', (e) => {
  try {
    send({ jsonrpc: '2.0', id: 'crash-' + Date.now(), error: { code: 'PLUGIN_UNCAUGHT', message: String((e && e.stack) || e) } });
  } catch (x) {
    // 忽略
  }
});

process.on('unhandledRejection', (reason) => {
  try {
    send({ jsonrpc: '2.0', id: 'reject-' + Date.now(), error: { code: 'PLUGIN_UNHANDLED', message: String((reason && reason.message) || reason) } });
  } catch (x) {
    // 忽略
  }
});

async function bootstrap() {
  // 凭据走宿主加密存储；裸 node 调试时 store 退回内存，不落明文文件
  store.attach(hostCall);
  const warmed = await accounts.warm();
  if (warmed.loadError) log('error', `读取账号池失败：${warmed.loadError}`);
  log('info', `账号池已加载 ${warmed.count} 个账号（存储：${store.backendKind()}）`);
  try {
    const cfg = config.read();
    log('info', `插件进程启动，网关端口 ${cfg.port || config.DEFAULTS.port}，自动启动 ${cfg.autoStart !== false ? '开' : '关'}`);
    // 自动启动时先起网关再注册：端口被占就什么都不注册，避免宿主条目指向没监听的端口；
    // 手动启动模式下先按配置端口注册，使用者点「启动」后再刷成实际端口。
    if (cfg.autoStart !== false) {
      startGateway().catch((e) => {
        log('error', `网关自动启动失败：${e.message}`);
      });
    } else {
      registerProvider(cfg.port || config.DEFAULTS.port);
    }
  } catch (e) {
    log('error', `读取配置失败：${e.message}`);
  }
}

bootstrap();

const rl = readline.createInterface({ input: process.stdin });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch (e) {
    return;
  }
  try {
    if (msg.method && msg.id !== undefined) {
      handleHostRequest(msg.id, msg.method, msg.params || {});
    } else if (msg.id !== undefined) {
      handleHostResponse(msg);
    }
  } catch (e) {
    // 单条消息异常不影响后续
  }
});

function shutdown() {
  // 退出前把末了 200ms 攒批里的日志刷盘，否则最后几条只有页面能看到
  Promise.all([gateway.stop().catch(() => {}), calllog.flush().catch(() => {})]).then(
    () => process.exit(0),
    () => process.exit(0),
  );
}

rl.on('close', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);