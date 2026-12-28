// 离线冒烟：不联网、不消耗积分。用法：node test/harness.mjs
import { createRequire } from 'node:module';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';

const require = createRequire(import.meta.url);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dumate-harness-'));
process.env.AICODE_DATA_DIR = tmp;

const dumate = require('../lib/dumate.js');
const sse = require('../lib/sse.js');
const gateway = require('../lib/gateway.js');
const checkinLib = require('../lib/checkin.js');
const accountsLib = require('../lib/accounts.js');
const calllog = require('../lib/logs.js');
const { MODELS, AS_OF, upstreamIdOf, displayNameOf } = require('../lib/models.js');
const configLib = require('../lib/config.js');
const modelPermissions = require('../lib/model-permissions.js');
const store = require('../lib/store.js');
const credentialText = require('../lib/credential-text.js');
store.attachMemory();
await accountsLib.warm();

let passed = 0;
let failed = 0;
const failures = [];

function assert(cond, message) {
  if (!cond) throw new Error(message || '断言失败');
}

function eq(actual, expected, message) {
  const a = JSON.stringify(actual);
  const b = JSON.stringify(expected);
  if (a !== b) throw new Error(`${message || '不相等'}\n  实际: ${a}\n  期望: ${b}`);
}

async function test(name, fn) {
  try {
    await fn();
    passed += 1;
    console.log(`PASS ${name}`);
  } catch (e) {
    failed += 1;
    failures.push({ name, error: e });
    console.log(`FAIL ${name}: ${e.message}`);
  }
}

// ── fetch 替身 ────────────────────────────────────────────────

const realFetch = global.fetch;

function jsonResponse(obj, status = 200) {
  const text = JSON.stringify(obj);
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'application/json; charset=utf-8' },
    text: async () => text,
    body: null,
  };
}

function sseResponse(frames, status = 200) {
  const encoder = new TextEncoder();
  const payload = frames.map((f) => `data: ${f}\n\n`).join('');
  let sent = false;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: () => 'text/event-stream' },
    text: async () => payload,
    body: {
      getReader() {
        return {
          read: async () => {
            if (sent) return { done: true, value: undefined };
            sent = true;
            return { done: false, value: encoder.encode(payload) };
          },
          releaseLock() {},
        };
      },
    },
  };
}

/** 按 URL 分派的 fetch 替身；routes 里每个键可以是「响应对象」或「响应工厂」。 */
function mockFetch(routes) {
  const calls = [];
  global.fetch = async (url, init) => {
    const u = String(url);
    calls.push({ url: u, init });
    const key = Object.keys(routes).find((k) => u.includes(k));
    if (!key) throw new Error(`未预期的请求：${u}`);
    const route = routes[key];
    const list = Array.isArray(route) ? route : [route];
    const index = calls.filter((c) => c.url.includes(key)).length - 1;
    const pick = list[Math.min(index, list.length - 1)];
    return typeof pick === 'function' ? pick(url, init) : pick;
  };
  return calls;
}

function restoreFetch() {
  global.fetch = realFetch;
}

// ── Cookie ────────────────────────────────────────────────────

await test('cookie：解析粘贴串并剥引号', () => {
  const list = dumate.parseCookieString('BDUSS=abc; STOKEN="x y"; bce-sessionid=s1; bad');
  eq(list.map((c) => c.name), ['BDUSS', 'STOKEN', 'bce-sessionid']);
  eq(list[1].value, 'x y');
  assert(list.every((c) => c.domain === '.baidu.com'), '粘贴串应统一记 .baidu.com');
});

await test('cookie：无 domain 视为匹配所有目标域', () => {
  const list = [{ name: 'a', value: '1' }, { name: 'b', value: '2' }];
  eq(dumate.buildCookieHeader(list, 'console.bce.baidu.com'), 'a=1; b=2');
  eq(dumate.buildCookieHeader(list, 'dumate-svc.baidu.com'), 'a=1; b=2');
});

await test('cookie：按域名过滤 + 特殊字符加引号', () => {
  const list = [
    { name: 'keep', value: 'v', domain: '.baidu.com' },
    { name: 'drop', value: 'v', domain: '.example.com' },
    { name: 'quoted', value: 'a=b;c', domain: 'console.bce.baidu.com' },
  ];
  const header = dumate.buildCookieHeader(list, 'console.bce.baidu.com');
  assert(header.includes('keep=v'), '应包含 baidu 域 cookie');
  assert(!header.includes('drop='), '不应包含无关域 cookie');
  eq(header, 'keep=v; quoted="a=b;c"');
});

await test('cookie：csrftoken 取 bce-user-info', () => {
  const list = dumate.parseCookieString('bce-user-info="tok123"; bce-sessionid=s1');
  eq(dumate.extractCsrfToken(list, 'console.bce.baidu.com'), 'tok123');
  eq(dumate.extractCsrfToken(list, 'dumate-svc.baidu.com'), 'tok123');
  eq(dumate.extractCsrfToken(list, 'example.com'), '');
});

// ── 请求体整形 ────────────────────────────────────────────────

await test('reasoning：none 关思考并删档位', () => {
  const body = dumate.normalizeReasoningBody(JSON.stringify({ model: 'deepseek-v41-flash', reasoning_effort: 'none' }));
  const parsed = JSON.parse(body);
  assert(!('reasoning_effort' in parsed), 'none 应删除 reasoning_effort');
  eq(parsed.thinking, { type: 'disabled' });
  eq(parsed.enable_thinking, false);
});

await test('reasoning：low 归一为 high，high 保留', () => {
  const low = JSON.parse(dumate.normalizeReasoningBody(JSON.stringify({ model: 'deepseek-v41-flash', reasoning_effort: 'low' })));
  eq(low.reasoning_effort, 'high');
  eq(low.thinking, { type: 'enabled' });
  const high = JSON.parse(dumate.normalizeReasoningBody(JSON.stringify({ model: 'deepseek-v41-flash', reasoning_effort: 'high' })));
  eq(high.reasoning_effort, 'high');
});

await test('reasoning：其它模型不动', () => {
  const input = JSON.stringify({ model: 'kimi-k3', reasoning_effort: 'low' });
  eq(dumate.normalizeReasoningBody(input), input);
});

await test('reasoning：ernie 别名转 model-text，自动路由默认关思考', () => {
  const alias = JSON.parse(
    dumate.normalizeReasoningBody(JSON.stringify({ model: 'ernie-4.5-turbo-vl-32k', messages: [] })),
  );
  eq(alias.model, 'model-text');
  eq(alias.thinking, { type: 'disabled' });
  eq(alias.enable_thinking, false);
  for (const model of ['model-text', 'dm-auto-model/text.L0']) {
    const out = JSON.parse(dumate.normalizeReasoningBody(JSON.stringify({ model, messages: [] })));
    eq(out.thinking, { type: 'disabled' });
    eq(out.enable_thinking, false);
  }
  const explicit = JSON.stringify({ model: 'model-text', thinking: { type: 'enabled' }, messages: [] });
  eq(dumate.normalizeReasoningBody(explicit), explicit, '显式思考设置不应被覆盖');
  const none = JSON.parse(
    dumate.normalizeReasoningBody(JSON.stringify({ model: 'model-text', reasoning_effort: 'none', messages: [] })),
  );
  eq(none.reasoning_effort === undefined, true, 'none 应删除 reasoning_effort');
  eq(none.thinking, { type: 'disabled' });
  eq(none.enable_thinking, false);
});

await test('body：默认透传 stream_options 且强流式', () => {
  const body = JSON.parse(dumate.prepareChatBody({ model: 'kimi-k3', stream: false, stream_options: { include_usage: true }, messages: [] }));
  eq(body.stream, true);
  eq(body.stream_options, { include_usage: true });
  const noOpts = JSON.parse(dumate.prepareChatBody({ model: 'kimi-k3', messages: [] }));
  eq(noOpts.stream_options, { include_usage: true }, '宿主没带也要补上，否则上游不回 usage');
  eq(noOpts.model, 'kimi-k3');
});

// ── 模型清单 ──────────────────────────────────────────────────

await test('models：24 条且字段映射到宿主可解析形状', () => {
  eq(MODELS.length, 24);
  assert(MODELS.every((m) => m.id && m.context > 0 && m.output > 0), '所有模型应有上下文与输出上限');
  const flash = MODELS.find((m) => m.id === 'deepseek-v41-flash');
  eq(flash.reasoning, true, 'deepseek-v41-flash 应标推理能力');
  eq(AS_OF, '2026-12-10');
});

await test('models：live 校对新增的 glm-5 / qwen4-max 与 qwen38-flash 推理标记', () => {
  const glm5 = MODELS.find((m) => m.id === 'glm-5');
  eq(!!glm5, true, 'glm-5 应已录入（实测 200）');
  eq(glm5.context, 1000000);
  eq(glm5.output, 128000);
  eq(glm5.reasoning, false, 'live thinking.mode=never，不显示档位');
  eq(glm5.vision, false);

  const qwen4 = MODELS.find((m) => m.id === 'qwen4-max');
  eq(!!qwen4, true);
  eq(qwen4.reasoning, true, 'live thinking.mode=switchable');
  eq(qwen4.vision, true);

  const qwen38 = MODELS.find((m) => m.id === 'qwen38-flash');
  eq(qwen38.reasoning, true, '实测先回 reasoning_content，应标推理能力');

  // 需要设备身份的模型不得录入：录了宿主会列出来但选中即 400
  for (const id of ['BG-6.1-S', 'minimax-m4', 'glm-54', 'ernie-v55-flash-preview']) {
    eq(MODELS.some((m) => m.id === id), false, `${id} 实测 400 required headers invalid，不应暴露`);
  }
});

await test('models：名称映射双向可查，未命中保持原名', () => {
  const mapped = MODELS.filter((m) => m.name !== m.id);
  eq(mapped.map((m) => `${m.id}=>${m.name}`).sort(), [
    'deepseek-v41-flash=>deepseek-v4.1-flash',
    'glm-53-flash=>glm-5.3-flash',
    'glm-53=>glm-5.3',
    'kimi-k31=>kimi-k3.1-pro',
    'qwen38-flash=>qwen3.8-flash',
  ]);
  eq(mapped.length, 5, '目录没有对应条目的模型保持原名');
  eq(upstreamIdOf('glm-5.3'), 'glm-53', '暴露名应能反查回上游 id');
  eq(upstreamIdOf('GLM-53'), 'glm-53', '按上游 id 大小写不敏感');
  eq(upstreamIdOf('Kimi-K3.1-Pro'), 'kimi-k31', '按暴露名大小写不敏感');
  eq(upstreamIdOf('unknown-model'), MODELS[0].id, '未知名回落第一条');
  eq(upstreamIdOf(undefined), MODELS[0].id, '缺省与旧行为一致');
  eq(displayNameOf('glm-53'), 'glm-5.3', '上游 id 显示为暴露名');
  eq(displayNameOf('glm-5.3'), 'glm-5.3', '暴露名原样返回');
});

