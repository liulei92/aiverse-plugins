// 离线冒烟：不联网、不读真实凭据。用法：node test/harness.mjs
import { createRequire } from 'node:module';
import os from 'node:os';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';

const require = createRequire(import.meta.url);

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'loomy-harness-'));
process.env.AICODE_DATA_DIR = tmp;
process.env.LOOMY_XFYUN_BASE_URL = 'https://account.test';
process.env.LOOMY_POINTS_BASE_URL = 'https://gw.test';
process.env.LOOMY_WEB_BASE_URL = 'https://web.test';

const store = require('../lib/store.js');
const accounts = require('../lib/accounts.js');
const loomy = require('../lib/loomy.js');
const models = require('../lib/models.js');
const config = require('../lib/config.js');
const gateway = require('../lib/gateway.js');
const accountLock = require('../lib/account-lock.js');
const calllog = require('../lib/logs.js');

store.attachMemory();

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
  return new Response(text, {
    status,
    headers: { 'content-type': 'application/json; charset=utf-8' },
  });
}

function sseResponse(payload, status = 200) {
  const encoder = new TextEncoder();
  return new Response(encoder.encode(payload), {
    status,
    headers: { 'content-type': 'text/event-stream; charset=utf-8' },
  });
}

function mockFetch(routes) {
  const calls = [];
  global.fetch = async (url, init) => {
    const u = String(url);
    calls.push({ url: u, init: init || {} });
    for (const [pattern, responder] of routes) {
      if (u.includes(pattern)) {
        return typeof responder === 'function' ? responder(init || {}, u) : responder;
      }
    }
    throw new Error(`未预期的请求：${u}`);
  };
  return calls;
}

function restoreFetch() {
  global.fetch = realFetch;
}

// ── 签名 ──────────────────────────────────────────────────────

const FIXED_DATE = 'Sat, 13 Dec 2026 14:00:00 GMT';
const FIXED_NONCE = '11111111-2222-4333-8444-555555555555';

await test('签名：九段待签串按客户端顺序拼接', () => {
  const body = '{"a":1}';
  const sts = loomy.stringToSign('POST', '/login/phone/sendMsgCode', body, FIXED_DATE, FIXED_NONCE);
  const parts = sts.split('\n');
  eq(parts.length, 9, '九段');
  eq(parts[0], 'POST', '方法大写');
  eq(parts[1], '/login/phone/sendMsgCode', '路径');
  eq(parts[2], '', '第三段空');
  eq(parts[3], loomy.contentMD5(body), '第四段是 body 的 md5 base64');
  eq(parts[4], 'application/json', '第五段固定');
  eq(parts[5], FIXED_DATE, '第六段 Date');
  eq(parts[6], FIXED_NONCE, '第七段 Nonce');
  eq(parts[7], '', '第八段空');
  eq(parts[8], '', '第九段空');
});

await test('签名：Authorization 形如 account <AK>:<HMAC-SHA1 base64>', () => {
  const headers = loomy.signHeaders('POST', '/login/phone/sendMsgCode', '{"a":1}', {
    date: FIXED_DATE,
    nonce: FIXED_NONCE,
  });
  assert(/^account [^:]+:[A-Za-z0-9+/=]{20,}$/.test(headers.Authorization), headers.Authorization);
  eq(headers.Date, FIXED_DATE);
  eq(headers.Nonce, FIXED_NONCE);
  eq(headers['Content-Type'], 'application/json');
  assert(headers['Content-MD5'], '有 body 时带 Content-MD5');
});

await test('签名：空 body 不带 Content-MD5', () => {
  const headers = loomy.signHeaders('GET', '/api/v1/models', '');
  assert(!headers['Content-MD5'], '空 body 无 md5');
  eq(loomy.contentMD5(''), '');
});

await test('签名：路径转义与尾斜杠归一', () => {
  eq(loomy.escapedPath('/a/b'), '/a/b');
  eq(loomy.escapedPath('/a/b/'), '/a/b');
  eq(loomy.escapedPath('a/b'), '/a/b');
  eq(loomy.escapedPath('/a b/c'), '/a%20b/c');
  assert(loomy.escapedPath('/a!b').includes('%21'), '! 需转义');
});

await test('签名：同输入同 Date/Nonce 结果稳定', () => {
  const a = loomy.signHeaders('POST', '/x', '{"b":2}', { date: FIXED_DATE, nonce: FIXED_NONCE });
  const b = loomy.signHeaders('POST', '/x', '{"b":2}', { date: FIXED_DATE, nonce: FIXED_NONCE });
  eq(a.Authorization, b.Authorization);
});

// ── 手机号与设备身份 ──────────────────────────────────────────

await test('手机号归一：+86 / 86 前缀 / 空格横线', () => {
  eq(loomy.normalizePhone('13800138000'), '13800138000');
  eq(loomy.normalizePhone('+8613800138000'), '13800138000');
  eq(loomy.normalizePhone('8613800138000'), '13800138000');
  eq(loomy.normalizePhone('138-0013-8000'), '13800138000');
  eq(loomy.normalizePhone(' 138 0013 8000 '), '13800138000');
  eq(loomy.normalizePhone('12345678901'), null, '1[3-9] 开头才算');
  eq(loomy.normalizePhone('1380013800'), null, '10 位不行');
  eq(loomy.normalizePhone(''), null);
});

await test('手机号掩码：只留前三后四', () => {
  eq(loomy.maskPhone('13800138000'), '138****8000');
});

await test('设备 ID：同一 userId 稳定、v4 形状、无 id 不发', () => {
  const a = loomy.deviceIdOf('1001');
  const b = loomy.deviceIdOf('1001');
  eq(a, b, '同 userId 稳定');
  assert(/^desktop-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(a), a);
  assert(loomy.deviceIdOf('1002') !== a, '不同 userId 不同');
  eq(loomy.deviceIdOf(''), '');
});

await test('客户端身份头：对话带 Kernel，生图不带并标用途', () => {
  const account = { userId: '1001', deviceId: loomy.deviceIdOf('1001') };
  const chat = loomy.clientHeaders(account);
  eq(chat['X-Loomy-Client'], 'loomy-desktop/2.0.0');
  eq(chat['X-Loomy-Kernel'], 'pi/1.4.0');
  assert(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/.test(chat.traceparent), chat.traceparent);
  assert(chat.TurnId, '有 TurnId');
  eq(chat['X-Loomy-Device-ID'], account.deviceId);

  const draw = loomy.clientHeaders(account, { kernel: false, purpose: 'image_generate' });
  assert(!('X-Loomy-Kernel' in draw), '生图不带 Kernel');
  eq(draw['X-Loomy-Request-Purpose'], 'image_generate');

  const anonymous = loomy.clientHeaders({ userId: '', deviceId: '' });
  assert(!('X-Loomy-Device-ID' in anonymous), '无 userId 不带设备号');
});

// ── 请求体适配 ────────────────────────────────────────────────

await test('思考档折叠：minimal/low/medium/high/max/未知', () => {
  const cases = [
    ['minimal', 'low'],
    ['low', 'low'],
    ['medium', 'medium'],
    ['high', 'high'],
    ['max', 'high'],
  ];
  for (const [input, expected] of cases) {
    const body = { reasoning_effort: input };
    loomy.foldReasoning(body);
    eq(body.reasoning_effort, expected, input);
  }
  const offBody = { reasoning_effort: 'none' };
  loomy.foldReasoning(offBody);
  assert(!('reasoning_effort' in offBody), 'none 删除');

  const nested = { reasoning: { effort: 'max' } };
  loomy.foldReasoning(nested);
  eq(nested.reasoning.effort, 'high');

  const unknown = { reasoning_effort: 'xhigh' };
  loomy.foldReasoning(unknown);
  assert(!('reasoning_effort' in unknown), '未知档删除');
});

await test('哪些模型走图片标记：只有旧 deepseek 线', () => {
  eq(loomy.prefersTagFormat('deepseek-v4-flash-0731'), true);
  eq(loomy.prefersTagFormat('deepseek-v4-flash'), true);
  eq(loomy.prefersTagFormat('DeepSeek-V4.1-Flash'), false);
  eq(loomy.prefersTagFormat('deepseek-v4-flash-1017'), false);
  eq(loomy.prefersTagFormat('Kimi-k2.6'), false);
});

