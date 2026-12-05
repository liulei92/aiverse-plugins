/**
 * 哔哩哔哩解析单测：用 test/fixtures/bilibili 下的真实接口样本，不碰网络。
 * 跑法：node --test test/bilibili.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { resolve } = require('../lib/platforms/bilibili.js');

const fixture = (name) =>
  JSON.parse(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'bilibili', name), 'utf8'));

function jsonResponse(payload) {
  return { status: 200, headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload), url: '' };
}

function makeCtx(reply, credential = '') {
  return {
    http: {
      request: async (url) => reply(url),
      follow: async () => ({ status: 200, url: 'https://www.bilibili.com/video/BV1GJ411x7h7?p=1', headers: {}, body: '' })
    },
    host: { call: async () => ({ value: credential }) }
  };
}

const view = fixture('view.json');
const playurl = fixture('playurl.json');

test('解析成功返回视频资源与请求头', async () => {
  const result = await resolve(
    { url: 'https://www.bilibili.com/video/BV1GJ411x7h7', page: undefined },
    makeCtx((url) => (url.includes('/playurl') ? jsonResponse(playurl) : jsonResponse(view)))
  );

  assert.equal(result.resource.platform, 'bilibili');
  assert.equal(result.resource.kind, 'video');
  assert.equal(result.resource.quality, 'compressed');
  assert.equal(result.resource.title, view.data.title);
  assert.equal(result.resource.author, view.data.owner.name);
  assert.equal(result.resource.cover.startsWith('https://'), true);
  assert.equal(result.resource.media.length, 1);

  const item = result.resource.media[0];
  assert.equal(item.role, 'video');
  assert.equal(item.mime, 'video/mp4');
  assert.equal(item.segment, 101);
  assert.equal(item.headers.Referer, 'https://www.bilibili.com');
  assert.match(item.headers['User-Agent'], /Mozilla\/5\.0/);
  assert.equal(item.url.startsWith('https://'), true);

  assert.equal(result.meta.duration, '3m33s');
  assert.equal(result.meta.parts, 1);
  assert.deepEqual(result.degraded, []);
});

test('配置了 SESSDATA 时带上 Cookie', async () => {
  let seenCookie = '';
  await resolve(
    { url: 'https://www.bilibili.com/video/BV1GJ411x7h7', page: undefined },
    {
      http: {
        request: async (url, options) => {
          if (url.includes('/view')) seenCookie = options.headers.Cookie || '';
          return url.includes('/playurl') ? jsonResponse(playurl) : jsonResponse(view);
        },
        follow: async () => ({ url: '' })
      },
      host: { call: async () => ({ value: 'sessdata-value' }) }
    }
  );
  assert.equal(seenCookie, 'SESSDATA=sessdata-value');
});

test('view 接口 code 非 0 报 PLATFORM_REJECTED', async () => {
  await assert.rejects(
    resolve({ url: 'https://www.bilibili.com/video/BV1GJ411x7h7' }, makeCtx(() => jsonResponse({ code: -404, message: '啥都木有' }))),
    (error) => error.code === 'PLATFORM_REJECTED'
  );
});

test('playurl 全部失败时报 PARSE_FAILED 并带出 degraded', async () => {
  await assert.rejects(
    resolve(
      { url: 'https://www.bilibili.com/video/BV1GJ411x7h7' },
      makeCtx((url) => (url.includes('/playurl') ? jsonResponse({ code: -400, message: '请求错误' }) : jsonResponse(view)))
    ),
    (error) => error.code === 'PARSE_FAILED'
  );
});

test('page 越界报 PARAM_INVALID', async () => {
  await assert.rejects(
    resolve({ url: 'https://www.bilibili.com/video/BV1GJ411x7h7', page: 2 }, makeCtx(() => jsonResponse(view))),
    (error) => error.code === 'PARAM_INVALID'
  );
});

test('b23 短链先跟随再解析', async () => {
  const result = await resolve(
    { url: 'https://b23.tv/abcdefg' },
    makeCtx((url) => (url.includes('/playurl') ? jsonResponse(playurl) : jsonResponse(view)))
  );
  assert.equal(result.resource.platform, 'bilibili');
  assert.equal(result.resource.media.length, 1);
});

test('多分 P：指定 page 只解析该 P，不指定则全部解析', async () => {
  const multiView = {
    code: 0,
    data: {
      ...view.data,
      duration: 300,
      pages: [
        { cid: 111, page: 1, part: 'P1', duration: 100 },
        { cid: 222, page: 2, part: 'P2', duration: 200 }
      ]
    }
  };
  const reply = (url) => {
    if (url.includes('/playurl')) {
      const isP2 = url.includes('cid=222');
      return jsonResponse({
        code: 0,
        data: { quality: 64, format: 'mp4720', durl: [{ url: isP2 ? 'https://cdn/p2.mp4' : 'https://cdn/p1.mp4', size: 1 }] }
      });
    }
    return jsonResponse(multiView);
  };

  const onlyP2 = await resolve({ url: 'https://www.bilibili.com/video/BV1GJ411x7h7?p=2', page: 2 }, makeCtx(reply));
  assert.equal(onlyP2.resource.media.length, 1);
  assert.equal(onlyP2.resource.media[0].segment, 201);
  assert.equal(onlyP2.meta.parts, 2);

  const all = await resolve({ url: 'https://www.bilibili.com/video/BV1GJ411x7h7' }, makeCtx(reply));
  assert.equal(all.resource.media.length, 2);
  assert.deepEqual(all.resource.media.map((item) => item.segment), [101, 201]);
});