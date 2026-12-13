'use strict';

/**
 * 插件 runtime 入口。
 *
 * 宿主通过 stdin/stdout 上的 NDJSON JSON-RPC 单行消息调用：
 *   method 固定是 tool.invoke / hook.invoke / ui.invoke 三者之一，
 *   handler 名在 params.handler，参数在 params.args。
 *
 * fork 自 pojia-gateway 的 dist/main.js（MIT），按单供应商（Meoo）收敛。
 */

const readline = require('readline');

const registry = require('../lib/registry');
const accounts = require('../lib/accounts');
const gateway = require('../lib/gateway');
const config = require('../lib/config');
const meoo = require('../providers/meoo');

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

/** 调宿主能力，等应答。timeoutMs 供长耗时方法放宽，默认 30s。 */
function hostCall(method, params, timeoutMs = 30000) {
  const id = 'host-' + ++hostSeq;
  return new Promise((resolve, reject) => {
    hostPending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params: params || {} });
    setTimeout(() => {
      if (hostPending.has(id)) {
        hostPending.delete(id);
        reject(new Error(`宿主方法 ${method} 超时`));
      }
    }, timeoutMs);
  });
}

function handleHostResponse(msg) {
  const pending = hostPending.get(msg.id);
  if (!pending) return;
  hostPending.delete(msg.id);
  if (msg.error) pending.reject(new Error(msg.error.message || '宿主调用失败'));
  else pending.resolve(msg.result);
}

// 最近日志环形缓冲（仅内存，供页面「最近日志」查看；不落盘）
const LOG_RING = [];
const LOG_RING_MAX = 500;
function ringLog(level, message) {
  LOG_RING.push({ t: Date.now(), level: String(level || 'info'), message: String(message || '') });
  if (LOG_RING.length > LOG_RING_MAX) LOG_RING.splice(0, LOG_RING.length - LOG_RING_MAX);
}

accounts.setLogSink((level, message) => {
  const msg = scrubLog(message);
  ringLog(level, msg);
  // host.log 是单向通知，不等应答，避免高频日志堆积定时器
  try {
    send({ jsonrpc: '2.0', id: 'log-' + ++hostSeq, method: 'host.log', params: { level, message: msg } });
  } catch (e) {
    try {
      process.stderr.write(`[${level}] ${msg}\n`);
    } catch (e2) {}
  }
});

