#!/usr/bin/env node
'use strict';

// 剪贴板助手 · 插件进程入口（零依赖）
// 协议：NDJSON JSON-RPC 2.0 over stdin/stdout。
// 宿主 -> 插件：{jsonrpc,id,method:"tool.invoke"|"hook.invoke"|"ui.invoke",params:{handler,args}}
// 插件 -> 宿主：{jsonrpc,id,result|error}；工具内部再用 host.* 反向调用宿主能力。

const { createInterface } = require('node:readline');

const VERSION = '1.0.3';
const TIP_LIMIT = 30;               // 提示条总长硬上限（字符）
const MAX_CLIPBOARD_BYTES = 1024 * 1024;
const FEEDBACK_KEY = 'feedback.enabled';       // secrets 开关：'0' 关闭，缺失时回退旧键 notify.enabled
const LEGACY_NOTIFY_KEY = 'notify.enabled';

const SUPPORTED_METHODS = new Set(['tool.invoke', 'hook.invoke', 'ui.invoke']);

let hostSeq = 0;
const pending = new Map(); // host call id -> {resolve, reject}

function send(message) {
  process.stdout.write(JSON.stringify(message) + '\n');
}

function hostCall(method, params) {
  return new Promise((resolve, reject) => {
    const id = 'host-' + (++hostSeq);
    pending.set(id, { resolve, reject });
    send({ jsonrpc: '2.0', id, method, params: params ?? {} });
  });
}

class PluginError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code;
  }
}

// ---------- 提示条预览：预算分配 + 标点优先截断 ----------

const PUNCT = /[，。！？；：、,.!?;:…—\s"'"'）》】]]/;

function singleLine(text) {
  return text.replace(/\s+/g, ' ').trim();
}

function cutHead(text, n) {
  if (text.length <= n) return text;
  const slice = text.slice(0, n);
  let cut = 0;
  for (let i = Math.floor(n * 0.4); i < n; i++) {
    if (PUNCT.test(slice[i])) cut = i + 1;
  }
  return cut > 0 ? slice.slice(0, cut) : slice;
}

function cutTail(text, n) {
  if (text.length <= n) return text;
  const slice = text.slice(-n);
  let cut = 0;
  for (let i = n - 1; i >= Math.floor(n * 0.4); i--) {
    if (PUNCT.test(slice[i])) {
      cut = i + 1;
      break;
    }
  }
  return slice.slice(cut);
}

/**
 * 生成提示条文本，总长硬性 <= TIP_LIMIT。
 * 模板：已复制N字｜开始<头>…结束…<尾>
 * 预算 = 上限 - 模板固定部分，剩余对半分给首尾片段（各至少 3 字，标点优先）。
 */
function buildTip(rawText) {
  const chars = singleLine(rawText);
  const count = chars.length;
  const prefix = '已复制' + count + '字｜';
  const labels = '开始'.length + '结束'.length + 2; // 两个省略号
  const room = TIP_LIMIT - prefix.length - labels;
  if (room < 6) {
    return prefix + '复制完成';
  }
  if (chars.length <= room) {
    return prefix + '复制完成';
  }
  const headLen = Math.ceil(room / 2);
  const tailLen = room - headLen;
  const head = cutHead(chars, headLen);
  const tail = cutTail(chars, tailLen);
  return prefix + '开始' + head + '…结束…' + tail;
}

// ---------- 工具 handler ----------

async function copyTool(args) {
  const text = typeof args.text === 'string' ? args.text : '';
  if (!text.trim()) {
    throw new PluginError('PARAM_INVALID', 'text 为空，没有可复制的内容');
  }
  if (Buffer.byteLength(text, 'utf8') > MAX_CLIPBOARD_BYTES) {
    throw new PluginError('TOO_LARGE', '文本超过 1 MB，剪贴板放不下');
  }
  await hostCall('host.clipboard.write', { text });
  const tip = buildTip(text);
  if (await feedbackEnabled()) {
    // 首选对话内提示条（1.0.5-rc1 起宿主已挂载 PluginTipBanner）；失败时退回系统通知。
    let tipOk = false;
    try {
      await hostCall('host.tip', { text: tip });
      tipOk = true;
    } catch (e) {
      tipOk = false;
    }
    if (!tipOk) {
      try {
        await hostCall('host.notify', { title: '剪贴板助手', body: tip });
      } catch (e) {
        // 通知权限被拒/渠道关闭：不影响复制结果
      }
    }
  }
  return {
    message: '已写入剪贴板（' + text.length + ' 字符）',
    chars: text.length
  };
}

async function feedbackEnabled() {
  for (const key of [FEEDBACK_KEY, LEGACY_NOTIFY_KEY]) {
    try {
      const result = await hostCall('host.secrets.get', { key });
      const value = result && typeof result.value === 'string' ? result.value : '';
      if (value) return value !== '0';
    } catch (e) {
      // 读取失败按开启处理
      return true;
    }
  }
  return true;
}

async function readTool() {
  const result = await hostCall('host.clipboard.read', {});
  const text = result && typeof result.text === 'string' ? result.text : '';
  if (!text) {
    return {
      text: '',
      empty: true,
      message: '剪贴板为空，或 App 不在前台无法读取（Android 限制）。'
    };
  }
  return { text, chars: text.length };
}

const handlers = {
  'tools.copy': copyTool,
  'tools.read': readTool
};

// ---------- 协议循环 ----------

function handleRequest(id, method, params) {
  if (!SUPPORTED_METHODS.has(method)) {
    send({ jsonrpc: '2.0', id, error: { code: 'METHOD_UNKNOWN', message: method } });
    return;
  }
  const name = typeof params.handler === 'string' ? params.handler : '';
  const handler = handlers[name];
  if (typeof handler !== 'function') {
    send({ jsonrpc: '2.0', id, error: { code: 'HANDLER_NOT_FOUND', message: name } });
    return;
  }
  Promise.resolve()
    .then(() => handler(params.args ?? {}))
    .then((result) => send({ jsonrpc: '2.0', id, result: result === undefined ? null : result }))
    .catch((error) =>
      send({
        jsonrpc: '2.0',
        id,
        error: { code: errorCode(error), message: errorMessage(error) }
      })
    );
}

function handleResponse(message) {
  const id = String(message.id);
  const waiter = pending.get(id);
  if (!waiter) return;
  pending.delete(id);
  if (message.error) {
    const error = new Error((message.error && message.error.message) || 'host error');
    error.code = (message.error && message.error.code) || 'HOST_ERROR';
    waiter.reject(error);
  } else {
    waiter.resolve(message.result === undefined ? null : message.result);
  }
}

function errorCode(error) {
  return (error && typeof error.code === 'string' && error.code) || 'PLUGIN_ERROR';
}

function errorMessage(error) {
  return String((error && error.message) || error);
}

const rl = createInterface({ input: process.stdin });

rl.on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch (e) {
    return;
  }
  if (message.method !== undefined && message.id !== undefined) {
    handleRequest(message.id, message.method, message.params ?? {});
  } else if (message.id !== undefined) {
    handleResponse(message);
  }
});

rl.on('close', () => {
  process.exit(0);
});

process.on('unhandledRejection', (error) => {
  process.stderr.write('[plugin] unhandled rejection: ' + errorMessage(error) + '\n');
});
process.on('uncaughtException', (error) => {
  process.stderr.write('[plugin] uncaught exception: ' + errorMessage(error) + '\n');
});
