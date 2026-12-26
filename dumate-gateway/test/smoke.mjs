import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('..', import.meta.url));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dumate-smoke-'));
const secrets = new Map();
const registers = [];
const children = new Set();
let passed = 0;
let failed = 0;
let occupied;

async function test(name, run) {
  try {
    await run();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (error) {
    failed += 1;
    console.error(`FAIL ${name}: ${error.message}`);
  }
}

async function freePort() {
  const server = net.createServer();
  await new Promise((resolve, reject) => server.once('error', reject).listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  await new Promise((resolve) => server.close(resolve));
  return port;
}

function request(port, route, options = {}) {
  return new Promise((resolve, reject) => {
    const body = options.body ? JSON.stringify(options.body) : '';
    const req = http.request({
      host: '127.0.0.1', port, path: route, method: body ? 'POST' : 'GET', agent: false,
      headers: { ...(body ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } : {}), ...(options.headers || {}) },
    }, (res) => {
      let text = '';
      res.on('data', (chunk) => { text += chunk; });
      res.on('end', () => {
        let body = text;
        try { body = JSON.parse(text); } catch {}
        resolve({ status: res.statusCode, body, text });
      });
      res.on('error', reject);
    });
    req.setTimeout(5000, () => req.destroy(new Error('HTTP 超时')));
    req.on('error', reject);
    req.end(body);
  });
}

function boot() {
  const child = spawn(process.execPath, ['--require', path.join(tmp, 'offline.cjs'), path.join(root, 'dist/main.js')], {
    cwd: root,
    env: { ...process.env, AICODE_DATA_DIR: tmp, AICODE_PLUGIN_ID: 'liulei92.dumate-gateway' },
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  children.add(child);
  let sequence = 0;
  const waiting = new Map();
  const rl = readline.createInterface({ input: child.stdout });
  child.stderr.resume();
  child.on('error', (error) => {
    for (const pending of waiting.values()) pending.reject(error);
    waiting.clear();
  });
  child.on('exit', () => {
    children.delete(child);
    for (const pending of waiting.values()) pending.reject(new Error('插件进程已退出'));
    waiting.clear();
    rl.close();
  });
  rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.method && msg.id !== undefined) {
      let result = {};
      let error;
      const params = msg.params || {};
      if (msg.method.startsWith('host.secrets.')) {
        if (msg.method !== 'host.secrets.list' && !/^[A-Za-z0-9._-]{1,64}$/.test(params.key)) {
          error = { code: 'PARAM_INVALID', message: 'invalid secret key' };
        } else if (msg.method === 'host.secrets.get') result = { value: secrets.get(params.key) || '' };
        else if (msg.method === 'host.secrets.set') {
          if (Buffer.byteLength(params.value, 'utf8') > 65536) error = { code: 'TOO_LARGE', message: 'secret value too large' };
          else { secrets.set(params.key, params.value); result = { ok: true }; }
        } else if (msg.method === 'host.secrets.delete') { secrets.delete(params.key); result = { ok: true }; }
        else if (msg.method === 'host.secrets.list') result = [...secrets.keys()];
      } else if (msg.method === 'host.providers.register') {
        registers.push(params.baseUrl);
        result = { providerId: params.providerId, baseUrl: params.baseUrl, created: true };
      }
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, ...(error ? { error } : { result }) }) + '\n');
    } else if (waiting.has(msg.id)) {
      const pending = waiting.get(msg.id);
      waiting.delete(msg.id);
      if (msg.error) pending.reject(Object.assign(new Error(msg.error.message), { code: msg.error.code }));
      else pending.resolve(msg.result);
    }
  });
  return {
    child,
    call(handler, args = {}, method = 'ui.invoke') {
      return new Promise((resolve, reject) => {
        const id = ++sequence;
        const timer = setTimeout(() => {
          waiting.delete(id);
          reject(new Error(`${handler} 超时`));
        }, 10000);
        waiting.set(id, {
          resolve: (result) => { clearTimeout(timer); resolve(result); },
          reject: (error) => { clearTimeout(timer); reject(error); },
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params: { handler, args } }) + '\n');
      });
    },
  };
}

async function terminate(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill('SIGKILL'); reject(new Error('SIGTERM 退出超时')); }, 5000);
    child.once('exit', (code) => { clearTimeout(timer); code === 0 ? resolve() : reject(new Error(`退出码 ${code}`)); });
    child.kill('SIGTERM');
  });
}

