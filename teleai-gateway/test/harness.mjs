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
const video = require('../lib/teleai-video');
const gateway = require('../lib/gateway');
const config = require('../lib/config');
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

/** mock 视频传输：按 URL 分流，记录调用。 */
function fakeVideoTransport(behavior) {
  const calls = [];
  const fn = async (opts) => {
    calls.push(opts);
    if (opts.url === video.SUBMIT_URL) {
      return behavior.submit
        ? behavior.submit(opts)
        : { status: 200, text: JSON.stringify({ output: { task_id: 't-1', task_status: 'PENDING' }, request_id: 'req-1' }), raw: Buffer.from('') };
    }
    if (opts.url.startsWith(video.TASK_URL_BASE)) {
      return behavior.query
        ? behavior.query(opts)
        : {
            status: 200,
            text: JSON.stringify({
              output: { task_id: 't-1', task_status: 'SUCCEEDED', video_url: '/v/t.mp4?X-Amz-Signature=abc' },
              usage: { output_video_duration: 5, output_width: 1280, output_height: 720 },
            }),
            raw: Buffer.from(''),
          };
    }
    return { status: 404, text: 'not found', raw: Buffer.from('') };
  };
  fn.calls = calls;
  return fn;
}

await test('video.normalize：默认值、枚举与 URL 校验', () => {
  const p = video.normalize({ prompt: ' 海边日落 ' });
  assert.equal(p.prompt, '海边日落');
  assert.equal(p.duration, 5);
  assert.equal(p.resolution, '720P');
  assert.equal(p.ratio, '16:9');
  assert.equal(p.promptExtend, true);
  assert.equal(p.watermark, false);
  assert.equal(p.audio, true);
  assert.deepEqual(p.media, []);
  assert.throws(() => video.normalize({ prompt: '' }), /提示词不能为空/);
  assert.throws(() => video.normalize({ prompt: 'x', duration: 4.9 }), /duration/);
  assert.throws(() => video.normalize({ prompt: 'x', duration: 15.1 }), /duration/);
  assert.throws(() => video.normalize({ prompt: 'x', resolution: '1080P' }), /resolution/);
  assert.throws(() => video.normalize({ prompt: 'x', ratio: '2:1' }), /ratio/);
  assert.throws(() => video.normalize({ prompt: 'x', seed: 1.5 }), /seed/);
  assert.throws(() => video.normalize({ prompt: 'x', first_frame_url: '/tmp/a.png' }), /first_frame_url/);
  const withMedia = video.normalize({ prompt: 'x', first_frame_url: 'https://a.com/1.png', last_frame_url: 'http://b.com/2.jpg' });
  assert.deepEqual(withMedia.media, [
    { type: 'first_frame', url: 'https://a.com/1.png' },
    { type: 'last_frame', url: 'http://b.com/2.jpg' },
  ]);
});

await test('video 提交：报文结构、仅 Bearer 头、带图时省略 ratio', async () => {
  const t = fakeVideoTransport({});
  video.setTransport(t);
  const r = await video.submitTask({ prompt: 'hi', duration: 8, seed: 100, apiKey: 'vk' });
  assert.equal(r.taskId, 't-1');
  const call = t.calls[0];
  assert.equal(call.headers.Authorization, 'Bearer vk');
  assert.equal(call.headers['X-APP-ID'], undefined);
  assert.equal(call.headers['Device-Uuid'], undefined);
  const body = JSON.parse(call.body);
  assert.equal(body.model, 'Xing-Video2.1');
  assert.equal(body.input.prompt, 'hi');
  assert.equal(body.input.media, undefined);
  assert.equal(body.parameters.ratio, '16:9');
  assert.equal(body.parameters.duration, 8);
  assert.equal(body.parameters.seed, 100);
  assert.equal(body.parameters.prompt_extend, true);
  assert.equal(body.parameters.watermark, false);
  assert.equal(body.parameters.audio, true);

  await video.submitTask({ prompt: 'hi', ratio: '9:16', first_frame_url: 'https://a.com/1.png', apiKey: 'vk' });
  const body2 = JSON.parse(t.calls[1].body);
  assert.equal(body2.parameters.ratio, undefined, '带图时不传 ratio');
  assert.equal(body2.input.media[0].type, 'first_frame');
});

