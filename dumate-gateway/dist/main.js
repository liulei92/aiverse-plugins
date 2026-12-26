'use strict';

/**
 * 插件 runtime 入口。
 *
 * 宿主通过 stdin/stdout 上的 JSON-RPC 单行消息调用：
 *   method ∈ tool.invoke / hook.invoke / ui.invoke，handler 名在 params.handler，参数在 params.args。
 */

const readline = require('readline');

const config = require('../lib/config');
const accounts = require('../lib/accounts');
const store = require('../lib/store');
const gateway = require('../lib/gateway');
const dumate = require('../lib/dumate');
const checkin = require('../lib/checkin');
const calllog = require('../lib/logs');
const modelPermissions = require('../lib/model-permissions');
const credentialText = require('../lib/credential-text');
const { MODELS, AS_OF, displayNameOf, resolveModel } = require('../lib/models');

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
let storageReady = Promise.resolve();

/** 调宿主能力并等应答；长耗时方法（网页登录）单独放宽超时。 */
function hostCall(method, params, timeoutMs = 30000) {
  const id = 'host-' + ++hostSeq;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      if (hostPending.has(id)) {
        hostPending.delete(id);
        const error = new Error(`宿主方法 ${method} 超时`);
        error.code = 'HOST_TIMEOUT';
        reject(error);
      }
    }, timeoutMs);
    hostPending.set(id, { resolve, reject, timer });
    send({ jsonrpc: '2.0', id, method, params: params || {} });
  });
}

function handleHostResponse(msg) {
  const pending = hostPending.get(msg.id);
  if (!pending) return;
  hostPending.delete(msg.id);
  clearTimeout(pending.timer);
  if (msg.error) {
    const error = new Error(msg.error.message || '宿主调用失败');
    if (msg.error.code !== undefined) error.code = msg.error.code;
    pending.reject(error);
  } else pending.resolve(msg.result);
}

// ── 日志 ──────────────────────────────────────────────────────

const LOG_RING = [];
const LOG_RING_MAX = 200;

