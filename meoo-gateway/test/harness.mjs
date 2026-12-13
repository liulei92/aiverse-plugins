/**
 * 冒烟测试（node test/harness.mjs）。
 *
 * 覆盖：
 *   1. compress：请求体 1 MiB 瘦身语义（移植上游 body-shrink 测试）
 *   2. meoo provider：凭据解析、模型目录两形状、积分、签到三态、项目复用判定
 *   3. gateway：/health、/v1/models（空账号）、错误入参、鉴权开关、启停
 *
 * 全部用桩，不打真实 meoo 上游；真实服务验证走真机。
 */

import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
process.env.AICODE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'meoo-gateway-test-'));

const compress = require('../lib/compress');
const meoo = require('../providers/meoo');
const gateway = require('../lib/gateway');
const registry = require('../lib/registry');
const accounts = require('../lib/accounts');

// 手动注册 provider（等价 dist/main.js 的 bootProviders；harness 不走 stdin 启动流程）
registry.register(meoo);
registry.loadPool();

const bytes = (s) => Buffer.byteLength(s, 'utf8');

let passed = 0;
const failures = [];

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  ok  ${name}`);
  } catch (e) {
    failures.push({ name, e });
    console.error(`FAIL  ${name}\n      ${e.message}`);
  }
}

// 桩 fetch 包装：stop 后连接池可能残留旧 socket，重试一次
async function fetchWithRetry(url, init) {
  try {
    return await fetch(url, init);
  } catch (e) {
    return fetch(url, init);
  }
}

// ── 1. 压缩 ──────────────────────────────────────────────────

await test('compress：小请求原样返回（同一引用）', () => {
  const body = { model: 'm', messages: [{ role: 'user', content: 'hi' }] };
  assert.equal(compress.shrinkChatBody(body), body);
});

await test('compress：超限压到上限内，tools 与末条保留', () => {
  const MB = compress.MAX_BODY_BYTES;
  const body = {
    model: 'qwen3.8-flash',
    tools: [{ type: 'function', function: { name: 'shell', parameters: { type: 'object' } } }],
    messages: [
      { role: 'system', content: '你是助手' },
      { role: 'user', content: 'x'.repeat(MB) },
      { role: 'assistant', content: '[图]', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'shell', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'y'.repeat(MB) },
      { role: 'user', content: '最后的问题：' + 'z'.repeat(1000) },
    ],
  };
  assert.ok(bytes(JSON.stringify(body)) > MB);
  const out = compress.shrinkChatBody(body);
  assert.ok(bytes(JSON.stringify(out)) <= MB);
  assert.deepEqual(out.tools, body.tools);
  const last = out.messages[out.messages.length - 1];
  assert.equal(last.role, 'user');
  assert.match(String(last.content), /最后的问题/);
});

await test('compress：历史图片被剥离', () => {
  const MB = compress.MAX_BODY_BYTES;
  const body = {
    messages: [
      { role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image_url', image_url: { url: 'data:image/png;base64,' + 'A'.repeat(MB) } }] },
      { role: 'user', content: '继续' },
    ],
  };
  const out = compress.shrinkChatBody(body);
  assert.ok(bytes(JSON.stringify(out)) <= MB);
  assert.equal(JSON.stringify(out).includes('data:image/png'), false);
});

await test('compress：tool 消息不留下孤儿', () => {
  const MB = compress.MAX_BODY_BYTES;
  const body = {
    messages: [
      { role: 'system', content: 's' },
      { role: 'user', content: 'x'.repeat(MB) },
      { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'f', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'c1', content: 'y'.repeat(MB) },
      { role: 'user', content: '末' },
    ],
  };
  const out = compress.shrinkChatBody(body, 2000);
  for (const m of out.messages) {
    if (m.role === 'tool') {
      const owner = out.messages.some((x) => x.role === 'assistant' && Array.isArray(x.tool_calls) && x.tool_calls.some((t) => t.id === m.tool_call_id));
      assert.ok(owner, 'tool 消息必须有对应 assistant.tool_calls');
    }
  }
});

await test('compress：UTF-8 截断不切开码点', () => {
  const MB = compress.MAX_BODY_BYTES;
  const body = { messages: [{ role: 'user', content: '汉'.repeat(MB) }] };
  const text = JSON.stringify(compress.shrinkChatBody(body));
  assert.equal(text.includes('\uFFFD'), false);
});

await test('compress：shrinkBodyText 未超限保持同一引用', () => {
  const small = JSON.stringify({ messages: [{ role: 'user', content: 'hi' }] });
  assert.equal(compress.shrinkBodyText(small), small);
});

await test('compress：isChatCompletionUrl 只认对话路径', () => {
  assert.equal(compress.isChatCompletionUrl('https://x/chat/completions'), true);
  assert.equal(compress.isChatCompletionUrl('https://x/models'), false);
});

// ── 2. provider 凭据解析 ─────────────────────────────────────

function acct(secretObj) {
  return accounts.makeAccount('meoo', secretObj.userId || 'u1', 'n', JSON.stringify(secretObj));
}

await test('meoo.parse：三类凭据分开读出', () => {
  const cred = meoo.parse(acct({ apiKey: 'AK', projectAk: 'PAK', cookie: 'C', userId: 'u1' }));
  assert.equal(cred.apiKey, 'AK');
  assert.equal(cred.projectAk, 'PAK');
  assert.equal(cred.cookie, 'C');
  assert.equal(cred.userId, 'u1');
});

await test('meoo.parse：secret 非法返回 null', () => {
  const bad = accounts.makeAccount('meoo', 'u', 'n', 'not-json');
  assert.equal(meoo.parse(bad), null);
});

// ── 3. 积分三态 ──────────────────────────────────────────────

await test('meoo.fetchCredit：无凭据明确未知', async () => {
  const r = await meoo.fetchCredit(acct({ userId: 'u1' }));
  assert.equal(r.credit, -1);
  assert.match(r.creditText, /未知/);
});

// ── 4. 签到三态（无 Cookie 明确 unsupported）──────────────────

await test('meoo.checkin：无 Cookie 标记 unsupported', async () => {
  const r = await meoo.checkin(acct({ apiKey: 'AK', userId: 'u1' }));
  assert.equal(r.ok, false);
  assert.equal(r.unsupported, true);
  assert.match(r.message, /Cookie/);
});

// ── 5. 对话：缺项目 AK 明确报错，不发个人 AK ─────────────────

await test('meoo.chatStream：缺项目 AK 明确报错', async () => {
  let called = false;
  const r = await meoo.chatStream(
    acct({ apiKey: 'AK', userId: 'u1' }),
    JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
    () => { called = true; },
    {},
  );
  assert.equal(r.error.status, 400);
  assert.match(r.error.message, /开通项目/);
  assert.equal(called, false);
});

// ── 6. 导入凭据 ──────────────────────────────────────────────

await test('meoo.importCredentials：JSON 数组解析出账号', () => {
  const raw = JSON.stringify([
    { secret: { apiKey: 'AK1', projectAk: 'P1', cookie: 'C1', userId: 'u1' } },
    { uid: 'u2', secret: JSON.stringify({ apiKey: 'AK2' }) },
  ]);
  const list = meoo.importCredentials(raw);
  assert.equal(list.length, 2);
  assert.equal(list[0].uid, 'u1');
  assert.equal(list[1].uid, 'u2');
});

await test('meoo.importCredentials：空/无效输入返回空数组', () => {
  assert.deepEqual(meoo.importCredentials(''), []);
  assert.deepEqual(meoo.importCredentials('not json at all'), []);
});

// ── 7. 网关路由 ──────────────────────────────────────────────

const TEST_PORT = 19019;

await test('gateway：/health 与空 /v1/models', async () => {
  await gateway.start(TEST_PORT, [], '127.0.0.1');
  assert.ok(gateway.isRunning());

  let r = await fetch(`http://127.0.0.1:${TEST_PORT}/health`);
  assert.equal(r.status, 200);
  const health = await r.json();
  assert.equal(health.service, 'meoo-gateway');

  r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/models`);
  assert.equal(r.status, 200);
  const list = await r.json();
  assert.equal(list.object, 'list');
  assert.equal(Array.isArray(list.data), true);
});

await test('gateway：错误入参 400、未知路由 404', async () => {
  let r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: 'not-json',
  });
  assert.equal(r.status, 400);

  r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/nope`);
  assert.equal(r.status, 404);
});