await test('models：/v1/models 载荷含 context_length / max_output_tokens / tool_call', () => {
  const payload = gateway.modelPayload();
  eq(payload.length, 24);
  const first = payload[0];
  eq(typeof first.context_length, 'number');
  eq(typeof first.max_output_tokens, 'number');
  eq(typeof first.tool_call, 'boolean');
  eq(typeof first.supports_vision, 'boolean');
  assert(first.context_length === first.context_window, 'context_length 与 context_window 应一致');
  const glm = payload.find((m) => m.id === 'glm-5.3');
  eq(glm.name, 'glm-5.3');
  eq(glm.internal_id, 'glm-53', '暴露名对应真实上游 id 放 internal_id');
  const same = payload.find((m) => m.id === 'kimi-k3.1-pro');
  eq(same.internal_id, 'kimi-k31', '无需映射的模型 internal_id 与原 id 相同');
  eq(same.member_only, false, '普通模型 member_only 应为 false');
  const memberIds = payload.filter((m) => m.member_only).map((m) => m.internal_id).sort();
  eq(
    memberIds,
    [
      'deepseek-v4-flash-0731',
      'deepseek-v4-pro',
      'deepseek-v41-flash',
      'glm-53',
      'glm-53-flash',
      'kimi-k3',
    ],
    '6 个会员限制模型应标 member_only（ernie 已别名到 model-text，不标）',
  );
});

// ── SSE ───────────────────────────────────────────────────────

await test('sse：翻译改名并透传，[DONE] 收尾', () => {
  const tr = sse.createTranslator({ model: 'my-model' });
  const frames = tr.translate(`data: ${JSON.stringify({ id: 'x', choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: null }] })}`);
  eq(frames.length, 1);
  eq(JSON.parse(frames[0]).model, 'my-model');
  eq(tr.translate('data: [DONE]'), ['[DONE]']);
});

await test('sse：流内 error 帧转成错误对象', () => {
  const tr = sse.createTranslator({ model: 'm' });
  const frames = tr.translate(`data: ${JSON.stringify({ error: { message: 'boom', code: 500 } })}`);
  const parsed = JSON.parse(frames[0]);
  eq(parsed.error.message, 'boom');
});

await test('sse：聚合正文、工具调用与 usage', () => {
  const agg = sse.createAggregator('m');
  const tr = sse.createTranslator({ model: 'm' });
  const feed = (obj) => agg.push(tr.translate(`data: ${JSON.stringify(obj)}`));
  feed({ id: '1', choices: [{ index: 0, delta: { role: 'assistant', content: '你' } }] });
  feed({ id: '1', choices: [{ index: 0, delta: { content: '好' } }] });
  feed({ id: '1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'get_', arguments: '{"a"' } }] } }] });
  feed({ id: '1', choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { name: 'time', arguments: ':1}' } }] } }] });
  feed({ id: '1', choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } });
  const out = agg.result();
  eq(out.choices[0].message.content, '你好');
  eq(out.choices[0].message.tool_calls[0].function.name, 'get_time');
  eq(out.choices[0].message.tool_calls[0].function.arguments, '{"a":1}');
  eq(out.choices[0].finish_reason, 'tool_calls');
  eq(out.usage.total_tokens, 5);
});

await test('sse：空流判空', () => {
  const agg = sse.createAggregator('m');
  assert(agg.isEmpty(), '没有内容时应为空');
});

// ── token 单飞 ────────────────────────────────────────────────

await test('token：并发去重，缓存命中不再请求', async () => {
  const calls = mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk-1', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
  });
  try {
    const cookies = dumate.parseCookieString('bce-sessionid=single');
    const [a, b] = await Promise.all([dumate.gatewayToken(cookies), dumate.gatewayToken(cookies)]);
    eq(a.token, 'tk-1');
    eq(b.token, 'tk-1');
    await dumate.gatewayToken(cookies);
    eq(calls.length, 1, '单飞 + 缓存应只打一次 token 接口');
  } finally {
    restoreFetch();
  }
});

// ── console 接口判定 ──────────────────────────────────────────

await test('console：HTML 登录页判登录失效', async () => {
  mockFetch({
    'loginBonusInfo': {
      ok: true,
      status: 200,
      headers: { get: () => 'text/html' },
      text: async () => '<!DOCTYPE html><html>请登录</html>',
      body: null,
    },
  });
  try {
    let err = null;
    try {
      await dumate.consoleRequest('GET', '/api/dumate/points/loginBonusInfo', dumate.parseCookieString('bce-sessionid=x'));
    } catch (e) {
      err = e;
    }
    assert(err && err.signIn === 'expired', '应映射为登录失效');
  } finally {
    restoreFetch();
  }
});

await test('console：3xx 判登录失效而不是网络错误', async () => {
  mockFetch({
    'user/info': { ok: false, status: 302, headers: { get: () => 'text/html' }, text: async () => '', body: null },
  });
  try {
    let err = null;
    try {
      await dumate.fetchUserInfo(dumate.parseCookieString('bce-sessionid=x'));
    } catch (e) {
      err = e;
    }
    assert(err && err.signIn === 'expired', '3xx 应判登录失效');
  } finally {
    restoreFetch();
  }
});

await test('console：403 无登录文案不判登录失效（含 WAF HTML 页）', async () => {
  for (const route of [
    jsonResponse({ code: 403, message: 'Forbidden by WAF' }, 403),
    { ok: false, status: 403, headers: { get: () => 'text/html' }, text: async () => '<!DOCTYPE html><html>WAF blocked</html>', body: null },
  ]) {
    mockFetch({ 'loginBonusInfo': route });
    try {
      const r = await dumate.consoleRequest('GET', '/api/dumate/points/loginBonusInfo', dumate.parseCookieString('bce-sessionid=waf')).then(
        (ok) => ({ ok }),
        (e) => ({ err: e }),
      );
      assert(r.err && r.err.signIn !== 'expired', '无登录文案的 403 不应判登录失效');
      eq(r.err.status, 403);
    } finally {
      restoreFetch();
    }
  }
});

await test('console：403 带登录文案与 401 仍判登录失效', async () => {
  for (const route of [
    jsonResponse({ code: 403, message: '登录凭证已过期' }, 403),
    jsonResponse({ code: 401, message: 'unauthorized' }, 401),
  ]) {
    mockFetch({ 'loginBonusInfo': route });
    try {
      const r = await dumate.consoleRequest('GET', '/api/dumate/points/loginBonusInfo', dumate.parseCookieString('bce-sessionid=exp')).then(
        (ok) => ({ ok }),
        (e) => ({ err: e }),
      );
      assert(r.err && r.err.signIn === 'expired', '应判登录失效');
    } finally {
      restoreFetch();
    }
  }
});

// ── 签到五分支 ────────────────────────────────────────────────

await test('积分：只算搭子池 active 包，其它产品池与未生效分期只展示', async () => {
  mockFetch({
    quota_overview: jsonResponse({
      code: 0,
      result: {
        totalPoints: '40920.00',
        usedPoints: '1020.72',
        subscription: [
          { product: 'dumate', status: 'active', totalPoints: '25000.00', usedPoints: '920.72', expireDate: 1797137074 },
          { product: 'dumate', status: 'used', totalPoints: '100.00', usedPoints: '100.00', expireDate: 1796918400 },
          { product: 'dumate', status: 'inactive', totalPoints: '3000.00', usedPoints: '0.00' },
        ],
        incremental: [
          { product: 'comate', status: 'active', totalPoints: '5000.00', usedPoints: '0.00', expireDate: 4102415940 },
        ],
      },
    }),
    loginBonusInfo: jsonResponse({ code: 0, result: { hasIssued: false } }),
  });
  try {
    const p = await dumate.fetchPoints(dumate.parseCookieString('bce-sessionid=pool-mix'));
    eq(p.total, 25000, 'total 只算搭子池 active 包，不含顶层 totalPoints');
    eq(p.used, 920.72, 'used 不含 used 历史包与 comate 池');
    eq(p.credit, 24079.28);
    eq(p.otherPools, { comate: 5000 }, '其它产品池只展示');
    eq(p.futurePoints, 3000, '未生效分期只提示');
    eq(p.expiringAt, 1797137074000, '到期预警只看搭子池');
  } finally {
    restoreFetch();
  }
});

await test('积分：纯搭子池时与顶层口径一致（不改变老账号结果）', async () => {
  mockFetch({
    quota_overview: jsonResponse({
      code: 0,
      result: {
        totalPoints: '6190.00',
        usedPoints: '0',
        subscription: [
          { product: 'dumate', status: 'active', totalPoints: '5000.00', usedPoints: '0.00', expireDate: 1799510399 },
        ],
        incremental: [
          { product: 'dumate', status: 'active', totalPoints: '1190.00', usedPoints: '0.00', expireDate: 1799510399 },
        ],
      },
    }),
    loginBonusInfo: jsonResponse({ code: 0, result: { hasIssued: true, totalTimes: 9 } }),
  });
  try {
    const p = await dumate.fetchPoints(dumate.parseCookieString('bce-sessionid=pool-pure'));
    eq(p.total, 6190);
    eq(p.used, 0);
    eq(p.credit, 6190);
    eq(p.otherPools, {});
    eq(p.futurePoints, 0);
    eq(p.checkinDone, true);
    eq(p.checkinDays, 9);
  } finally {
    restoreFetch();
  }
});

await test('token：主域网络错误切备用 host，401 不切', async () => {
  const calls = mockFetch({
    'console.bce.baidu.com/api/dumate/app/token/get': () => {
      throw new Error('ECONNRESET');
    },
    'dumate.baidu.com/api/dumate/app/token/get': jsonResponse({
      code: 0,
      result: { token: 'tk-backup', expired_at: new Date(Date.now() + 3600_000).toISOString() },
    }),
  });
  try {
    const cred = await dumate.gatewayToken(dumate.parseCookieString('bce-sessionid=host-fallback'));
    eq(cred.token, 'tk-backup');
    eq(calls.length, 2, '网络错误应换一个 host');
    eq(calls[1].url.includes('dumate.baidu.com'), true);
  } finally {
    restoreFetch();
  }

  const calls401 = mockFetch({
    'console.bce.baidu.com/api/dumate/app/token/get': {
      ok: false,
      status: 401,
      headers: { get: () => 'application/json' },
      text: async () => '{"code":10001,"message":"未登录"}',
      body: null,
    },
    'dumate.baidu.com/api/dumate/app/token/get': jsonResponse({ code: 0, result: { token: 'should-not-use' } }),
  });
  try {
    let threw = false;
    try {
      await dumate.gatewayToken(dumate.parseCookieString('bce-sessionid=host-401'));
    } catch (e) {
      threw = true;
      eq(e.signIn, 'expired');
    }
    assert(threw, '401 应报登录失效');
    eq(calls401.length, 1, '登录失效不应换 host');
  } finally {
    restoreFetch();
  }
});

await test('签到：今日已签（done）', async () => {
  mockFetch({ 'loginBonusInfo': jsonResponse({ code: 0, result: { hasIssued: true, totalTimes: 7 } }) });
  try {
    const r = await dumate.checkin(dumate.parseCookieString('bce-sessionid=done'));
    eq(r.outcome, 'done');
    assert(r.message.includes('7'), '消息应带累计天数');
  } finally {
    restoreFetch();
  }
});

