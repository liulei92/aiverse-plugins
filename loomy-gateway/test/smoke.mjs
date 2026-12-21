// 进程级冒烟：spawn dist/main.js，模拟宿主的 JSON-RPC 与 host.secrets，不联网。
// 用法：node test/smoke.mjs
import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';

const require = createRequire(import.meta.url);
const root = path.resolve(new URL('..', import.meta.url).pathname);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loomy-smoke-'));
fs.writeFileSync(
  path.join(tmp, 'config.json'),
  JSON.stringify({ port: 18948, lan: false, apiKeys: ['lm-smoke'], autoStart: true }),
  'utf8',
);

const child = spawn(process.execPath, [path.join(root, 'dist/main.js')], {
  cwd: root,
  env: Object.assign({}, process.env, {
    AICODE_DATA_DIR: tmp,
    AICODE_PLUGIN_ID: 'liulei92.loomy-gateway',
    // 指向不可达域名，避免冒烟阶段误发真实请求
    LOOMY_XFYUN_BASE_URL: 'http://127.0.0.1:1',
    LOOMY_POINTS_BASE_URL: 'http://127.0.0.1:1',
    LOOMY_WEB_BASE_URL: 'http://127.0.0.1:1',
  }),
  stdio: ['pipe', 'pipe', 'pipe'],
});

const seen = { registers: 0, secretsGets: 0, logs: [] };
const waiting = new Map();
let nextId = 100;

const rl = readline.createInterface({ input: child.stdout });
rl.on('line', (line) => {
  if (!line.trim()) return;
  let msg;
  try {
    msg = JSON.parse(line);
  } catch (e) {
    return;
  }

  // 插件发来的 host.* 请求：按方法回一个最小合法结果
  if (msg.method && msg.id !== undefined) {
    let result = {};
    if (msg.method === 'host.secrets.get') {
      seen.secretsGets += 1;
      result = { value: '' };
    } else if (msg.method === 'host.secrets.set') {
      result = { ok: true };
    } else if (msg.method === 'host.secrets.list') {
      result = { keys: [] };
    } else if (msg.method === 'host.providers.register') {
      seen.registers += 1;
      seen.lastBaseUrl = msg.params.baseUrl;
      result = { providerId: 'loomy-local', format: 'openai', baseUrl: msg.params.baseUrl, created: true };
    } else if (msg.method === 'host.log') {
      seen.logs.push(msg.params && msg.params.message);
      result = { ok: true };
    }
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }) + '\n');
    return;
  }

  // 插件对我们请求的应答
  if (msg.id !== undefined && waiting.has(msg.id)) {
    const done = waiting.get(msg.id);
    waiting.delete(msg.id);
    done(msg);
  }
});

child.stderr.on('data', () => {});

function call(method, handler, args, timeoutMs = 10000) {
  const id = nextId++;
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      waiting.delete(id);
      reject(new Error(`${handler} 超时`));
    }, timeoutMs);
    waiting.set(id, (msg) => {
      clearTimeout(timer);
      resolve(msg);
    });
    child.stdin.write(
      JSON.stringify({ jsonrpc: '2.0', id, method, params: { handler, args: args || {} } }) + '\n',
    );
  });
}

let passed = 0;
let failed = 0;