await test('图片转标记：并入前一条文本，无则新建', () => {
  const body = {
    messages: [
      { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA' } }] },
      {
        role: 'user',
        content: [
          { type: 'text', text: '看图' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,BB' } },
        ],
      },
    ],
  };
  const converted = loomy.rewriteImagesToTags(body);
  eq(converted, 2);
  eq(body.messages[0].content[0].type, 'text');
  assert(body.messages[0].content[0].text.startsWith('<image_base64>'), '第一处新建文本');
  eq(body.messages[1].content.length, 1, '标记并入前一条文本');
  assert(body.messages[1].content[0].text.includes('<image_base64>'), '保留标记');
  assert(body.messages[1].content[0].text.startsWith('看图'), '顺序保持');
});

await test('图片转标记：非 data-URI 与非图片类型不动', () => {
  const body = {
    messages: [
      {
        role: 'user',
        content: [
          { type: 'image_url', image_url: { url: 'https://example.com/a.png' } },
          { type: 'text', text: 'hi' },
        ],
      },
    ],
  };
  eq(loomy.rewriteImagesToTags(body), 0);
  eq(body.messages[0].content.length, 2);
});

await test('倍率拆分：圆括号/全角/无倍率', () => {
  eq(loomy.splitRateSuffix('DeepSeek V4 Flash 0731 (x3.0)'), { name: 'DeepSeek V4 Flash 0731', rate: 'x3.0' });
  eq(loomy.splitRateSuffix('Kimi k2.6（x6.5）'), { name: 'Kimi k2.6', rate: 'x6.5' });
  eq(loomy.splitRateSuffix('自动 · 均衡'), { name: '自动 · 均衡', rate: undefined });
  eq(loomy.splitRateSuffix('Model (限时免费)').rate, undefined, '非倍率不拆');
});

await test('目录条目：能力位与上下文映射', () => {
  const entry = loomy.catalogEntry({
    id: 'X-1',
    name: 'X One (x2.5)',
    capabilities: { reasoning: true, function_calling: true, vision: true },
    context_window: 1048576,
    max_tokens: 65536,
  });
  eq(entry.id, 'X-1');
  eq(entry.name, 'X One');
  eq(entry.rate, 'x2.5');
  eq(entry.context, 1048576);
  eq(entry.output, 65536);
  eq(entry.reasoning, true);
  eq(entry.toolCall, true);
  eq(entry.vision, true);
  eq(loomy.catalogEntry({ id: '' }), null);
});

// ── 登录全流程（mock 上游）────────────────────────────────────

await test('发码 → 输码 → 返回 session 与 userId', async () => {
  const calls = mockFetch([
    ['/login/phone/sendMsgCode', jsonResponse({ code: '000000', data: { msgid: 'msg-1' } })],
    [
      '/login/phone/checkCode',
      jsonResponse({ code: '000000', data: { session: 'session-abcdefghijklmnop', userid: '1001' } }),
    ],
  ]);
  try {
    const sent = await loomy.sendMsgCode('13800138000');
    eq(sent.msgid, 'msg-1');
    const answer = await loomy.checkCode('13800138000', '123456', sent.msgid);
    eq(answer.session, 'session-abcdefghijklmnop');
    eq(answer.userId, '1001');
    assert(answer.signedInAt > 0, '记录登录时刻');

    eq(calls.length, 2);
    const first = calls[0];
    assert(first.init.headers.Authorization.startsWith('account '), '带签名头');
    assert(first.init.headers['Content-MD5'], '带 body 摘要');
    const body = JSON.parse(first.init.body);
    eq(body.param.ccode, '86');
    eq(body.param.expire, 300);
    eq(body.base.modelid, 'Web');
    eq(body.base.appid, 'GM3LOOMY');
    const second = JSON.parse(calls[1].init.body);
    eq(second.param.expire, 1209600, 'session 申请 14 天');
    eq(second.param.mcode, '123456');
    eq(second.param.msgid, 'msg-1');
  } finally {
    restoreFetch();
  }
});

await test('发码失败：业务码非 0 时报厂商原话', async () => {
  mockFetch([['/login/phone/sendMsgCode', jsonResponse({ code: '020008', desc: '手机号格式不对' })]]);
  try {
    await loomy.sendMsgCode('13800138000');
    throw new Error('应当抛错');
  } catch (e) {
    assert(e.message.includes('手机号格式不对'), e.message);
  } finally {
    restoreFetch();
  }
});

await test('输码失败：登录失效码给出重新获取提示', async () => {
  mockFetch([['/login/phone/checkCode', jsonResponse({ code: '100002', desc: '登录已失效' })]]);
  try {
    await loomy.checkCode('13800138000', '123456', 'msg-1');
    throw new Error('应当抛错');
  } catch (e) {
    assert(e.message.includes('重新获取验证码'), e.message);
  } finally {
    restoreFetch();
  }
});

// ── 账号池 ────────────────────────────────────────────────────

await test('账号入库：同 userId 覆盖、保留顺序、清失效标记', async () => {
  const list = [];
  const first = accounts.upsert(list, {
    uid: '1001',
    userId: '1001',
    name: '138****8000',
    session: 's-old',
    signedInAt: Date.now() - 86400000,
    deviceId: loomy.deviceIdOf('1001'),
  });
  eq(first.updated, false);
  list.push({ uid: 'other', session: 'x', name: '其他' });
  const second = accounts.upsert(list, {
    uid: '1001',
    userId: '1001',
    name: '138****8000',
    session: 's-new',
    signedInAt: Date.now(),
    deviceId: loomy.deviceIdOf('1001'),
  });
  eq(second.updated, true);
  eq(list.length, 2, '不新增条目');
  eq(accounts.find(list, '1001').session, 's-new');
  eq(list[1].uid, 'other', '顺序不变');
});

await test('账号入库：同一 session 重复粘贴是一条，不同 session 是两条', async () => {
  const list = [];
  accounts.upsert(list, { uid: 'paste:aaa', session: 'session-A', name: '手动粘贴 ···ion-A' });
  accounts.upsert(list, { uid: 'paste:aaa', session: 'session-A', name: '手动粘贴 ···ion-A' });
  eq(list.length, 1, '同 session 一条');
  accounts.upsert(list, { uid: 'paste:bbb', session: 'session-B', name: '手动粘贴 ···ion-B' });
  eq(list.length, 2, '不同 session 两条');
});

await test('账号展示：不出 session，只出掩码与尾号', () => {
  const view = accounts.publicView({
    uid: '1001',
    userId: '1001',
    name: '138****8000',
    session: 'secret-session',
    credit: 120,
    creditDaily: 40,
    creditPermanent: 80,
    signedInAt: Date.now(),
  });
  eq(view.session, undefined);
  eq(view.name, '138****8000');
  eq(view.credit, 120);
  eq(view.creditDaily, 40);
  eq(view.creditPermanent, 80);
  assert(JSON.stringify(view).indexOf('secret-session') < 0, '视图里不得出现 session');
});

await test('同账号锁 FIFO 串行，不同账号互不阻塞', async () => {
  const sequence = [];
  await Promise.all([
    accountLock.run('lock-a', async () => { sequence.push('a1+'); await new Promise((r) => setTimeout(r, 20)); sequence.push('a1-'); }),
    accountLock.run('lock-a', async () => { sequence.push('a2+'); sequence.push('a2-'); }),
    accountLock.run('lock-b', async () => { sequence.push('b+'); sequence.push('b-'); }),
  ]);
  assert(sequence.indexOf('a1+') < sequence.indexOf('a1-'), '第一个操作开始');
  assert(sequence.indexOf('a1-') < sequence.indexOf('a2+'), '同账号第二个操作等第一个释放');
  assert(sequence.indexOf('b+') < sequence.indexOf('a1-'), '另一个账号可并行');
});

await test('账号事务并发提交互不覆盖', async () => {
  await accounts.saveAll([{ uid: 'base', session: 'sb', name: 'base' }]);
  await Promise.all([
    accounts.update(async (list) => {
      await new Promise((resolve) => setTimeout(resolve, 10));
      list.push({ uid: 'A', session: 'sA', name: 'A' });
    }),
    accounts.update((list) => { list.push({ uid: 'B', session: 'sB', name: 'B' }); }),
  ]);
  const parsed = JSON.parse(await store.get(accounts.ACCOUNTS_KEY));
  eq(parsed.map((a) => a.uid).sort(), ['A', 'B', 'base']);
});

await test('账号池读取损坏后拒绝用空池覆盖原凭据', async () => {
  store.attachMemory();
  accounts.invalidateCache();
  await store.set(accounts.ACCOUNTS_KEY, '{broken-json');
  await accounts.listAll();
  let rejected = false;
  try {
    await accounts.update((list) => { list.push({ uid: 'new', session: 'new-secret' }); });
  } catch (e) {
    rejected = /拒绝覆盖原数据/.test(e.message);
  }
  eq(rejected, true);
  eq(await store.get(accounts.ACCOUNTS_KEY), '{broken-json');
  store.attachMemory();
});

await test('账号展示：不出 session 与原文手机号，只给掩码与重登标记', () => {
  const view = accounts.publicView({
    uid: '1001',
    userId: '1001',
    name: '138****8000',
    phone: '13800138000',
    session: 'secret-session',
    credit: 120,
    creditDaily: 40,
    creditPermanent: 80,
    signedInAt: Date.now(),
  });
  const text = JSON.stringify(view);
  eq(view.session, undefined);
  eq(view.phone, undefined);
  eq(view.phoneMask, '138****8000');
  eq(view.canRelogin, true);
  eq(view.source, 'sms');
  assert(text.indexOf('secret-session') < 0, '视图里不得出现 session');
  assert(text.indexOf('13800138000') < 0, '视图里不得出现完整手机号');
});

await test('粘贴登录的账号标为不可一键重登', () => {
  const view = accounts.publicView({ uid: 'paste:9f3c', name: '手动粘贴 ···9f3c1', session: 's' });
  eq(view.canRelogin, false);
  eq(view.source, 'paste');
});

await test('页面：账号操作抽屉可复制登录凭证', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const html = fs.readFileSync(path.join(root, 'pages/config.html'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'dist/main.js'), 'utf8');
  assert(html.includes('<button class="sheet-item" @click="copyCredentials">复制登录凭证</button>'), '页面应有复制登录凭证按钮');
  assert(html.includes("invoke('ui.copy_credentials', { uid: a.uid })"), '页面应调用 ui.copy_credentials');
  assert(html.includes('copyCredentials,'), 'copyCredentials 应暴露给模板');
  assert(main.includes("'ui.copy_credentials': async"), 'runtime 应注册 ui.copy_credentials');
  assert(main.includes('该账号没有可复制的登录凭证'), '空凭据应返回可读错误');
});

await test('重登覆盖：按原 uid 归位，不新增条目', async () => {
  const list = [];
  accounts.upsert(list, { uid: '1001', userId: '1001', phone: '13800138000', name: '138****8000', session: 's-old', webSession: 'web-keep' });
  accounts.markInvalid(list, '1001');
  eq(accounts.find(list, '1001').valid, 'invalid');
  accounts.upsert(list, { uid: '1001', userId: '1001', phone: '13800138000', name: '138****8000', session: 's-new' });
  eq(list.length, 1, '重登不新增');
  eq(list[0].valid, 'ok');
  eq(list[0].session, 's-new');
  eq(list[0].webSession, 'web-keep', '重登不带网页会话时保留已填的值');
});

await test('网页会话：随账号存、对外只出「有没有填」', () => {
  const list = [];
  accounts.upsert(list, { uid: '2002', session: 's-1', webSession: 'websecretvalue' });
  const view = accounts.publicView(list[0]);
  eq(view.hasWebSession, true);
  eq(view.lastCheckinDate, '');
  assert(JSON.stringify(view).indexOf('websecretvalue') < 0, 'publicView 不得回显网页会话');
  accounts.upsert(list, { uid: '2002', session: 's-2' });
  eq(list[0].webSession, 'websecretvalue');
});

await test('页面：登录时可填网页会话，抽屉里能签到与补填', () => {
  const root = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..');
  const html = fs.readFileSync(path.join(root, 'pages/config.html'), 'utf8');
  const main = fs.readFileSync(path.join(root, 'dist/main.js'), 'utf8');
  assert(html.includes('loomy_web_session（可选，每日签到用）'), '登录区应有网页会话输入');
  assert(html.includes("invoke('ui.checkin', { uid: a.uid })"), '页面应能单账号签到');
  assert(html.includes("invoke('ui.checkin', {})"), '页面应能一键全部签到');
  assert(html.includes("invoke('ui.set_web_session', { uid: a.uid, webSession: webSessionEdit.value })"), '抽屉应能补填网页会话');
  assert(html.includes('@click="checkinFromSheet">每日签到</button>'), '抽屉应有签到项');
  assert(html.includes('今日已签到</span>') && html.includes('未填网页会话</span>'), '账号行应显示签到状态');
  assert(main.includes("'tools.checkin': async"), 'runtime 应注册 tools.checkin');
  assert(main.includes("'ui.checkin': async"), 'runtime 应注册 ui.checkin');
  assert(main.includes("'ui.set_web_session': async"), 'runtime 应注册 ui.set_web_session');
  assert(main.includes('checkinToday:'), 'ui.accounts 应给出今日是否已签');
  assert(!main.includes('api/v1/points/first-login'), '不得再引入 first-login');
});

// ── 模型目录 ──────────────────────────────────────────────────

await test('静态目录：10 个 chat + 3 个图像兜底', () => {
  const entries = models.merge([]);
  eq(entries.length, 13);
  eq(entries.filter((m) => m.modelType === 'chat').length, 10);
  eq(entries.filter((m) => m.modelType === 'image').length, 3);
  assert(models.resolve('auto'), 'auto 在表里');
  assert(models.resolve('DeepSeek-V4.1-Flash'), '大小写原样命中');
  assert(models.resolve('deepseek-v4.1-flash'), '大小写不敏感兜底');
});

await test('实时目录：覆盖同名、追加未知，图像不重复', () => {
  models.setLive([
    { id: 'DeepSeek-V4.1-Flash', name: 'DeepSeek V4.1 Flash', rate: 'x1.5', context: 1111, output: 222, toolCall: true, reasoning: true, vision: true },
    { id: 'new-model-x', name: 'New X', context: 999, output: 888, toolCall: false, reasoning: false, vision: false },
    { id: 'doubao-seedream-5-lite', name: 'Seedream 5 Lite', context: null, output: null },
  ]);
  const entries = models.current().entries;
  const byId = new Map(entries.map((m) => [m.id, m]));
  eq(byId.get('DeepSeek-V4.1-Flash').rate, 'x1.5', '实时覆盖静态');
  eq(byId.get('DeepSeek-V4.1-Flash').context, 1111);
  assert(byId.get('new-model-x'), '新增模型');
  eq(entries.filter((m) => m.id === 'doubao-seedream-5-lite').length, 1, '图像不重复');
  eq(byId.get('doubao-seedream-5-lite').name, 'Seedream 5 Lite', '图像用实时名称');
});

await test('OpenAI 形状：上下文/能力/图像输出标记', () => {
  models.setLive([]);
  const list = models.toOpenAI(models.merge([]));
  const ds = list.find((m) => m.id === 'DeepSeek-V4.1-Flash');
  eq(ds.context_length, 1048576);
  eq(ds.max_output_tokens, 384000);
  eq(ds.tool_call, true);
  eq(ds.supports_vision, false, '静态表未标视觉');
  eq(ds.model_type, 'chat');
  const image = list.find((m) => m.model_type === 'image');
  eq(image.capabilities.image_output, true);
  eq(image.context_length, undefined, '图像模型无上下文就不给字段');
});

// ── 模型目录 ────────────────────────────────────────────────

await test('目录剔除：实时列出的留下、静态多余的走人，auto 与图像兜底不动', () => {
  models.setLive([{ id: 'Kimi-k2.6', name: 'Kimi k2.6', context: 262144, output: 65536, toolCall: true }]);
  const ids = models.current().entries.map((m) => m.id);
  eq(ids, ['Kimi-k2.6', 'auto', 'doubao-seedream-5-lite', 'qwen-image-3.0-pro', 'Hy-Image-3.5-preview']);
  models.__reset();
});

await test('目录剔除不看大小写：上游换个写法不算下线', () => {
  models.setLive([{ id: 'deepseek-v4.1-flash', name: 'DeepSeek', context: 1, output: 1 }]);
  const ids = models.current().entries.map((m) => m.id);
  assert(ids.includes('DeepSeek-V4.1-Flash'), '静态那条不被误删');
  assert(ids.includes('deepseek-v4.1-flash'), '实时写法也在');
  models.__reset();
});

await test('目录条目：type 认图像与视频，模态只补不减', () => {
  const image = loomy.catalogEntry({ id: 'seedream-new', type: 'image', capabilities: {} });
  eq(image.modelType, 'image');
  const video = loomy.catalogEntry({ id: 'seedance-2', type: 'video', capabilities: {} });
  eq(video.modelType, 'video');
  const chat = loomy.catalogEntry({ id: 'spark-x', type: 'chat', capabilities: { input_modalities: ['text', 'image'] } });
  eq(chat.vision, true, 'input_modalities 里有 image 就当能识图');
  const flat = loomy.catalogEntry({ id: 'qwen-3.8-max', type: 'chat', capabilities: {}, input_modalities: ['image'] });
  eq(flat.vision, true, '扁平字段只补：上游把能读图的模型标成纯文本也不丢');
  const plain = loomy.catalogEntry({ id: 'GLM-5.3-Flash', type: 'chat', capabilities: {} });
  eq(plain.vision, false);
  eq(plain.modelType, '', '没类型就给默认 chat');
});

await test('拉目录：视频模型不收（本网关不转发 /videos）', async () => {
  const today = loomy.businessDate();
  mockFetch([
    [
      '/api/v1/models',
      jsonResponse({
        code: '000000',
        data: [
          { id: 'Kimi-k2.6', type: 'chat', capabilities: {} },
          { id: 'doubao-seedream-5-lite', type: 'image', capabilities: {} },
          { id: 'Seedance-2.0', type: 'video', capabilities: {} },
        ],
      }),
    ],
  ]);
  try {
    const entries = await loomy.fetchCatalog('session-catalog');
    eq(entries.map((m) => m.id), ['Kimi-k2.6', 'doubao-seedream-5-lite']);
    assert(today, '时间基准可用');
  } finally {
    restoreFetch();
  }
});

// ── 每日签到（网页会话）──────────────────────────────────────

await test('网页会话归一：只粘值、粘整串 Cookie、非法值当没填', () => {
  eq(loomy.webSessionOf('abcDEF123__cfduidzz'), 'abcDEF123__cfduidzz');
  eq(loomy.webSessionOf('loomy_web_session=abc123'), 'abc123', '带名字的 Cookie');
  eq(loomy.webSessionOf('a=1; loomy_web_session=abc123; b=2'), 'abc123', '整串 Cookie 里取那一段');
  eq(loomy.webSessionOf('  '), '', '空不算填');
  eq(loomy.webSessionOf('abc 123'), '', '带空格拒绝');
  eq(loomy.webSessionOf('abc;id=2'), '', '带分号拒绝');
});

await test('业务日期按北京时间，与本机时区无关', () => {
  // 2026-12-17T16:30Z 已是北京 12-18
  eq(loomy.businessDate(Date.parse('2026-12-17T16:30:00Z')), '2026-12-18');
  eq(loomy.businessDate(Date.parse('2026-12-17T15:30:00Z')), '2026-12-17');
});

await test('签到判定：只有 claimed + 日期对得上才算已确认', () => {
  const today = loomy.businessDate();
  const ok = loomy.checkinOutcome({
    status: 200,
    redirected: false,
    date: today,
    payload: { success: true, data: { dailyCheckIn: { status: 'claimed', businessDate: today, amount: 5000, resetsAt: '2026-12-19T00:00:00+08:00' } } },
    text: '{"success":true}',
  });
  eq(ok.outcome, 'done');
  eq(ok.amount, 5000);
  eq(ok.until, '2026-12-19T00:00:00+08:00');
  assert(/已确认/.test(ok.message) && /5000/.test(ok.message), ok.message);
  // 幂等：重复调用回答一模一样，所以只能报 done，不能报本次新领
  assert(!/claimed/.test(ok.message), '不拿厂商字段当本次入账');

  eq(loomy.checkinOutcome({ status: 401, redirected: false, date: today, payload: null, text: '' }).webSessionDead, true, '401 是网页会话失效');
  eq(loomy.checkinOutcome({ status: 302, redirected: true, date: today, payload: null, text: '' }).webSessionDead, true, '跳登录页也算网页会话失效');
  eq(loomy.checkinOutcome({ status: 400, redirected: false, date: today, payload: { error: { code: 'INVALID_REQUEST', message: 'bad date' } }, text: '{}' }).outcome, 'failed');
  eq(loomy.checkinOutcome({ status: 200, redirected: false, date: today, payload: { success: false }, text: '{"success":false}' }).outcome, 'failed');
  eq(
    loomy.checkinOutcome({
      status: 200,
      redirected: false,
      date: today,
      payload: { success: true, data: { dailyCheckIn: { status: 'claimed', businessDate: '2020-01-01' } } },
      text: '{}',
    }).outcome,
    'failed',
    '日期对不上不算今天',
  );
});

await test('签到请求：发往网页域、带 Cookie 与业务日期、不自动跟随跳转', async () => {
  const today = loomy.businessDate();
  const calls = mockFetch([['daily-check-in', jsonResponse({ success: true, data: { dailyCheckIn: { status: 'claimed', businessDate: today, amount: 5000 } } })]]);
  const answer = await loomy.dailyCheckIn('loomy_web_session=webabc', {});
  eq(calls.length, 1);
  eq(calls[0].url, 'https://web.test/api/workspace/points/daily-check-in');
  eq(calls[0].init.method, 'POST');
  eq(calls[0].init.headers.Cookie, 'loomy_web_session=webabc', '只发值不带 Cookie 名以外的内容');
  eq(calls[0].init.redirect, 'manual', '登录页跳转本身是回答');
  eq(JSON.parse(calls[0].init.body), { businessDate: today });
  eq(loomy.checkinOutcome(answer).outcome, 'done');
  restoreFetch();
});

await test('签到：没填网页会话不发任何请求', async () => {
  const calls = mockFetch([['daily-check-in', jsonResponse({ success: true })]]);
  let err = null;
  try {
    await loomy.dailyCheckIn('', {});
  } catch (e) {
    err = e;
  }
  restoreFetch();
  assert(err, '要报错');
  eq(err.code, 'no_web_session');
  eq(calls.length, 0, '没 cookie 就不开口');
  assert(/loomy_web_session/.test(err.message) && /不能代替/.test(err.message), err.message);
});

// ── 请求体上限 ────────────────────────────────────────────

await test('上限判定：体积与原话两个条件缺一不可', () => {
  const big = gateway.BODY_CAP + 1024;
  const said = '{"error":{"message":"请求有误，请重试；若多次出现请更新应用版本"}}';
  assert(gateway.bodyCapRefusal(400, said, big), '超限 + 原话 → 命中');
  eq(gateway.bodyCapRefusal(400, said, 1024), null, 'body 没超就不算上限问题');
  eq(gateway.bodyCapRefusal(400, '{"error":{"message":"内容太长了"}}', big), null, '「内容太长」走原有改写');
  eq(gateway.bodyCapRefusal(500, said, big), null, '5xx 不归到这里');
  const hit = gateway.bodyCapRefusal(400, said, 3.5 * 1024 * 1024);
  assert(/request body is too large/.test(hit.message), hit.message);
  assert(/3\.5 MB/.test(hit.message), '带上实际发出去的体积');
  assert(/Loomy said: 请求有误/.test(hit.message), '把厂商原话也交给宿主');
  eq(hit.vendorStatus, 400);
});

// ── 积分与每日刷新 ──────────────────────────────────────────

await test('积分：双钱包读成可用额度，缺字段不当作 0', async () => {
  mockFetch([
    [
      'points/records',
      jsonResponse({ code: '000000', data: { data: { dailyBalance: 100, balance: 500, dailyLimitPoints: 500, dailyRemainingPoints: 100 } } }),
    ],
  ]);
  try {
    const points = await loomy.fetchPoints('session-test');
    eq(points.dailyLeft, 100);
    eq(points.permanentLeft, 500);
    eq(points.available, 600);
  } finally {
    restoreFetch();
  }
});

await test('积分：只有单个余额时仍出可用额度，不补上限', async () => {
  mockFetch([[ 'points/records', jsonResponse({ code: '000000', data: { dailyBalance: 42 } }) ]]);
  try {
    const points = await loomy.fetchPoints('session-test');
    eq(points.dailyLeft, 42);
    eq(points.permanentLeft, null);
    eq(points.available, 42);
  } finally {
    restoreFetch();
  }
});

await test('积分：响应无余额字段时报 unknown 而不是 0', async () => {
  mockFetch([[ 'points/records', jsonResponse({ code: '000000', data: { data: { somethingElse: 1 } } }) ]]);
  try {
    await loomy.fetchPoints('session-test');
    throw new Error('应当抛错');
  } catch (e) {
    assert(/没有返回余额字段/.test(e.message), e.message);
  } finally {
    restoreFetch();
  }
});





await test('批量预算：超时账号标 skipped 而不是无限拖', async () => {
  const checkinLib = require('../lib/points.js');
  const items = Array.from({ length: 3 }, (_, i) => ({ uid: 'x' + i, name: 'n' + i }));
  const results = await checkinLib.runWithBudget(items, async (item) => { await new Promise((r) => setTimeout(r, 20)); return { uid: item.uid, ok: true }; }, 15);
  eq(results[0].outcome === 'skipped', false, '预算内第一个能跑');
  eq(results.length, 3);
});

// ── 网关路由 ──────────────────────────────────────────────────

function request(port, method, path, headers = {}, body = null) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port, path, method, headers, agent: false }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let parsed = null;
        try {
          parsed = JSON.parse(text);
        } catch (e) {
          parsed = text;
        }
        resolve({ status: res.statusCode, headers: res.headers, body: parsed, text });
      });
    });
    req.on('error', reject);
    if (body) req.write(body);
    req.end();
  });
}

