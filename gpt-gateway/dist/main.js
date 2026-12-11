'use strict';

/**
 * 插件 runtime 入口。
 *
 * 宿主通过 stdin/stdout 上的 NDJSON JSON-RPC 调用：
 *   method 固定是 tool.invoke / hook.invoke / ui.invoke，handler 在 params.handler。
 *
 * fork 自 pojia-gateway 的 dist/main.js（MIT），按本插件需求精简。
 */

const readline = require('readline');
const fs = require('fs');
const path = require('path');

const gateway = require('../lib/gateway');
const config = require('../lib/config');
const begamob = require('../lib/begamob');
const goatchat = require('../lib/goatchat');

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

/** 调宿主能力（如 host.log），等应答；30s 超时兜底避免永久挂起。 */
function hostCall(method, params) {
  const id = 'host-' + ++hostSeq;
  return new Promise((resolve, reject) => {
    hostPending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params: params || {} });
    setTimeout(() => {
      if (hostPending.has(id)) {
        hostPending.delete(id);
        reject(new Error(`宿主方法 ${method} 超时`));
      }
    }, 30000);
  });
}

function handleHostResponse(msg) {
  const pending = hostPending.get(msg.id);
  if (!pending) return;
  hostPending.delete(msg.id);
  if (msg.error) pending.reject(new Error(msg.error.message || '宿主调用失败'));
  else pending.resolve(msg.result);
}

function log(level, message) {
  hostCall('host.log', { level, message: String(message) }).catch(() => {
    try {
      process.stderr.write(`[${level}] ${message}\n`);
    } catch (e) {
      // 忽略
    }
  });
}

// ── 提供商注册（宿主 1.0.7 起清单不再声明 contributes.providers） ──

/** 提供商局部 ID；宿主落库后全局 ID 为 plugin:<插件ID>:<此值>，与旧版清单声明一致。 */
const PROVIDER_ID = 'aigateway-local';
const PROVIDER_NAME = 'GPT 网关（插件内置）';

/**
 * 把本机网关注册为宿主可用的 OpenAI 兼容提供商。
 * 旧版宿主没有 host.providers.register，调用失败只记日志，不影响网关启停。
 */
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

// ── 网关启停（保存配置后重启共用） ───────────────────────────

// 用户主动停止后置位：hooks 不再自动拉起，需 tools.start / 保存配置 / 重启进程才恢复。
let stoppedByUser = false;

async function startGateway() {
  const cfg = config.read();
  gateway.setApiKeys(cfg.apiKeys || []);
  const host = cfg.lanMode ? '0.0.0.0' : '127.0.0.1';
  const result = await gateway.start(cfg.port || 8917, cfg.apiKeys || [], host);
  await registerProvider(result.port);
  return result;
}

async function restartGateway() {
  await gateway.stop();
  return startGateway();
}

/**
 * 钩子专用：autoStart 开着且网关不在跑时按需启动。
 * 幂等（gateway.start 内部并发去重），失败不抛给钩子调用方。
 */
async function ensureGateway() {
  if (stoppedByUser) return { running: false, skipped: 'stoppedByUser' };
  const cfg = config.read();
  if (cfg.autoStart === false) return { running: false, skipped: 'autoStart=off' };
  if (gateway.isRunning()) return { running: true };
  const result = await startGateway();
  return { running: true, port: result.port };
}

// ── handler ───────────────────────────────────────────────────

