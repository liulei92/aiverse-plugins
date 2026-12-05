/**
 * 解析分发层单测：平台强制与 auto 的区别（auto 曾被当成强制平台，自动模式必报不一致）。
 * 跑法：node --test test/resolve.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { resolve } = require('../lib/resolve.js');

function makeCtx() {
  return {
    http: {
      request: async () => ({ status: 200, headers: {}, body: '{"status_code":0,"aweme_detail":null}' }),
      follow: async () => ({ status: 200, url: 'https://www.iesdouyin.com/share/video/7712700487874785482/', headers: {}, body: '' })
    },
    host: { call: async () => ({ value: '' }) }
  };
}

test('auto 不参与强制校验，会真的走到平台解析', async () => {
  await assert.rejects(
    resolve('https://v.douyin.com/XMjD-7WExwk/', { platform: 'auto' }, makeCtx()),
    (error) => error.code === 'PARSE_FAILED'
  );
});

test('不传 platform 与传 auto 行为一致', async () => {
  await assert.rejects(
    resolve('https://v.douyin.com/XMjD-7WExwk/', {}, makeCtx()),
    (error) => error.code === 'PARSE_FAILED'
  );
});

test('强制平台与链接不一致时报 LINK_UNSUPPORTED', async () => {
  await assert.rejects(
    resolve('https://v.douyin.com/XMjD-7WExwk/', { platform: 'bilibili' }, makeCtx()),
    (error) => error.code === 'LINK_UNSUPPORTED'
  );
});

test('强制平台与链接一致时正常放行', async () => {
  await assert.rejects(
    resolve('https://v.douyin.com/XMjD-7WExwk/', { platform: 'douyin' }, makeCtx()),
    (error) => error.code === 'PARSE_FAILED'
  );
});

test('文案里没有链接时报 LINK_UNSUPPORTED', async () => {
  await assert.rejects(
    resolve('这里没有链接', { platform: 'auto' }, makeCtx()),
    (error) => error.code === 'LINK_UNSUPPORTED'
  );
});

test('认不出的域名报 LINK_UNSUPPORTED', async () => {
  await assert.rejects(
    resolve('https://example.com/a', {}, makeCtx()),
    (error) => error.code === 'LINK_UNSUPPORTED'
  );
});

test('非 B 站链接传 page 会被标注忽略', async () => {
  const result = await resolve('https://v.douyin.com/XMjD-7WExwk/', { page: 2 }, makeCtx()).catch((error) => error);
  // 抖音假响应会 PARSE_FAILED，但 degraded 已在抛错前生成；这里验证不因 page 提前报错
  assert.equal(result.code, 'PARSE_FAILED');
});