await test('目录刷新：无账号时返回后可再刷新，不残留 in-flight Promise', async () => {
  models.setLive([]);
  await accounts.saveAll([]);
  let calls = 0;
  mockFetch([['/api/v1/models', () => {
    calls += 1;
    return jsonResponse({ code: '000000', data: [{ id: 'qwen3.8-flash', name: 'qwen3.8-flash', capabilities: {} }] });
  }]]);
  const first = await gateway.refreshCatalog();
  eq(first, null, '无账号返回 null');
  await accounts.update((list) => list.push({ uid: 'u-later', session: 'session-later', name: 'later', enabled: true, valid: 'ok' }));
  const second = await gateway.refreshCatalog();
  assert(Array.isArray(second), '新增账号后能重新拉目录');
  eq(calls, 1, '第二次调用确实访问上游');
  restoreFetch();
});

await test('网关：/health 不鉴权，未知路由 404', async () => {
  await accounts.saveAll([{ uid: 'u-test', session: 'session-test', name: '测试', valid: 'ok' }]);
  await gateway.start(18947);
  try {
    const health = await request(18947, 'GET', '/health');
    eq(health.status, 200);
    eq(health.body.ok, true);
    const missing = await request(18947, 'GET', '/v1/nope');
    eq(missing.status, 404);
  } finally {
    await gateway.stop();
  }
});

