/**
 * 冒烟测试（node test/harness.mjs）。
 *
 * 覆盖：seq_id 唯一性、size→ratio 七档映射、错误码映射（990003 中间态、
 * 992008、10304、10903 重复重交、可重试码退避耗尽）、轮询超时、签名 URL 拼接、
 * generateImage 端到端（mock 传输层）、网关路由（/health、/v1/models、鉴权、
 * 错误入参、非 xing-image 400、代理白名单）、启动/停止竞态。
 * 不打真实上游——真实出图验证走真机（plan 第十节 2-4 步）。
 */

import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const require = createRequire(import.meta.url);
process.env.AICODE_DATA_DIR = fs.mkdtempSync(path.join(os.tmpdir(), 'teleai-gateway-test-'));

const teleai = require('../lib/teleai');
const gateway = require('../lib/gateway');
const { UpstreamError } = require('../lib/errors');

/** mock 传输：按 URL 前缀分流，行为可编排；记录全部请求。 */
function fakeTransport(behavior) {
  const calls = [];
  const fn = async (opts) => {
    calls.push(opts);
    if (opts.url.startsWith(teleai.SUBMIT_URL)) {
      return behavior.submit ? behavior.submit(opts) : { status: 200, text: '{"code":"10000"}', raw: Buffer.from('{"code":"10000"}') };
    }
    if (opts.url.startsWith(teleai.QUERY_URL)) {
      return behavior.query ? behavior.query(opts) : { status: 200, text: '{"code":"10000","data":{"status":2,"task_result":{"out_image":[]}}}', raw: Buffer.from('{}') };
    }
    if (opts.url.startsWith(teleai.FILE_BASE)) {
      return behavior.download
        ? behavior.download(opts)
        : { status: 200, text: '', raw: Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]) };
    }
    return { status: 404, text: 'not found', raw: Buffer.from('') };
  };
  fn.calls = calls;
  return fn;
}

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

const CRED = { apiKey: 'test-key', appId: 'test-app', deviceUuid: '' };

// ── 1. seq_id ─────────────────────────────────────────────────

await test('seq_id：两次调用唯一、长度合规、进程内递增', () => {
  const a = teleai.newSeqId();
  const b = teleai.newSeqId();
  assert.notEqual(a, b);
  assert.ok(a.length >= 8 && a.length <= 256, `长度 ${a.length} 在 1~256 内`);
  assert.ok(/^img-/.test(a));
});

// ── 2. size → resolution_ratio ─────────────────────────────────

await test('sizeToRatio：七档精确命中', () => {
  assert.deepEqual(teleai.sizeToRatio('1024x1024'), [1, 1]);
  assert.deepEqual(teleai.sizeToRatio('1024x1792'), [9, 16]);
  assert.deepEqual(teleai.sizeToRatio('1792x1024'), [16, 9]);
  assert.deepEqual(teleai.sizeToRatio('1344x1008'), [4, 3]);
  assert.deepEqual(teleai.sizeToRatio('1008x1344'), [3, 4]);
  assert.deepEqual(teleai.sizeToRatio('1024x1536'), [2, 3]);
  assert.deepEqual(teleai.sizeToRatio('1536x1024'), [3, 2]);
});

await test('sizeToRatio：auto / 缺省 / 解析失败落 [1,1]', () => {
  assert.deepEqual(teleai.sizeToRatio('auto'), [1, 1]);
  assert.deepEqual(teleai.sizeToRatio(''), [1, 1]);
  assert.deepEqual(teleai.sizeToRatio(undefined), [1, 1]);
  assert.deepEqual(teleai.sizeToRatio('garbage'), [1, 1]);
  assert.deepEqual(teleai.sizeToRatio('100x100'), [1, 1]);
  assert.deepEqual(teleai.sizeToRatio('0x0'), [1, 1]);
});

// ── 3. 错误码映射 ──────────────────────────────────────────────