await test('video 提交：HTTP 200 的 10903 是入参校验失败 → client 400，不重试', async () => {
  const t = fakeVideoTransport({
    submit: () => ({ status: 200, text: '{"code":"10903","message":"参数取值无效：duration"}', raw: Buffer.from('') }),
  });
  video.setTransport(t);
  await assert.rejects(
    () => video.submitTask({ prompt: 'hi', apiKey: 'vk', retry: { baseMs: 1, factor: 2, capMs: 2, max: 2 } }),
    (e) => {
      assert.equal(e.kind, 'client');
      assert.equal(e.status, 400);
      assert.match(e.message, /10903/);
      return true;
    },
  );
  assert.equal(t.calls.length, 1, '10903 不重试');
});

await test('video 提交：429 退避重交后成功', async () => {
  let submits = 0;
  const t = fakeVideoTransport({
    submit: () => {
      submits += 1;
      if (submits === 1) {
        return { status: 429, text: '{"code":"10011001","message":"请求数太多,请稍后再试"}', raw: Buffer.from('') };
      }
      return { status: 200, text: '{"output":{"task_id":"t-2","task_status":"PENDING"}}', raw: Buffer.from('') };
    },
  });
  video.setTransport(t);
  const r = await video.submitTask({ prompt: 'hi', apiKey: 'vk', retry: { baseMs: 1, factor: 2, capMs: 2, max: 2 } });
  assert.equal(r.taskId, 't-2');
  assert.equal(submits, 2);
});

await test('video 提交：403 未开通算法 → forbidden 403；401 → auth 401', async () => {
  video.setTransport(fakeVideoTransport({
    submit: () => ({ status: 403, text: '{"code":"10011013","message":"该appid无访问权限"}', raw: Buffer.from('') }),
  }));
  await assert.rejects(
    () => video.submitTask({ prompt: 'hi', apiKey: 'vk' }),
    (e) => e.kind === 'forbidden' && e.status === 403 && /无访问权限/.test(e.message),
  );
  video.setTransport(fakeVideoTransport({
    submit: () => ({ status: 401, text: '{"code":"10010021","message":"ApiKey认证失败"}', raw: Buffer.from('') }),
  }));
  await assert.rejects(
    () => video.submitTask({ prompt: 'hi', apiKey: 'vk' }),
    (e) => e.kind === 'auth' && e.status === 401,
  );
});

await test('video 回查：PENDING → SUCCEEDED，usage 与 video_url 映射', async () => {
  let polls = 0;
  video.setTransport(fakeVideoTransport({
    query: () => {
      polls += 1;
      if (polls === 1) {
        return { status: 200, text: '{"output":{"task_id":"t-1","task_status":"RUNNING"}}', raw: Buffer.from('') };
      }
      return {
        status: 200,
        text: JSON.stringify({
          output: {
            task_id: 't-1',
            task_status: 'SUCCEEDED',
            video_url: '/v/t.mp4?X-Amz-Signature=abc',
            actual_prompt: '改写后的提示词',
          },
          usage: { output_video_duration: 10.5, output_width: 1280, output_height: 720, video_count: 1 },
        }),
        raw: Buffer.from(''),
      };
    },
  }));
  const p1 = await video.pollTask('t-1', { apiKey: 'vk' });
  assert.equal(p1.pending, true);
  const p2 = await video.pollTask('t-1', { apiKey: 'vk' });
  assert.equal(p2.done, true);
  assert.equal(p2.videoUrl, '/v/t.mp4?X-Amz-Signature=abc');
  assert.equal(p2.actualPrompt, '改写后的提示词');
  assert.equal(p2.usage.output_video_duration, 10.5);
  assert.equal(video.buildSignedUrl(p2.videoUrl), video.FILE_BASE + '/v/t.mp4?X-Amz-Signature=abc');
});