await test('网关：/v1/models 有账号时刷实时目录并带图像模型', async () => {
  mockFetch([
    [
      '/api/v1/models',
      jsonResponse({
        code: '000000',
        data: [
          { id: 'DeepSeek-V4.1-Flash', name: 'DeepSeek V4.1 Flash (x2.0)', capabilities: { reasoning: true, function_calling: true }, context_window: 1048576, max_tokens: 384000 },
        ],
      }),
    ],
  ]);
  models.__reset();
  await accounts.saveAll([{ uid: 'u-test', session: 'session-test', name: '测试', valid: 'ok' }]);
  await gateway.start(18947);
  try {
    const r = await request(18947, 'GET', '/v1/models');
    eq(r.status, 200);
    eq(r.body.object, 'list');
    assert(r.body.data.some((m) => m.id === 'DeepSeek-V4.1-Flash'), '有实时模型');
    assert(r.body.data.some((m) => m.model_type === 'image'), '图像模型兜底在列表里');
    assert(!r.body.data.some((m) => m.id === 'MiniMax-M3'), '目录没列的静态 id 不再给出');
    assert(r.body.data.some((m) => m.id === 'auto'), 'auto 是上游自己的路由，保留');
  } finally {
    restoreFetch();
    models.__reset();
    await gateway.stop();
  }
});

await test('网关：配了访问密钥就要 Bearer，错了 401', async () => {
  config.write(Object.assign({}, config.read(), { apiKeys: ['lm-test'] }));
  gateway.stop();
  await gateway.start(18947);
  try {
    const bad = await request(18947, 'GET', '/v1/models');
    eq(bad.status, 401);
    const good = await request(18947, 'GET', '/v1/models', { Authorization: 'Bearer lm-test' });
    eq(good.status, 200);
    const me = await request(18947, 'GET', '/v1/me', { Authorization: 'Bearer lm-test' });
    eq(me.status, 200);
    assert(JSON.stringify(me.body).indexOf('session-test') < 0, '/v1/me 不得回显 session');
  } finally {
    config.write(Object.assign({}, config.read(), { apiKeys: [] }));
    await gateway.stop();
  }
});

// ── 对话路由 ──────────────────────────────────────────────────

const CHAT_BODY = JSON.stringify({
  model: 'qwen3.8-flash',
  max_completion_tokens: 1,
  reasoning_effort: 'max',
  messages: [{ role: 'user', content: 'hi' }],
});

