'use strict';

const readline = require('node:readline');
const path = require('node:path');

const { createHostClient } = require('../lib/rpc');
const { createResourceTable } = require('../lib/media');
const { createJobManager } = require('../lib/jobs');
const { createCooldownStore } = require('../lib/cooldown');
const { readSettings, withDefaults } = require('../lib/status');
const http = require('../lib/http');
const os = require('node:os');
const { handlers } = require('../lib/handlers');

const send = (message) => {
  process.stdout.write(`${JSON.stringify(message)}\n`);
};

const host = createHostClient(send);

const HOME = process.env.HOME || '/root';
const WORKSPACE = process.env.AICODE_WORKSPACE || '';

// AICODE_WORKSPACE 由宿主按当前执行模式算好：本地容器是 <home>/workspace，SSH 是远端工作区。
// 拿它和本地容器预期的路径比对，就能在不额外起进程的情况下判断当前跑在哪种模式。
const mode = !WORKSPACE
  ? 'unknown'
  : (WORKSPACE === path.posix.join(HOME, 'workspace') ? 'local' : 'ssh');

// 插件自身状态（任务表）落数据目录：它在容器内，两种执行模式都在手机端。
const DATA_DIR = process.env.AICODE_DATA_DIR || path.join(os.tmpdir(), 'svp-parser-data');

const ctx = {
  pluginId: process.env.AICODE_PLUGIN_ID || '',
  version: process.env.AICODE_PLUGIN_VERSION || '',
  dataDir: DATA_DIR,
  workspace: WORKSPACE,
  mode,
  host,
  // 解析层依赖注入：单测里换成假客户端就不用碰网络。
  http,
  resources: createResourceTable(),
  jobs: createJobManager({
    host,
    http,
    dataDir: DATA_DIR,
    // 提示开关与完成后分享都从设置里读，改了立即生效。
    getSettings: async () => withDefaults(await readSettings(host))
  }),
  cooldowns: createCooldownStore({ dataDir: DATA_DIR })
};

async function handleRequest(id, method, params) {
  const handler = handlers[params.handler];
  if (!handler) {
    send({ jsonrpc: '2.0', id, error: { code: 'HANDLER_NOT_FOUND', message: String(params.handler || '') } });
    return;
  }
  try {
    const result = await handler(params.args || {}, ctx);
    send({ jsonrpc: '2.0', id, result: result === undefined ? null : result });
  } catch (error) {
    send({
      jsonrpc: '2.0',
      id,
      error: { code: error.code || 'PLUGIN_ERROR', message: String(error.message || error) }
    });
  }
}

function onLine(line) {
  const text = line.trim();
  if (!text) return;

  let message;
  try {
    message = JSON.parse(text);
  } catch {
    // 宿主不会发非 JSON 行；真收到就丢弃，不打断协议循环。
    return;
  }
  if (!message || typeof message !== 'object') return;

  const { id, method, params } = message;
  if (typeof method === 'string' && id != null) {
    void handleRequest(id, method, params && typeof params === 'object' ? params : {});
    return;
  }
  if (typeof method === 'string') return;
  if (id != null) host.settle(message);
}

process.on('uncaughtException', (error) => {
  process.stderr.write(`uncaught: ${error && error.stack ? error.stack : error}\n`);
});
process.on('unhandledRejection', (error) => {
  process.stderr.write(`unhandled rejection: ${error && error.stack ? error.stack : error}\n`);
});

readline.createInterface({ input: process.stdin, crlfDelay: Infinity }).on('line', onLine);

// 进程被关闭前把任务表落盘，避免常驻进程重启丢历史。
process.on('exit', () => {
  ctx.jobs.dispose();
});