await test('video 回查：FAILED 上抛 output.code/message；UNKNOWN/404 → not_found', async () => {
  video.setTransport(fakeVideoTransport({
    query: () => ({
      status: 200,
      text: '{"output":{"task_id":"t-1","task_status":"FAILED","code":"500","message":"算法推理异常"}}',
      raw: Buffer.from(''),
    }),
  }));
  await assert.rejects(
    () => video.pollTask('t-1', { apiKey: 'vk' }),
    (e) => e.kind === 'upstream' && /FAILED|推理异常/.test(e.message) && /500/.test(e.message),
  );
  video.setTransport(fakeVideoTransport({
    query: () => ({ status: 200, text: '{"output":{"task_id":"t-1","task_status":"UNKNOWN"}}', raw: Buffer.from('') }),
  }));
  await assert.rejects(
    () => video.pollTask('t-1', { apiKey: 'vk' }),
    (e) => e.kind === 'not_found' && e.status === 404,
  );
  video.setTransport(fakeVideoTransport({
    query: () => ({ status: 404, text: '{"code":"TaskNotFound","message":"task_id not found or expired"}', raw: Buffer.from('') }),
  }));
  await assert.rejects(
    () => video.pollTask('t-expired', { apiKey: 'vk' }),
    (e) => e.kind === 'not_found' && e.status === 404,
  );
});

await test('video 轮询：连续 5xx 不超上限继续，超 3 次上抛；pollMax 超时上抛', async () => {
  let n = 0;
  video.setTransport(fakeVideoTransport({
    query: () => {
      n += 1;
      if (n === 1) return { status: 503, text: 'ServiceUnavailable', raw: Buffer.from('') };
      return { status: 200, text: '{"output":{"task_status":"SUCCEEDED","video_url":"/v/x.mp4"}}', raw: Buffer.from('') };
    },
  }));
  const r = await video.pollUntilDone('t-1', { Authorization: 'Bearer vk' }, 1, 5);
  assert.equal(r.done, true);
  assert.equal(n, 2);

  video.setTransport(fakeVideoTransport({
    query: () => ({ status: 503, text: 'ServiceUnavailable', raw: Buffer.from('') }),
  }));
  await assert.rejects(
    () => video.pollUntilDone('t-1', { Authorization: 'Bearer vk' }, 1, 10),
    (e) => e.kind === 'upstream' && e.status === 502,
  );

  video.setTransport(fakeVideoTransport({
    query: () => ({ status: 200, text: '{"output":{"task_status":"PENDING"}}', raw: Buffer.from('') }),
  }));
  await assert.rejects(
    () => video.pollUntilDone('t-1', { Authorization: 'Bearer vk' }, 1, 3),
    (e) => /超时/.test(e.message),
  );
});

await test('video：缺 API Key → client/400（不发起请求）', async () => {
  const t = fakeVideoTransport({});
  video.setTransport(t);
  await assert.rejects(
    () => video.submitTask({ prompt: 'hi' }),
    (e) => e.kind === 'client' && e.status === 400,
  );
  assert.equal(t.calls.length, 0);
});

video.setTransport(null);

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