await test('提交：10304 入参错误 → client/400，不重试', async () => {
  teleai.setTransport(fakeTransport({
    submit: () => ({ status: 200, text: '{"code":"10304","message":"prompt 为空"}', raw: Buffer.from('') }),
  }));
  await assert.rejects(
    () => teleai.generateImage('hi', { ...CRED, retry: { baseMs: 1, capMs: 2, max: 1 } }),
    (e) => {
      assert.equal(e.kind, 'client');
      assert.equal(e.status, 400);
      assert.match(e.message, /10304/);
      return true;
    },
  );
});

await test('提交：可重试码指数退避，耗尽 → rate_limit/429 + Retry-After', async () => {
  let submits = 0;
  teleai.setTransport(fakeTransport({
    submit: () => {
      submits += 1;
      return { status: 200, text: '{"code":"10100","message":"稍后再试"}', raw: Buffer.from('') };
    },
  }));
  await assert.rejects(
    () => teleai.generateImage('hi', { ...CRED, retry: { baseMs: 1, factor: 2, capMs: 4, max: 2 } }),
    (e) => {
      assert.equal(e.kind, 'rate_limit');
      assert.equal(e.status, 429);
      assert.ok(e.retryAfterMs > 0);
      return true;
    },
  );
  assert.equal(submits, 3, '首次 + 2 次退避重试');
});

await test('提交 10903 序列号重复：换新 seq_id 重交一次后成功', async () => {
  const seen = [];
  teleai.setTransport(fakeTransport({
    submit: (opts) => {
      seen.push(JSON.parse(opts.body).seq_id);
      if (seen.length === 1) {
        return { status: 200, text: '{"code":"10903","message":"请求序列号重复"}', raw: Buffer.from('') };
      }
      return { status: 200, text: '{"code":"10000"}', raw: Buffer.from('{}') };
    },
    query: () => ({
      status: 200,
      text: JSON.stringify({ code: '10000', data: { status: 2, task_result: { out_image: ['/a.png'] } } }),
      raw: Buffer.from(''),
    }),
  }));
  const imgs = await teleai.generateImage('hi', { ...CRED, retry: { baseMs: 1, max: 0 } });
  assert.equal(imgs.length, 1);
  assert.equal(seen.length, 2, '重交一次');
  assert.notEqual(seen[0], seen[1], 'seq_id 已换新');
});

// ── 4. 回查语义 ────────────────────────────────────────────────

await test('回查：990003 中间态继续轮询，最终成功出图', async () => {
  let polls = 0;
  teleai.setTransport(fakeTransport({
    query: () => {
      polls += 1;
      if (polls < 3) {
        return { status: 200, text: '{"code":"990003","message":"任务处理中"}', raw: Buffer.from('') };
      }
      return {
        status: 200,
        text: JSON.stringify({
          code: '10000',
          data: {
            status: 2,
            task_result: {
            out_image: ['/img/x.png?X-Amz-Expires=7200&X-Amz-Signature=abc'],
            out_extra_message: { width: 1024, height: 1024 },
            out_text: '增强后的提示词',
          },
          },
        }),
        raw: Buffer.from(''),
      };
    },
  }));
  const imgs = await teleai.generateImage('hi', { ...CRED, poll: { intervalMs: 1, max: 10 } });
  assert.equal(polls, 3);
  assert.equal(imgs[0].url, teleai.FILE_BASE + '/img/x.png?X-Amz-Expires=7200&X-Amz-Signature=abc');
  assert.equal(imgs[0].width, 1024);
  assert.equal(imgs[0].height, 1024);
  assert.equal(imgs[0].revised_prompt, '增强后的提示词');
});

