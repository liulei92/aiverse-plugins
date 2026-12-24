'use strict';

/**
 * 插件 runtime 入口。
 *
 * 宿主通过 stdin/stdout 上的 NDJSON JSON-RPC 调用：
 *   method 固定是 tool.invoke / hook.invoke / ui.invoke，handler 在 params.handler。
 *
 * fork 自 gpt-gateway 的 dist/main.js（MIT）：宿主通道、网关启停、钩子看护照抄，
 * 去掉文本对话与 gptTextImage 工具，换成星辰凭证配置与生图测试。
 */

const readline = require('readline');

const gateway = require('../lib/gateway');
const config = require('../lib/config');
const teleai = require('../lib/teleai');
const teleaiVideo = require('../lib/teleai-video');
const logger = require('../lib/logger');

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
  const text = String(message);
  logger.write(level, text);
  hostCall('host.log', { level, message: text }).catch(() => {
    try {
      process.stderr.write(`[${level}] ${text}\n`);
    } catch (e) {
      // 忽略
    }
  });
}

// ── 提供商注册（清单与运行时双写：旧宿主按清单建条目，新宿主靠运行时刷新端口） ──

/** 提供商局部 ID；宿主落库后全局 ID 为 plugin:<插件ID>:<此值>，与旧版清单声明一致。 */
const PROVIDER_ID = 'teleai-local';
const PROVIDER_NAME = '星辰网关（插件内置）';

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

// ── 网关启停（保存配置后重启共用） ─────────────────────────────

// 用户主动停止后置位：hooks 不再自动拉起，需 tools.start / 保存配置 / 重启进程才恢复。
let stoppedByUser = false;

