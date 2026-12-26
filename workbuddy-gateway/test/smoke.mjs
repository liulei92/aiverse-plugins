import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const dir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const manifest = JSON.parse(readFileSync(path.join(dir, 'plugin.json'), 'utf8'));
const dataDir = mkdtempSync(path.join(os.tmpdir(), 'workbuddy-smoke-'));
writeFileSync(path.join(dataDir, 'config.json'), JSON.stringify({ port: 0, lan: false, apiKey: '' }), 'utf8');

const child = spawn(process.execPath, [path.join(dir, manifest.runtime.entry)], {
  cwd: dir,
  env: {
    ...process.env,
    AICODE_IPC_SOCKET: '/tmp/workbuddy-smoke-ipc.sock',
    AICODE_IPC_TOKEN: 'smoke-token',
    AICODE_PLUGIN_VERSION: manifest.version,
    AICODE_DATA_DIR: dataDir
  },
  stdio: ['pipe', 'pipe', 'pipe']
});

const pending = new Map();
const registered = [];
const secrets = new Map();
let nextId = 1;
let buffer = '';
let stderr = '';

function send(message) {
  child.stdin.write(JSON.stringify(message) + '\n');
}

function request(method, params) {
  const id = String(nextId++);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error(`超时：${method}`));
    }, 5000);
    pending.set(id, { resolve, reject, timer });
    send({ jsonrpc: '2.0', id, method, params });
  });
}

child.stderr.setEncoding('utf8');
child.stderr.on('data', (chunk) => {
  stderr += chunk;
});

child.stdout.setEncoding('utf8');
child.stdout.on('data', (chunk) => {
  buffer += chunk;
  let index;
  while ((index = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, index).trim();
    buffer = buffer.slice(index + 1);
    if (!line) continue;
    const message = JSON.parse(line);
    if (message.method === 'host.providers.register') {
      registered.push(message.params);
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          providerId: `plugin:${manifest.id}:${message.params.providerId}`,
          format: message.params.format,
          baseUrl: message.params.baseUrl,
          useResponseApi: false,
          useResponseWebSocket: false,
          created: true
        }
      });
      continue;
    }
    if (message.method === 'host.secrets.get') {
      const key = String(message.params?.key ?? '');
      send({ jsonrpc: '2.0', id: message.id, result: { value: secrets.get(key) ?? '' } });
      continue;
    }
    if (message.method === 'host.secrets.list') {
      send({ jsonrpc: '2.0', id: message.id, result: { keys: [...secrets.keys()] } });
      continue;
    }
    if (message.method === 'host.secrets.set') {
      secrets.set(String(message.params?.key ?? ''), String(message.params?.value ?? ''));
      send({ jsonrpc: '2.0', id: message.id, result: { ok: true } });
      continue;
    }
    if (message.method === 'host.secrets.delete') {
      secrets.delete(String(message.params?.key ?? ''));
      send({ jsonrpc: '2.0', id: message.id, result: { ok: true } });
      continue;
    }
    if (message.method === 'host.log' || message.method === 'log') {
      send({ jsonrpc: '2.0', id: message.id, result: { ok: true } });
      continue;
    }
    if (message.method === 'host.providers.unregister') {
      send({
        jsonrpc: '2.0',
        id: message.id,
        result: { providerId: String(message.params?.providerId ?? ''), removed: false }
      });
      continue;
    }
    if (message.id !== undefined && pending.has(String(message.id))) {
      const entry = pending.get(String(message.id));
      pending.delete(String(message.id));
      clearTimeout(entry.timer);
      if (message.error) entry.reject(new Error(message.error.message || message.error.code));
      else entry.resolve(message.result);
    }
  }
});