await test('签到：本次领取（claimed）按差额报积分', async () => {
  mockFetch({
    'loginBonusInfo': [
      jsonResponse({ code: 0, result: { hasIssued: false, totalPoints: '100' } }),
      jsonResponse({ code: 0, result: { hasIssued: true, totalPoints: '150', totalTimes: 3 } }),
    ],
    'points/loginBonus': jsonResponse({ code: 0, result: {} }),
  });
  try {
    const r = await dumate.checkin(dumate.parseCookieString('bce-sessionid=claim'));
    eq(r.outcome, 'claimed');
    eq(r.delta, 50);
    assert(r.message.includes('+50'), '消息应带实际到账积分');
  } finally {
    restoreFetch();
  }
});

await test('签到：POST 成功但未到账（inactive，不谎报）', async () => {
  mockFetch({
    'loginBonusInfo': jsonResponse({ code: 0, result: { hasIssued: false, totalPoints: '100' } }),
    'points/loginBonus': jsonResponse({ code: 0, result: {} }),
  });
  try {
    const r = await dumate.checkin(dumate.parseCookieString('bce-sessionid=inactive'));
    eq(r.outcome, 'inactive');
    assert(!r.message.includes('成功'), '未到账不能报成功');
  } finally {
    restoreFetch();
  }
});

await test('签到：接口报登录凭证错误（failed + signIn）', async () => {
  mockFetch({
    'loginBonusInfo': jsonResponse({ code: 401, message: '登录凭证已过期' }),
  });
  try {
    const r = await dumate.checkin(dumate.parseCookieString('bce-sessionid=expired-checkin')).then(
      (ok) => ({ ok }),
      (e) => ({ err: e }),
    );
    assert(r.err && r.err.signIn === 'expired', '过期应抛 signIn 错误');
  } finally {
    restoreFetch();
  }
});

await test('console：业务错误带 code（410105）', async () => {
  mockFetch({
    'points/loginBonus': jsonResponse({
      code: 410105,
      message: '您当前版本无法参加此活动，请更新成最新版本',
      success: false,
    }),
  });
  try {
    const r = await dumate.consoleRequest(
      'POST',
      '/api/dumate/points/loginBonus',
      dumate.parseCookieString('bce-sessionid=code'),
      {},
    ).then((ok) => ({ ok }), (e) => ({ err: e }));
    assert(r.err && r.err.code === 410105, '业务错误应带上游 code');
    assert(r.err.noRetry === true, '业务错误不应重试');
  } finally {
    restoreFetch();
  }
});

await test('签到：PC 端 410105 降级网页端领 200', async () => {
  const calls = mockFetch({
    'console.bce.baidu.com/api/dumate/points/loginBonusInfo': jsonResponse({
      code: 0,
      result: { hasIssued: false, totalPoints: '100' },
    }),
    'dumate.baidu.com/api/dumate/points/loginBonusInfo': [
      jsonResponse({ code: 0, result: { hasIssued: false, totalPoints: '100' } }),
      jsonResponse({ code: 0, result: { hasIssued: true, totalPoints: '300', totalTimes: 12 } }),
    ],
    'console.bce.baidu.com/api/dumate/points/loginBonus': jsonResponse({
      code: 410105,
      message: '您当前版本无法参加此活动，请更新成最新版本',
      success: false,
      result: false,
    }),
    'dumate.baidu.com/api/dumate/points/loginBonus': jsonResponse({ code: 0, result: {} }),
  });
  try {
    const r = await dumate.checkin(dumate.parseCookieString('bce-sessionid=dual; BDUSS=bd'));
    eq(r.outcome, 'claimed');
    eq(r.delta, 200);
    assert(r.message.includes('+200'), '消息应带网页端到账积分');
    assert(r.message.includes('网页端'), '消息应注明网页端');
    assert(r.message.includes('PC 端补领 300 受限'), '消息应注明 PC 端受限');
    assert(r.message.includes('当前版本无法参加此活动'), '消息应带 PC 端错误原文');
    const post = calls.find(
      (c) => c.url.includes('dumate.baidu.com/api/dumate/points/loginBonus') && c.init.method === 'POST',
    );
    assert(post, '应实际 POST 网页端 loginBonus');
    const h = post.init.headers;
    assert(!('dumate-version' in h), '网页端不应带 dumate-version 头');
    eq(h['X-Dumate-Client-Type'], 'web');
    eq(h.Origin, 'https://dumate.baidu.com');
    eq(h.Referer, 'https://dumate.baidu.com/app');
    assert(h.Cookie.includes('bce-sessionid=dual') && h.Cookie.includes('BDUSS=bd'), '网页端应带 baidu 域 Cookie');
    const body = JSON.parse(post.init.body);
    const rc = body && body.riskContext;
    assert(rc, '网页端签到 body 应带 riskContext');
    eq(rc.app, 'universe');
    eq(rc.js_env, 'h5');
    eq(rc.ver, '');
    assert(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(rc.c), 'riskContext.c 应是 uuid');
    assert(String(rc.ua).includes('Chrome'), 'riskContext.ua 应是浏览器 UA');
  } finally {
    restoreFetch();
  }
});

await test('签到：PC 端 410105 且网页端已签（done）', async () => {
  const calls = mockFetch({
    'console.bce.baidu.com/api/dumate/points/loginBonusInfo': jsonResponse({
      code: 0,
      result: { hasIssued: false },
    }),
    'console.bce.baidu.com/api/dumate/points/loginBonus': jsonResponse({
      code: 410105,
      message: '您当前版本无法参加此活动，请更新成最新版本',
      success: false,
    }),
    'dumate.baidu.com/api/dumate/points/loginBonusInfo': jsonResponse({
      code: 0,
      result: { hasIssued: true, totalTimes: 5 },
    }),
  });
  try {
    const r = await dumate.checkin(dumate.parseCookieString('bce-sessionid=dual-done'));
    eq(r.outcome, 'done');
    assert(r.message.includes('网页端已签'), '消息应注明网页端已签');
    assert(r.message.includes('PC 端补领 300 受限'), '消息应注明 PC 端受限');
    assert(
      !calls.some((c) => c.init && c.init.method === 'POST' && c.url.includes('dumate.baidu.com')),
      '网页端已签不应再 POST',
    );
  } finally {
    restoreFetch();
  }
});

await test('签到：网页端 POST 未到账报 inactive 不谎报', async () => {
  mockFetch({
    'console.bce.baidu.com/api/dumate/points/loginBonusInfo': jsonResponse({
      code: 0,
      result: { hasIssued: false, totalPoints: '100' },
    }),
    'dumate.baidu.com/api/dumate/points/loginBonusInfo': jsonResponse({
      code: 0,
      result: { hasIssued: false, totalPoints: '100' },
    }),
    'console.bce.baidu.com/api/dumate/points/loginBonus': jsonResponse({
      code: 410105,
      message: '您当前版本无法参加此活动，请更新成最新版本',
      success: false,
    }),
    'dumate.baidu.com/api/dumate/points/loginBonus': jsonResponse({ code: 0, result: {} }),
  });
  try {
    const r = await dumate.checkin(dumate.parseCookieString('bce-sessionid=dual-inactive'));
    eq(r.outcome, 'inactive');
    assert(r.message.includes('尚未到账'), '应说明未到账');
    assert(!r.message.includes('签到成功'), '未到账不能报成功');
    assert(r.message.includes('PC 端补领 300 受限'), '应说明 PC 端受限');
  } finally {
    restoreFetch();
  }
});

await test('签到：PC 端 410105 且网页端 401 判登录失效', async () => {
  mockFetch({
    'console.bce.baidu.com/api/dumate/points/loginBonusInfo': jsonResponse({
      code: 0,
      result: { hasIssued: false },
    }),
    'console.bce.baidu.com/api/dumate/points/loginBonus': jsonResponse({
      code: 410105,
      message: '您当前版本无法参加此活动，请更新成最新版本',
      success: false,
    }),
    'dumate.baidu.com/api/dumate/points/loginBonusInfo': jsonResponse(
      { code: 10001, message: '登录已经过期' },
      401,
    ),
  });
  try {
    const r = await dumate.checkin(dumate.parseCookieString('bce-sessionid=dual-401')).then(
      (ok) => ({ ok }),
      (e) => ({ err: e }),
    );
    assert(r.err && r.err.signIn === 'expired', '网页端 401 应抛 signIn 错误');
  } finally {
    restoreFetch();
  }
});

await test('签到：PC 410105 且网页端业务错误给出合并提示', async () => {
  mockFetch({
    'console.bce.baidu.com/api/dumate/points/loginBonusInfo': jsonResponse({
      code: 0,
      result: { hasIssued: false },
    }),
    'dumate.baidu.com/api/dumate/points/loginBonusInfo': jsonResponse({
      code: 0,
      result: { hasIssued: false },
    }),
    'console.bce.baidu.com/api/dumate/points/loginBonus': jsonResponse({
      code: 410105,
      message: '您当前版本无法参加此活动，请更新成最新版本',
      success: false,
    }),
    'dumate.baidu.com/api/dumate/points/loginBonus': jsonResponse({
      code: 50001,
      message: '活动太火爆了',
      success: false,
    }),
  });
  try {
    const r = await dumate.checkin(dumate.parseCookieString('bce-sessionid=dual-err')).then(
      (ok) => ({ ok }),
      (e) => ({ err: e }),
    );
    assert(r.err, '两端都失败应抛错');
    assert(r.err.noRetry === true, '业务错误不应重试');
    assert(r.err.message.includes('网页端签到失败'), '应注明网页端失败');
    assert(r.err.message.includes('活动太火爆了'), '应带网页端错误原文');
    assert(r.err.message.includes('PC 端补领 300 受限'), '应带 PC 端受限提示');
  } finally {
    restoreFetch();
  }
});

// ── 对话与 401 自愈 ───────────────────────────────────────────

await test('openChat：上游 400 不认 stream_options 时剥掉重试并记住', async () => {
  dumate.__resetUsageSupport();
  const calls = mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': [
      {
        ok: false,
        status: 400,
        headers: { get: () => 'application/json' },
        text: async () => JSON.stringify({ error: { message: 'unknown parameter: stream_options' } }),
        body: null,
      },
      sseResponse([JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' } }] }), '[DONE]']),
    ],
  });
  try {
    const body = dumate.prepareChatBody({ model: 'kimi-k3', messages: [] });
    const r = await dumate.openChat(dumate.parseCookieString('bce-sessionid=usage-fallback'), body, () => {});
    eq(r.status, 200);
    eq(r.usageFellBack, true);
    const chats = calls.filter((c) => c.url.includes('chat/completions'));
    eq(chats.length, 2, '应只重试一次');
    assert('stream_options' in JSON.parse(chats[0].init.body), '首次应带 stream_options');
    assert(!('stream_options' in JSON.parse(chats[1].init.body)), '重试应剥掉 stream_options');
    eq(dumate.__usageSupport(), 'unsupported');
    assert(!('stream_options' in JSON.parse(dumate.prepareChatBody({ model: 'm' }))), '降级后后续请求不再带');
  } finally {
    restoreFetch();
    dumate.__resetUsageSupport();
  }
});