/** 日志统一脱敏：cookie / token 类键值一律打码，不落进页面日志与宿主日志。 */
function scrubLog(text) {
  return String(text || '')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted]')
    .replace(/((?:cookie|cookies|authorization|token|csrftoken|bce-sessionid|BDUSS|STOKEN)[\s"':=]{1,3})[^\s,;"']{8,}/gi, '$1[redacted]')
    // 整段 `a=1; b=2; ...` 的 cookie 串：一次性打掉所有值
    .replace(/((?:[A-Za-z0-9_.-]{2,32}=[^;\s]{6,})(?:;\s*[A-Za-z0-9_.-]{2,32}=[^;\s]{6,})+)/g, '[redacted-cookie]')
    .replace(/([A-Za-z0-9_\-]{10,})\s*=\s*([^\s;]{16,})/g, '$1=[redacted]');
}

accounts.setLogSink((level, message) => {
  const msg = scrubLog(message);
  LOG_RING.push({ t: Date.now(), level: String(level || 'info'), message: msg });
  if (LOG_RING.length > LOG_RING_MAX) LOG_RING.splice(0, LOG_RING.length - LOG_RING_MAX);
  try {
    send({ jsonrpc: '2.0', id: 'log-' + ++hostSeq, method: 'host.log', params: { level, message: msg } });
  } catch (e) {
    try {
      process.stderr.write(`[${level}] ${msg}\n`);
    } catch (e2) {
      // 忽略
    }
  }
});

// ── 提供商注册（清单与运行时双写：旧宿主按清单建条目，新宿主靠运行时刷新端口） ──

const PROVIDER_ID = 'dumate-local';
const PROVIDER_NAME = '百度搭子（插件内置）';

/** 旧版宿主没有 host.providers.register，失败只记日志，不影响网关启停。 */
function registerProvider(port) {
  return hostCall('host.providers.register', {
    providerId: PROVIDER_ID,
    name: PROVIDER_NAME,
    format: 'openai',
    baseUrl: `http://127.0.0.1:${port}/v1`,
  }).catch((e) => {
    accounts.log('info', `提供商注册跳过：${e.message}`);
    return null;
  });
}

// ── 网关启停（钩子与工具共用）────────────────────────────────

let stoppedByUser = false;

async function startGateway() {
  const cfg = config.read();
  const result = await gateway.start(cfg.port || config.DEFAULTS.port, cfg.lan === true);
  await registerProvider(result.port);
  return result;
}

/** 供局域网设备使用的地址（首个可用网卡优先）；没检测到网卡返回空串。 */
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

// ── 账号入库 ──────────────────────────────────────────────────

/** 错误转给人看的短文案：中断类错误不说「aborted」。 */
function messageOf(err) {
  if (!err) return '未知错误';
  if (err.name === 'AbortError' || /aborted/i.test(String(err.message || ''))) return '请求超时或已取消';
  return String(err.message || err);
}

// 网页登录的完成状态：页面轮询，插件后台跑
let loginState = { status: 'idle', startedAt: 0, uid: '', name: '', message: '' };

async function performWebviewLogin(args, ms) {
  try {
    const result = await hostCall(
      'host.webview.login',
      {
        url: (args && args.url) || dumate.LOGIN_URL,
        targetDomain: (args && args.targetDomain) || 'baidu.com',
        cookieName: 'bce-sessionid',
        timeoutMs: ms,
      },
      ms + 5000,
    );
    const cookies = cookiesFromInput((result && result.cookies) || {});
    if (cookies.length === 0) {
      throw new Error('宿主未回传 Cookie，请在跳回 console.bce.baidu.com 后点右上角保存');
    }
    const saved = await saveAccountFromCookies(cookies);
    loginState = {
      status: 'done',
      startedAt: loginState.startedAt,
      uid: saved.uid,
      name: saved.name,
      message: saved.updated ? '已更新' : '已添加',
      kicked: saved.kicked || [],
    };
  } catch (e) {
    loginState = {
      status: 'error',
      startedAt: loginState.startedAt,
      uid: '',
      name: '',
      message: messageOf(e),
    };
    accounts.log('warn', `网页登录失败：${messageOf(e)}`);
  }
}

function cookiesFromInput(input) {
  if (Array.isArray(input)) return dumate.normalizeCookies(input);
  if (input && typeof input === 'object') {
    return Object.keys(input)
      .map((name) => ({ name, value: String(input[name] === undefined ? '' : input[name]), domain: '.baidu.com' }))
      .filter((c) => c.name);
  }
  return dumate.parseCookieString(String(input || ''));
}

/**
 * 登录后复检其他账号：同一 WebView 里后登录会把前一个挤下线，
 * 这里主动打一次 user/info，把已经被踢的立即标红，而不是等下次聊天/签到才暴露。
 */
async function probeOtherSessions(targetUid) {
  const others = accounts.listAll().filter(
    (a) => String(a.uid) !== String(targetUid) && Array.isArray(a.cookies) && a.cookies.length > 0,
  );
  const kicked = [];
  for (const account of others) {
    try {
      await dumate.fetchUserInfo(account.cookies);
    } catch (e) {
      if (!e || e.signIn !== 'expired') continue;
      await accounts.update((list) => accounts.markInvalid(list, account.uid));
      kicked.push({ uid: String(account.uid).slice(-4), name: account.name || '' });
    }
  }
  return kicked;
}

// 页面一次 ui.invoke 上限 60s：批量导入留 10s 余量
const BATCH_IMPORT_BUDGET_MS = 50 * 1000;

/** 校验 Cookie → 按白名单裁剪 → 查账号信息 → 入库（同 uid 覆盖 cookie）。 */
async function saveAccountFromCookies(cookies, options) {
  const raw = cookies || [];
  const missing = dumate.REQUIRED_COOKIES.filter((name) => !raw.some((c) => c.name === name));
  if (missing.length > 0) {
    throw new Error(`Cookie 缺少关键字段：${missing.join('、')}。请确认复制的是 console.bce.baidu.com 请求头里的 Cookie 值`);
  }
  // 网页登录回传的是 baidu.com 全域 Cookie，只留 DuMate 用得到的四项
  const list = dumate.filterCookies(raw);
  const info = await dumate.fetchUserInfo(list);
  const saved = await accounts.update((all) => {
    const existing = accounts.find(all, info.uid);
    if (existing) {
      existing.cookies = list;
      existing.name = info.name || existing.name;
      existing.valid = 'ok';
      existing.checkedAt = Date.now();
      existing.networkCooldownUntil = 0;
      existing.lastLoginAt = Date.now();
      existing.invalidAt = 0;
      return { updated: true, name: existing.name };
    }
    const account = accounts.makeAccount({ uid: info.uid, name: info.name, cookies: list });
    all.push(account);
    return { updated: false, name: account.name };
  });
  modelPermissions.refreshIfNeeded(accounts.listAll()).catch(() => {});
  return {
    ok: true,
    updated: saved.updated,
    uid: info.uid,
    name: saved.name,
    kicked: options && options.probe === false ? [] : await probeOtherSessions(info.uid),
  };
}// ── handlers ──────────────────────────────────────────────────

const handlers = {
  // ── 工具 ──
  'tools.status': async () => {
    const all = accounts.listAll();
    const cfg = config.read();
    const port = gateway.port() || cfg.port;
    const lan = gateway.isRunning() ? gateway.bindHost() === '0.0.0.0' : cfg.lan === true;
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
      models: MODELS.length,
      storageBackend: accounts.storageBackend(),
      storageError: accounts.storageError(),
    };
  },

  'tools.start': async (args) => {
    const cfg = config.read();
    const port = Number(args && args.port) || cfg.port || config.DEFAULTS.port;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须在 1-65535 之间');
    const lan = args && args.lan !== undefined ? args.lan === true : cfg.lan === true;
    stoppedByUser = false;
    // 已在跑时 gateway.start 直接返回旧实例；监听地址或端口不同得先停，否则返回的状态与实例不一致
    const wantHost = lan ? '0.0.0.0' : '127.0.0.1';
    if (gateway.isRunning() && (gateway.bindHost() !== wantHost || gateway.port() !== port)) {
      await gateway.stop();
    }
    const result = await gateway.start(port, lan);
    await registerProvider(result.port);
    config.write(Object.assign({}, cfg, { port, lan }));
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

  'tools.checkin': async (args) => {
    const uid = String((args && args.uid) || '');
    const list = accounts.listAll().filter((a) => (uid ? String(a.uid) === uid : a.enabled !== false));
    const results = await checkin.runWithBudget(list, async (account) => {
      try {
        const r = await checkin.checkinOne(account);
        return { uid: account.uid, name: account.name, ok: r.outcome !== 'failed', outcome: r.outcome, message: r.message };
      } catch (e) {
        if (e && e.signIn === 'expired') {
          await accounts.update((current) => accounts.markInvalid(current, account.uid));
        }
        return { uid: account.uid, name: account.name, ok: false, outcome: 'failed', message: messageOf(e) };
      }
    });
    return { results };
  },

  'tools.points': async (args) => {
    const uid = String((args && args.uid) || '');
    const list = accounts.listAll().filter((a) => (uid ? String(a.uid) === uid : true));
    const results = await checkin.runWithBudget(list, async (account) => {
      try {
        const p = await checkin.refreshPoints(account);
        return { uid: account.uid, name: account.name, ok: true, credit: p.credit, checkinDone: p.checkinDone };
      } catch (e) {
        if (e && e.signIn === 'expired') {
          await accounts.update((current) => accounts.markInvalid(current, account.uid));
        }
        return { uid: account.uid, name: account.name, ok: false, message: messageOf(e) };
      }
    });
    return { results };
  },

  // ── 钩子 ──
  'hooks.app_started': async () => {
    try {
      const info = await ensureGateway();
      modelPermissions.refreshIfNeeded(accounts.listAll()).catch(() => {});
      accounts.log('info', `app.started：${JSON.stringify(info)}`);
      if (config.read().autoCheckin !== false) {
        checkin.ensureDaily().catch((e) => accounts.log('warn', `自动签到失败：${e.message}`));
      }
      return info;
    } catch (e) {
      accounts.log('error', `app.started 启动网关失败：${e.message}`);
      return { running: false, error: e.message };
    }
  },

  'hooks.request_started': async () => {
    try {
      const info = await ensureGateway();
      modelPermissions.refreshIfNeeded(accounts.listAll()).catch(() => {});
      if (config.read().autoCheckin !== false) {
        checkin.ensureDaily().catch((e) => accounts.log('warn', `自动签到失败：${e.message}`));
      }
      return info;
    } catch (e) {
      accounts.log('error', `request.started 启动网关失败：${e.message}`);
      return { running: false, error: e.message };
    }
  },

  // ── 页面 ──
  'ui.state': async () => {
    const cfg = config.read();
    const all = accounts.listAll();
    const port = gateway.port() || cfg.port;
    const lan = gateway.isRunning() ? gateway.bindHost() === '0.0.0.0' : cfg.lan === true;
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
      rateLimitCooldownMinutes: config.rateLimitCooldownMinutes(),
      firstByteTimeoutSeconds: cfg.firstByteTimeoutSeconds || config.DEFAULTS.firstByteTimeoutSeconds,
      autoCheckin: cfg.autoCheckin !== false,
      autoStart: cfg.autoStart !== false,
      accounts: all.length,
      storageBackend: accounts.storageBackend(),
      storageError: accounts.storageError(),
      models: MODELS.length,
      modelsAsOf: AS_OF,
    };
  },

  'ui.accounts': async () => {
    const list = accounts.listAll();
    return {
      accounts: list.map((a) => Object.assign(accounts.publicView(a), {
        checkinToday: a.lastCheckinDate === checkin.today(),
        modelCooldowns: Object.entries(a.modelCooldowns && typeof a.modelCooldowns === 'object' && !Array.isArray(a.modelCooldowns) ? a.modelCooldowns : {})
          .filter(([, until]) => Number(until) > Date.now())
          .map(([model, until]) => ({ model, name: displayNameOf(model), until: Number(until) })),
      })),
    };
  },

  'ui.models': async () => ({ models: MODELS, asOf: AS_OF }),

  'ui.set_api_key': async (args) => {
    const mode = String((args && args.mode) || 'generate');
    if (mode === 'clear') {
      config.clearApiKeys();
      return { ok: true, apiKey: '', apiKeyRequired: false };
    }
    const key = config.generateApiKey();
    return { ok: true, apiKey: key, apiKeyRequired: true };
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
    if (args && args.autoCheckin !== undefined) next.autoCheckin = args.autoCheckin !== false;
    if (args && args.rateLimitCooldownMinutes !== undefined) {
      const minutes = Number(args.rateLimitCooldownMinutes);
      if (!Number.isInteger(minutes) || minutes < 1 || minutes > 1440) throw new Error('429 冷却时长必须在 1-1440 分钟之间');
      next.rateLimitCooldownMinutes = minutes;
    }
    if (args && args.firstByteTimeoutSeconds !== undefined) {
      const seconds = Number(args.firstByteTimeoutSeconds);
      if (!Number.isInteger(seconds) || seconds < 1 || seconds > config.FIRST_BYTE_MAX_SECONDS) {
        throw new Error(`首字节超时必须在 1-${config.FIRST_BYTE_MAX_SECONDS} 秒之间`);
      }
      next.firstByteTimeoutSeconds = seconds;
    }
    if (!config.write(next)) throw new Error('设置写入失败，原配置与监听保持不变');

    const wasRunning = gateway.isRunning();
    const endpointChanged =
      (next.lan === true) !== (cfg.lan === true) || Number(next.port) !== Number(gateway.port() || cfg.port);
    let restarted = false;
    if (wasRunning && endpointChanged) {
      const oldPort = gateway.port() || Number(cfg.port) || config.DEFAULTS.port;
      const oldLan = gateway.bindHost() === '0.0.0.0';
      await gateway.stop();
      try {
        const started = await gateway.start(next.port, next.lan === true);
        await registerProvider(started.port);
        restarted = true;
      } catch (error) {
        const restored = config.write(cfg);
        let recoveryError = null;
        try {
          const started = await gateway.start(oldPort, oldLan);
          await registerProvider(started.port);
        } catch (e) {
          recoveryError = e;
        }
        if (!restored) {
          throw new Error(`新端口启动失败；旧配置回写也失败${recoveryError ? `，旧监听恢复失败：${recoveryError.message}` : ''}`);
        }
        if (recoveryError) throw new Error(`新端口启动失败：${error.message}；旧监听恢复失败：${recoveryError.message}`);
        throw new Error(`新端口启动失败：${error.message}；已恢复旧端口 ${oldPort}`);
      }
    } else if (endpointChanged) {
      await registerProvider(Number(next.port) || config.DEFAULTS.port);
    }
    return {
      ok: true,
      port: next.port,
      lan: next.lan === true,
      strategy: next.strategy,
      rateLimitCooldownMinutes: config.rateLimitCooldownMinutes(),
      firstByteTimeoutSeconds: config.read().firstByteTimeoutSeconds || config.DEFAULTS.firstByteTimeoutSeconds,
      autoCheckin: next.autoCheckin !== false,
      restarted,
    };
  },

  // 网页登录：优先页面桥 aicode.webview.login，页面桥缺失时降级到这里
  // 网页登录：宿主登录页可能开很久（短信/扫码），而页面一次 ui.invoke 只有 60s，
  // 所以这里只负责「发起」，结果落到 loginState，页面轮询 ui.login_state 收尾。
  'ui.webview_login': async (args) => {
    if (loginState.status === 'running') {
      return { started: false, status: 'running', message: '登录已在进行中' };
    }
    const ms = Math.min(Math.max(Number((args && args.timeoutMs) || 300000), 10000), 600000);
    loginState = { status: 'running', startedAt: Date.now(), uid: '', name: '', message: '' };
    performWebviewLogin(args, ms);
    return { started: true, status: 'running', timeoutMs: ms };
  },

  'ui.login_state': async () => ({ ...loginState }),

  'ui.login_with_cookie': async (args) => {
    const cookies = cookiesFromInput(args && (args.cookies || args.cookie));
    if (cookies.length === 0) throw new Error('没有解析出 Cookie');
    return saveAccountFromCookies(cookies);
  },

  'ui.import_credentials': async (args) => {
    const texts = credentialText.splitCredentialTexts(args && args.text);
    if (!texts.length) throw new Error('导入内容为空');
    const deadline = Date.now() + BATCH_IMPORT_BUDGET_MS;
    const results = [];
    let added = 0;
    let updated = 0;
    let failed = 0;
    for (let i = 0; i < texts.length; i++) {
      if (Date.now() >= deadline) {
        for (const rest of texts.slice(i)) {
          results.push({ type: 'skipped', error: '已跳过：本批耗时超预算，请把剩余内容再导入一次' });
        }
        break;
      }
      try {
        const cookies = cookiesFromInput(texts[i]);
        if (cookies.length === 0) throw new Error('没有解析出 Cookie');
        const saved = await saveAccountFromCookies(cookies, { probe: false });
        if (saved.updated) updated += 1;
        else added += 1;
        results.push({ type: 'success', updated: saved.updated, uid: saved.uid, name: saved.name });
      } catch (e) {
        failed += 1;
        results.push({ type: 'failed', error: messageOf(e) });
      }
    }
    if (added + updated > 0) {
      // 单条导入会立刻复检其他会话；批量改成整批结束后统一复检一次，避免 N² 次请求
      try {
        const kicked = await probeOtherSessions('');
        if (kicked.length) {
          accounts.log('warn', `批量导入后复检：${kicked.map((item) => item.name || item.uid).join('、')} 已被挤下线`);
        }
      } catch (e) {
        // 复检失败不影响导入结果
      }
    }
    return { ok: added + updated > 0, added, updated, failed, results };
  },

  'ui.copy_credentials': async (args) => {
    if (args && args.scope === 'all') {
      const bundle = credentialText.exportBundle(accounts.listAll());
      if (!bundle.count) throw new Error('没有可导出的账号');
      accounts.log(
        'info',
        `已复制 ${bundle.count} 个账号登录凭证${bundle.skipped.length ? `（跳过 ${bundle.skipped.length} 个凭据异常账号）` : ''}`,
      );
      return { ok: true, text: bundle.text, count: bundle.count, skipped: bundle.skipped };
    }
    const uid = String((args && args.uid) || '');
    const account = accounts.find(accounts.listAll(), uid);
    if (!account) throw new Error('账号不存在');
    const cookie = credentialText.cookieHeaderOf(account.cookies);
    if (!cookie) throw new Error('该账号没有可复制的登录凭证');
    accounts.log('info', `账号 ···${String(account.uid || '').slice(-4)} 登录凭证已复制`);
    return { ok: true, cookie };
  },

  'ui.checkin': async (args) => handlers['tools.checkin'](args),

  'ui.points': async (args) => handlers['tools.points'](args),

  'ui.point_records': async (args) => {
    const uid = String((args && args.uid) || '');
    const kind = String((args && args.kind) || 'billing');
    const account = accounts.find(accounts.listAll(), uid);
    if (!account) throw new Error('账号不存在');
    if (!Array.isArray(account.cookies) || !account.cookies.length) throw new Error('账号缺少凭据，请重新登录');
    const page = Math.max(1, parseInt(args && args.page, 10) || 1);
    const limit = Math.min(50, Math.max(1, parseInt(args && args.limit, 10) || 20));
    const startAt = parseInt(args && args.startAt, 10) || 0;
    const endAt = parseInt(args && args.endAt, 10) || 0;
    try {
      if (kind === 'usage') {
        const mode = String((args && args.mode) || 'operation');
        if (mode === 'query') {
          return await dumate.fetchPointUsage(account.cookies, { startAt, endAt, page, limit });
        }
        return await dumate.fetchPointUsageOps(account.cookies, { startAt, endAt, page, limit });
      }
      return await dumate.fetchPointBills(account.cookies, {
        startAt,
        endAt,
        page,
        limit,
        changeType: args && args.changeType,
      });
    } catch (e) {
      if (e && e.signIn === 'expired') {
        await accounts.update((current) => accounts.markInvalid(current, account.uid));
      }
      throw e;
    }
  },

  'ui.toggle_account': async (args) => {
    const uid = String((args && args.uid) || '');
    const enabled = !(args && args.enabled === false);
    const found = await accounts.update((list) => {
      const target = accounts.find(list, uid);
      if (!target) return false;
      target.enabled = enabled;
      return true;
    });
    if (!found) throw new Error('账号不存在');
    return { ok: true, uid, enabled };
  },

  'ui.move_account': async (args) => {
    const uid = String((args && args.uid) || '');
    const direction = String((args && args.direction) || '');
    const result = await accounts.update((list) => accounts.move(list, uid, direction));
    if (!result.ok) {
      throw new Error(result.reason === 'not_found' ? '账号不存在' : '方向只能是 top / up / down');
    }
    return { ok: true, moved: result.moved };
  },

  'ui.reset_model_cooldown': async (args) => {
    const uid = String((args && args.uid) || '');
    const raw = String((args && args.model) || '');
    // 冷却按上游 id 落盘；页面传回的是上游 id，也兼容用暴露名重置
    const resolved = resolveModel(raw);
    const model = resolved ? resolved.id : raw;
    const found = await accounts.update((list) => {
      const target = accounts.find(list, uid);
      if (!target) return false;
      if (!target.modelCooldowns || typeof target.modelCooldowns !== 'object' || Array.isArray(target.modelCooldowns)) target.modelCooldowns = {};
      if (model) delete target.modelCooldowns[model];
      else target.modelCooldowns = {};
      return true;
    });
    if (!found) throw new Error('账号不存在');
    return { ok: true, uid: String(uid).slice(-4), model, resetAll: !model };
  },

  'ui.remove_account': async (args) => {
    const uid = String((args && args.uid) || '');
    const removed = await accounts.update((list) => {
      const index = list.findIndex((account) => String(account.uid) === uid);
      if (index < 0) return false;
      list.splice(index, 1);
      return true;
    });
    if (!removed) throw new Error('账号不存在');
    return { ok: true, removed: uid };
  },

  'ui.logs': async () => ({ logs: LOG_RING.slice(-200), calls: calllog.list() }),

  'ui.clear_logs': async (args) => {
    const kind = String((args && args.kind) || 'all');
    if (kind !== 'request') LOG_RING.length = 0;
    if (kind !== 'system') await calllog.clear();
    return { ok: true, kind };
  },
};

// ── 分发 ──────────────────────────────────────────────────────

const CALL_METHODS = ['tool.invoke', 'hook.invoke', 'ui.invoke'];
const CONFIG_HANDLERS = new Set(['ui.save_config', 'ui.set_api_key', 'tools.start', 'tools.stop', 'hooks.app_started', 'hooks.request_started']);
let configChain = Promise.resolve();

async function handleHostRequest(id, method, params) {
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
    .then(async () => {
      await storageReady;
      if (accounts.storageError() && name !== 'ui.state' && name !== 'tools.status') {
        const error = new Error(`账号存储错误：${accounts.storageError()}`);
        error.code = 'STORAGE_ERROR';
        throw error;
      }
      if (CONFIG_HANDLERS.has(name)) {
        const pending = configChain.catch(() => {}).then(() => handler(params.args || {}));
        configChain = pending.catch(() => {});
        return pending;
      }
      return handler(params.args || {});
    })
    .then((result) => send({ jsonrpc: '2.0', id, result: result === undefined ? null : result }))
    .catch((error) =>
      send({
        jsonrpc: '2.0',
        id,
        error: { code: (error && error.code) || 'PLUGIN_ERROR', message: String((error && error.message) || error) },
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

async function trimStoredCookies() {
  let changed = false;
  await accounts.update((list) => {
    for (const account of list) {
      if (account.cooldownUntil) {
        account.cooldownUntil = 0;
        changed = true;
      }
      const before = Array.isArray(account.cookies) ? account.cookies.length : 0;
      const kept = dumate.filterCookies(account.cookies || []);
      if (kept.length !== before) {
        account.cookies = kept;
        changed = true;
      }
    }
  });
  if (changed) accounts.log('info', '已清理旧版账号级冷却并裁剪账号 Cookie');
}

store.attach(hostCall);
storageReady = (async () => {
  const warmed = await accounts.warm();
  if (warmed.storageError) {
    accounts.log('error', `账号存储初始化失败，网关保持停止：${warmed.storageError}`);
    return;
  }
  try {
    await accounts.update((list) => {
      if (accounts.backfillTimes(list)) return true;
      return false;
    });
    await trimStoredCookies();
  } catch (error) {
    accounts.reportStorageError(error);
    accounts.log('error', `账号存储启动整理失败，网关保持停止：${error.message}`);
    return;
  }
  try {
    calllog.load();
  } catch (error) {
    accounts.log('warn', `读取调用日志失败：${error.message}`);
  }
  try {
    const cfg = config.read();
    accounts.log('info', `插件进程启动，网关端口 ${cfg.port || config.DEFAULTS.port}，自动启动 ${cfg.autoStart !== false ? '开' : '关'}`);
    if (cfg.autoStart !== false) {
      await startGateway();
    } else {
      await registerProvider(gateway.port() || cfg.port || config.DEFAULTS.port);
    }
  } catch (error) {
    accounts.log('error', `读取配置失败：${error.message}`);
  }
})();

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
  gateway.stop()
    .then(() => calllog.flush())
    .finally(() => process.exit(0));
}

rl.on('close', shutdown);
// 宿主用信号结束插件时也要把日志刷完（SIGKILL 无解，属已知边界）
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);