function check(cond, message) {
  if (cond) {
    passed += 1;
    console.log(`PASS ${message}`);
  } else {
    failed += 1;
    console.log(`FAIL ${message}`);
  }
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function main() {
  await sleep(1200); // 等 bootstrap 起来

  const state = await call('ui.invoke', 'ui.state');
  check(!!state.result, 'ui.state 有返回');
  check(state.result && state.result.port === 18948, '端口取自配置 18948');
  check(state.result && state.result.running === true, '网关自动启动');
  check(state.result && state.result.apiKeyRequired === true, '配了密钥就开启校验');
  check(state.result && state.result.storageBackend === 'host', '凭据走宿主 secrets 通道');
  check(seen.registers >= 1, `调用了 host.providers.register（${seen.registers} 次）`);
  const baseBefore = seen.lastBaseUrl;
  const changed = await call('ui.invoke', 'ui.save_config', { port: 18949 });
  check(changed.result && changed.result.restarted === true, '改端口后网关重启');
  check(seen.lastBaseUrl === 'http://127.0.0.1:18949/v1' && seen.lastBaseUrl !== baseBefore, '改端口后重新注册宿主地址');

  const status = await call('tool.invoke', 'tools.status');
  check(status.result && status.result.port === 18949, 'tools.status 返回新端口');
  check(status.result && status.result.models === 13, '模型 13 个（10 chat + 3 图像）');

  const models = await call('ui.invoke', 'ui.models');
  const list = Array.isArray(models.result) ? models.result : [];
  check(list.length === 13, `ui.models 返回 13 条（实际 ${list.length}）`);
  check(list.some((m) => m.modelType === 'image'), '包含图像模型');
  check(list.some((m) => m.id === 'DeepSeek-V4.1-Flash'), '包含静态 chat 模型');

  const badPhone = await call('ui.invoke', 'ui.send_code', { phone: '12345' });
  check(!!badPhone.error && /11 位/.test(badPhone.error.message), '非法手机号在发码前被拒');

  const badCode = await call('ui.invoke', 'ui.send_code', { phone: '13800138000' });
  check(!!badCode.error, '不可达上游时发码报错而不是挂住');

  const accounts = await call('ui.invoke', 'ui.accounts');
  check(accounts.result && accounts.result.accounts.length === 0, '账号池为空（secrets 解密为空）');
  check(seen.secretsGets >= 1, '读取过 host.secrets.get');

  const health = await fetch('http://127.0.0.1:18949/health').then((r) => r.json()).catch(() => null);
  check(health && health.ok === true && health.port === 18949, '/health 真实监听新端口 18949');

  // 拉上一个系统临时端口再占住它，不用固定 1895x：PRoot 与手机共用网络，
  // 设备上别的进程可能已经占着那个固定端口（实际撞过 18950）
  const occupied = require('node:net').createServer();
  await new Promise((resolve, reject) => occupied.once('error', reject).listen(0, '127.0.0.1', resolve));
  const busyPort = occupied.address().port;
  const failedReconfigure = await call('ui.invoke', 'ui.save_config', { port: busyPort });
  check(!!failedReconfigure.error, '占用端口配置报错');
  const afterRollback = await call('ui.invoke', 'ui.state');
  check(afterRollback.result && afterRollback.result.port === 18949 && afterRollback.result.running, '启动失败后旧端口配置和监听恢复');
  check(seen.lastBaseUrl === 'http://127.0.0.1:18949/v1', '失败重启后宿主 provider 地址仍为旧端口');
  await new Promise((resolve) => occupied.close(resolve));

  const unauthorized = await fetch('http://127.0.0.1:18949/v1/models');
  check(unauthorized.status === 401, '无密钥访问 /v1/models 得 401');

  const authorized = await fetch('http://127.0.0.1:18949/v1/models', {
    headers: { Authorization: 'Bearer lm-smoke' },
  }).then((r) => r.json());
  check(Array.isArray(authorized.data) && authorized.data.length === 13, '带密钥拿到 13 个模型');
  check(authorized.data.some((m) => m.model_type === 'image'), '/v1/models 含图像模型');

  // ── 每日签到（网页会话）──
  const pasted = await call('ui.invoke', 'ui.login_with_session', { session: 'smoke-session-0123456789', webSession: 'smoke-web-cookie' });
  check(pasted.result && pasted.result.ok === true, '粘贴 session 能入库（带网页会话）');
  const uid = pasted.result && pasted.result.uid;
  const listed = await call('ui.invoke', 'ui.accounts');
  const row = (listed.result.accounts || []).find((a) => a.uid === uid);
  check(!!row && row.hasWebSession === true, '账号行报告已填网页会话');
  check(!!row && row.checkinToday === false, '未签到时 checkinToday 为假');
  check(JSON.stringify(listed.result).indexOf('smoke-web-cookie') < 0, '网页会话不回显给页面');

  const badWeb = await call('ui.invoke', 'ui.set_web_session', { uid, webSession: 'bad value; x=1' });
  check(!!badWeb.error && /不像/.test(badWeb.error.message || ''), '不像 loomy_web_session 的值被拒');
  const cleared = await call('ui.invoke', 'ui.set_web_session', { uid, webSession: '' });
  check(cleared.result && cleared.result.hasWebSession === false, '传空值可清除网页会话');
  const noCookie = await call('ui.invoke', 'ui.checkin', { uid });
  const skipped = noCookie.result && (noCookie.result.results || [])[0];
  check(!!skipped && skipped.ok === false && /要用网页会话/.test(skipped.message || ''), '没填网页会话时签到报缺且不请求上游');
  const restored = await call('ui.invoke', 'ui.set_web_session', { uid, webSession: 'loomy_web_session=smoke-web-cookie' });
  check(!!restored.result && restored.result.hasWebSession === true, '整串 Cookie 也能填进去');
  const unreachable = await call('ui.invoke', 'ui.checkin', { uid }, 30000);
  const got = unreachable.result && (unreachable.result.results || [])[0];
  check(!!got && got.ok === false && /连不上/.test(got.message || ''), '网页域不可达时签到失败而不是挂住');
  const toolCheckin = await call('tool.invoke', 'tools.checkin', {}, 30000);
  check(!!toolCheckin.result && Array.isArray(toolCheckin.result.results), 'tools.checkin 走同一个入口');
  check(!seen.logs.some((l) => /smoke-web-cookie/.test(String(l))), '宿主日志不含网页会话');
  check(!seen.logs.some((l) => /smoke-session-0123456789/.test(String(l))), '宿主日志不含 session');

  child.kill('SIGTERM');
  await sleep(500);
  check(child.exitCode !== null, 'SIGTERM 后进程退出');

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failed > 0) process.exit(1);
  fs.rmSync(tmp, { recursive: true, force: true });
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  child.kill('SIGKILL');
  process.exit(1);
});