await test('openChat：400 与 stream_options 无关时不降级、原样报错', async () => {
  dumate.__resetUsageSupport();
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': {
      ok: false,
      status: 400,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({ error: { message: 'messages must not be empty' } }),
      body: null,
    },
  });
  try {
    const body = dumate.prepareChatBody({ model: 'kimi-k3', messages: [] });
    const r = await dumate.openChat(dumate.parseCookieString('bce-sessionid=usage-400'), body, () => {});
    eq(r.status, 400);
    eq(r.usageFellBack, false);
    eq(r.upstreamError.includes('messages must not be empty'), true, '非 2xx 也要带脱敏摘要');
    eq(dumate.__usageSupport(), 'unknown');
  } finally {
    restoreFetch();
    dumate.__resetUsageSupport();
  }
});

await test('openChat：429 提取错误摘要、Retry-After 和请求 ID 并脱敏', async () => {
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': {
      ok: false,
      status: 429,
      headers: { get: (name) => ({ 'retry-after': '30', 'x-request-id': 'req-123' }[name] || 'application/json') },
      text: async () => JSON.stringify({ error: { code: 'RATE_LIMIT', type: 'requests', message: 'too many requests; bearer abcdef0123456789abcdef0123456789' } }),
      body: null,
    },
  });
  try {
    const r = await dumate.openChat(dumate.parseCookieString('bce-sessionid=rate-limit'), '{}', () => {});
    eq(r.status, 429);
    eq(r.upstreamError.includes('RATE_LIMIT'), true);
    eq(r.upstreamError.includes('too many requests'), true);
    eq(r.upstreamError.includes('abcdef0123456789'), false, '摘要不能保留 token 样式凭据');
    eq(r.retryAfter, '30');
    eq(r.upstreamRequestId, 'req-123');
  } finally {
    restoreFetch();
  }
});

await test('openChat：429 优先读 guard-retry-after-ms（毫秒）', async () => {
  dumate.__resetUsageSupport();
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': {
      ok: false,
      status: 429,
      // 百度实际只给自定义头，标准 retry-after 缺失
      headers: { get: (name) => (name === 'guard-retry-after-ms' ? '1215768' : null) },
      text: async () => '{"error":{"message":"limited"}}',
      body: null,
    },
  });
  try {
    const r = await dumate.openChat(dumate.parseCookieString('bce-sessionid=guard-hdr'), '{}', () => {});
    eq(r.status, 429);
    eq(r.retryAfter, '');
    eq(r.retryAfterMs, 1215768, '自定义头是毫秒，直接采用');
  } finally {
    restoreFetch();
    dumate.__resetUsageSupport();
  }
});

await test('openChat：只有标准 retry-after 时换算成毫秒', async () => {
  dumate.__resetUsageSupport();
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': {
      ok: false,
      status: 429,
      headers: { get: (name) => (name === 'retry-after' ? '30' : null) },
      text: async () => '{}',
      body: null,
    },
  });
  try {
    const r = await dumate.openChat(dumate.parseCookieString('bce-sessionid=std-hdr'), '{}', () => {});
    eq(r.retryAfter, '30');
    eq(r.retryAfterMs, 30000);
  } finally {
    restoreFetch();
    dumate.__resetUsageSupport();
  }
});

await test('openChat：token 重取后仍 401 返回登录失效', async () => {
  const calls = mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': { ok: false, status: 401, headers: { get: () => 'application/json' }, text: async () => '{"error":{"message":"expired"}}', body: null },
  });
  try {
    const r = await dumate.openChat(dumate.parseCookieString('bce-sessionid=chat401'), '{}', () => {});
    eq(r.status, 401);
    eq(r.signIn, true);
    eq(calls.filter((c) => c.url.includes('token/get')).length, 2, '应重取一次 token');
    eq(calls.filter((c) => c.url.includes('chat/completions')).length, 2, '应重试一次对话');
  } finally {
    restoreFetch();
  }
});

await test('openChat：流式帧逐行回传', async () => {
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': sseResponse([JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' } }] }), '[DONE]']),
  });
  try {
    const lines = [];
    const r = await dumate.openChat(dumate.parseCookieString('bce-sessionid=chatok'), '{}', (line) => lines.push(line));
    eq(r.status, 200);
    assert(lines.some((l) => l.includes('"content":"hi"')), '应收到正文帧');
    assert(lines.some((l) => l.trim() === 'data: [DONE]'), '应收到结束帧');
  } finally {
    restoreFetch();
  }
});

await test('openChat：补上账号标识三头，账号 id 非法时回落 global', async () => {
  const calls = mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': sseResponse(['[DONE]']),
  });
  try {
    await dumate.openChat(dumate.parseCookieString('bce-sessionid=hdr1'), '{}', () => {}, { accountId: 'abc123def' });
    const first = calls.find((c) => c.url.includes('chat/completions')).init.headers;
    eq(first['X-Dumate-Client-Type'], 'web');
    eq(first['X-Dumate-Prd-Source'], 'personal');
    eq(first['X-Dumate-Account-Id'], 'abc123def');
    assert(!('X-Dumate-Device-Id' in first), '没有真实设备 id 就不发');
    await dumate.openChat(dumate.parseCookieString('bce-sessionid=hdr2'), '{}', () => {}, { accountId: 'bad id!' });
    const second = calls.filter((c) => c.url.includes('chat/completions'))[1].init.headers;
    eq(second['X-Dumate-Account-Id'], 'global', '非法 id 回落 global');
  } finally {
    restoreFetch();
  }
});

await test('openChat：上游请求带 Bearer token，且不带 cookie', async () => {
  const calls = mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk-abc', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': sseResponse(['[DONE]']),
  });
  try {
    await dumate.openChat(dumate.parseCookieString('bce-sessionid=chatheaders'), '{"model":"m"}', () => {});
    const chat = calls.find((c) => c.url.includes('chat/completions'));
    eq(chat.init.headers.Authorization, 'Bearer tk-abc');
    assert(!('Cookie' in chat.init.headers), '对话请求不应带 cookie');
  } finally {
    restoreFetch();
  }
});

await test('cookie：白名单只留 DuMate 需要的四项', () => {
  const raw = dumate.parseCookieString('bce-sessionid=s1; bce-user-info=u1; BDUSS=b1; STOKEN=t1; BAIDUID=x; PSTM=y; pan_token=z');
  const kept = dumate.filterCookies(raw);
  eq(kept.map((c) => c.name), ['bce-sessionid', 'bce-user-info', 'BDUSS', 'STOKEN']);
  assert(dumate.COOKIE_WHITELIST.includes('bce-sessionid'), '会话 Cookie 必须在白名单');
});

await test('429 冷却配置：默认 10 分钟，合法范围 1-1440', () => {
  eq(configLib.rateLimitCooldownMinutes(), 10);
  const cfg = configLib.read();
  configLib.write(Object.assign({}, cfg, { rateLimitCooldownMinutes: 37 }));
  eq(configLib.rateLimitCooldownMinutes(), 37);
  configLib.write(Object.assign({}, cfg, { rateLimitCooldownMinutes: 1441 }));
  eq(configLib.rateLimitCooldownMinutes(), 10, '非法值回落默认值');
  configLib.write(cfg);
});

await test('账号字段：新建带 lastLoginAt，invalidAt 默认 0 且对外可见', () => {
  const acc = accountsLib.makeAccount({ uid: 'u-1', name: 'n', cookies: [{ name: 'bce-sessionid', value: 'x' }] });
  assert(acc.lastLoginAt > 0, '新建账号应记入库时间');
  eq(acc.invalidAt, 0);
  const view = accountsLib.publicView(acc);
  eq(view.lastLoginAt, acc.lastLoginAt);
  eq(view.invalidAt, 0);
  eq(view.otherPools, {}, '老数据无分池字段时给空对象，页面不报错');
  eq(view.futurePoints, 0);

  const withPools = accountsLib.publicView(Object.assign({}, acc, { otherPools: { comate: 5000 }, futurePoints: 3000 }));
  eq(withPools.otherPools, { comate: 5000 }, '其它产品池要对页面可见');
  eq(withPools.futurePoints, 3000);
});

await test('账号状态：markInvalid 记失效时间，backfillTimes 回填老数据', () => {
  const list = [
    { uid: 'a', valid: 'ok', addedAt: 1000, lastLoginAt: 0 },
    { uid: 'b', valid: 'invalid', addedAt: 2000, checkedAt: 3000, invalidAt: 0 },
  ];
  assert(accountsLib.backfillTimes(list), '应有改动');
  eq(list[0].lastLoginAt, 1000, '缺 lastLoginAt 用 addedAt');
  eq(list[1].invalidAt, 3000, '缺 invalidAt 用 checkedAt');
  assert(!accountsLib.backfillTimes(list), '再跑一次不应有改动');
  eq(accountsLib.markInvalid(list, 'a', 5000), true);
  eq(list[0].valid, 'invalid');
  eq(list[0].invalidAt, 5000);
  eq(accountsLib.markInvalid(list, 'zz', 5000), false);
});

await test('账号顺序：top/up/down 生效且端点不越界', () => {
  const list = [{ uid: 'a' }, { uid: 'b' }, { uid: 'c' }];
  eq(accountsLib.move(list, 'b', 'up'), { ok: true, moved: true });
  eq(list.map((x) => x.uid), ['b', 'a', 'c']);
  eq(accountsLib.move(list, 'b', 'up'), { ok: true, moved: false }, '已在首位不越界');
  eq(accountsLib.move(list, 'c', 'down'), { ok: true, moved: false }, '已在末位不越界');
  eq(accountsLib.move(list, 'c', 'top'), { ok: true, moved: true });
  eq(list.map((x) => x.uid), ['c', 'b', 'a']);
  eq(accountsLib.move(list, 'zz', 'up'), { ok: false, reason: 'not_found' });
  eq(accountsLib.move(list, 'c', 'sideways'), { ok: false, reason: 'bad_direction' });
});

await test('页面：账号操作抽屉可复制登录凭证', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const html = fs.readFileSync(path.join(root, 'pages/config.html'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'dist/main.js'), 'utf8');
  assert(html.includes('<button class="sheet-item" @click="copyCredentials">复制登录凭证</button>'), '页面应有复制登录凭证按钮');
  assert(html.includes("invoke('ui.copy_credentials', { uid: target.uid })"), '页面应调用 ui.copy_credentials');
  assert(html.includes('copyCredentials,'), 'copyCredentials 应暴露给模板');
  assert(main.includes("'ui.copy_credentials': async"), 'runtime 应注册 ui.copy_credentials');
});

await test('凭据文本：导出包一行一个账号并跳过无凭据账号', () => {
  const bundle = credentialText.exportBundle([
    { uid: 'u1', name: '甲', cookies: [{ name: 'bce-sessionid', value: 's1' }, { name: 'BDUSS', value: 'b1' }] },
    { uid: 'u2', name: '乙', cookies: [] },
    { uid: 'u3', name: '', cookies: [{ name: '', value: 'x' }, { name: 'BDUSS', value: '' }] },
  ]);
  eq(bundle.count, 1);
  eq(bundle.text, 'bce-sessionid=s1; BDUSS=b1');
  eq(bundle.skipped.length, 2);
  eq(bundle.skipped[0], '乙');
});

await test('凭据文本：批量拆分按换行与 --- 分隔并去重', () => {
  const texts = credentialText.splitCredentialTexts(
    'bce-sessionid=a; BDUSS=1\n\n---\n bce-sessionid=b; BDUSS=2 \r\nbce-sessionid=a; BDUSS=1\n',
  );
  eq(texts.length, 2);
  eq(texts[0], 'bce-sessionid=a; BDUSS=1');
  eq(texts[1], 'bce-sessionid=b; BDUSS=2');
});