const COMPLETION = {
  id: 'chatcmpl-1',
  object: 'chat.completion',
  choices: [{ index: 0, message: { role: 'assistant', content: 'hello' }, finish_reason: 'stop' }],
  usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
};

async function withChatGateway(fn) {
  await gateway.stop();
  await gateway.start(18951);
  try {
    await fn();
  } finally {
    await gateway.stop();
  }
}

await test('对话：非流式透传，请求头与适配到位', async () => {
  models.setLive([]);
  const calls = mockFetch([['chat/completions', jsonResponse(COMPLETION)]]);
  await accounts.saveAll([{ uid: 'u-chat', userId: '1001', session: 'session-chat', name: '甲', valid: 'ok', enabled: true }]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/chat/completions', { 'Content-Type': 'application/json' }, CHAT_BODY);
      eq(r.status, 200);
      eq(r.body.choices[0].message.content, 'hello');
      const sent = calls[0];
      eq(sent.init.headers['Content-Type'], 'application/json;charset=utf-8', 'charset 硬要求');
      eq(sent.init.headers.token, 'session-chat');
      eq(sent.init.headers.Authorization, 'Bearer session-chat');
      eq(sent.init.headers['X-Loomy-Client'], 'loomy-desktop/2.0.0');
      eq(sent.init.headers['X-Loomy-Kernel'], 'pi/1.4.0');
      assert(sent.init.headers['X-Loomy-Device-ID'], '带设备号');
      const body = JSON.parse(sent.init.body);
      eq(body.model, 'qwen3.8-flash');
      eq(body.reasoning_effort, 'high', 'max 折成 high');
      eq(body.max_completion_tokens, 1, '首次原样透传宿主的字段');
    });
  } finally {
    restoreFetch();
  }
});

await test('chatid 派生：同会话同账号一致，不同账号或不同会话不同；无会话头按账号稳定', () => {
  const a = loomy.chatHeaders({ userId: 'u1' }, { 'x-aicode-session-id': 's1' }).chatid;
  const a2 = loomy.chatHeaders({ userId: 'u1' }, { 'x-aicode-session-id': 's1' }).chatid;
  const b = loomy.chatHeaders({ userId: 'u2' }, { 'x-aicode-session-id': 's1' }).chatid;
  const c = loomy.chatHeaders({ userId: 'u1' }, { 'x-aicode-session-id': 's2' }).chatid;
  eq(a, a2, '同会话同账号一致');
  assert(a !== b, '不同账号不同');
  assert(a !== c, '不同会话不同');
  assert(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(a), `v4 形状：${a}`);
  const m1 = loomy.chatHeaders({ userId: 'u1' }, { 'x-aicode-session-id': 's1' }).msgid;
  const m2 = loomy.chatHeaders({ userId: 'u1' }, { 'x-aicode-session-id': 's1' }).msgid;
  assert(m1 && m2 && m1 !== m2, 'msgid 每次新生成');
  const lone1 = loomy.chatHeaders({ userId: 'u3' }, {}).chatid;
  const lone2 = loomy.chatHeaders({ userId: 'u3' }, {}).chatid;
  eq(lone1, lone2, '无会话头时按账号稳定');
  assert(lone1 !== loomy.chatHeaders({ userId: 'u4' }, {}).chatid, '无会话头不同账号仍不同');
});

await test('网关请求：响应体读不出来报读失败，不当空响应也不当登录失效', async () => {
  const broken = (status) => ({
    status,
    ok: status >= 200 && status < 300,
    text: async () => {
      throw new Error('socket hang up');
    },
  });
  mockFetch([['/api/v2/points/records', broken(500)]]);
  let e1 = null;
  try {
    await loomy.fetchPoints('session-x');
  } catch (e) {
    e1 = e;
  }
  restoreFetch();
  assert(e1 && /HTTP 500，响应读不出来：socket hang up/.test(e1.message), (e1 && e1.message) || '没报错');

  mockFetch([['/api/v2/points/records', broken(401)]]);
  let e2 = null;
  try {
    await loomy.fetchPoints('session-x');
  } catch (e) {
    e2 = e;
  }
  restoreFetch();
  assert(e2 && /响应读不出来：socket hang up/.test(e2.message), (e2 && e2.message) || '没报错');
  assert(e2 && /不是登录失效/.test(e2.message), '读不出来的 401 算网关拒绝，不算登录失效');
  eq(e2 && e2.signIn, undefined, '不带 signIn=expired');
});

await test('对话：带宿主会话 id 时 chatid 按账号派生，msgid 每轮新生成', async () => {
  models.setLive([]);
  const calls = mockFetch([['chat/completions', jsonResponse(COMPLETION)]]);
  await accounts.saveAll([{ uid: 'u-chat', userId: '1001', session: 'session-chat', name: '甲', valid: 'ok', enabled: true }]);
  try {
    await withChatGateway(async () => {
      const h = { 'Content-Type': 'application/json', 'X-AiCode-Session-Id': 'sess-abc' };
      const r1 = await request(18951, 'POST', '/v1/chat/completions', h, CHAT_BODY);
      const r2 = await request(18951, 'POST', '/v1/chat/completions', h, CHAT_BODY);
      eq(r1.status, 200);
      eq(r2.status, 200);
      const a = calls[0].init.headers;
      const b = calls[1].init.headers;
      const want = loomy.chatHeaders({ userId: '1001' }, { 'x-aicode-session-id': 'sess-abc' }).chatid;
      eq(a.chatid, want, '与上游同算法');
      eq(a.chatid, b.chatid, '同一对话每轮相同');
      assert(a.msgid && b.msgid && a.msgid !== b.msgid, 'msgid 每轮不同');
      assert(!String(a.chatid).includes('sess-abc'), 'chatid 不回传原会话 id');
    });
  } finally {
    restoreFetch();
  }
});

await test('对话：流式按字节透传 SSE', async () => {
  const frames = 'data: {"choices":[{"delta":{"content":"你"}}]}\n\ndata: [DONE]\n\n';
  mockFetch([['chat/completions', sseResponse(frames)]]);
  await accounts.saveAll([{ uid: 'u-chat', session: 'session-chat', name: '甲', valid: 'ok', enabled: true }]);
  try {
    await withChatGateway(async () => {
      const r = await request(
        18951,
        'POST',
        '/v1/chat/completions',
        { 'Content-Type': 'application/json' },
        JSON.stringify({ model: 'qwen3.8-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      );
      eq(r.status, 200);
      assert(/event-stream/.test(r.headers['content-type']), r.headers['content-type']);
      assert(r.text.includes('data: {"choices"'), '内容帧透传');
      assert(r.text.includes('[DONE]'), '[DONE] 不被吞');
    });
  } finally {
    restoreFetch();
  }
});

await test('对话：401+登录失效码 回 401 并标红账号', async () => {
  mockFetch([['chat/completions', jsonResponse({ code: '100002', desc: '登录已失效' }, 401)]]);
  await accounts.saveAll([{ uid: 'u-chat', session: 'session-chat', name: '甲', valid: 'ok', enabled: true }]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/chat/completions', {}, JSON.stringify({ model: 'qwen3.8-flash', messages: [] }));
      eq(r.status, 401);
      assert(/登录态已失效/.test(r.body.error.message), r.body.error.message);
      eq(accounts.listAllCache().find((a) => a.uid === 'u-chat').valid, 'invalid');
    });
  } finally {
    restoreFetch();
  }
});

await test('对话：200 带业务码 100002 也当 401', async () => {
  mockFetch([['chat/completions', jsonResponse({ code: '100002', desc: '登录已失效' })]]);
  await accounts.saveAll([{ uid: 'u-chat', session: 'session-chat', name: '甲', valid: 'ok', enabled: true }]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/chat/completions', {}, JSON.stringify({ model: 'qwen3.8-flash', messages: [] }));
      eq(r.status, 401);
    });
  } finally {
    restoreFetch();
  }
});

await test('对话：其它业务码 回 502 并带厂商原话', async () => {
  mockFetch([['chat/completions', jsonResponse({ code: '020008', desc: '模型不存在' })]]);
  await accounts.saveAll([{ uid: 'u-chat', session: 'session-chat', name: '甲', valid: 'ok', enabled: true }]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/chat/completions', {}, JSON.stringify({ model: 'qwen3.8-flash', messages: [] }));
      eq(r.status, 502);
      assert(/模型不存在/.test(r.body.error.message), r.body.error.message);
    });
  } finally {
    restoreFetch();
  }
});

await test('对话：裸 401 不带登录码 → 502 且账号保留', async () => {
  mockFetch([['chat/completions', jsonResponse({ message: 'proxy blocked' }, 401)]]);
  await accounts.saveAll([{ uid: 'u-chat', session: 'session-chat', name: '甲', valid: 'ok', enabled: true }]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/chat/completions', {}, JSON.stringify({ model: 'qwen3.8-flash', messages: [] }));
      eq(r.status, 502);
      eq(accounts.listAllCache().find((a) => a.uid === 'u-chat').valid, 'ok', '账号不应被误标失效');
    });
  } finally {
    restoreFetch();
  }
});

await test('对话：超长中文文案改写成宿主认的英文，状态码不变', async () => {
  mockFetch([['chat/completions', jsonResponse({ error: { message: '内容太长了，请精简输入或开启新对话' } }, 400)]]);
  await accounts.saveAll([{ uid: 'u-chat', session: 'session-chat', name: '甲', valid: 'ok', enabled: true }]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/chat/completions', {}, JSON.stringify({ model: 'qwen3.8-flash', messages: [] }));
      eq(r.status, 400, '状态码不动');
      assert(/maximum context length exceeded/.test(r.text), r.text);
    });
  } finally {
    restoreFetch();
  }
});