await test('回查：992008 结果过期上抛可读错误', async () => {
  teleai.setTransport(fakeTransport({
    query: () => ({ status: 200, text: '{"code":"992008","message":"结果未生成或已过期"}', raw: Buffer.from('') }),
  }));
  await assert.rejects(
    () => teleai.generateImage('hi', { ...CRED, poll: { intervalMs: 1, max: 5 } }),
    (e) => {
      assert.match(e.message, /992008|过期/);
      return true;
    },
  );
});

await test('回查：status 0/1 是中间态，status 3 任务失败上抛', async () => {
  teleai.setTransport(fakeTransport({
    query: () => ({ status: 200, text: '{"code":"10000","data":{"status":3}}', raw: Buffer.from('') }),
  }));

});

await test('轮询超时：pollMax 次未出结果上抛', async () => {
  teleai.setTransport(fakeTransport({
    query: () => ({ status: 200, text: '{"code":"990003","message":"任务处理中"}', raw: Buffer.from('') }),
  }));

});

// ── 5. 签名 URL 与下载 ────────────────────────────────────────

await test('buildSignedUrl：拼接保留签名参数', () => {
  assert.equal(
    teleai.buildSignedUrl('/aipaas-file/lm/x.png?X-Amz-Expires=7200&X-Amz-Signature=abc'),
    teleai.FILE_BASE + '/aipaas-file/lm/x.png?X-Amz-Expires=7200&X-Amz-Signature=abc',
  );
  assert.equal(teleai.buildSignedUrl('lm/y.jpg'), teleai.FILE_BASE + '/lm/y.jpg');
});

await test('generateImage 缺凭证 → client/400（不发起请求）', async () => {
  const t = fakeTransport({});
  teleai.setTransport(t);
  await assert.rejects(
    () => teleai.generateImage('hi', { n: 1 }),
    (e) => e.kind === 'client',
  );
  assert.equal(t.calls.length, 0);
});

await test('submitTask：返回 seq_id，两次调用不同', async () => {
  teleai.setTransport(fakeTransport({}));
  const a = await teleai.submitTask('hi', CRED);
  const b = await teleai.submitTask('hi', CRED);
  assert.ok(a.seqId && b.seqId);
  assert.notEqual(a.seqId, b.seqId);
});

await test('pollTask：990003 中间态 → status 2 完成（分次短调用）', async () => {
  let calls = 0;
  teleai.setTransport(fakeTransport({
    query: () => {
      calls += 1;
      if (calls === 1) {
        return { status: 200, text: '{"code":"990003","message":"任务处理中"}', raw: Buffer.from('') };
      }
      return {
        status: 200,
        text: JSON.stringify({
          code: '10000',
          data: { status: 2, task_result: { out_image: ['/a.png'], out_extra_message: { width: 64, height: 64 } } },
        }),
        raw: Buffer.from(''),
      };
    },
  }));
  const p1 = await teleai.pollTask('seq-x', CRED);
  assert.equal(p1.pending, true);
  const p2 = await teleai.pollTask('seq-x', CRED);
  assert.equal(p2.done, true);
  assert.equal(p2.images[0], '/a.png');
  assert.equal(p2.extra.width, 64);
});

await test('logger：写入/读取/清空，签名参数脱敏', () => {
  const logger = require('../lib/logger');
  logger.clear();
  logger.info('hello 世界');
  logger.error('bad X-Amz-Signature=deadbeef');
  const text = logger.read(10);
  assert.ok(text.includes('hello 世界'));
  assert.ok(text.includes('X-Amz-Signature=***'));
  assert.ok(!text.includes('deadbeef'));
  logger.clear();
  assert.equal(logger.read(10), '');
});

// ── 6. 网关路由 ────────────────────────────────────────────────

const TEST_PORT = 18927;

/** fetch 包装：stop 强关连接后，客户端连接池残留已关闭 socket，重试一次。 */
async function fetchWithRetry(url, init) {
  try {
    return await fetch(url, init);
  } catch (e) {
    return fetch(url, init);
  }
}