await test('页面：账号页有导出按钮，粘贴区走批量导入', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const html = fs.readFileSync(path.join(root, 'pages/config.html'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'dist/main.js'), 'utf8');
  assert(html.includes('@click="exportAll"'), '页面应有导出按钮');
  assert(html.includes("invoke('ui.copy_credentials', { scope: 'all' })"), '导出应调用 ui.copy_credentials scope=all');
  assert(html.includes("invoke('ui.import_credentials'"), '粘贴区应调用 ui.import_credentials');
  assert(html.includes('exportAll,'), 'exportAll 应暴露给模板');
  assert(main.includes("'ui.import_credentials': async"), 'runtime 应注册 ui.import_credentials');
  assert(main.includes("args.scope === 'all'"), 'copy_credentials 应支持 scope=all');
});

await test('页面：签到按钮按账号独立忙碌态，批量含已停用账号', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const html = fs.readFileSync(path.join(root, 'pages/config.html'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'dist/main.js'), 'utf8');
  assert(html.includes(':disabled="isCheckinBusy(a.uid)"'), '单账号签到按钮应按账号忙碌态禁用');
  assert(html.includes("{{ isCheckinBusy(a.uid) ? '签到中…' : '签到' }}"), '单账号签到按钮应有进行中文案');
  assert(html.includes('anyCheckinBusy'), '批量按钮应避开正在单签的账号');
  assert(html.includes('anyCheckinBusy,') && html.includes('isCheckinBusy,'), '忙碌态应暴露给模板');
  assert(html.includes('checkinUidBusy.value = { ...checkinUidBusy.value, [uid]: true }'), '单账号签到应先置忙碌再发请求');
  const start = main.indexOf("'tools.checkin'");
  const end = main.indexOf("'tools.points'");
  assert(start > 0 && end > start, '应能找到 tools.checkin 处理器');
  assert(main.slice(start, end).includes('enabled !== false') === false, '批量签到不应排除已停用账号');
});

await test('页面：单账号刷新按钮、开关位置与按钮顺序', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const html = fs.readFileSync(path.join(root, 'pages/config.html'), 'utf8');
  assert(html.includes(':disabled="isPointsBusy(a.uid)" @click="refreshPointsOne(a.uid)">刷新</button>'), '单账号刷新按钮文案固定「刷新」并按账号禁用');
  assert(html.includes("invoke('ui.points', { uid })"), '单账号刷新应调用 ui.points(uid)');
  assert(html.includes('isPointsBusy,') && html.includes('refreshPointsOne,'), '刷新忙碌态应暴露给模板');
  assert(html.includes('pointsBusy || anyPointsBusy'), '刷新全部应避开正在单刷的账号');
  assert(html.includes('class="acct-row"'), '账号行应为纵向卡片结构');
  assert(/class="acct-head"[\s\S]*?aicode-switch[\s\S]*?<\/div>/.test(html), '开关应在标题行尾部');
  const row = html.slice(html.indexOf('class="acct-row"'));
  const actionsStart = row.indexOf('class="acct-actions"');
  const actions = row.slice(actionsStart, row.indexOf('aria-label="更多操作"'));
  assert(actionsStart > 0 && actions.includes('refreshPointsOne') && actions.indexOf('refreshPointsOne') < actions.indexOf('checkinOne'), '操作行按钮顺序应为 刷新 → 签到 → ⋯');
  assert(html.includes('.acct-actions .more-btn { margin-left: auto; }'), '⋯ 应靠右');
  assert(html.includes('class="btn ghost more-btn"'), '⋯ 按钮应带 more-btn');
});

await test('积分记录：账单与消耗明细接口参数与字段映射', async () => {
  const calls = mockFetch({
    'dumate.baidu.com/api/dumate/points/records/charge': jsonResponse({
      code: 0,
      result: {
        totalCount: 1,
        list: [{ changeType: 'free_grant', createdAt: 1797728676, expiredAt: 1800000000, pointsChange: '+500', secret: 'drop' }],
      },
    }),
    'dumate.baidu.com/api/dumate/points/records/usageByQuery': jsonResponse({
      code: 0,
      result: {
        totalCount: 1,
        consumedPoints: '12.50',
        list: [
          {
            sessionId: 's1',
            sessionName: '会话',
            requestId: 'r1',
            query: '你好',
            createdAt: 1797728676,
            points: '12.50',
            pointsChange: '-12.50',
            expectedPoints: '0',
            reason: 'chat',
          },
        ],
      },
    }),
    'dumate.baidu.com/api/dumate/points/records/usage': jsonResponse({
      code: 0,
      result: {
        totalCount: 1,
        consumedPoints: '3.00',
        list: [
          {
            createdAt: 1797728676,
            operationName: '模型调用',
            skillAPICode: '',
            conversationName: '会话',
            requestId: 'r2',
            pointsChange: '-3.00',
          },
        ],
      },
    }),
  });
  try {
    const cookies = dumate.parseCookieString('bce-sessionid=rec; BDUSS=bd');
    const bills = await dumate.fetchPointBills(cookies, {
      startAt: 1797000000,
      endAt: 1798000000,
      page: 2,
      limit: 20,
    });
    eq(bills.totalCount, 1);
    eq(bills.list[0].changeType, 'free_grant');
    eq(bills.list[0].createdAt, 1797728676);
    eq(bills.list[0].expiredAt, 1800000000);
    eq(bills.list[0].pointsChange, '+500');
    assert(!('secret' in bills.list[0]), '账单只回传页面用得到的字段');
    const billUrl = calls[0].url;
    assert(
      billUrl.includes('page=2') &&
        billUrl.includes('limit=20') &&
        billUrl.includes('startAt=1797000000') &&
        billUrl.includes('endAt=1798000000'),
      '账单请求应带分页与时间范围',
    );
    const usage = await dumate.fetchPointUsage(cookies, {
      startAt: 1797000000,
      endAt: 1798000000,
      page: 1,
      limit: 50,
    });
    eq(usage.totalCount, 1);
    eq(usage.consumedPoints, '12.50');
    eq(usage.list[0].pointsChange, '-12.50');
    eq(usage.list[0].expectedPointsChange, '0');
    eq(usage.list[0].query, '你好');
    const usageCall = calls.find((c) => c.url.includes('usageByQuery'));
    assert(usageCall && usageCall.url.includes('limit=50'), '消耗明细请求应带参数');
    const ops = await dumate.fetchPointUsageOps(cookies, {
      startAt: 1797000000,
      endAt: 1798000000,
      page: 1,
      limit: 20,
    });
    eq(ops.totalCount, 1);
    eq(ops.consumedPoints, '3.00');
    eq(ops.list[0].operationName, '模型调用');
    eq(ops.list[0].pointsChange, '-3.00');
    const opsCall = calls.find(
      (c) =>
        c.url.includes('points/records/usage?') &&
        c.url.includes('page=1') &&
        c.url.includes('limit=20') &&
        c.url.includes('startAt=1797000000') &&
        c.url.includes('endAt=1798000000'),
    );
    assert(opsCall, '按操作消耗应走 records/usage 接口');
  } finally {
    restoreFetch();
  }
});

await test('页面：模型 tab 右侧有记录入口，内部有子 tab，runtime 注册 ui.point_records', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const html = fs.readFileSync(path.join(root, 'pages/config.html'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'dist/main.js'), 'utf8');
  assert(html.includes("tab === 'records'"), '页面应有记录 tab');
  assert(html.includes('积分账单') && html.includes('任务消耗'), '页内应有积分账单/任务消耗子 tab');
  assert(html.includes('按操作') && html.includes('按对话'), '任务消耗应有按操作/按对话子模式');
  assert(html.includes('memberOnly') && html.includes('需会员'), '模型页应有需会员标记');
  assert(html.includes("invoke('ui.point_records'"), '页面应调用 ui.point_records');
  assert(main.includes("'ui.point_records': async"), 'runtime 应注册 ui.point_records');
});

await test('批量预算：超预算的账号标 skipped 而不是拖超时', async () => {
  let ran = 0;
  const items = [{ uid: 'a' }, { uid: 'b' }, { uid: 'c' }];
  const results = await checkinLib.runWithBudget(
    items,
    async (item) => {
      ran += 1;
      await new Promise((r) => setTimeout(r, 15));
      return { uid: item.uid, ok: true };
    },
    20,
  );
  eq(ran, 2, '预算内只跑两个');
  eq(results.length, 3);
  eq(results[2].outcome, 'skipped');
  assert(results[2].message.includes('稍后'), '跳过要说明会重试');
});

// ── 签到日键 ──────────────────────────────────────────────────

await test('签到日键：北京时间跨日', () => {
  const utcEvening = Date.UTC(2026, 11, 2, 16, 30, 0); // 北京时间 12-03 00:30
  eq(checkinLib.beijingDateKey(utcEvening), '2026-12-03');
  const utcMorning = Date.UTC(2026, 11, 2, 1, 0, 0); // 北京时间 12-02 09:00
  eq(checkinLib.beijingDateKey(utcMorning), '2026-12-02');
});

await test('sse：finish_reason 不等于结束，[DONE] 才算', () => {
  const tr = sse.createTranslator({ model: 'm' });
  tr.translate(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'x' }, finish_reason: 'stop' }] })}`);
  eq(tr.sawFinishReason(), true);
  eq(tr.sawDone(), false, '没收到 [DONE] 不能算结束');
  tr.translate('data: [DONE]');
  eq(tr.sawDone(), true);
  eq(tr.translate(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'y' } }] })}`), [], '[DONE] 之后不再转发');
});

await test('sse：聚合能区分截断与流内错误', () => {
  const agg = sse.createAggregator('m');
  const tr = sse.createTranslator({ model: 'm' });
  agg.push(tr.translate(`data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: '半' } }] })}`));
  eq(agg.complete(), false, '没有 finish/[DONE] 应判截断');
  const agg2 = sse.createAggregator('m');
  const tr2 = sse.createTranslator({ model: 'm' });
  agg2.push(tr2.translate(`data: ${JSON.stringify({ error: { message: 'quota exhausted', code: 400 } })}`));
  eq(agg2.error().message, 'quota exhausted');
  eq(agg2.complete(), true);
});

await test('openChat：上游回 JSON 也能被翻译器接住', async () => {
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': jsonResponse({
      id: 'json-1',
      choices: [{ index: 0, message: { role: 'assistant', content: 'JSON 正文' }, finish_reason: 'stop' }],
    }),
  });
  try {
    const lines = [];
    const r = await dumate.openChat(dumate.parseCookieString('bce-sessionid=json-up'), '{}', (l) => lines.push(l));
    eq(r.status, 200);
    const tr = sse.createTranslator({ model: 'm' });
    const frames = lines.flatMap((l) => tr.translate(l));
    const objs = frames.filter((f) => f !== '[DONE]').map((f) => JSON.parse(f));
    eq(objs[0].choices[0].delta.content, 'JSON 正文');
  } finally {
    restoreFetch();
  }
});