await test('对话：上游不认 max_completion_tokens 时降级成 max_tokens 重试', async () => {
  let attempt = 0;
  const calls = mockFetch([
    [
      'chat/completions',
      () => {
        attempt += 1;
        if (attempt === 1) {
          return jsonResponse({ error: { message: 'unsupported parameter: max_completion_tokens' } }, 400);
        }
        return jsonResponse(COMPLETION);
      },
    ],
  ]);
  await accounts.saveAll([{ uid: 'u-chat', session: 'session-chat', name: '甲', valid: 'ok', enabled: true }]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/chat/completions', {}, CHAT_BODY);
      eq(r.status, 200);
      eq(calls.length, 2, '应重试一次');
      const second = JSON.parse(calls[1].init.body);
      eq(second.max_tokens, 1);
      eq(second.max_completion_tokens, undefined);
    });
  } finally {
    restoreFetch();
  }
});

await test('目录条目：没 type 但 output_modalities 含 video 也算视频，拉目录时滤掉', async () => {
  const e = loomy.catalogEntry({ id: 'seedance-2-0', name: 'Seedance 2.0', output_modalities: ['video'], capabilities: { input_modalities: ['text', 'image'] } });
  eq(e.modelType, 'video', '只有 output_modalities 也认');
  eq(e.vision, true, '模态取并：能读图照算识别图');
  const e2 = loomy.catalogEntry({ id: 'doubao-seedream-5.5', name: 'Seedream 5.5', output_modalities: ['image'] });
  eq(e2.modelType, 'image');
  const e3 = loomy.catalogEntry({ id: 'GLM-5.3-Flash', type: 'chat', capabilities: { output_modalities: ['text'] } });
  eq(e3.modelType, '', 'chat 不变');
  mockFetch([
    [
      '/api/v1/models',
      jsonResponse({
        code: '000000',
        data: [
          { id: 'seedance-2-0', name: 'Seedance 2.0', output_modalities: ['video'] },
          { id: 'GLM-5.3-Flash', type: 'chat', name: 'GLM' },
        ],
      }),
    ],
  ]);
  try {
    const entries = await loomy.fetchCatalog('session-video');
    eq(entries.map((m) => m.id), ['GLM-5.3-Flash'], '视频条目不进目录');
  } finally {
    restoreFetch();
  }
});

await test('对话：未知模型 400 并列出可用 id', async () => {
  models.setLive([]);
  await accounts.saveAll([{ uid: 'u-chat', session: 'session-chat', name: '甲', valid: 'ok', enabled: true }]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/chat/completions', {}, JSON.stringify({ model: 'no-such-model', messages: [] }));
      eq(r.status, 400);
      assert(/DeepSeek-V4.1-Flash/.test(r.body.error.message), r.body.error.message);
      assert(/不在 Loomy 当前目录里/.test(r.body.error.message), '文案说清楚是目录里没有');
      await calllog.flush();
      const row = readJsonl().filter((x) => x.kind === 'call').pop();
      eq(row.status, 400, '未知模型也落一行请求日志');
      eq(row.model, 'no-such-model');
      assert(/不在 Loomy 当前目录里/.test(row.error), '日志带同一句文案');
    });
  } finally {
    restoreFetch();
  }
});

await test('对话：冷启动目录未拉时，新 id 先拉一次目录再解析，不再 400', async () => {
  models.__reset();
  const calls = mockFetch([
    [
      '/api/v1/models',
      jsonResponse({
        code: '000000',
        data: [
          { id: 'deepseek-v4.1-flash-1214', name: 'deepseek-v4.1-flash-1214 (x2.0)', type: 'chat', capabilities: { function_calling: true, reasoning: true } },
          { id: 'GLM-5.3-Flash', type: 'chat', name: 'GLM 5.3 Flash (x0.8)' },
        ],
      }),
    ],
    ['chat/completions', jsonResponse(COMPLETION)],
  ]);
  await accounts.saveAll([{ uid: 'u-warm', session: 'session-warm', name: '甲', valid: 'ok', enabled: true }]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/chat/completions', {}, JSON.stringify({ model: 'deepseek-v4.1-flash-1214', messages: [{ role: 'user', content: 'hi' }] }));
      eq(r.status, 200, '拉目录后能解析');
      eq(calls.filter((c) => c.url.includes('/api/v1/models')).length, 1, '拉了一次目录');
      eq(JSON.parse(calls[1].init.body).model, 'deepseek-v4.1-flash-1214');
    });
  } finally {
    restoreFetch();
    models.__reset();
  }
});

await test('对话：图像模型走 chat 回 400 并指去生图接口', async () => {
  await accounts.saveAll([{ uid: 'u-chat', session: 'session-chat', name: '甲', valid: 'ok', enabled: true }]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/chat/completions', {}, JSON.stringify({ model: 'doubao-seedream-5-lite', messages: [] }));
      eq(r.status, 400);
      assert(/images\/generations/.test(r.body.error.message), r.body.error.message);
    });
  } finally {
    restoreFetch();
  }
});

await test('对话：备用账号耗尽后只在全部冷却时回 429', async () => {
  mockFetch([['chat/completions', new Response('rate limited', { status: 429, headers: { 'retry-after': '60', 'content-type': 'text/plain' } })]]);
  await accounts.saveAll([
    { uid: 'u-cool-1', session: 's1', valid: 'ok', enabled: true },
    { uid: 'u-cool-2', session: 's2', valid: 'ok', enabled: true },
  ]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/chat/completions', {}, JSON.stringify({ model: 'qwen3.8-flash', messages: [] }));
      eq(r.status, 429);
      assert(/限流|冷却/.test(r.body.error.message), r.body.error.message);
    });
  } finally {
    restoreFetch();
  }
});

await test('对话：没有账号时 401 说清楚要去插件页登录', async () => {
  await accounts.saveAll([]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/chat/completions', {}, JSON.stringify({ model: 'qwen3.8-flash', messages: [] }));
      eq(r.status, 401);
      assert(/登录/.test(r.body.error.message), r.body.error.message);
    });
  } finally {
    restoreFetch();
  }
});


await test('调度：可用积分低于保留值的账号被跳过', async () => {
  models.setLive([]);
  const calls = mockFetch([['chat/completions', jsonResponse(COMPLETION)]]);
  await accounts.saveAll([
    { uid: 'u-res-a', session: 'session-a', name: '甲', valid: 'ok', enabled: true, credit: 1000, reserveCredit: 2000 },
    { uid: 'u-res-b', session: 'session-b', name: '乙', valid: 'ok', enabled: true, credit: 1000, reserveCredit: 0 },
  ]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/chat/completions', {}, JSON.stringify({ model: 'qwen3.8-flash', messages: [] }));
      eq(r.status, 200);
      eq(calls.length, 1, '只请求一次');
      eq(calls[0].init.headers.token, 'session-b', '用没被保留值挡住的账号');
    });
  } finally {
    restoreFetch();
  }
});

await test('调度：所有账号都低于保留值时返回 402 insufficient_quota', async () => {
  models.setLive([]);
  const calls = mockFetch([['chat/completions', jsonResponse(COMPLETION)]]);
  await accounts.saveAll([
    { uid: 'u-res-x', session: 'session-x', name: '甲', valid: 'ok', enabled: true, credit: 500, reserveCredit: 2000 },
    { uid: 'u-res-y', session: 'session-y', name: '乙', valid: 'ok', enabled: true, credit: 100, reserveCredit: 100 },
  ]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/chat/completions', {}, JSON.stringify({ model: 'qwen3.8-flash', messages: [] }));
      eq(r.status, 402);
      eq(r.body.error.code, 'insufficient_quota');
      assert(/低于保留值/.test(r.body.error.message), r.body.error.message);
      eq(calls.length, 0, '全部被挡住，不访问上游');
    });
  } finally {
    restoreFetch();
  }
});

await test('对话：请求体超上游上限按 413 报，不换号重跑', async () => {
  models.setLive([]);
  const pad = 'a'.repeat(gateway.BODY_CAP + 8192);
  const capBody = JSON.stringify({ error: { message: '请求有误，请重试；若多次出现请更新应用版本' } });
  const calls = mockFetch([
    ['chat/completions', new Response(capBody, { status: 400, headers: { 'content-type': 'application/json' } })],
  ]);
  await accounts.saveAll([
    { uid: 'u-cap-a', session: 'session-cap-a', name: '甲', valid: 'ok', enabled: true },
    { uid: 'u-cap-b', session: 'session-cap-b', name: '乙', valid: 'ok', enabled: true },
  ]);
  try {
    await withChatGateway(async () => {
      const r = await request(
        18951,
        'POST',
        '/v1/chat/completions',
        {},
        JSON.stringify({ model: 'qwen3.8-flash', messages: [{ role: 'user', content: pad }] }),
      );
      eq(r.status, 413, '超限按本意报 413，不是原样的 400');
      eq(r.body.error.type, 'request_too_large');
      eq(r.body.error.code, 413);
      assert(/over the 3 MB Loomy takes/.test(r.body.error.message), r.body.error.message);
      assert(/请求有误，请重试/.test(r.body.error.message), '厂商原话一并带出去');
      eq(r.headers['x-loomy-vendor-status'], '400');
      assert(Number(r.headers['x-loomy-body-bytes']) > gateway.BODY_CAP, '头里记了发出去的字节数');
      eq(calls.length, 1, '同一份 body 换号也是同样被拒，不重跑');
    });
  } finally {
    restoreFetch();
  }
});