async function startGateway() {
  const cfg = config.read();
  // 局域网模式强制令牌：复用星辰 API Key（0.0.0.0 上同机其他应用都能连，须凭 key 访问）
  gateway.setApiKeys(cfg.lanMode && cfg.apiKey ? [cfg.apiKey] : []);
  const host = cfg.lanMode ? '0.0.0.0' : '127.0.0.1';
  const result = await gateway.start(cfg.port || 8927, cfg.lanMode && cfg.apiKey ? [cfg.apiKey] : [], host);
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
      port: gateway.port() || cfg.port || 8927,
      host: gateway.host(),
      models: gateway.MODEL_LIST.map((m) => m.id),
      autoStart: cfg.autoStart !== false,
      lanMode: !!cfg.lanMode,
    };
  },

  'tools.start': async (args) => {
    const cfg = config.read();
    const port = Number(args && args.port) || cfg.port || 8927;
    if (args && args.port) config.write({ port });
    stoppedByUser = false;
    gateway.setApiKeys(cfg.lanMode && cfg.apiKey ? [cfg.apiKey] : []);
    const host = cfg.lanMode ? '0.0.0.0' : '127.0.0.1';
    const result = await gateway.start(port, cfg.lanMode && cfg.apiKey ? [cfg.apiKey] : [], host);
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

  // ── 星辰文生图工具（Agent 可调用）──

  'tools.xingImage': async (args) => {
    const a = args || {};
    const prompt = String(a.prompt || '').trim();
    if (!prompt) throw new Error('prompt 不能为空');

    const n = Math.max(1, Math.min(4, Number(a.n) || 1));
    const size = String(a.size || '1024x1024');
    const quality = ['lowres', 'midres', 'highres', 'normal'].includes(a.quality) ? a.quality : 'normal';
    const fmt = ['url', 'b64_json'].includes(a.response_format) ? a.response_format : 'url';

    const cfg = config.read();
    const opts = {
      n,
      quality,
      resolutionRatio: teleai.sizeToRatio(size),
      apiKey: cfg.apiKey || '',
      appId: cfg.appId || '',
      deviceUuid: cfg.deviceUuid || '',
    };

    logger.info(`tools.generate_image n=${n} size=${size} quality=${quality} fmt=${fmt} prompt=${prompt.slice(0, 40)}`);

    try {
      const imgs = await teleai.generateImage(prompt, opts);
      const data = [];
      for (const img of imgs) {
        if (fmt === 'b64_json') {
          const bin = await teleai.downloadImage(img.url);
          data.push({ b64_json: bin.toString('base64'), revised_prompt: img.revised_prompt });
        } else {
          data.push({ url: gateway.toProxyUrl(img.url), revised_prompt: img.revised_prompt });
        }
      }
      logger.info(`生图成功 ×${data.length}（${fmt}）`);
      return { created: Math.floor(Date.now() / 1000), data };
    } catch (e) {
      logger.error(`生图失败：${e.message}`);
      throw e;
    }
  },

  // ── 星辰视频生成工具（Agent 可调用）──

  // 视频生成常跑几十秒到几分钟，超过宿主 tool.invoke 的 120s 超时，
  // 所以拆成两个工具：提交拿 task_id，再用 xingVideoStatus 轮询。
  'tools.xingVideo': async (args) => {
    const a = args || {};
    const cfg = config.read();
    logger.info(`tools.xingVideo dur=${a.duration != null ? a.duration : 5} res=${a.resolution || '720P'} prompt=${String(a.prompt || '').slice(0, 40)}`);
    try {
      const r = await teleaiVideo.submitTask({
        prompt: a.prompt,
        duration: a.duration,
        resolution: a.resolution,
        ratio: a.ratio,
        seed: a.seed,
        first_frame_url: a.first_frame_url,
        last_frame_url: a.last_frame_url,
        prompt_extend: a.prompt_extend,
        watermark: a.watermark,
        audio: a.audio,
        apiKey: cfg.apiKey || '',
      });
      logger.info(`视频任务已提交 task_id=${r.taskId}`);
      return { task_id: r.taskId, task_status: r.taskStatus };
    } catch (e) {
      logger.error(`视频提交失败：${e.message}`);
      throw e;
    }
  },

  'tools.xingVideoStatus': async (args) => {
    const taskId = String((args && args.task_id) || '').trim();
    if (!taskId) throw new Error('task_id 不能为空');
    const cfg = config.read();
    const r = await teleaiVideo.pollTask(taskId, { apiKey: cfg.apiKey || '' });
    if (r.pending) return { task_id: taskId, task_status: r.status || 'PENDING' };
    logger.info(`视频任务完成 task_id=${taskId}`);
    return gateway.videoResult(taskId, r);
  },

  // ── 钩子（插件清单声明的生命周期入口）──

  // app.started：宿主启动即拉起本插件进程；网关启动交给进程启动逻辑的 autoStart，
  // 这里按需看护，覆盖进程已起但网关未跑的情况。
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

  // agent.request.started：每轮模型请求前的按需看护（gpt-gateway 1.0.1 同款修复）。
  'hooks.request_started': async () => {
    try {
      return await ensureGateway();
    } catch (e) {
      log('error', `request.started 钩子启动网关失败：${e.message}`);
      return { running: false, error: e.message };
    }
  },

  // ── 供配置页调用 ──

  'ui.state': async () => {
    const cfg = config.read();
    return {
      running: gateway.isRunning(),
      port: gateway.port() || cfg.port || 8927,
      host: gateway.host(),
      baseUrl: `http://127.0.0.1:${gateway.port() || cfg.port || 8927}/v1`,
      models: gateway.MODEL_LIST.map((m) => m.id),
      autoStart: cfg.autoStart !== false,
      lanMode: !!cfg.lanMode,
    };
  },

  'ui.get_config': async () => {
    const cfg = config.read();
    return {
      port: cfg.port || 8927,
      // 星辰凭证是用户自填的上游密钥，配置页需要回显供修改
      apiKey: cfg.apiKey || '',
      appId: cfg.appId || '',
      deviceUuid: cfg.deviceUuid || '',
      quality: cfg.quality || 'normal',
      autoStart: cfg.autoStart !== false,
      lanMode: !!cfg.lanMode,
    };
  },

  'ui.save_config': async (args) => {
    const a = args || {};
    const cfg = config.read();

    const port = Number(a.port) || cfg.port || 8927;
    if (port < 1 || port > 65535) throw new Error('端口必须在 1-65535 之间');

    const apiKey = String(a.apiKey || '').trim();
    const appId = String(a.appId || '').trim();
    if (!apiKey) throw new Error('星辰 API Key 不能为空');
    if (!appId) throw new Error('星辰 AppID 不能为空');

    const lanMode = !!a.lanMode;
    if (lanMode && !apiKey) {
      throw new Error('局域网模式必须设置访问令牌（复用星辰 API Key，0.0.0.0 上同机其他应用都能连）');
    }

    const quality = ['lowres', 'midres', 'highres', 'normal'].includes(a.quality) ? a.quality : 'normal';
    const autoStart = !!a.autoStart;

    config.write({ port, apiKey, appId, deviceUuid: String(a.deviceUuid || ''), quality, autoStart, lanMode });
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

  // 配置页生图测试：宿主 ui.invoke 超时 60s，生成常超时，所以拆成
  // 「提交」与「单次回查」两个短调用，由页面每 3s 轮询拼完整流程。
  'ui.test_image_start': async (args) => {
    const prompt = String((args && args.prompt) || '').trim();
    if (!prompt) throw new Error('提示词不能为空');
    const cfg = config.read();
    const started = await teleai.submitTask(prompt, {
      n: 1,
      quality: (args && args.quality) || cfg.quality || 'normal',
      apiKey: cfg.apiKey || '',
      appId: cfg.appId || '',
      deviceUuid: cfg.deviceUuid || '',
    });
    log('info', `生图测试已提交 seq_id=${started.seqId}`);
    return { ok: true, taskId: started.seqId };
  },

  'ui.test_poll': async (args) => {
    const taskId = String((args && args.taskId) || '').trim();
    if (!taskId) throw new Error('缺少 taskId');
    const cfg = config.read();
    const opts = { apiKey: cfg.apiKey || '', appId: cfg.appId || '', deviceUuid: cfg.deviceUuid || '' };
    const r = await teleai.pollTask(taskId, opts);
    if (r.pending) return { ok: true, status: 'pending' };
    // 出图后立即下载转 base64（https 页面不能引 http 图）
    const bin = await teleai.downloadImage(r.images[0]);
    log('info', `生图测试完成 ${Number(r.extra && r.extra.width) || '?'}x${Number(r.extra && r.extra.height) || '?'}`);
    return {
      ok: true,
      status: 'done',
      b64: bin.toString('base64'),
      mime: gateway.sniffImageMime(bin),
      width: Number(r.extra && r.extra.width) || 0,
      height: Number(r.extra && r.extra.height) || 0,
      revised_prompt: r.text || '',
    };
  },

  // 配置页视频测试：同样拆成「提交」与「单次回查」两个短调用，页面每 5s 轮询。
  // 视频不能在 RPC 里传 base64（单行 4MB 上限），完成后返回签名直链供页面 <video> 播放。
  'ui.test_video_start': async (args) => {
    const a = args || {};
    const cfg = config.read();
    const started = await teleaiVideo.submitTask({
      prompt: a.prompt,
      duration: a.duration,
      resolution: a.resolution,
      ratio: a.ratio,
      first_frame_url: a.first_frame_url,
      last_frame_url: a.last_frame_url,
      apiKey: cfg.apiKey || '',
    });
    log('info', `视频测试已提交 task_id=${started.taskId}`);
    return { ok: true, taskId: started.taskId };
  },

  'ui.test_video_poll': async (args) => {
    const taskId = String((args && args.taskId) || '').trim();
    if (!taskId) throw new Error('缺少 taskId');
    const cfg = config.read();
    const r = await teleaiVideo.pollTask(taskId, { apiKey: cfg.apiKey || '' });
    if (r.pending) return { ok: true, status: 'pending' };
    const usage = r.usage || {};
    log('info', `视频测试完成 task_id=${taskId}`);
    return {
      ok: true,
      status: 'done',
      video_url: teleaiVideo.buildSignedUrl(r.videoUrl),
      duration: Number(usage.output_video_duration) || 0,
      width: Number(usage.output_width) || 0,
      height: Number(usage.output_height) || 0,
      revised_prompt: r.actualPrompt || '',
    };
  },

  // ── 日志（配置页查看/清空） ──

  'ui.get_logs': async () => ({ ok: true, text: logger.read(200) }),

  'ui.clear_logs': async () => {
    logger.clear();
    return { ok: true };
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
    .catch((error) => {
      log('error', `handler ${name} 失败：${String((error && error.message) || error)}`);
      send({
        jsonrpc: '2.0',
        id,
        error: { code: 'PLUGIN_ERROR', message: String((error && error.message) || error) },
      });
    });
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
  log('info', `插件进程启动，网关端口 ${cfg.port || 8927}，自动启动 ${cfg.autoStart !== false ? '开' : '关'}`);
  // 先注册提供商，使条目在网关启动前就出现在设置里；重复注册只刷新路由字段。
  registerProvider(gateway.port() || cfg.port || 8927);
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