await test('openChat：token 失效转成 401 而不是抛异常', async () => {
  mockFetch({ 'token/get': jsonResponse({ code: 401, message: '登录凭证已过期' }) });
  try {
    const r = await dumate.openChat(dumate.parseCookieString('bce-sessionid=dead-token'), '{}', () => {});
    eq(r.status, 401);
    eq(r.signIn, true);
  } finally {
    restoreFetch();
  }
});

// ── 网关集成：真 HTTP + 上游替身 ────────────────────────────

function httpPost(port, bodyText, key) {
  return new Promise((resolve, reject) => {
    const http = require('node:http');
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        path: '/v1/chat/completions',
        method: 'POST',
        // 不复用连接：上一个用例 stop() 会销毁连接池，复用会 sockets hang up
        agent: false,
        headers: {
          Authorization: `Bearer ${key}`,
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(bodyText),
        },
      },
      (res) => {
        let text = '';
        res.on('data', (c) => (text += c.toString('utf8')));
        res.on('end', () => resolve({ status: res.statusCode, text, headers: res.headers }));
      },
    );
    req.on('error', reject);
    req.end(bodyText);
  });
}

function httpGet(port, pathText) {
  return new Promise((resolve, reject) => {
    const http = require('node:http');
    const req = http.request({ host: '127.0.0.1', port, path: pathText, method: 'GET', agent: false }, (res) => {
      let text = '';
      res.on('data', (c) => (text += c.toString('utf8')));
      res.on('end', () => resolve({ status: res.statusCode, text }));
    });
    req.on('error', reject);
    req.end();
  });
}

let seedSeq = 0;

async function seedAccount(key) {
  seedSeq += 1;
  const suffix = String(seedSeq);
  await accountsLib.saveAll([
      {
        uid: 'test-uid-' + suffix,
        name: '测试账号',
        // 每个用例用不同 cookie：token 缓存按 cookie 串分键，不隔离会命中上一个用例的缓存
        cookies: [{ name: 'bce-sessionid', value: 's-' + suffix }],
        enabled: true,
        valid: 'ok',
        modelCooldowns: {},
        credit: 10,
        creditAt: Date.now(),
      },
    ]);
  const cfgFile = path.join(process.env.AICODE_DATA_DIR, 'config.json');
  fs.writeFileSync(
    cfgFile,
    JSON.stringify({ port: 18937, apiKeys: key === undefined ? ['test-key'] : key, autoStart: true, autoCheckin: false, strategy: 'credit' }),
  );
}

await test('网关集成：流式对话透传并改写模型名', async () => {
  await seedAccount();
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': sseResponse([
      JSON.stringify({ id: 'up-1', choices: [{ index: 0, delta: { role: 'assistant', content: '你好' }, finish_reason: null }] }),
      JSON.stringify({ id: 'up-1', choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
      '[DONE]',
    ]),
  });
  try {
    await gateway.start(18937);
    const r = await httpPost(18937, JSON.stringify({ model: 'kimi-k3', stream: true, messages: [{ role: 'user', content: 'hi' }] }), 'test-key');
    eq(r.status, 200);
    assert(r.text.includes('"model":"kimi-k3"'), 'SSE 帧应改写为请求的模型名');
    assert(r.text.includes('你好'), '应透传正文');
    assert(r.text.trim().endsWith('data: [DONE]'), '应以 [DONE] 收尾');
  } finally {
    await gateway.stop();
    restoreFetch();
  }
});

await test('网关集成：暴露名反查回上游 id 发请求，回显保持暴露名', async () => {
  await seedAccount();
  const calls = mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': sseResponse([
      JSON.stringify({ id: 'up-3', choices: [{ index: 0, delta: { content: '好' } }] }),
      '[DONE]',
    ]),
  });
  try {
    await gateway.start(18937);
    const r = await httpPost(18937, JSON.stringify({ model: 'glm-5.3', stream: true, messages: [] }), 'test-key');
    eq(r.status, 200);
    const chat = calls.find((c) => c.url.includes('chat/completions'));
    eq(JSON.parse(chat.init.body).model, 'glm-53', '应转成上游真实 id');
    assert(r.text.includes('"model":"glm-5.3"'), 'SSE 帧应回显暴露名');
  } finally {
    await gateway.stop();
    restoreFetch();
  }
});

await test('网关集成：非流式聚合为单个 completion', async () => {
  await seedAccount();
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': sseResponse([
      JSON.stringify({ id: 'up-2', choices: [{ index: 0, delta: { content: '聚' } }] }),
      JSON.stringify({ id: 'up-2', choices: [{ index: 0, delta: { content: '合' }, finish_reason: 'stop' }] }),
      '[DONE]',
    ]),
  });
  try {
    await gateway.start(18937);
    const r = await httpPost(18937, JSON.stringify({ model: 'kimi-k3', messages: [{ role: 'user', content: 'hi' }] }), 'test-key');
    eq(r.status, 200);
    const obj = JSON.parse(r.text);
    eq(obj.object, 'chat.completion');
    eq(obj.choices[0].message.content, '聚合');
    eq(obj.model, 'kimi-k3');
  } finally {
    await gateway.stop();
    restoreFetch();
  }
});

await test('网关集成：未设密钥时放行（回环自用）', async () => {
  await seedAccount([]);
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': sseResponse([JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] }), '[DONE]']),
  });
  try {
    await gateway.start(18937);
    const r = await httpPost(18937, JSON.stringify({ model: 'kimi-k3', stream: true, messages: [] }), '');
    eq(r.status, 200);
  } finally {
    await gateway.stop();
    restoreFetch();
  }
});

await test('网关集成：上游不发 [DONE] 时由网关补上', async () => {
  await seedAccount();
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': sseResponse([
      JSON.stringify({ choices: [{ index: 0, delta: { content: '完整' } }] }),
      JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }),
    ]),
  });
  try {
    await gateway.start(18937);
    const r = await httpPost(18937, JSON.stringify({ model: 'kimi-k3', stream: true, messages: [] }), 'test-key');
    eq(r.status, 200);
    assert(r.text.trim().endsWith('data: [DONE]'), '没收到 [DONE] 也要补发');
    eq(r.text.split('data: [DONE]').length - 1, 1, '[DONE] 只发一次');
  } finally {
    await gateway.stop();
    restoreFetch();
  }
});

await test('网关集成：零帧流返回 502 而不是假成功', async () => {
  await seedAccount();
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': sseResponse(['[DONE]']),
  });
  try {
    await gateway.start(18937);
    const r = await httpPost(18937, JSON.stringify({ model: 'kimi-k3', stream: true, messages: [] }), 'test-key');
    eq(r.status, 502);
  } finally {
    await gateway.stop();
    restoreFetch();
  }
});

await test('网关集成：非流式截断返回 502，不伪装成 stop', async () => {
  await seedAccount();
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': sseResponse([JSON.stringify({ choices: [{ index: 0, delta: { content: '半截' } }] })]),
  });
  try {
    await gateway.start(18937);
    const r = await httpPost(18937, JSON.stringify({ model: 'kimi-k3', messages: [] }), 'test-key');
    eq(r.status, 502);
    assert(r.text.includes('截断'), '应说明是截断');
  } finally {
    await gateway.stop();
    restoreFetch();
  }
});

await test('网关集成：上游 JSON 回复也能正常聚合', async () => {
  await seedAccount();
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': jsonResponse({
      id: 'j1',
      choices: [{ index: 0, message: { role: 'assistant', content: 'JSON 回复' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 4, completion_tokens: 3, total_tokens: 7 },
    }),
  });
  try {
    await gateway.start(18937);
    const r = await httpPost(18937, JSON.stringify({ model: 'kimi-k3', messages: [] }), 'test-key');
    eq(r.status, 200);
    const obj = JSON.parse(r.text);
    eq(obj.choices[0].message.content, 'JSON 回复');
    eq(obj.usage.total_tokens, 7);
  } finally {
    await gateway.stop();
    restoreFetch();
  }
});

await test('账号 FIFO：同账号并发三条聊天只会串行打到上游', async () => {
  await seedAccount();
  let active = 0;
  let maxActive = 0;
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'serial-token', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': async () => {
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((resolve) => setTimeout(resolve, 25));
      active -= 1;
      return sseResponse([
        JSON.stringify({ choices: [{ index: 0, delta: { content: 'serial' }, finish_reason: 'stop' }] }),
        '[DONE]',
      ]);
    },
  });
  try {
    await gateway.start(18937);
    const results = await Promise.all(Array.from({ length: 3 }, () =>
      httpPost(18937, JSON.stringify({ model: 'kimi-k3', messages: [] }), 'test-key')));
    eq(results.map((result) => result.status), [200, 200, 200]);
    eq(maxActive, 1, '单账号同一时刻最多一个上游请求');
  } finally {
    await gateway.stop();
    restoreFetch();
  }
});

await test('账号 FIFO：首个 429 后队列请求不再同时打上游', async () => {
  await seedAccount();
  let calls = 0;
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'serial-429-token', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': async () => {
      calls += 1;
      await new Promise((resolve) => setTimeout(resolve, 40));
      return {
        ok: false,
        status: 429,
        headers: { get: (name) => name === 'guard-retry-after-ms' ? '60000' : 'application/json' },
        text: async () => '{"error":{"message":"limited"}}',
        body: null,
      };
    },
  });
  try {
    await gateway.start(18937);
    const results = await Promise.all(Array.from({ length: 3 }, () =>
      httpPost(18937, JSON.stringify({ model: 'kimi-k3', messages: [] }), 'test-key')));
    eq(results.map((result) => result.status), [429, 429, 429]);
    eq(calls, 1, '其余排队请求应在拿锁后看到冷却状态，不再打上游');
  } finally {
    await gateway.stop();
    restoreFetch();
  }
});

await test('积分 FIFO：排队期间重登后使用最新凭据', async () => {
  await seedAccount();
  const lock = require('../lib/account-lock.js');
  const snapshot = accountsLib.listAll()[0];
  const release = await lock.acquire(snapshot.uid);
  const pending = checkinLib.refreshPoints(snapshot);
  mockFetch({
    quota_overview: (_url, init) => {
      assert(init.headers.Cookie.includes('new-after-queue'), '拿锁后应读取最新账号凭据');
      return jsonResponse({ code: 0, result: { subscription: [], incremental: [] } });
    },
    loginBonusInfo: jsonResponse({ code: 0, result: { hasIssued: false } }),
  });
  try {
    await accountsLib.update((list) => { list[0].cookies = [{ name: 'bce-sessionid', value: 'new-after-queue' }]; });
    release();
    await pending;
  } finally {
    release();
    restoreFetch();
    await calllog.clear();
  }
});

await test('积分 FIFO：排队期间删除账号后不再请求上游', async () => {
  await seedAccount();
  const lock = require('../lib/account-lock.js');
  const snapshot = accountsLib.listAll()[0];
  const release = await lock.acquire(snapshot.uid);
  const pending = checkinLib.refreshPoints(snapshot);
  const calls = mockFetch({});
  const observed = pending.then(() => null, (error) => error);
  try {
    await accountsLib.saveAll([]);
    release();
    assert((await observed)?.message.includes('账号不存在'), '删除后应直接拒绝任务');
    eq(calls.length, 0);
  } finally {
    release();
    restoreFetch();
  }
});