await test('gateway：无账号对话返回 404（明确无可用账号）', async () => {
  // 清空账号池，确保无账号
  for (const a of registry.listAccounts('meoo')) registry.removeAccount('meoo', a.uid);
  const r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'm', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(r.status, 404);
  const body = await r.json();
  assert.match(body.error.message, /没有可用账号/);
});

await test('gateway：鉴权开关（Bearer / x-api-key / 空=放行）', async () => {
  gateway.setApiKeys(['secret1']);
  let r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/models`);
  assert.equal(r.status, 401);

  r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/models`, { headers: { Authorization: 'Bearer secret1' } });
  assert.equal(r.status, 200);

  r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/models`, { headers: { 'x-api-key': 'secret1' } });
  assert.equal(r.status, 200);

  r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/models`, { headers: { Authorization: 'Bearer wrong' } });
  assert.equal(r.status, 401);

  gateway.setApiKeys([]);
  r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/models`);
  assert.equal(r.status, 200);
});

await test('gateway：stop 后端口释放', async () => {
  await gateway.stop();
  assert.equal(gateway.isRunning(), false);
});

await test('gateway：并发 start 去重', async () => {
  const [a, b] = await Promise.all([
    gateway.start(TEST_PORT, [], '127.0.0.1'),
    gateway.start(TEST_PORT, [], '127.0.0.1'),
  ]);
  assert.ok(a.port === TEST_PORT || a.already);
  assert.ok(b.port === TEST_PORT || b.already);
  const r = await fetchWithRetry(`http://127.0.0.1:${TEST_PORT}/health`);
  assert.equal(r.status, 200);
  await gateway.stop();
});

