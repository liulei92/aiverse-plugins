/**
 * 冷却单测：存储过期与解析入口的拦截/记录。
 * 跑法：node --test test/cooldown.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createCooldownStore } = require('../lib/cooldown.js');
const { resolve } = require('../lib/resolve.js');

const tmpDir = () => fs.mkdtempSync(path.join(os.tmpdir(), 'svp-cool-'));

test('记录后剩余秒数递增，到期自动清零', () => {
  let clock = 1_000_000;
  const store = createCooldownStore({ dataDir: tmpDir(), now: () => clock, durationMs: 60_000 });

  assert.equal(store.remaining('douyin'), 0);
  store.record('douyin');
  assert.equal(store.remaining('douyin'), 60);

  clock += 30_000;
  assert.equal(store.remaining('douyin'), 30);

  clock += 31_000;
  assert.equal(store.remaining('douyin'), 0);
  assert.deepEqual(store.snapshot(), {});
});

test('冷却状态跨实例保留', () => {
  const dir = tmpDir();
  let clock = 5_000;
  const first = createCooldownStore({ dataDir: dir, now: () => clock, durationMs: 60_000 });
  first.record('bilibili');

  const second = createCooldownStore({ dataDir: dir, now: () => clock, durationMs: 60_000 });
  assert.equal(second.remaining('bilibili'), 60);

  second.clear('bilibili');
  assert.equal(second.remaining('bilibili'), 0);
});

test('平台返回 429 时记冷却，并拦住后续请求', async () => {
  const store = createCooldownStore({ dataDir: tmpDir(), durationMs: 600_000 });
  let requests = 0;
  const ctx = {
    http: {
      request: async () => {
        requests += 1;
        return { status: 429, headers: {}, body: '' };
      },
      follow: async () => ({ status: 200, url: '', headers: {}, body: '' })
    },
    host: { call: async () => ({ value: '' }) },
    cooldowns: store
  };

  await assert.rejects(
    resolve('https://www.bilibili.com/video/BV1GJ411x7h7', {}, ctx),
    (error) => error.code === 'RATE_LIMITED'
  );
  assert.equal(requests, 1);
  assert.ok(store.remaining('bilibili') > 0, '应当记下冷却');

  // 冷却期内直接拒绝，不再发请求
  await assert.rejects(
    resolve('https://www.bilibili.com/video/BV1GJ411x7h7', {}, ctx),
    (error) => error.code === 'RATE_LIMITED' && /冷却中/.test(error.message)
  );
  assert.equal(requests, 1);
});

test('冷却只影响对应平台', async () => {
  const store = createCooldownStore({ dataDir: tmpDir(), durationMs: 600_000 });
  store.record('bilibili');
  let requests = 0;
  const ctx = {
    http: {
      request: async () => {
        requests += 1;
        return { status: 200, headers: {}, body: '{"status_code":0,"aweme_detail":null}' };
      },
      follow: async () => ({ status: 200, url: 'https://www.iesdouyin.com/share/video/7712700487874785482/', headers: {}, body: '' })
    },
    host: { call: async () => ({ value: '' }) },
    cooldowns: store
  };

  // 抖音没在冷却，会真的走到解析（详情为空 → PARSE_FAILED），说明请求发出去了
  await assert.rejects(
    resolve('https://v.douyin.com/XMjD-7WExwk/', {}, ctx),
    (error) => error.code === 'PARSE_FAILED'
  );
  assert.equal(requests, 1);
});