await test('网关集成：token 失效→401 且账号标 invalid', async () => {
  await seedAccount();
  mockFetch({ 'token/get': jsonResponse({ code: 401, message: '登录凭证已过期' }) });
  try {
    await gateway.start(18937);
    const r = await httpPost(18937, JSON.stringify({ model: 'kimi-k3', messages: [] }), 'test-key');
    eq(r.status, 401);
    const acc = accountsLib.listAll()[0];
    eq(acc.valid, 'invalid');
  } finally {
    await gateway.stop();
    restoreFetch();
  }
});

await test('网关集成：429 只冷却账号的当前模型，其他模型仍可用', async () => {
  await seedAccount();
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': [
      { ok: false, status: 429, headers: { get: () => 'application/json' }, text: async () => '{"error":{"message":"limited"}}', body: null },
      sseResponse([JSON.stringify({ choices: [{ index: 0, delta: { content: 'ok' } }] }), '[DONE]']),
    ],
  });
  try {
    await gateway.start(18937);
    const first = await httpPost(18937, JSON.stringify({ model: 'kimi-k3', messages: [] }), 'test-key');
    eq(first.status, 429);
    const stored = accountsLib.listAll()[0];
    assert(stored.modelCooldowns['kimi-k3'] > Date.now(), '429 应设置当前模型冷却');
    eq(stored.networkCooldownUntil, undefined, '429 不应设置账号级冷却');
    const blocked = await httpPost(18937, JSON.stringify({ model: 'kimi-k3', messages: [] }), 'test-key');
    eq(blocked.status, 429, '冷却期间应回 429，不能回 404 让宿主误判模型不存在');
    assert(Number(blocked.headers['retry-after']) > 0, '429 应带 Retry-After 秒数');
    assert(blocked.text.includes('其他模型不受影响'), '冷却提示应说明其他模型不受影响');
    const otherModel = await httpPost(18937, JSON.stringify({ model: 'qwen38-flash', messages: [] }), 'test-key');
    eq(otherModel.status, 200, '同账号其他模型应继续可用');
  } finally {
    await gateway.stop();
    restoreFetch();
  }
});

await test('网关集成：403 model_access_denied 给会员提示且不标账号失效', async () => {
  await seedAccount();
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': {
      ok: false,
      status: 403,
      headers: { get: () => 'application/json' },
      text: async () => JSON.stringify({
        error: { code: 'model_access_denied', message: 'model_access_denied. 无权访问', type: 'invalid_request_error' },
      }),
      body: null,
    },
  });
  try {
    await gateway.start(18937);
    const r = await httpPost(18937, JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [] }), 'test-key');
    eq(r.status, 403);
    assert(r.text.includes('会员'), '403 无权限应提示会员或换模型');
    assert(r.text.includes('model_access_denied'), '应保留上游错误码');
    const stored = accountsLib.listAll()[0];
    eq(stored.valid, 'ok', '403 模型无权限不应标登录失效');
    eq(stored.modelCooldowns && stored.modelCooldowns['deepseek-v41-flash'], undefined, '不应设模型冷却');
  } finally {
    await gateway.stop();
    restoreFetch();
  }
});

await test('网关集成：账号缺 Cookie 时提示重新登录，不误报冷却', async () => {
  await seedAccount();
  await accountsLib.update((list) => { list[0].cookies = []; });
  try {
    await gateway.start(18937);
    const r = await httpPost(18937, JSON.stringify({ model: 'kimi-k3', messages: [] }), 'test-key');
    eq(r.status, 404);
    assert(r.text.includes('重新登录'), '缺 Cookie 的提示应指向重新登录');
  } finally {
    await gateway.stop();
  }
});

await test('网关集成：5xx 给账号 60s 冷却', async () => {
  await seedAccount();
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': { ok: false, status: 500, headers: { get: () => 'application/json' }, text: async () => '{"error":"boom"}', body: null },
  });
  try {
    await gateway.start(18937);
    const r = await httpPost(18937, JSON.stringify({ model: 'kimi-k3', messages: [] }), 'test-key');
    eq(r.status, 500);
    const acc = accountsLib.listAll()[0];
    assert(acc.networkCooldownUntil > Date.now(), '5xx 应写入账号级网络冷却');
  } finally {
    await gateway.stop();
    restoreFetch();
  }
});

await test('调用日志：环形缓冲只留最近 200 条', async () => {
  await calllog.clear();
  for (let i = 0; i < 205; i += 1) calllog.push({ model: 'm' + i, status: 200 });
  const list = calllog.list();
  eq(list.length, 200);
  eq(list[0].model, 'm5', '最旧的 5 条应被挤掉');
  eq(list[199].model, 'm204');
  await calllog.flush();
  await calllog.clear();
});

await test('调用日志：落盘 0600，重启后回填', async () => {
  await calllog.clear();
  calllog.push({ model: 'a', status: 200 });
  calllog.push({ model: 'b', status: 500 });
  await calllog.flush();
  const lines = fs.readFileSync(calllog.file(), 'utf8').trim().split('\n');
  eq(lines.length, 2);
  eq(fs.statSync(calllog.file()).mode & 0o777, 0o600, '日志文件应 0600');
  calllog.__resetRing();
  eq(calllog.load(), 2, '重启后应回填两条');
  eq(calllog.list().map((e) => e.model), ['a', 'b']);
  await calllog.clear();
  eq(fs.readFileSync(calllog.file(), 'utf8'), '', '清空要连文件一起清');
});

await test('调用日志：文件超行裁剪，内存只留最近 200 条', async () => {
  const lines = [];
  for (let i = 0; i < 1200; i += 1) lines.push(JSON.stringify({ t: i, model: 'm' + i, status: 200 }));
  fs.writeFileSync(calllog.file(), lines.join('\n') + '\n');
  calllog.__resetRing();
  calllog.load();
  eq(calllog.list().length, 200);
  eq(calllog.list()[199].model, 'm1199');
  eq(fs.readFileSync(calllog.file(), 'utf8').trim().split('\n').length, 1000, '文件应裁到 1000 行');
  await calllog.clear();
});

await test('调用日志：超过 256KB 触发裁剪，文件不会无限长', async () => {
  const model = 'm'.repeat(120);
  const lines = [];
  for (let i = 0; i < 1700; i += 1) lines.push(JSON.stringify({ t: i, model, status: 200 }));
  fs.writeFileSync(calllog.file(), lines.join('\n') + '\n');
  const before = fs.statSync(calllog.file()).size;
  assert(before > calllog.MAX_BYTES, '构造的文件应超过上限');
  calllog.__resetRing();
  calllog.push({ model: 'after', status: 200 });
  await calllog.flush();
  const kept = fs.readFileSync(calllog.file(), 'utf8').trim().split('\n');
  eq(kept.length, calllog.MAX_LINES, '裁剪后只留 MAX_LINES 行');
  const after = fs.statSync(calllog.file()).size;
  assert(after < before, '文件应变小');
  assert(after < calllog.MAX_BYTES, '裁剪后应回到上限以内');
  await calllog.clear();
});

await test('调用日志：无账号 404 与坏 JSON 400 也各记一条', async () => {
  await calllog.clear();
  await accountsLib.saveAll([]);
  fs.writeFileSync(path.join(process.env.AICODE_DATA_DIR, 'config.json'), JSON.stringify({ port: 18937, apiKeys: [], autoStart: false, autoCheckin: false, strategy: 'credit' }));
  try {
    await gateway.start(18937);
    const r1 = await httpPost(18937, JSON.stringify({ model: 'kimi-k3', messages: [] }), '');
    eq(r1.status, 404);
    const r2 = await httpPost(18937, 'not-json', '');
    eq(r2.status, 400);
    const list = calllog.list();
    eq(list.length, 2, '两类异常请求都要留痕');
    eq(list[0].status, 404);
    eq(list[0].model, 'kimi-k3');
    eq(list[1].status, 400);
  } finally {
    await gateway.stop();
    await calllog.clear();
  }
});

await test('调用日志：写盘途中清空，旧日志不会被写回', async () => {
  await calllog.clear();
  for (let i = 0; i < 10; i += 1) calllog.push({ model: 'm' + i, status: 200 });
  await calllog.clear();
  eq(fs.readFileSync(calllog.file(), 'utf8'), '', '清空后文件应为空');
  eq(calllog.list().length, 0);
});

await test('调用日志：超长模型名落盘前截断到 64 字符', () => {
  calllog.__resetRing();
  calllog.push({ model: 'x'.repeat(5000), status: 200 });
  eq(calllog.list().pop().model.length, 64);
  calllog.__resetRing();
});

await test('调用日志：key 不对的 401 也留一条', async () => {
  await calllog.clear();
  await seedAccount();
  try {
    await gateway.start(18937);
    const r = await httpPost(18937, JSON.stringify({ model: 'kimi-k3', messages: [] }), 'wrong-key');
    eq(r.status, 401);
    const entry = calllog.list().pop();
    eq(entry.status, 401);
  } finally {
    await gateway.stop();
    calllog.clear();
  }
});

await test('调用日志：上游流内 error 记成 502，不记成 200', async () => {
  await calllog.clear();
  await seedAccount();
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': sseResponse([
      JSON.stringify({ choices: [{ index: 0, delta: { content: '半' } }] }),
      JSON.stringify({ error: { message: 'quota exhausted', code: 400 } }),
    ]),
  });
  try {
    await gateway.start(18937);
    const r = await httpPost(18937, JSON.stringify({ model: 'kimi-k3', stream: true, messages: [] }), 'test-key');
    eq(r.status, 200, 'SSE 已经开始，HTTP 层仍是 200');
    eq(calllog.list().pop().status, 502, '日志要按失败记');
  } finally {
    await gateway.stop();
    restoreFetch();
    await calllog.clear();
  }
});

await test('调用日志：上游没给 usage 时 tokens 记 null 而不是 0', async () => {
  await calllog.clear();
  await seedAccount();
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': sseResponse([
      JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' }, finish_reason: 'stop' }] }),
      '[DONE]',
    ]),
  });
  try {
    await gateway.start(18937);
    await httpPost(18937, JSON.stringify({ model: 'kimi-k3', stream: true, messages: [] }), 'test-key');
    const entry = calllog.list().pop();
    eq(entry.inputTokens, null);
    eq(entry.outputTokens, null);
  } finally {
    await gateway.stop();
    restoreFetch();
    await calllog.clear();
  }
});

await test('调用日志：超大文件只读尾部，不会把整文件读进内存', async () => {
  const lines = [];
  const model = 'm'.repeat(200);
  for (let i = 0; i < 20000; i += 1) lines.push(JSON.stringify({ t: i, model, status: 200 }));
  fs.writeFileSync(calllog.file(), lines.join('\n') + '\n');
  const big = fs.statSync(calllog.file()).size;
  assert(big > calllog.MAX_BYTES * 2, '构造文件应超过两倍上限');
  calllog.__resetRing();
  calllog.load();
  eq(calllog.list().length, 200);
  eq(calllog.list()[199].model, model, '尾部最后一条应在环里');
  const kept = fs.readFileSync(calllog.file(), 'utf8').trim().split('\n').length;
  eq(kept, 1000, '加载时裁到 1000 行');
  await calllog.clear();
});

