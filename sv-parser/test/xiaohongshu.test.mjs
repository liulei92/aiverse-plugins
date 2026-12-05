/**
 * 小红书解析单测：用 test/fixtures/xiaohongshu 下的样本，不碰网络。
 * 跑法：node --test test/xiaohongshu.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { resolve, imageMime, titleOf } = require('../lib/platforms/xiaohongshu.js');

const fixture = (name) =>
  JSON.parse(fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'xiaohongshu', name), 'utf8'));

const videoNote = fixture('note-video.json');
const imageNote = fixture('note-images.json');

function pageWith(note) {
  const state = { noteData: { data: { noteData: note } } };
  return `<html><head></head><body><script>window.__INITIAL_STATE__=${JSON.stringify(state)}</script></body></html>`;
}

function makeCtx(pages) {
  const seen = [];
  let index = 0;
  return {
    seen,
    ctx: {
      http: {
        request: async (url, options) => {
          seen.push({ url, ua: (options && options.headers && options.headers['User-Agent']) || '' });
          const body = typeof pages === 'function' ? pages(index, url) : pages;
          index += 1;
          return { status: 200, headers: {}, body, url };
        },
        follow: async () => ({ status: 200, url: 'https://www.xiaohongshu.com/discovery/item/6b0e3a67000000002800ff12?xsec_token=x', headers: {}, body: '' })
      },
      host: { call: async () => ({ value: '' }) }
    }
  };
}

test('视频笔记解析成单条 mp4，标题回退正文', async () => {
  const { ctx } = makeCtx(pageWith(videoNote));
  const result = await resolve({ url: 'https://www.xiaohongshu.com/discovery/item/6b0e3a67000000002800ff12' }, ctx);

  assert.equal(result.resource.platform, 'xiaohongshu');
  assert.equal(result.resource.kind, 'video');
  assert.equal(result.resource.quality, 'compressed');
  assert.equal(result.resource.author, videoNote.user.nickName);
  assert.equal(result.meta.duration, '11s');
  assert.equal(result.resource.media.length, 1);

  const item = result.resource.media[0];
  assert.equal(item.role, 'video');
  assert.equal(item.mime, 'video/mp4');
  assert.equal(item.url.startsWith('https://'), true, 'http 必须升 https');
  assert.equal(item.headers.Referer, 'https://www.xiaohongshu.com');
  assert.ok(item.candidates.length >= 1, '其它码率应作为候选保留');

  // 样本 title 为空，回退到正文首行
  assert.equal(result.resource.title, videoNote.desc.split('\n')[0].slice(0, 30));
  assert.equal(result.resource.cover.startsWith('https://'), true);
});

test('图集笔记解析成多条图片，mime 跟 URL 后缀', async () => {
  const { ctx } = makeCtx(pageWith(imageNote));
  const result = await resolve({ url: 'https://www.xiaohongshu.com/discovery/item/aaaaaaaaaaaaaaaaaaaaaaaa' }, ctx);

  assert.equal(result.resource.kind, 'images');
  assert.equal(result.resource.media.length, 2);
  assert.deepEqual(result.resource.media.map((item) => item.mime), ['image/jpeg', 'image/webp']);
  assert.deepEqual(result.resource.media.map((item) => item.segment), [1, 2]);
  assert.equal(result.resource.media.every((item) => item.role === 'image'), true);
  assert.equal(result.resource.media.every((item) => item.url.startsWith('https://')), true);
});

test('实况图视频与图片段号对齐，kind 为 live', async () => {
  const liveNote = {
    type: 'normal',
    title: '实况',
    desc: '',
    user: { nickName: '作者' },
    imageList: [
      {
        url: 'http://sns-webpic-qc.xhscdn.com/a/1!h5_1080jpg',
        stream: { h264: [{ masterUrl: 'http://sns-video-qc.xhscdn.com/a/1.mp4', width: 720, height: 1280, videoBitrate: 900000 }] }
      },
      { url: 'http://sns-webpic-qc.xhscdn.com/a/2!h5_1080jpg' }
    ]
  };
  const { ctx } = makeCtx(pageWith(liveNote));
  const result = await resolve({ url: 'https://www.xiaohongshu.com/explore/bbbbbbbbbbbbbbbbbbbbbbbb' }, ctx);

  assert.equal(result.resource.kind, 'live');
  assert.equal(result.resource.media.length, 3);
  const first = result.resource.media.filter((item) => item.segment === 1);
  assert.deepEqual(first.map((item) => item.role).sort(), ['image', 'video']);
});

test('移动 UA 拿不到数据时用桌面 UA 兜底', async () => {
  const sequence = ['<html>请开启 JavaScript</html>', pageWith(videoNote)];
  const { ctx, seen } = makeCtx((index) => sequence[Math.min(index, sequence.length - 1)]);
  const result = await resolve({ url: 'https://www.xiaohongshu.com/discovery/item/6b0e3a67000000002800ff12' }, ctx);

  assert.equal(seen.length, 2);
  assert.match(seen[0].ua, /Android/);
  assert.match(seen[1].ua, /Windows NT/);
  assert.equal(result.degraded.length, 1);
  assert.match(result.degraded[0].reason, /桌面 UA/);
});

test('两种 UA 都拿不到数据报 PARSE_FAILED', async () => {
  const { ctx } = makeCtx('<html>blocked</html>');
  await assert.rejects(
    resolve({ url: 'https://www.xiaohongshu.com/explore/cccccccccccccccccccccccc' }, ctx),
    (error) => error.code === 'PARSE_FAILED'
  );
});

test('短链先跟随到笔记页再解析', async () => {
  const { ctx, seen } = makeCtx(pageWith(videoNote));
  const result = await resolve({ url: 'https://xhslink.cn/o/45egFgoAb3q' }, ctx);
  assert.equal(seen[0].url.startsWith('https://www.xiaohongshu.com/discovery/item/'), true);
  assert.equal(result.resource.kind, 'video');
});

test('页面里的裸 undefined 能解析', async () => {
  const html = `<html><script>window.__INITIAL_STATE__={"noteData":{"data":{"noteData":${JSON.stringify(videoNote)}},"junk":undefined}}</script></html>`;
  const { ctx } = makeCtx(html);
  const result = await resolve({ url: 'https://www.xiaohongshu.com/explore/dddddddddddddddddddddddd' }, ctx);
  assert.equal(result.resource.kind, 'video');
});

test('真实单图笔记解析成一条图片', async () => {
  const single = fixture('note-image-single.json');
  const { ctx } = makeCtx(pageWith(single));
  const result = await resolve({ url: `https://www.xiaohongshu.com/discovery/item/${single.noteId}` }, ctx);

  assert.equal(result.resource.kind, 'images');
  assert.equal(result.resource.media.length, 1);
  assert.equal(result.resource.media[0].role, 'image');
  assert.equal(result.resource.media[0].mime, 'image/jpeg');
  assert.equal(result.resource.media[0].segment, 1);
});

test('真实多图笔记解析成 9 条图片，全部升 https', async () => {
  const multi = fixture('note-images-multi.json');
  const { ctx } = makeCtx(pageWith(multi));
  const result = await resolve({ url: `https://www.xiaohongshu.com/explore/${multi.noteId}` }, ctx);

  assert.equal(result.resource.kind, 'images');
  assert.equal(result.resource.media.length, 9);
  assert.deepEqual(result.resource.media.map((item) => item.segment), [1, 2, 3, 4, 5, 6, 7, 8, 9]);
  assert.equal(result.resource.media.every((item) => item.role === 'image'), true);
  assert.equal(result.resource.media.every((item) => item.url.startsWith('https://')), true);
  assert.equal(result.resource.media.every((item) => item.mime === 'image/jpeg'), true);
});

test('imageMime 与 titleOf 的边界', () => {
  assert.equal(imageMime('http://x/a!h5_1080webp'), 'image/webp');
  assert.equal(imageMime('http://x/a.png'), 'image/png');
  assert.equal(imageMime('http://x/a!h5_1080jpg'), 'image/jpeg');
  assert.equal(imageMime('http://x/a'), 'image/jpeg');
  assert.equal(titleOf({ title: '', desc: '第一行\n第二行' }), '第一行');
  assert.equal(titleOf({ title: '', desc: '#氛围感[话题]# #壁纸[话题]#' }), '#氛围感 #壁纸');
  assert.equal(titleOf({ title: '标题', desc: '正文' }), '标题');
  assert.equal(titleOf({}), '');
});