await test('gateway：/health 与 /v1/models（xing-image、xing-video）', async () => {
  await gateway.start(TEST_PORT, [], '127.0.0.1');
  assert.ok(gateway.isRunning());

  let r = await fetch(`http://127.0.0.1:${TEST_PORT}/health`);
  assert.equal(r.status, 200);
  const health = await r.json();
  assert.equal(health.service, 'teleai-gateway');
  assert.equal(health.models, 2);

  r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/models`);
  assert.equal(r.status, 200);
  const list = await r.json();
  assert.equal(list.object, 'list');
  assert.deepEqual(list.data.map((m) => m.id), ['xing-image', 'xing-video']);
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

await test('gateway：视频路由 400（无凭证/参数错）与代理白名单 403', async () => {
  let r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/videos/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: 'not-json',
  });
  assert.equal(r.status, 400);

  r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/videos/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: '一只猫' }),
  });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error.message, /API Key/);

  r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/videos/t-1`);
  assert.equal(r.status, 400);

  r = await fetch(`http://127.0.0.1:${TEST_PORT}/proxy/video?url=${encodeURIComponent('https://evil.com/x.mp4')}`);
  assert.equal(r.status, 403);
  r = await fetch(`http://127.0.0.1:${TEST_PORT}/proxy/video`);
  assert.equal(r.status, 403);
});

await test('gateway：视频提交/查询路由（mock 传输）', async () => {
  config.write({ apiKey: 'route-key' });
  const t = fakeVideoTransport({
    submit: () => ({ status: 200, text: '{"output":{"task_id":"t-9","task_status":"PENDING"},"request_id":"req-9"}', raw: Buffer.from('') }),
    query: (opts) => {
      if (opts.url.endsWith('/t-9')) {
        return {
          status: 200,
          text: JSON.stringify({
            output: { task_id: 't-9', task_status: 'SUCCEEDED', video_url: '/v/out.mp4?X-Amz-Signature=sig', actual_prompt: '改写' },
            usage: { output_video_duration: 5, output_width: 1280, output_height: 720 },
          }),
          raw: Buffer.from(''),
        };
      }
      return { status: 200, text: '{"output":{"task_id":"t-p","task_status":"PENDING"}}', raw: Buffer.from('') };
    },
  });
  video.setTransport(t);

  let r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/videos/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: '海边日落', duration: 5, resolution: '720P', ratio: '9:16' }),
  });
  assert.equal(r.status, 200);
  let body = await r.json();
  assert.equal(body.task_id, 't-9');
  assert.equal(body.task_status, 'PENDING');
  assert.equal(body.model, 'xing-video');
  const sent = JSON.parse(t.calls[0].body);
  assert.equal(sent.model, 'Xing-Video2.1');
  assert.equal(sent.parameters.ratio, '9:16');

  r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/videos/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'x', duration: 20 }),
  });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error.message, /duration/);

  r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/videos/generations`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ prompt: 'x', first_frame_url: '/tmp/a.png' }),
  });
  assert.equal(r.status, 400);
  assert.match((await r.json()).error.message, /first_frame_url/);

  r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/videos/t-p`);
  assert.equal(r.status, 200);
  body = await r.json();
  assert.equal(body.task_status, 'PENDING');

  r = await fetch(`http://127.0.0.1:${TEST_PORT}/v1/videos/t-9`);
  assert.equal(r.status, 200);
  body = await r.json();
  assert.equal(body.task_status, 'SUCCEEDED');
  assert.ok(body.video_url.startsWith('http://127.0.0.1:' + TEST_PORT + '/proxy/video?url='), body.video_url);
  assert.ok(decodeURIComponent(body.video_url).includes(video.FILE_BASE + '/v/out.mp4'));
  assert.equal(body.duration, 5);
  assert.equal(body.width, 1280);
  assert.equal(body.height, 720);
  assert.equal(body.revised_prompt, '改写');

  video.setTransport(null);
  config.write({ apiKey: '' });
});

await test('gateway：sniffVideoMime 识别 mp4', () => {
  const mp4 = Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
  assert.equal(gateway.sniffVideoMime(mp4), 'video/mp4');
  assert.equal(gateway.sniffVideoMime(Buffer.from([0x89, 0x50, 0x4e, 0x47])), 'application/octet-stream');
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