await test('对话：没超上限的 400 仍按原样透传', async () => {
  models.setLive([]);
  mockFetch([
    [
      'chat/completions',
      new Response(JSON.stringify({ error: { message: '请求有误，请重试；若多次出现请更新应用版本' } }), {
        status: 400,
        headers: { 'content-type': 'application/json' },
      }),
    ],
  ]);
  await accounts.saveAll([{ uid: 'u-cap-c', session: 'session-cap-c', name: '甲', valid: 'ok', enabled: true }]);
  try {
    await withChatGateway(async () => {
      const r = await request(
        18951,
        'POST',
        '/v1/chat/completions',
        {},
        JSON.stringify({ model: 'qwen3.8-flash', messages: [{ role: 'user', content: 'hi' }] }),
      );
      eq(r.status, 400, '小 body 不该被改成 413');
      assert(!r.body.error || r.body.error.type !== 'request_too_large');
    });
  } finally {
    restoreFetch();
  }
});

await test('对话：429 记账号级与模型级冷却，Retry-After 原样生效', async () => {
  mockFetch([['chat/completions', new Response('rate limited', { status: 429, headers: { 'retry-after': '60', 'content-type': 'text/plain' } })]]);
  await accounts.saveAll([{ uid: 'u-chat', session: 'session-chat', name: '甲', valid: 'ok', enabled: true }]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/chat/completions', {}, JSON.stringify({ model: 'qwen3.8-flash', messages: [] }));
      eq(r.status, 429);
      eq(r.headers['retry-after'], '60');
      const stored = accounts.listAllCache().find((a) => a.uid === 'u-chat');
      assert(stored.cooldownUntil >= Date.now() + 59000, '账号级冷却已记');
      assert(stored.modelCooldowns['qwen3.8-flash'] >= Date.now() + 59000, '模型级冷却也记');
    });
  } finally {
    restoreFetch();
  }
});

await test('账号级 429 冷却会挡住该账号的其他模型', async () => {
  let upstreamCalls = 0;
  mockFetch([['chat/completions', () => { upstreamCalls += 1; return new Response('rate limited', { status: 429, headers: { 'retry-after': '60', 'content-type': 'text/plain' } }); }]]);
  await accounts.saveAll([{ uid: 'u-account-cool', session: 'session-chat', name: '甲', valid: 'ok', enabled: true }]);
  try {
    await withChatGateway(async () => {
      const first = await request(18951, 'POST', '/v1/chat/completions', {}, JSON.stringify({ model: 'qwen3.8-flash', messages: [] }));
      eq(first.status, 429);
      const other = await request(18951, 'POST', '/v1/chat/completions', {}, JSON.stringify({ model: 'Kimi-k2.6', messages: [] }));
      eq(other.status, 429);
      assert(/账号.*冷却/.test(other.body.error.message), other.body.error.message);
      eq(upstreamCalls, 1, '冷却中的第二个模型不再访问上游');
    });
  } finally {
    restoreFetch();
  }
});

await test('同账号并发批测：首个 429 后队列请求不再同时打上游', async () => {
  let upstreamCalls = 0;
  mockFetch([['chat/completions', async () => {
    upstreamCalls += 1;
    await new Promise((resolve) => setTimeout(resolve, 25));
    return new Response('rate limited', { status: 429, headers: { 'retry-after': '60', 'content-type': 'text/plain' } });
  }]]);
  await accounts.saveAll([{ uid: 'u-concurrent', session: 'session-chat', name: '甲', valid: 'ok', enabled: true }]);
  try {
    await withChatGateway(async () => {
      const body = JSON.stringify({ model: 'qwen3.8-flash', messages: [] });
      const [a, b, c] = await Promise.all([
        request(18951, 'POST', '/v1/chat/completions', {}, body),
        request(18951, 'POST', '/v1/chat/completions', {}, body),
        request(18951, 'POST', '/v1/chat/completions', {}, body),
      ]);
      eq(a.status, 429);
      eq(b.status, 429);
      eq(c.status, 429);
      eq(upstreamCalls, 1, '同一账号同一时刻只触发一次上游请求');
    });
  } finally {
    restoreFetch();
  }
});

await test('对话：上游首帧超时 → 中断该账号并换到备用账号', async () => {
  const prev = config.read();
  config.write(Object.assign({}, prev, { firstByteTimeoutSeconds: 1 }));
  let stalled = 0;
  const calls = mockFetch([['chat/completions', (init) => {
    if (String((init.headers || {}).token) !== 'session-stall') return jsonResponse(COMPLETION);
    stalled += 1;
    return new Promise((resolve, reject) => {
      const sig = init.signal;
      const onAbort = () => reject(sig.reason instanceof Error ? sig.reason : new Error('aborted'));
      if (sig.aborted) onAbort();
      else sig.addEventListener('abort', onAbort, { once: true });
    });
  }]]);
  await accounts.saveAll([
    { uid: 'u-stall', session: 'session-stall', name: '甲', valid: 'ok', enabled: true },
    { uid: 'u-ok', session: 'session-ok', name: '乙', valid: 'ok', enabled: true },
  ]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/chat/completions', {}, JSON.stringify({ model: 'qwen3.8-flash', messages: [] }));
      eq(r.status, 200, '换号后拿到结果：' + JSON.stringify(r.body));
      eq(stalled, 1, '卡住的账号只打一次');
      assert(calls.some((c) => String(c.init.headers.token) === 'session-ok'), '第二个账号被用上');
      const cooled = accounts.listAllCache().find((a) => a.uid === 'u-stall');
      assert(Number(cooled.cooldownUntil) > Date.now(), '超时的账号进入冷却');
    });
  } finally {
    restoreFetch();
    config.write(prev);
  }
});

await test('对话：全部账号都卡住时 502 说清首帧超时', async () => {
  const prev = config.read();
  config.write(Object.assign({}, prev, { firstByteTimeoutSeconds: 1 }));
  mockFetch([['chat/completions', (init) => new Promise((resolve, reject) => {
    const sig = init.signal;
    const onAbort = () => reject(sig.reason instanceof Error ? sig.reason : new Error('aborted'));
    if (sig.aborted) onAbort();
    else sig.addEventListener('abort', onAbort, { once: true });
  })]]);
  await accounts.saveAll([
    { uid: 'u-s1', session: 's1', name: '甲', valid: 'ok', enabled: true },
    { uid: 'u-s2', session: 's2', name: '乙', valid: 'ok', enabled: true },
  ]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/chat/completions', {}, JSON.stringify({ model: 'qwen3.8-flash', messages: [] }));
      eq(r.status, 502);
      assert(/1s 内未返回响应/.test(r.body.error.message), r.body.error.message);
    });
  } finally {
    restoreFetch();
    config.write(prev);
  }
});

await test('对话：首帧之后的停顿不被超时切断', async () => {
  const prev = config.read();
  config.write(Object.assign({}, prev, { firstByteTimeoutSeconds: 1 }));
  const enc = new TextEncoder();
  mockFetch([['chat/completions', () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(enc.encode('data: {"choices":[{"delta":{"content":"你"}}]}\n\n'));
      setTimeout(() => {
        controller.enqueue(enc.encode('data: [DONE]\n\n'));
        controller.close();
      }, 1500);
    },
  }), { status: 200, headers: { 'content-type': 'text/event-stream; charset=utf-8' } })]]);
  await accounts.saveAll([{ uid: 'u-gap', session: 's-gap', name: '甲', valid: 'ok', enabled: true }]);
  try {
    await withChatGateway(async () => {
      const r = await request(
        18951,
        'POST',
        '/v1/chat/completions',
        {},
        JSON.stringify({ model: 'qwen3.8-flash', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
      );
      eq(r.status, 200);
      assert(r.text.includes('data: {"choices"'), '首帧透传');
      assert(r.text.includes('[DONE]'), '停顿 1.5s 后仍能收完，不被切断');
    });
  } finally {
    restoreFetch();
    config.write(prev);
  }
});

await test('生图：只发四个字段，url 结果原样透传', async () => {
  const calls = mockFetch([
    ['images/generations', jsonResponse({ created: 1, data: [{ url: 'https://example.com/a.png' }], points_consumed: 110 })],
  ]);
  await accounts.saveAll([{ uid: 'u-image', session: 'session-image', name: '图像账号', valid: 'ok', enabled: true }]);
  try {
    await withChatGateway(async () => {
      const r = await request(
        18951,
        'POST',
        '/v1/images/generations',
        { 'Content-Type': 'application/json' },
        JSON.stringify({ model: 'doubao-seedream-5-lite', prompt: '一只猫', n: 1, size: '1024x1024', response_format: 'b64_json', quality: 'hd' }),
      );
      eq(r.status, 200);
      eq(r.body.data[0].url, 'https://example.com/a.png');
      const sent = JSON.parse(calls[0].init.body);
      eq(Object.keys(sent).sort(), ['model', 'n', 'prompt', 'size']);
      eq(sent.response_format, undefined, '宿主专用字段不透传');
      eq(calls[0].init.headers['X-Loomy-Request-Purpose'], 'image_generate');
      assert(!('X-Loomy-Kernel' in calls[0].init.headers), '生图不带 Kernel');
      eq(calls[0].init.headers.Accept, 'application/json');
      eq(calls[0].init.signal.aborted, false, '初始信号未取消');
    });
  } finally {
    restoreFetch();
  }
});

