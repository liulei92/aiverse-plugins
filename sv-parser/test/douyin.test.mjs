/**
 * 抖音解析单测：用 test/fixtures/douyin 下的真实详情样本，不碰网络。
 * 跑法：node --test test/douyin.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { resolve, extractAwemeId } = require('../lib/platforms/douyin.js');

const fixture = (name) =>
  JSON.parse(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'douyin', name), 'utf8'));

const videoDetail = fixture('detail-video.json');
const imageDetail = fixture('detail-images.json');

const SHORT_LINK_TARGET = 'https://www.iesdouyin.com/share/video/7712700487874785482/?region=CN';
const ORIGINAL_CDN = 'https://v5-colda.douyinvod.com/original.mp4?token=abc';

function makeCtx(options) {
  const { detail, original, short = SHORT_LINK_TARGET, failOriginal = false } = options;
  const seen = { requests: [], follows: [] };
  const ctx = {
    http: {
      request: async (url, reqOptions) => {
        seen.requests.push({ url, headers: (reqOptions && reqOptions.headers) || {} });
        if (url.includes('/aweme/v1/aweme/detail')) {
          return { status: 200, headers: {}, body: JSON.stringify(detail), url };
        }
        throw new Error(`unexpected request: ${url}`);
      },
      follow: async (url, followOptions) => {
        seen.follows.push({ url, headers: (followOptions && followOptions.headers) || {} });
        if (url.includes('aweme/v1/play')) {
          if (failOriginal) {
            const error = new Error('probe failed');
            error.code = 'HTTP_TIMEOUT';
            throw error;
          }
          return { status: 206, url: ORIGINAL_CDN, headers: {}, body: '' };
        }
        return { status: 200, url: short, headers: {}, body: '' };
      }
    },
    host: { call: async () => ({ value: '' }) }
  };
  return { ctx, seen };
}

test('视频作品解析成原画单条 mp4', async () => {
  const { ctx, seen } = makeCtx({ detail: videoDetail });
  const result = await resolve({ url: 'https://v.douyin.com/XMjD-7WExwk/' }, ctx);

  assert.equal(result.resource.platform, 'douyin');
  assert.equal(result.resource.kind, 'video');
  assert.equal(result.resource.quality, 'original');
  assert.equal(result.resource.author, videoDetail.aweme_detail.author.nickname);
  assert.equal(result.meta.duration, '18s');
  assert.equal(result.resource.media.length, 1);

  const item = result.resource.media[0];
  assert.equal(item.url, ORIGINAL_CDN, '应使用原画 CDN 直链');
  assert.equal(item.mime, 'video/mp4');
  assert.equal(item.role, 'video');
  assert.ok(item.candidates.length >= 1, '压缩版应留作候选');
  assert.equal(
    item.candidates.every((candidate) => !candidate.url.includes('www.douyin.com/aweme/v1/play')),
    true,
    '无 Cookie 恒 403 的入口必须被过滤'
  );
  assert.equal(item.candidates.some((candidate) => candidate.url.includes('douyinvod.com')), true);

  // 原画探测必须只请求 1 字节，不能把整段原画拖下来
  const probe = seen.follows.find((call) => call.url.includes('aweme/v1/play'));
  assert.equal(probe.headers.Range, 'bytes=0-0');
  assert.match(probe.url, /ratio=default/);
});

test('原画入口失败时退到压缩版并说明原因', async () => {
  const { ctx } = makeCtx({ detail: videoDetail, failOriginal: true });
  const result = await resolve({ url: 'https://www.douyin.com/video/7712700487874785482' }, ctx);

  assert.equal(result.resource.quality, 'compressed');
  assert.equal(result.resource.media[0].url.includes('douyinvod.com'), true);
  assert.equal(result.degraded.length, 1);
  assert.match(result.degraded[0].reason, /原画入口失败/);
});

test('图文作品解析成多张图片加一条背景音乐', async () => {
  const { ctx } = makeCtx({ detail: imageDetail, short: 'https://www.iesdouyin.com/share/note/7715575938025577637/' });
  const result = await resolve({ url: 'https://v.douyin.com/N0Nyfg2BJ9A/' }, ctx);

  assert.equal(result.resource.kind, 'images');
  assert.equal(result.resource.quality, 'compressed');
  assert.equal(result.meta.duration, '');

  const images = result.resource.media.filter((item) => item.role === 'image');
  const audios = result.resource.media.filter((item) => item.role === 'audio');
  assert.equal(images.length, imageDetail.aweme_detail.images.length);
  assert.equal(audios.length, 1, '图文作品的 video 字段是背景音乐');
  assert.equal(audios[0].mime, 'audio/mp4');
  assert.equal(images[0].mime, 'image/webp');
  assert.deepEqual(images.map((item) => item.segment), [1, 2, 3]);
  assert.equal(audios[0].segment, imageDetail.aweme_detail.images.length + 1);
});

test('不使用带水印的 download_url_list', async () => {
  const { ctx } = makeCtx({ detail: imageDetail });
  const result = await resolve({ url: 'https://www.douyin.com/note/7715575938025577637' }, ctx);
  const allUrls = result.resource.media.flatMap((item) => [item.url, ...item.candidates.map((c) => c.url)]);
  assert.equal(allUrls.some((url) => url.includes('tplv-dy-water')), false);
  assert.equal(allUrls.every((url) => url.startsWith('https://')), true);
});

test('detail 的 status_code 非 0 报 PLATFORM_REJECTED', async () => {
  const { ctx } = makeCtx({ detail: { status_code: 2002, aweme_detail: null } });
  await assert.rejects(
    resolve({ url: 'https://www.douyin.com/video/7712700487874785482' }, ctx),
    (error) => error.code === 'PLATFORM_REJECTED'
  );
});

test('status_code 为 0 但 aweme_detail 为空报 PARSE_FAILED', async () => {
  const { ctx } = makeCtx({ detail: { status_code: 0, aweme_detail: null } });
  await assert.rejects(
    resolve({ url: 'https://www.douyin.com/video/7712700487874785482' }, ctx),
    (error) => error.code === 'PARSE_FAILED'
  );
});

test('作品 id 与请求不一致报 PARSE_FAILED', async () => {
  const mismatched = JSON.parse(JSON.stringify(videoDetail));
  mismatched.aweme_detail.aweme_id = '7000000000000000000';
  const { ctx } = makeCtx({ detail: mismatched });
  await assert.rejects(
    resolve({ url: 'https://www.douyin.com/video/7712700487874785482' }, ctx),
    (error) => error.code === 'PARSE_FAILED'
  );
});

test('短链先跟随再取 id', async () => {
  const { ctx, seen } = makeCtx({ detail: videoDetail });
  const result = await resolve({ url: 'https://v.douyin.com/XMjD-7WExwk/' }, ctx);
  assert.equal(seen.follows[0].url.startsWith('https://v.douyin.com/'), true);
  assert.equal(result.resource.kind, 'video');
});

test('短链落到主页时提示改用抖音主页平台', async () => {
  const { ctx } = makeCtx({ detail: videoDetail, short: 'https://www.douyin.com/user/MS4wLjABAAAA_test' });
  await assert.rejects(
    () => resolve({ url: 'https://v.douyin.com/XMjD-7WExwk/' }, ctx),
    (error) => {
      assert.equal(error.code, 'LINK_UNSUPPORTED');
      assert.match(error.message, /抖音主页/);
      return true;
    }
  );
});

test('extractAwemeId 覆盖各种链接形态', () => {
  assert.equal(extractAwemeId('https://www.douyin.com/video/7712700487874785482'), '7712700487874785482');
  assert.equal(extractAwemeId('https://www.iesdouyin.com/share/note/7715575938025577637/?x=1'), '7715575938025577637');
  assert.equal(extractAwemeId('https://www.douyin.com/discover?modal_id=7712700487874785482'), '7712700487874785482');
  assert.equal(extractAwemeId('https://v.douyin.com/XMjD-7WExwk/'), null);
});