try {
  const port = await freePort();
  fs.writeFileSync(path.join(tmp, 'config.json'), JSON.stringify({ port, lan: false, apiKeys: ['dm-smoke'], autoStart: true, autoCheckin: false }));
  fs.writeFileSync(path.join(tmp, 'accounts.json'), JSON.stringify([{
    uid: 'uid-offline-s1', name: '离线账号', enabled: true, valid: 'ok',
    cookies: [{ name: 'bce-sessionid', value: 'offline-s1' }, { name: 'BDUSS', value: 'offline-bduss' }],
  }]));
  fs.writeFileSync(path.join(tmp, 'offline.cjs'), `
'use strict';
global.fetch = async (url, init) => {
  const text = String(url);
  if (text.includes('/api/dumate/user/info')) {
    const headers = (init && init.headers) || {};
    const cookie = String(headers.Cookie || headers.cookie || '');
    const matched = /bce-sessionid=([^;]+)/.exec(cookie);
    const sid = matched ? matched[1] : 'unknown';
    return new Response(JSON.stringify({ code: 0, result: { bceAccountId: 'uid-' + sid, displayName: '导入-' + sid } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  }
  if (text.includes('/token/get')) return new Response(JSON.stringify({ code: 0, result: { token: 'offline-token' } }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  if (text.includes('/chat/completions')) return new Response('data: ' + JSON.stringify({ choices: [{ index: 0, delta: { content: 'offline-ok' }, finish_reason: 'stop' }] }) + '\\n\\ndata: [DONE]\\n\\n', { status: 200, headers: { 'Content-Type': 'text/event-stream' } });
  throw new Error('smoke 阻止未预期的外部请求');
};
`);
  let app = boot();
  await test('启动 barrier 等待凭据迁移，真实监听并注册 provider', async () => {
    const state = await app.call('ui.state');
    assert.equal(state.running, true);
    assert.equal(state.port, port);
    assert.equal(state.storageBackend, 'host');
    assert.equal(registers.at(-1), `http://127.0.0.1:${port}/v1`);
    assert.equal((await request(port, '/health')).status, 200);
  });
  await test('旧账号迁移后文件不含凭据且可完成离线对话', async () => {
    const text = fs.readFileSync(path.join(tmp, 'accounts.json'), 'utf8');
    assert(!text.includes('BDUSS') && !text.includes('offline-session') && !text.includes('cookies'));
    assert(secrets.size > 0);
    const result = await request(port, '/v1/chat/completions', { headers: { Authorization: 'Bearer dm-smoke' }, body: { model: 'kimi-k3', messages: [] } });
    assert.equal(result.status, 200);
    assert(result.text.includes('offline-ok'));
  });
  const concurrentPort = await freePort();
  await test('并发保存在整段重启/回滚路径串行，不互相覆盖', async () => {
    occupied = net.createServer();
    await new Promise((resolve, reject) => occupied.once('error', reject).listen(0, '127.0.0.1', resolve));
    const results = await Promise.allSettled([
      app.call('ui.save_config', { port: occupied.address().port }),
      app.call('ui.save_config', { port: concurrentPort, strategy: 'order' }),
    ]);
    assert.equal(results[0].status, 'rejected');
    assert.equal(results[1].status, 'fulfilled');
    assert.equal((await app.call('ui.state')).port, concurrentPort);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'))).strategy, 'order');
    assert.equal(registers.at(-1), `http://127.0.0.1:${concurrentPort}/v1`);
    assert.equal((await request(concurrentPort, '/health')).status, 200);
    await new Promise((resolve) => occupied.close(resolve));
    occupied = null;
  });
  const nextPort = await freePort();
  await test('改端口同时更新监听、配置与宿主 provider 地址', async () => {
    const previousCount = registers.length;
    const result = await app.call('ui.save_config', { port: nextPort });
    assert.equal(result.restarted, true);
    assert(registers.length > previousCount);
    assert.equal(registers.at(-1), `http://127.0.0.1:${nextPort}/v1`);
    assert.equal((await app.call('ui.state')).port, nextPort);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'))).port, nextPort);
    assert.equal((await request(nextPort, '/health')).status, 200);
    await assert.rejects(request(concurrentPort, '/health'));
  });
  await test('占用端口启动失败时恢复旧监听、配置和 provider', async () => {
    occupied = net.createServer();
    await new Promise((resolve, reject) => occupied.once('error', reject).listen(0, '127.0.0.1', resolve));
    await assert.rejects(app.call('ui.save_config', { port: occupied.address().port }), /占用/);
    const state = await app.call('ui.state');
    assert.equal(state.port, nextPort);
    assert.equal(state.running, true);
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'))).port, nextPort);
    assert.equal(registers.at(-1), `http://127.0.0.1:${nextPort}/v1`);
    assert.equal((await request(nextPort, '/health')).status, 200);
    await new Promise((resolve) => occupied.close(resolve));
    occupied = null;
  });
  await test('配置写盘失败明确报错且旧监听保持', async () => {
    fs.mkdirSync(path.join(tmp, 'config.json.tmp'));
    try {
      await assert.rejects(app.call('ui.save_config', { port: await freePort() }), /保存|写入|写盘/);
      assert.equal((await app.call('ui.state')).port, nextPort);
      assert.equal((await request(nextPort, '/health')).status, 200);
      assert.equal(JSON.parse(fs.readFileSync(path.join(tmp, 'config.json'))).port, nextPort);
    } finally { fs.rmdirSync(path.join(tmp, 'config.json.tmp')); }
  });
  await test('超时参数缺省、存储回填与边界校验', async () => {
    assert.equal((await app.call('ui.state')).firstByteTimeoutSeconds, 300);
    for (const value of [0, -1, 901, 1.5, 'bad']) await assert.rejects(app.call('ui.save_config', { firstByteTimeoutSeconds: value }), /1.?900/);
    await app.call('ui.save_config', { firstByteTimeoutSeconds: 12 });
    assert.equal((await app.call('ui.state')).firstByteTimeoutSeconds, 12);
  });
  await test('未授权 401，带密钥拉到模型', async () => {
    assert.equal((await request(nextPort, '/v1/models')).status, 401);
    const result = await request(nextPort, '/v1/models', { headers: { Authorization: 'Bearer dm-smoke' } });
    assert.equal(result.status, 200);
    assert(result.body.data.length > 0);
  });
  await test('SIGTERM 退出并释放监听', async () => {
    await terminate(app.child);
    await assert.rejects(request(nextPort, '/health'));
  });
  await test('进程重启从 secrets 还原账号与已保存设置', async () => {
    app = boot();
    const state = await app.call('ui.state');
    assert.equal(state.running, true);
    assert.equal(state.port, nextPort);
    assert.equal(state.firstByteTimeoutSeconds, 12);
    assert.equal((await app.call('ui.accounts')).accounts.length, 1);
    const result = await request(nextPort, '/v1/chat/completions', { headers: { Authorization: 'Bearer dm-smoke' }, body: { model: 'kimi-k3', messages: [] } });
    assert.equal(result.status, 200);
    await test('账号批量导入导出：多行导入、去重、更新与全部导出回灌', async () => {
      const lineA = 'bce-sessionid=import-a; BDUSS=bduss-a';
      const lineB = 'bce-sessionid=import-b; BDUSS=bduss-b';
      const r1 = await app.call('ui.import_credentials', { text: `${lineA}\n${lineA}\n---\n${lineB}` });
      assert.equal(r1.ok, true);
      assert.equal(r1.added, 2);
      assert.equal(r1.updated, 0);
      assert.equal(r1.failed, 0);
      assert.equal(r1.results.length, 2);
      const r2 = await app.call('ui.import_credentials', { text: lineA });
      assert.equal(r2.updated, 1);
      assert.equal(r2.added, 0);
      const exported = await app.call('ui.copy_credentials', { scope: 'all' });
      assert.equal(exported.count, 3);
      assert.equal(exported.skipped.length, 0);
      const lines = exported.text.split('\n');
      assert(lines.includes('bce-sessionid=offline-s1; BDUSS=offline-bduss'));
      assert(lines.some((line) => line.includes('bce-sessionid=import-a')));
      assert(lines.some((line) => line.includes('bce-sessionid=import-b')));
      assert.equal((await app.call('ui.accounts')).accounts.length, 3);
      const r3 = await app.call('ui.import_credentials', { text: exported.text });
      assert.equal(r3.updated, 3);
      assert.equal(r3.added, 0);
      assert.equal(r3.failed, 0);
    });
    await terminate(app.child);
  });
} finally {
  if (occupied) await new Promise((resolve) => occupied.close(resolve));
  for (const child of children) child.kill('SIGKILL');
  await Promise.all([...children].map((child) => new Promise((resolve) => child.once('exit', resolve))));
  fs.rmSync(tmp, { recursive: true, force: true });
}
console.log(`\n${passed} passed, ${failed} failed`);
process.exitCode = failed ? 1 : 0;
