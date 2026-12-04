// 模拟宿主，走完整的 NDJSON JSON-RPC 往返，验证两个工具、提示条格式与通知兜底。
// 运行：node clip/test/harness.mjs（从仓库根或插件目录都能跑）
import { spawn } from 'node:child_process';
import { strict as assert } from 'node:assert';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const entry = join(dirname(fileURLToPath(import.meta.url)), '..', 'dist', 'main.js');
const proc = spawn(process.execPath, [entry], { stdio: ['pipe', 'pipe', 'inherit'] });

let buffer = '';
const waiters = [];
const hostCalls = [];
let clipboardText = '';
let tipFails = false;        // 模拟 host.tip 调用失败（宿主缺 UI / 异常）
let notifyFails = false;     // 模拟 host.notify 失败（无通知权限）
let secretFeedback = '';     // feedback.enabled 的值：'' 缺失（回退旧键）/'1' 开 / '0' 关
let secretLegacy = '';       // 旧键 notify.enabled 的值：'' 缺失（默认开）
const parseFails = [];

proc.stdout.on('data', (chunk) => {
  buffer += chunk.toString('utf8');
  let idx;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx);
    buffer = buffer.slice(idx + 1);
    if (!line.trim()) continue;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      parseFails.push(line);
      continue;
    }
    dispatch(msg);
  }
});

function dispatch(msg) {
  for (let i = 0; i < waiters.length; i++) {
    if (waiters[i].match(msg)) {
      const w = waiters.splice(i, 1)[0];
      w.resolve(msg);
      return;
    }
  }
  if (msg.method && msg.id !== undefined) {
    handleHostCall(msg);
    return;
  }
  throw new Error('unexpected message: ' + JSON.stringify(msg));
}