// ── 8. 调度策略读写 ──────────────────────────────────────────

const config = require('../lib/config');

await test('config：策略默认 order，可切 roundrobin / credit，非法值报错', () => {
  assert.equal(config.getStrategy('meoo'), 'order');
  config.setStrategy('meoo', 'roundrobin');
  assert.equal(config.getStrategy('meoo'), 'roundrobin');
  config.setStrategy('meoo', 'credit');
  assert.equal(config.getStrategy('meoo'), 'credit');
  // 切回 order 等于删键，读回默认
  config.setStrategy('meoo', 'order');
  assert.equal(config.getStrategy('meoo'), 'order');
  assert.throws(() => config.setStrategy('meoo', 'bogus'));
});

await test('registry：roundrobin 轮转选中不同账号', () => {
  config.setStrategy('meoo', 'roundrobin');
  for (const a of registry.listAccounts('meoo')) registry.removeAccount('meoo', a.uid);
  registry.addAccount(accounts.makeAccount('meoo', 'a1', 'A', JSON.stringify({ apiKey: 'k1' })));
  registry.addAccount(accounts.makeAccount('meoo', 'a2', 'B', JSON.stringify({ apiKey: 'k2' })));
  const first = registry.pickAccount('meoo');
  const second = registry.pickAccount('meoo');
  assert.notEqual(first.uid, second.uid, '轮转応选中不同账号');
  for (const a of registry.listAccounts('meoo')) registry.removeAccount('meoo', a.uid);
  config.setStrategy('meoo', 'order');
});

// ── 9. 429 冷却与 Retry-After ────────────────────────────────

await test('registry：respectCooldown 时冷却中账号拿不到', () => {
  for (const a of registry.listAccounts('meoo')) registry.removeAccount('meoo', a.uid);
  registry.addAccount(accounts.makeAccount('meoo', 'c1', 'C', JSON.stringify({ apiKey: 'k1' })));
  // 未冷却：能选到
  assert.equal(registry.pickAccount('meoo', { respectCooldown: true }).uid, 'c1');
  // 冷却后：respectCooldown 拿不到，不 respect 仍退回选中
  registry.cooldown('meoo', 'c1', 60 * 1000);
  assert.equal(registry.pickAccount('meoo', { respectCooldown: true }), null);
  assert.equal(registry.pickAccount('meoo').uid, 'c1');
  for (const a of registry.listAccounts('meoo')) registry.removeAccount('meoo', a.uid);
});

await test('meoo.fetchCredit：认证失败 rethrow（不再报未知）', async () => {
  // 无网络真实调用，用一个假账号指向不可达上游会把网络错吞；这里只验类型判断
  // 构造凭证无效（secret 损坏）应抛“凭证无法解析”
  const bad = accounts.makeAccount('meoo', 'b1', 'B', 'not-json');
  await assert.rejects(() => meoo.fetchCredit(bad), /凭证无法解析/);
});

await test('meoo.chatStream：缺项目 AK 返回 400 且带明确提示', async () => {
  const a = accounts.makeAccount('meoo', 'n1', 'N', JSON.stringify({ apiKey: 'AK' }));
  const r = await meoo.chatStream(a, JSON.stringify({ model: 'm', messages: [] }), () => {}, {});
  assert.equal(r.status, 400);
  assert.match(r.error.message, /开通项目/);
});

// ── 10. dispatch：模型维度冷却 / 退避 / 失效 ────────────

const dispatch = require('../lib/dispatch');
const modelsMod = require('../lib/models');
const calllog = require('../lib/logs');

function resetPool() {
  for (const a of registry.listAccounts('meoo')) registry.removeAccount('meoo', a.uid);
}