try {
  const status = await request('tool.invoke', { handler: 'tools.status', args: {} });
  assert.equal(status.running, true);
  assert.ok(status.port > 0, '插件进程启动后网关未自动监听端口');
  assert.equal(status.accounts, 0);
  assert.equal(status.version, manifest.version);

  const started = await request('hook.invoke', { handler: 'hooks.app_started', args: {} });
  assert.equal(started.running, true);
  assert.equal(started.port, status.port);
  assert.equal(started.error, undefined);
  assert.equal(registered.length, 1);

  const local = registered.find((provider) => provider.providerId === 'workbuddy-local');
  assert.ok(local, '未注册 workbuddy-local');
  assert.equal(local.format, 'openai');
  assert.equal(local.baseUrl, `http://127.0.0.1:${started.port}/v1`);
  assert.equal(registered.some((provider) => provider.providerId === 'workbuddy-claude'), false);

  const declared = manifest.contributes.providers.find((provider) => provider.id === 'workbuddy-local');
  assert.ok(declared, '清单缺少 workbuddy-local');
  assert.equal(declared.baseUrl, 'http://127.0.0.1:8957/v1');

  const health = await fetch(`http://127.0.0.1:${started.port}/health`);
  assert.equal(health.status, 200);
  const healthBody = await health.json();
  assert.equal(healthBody.ok, true);
  assert.equal(healthBody.service, 'workbuddy-gateway');
  assert.equal(healthBody.port, started.port);

  const afterStart = await request('tool.invoke', { handler: 'tools.status', args: {} });
  assert.equal(afterStart.running, true);
  assert.equal(afterStart.port, started.port);

  const uiState = await request('ui.invoke', { handler: 'ui.state', args: {} });
  assert.equal(uiState.running, true);
  assert.equal(uiState.port, started.port);
  assert.equal(uiState.accounts, 0);
  const emptyAccounts = await request('ui.invoke', { handler: 'ui.accounts', args: {} });
  assert.deepEqual(emptyAccounts.accounts, []);
  const added = await request('ui.invoke', {
    handler: 'ui.add_api_key',
    args: { key: 'sk_test0000000000abcdefgh', region: 'cn' }
  });
  assert.equal(added.ok, true);
  assert.ok(added.account.id);
  assert.equal(added.account.kind, 'api_key');
  assert.equal(JSON.stringify(added).includes('sk_test0000000000abcdefgh'), false);
  const accountList = await request('ui.invoke', { handler: 'ui.accounts', args: {} });
  assert.equal(accountList.accounts.length, 1);
  const toolsAccounts = await request('tool.invoke', { handler: 'tools.accounts', args: {} });
  assert.equal(toolsAccounts.accounts.length, 1);
  const statusWithAccount = await request('tool.invoke', { handler: 'tools.status', args: {} });
  assert.equal(statusWithAccount.accounts, 1);
  const copied = await request('ui.invoke', { handler: 'ui.copy_credentials', args: { id: added.account.id } });
  assert.equal(copied.ok, true);
  assert.ok(copied.text.includes('sk_test0000000000abcdefgh'));
  const exported = await request('ui.invoke', { handler: 'ui.export_credentials', args: { id: added.account.id } });
  assert.equal(exported.ok, true);
  assert.ok(exported.path.includes('exports'));
  const toggled = await request('ui.invoke', { handler: 'ui.toggle_account', args: { id: added.account.id, enabled: false } });
  assert.equal(toggled.enabled, false);
  const moved = await request('ui.invoke', { handler: 'ui.move_account', args: { id: added.account.id, direction: 'up' } });
  assert.equal(moved.ok, true);
  const imported = await request('ui.invoke', { handler: 'ui.import_credentials', args: { text: 'nope', region: 'cn' } });
  assert.equal(imported.ok, false);
  assert.equal(imported.results[0].type, 'failed');
  const reEnabled = await request('ui.invoke', { handler: 'ui.toggle_account', args: { id: added.account.id, enabled: true } });
  assert.equal(reEnabled.enabled, true);
  const models = await request('ui.invoke', { handler: 'ui.models', args: {} });
  assert.ok(models.models.length > 0);
  assert.equal(models.models.some((item) => String(item.id).startsWith('global:')), false);
  const firstModel = models.models[0];
  const modelOff = await request('ui.invoke', { handler: 'ui.toggle_model', args: { id: firstModel.id, enabled: false } });
  assert.equal(modelOff.ok, true);
  assert.ok(modelOff.disabledModels.includes(firstModel.id));
  const modelsAfterOff = await request('ui.invoke', { handler: 'ui.models', args: {} });
  assert.equal(modelsAfterOff.models.find((item) => item.id === firstModel.id).disabled, true);
  const modelOn = await request('ui.invoke', { handler: 'ui.toggle_model', args: { id: firstModel.id, enabled: true } });
  assert.equal(modelOn.disabledModels.includes(firstModel.id), false);
  const logsView = await request('ui.invoke', { handler: 'ui.logs', args: {} });
  assert.ok(Array.isArray(logsView.system));
  const recordsView = await request('ui.invoke', { handler: 'ui.records', args: {} });
  assert.ok(Array.isArray(recordsView.logs));
  const removed = await request('ui.invoke', { handler: 'ui.remove_account', args: { id: added.account.id } });
  assert.equal(removed.removed, true);
  const stateAfter = await request('ui.invoke', { handler: 'ui.state', args: {} });
  assert.equal(stateAfter.accounts, 0);

  const disabled = await request('hook.invoke', { handler: 'hooks.plugin_disabled', args: {} });
  assert.equal(disabled.ok, true);
  assert.equal(disabled.running, false);

  const afterStop = await request('tool.invoke', { handler: 'tools.status', args: {} });
  assert.equal(afterStop.running, false);

  console.log('smoke ok: status / gateway / providers / disable');
} catch (error) {
  console.error('smoke failed:', error instanceof Error ? error.message : error);
  if (stderr.trim()) console.error('stderr:', stderr.trim());
  process.exitCode = 1;
} finally {
  child.stdin.end();
  child.kill();
  rmSync(dataDir, { recursive: true, force: true });
}