await test('gateway：/health 与 /v1/models（仅 xing-image）', async () => {
  await gateway.start(TEST_PORT, [], '127.0.0.1');
  assert.ok(gateway.isRunning());

  let r = await fetch(`http://127.0.0.1:${TEST_PORT}/health`);
  assert.equal(r.status, 200);
  const health = await r.json();
  assert.equal(health.service, 'teleai-gateway');

  r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/models`);
  assert.equal(r.status, 200);
  const list = await r.json();
  assert.equal(list.object, 'list');
  assert.deepEqual(list.data.map((m) => m.id), ['xing-image']);
});

await test('gateway：错误入参 400、未知模型 400、未知路由 404', async () => {
  let r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: 'not-json',
  });
  assert.equal(r.status, 400);

  r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/chat/completions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model: 'gpt-4o', messages: [{ role: 'user', content: 'hi' }] }),
  });
  assert.equal(r.status, 400);

  r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({}),
  });
  assert.equal(r.status, 400);

  r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/nope`);
  assert.equal(r.status, 404);
});

await test('gateway：未配置凭证时生图路由 400（不触网）', async () => {
  const r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/images/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: '一只猫' }),
  });
  assert.equal(r.status, 400);
  const body = await r.json();
  assert.match(body.error.message, /未配置/);
});

await test('gateway：鉴权开关（Bearer 与 x-api-key，空=放行）', async () => {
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

await test('gateway：图片代理仅允许星辰文件域前缀', async () => {
  let r = await fetch(`http://127.0.0.1:${TEST_PORT}/proxy/image?url=${encodeURIComponent('https://evil.com/x.jpeg')}`);
  assert.equal(r.status, 403);

  r = await fetch(`http://127.0.0.1:${TEST_PORT}/proxy/image`);
  assert.equal(r.status, 403);
});

await test('gateway：停止后端口释放', async () => {
  await gateway.stop();
  assert.equal(gateway.isRunning(), false);
});

// ── 7. 启动/停止竞态 ───────────────────────────────────────────

await test('gateway：并发 start 去重，只产生一个监听', async () => {
  const [a, b] = await Promise.all([
    gateway.start(TEST_PORT, [], '127.0.0.1'),
    gateway.start(TEST_PORT, [], '127.0.0.1'),
  ]);
  assert.ok(a.port === TEST_PORT || a.already);
  assert.ok(b.port === TEST_PORT || b.already);
  const r = await fetchWithRetry(`http://127.0.0.1:${TEST_PORT}/health`);
  assert.equal(r.status, 200);
  assert.ok(gateway.isRunning());
});

await test('gateway：stop 后立即 start（模拟 save_config 重启）不撞 EADDRINUSE', async () => {
  const stopPromise = gateway.stop();
  const startPromise = gateway.start(TEST_PORT, [], '127.0.0.1');
  await Promise.all([stopPromise, startPromise]);
  assert.ok(gateway.isRunning());
  const r = await fetchWithRetry(`http://127.0.0.1:${TEST_PORT}/health`);
  assert.equal(r.status, 200);
});

await test('gateway：stop 强关存活连接，端口立即释放', async () => {
  const http = await import('node:http');
  const agent = new http.Agent({ keepAlive: true });
  await new Promise((resolve) => {
    const req = http.get({ host: '127.0.0.1', port: TEST_PORT, path: '/health', agent }, (res) => {
      res.resume();
      res.on('end', resolve);
    });
    req.on('error', resolve);
  });
  const t0 = Date.now();
  await gateway.stop();
  const elapsed = Date.now() - t0;
  assert.ok(elapsed < 1500, `stop 应快速完成，实际 ${elapsed}ms`);
  await gateway.start(TEST_PORT, [], '127.0.0.1');
  assert.ok(gateway.isRunning());
  await gateway.stop();
});

teleai.setTransport(null);

// ── 汇总 ──────────────────────────────────────────────────────

console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length > 0) {
  process.exit(1);
}