await test('调用日志：成功流式请求记下状态/耗时/首字/tokens', async () => {
  await calllog.clear();
  await seedAccount();
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': sseResponse([
      JSON.stringify({ choices: [{ index: 0, delta: { content: 'hi' } }] }),
      JSON.stringify({ choices: [], usage: { prompt_tokens: 7, completion_tokens: 3, total_tokens: 10 } }),
      '[DONE]',
    ]),
  });
  try {
    await gateway.start(18937);
    const r = await httpPost(18937, JSON.stringify({ model: 'kimi-k3', stream: true, messages: [] }), 'test-key');
    eq(r.status, 200);
    const entry = calllog.list().pop();
    eq(entry.status, 200);
    eq(entry.stream, true);
    eq(entry.model, 'kimi-k3');
    eq(entry.inputTokens, 7);
    eq(entry.outputTokens, 3);
    eq(entry.account.length, 4, '账号只记尾号');
    assert(entry.ms >= 0, '应记录耗时');
    assert(entry.ttftMs >= 0 && entry.ttftMs <= entry.ms, '首字耗时应落在 0..总耗时 之间');
  } finally {
    await gateway.stop();
    restoreFetch();
    await calllog.clear();
  }
});

await test('调用日志：上游 429 诊断字段可见且脱敏', async () => {
  await calllog.clear();
  await seedAccount();
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': {
      ok: false,
      status: 429,
      headers: { get: (name) => ({ 'retry-after': '45', 'x-request-id': 'req-429-test' }[name] || 'application/json') },
      text: async () => JSON.stringify({ error: { code: 'RATE_LIMIT', message: 'quota exceeded; token=secret123' } }),
      body: null,
    },
  });
  try {
    await gateway.start(18937);
    const r = await httpPost(18937, JSON.stringify({ model: 'kimi-k3', messages: [] }), 'test-key');
    eq(r.status, 429);
    const entry = calllog.list().pop();
    eq(entry.status, 429);
    eq(entry.upstreamErrors.length, 1);
    eq(entry.upstreamErrors[0].message.includes('RATE_LIMIT'), true);
    eq(entry.upstreamErrors[0].message.includes('secret123'), false, '日志不能保留 token');
    eq(entry.upstreamErrors[0].retryAfter, '45');
    eq(entry.upstreamErrors[0].requestId, 'req-429-test');
    eq(entry.upstreamErrors[0].account.length, 4);
  } finally {
    await gateway.stop();
    restoreFetch();
    await calllog.clear();
  }
});

await test('调用日志：非 2xx 落脱敏错误摘要', async () => {
  await calllog.clear();
  await seedAccount();
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': {
      ok: false,
      status: 400,
      headers: { get: () => 'application/json' },
      text: async () =>
        JSON.stringify({ error: { message: 'messages too long; bearer abcdef0123456789abcdef0123456789' } }),
      body: null,
    },
  });
  try {
    await gateway.start(18941);
    const r = await httpPost(18941, JSON.stringify({ model: 'kimi-k3', messages: [] }), 'test-key');
    eq(r.status, 400);
    const entry = calllog.list().pop();
    eq(entry.status, 400);
    assert(entry.error.includes('messages too long'), '日志要带错误摘要');
    eq(entry.error.includes('abcdef0123456789'), false, '摘要必须脱敏');
    eq(r.text.includes('abcdef0123456789'), false, '回给宿主的也不能带凭据');
  } finally {
    await gateway.stop();
    restoreFetch();
    await calllog.clear();
  }
});

await test('调用日志：失败请求也落一条（状态码可见）', async () => {
  await calllog.clear();
  await seedAccount();
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': { ok: false, status: 500, headers: { get: () => 'application/json' }, text: async () => '{"error":"boom"}', body: null },
  });
  try {
    await gateway.start(18937);
    const r = await httpPost(18937, JSON.stringify({ model: 'kimi-k3', messages: [] }), 'test-key');
    eq(r.status, 500);
    const entry = calllog.list().pop();
    eq(entry.status, 500);
    eq(entry.stream, false);
  } finally {
    await gateway.stop();
    restoreFetch();
    await calllog.clear();
  }
});

await test('网关集成：缺 key 返回 401', async () => {
  await seedAccount();
  try {
    await gateway.start(18937);
    const r = await httpPost(18937, JSON.stringify({ model: 'kimi-k3', messages: [] }), 'wrong-key');
    eq(r.status, 401);
  } finally {
    await gateway.stop();
    restoreFetch();
  }
});

await test('网关：局域网地址只列回环之外的 IPv4', async () => {
  const list = gateway.lanAddresses();
  assert(Array.isArray(list), '应返回数组');
  for (const item of list) {
    assert(typeof item.iface === 'string' && item.iface.length > 0, 'iface 应非空');
    assert(/^\d{1,3}(\.\d{1,3}){3}$/.test(item.address), 'address 应为 IPv4');
    assert(!/^127\./.test(item.address), '不应含回环地址');
    assert(!/^169\.254\./.test(item.address), '不应含链路本地地址');
    assert(!/^198\.(18|19)\./.test(item.address), '不应含基准测试网段地址');
    assert(!/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(item.address), '不应含 CGNAT 网段地址');
  }
});

await test('网关集成：局域网模式监听 0.0.0.0，回环仍可访问', async () => {
  await seedAccount();
  try {
    const r = await gateway.start(18937, true);
    eq(r.host, '0.0.0.0');
    eq(gateway.bindHost(), '0.0.0.0');
    const health = await httpGet(18937, '/health');
    eq(health.status, 200);
    assert(health.text.includes('dumate-gateway'), '/health 应返回服务名');
  } finally {
    await gateway.stop();
    eq(gateway.bindHost(), '127.0.0.1');
  }
});

await test('首字节超时配置：缺省 300 秒，边界 1–900 秒', () => {
  const before = configLib.read();
  try {
    configLib.write({});
    eq(configLib.firstByteTimeoutMs(), 300000);
    for (const value of [0, -1, 901, 1.5, 'invalid']) {
      configLib.write({ firstByteTimeoutSeconds: value });
      eq(configLib.firstByteTimeoutMs(), 300000);
    }
    for (const value of [1, 300, 900]) {
      configLib.write({ firstByteTimeoutSeconds: value });
      eq(configLib.firstByteTimeoutMs(), value * 1000);
    }
  } finally {
    configLib.write(before);
  }
});

await test('网关集成：1 秒上游无响应 → 502 并冷却 60 秒', async () => {
  await seedAccount();
  configLib.write({ ...configLib.read(), firstByteTimeoutSeconds: 1 });
  mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'timeout-token', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'chat/completions': (_url, init) => new Promise((resolve, reject) => {
      init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true });
    }),
  });
  try {
    await gateway.start(18937);
    const started = Date.now();
    const result = await httpPost(18937, JSON.stringify({ model: 'kimi-k3', messages: [] }), 'test-key');
    eq(result.status, 502);
    assert(result.text.includes('首字节超时'), '错误应明确首字节超时');
    assert(Date.now() - started < 5000, '应在预算内返回');
    const remaining = accountsLib.listAll()[0].networkCooldownUntil - Date.now();
    assert(remaining > 55000 && remaining <= 60000, '超时账号应进入60秒网络冷却');
  } finally {
    await gateway.stop();
    restoreFetch();
  }
});

await test('console：桌面签到头齐全（dumate-version + X-Dumate-Client-Type: desktop）', async () => {
  const calls = mockFetch({ loginBonusInfo: jsonResponse({ code: 0, result: { hasIssued: true } }) });
  try {
    await dumate.consoleRequest(
      'GET',
      '/api/dumate/points/loginBonusInfo',
      dumate.parseCookieString('bce-sessionid=desk'),
    );
    const h = calls[0].init.headers;
    eq(h['dumate-version'], '1.0.103');
    eq(h['X-Dumate-Client-Type'], 'desktop');
    assert(String(h['User-Agent']).includes('DuMate/1.0.103'), 'UA 应跟随桌面版本');
    assert(String(h['User-Agent']).includes('Chrome/150.0.7871.114'), 'UA 应使用新版 Chrome 标识');
  } finally {
    restoreFetch();
  }
});

await test('模型权限：按 live /models 缓存过滤并剔除 403 模型', async () => {
  modelPermissions.resetForTests();
  try {
    fs.unlinkSync(path.join(tmp, 'models.allowed.json'));
  } catch (e) {}
  await seedAccount();
  const calls = mockFetch({
    'token/get': jsonResponse({ code: 0, result: { token: 'tk-perm', expired_at: new Date(Date.now() + 3600_000).toISOString() } }),
    'gateway/apis/v1/models': jsonResponse({
      data: [{ id: 'kimi-k31' }, { id: 'qwen38-flash' }, { id: 'model-text' }, { id: 'internal-x' }],
    }),
  });
  try {
    const accounts = accountsLib.listAll();
    const results = await modelPermissions.refreshIfNeeded(accounts);
    eq(results.length, 1);
    eq(results[0].ok, true);
    assert(modelPermissions.hasData(accounts[0].uid), '应写入权限缓存');
    eq(modelPermissions.allows(accounts[0].uid, 'kimi-k31'), true);
    eq(modelPermissions.allows(accounts[0].uid, 'deepseek-v41-flash'), false);
    eq(modelPermissions.allows(accounts[0].uid, 'ernie-4.5-turbo-vl-32k'), true, 'ernie 别名按 model-text 权限判断');
    const liveCall = calls.find((c) => c.url.includes('gateway/apis/v1/models'));
    assert(liveCall && liveCall.init.headers.Authorization === 'Bearer tk-perm', '应带 Bearer token');
    eq(liveCall.init.headers['X-Dumate-Api-Protocol'], 'openai');
    eq(liveCall.init.headers['X-Dumate-Account-Id'], accounts[0].uid);
    const visible = modelPermissions.visibleModels(MODELS, accounts);
    eq(visible.map((m) => m.id).sort(), ['ernie-4.5-turbo-vl-32k', 'kimi-k31', 'model-text', 'qwen38-flash']);
    const payload = gateway.modelPayload();
    eq(payload.length, 4, '/v1/models 应按权限过滤（含 ernie 别名）');
    eq(payload.map((m) => m.internal_id).sort(), ['ernie-4.5-turbo-vl-32k', 'kimi-k31', 'model-text', 'qwen38-flash']);
    const again = await modelPermissions.refreshIfNeeded(accounts);
    eq(again.length, 0, '6h 内不应重复刷新');
    eq(modelPermissions.dropModel(accounts[0].uid, 'ernie-4.5-turbo-vl-32k'), true);
    eq(modelPermissions.allows(accounts[0].uid, 'ernie-4.5-turbo-vl-32k'), false);
    eq(modelPermissions.allows(accounts[0].uid, 'model-text'), false, '删 ernie 别名应同时剔除 model-text');
  } finally {
    restoreFetch();
    modelPermissions.resetForTests();
    try {
      fs.unlinkSync(path.join(tmp, 'models.allowed.json'));
    } catch (e) {}
  }
});

// ── 汇总 ──────────────────────────────────────────────────────
fs.rmSync(tmp, { recursive: true, force: true });

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  for (const f of failures) console.log(`\n[${f.name}]\n${f.error && f.error.stack}`);
  process.exit(1);
}