await test('dispatch：模型级冷却只冷该模型，其它模型不受影响', () => {
  resetPool();
  registry.addAccount(accounts.makeAccount('meoo', 'd1', 'D', JSON.stringify({ apiKey: 'k' })));
  // 两个模型都可用
  assert.equal(dispatch.pickAccount(null, 'modelA').uid, 'd1');
  // 冷 modelA
  dispatch.modelCooldown('d1', 'modelA', 60 * 1000);
  assert.equal(dispatch.pickAccount(null, 'modelA'), null, 'modelA 应无可选号');
  assert.equal(dispatch.pickAccount(null, 'modelB').uid, 'd1', 'modelB 仍可选');
  resetPool();
});

await test('dispatch：账号级冷却阻止全部模型', () => {
  resetPool();
  registry.addAccount(accounts.makeAccount('meoo', 'e1', 'E', JSON.stringify({ apiKey: 'k' })));
  dispatch.cooldown('e1', 60 * 1000);
  assert.equal(dispatch.pickAccount(null, 'modelA'), null);
  assert.equal(dispatch.pickAccount(null, 'modelB'), null);
  resetPool();
});

await test('dispatch：401 标失效后不再参与调度', () => {
  resetPool();
  registry.addAccount(accounts.makeAccount('meoo', 'f1', 'F', JSON.stringify({ apiKey: 'k' })));
  dispatch.markInvalid('f1');
  assert.equal(dispatch.pickAccount(null, null), null);
  resetPool();
});

await test('dispatch：rateLimitCooldownMs 钳在 1–30 分钟', () => {
  assert.equal(dispatch.rateLimitCooldownMs(0), 60 * 1000); // 无 Retry-After → 默认 1 分钟
  assert.equal(dispatch.rateLimitCooldownMs(5 * 60 * 1000), 5 * 60 * 1000); // 区间内保留
  assert.equal(dispatch.rateLimitCooldownMs(60 * 60 * 1000), 30 * 60 * 1000); // 超上限钳 30 分钟
});

await test('dispatch：nextCooldownAt 取最早解除时间', () => {
  resetPool();
  const a = accounts.makeAccount('meoo', 'g1', 'G', JSON.stringify({ apiKey: 'k' }));
  const b = accounts.makeAccount('meoo', 'g2', 'G2', JSON.stringify({ apiKey: 'k2' }));
  registry.addAccount(a);
  registry.addAccount(b);
  dispatch.cooldown('g1', 10 * 1000);
  dispatch.cooldown('g2', 5 * 1000);
  const until = dispatch.nextCooldownAt(registry.listAccounts('meoo'), null);
  assert.ok(until - Date.now() <= 5000 && until - Date.now() > 0, '应取 g2 的 5 秒');
  resetPool();
});

// ── 11. models：目录缓存与 ID 编解码 ────────────────

await test('models：stripOwnerSuffix 剥掉 @昵称', () => {
  assert.equal(modelsMod.stripOwnerSuffix('qwen3.8-flash@Meoo（秒悟）'), 'qwen3.8-flash');
  assert.equal(modelsMod.stripOwnerSuffix('qwen3.8-flash'), 'qwen3.8-flash');
});

await test('models：toHostModel 带后缀与能力字段', () => {
  const m = modelsMod.toHostModel({ id: 'x', name: 'X', contextWindow: 100, supportsTools: true });
  assert.equal(m.id, 'x@Meoo（秒悟）');
  assert.equal(m.internal_id, 'x');
  assert.equal(m.supports_tools, true);
  assert.equal(m.context_length, 100);
});

await test('models：getCatalog 失败保留旧缓存', async () => {
  modelsMod.clearCache();
  let call = 0;
  const ok = await modelsMod.getCatalog({ accountsList: [], allowList: [], fetchModels: async () => { call++; return [{ id: 'a', name: 'A' }]; } });
  assert.equal(ok.models.length, 1);
  // 第二次 fetch 抛错，应返回旧缓存（a），不空
  const bad = await modelsMod.getCatalog({ accountsList: [], allowList: [], fetchModels: async () => { throw new Error('x'); } });
  assert.equal(bad.models.length, 1);
  assert.ok(bad.fromCache);
  modelsMod.clearCache();
});

// ── 12. logs：环与清空 ───────────────────────────────

await test('logs：push 进环、clear 清空', async () => {
  calllog.__resetRing();
  calllog.push({ model: 'm1', status: 200 });
  calllog.push({ model: 'm2', status: 429 });
  const list = calllog.list();
  assert.equal(list.length >= 2, true);
  assert.equal(list[list.length - 1].model, 'm2');
  await calllog.clear();
  assert.equal(calllog.list().length, 0);
});

// ── 汇总 ──────────────────────────────────────────────────────

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  process.exit(1);
}