function handleHostCall(msg) {
  hostCalls.push(msg);
  const reply = (result) => send({ jsonrpc: '2.0', id: msg.id, result });
  const fail = (code, message) => send({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
  switch (msg.method) {
    case 'host.clipboard.write':
      clipboardText = String(msg.params.text);
      reply({ ok: true });
      break;
    case 'host.clipboard.read':
      reply({ text: clipboardText });
      break;
    case 'host.tip':
      if (tipFails) return fail('TIP_UNAVAILABLE', 'no tip UI');
      reply({ tipId: 'tip-test', queued: true });
      break;
    case 'host.notify':
      if (notifyFails) return fail('NOTIFICATION_PERMISSION_DENIED', 'no permission');
      reply({ ok: true });
      break;
    case 'host.secrets.get':
      reply({
        value: msg.params.key === 'feedback.enabled' ? secretFeedback : secretLegacy
      });
      break;
    default:
      reply({ ok: true });
  }
}

function send(obj) {
  proc.stdin.write(JSON.stringify(obj) + '\n');
}

function waitFor(match) {
  return new Promise((resolve) => waiters.push({ match, resolve }));
}

let rpcSeq = 0;
function invoke(handler, args) {
  const id = 'req-' + (++rpcSeq);
  const p = waitFor((m) => m.id === id);
  send({ jsonrpc: '2.0', id, method: 'tool.invoke', params: { handler, args } });
  return p;
}

const framesSince = (mark) => hostCalls.slice(mark);
const lastTip = () => {
  const tips = hostCalls.filter((m) => m.method === 'host.tip');
  return tips.length ? String(tips.at(-1).params.text) : null;
};

// ---------- 用例 ----------

// 1. copy 正常：只发提示条、不发通知
const longText = '你是小红书美妆文案专家，请根据以下产品信息写出三篇种草文案，每篇两百字，语气真诚不夸张，结尾带购买指引。';
clipboardText = '';
let mark = hostCalls.length;
const r1 = await invoke('tools.copy', { text: longText });
assert.equal(r1.result.chars, longText.length);
assert.match(r1.result.message, /^已写入剪贴板（\d+ 字符）$/);
assert.equal(clipboardText, longText);
let frames = framesSince(mark);
assert.ok(frames.some((m) => m.method === 'host.tip'), '应发提示条');
assert.ok(!frames.some((m) => m.method === 'host.notify'), '提示条成功后不应再发通知');
const tip1 = lastTip();
assert.ok(tip1.length <= 30, 'tip 超 30 字: ' + tip1.length + ' -> ' + tip1);
assert.ok(tip1.startsWith('已复制' + longText.length + '字｜开始'), tip1);
assert.ok(tip1.includes('…结束…'), tip1);

// 2. copy 超长文本 4090 字 → tip 仍 <=30
const huge = '一二三四五六七八九十'.repeat(409);
const r2 = await invoke('tools.copy', { text: huge });
const tip2 = lastTip();
assert.ok(tip2.length <= 30, tip2);
assert.equal(r2.result.chars, huge.length);

// 3. copy 短文本 → 提示条「复制完成」
const r3 = await invoke('tools.copy', { text: 'hi' });
assert.equal(r3.result.chars, 2);
assert.equal(lastTip(), '已复制2字｜复制完成');

// 4. copy 空文本 → 参数错误
const r4 = await invoke('tools.copy', { text: '   ' });
assert.equal(r4.error.code, 'PARAM_INVALID');

// 5. copy 超 1MB → TOO_LARGE（先判大小，不写剪贴板）
mark = hostCalls.length;
const r5 = await invoke('tools.copy', { text: 'x'.repeat(1024 * 1024 + 1) });
assert.equal(r5.error.code, 'TOO_LARGE');
assert.ok(!framesSince(mark).some((m) => m.method === 'host.clipboard.write'), 'TOO_LARGE 不应写剪贴板');

// 6. read 非空
clipboardText = '粘过来的一段素材';
const r6 = await invoke('tools.read', {});
assert.equal(r6.result.text, '粘过来的一段素材');

// 7. read 空
clipboardText = '';
const r7 = await invoke('tools.read', {});
assert.equal(r7.result.text, '');
assert.equal(r7.result.empty, true);
assert.ok(r7.result.message.includes('不在前台'), r7.result.message);

// 8. 未知 handler
const r8 = await invoke('tools.nope', {});
assert.equal(r8.error.code, 'HANDLER_NOT_FOUND');

// 9. 未知 method
const id9 = 'req-method';
const w9 = waitFor((m) => m.id === id9);
send({ jsonrpc: '2.0', id: id9, method: 'bogus.invoke', params: {} });
const r9 = await w9;
assert.equal(r9.error.code, 'METHOD_UNKNOWN');

// 10. 提示条失败 → 通知兜底，内容一致
tipFails = true;
mark = hostCalls.length;
const r10 = await invoke('tools.copy', { text: '提示条挂了走通知兜底' });
frames = framesSince(mark);
assert.equal(r10.result.chars, 10);
assert.ok(frames.some((m) => m.method === 'host.tip'), '仍应尝试提示条');
const notif10 = frames.filter((m) => m.method === 'host.notify');
assert.equal(notif10.length, 1, '提示条失败后应发通知');
assert.equal(notif10[0].params.title, '剪贴板助手');
assert.equal(String(notif10[0].params.body).length <= 30, true);
tipFails = false;

// 11. 开关关闭（feedback.enabled='0'）→ 提示条与通知都跳过
secretFeedback = '0';
mark = hostCalls.length;
const r11 = await invoke('tools.copy', { text: '开关关闭时不弹任何提示' });
frames = framesSince(mark);
assert.equal(r11.result.chars, 11);
assert.equal(clipboardText, '开关关闭时不弹任何提示');
assert.ok(!frames.some((m) => m.method === 'host.tip'), '开关关闭后不应弹提示条');
assert.ok(!frames.some((m) => m.method === 'host.notify'), '开关关闭后不应发通知');
secretFeedback = '';

// 12. 旧键兼容：feedback.enabled 缺失 + 旧键 '0' → 视为关闭
secretFeedback = '';
secretLegacy = '0';
mark = hostCalls.length;
const r12 = await invoke('tools.copy', { text: '旧键关闭也生效' });
assert.ok(!framesSince(mark).some((m) => m.method === 'host.tip'), '旧键关闭应沿用');
secretLegacy = '';

// 13. 提示条失败 + 通知也失败 → 复制仍成功
tipFails = true;
notifyFails = true;
const r13 = await invoke('tools.copy', { text: '双失败仍应复制成功' });
assert.equal(r13.result.chars, 9);
assert.equal(clipboardText, '双失败仍应复制成功');
tipFails = false;
notifyFails = false;

// 14. stdout 全部可解析
assert.deepEqual(parseFails, []);

// 输出实际提示条样本供人工核对
const samples = hostCalls.filter((m) => m.method === 'host.tip').map((m) => m.params.text);
console.log('提示条样本：');
for (const s of samples) console.log('  「' + s + '」 (' + s.length + ' 字)');

proc.stdin.end();
console.log('\n全部 ' + 14 + ' 组用例通过 ✓');