const handlers = {
  'tools.status': async () => {
    const cfg = config.read();
    return {
      running: gateway.isRunning(),
      port: gateway.port() || cfg.port || 8917,
      host: gateway.host(),
      models: gateway.MODEL_LIST.map((m) => m.id),
      lanMode: !!cfg.lanMode,
      nudgeEnabled: cfg.nudgeEnabled !== false,
    };
  },

  'tools.start': async (args) => {
    const cfg = config.read();
    const port = Number(args && args.port) || cfg.port || 8917;
    if (args && args.port) config.write({ port });
    stoppedByUser = false;
    gateway.setApiKeys(cfg.apiKeys || []);
    const host = cfg.lanMode ? '0.0.0.0' : '127.0.0.1';
    const result = await gateway.start(port, cfg.apiKeys || [], host);
    await registerProvider(result.port);
    return {
      ok: true,
      port: result.port,
      host: result.host,
      baseUrl: `http://127.0.0.1:${result.port}/v1`,
    };
  },

  'tools.stop': async () => {
    const result = await gateway.stop();
    stoppedByUser = true;
    return { ok: true, stopped: result.stopped };
  },

  // ── 钩子（插件清单声明的生命周期入口）──

  // app.started：宿主启动即拉起本插件进程；网关启动交给进程启动逻辑的 autoStart，这里只透出状态。
  'hooks.app_started': async () => {
    try {
      const info = await ensureGateway();
      log('info', `app.started 钩子：${JSON.stringify(info)}`);
      return info;
    } catch (e) {
      log('error', `app.started 钩子启动网关失败：${e.message}`);
      return { running: false, error: e.message };
    }
  },

  // agent.request.started：每轮模型请求前的按需看护，覆盖进程存活但网关未跑的情况。
  'hooks.request_started': async () => {
    try {
      return await ensureGateway();
    } catch (e) {
      log('error', `request.started 钩子启动网关失败：${e.message}`);
      return { running: false, error: e.message };
    }
  },

  // 文生图专用工具：直连 goatchat，不经宿主「生图模型」设置，区别于内置 generateImage。
  // 返回图链 + markdown + 落盘路径；图片本体不走 RPC（单行 4MB 限制），base64 不回传。
  // 落盘位置：工作区 generated-images/（与宿主内置 generateImage 同约定）；插件进程的
  // ~/workspace 是 rootfs 隔离目录，直写会丢，所以先写数据目录临时文件再用 host.fs.copy
  // 复制到真实工作区（writeBinary 有 1MB 上限，copy 没有）。
  'tools.gptTextImage': async (args) => {
    const prompt = String((args && args.prompt) || '').trim();
    if (!prompt) throw new Error('生图提示词不能为空');
    const n = Math.max(1, Math.min(4, Math.floor(Number(args && args.n)) || 1));
    const save = (args && args.save) !== false;

    const imgs = await goatchat.generateImage(prompt, n);
    const markdown = imgs.map((img) => `![generated image](${gateway.toProxyUrl(img.url)})`).join('\n\n');

    const outDir = '~/workspace/generated-images';
    const tmpDir = path.join(config.dataDir(), 'tmp');
    const results = [];
    for (let i = 0; i < imgs.length; i++) {
      const item = {
        url: gateway.toProxyUrl(imgs[i].url),
        width: imgs[i].width,
        height: imgs[i].height,
        revised_prompt: imgs[i].revised_prompt,
      };
      if (save) {
        let tmpFile = null;
        try {
          const bin = await gateway.downloadImage(imgs[i].url);
          const mime = gateway.sniffImageMime(bin);
          const ext = mime === 'image/jpeg' ? 'jpg' : mime === 'image/webp' ? 'webp' : 'png';
          const name = `gen_${Date.now()}_${i}.${ext}`;
          fs.mkdirSync(tmpDir, { recursive: true });
          tmpFile = path.join(tmpDir, name);
          fs.writeFileSync(tmpFile, bin);
          await hostCall('host.fs.copy', {
            from: `data://tmp/${name}`,
            to: `${outDir}/${name}`,
            overwrite: true,
          });
          item.path = `${outDir}/${name}`;
        } catch (e) {
          item.save_error = String((e && e.message) || e);
        } finally {
          if (tmpFile) {
            try {
              fs.unlinkSync(tmpFile);
            } catch (e) {
              // 临时文件清理失败不阻断结果
            }
          }
        }
      }
      results.push(item);
    }

    return {
      ok: true,
      count: results.length,
      markdown,
      images: results,
      hint: '必须展示结果：把 markdown 字段原文贴进回复（聊天区会渲染），或调用 sendFile 发送 images[].path。不要只报成功就结束回合。单张约 10~60s，n>2 有超时风险，建议 n=1。一次调用只生成一次；效果不满意时只做差异分析并给出改进建议，等用户明确同意后再生成，禁止自行二次调用。',
    };
  },

  // ── 供配置页调用 ──

  'ui.state': async () => {
    const cfg = config.read();
    const identity = begamob.ensureIdentity();
    return {
      running: gateway.isRunning(),
      port: gateway.port() || cfg.port || 8917,
      host: gateway.host(),
      baseUrl: `http://127.0.0.1:${gateway.port() || cfg.port || 8917}/v1`,
      models: gateway.MODEL_LIST.map((m) => m.id),
      autoStart: cfg.autoStart !== false,
      lanMode: !!cfg.lanMode,
      nudgeEnabled: cfg.nudgeEnabled !== false,
      identityPrefix: String(identity.userId || '').slice(0, 8),
    };
  },

  'ui.get_config': async () => {
    const cfg = config.read();
    return {
      port: cfg.port || 8917,
      // 网关访问令牌是用户自设的本地凭据（非上游凭证），配置页需要回显供复制
      apiKeys: (cfg.apiKeys || []).join('\n'),
      lanMode: !!cfg.lanMode,
      autoStart: cfg.autoStart !== false,
      nudgeEnabled: cfg.nudgeEnabled !== false,
      nudgeText: cfg.nudgeText || config.DEFAULT_NUDGE_TEXT,
      defaultNudgeText: config.DEFAULT_NUDGE_TEXT,
    };
  },

  'ui.save_config': async (args) => {
    const a = args || {};
    const cfg = config.read();

    const port = Number(a.port) || cfg.port || 8917;
    if (port < 1 || port > 65535) throw new Error('端口必须在 1-65535 之间');

    const apiKeys = String(a.apiKeys || '')
      .split(/[\n,]+/)
      .map((k) => k.trim())
      .filter(Boolean);

    const lanMode = !!a.lanMode;
    if (lanMode && apiKeys.length === 0) {
      throw new Error('局域网模式必须设置访问令牌（0.0.0.0 上同机其他应用都能连）');
    }

    const nudgeEnabled = !!a.nudgeEnabled;
    const nudgeText = String(a.nudgeText || '').trim() || config.DEFAULT_NUDGE_TEXT;
    const autoStart = !!a.autoStart;

    config.write({ port, apiKeys, lanMode, autoStart, nudgeEnabled, nudgeText });
    stoppedByUser = false;
    const result = await restartGateway();
    log('info', `配置已保存，网关重启于 ${result.host}:${result.port}`);
    return {
      ok: true,
      port: result.port,
      host: result.host,
      baseUrl: `http://127.0.0.1:${result.port}/v1`,
    };
  },

  'ui.reset_identity': async () => {
    const identity = begamob.resetIdentity();
    log('info', 'begamob 随机身份已重置');
    return { ok: true, identityPrefix: String(identity.userId).slice(0, 8) };
  },

  'ui.test_image': async (args) => {
    const prompt = String((args && args.prompt) || '').trim();
    if (!prompt) throw new Error('提示词不能为空');
    const imgs = await goatchat.generateImage(prompt, 1);
    // 插件页是 https 虚拟域，CSP img-src 不允许 http:，代理 URL 在 <img> 里加载不了；
    // 改回 base64 由页面拼 data URL（单行 RPC 上限 4MB，测试图约 1-2MB，安全）
    const bin = await gateway.downloadImage(imgs[0].url);
    return {
      ok: true,
      b64: bin.toString('base64'),
      mime: gateway.sniffImageMime(bin),
      width: imgs[0].width,
      height: imgs[0].height,
    };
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
    send({
      jsonrpc: '2.0',
      id: 'crash-' + Date.now(),
      error: { code: 'PLUGIN_UNCAUGHT', message: String((e && e.stack) || e) },
    });
  } catch (x) {
    // 忽略
  }
});

process.on('unhandledRejection', (reason) => {
  try {
    send({
      jsonrpc: '2.0',
      id: 'reject-' + Date.now(),
      error: { code: 'PLUGIN_UNHANDLED', message: String((reason && reason.message) || reason) },
    });
  } catch (x) {
    // 忽略
  }
});

// 自动启动：插件启用即提供服务（autoStart 可关）
try {
  const cfg = config.read();
  // 先注册提供商，使条目在网关启动前就出现在设置里；重复注册只刷新路由字段。
  registerProvider(gateway.port() || cfg.port || 8917);
  if (cfg.autoStart !== false) {
    startGateway().catch((e) => log('error', `网关自动启动失败：${e.message}`));
  }
} catch (e) {
  log('error', `读取配置失败：${e.message}`);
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
  } catch (e) {
    // 单条消息异常不影响后续
  }
});

rl.on('close', () => {
  gateway.stop().finally(() => process.exit(0));
});