// 日志出口脱敏：凭证类键值一概打码，不落进日志 tab / 宿主日志
function scrubLog(text) {
  return String(text || '')
    .replace(/((?:access_token|accessToken|refresh_token|refreshToken|authorization_code|authorizationCode)[\s"':=]{1,3})[\w\-.+/=]{8,}/g, '$1[redacted]')
    .replace(/((?:token|session|sessionid|cookie|api[_-]?key|apikey|secret|password|passwd)[\s"':=]{1,3})[\w\-.+/=%]{8,}/gi, '$1[redacted]');
}

// ── 供应商装配 ────────────────────────────────────────────────

function bootProviders() {
  try {
    registry.register(meoo);
  } catch (e) {
    accounts.log('error', `注册 meoo 失败：${e.message}`);
  }
  registry.loadPool();
  accounts.log('info', `已注册 meoo 供应商，账号 ${registry.listAccounts('meoo').length} 个`);
}

// ── 网关启停 ──────────────────────────────────────────────────

// 提供商局部 ID；宿主落库后全局 ID 为 plugin:<插件ID>:<此值>。
const PROVIDER_ID = 'meoo-local';
const PROVIDER_NAME = '秒悟网关（插件内置）';

/**
 * 把本机网关注册为宿主可用的 OpenAI 兼容提供商。
 * 宿主 1.0.7 起清单不再声明 contributes.providers，改由插件运行时调
 * host.providers.register；旧版宿主没有该方法，失败只记日志，不影响网关启停。
 */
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

let stoppedByUser = false;

async function startGateway() {
  const cfg = config.read();
  gateway.setApiKeys(cfg.apiKeys || []);
  const host = cfg.lanMode ? '0.0.0.0' : '127.0.0.1';
  const result = await gateway.start(cfg.port || gateway.DEFAULT_PORT, cfg.apiKeys || [], host);
  await registerProvider(result.port);
  return result;
}

async function ensureGateway() {
  if (stoppedByUser) return { running: false, skipped: 'stoppedByUser' };
  const cfg = config.read();
  if (cfg.autoStart === false) return { running: false, skipped: 'autoStart=off' };
  if (gateway.isRunning()) return { running: true };
  const result = await startGateway();
  return { running: true, port: result.port };
}

// 进行中的设备授权会话
let deviceSession = null;

// ── handler ───────────────────────────────────────────────────

const handlers = {
  'tools.status': async () => {
    const cfg = config.read();
    const list = registry.listAccounts('meoo');
    return {
      running: gateway.isRunning(),
      port: gateway.port() || cfg.port || gateway.DEFAULT_PORT,
      provider: 'meoo',
      accounts: list.length,
      enabled: list.filter((a) => a.enabled !== false).length,
    };
  },

  'tools.start': async (args) => {
    const cfg = config.read();
    const port = Number(args && args.port) || cfg.port || gateway.DEFAULT_PORT;
    if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('端口必须在 1-65535 之间');
    stoppedByUser = false;
    gateway.setApiKeys(cfg.apiKeys || []);
    const host = cfg.lanMode ? '0.0.0.0' : '127.0.0.1';
    const result = await gateway.start(port, cfg.apiKeys || [], host);
    await registerProvider(result.port);
    config.write(Object.assign({}, cfg, { port }));
    return { ok: true, port: result.port, host: result.host, baseUrl: `http://${result.host}:${result.port}/v1` };
  },

  'tools.stop': async () => {
    const result = await gateway.stop();
    stoppedByUser = true;
    return { ok: true, stopped: result.stopped };
  },

  // ── 钩子 ──

  'hooks.app_started': async () => {
    try {
      const info = await ensureGateway();
      accounts.log('info', `app.started 钩子：${JSON.stringify(info)}`);
      return info;
    } catch (e) {
      accounts.log('error', `app.started 钩子启动网关失败：${e.message}`);
      return { running: false, error: e.message };
    }
  },

  'hooks.request_started': async () => {
    try {
      return await ensureGateway();
    } catch (e) {
      accounts.log('error', `request.started 钩子启动网关失败：${e.message}`);
      return { running: false, error: e.message };
    }
  },

  'tools.models': async () => {
    const account = registry.pickAccount('meoo');
    if (!account) return { providers: [{ provider: 'meoo', name: gateway.OWNER, error: '没有账号', models: [] }] };
    try {
      const list = await meoo.fetchModels(account);
      return { providers: [{ provider: 'meoo', name: gateway.OWNER, models: list }] };
    } catch (e) {
      return { providers: [{ provider: 'meoo', name: gateway.OWNER, error: e.message, models: [] }] };
    }
  },

  // ── 账号 ──

  'tools.accounts': async () => ({
    providers: [
      {
        provider: 'meoo',
        name: gateway.OWNER,
        accounts: registry.listAccounts('meoo').map((a) => accountView(a)),
      },
    ],
  }),

  'tools.add_account': async (args) => {
    const raw = String((args && args.credentials) || '');
    const list = meoo.importCredentials(raw);
    if (list.length === 0) throw new Error('没有解析出任何账号（需粘贴含 apiKey / projectAk / cookie 的 JSON）');
    for (const account of list) registry.addAccount(account);
    return { ok: true, added: list.length, accounts: list.map((a) => ({ uid: a.uid, nickname: a.nickname })) };
  },

  'tools.remove_account': async (args) => {
    const uid = String((args && args.uid) || '');
    registry.removeAccount('meoo', uid);
    return { ok: true };
  },

  'tools.refresh_credit': async () => {
    const results = [];
    for (const account of registry.listAccounts('meoo')) {
      try {
        const credit = await meoo.fetchCredit(account);
        account.credit = credit.credit;
        account.creditText = credit.creditText || '';
        account.creditAt = Date.now();
        results.push({ uid: account.uid, ok: true, credit: credit.credit, creditText: credit.creditText });
      } catch (e) {
        results.push({ uid: account.uid, ok: false, error: e.message });
      }
    }
    registry.savePool();
    return { results };
  },

  'tools.checkin': async () => {
    const results = [];
    for (const account of registry.listAccounts('meoo')) {
      try {
        const r = await meoo.checkin(account);
        if (r.ok) account.checkinAt = Date.now();
        results.push({ uid: account.uid, ok: r.ok, message: r.message, unsupported: !!r.unsupported });
      } catch (e) {
        results.push({ uid: account.uid, ok: false, message: e.message });
      }
    }
    registry.savePool();
    return { results };
  },

  // ── 供配置页调用 ──

  'ui.providers': async () => ({
    providers: [
      {
        id: 'meoo',
        name: gateway.OWNER,
        capabilities: ['creditRefresh', 'checkin'],
        accounts: registry.listAccounts('meoo').length,
        loginKind: 'device',
        canWebLogin: true,
      },
    ],
  }),

  'ui.accounts': async () => ({
    accounts: registry.listAccounts('meoo').map((a) => accountView(a)),
  }),

  'ui.state': async () => {
    const cfg = config.read();
    return {
      running: gateway.isRunning(),
      port: gateway.port() || cfg.port || gateway.DEFAULT_PORT,
      host: gateway.host(),
      baseUrl: `http://${gateway.host()}:${gateway.port() || cfg.port || gateway.DEFAULT_PORT}/v1`,
      apiKeys: (cfg.apiKeys || []).length,
      lanMode: !!cfg.lanMode,
      autoStart: cfg.autoStart !== false,
      strategy: config.getStrategy('meoo'),
    };
  },

  'ui.get_config': async () => {
    const cfg = config.read();
    return {
      port: cfg.port || gateway.DEFAULT_PORT,
      apiKeys: (cfg.apiKeys || []).join('\n'),
      lanMode: !!cfg.lanMode,
      autoStart: cfg.autoStart !== false,
    };
  },

  'ui.save_config': async (args) => {
    const a = args || {};
    const cfg = config.read();
    const port = Number(a.port) || cfg.port || gateway.DEFAULT_PORT;
    if (port < 1 || port > 65535) throw new Error('端口必须在 1-65535 之间');
    const apiKeys = String(a.apiKeys || '').split(/[\n,]+/).map((k) => k.trim()).filter(Boolean);
    const lanMode = !!a.lanMode;
    if (lanMode && apiKeys.length === 0) throw new Error('局域网模式必须设置访问令牌');

    config.write({ port, apiKeys, lanMode, autoStart: !!a.autoStart });
    stoppedByUser = false;
    await gateway.stop();
    const result = await startGateway();
    return { ok: true, port: result.port, host: result.host, baseUrl: `http://${result.host}:${result.port}/v1` };
  },

  'ui.logs': async () => ({ logs: LOG_RING.slice(-LOG_RING_MAX) }),

  'ui.clear_logs': async () => {
    LOG_RING.length = 0;
    return { ok: true };
  },

  'ui.set_api_keys': async (args) => {
    const raw = args && args.keys;
    const list = Array.isArray(raw) ? raw : String(raw || '').split(/[,;\n]/);
    const keys = [];
    for (const item of list) {
      const key = String(item || '').trim();
      if (!key) continue;
      if (key.length > 128) throw new Error('密钥过长（最多 128 字符）');
      if (!keys.includes(key)) keys.push(key);
    }
    if (keys.length > 10) throw new Error('最多 10 个密钥');
    const cfg = config.read();
    config.write(Object.assign({}, cfg, { apiKeys: keys }));
    gateway.setApiKeys(keys);
    return { ok: true, count: keys.length };
  },

  'ui.set_provider_enabled': async (args) => {
    config.setEnabled('meoo', !!(args && args.enabled));
    return { ok: true, disabled: !(args && args.enabled) };
  },

  'ui.set_strategy': async (args) => {
    const strategy = String((args && args.strategy) || '');
    config.setStrategy('meoo', strategy);
    return { ok: true, strategy: config.getStrategy('meoo') };
  },

  'ui.set_account_enabled': async (args) => {
    const uid = String((args && args.uid) || '');
    const enabled = !!(args && args.enabled);
    const account = registry.listAccounts('meoo').find((a) => a.uid === uid);
    if (!account) throw new Error(`账号不存在：${uid}`);
    account.enabled = enabled;
    registry.savePool();
    return { ok: true, uid, enabled };
  },

  'ui.refresh_accounts': async () => {
    registry.loadPool();
    const list = registry.listAccounts('meoo');
    let creditOk = 0;
    let checkinOk = 0;
    for (const account of list) {
      try {
        const credit = await meoo.fetchCredit(account);
        account.credit = credit.credit;
        account.creditText = credit.creditText || '';
        account.creditAt = Date.now();
        account.valid = 'ok';
        account.checkedAt = Date.now();
        creditOk++;
      } catch (e) {
        if (isAuthFailure(e)) {
          account.valid = 'invalid';
          account.checkedAt = Date.now();
        }
      }
      if (account.enabled !== false) {
        try {
          const r = await meoo.checkin(account);
          if (r.ok) {
            account.checkinAt = Date.now();
            checkinOk++;
          }
        } catch (e) {}
      }
    }
    registry.savePool();
    return { accounts: list.map((a) => accountView(a)), summary: { total: list.length, creditOk, checkinOk } };
  },

  // ── 登录：设备授权 ──

  'ui.device_start': async () => {
    const sessionId = await meoo.deviceSessionCreate();
    deviceSession = { sessionId };
    return { url: meoo.loginPageUrl(sessionId), state: sessionId };
  },

  'ui.device_poll': async () => {
    if (!deviceSession) throw new Error('没有进行中的设备授权，请重新开始');
    const r = await meoo.deviceSessionPoll(deviceSession.sessionId);
    if (r.status === 'approved') {
      const account = meoo.accountFromDevice(r);
      registry.addAccount(account);
      deviceSession = null;
      return { status: 'success', uid: account.uid, nickname: account.nickname };
    }
    if (r.status === 'expired' || r.status === 'denied') {
      deviceSession = null;
      return { status: r.status };
    }
    return { status: r.status || 'pending' };
  },

  'ui.device_cancel': async () => {
    deviceSession = null;
    return { ok: true };
  },

  // ── 登录：网页 Cookie ──

  'ui.login_with_cookie': async (args) => {
    const cookie = String((args && args.cookie) || '').trim();
    if (!cookie) throw new Error('Cookie 不能为空');
    const account = await meoo.loadAccountFromCookie(cookie);
    registry.addAccount(account);
    return { ok: true, uid: account.uid, nickname: account.nickname };
  },

  // ── 项目凭证：显式开通 / 复用 ──

  'ui.ensure_project': async () => {
    // 对每个已登录账号（有个人 AK、尚无项目 AK）开通或复用项目凭证，回写 secret
    const list = registry.listAccounts('meoo');
    const results = [];
    for (const account of list) {
      const cred = meoo.parse(account);
      if (!cred) {
        results.push({ uid: account.uid, ok: false, message: '凭证无法解析' });
        continue;
      }
      if (!cred.apiKey) {
        results.push({ uid: account.uid, ok: false, message: '没有个人 AK，无法开通项目' });
        continue;
      }
      if (cred.projectAk) {
        results.push({ uid: account.uid, ok: true, message: '已有项目凭证', project: cred.project, reused: true });
        continue;
      }
      try {
        const r = await meoo.ensureProjectAk(account);
        const secret = JSON.parse(account.secret || '{}');
        secret.projectAk = r.projectAk;
        secret.project = r.project || '';
        account.secret = JSON.stringify(secret);
        registry.savePool();
        results.push({ uid: account.uid, ok: true, message: r.reused ? '复用已有项目' : '项目已开通', project: r.project, reused: r.reused });
      } catch (e) {
        results.push({ uid: account.uid, ok: false, message: e.message });
      }
    }
    return { results };
  },

  // ── 模型白名单 ──

  'ui.provider_models': async () => {
    const account = registry.pickAccount('meoo');
    if (!account) throw new Error('没有可用账号，先添加或启用一个账号');
    const list = await meoo.fetchModels(account);
    return {
      provider: 'meoo',
      models: (list || []).map((m) => ({ id: m.id, name: m.name || m.id, contextWindow: m.contextWindow || 0 })),
      selected: config.getModels('meoo'),
    };
  },

  'ui.set_models': async (args) => {
    const models = Array.isArray(args && args.models) ? args.models : [];
    config.setModels('meoo', models);
    return { ok: true, count: config.getModels('meoo').length };
  },
};

// ── 辅助 ──────────────────────────────────────────────────────

function accountView(a) {
  return {
    uid: a.uid,
    nickname: a.nickname,
    enabled: a.enabled !== false,
    credit: a.credit,
    creditText: a.creditText,
    checkedInToday: isCheckedInToday(a),
    valid: a.valid || '',
    checkedAt: a.checkedAt || 0,
    hasProjectAk: !!(a.secret && /"projectAk"\s*:\s*"[^"]+"/.test(a.secret)),
    hasCookie: !!(a.secret && /"cookie"\s*:\s*"[^"]+"/.test(a.secret)),
  };
}

function isCheckedInToday(account) {
  if (!account || !account.checkinAt) return false;
  const d = new Date(account.checkinAt);
  const now = new Date();
  return d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
}

function isAuthFailure(err) {
  if (!err) return false;
  if (err.signIn === 'expired') return true;
  const msg = String((err && err.message) || err);
  return /HTTP 40[13]\b/.test(msg) || /登录已失效/.test(msg);
}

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
      send({ jsonrpc: '2.0', id, error: { code: 'PLUGIN_ERROR', message: String((error && error.message) || error) } }),
    );
}

// ── 启动 ──────────────────────────────────────────────────────

process.on('uncaughtException', (e) => {
  try {
    send({ jsonrpc: '2.0', id: 'crash-' + Date.now(), error: { code: 'PLUGIN_UNCAUGHT', message: String((e && e.stack) || e) } });
  } catch (x) {}
});

process.on('unhandledRejection', (reason) => {
  try {
    send({ jsonrpc: '2.0', id: 'reject-' + Date.now(), error: { code: 'PLUGIN_UNHANDLED', message: String((reason && reason.message) || reason) } });
  } catch (x) {}
});

bootProviders();

try {
  // 先注册提供商，使条目在网关启动前就出现在设置里；重复注册只刷新路由字段。
  registerProvider(gateway.port() || config.read().port || gateway.DEFAULT_PORT);
  startGateway().catch((e) => {
    accounts.log('error', `网关自动启动失败：${e.message}`);
  });
} catch (e) {
  accounts.log('error', `读取配置失败：${e.message}`);
}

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
  } catch (e) {}
});

rl.on('close', () => {
  gateway.stop().finally(() => process.exit(0));
});