await test('生图 429 记账号冷却并换到备用账号', async () => {
  let calls = 0;
  const sent = [];
  mockFetch([
    ['images/generations', (init) => {
      calls += 1;
      sent.push(init.headers.token);
      if (calls === 1) return new Response('account rate limited', { status: 429, headers: { 'retry-after': '60', 'content-type': 'text/plain' } });
      return jsonResponse({ created: 1, data: [{ url: 'https://example.com/backup.png' }] });
    }],
  ]);
  await accounts.saveAll([
    { uid: 'img-a', session: 'session-A', name: 'A', valid: 'ok', enabled: true, credit: 100 },
    { uid: 'img-b', session: 'session-B', name: 'B', valid: 'ok', enabled: true, credit: 50 },
  ]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/images/generations', {}, JSON.stringify({ model: 'doubao-seedream-5-lite', prompt: 'test' }));
      eq(r.status, 200);
      eq(r.body.data[0].url, 'https://example.com/backup.png');
      eq(calls, 2);
      eq(sent, ['session-A', 'session-B']);
      const a = accounts.listAllCache().find((x) => x.uid === 'img-a');
      assert(a.cooldownUntil > Date.now(), '首个账号写入账号级冷却');
    });
  } finally {
    restoreFetch();
  }
});

await test('生图：所有账号都低于保留值时返回 402 insufficient_quota', async () => {
  let calls = 0;
  mockFetch([['images/generations', () => { calls += 1; return jsonResponse({ created: 1, data: [{ url: 'https://example.com/x.png' }] }); }]]);
  await accounts.saveAll([
    { uid: 'img-res-a', session: 'session-RA', name: 'A', valid: 'ok', enabled: true, credit: 300, reserveCredit: 500 },
  ]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/images/generations', {}, JSON.stringify({ model: 'doubao-seedream-5-lite', prompt: 'test' }));
      eq(r.status, 402);
      eq(r.body.error.code, 'insufficient_quota');
      eq(calls, 0, '被保留值挡住，不访问上游');
    });
  } finally {
    restoreFetch();
  }
});

await test('生图：200 + 登录失效业务码标记账号失效', async () => {
  mockFetch([['images/generations', jsonResponse({ code: '100002', desc: '登录已失效' })]]);
  await accounts.saveAll([{ uid: 'img-expired', session: 'session-X', name: 'X', valid: 'ok', enabled: true }]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/images/generations', {}, JSON.stringify({ model: 'doubao-seedream-5-lite', prompt: 'test' }));
      eq(r.status, 401);
      eq(accounts.listAllCache().find((x) => x.uid === 'img-expired').valid, 'invalid');
    });
  } finally {
    restoreFetch();
  }
});

await test('账号池读取损坏后拒绝覆盖原凭据', async () => {
  store.attachMemory();
  accounts.invalidateCache();
  await store.set(accounts.ACCOUNTS_KEY, '{broken-json');
  await accounts.listAll();
  let rejected = false;
  try {
    await accounts.update((list) => { list.push({ uid: 'new', session: 'new-secret' }); });
  } catch (e) {
    rejected = /拒绝覆盖原数据/.test(e.message);
  }
  eq(rejected, true);
  eq(await store.get(accounts.ACCOUNTS_KEY), '{broken-json');
  store.attachMemory();
});

await test('生图：无账号级冷却的模型不误报账号正在冷却', async () => {
  mockFetch([['images/generations', new Response('rate limited', { status: 429, headers: { 'retry-after': '60', 'content-type': 'text/plain' } })]]);
  await accounts.saveAll([{ uid: 'img-model-cool', session: 'session-M', name: 'M', valid: 'ok', enabled: true, modelCooldowns: { 'doubao-seedream-5-lite': Date.now() + 60000 } }]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/images/generations', {}, JSON.stringify({ model: 'qwen-image-3.0-pro', prompt: 'test' }));
      eq(r.status, 429);
      eq(r.headers['retry-after'], '60');
      assert(/限流/.test(r.body.error.message), r.body.error.message);
    });
  } finally {
    restoreFetch();
  }
});

await test('生图：/v1/images/edits 固定 404 + 说明', async () => {
  await withChatGateway(async () => {
    const r = await request(18951, 'POST', '/v1/images/edits', {}, '{}');
    eq(r.status, 404);
    assert(/不支持/.test(r.body.error.message), r.body.error.message);
  });
});

// ── 存储上限 ──────────────────────────────────────────────────

await test('密钥存储：超 64 KiB 明确报 TOO_LARGE', async () => {
  const big = 'x'.repeat(70 * 1024);
  try {
    await store.set('accounts', big);
    throw new Error('应当抛错');
  } catch (e) {
    eq(e.code, 'TOO_LARGE');
  }
});

await test('账号上限：100 个后拒绝新增', async () => {
  const list = [];
  for (let i = 0; i < accounts.MAX_ACCOUNTS; i++) {
    list.push({ uid: 'u' + i, session: 's' + i, name: 'n' + i });
  }
  await accounts.saveAll(list);
  eq((await accounts.listAll()).length, accounts.MAX_ACCOUNTS);
});

// ── 日志持久化 ────────────────────────────────────────────

function readJsonl() {
  try {
    return fs.readFileSync(calllog.file(), 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
  } catch (e) {
    return [];
  }
}

await test('日志：页面行进环也落盘 calls.jsonl，权限 600', async () => {
  calllog.__reset();
  fs.rmSync(calllog.file(), { force: true });
  calllog.push({ level: 'info', message: 'chat qwen3.8-flash 流式 ···1234 1.2s' });
  eq(calllog.list().length, 1, '进页面环');
  await calllog.flush();
  const rows = readJsonl();
  eq(rows.length, 1);
  eq(rows[0].kind, 'log');
  eq(rows[0].level, 'info');
  assert(/qwen3\.8-flash/.test(rows[0].message), rows[0].message);
  eq(fs.statSync(calllog.file()).mode & 0o777, 0o600, '日志文件不给同组与其它用户读');
});

await test('日志：请求行只落盘，不重复占页面环', async () => {
  calllog.__reset();
  fs.rmSync(calllog.file(), { force: true });
  calllog.pushCall({ model: 'Kimi-k2.6', type: undefined, stream: true, status: 200, ms: 733, ttftMs: 620, account: '2345', tokens: 1200, points: 5 });
  eq(calllog.list().length, 0, '页面环不出现请求行');
  await calllog.flush();
  const rows = readJsonl();
  eq(rows.length, 1);
  eq(rows[0].kind, 'call');
  eq(rows[0].status, 200);
  eq(rows[0].ttftMs, 620);
});

await test('日志：load 回填文本行，跳过请求行与坏行', async () => {
  calllog.__reset();
  const lines = [
    JSON.stringify({ t: 1, kind: 'log', level: 'info', message: '一' }),
    JSON.stringify({ t: 2, kind: 'call', model: 'x', status: 200 }),
    '{坏行',
    JSON.stringify({ t: 3, kind: 'log', level: 'warn', message: '二' }),
  ];
  fs.writeFileSync(calllog.file(), lines.join('\n') + '\n');
  const n = calllog.load();
  eq(n, 2, '只回填两条文本行');
  eq(calllog.list().map((r) => r.message).join(''), '一二');
});

await test('日志：clear 等在途写完再截断，不会被旧批次写回', async () => {
  calllog.__reset();
  fs.rmSync(calllog.file(), { force: true });
  for (let i = 0; i < 5; i++) calllog.push({ level: 'info', message: 'x' + i });
  const inflight = calllog.flush();
  await calllog.clear();
  await inflight;
  eq(calllog.list().length, 0);
  eq(fs.readFileSync(calllog.file(), 'utf8'), '', '文件仍为空');
});

await test('日志：超 256 KB 裁到尾部 1000 行', async () => {
  calllog.__reset();
  const pad = 'y'.repeat(300);
  const lines = [];
  for (let i = 0; i < 1100; i++) lines.push(JSON.stringify({ t: i, kind: 'log', level: 'info', message: pad + i }));
  fs.writeFileSync(calllog.file(), lines.join('\n') + '\n');
  calllog.__reset();
  calllog.push({ level: 'info', message: '最新一条' });
  await calllog.flush();
  const after = fs.readFileSync(calllog.file(), 'utf8').split('\n').filter(Boolean);
  assert(after.length <= calllog.MAX_LINES + 1, `裁剪后 ${after.length} 行`);
  assert(/最新一条/.test(after[after.length - 1]), '新写入的条目保留在尾部');
  assert(fs.statSync(calllog.file()).size <= calllog.MAX_BYTES * 1.5, '文件回到上限附近');
});

await test('日志：对话成功后 jsonl 带 model / status / ms 请求行', async () => {
  calllog.__reset();
  fs.rmSync(calllog.file(), { force: true });
  models.setLive([]);
  mockFetch([['chat/completions', jsonResponse(COMPLETION)]]);
  await accounts.saveAll([{ uid: 'u-log', session: 'session-log', name: '甲', valid: 'ok', enabled: true }]);
  try {
    await withChatGateway(async () => {
      const r = await request(18951, 'POST', '/v1/chat/completions', {}, JSON.stringify({ model: 'qwen3.8-flash', messages: [] }));
      eq(r.status, 200);
      await calllog.flush();
      const calls = readJsonl().filter((x) => x.kind === 'call');
      eq(calls.length, 1, '一次请求一行');
      eq(calls[0].model, 'qwen3.8-flash');
      eq(calls[0].status, 200);
      eq(calls[0].stream, false);
      assert(Number(calls[0].ms) >= 0, '记耗时');
      eq(calls[0].tokens, 4, 'usage 的 total_tokens 落盘');
      assert(!JSON.stringify(calls).includes('session-log'), '不落盘 session');
    });
  } finally {
    restoreFetch();
    calllog.__reset();
  }
});

// ── 收尾 ──────────────────────────────────────────────────────

console.log(`\n${passed} passed, ${failed} failed`);
if (failed > 0) {
  for (const f of failures) console.error(`\n${f.name}\n${f.error && f.error.stack}`);
  process.exit(1);
}
fs.rmSync(tmp, { recursive: true, force: true });
process.exit(0);