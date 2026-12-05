/**
 * 微博解析单测：访客授权流程与接口响应都用样本模拟，不碰网络。
 * 跑法：node --test test/weibo.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);

/** 访客 Cookie 缓存在模块内，需要干净实例的用例重新加载模块。 */
function freshWeibo() {
  const resolved = require.resolve('../lib/platforms/weibo.js');
  delete require.cache[resolved];
  return require(resolved);
}

const apiOk = {
  code: '100000',
  msg: 'succ',
  data: {
    Component_Play_Playinfo: {
      title: '测试视频',
      author: '某作者',
      cover_image: '//wx1.sinaimg.cn/large/cover.jpg',
      duration_time: '12',
      urls: {
        '高清 1080P': '//f.video.weibocdn.com/a.mp4?label=1080',
        '标清 480P': '//f.video.weibocdn.com/b.mp4?label=480'
      }
    }
  }
};

function makeCtx(options = {}) {
  const calls = [];
  const http = {
    request: async (url, opts) => {
      calls.push({ url, method: (opts && opts.method) || 'GET', headers: (opts && opts.headers) || {} });
      if (url.includes('genvisitor')) {
        return { status: 200, headers: {}, body: options.genBody ?? 'gen_callback({"retcode":20000000,"data":{"tid":"TID-1"}});' };
      }
      if (url.includes('a=incarnate')) {
        return {
          status: 200,
          headers: { 'set-cookie': options.cookies ?? ['SUB=abc; Path=/; Domain=.weibo.com', 'SUBP=def; Path=/'] },
          body: ''
        };
      }
      if (url.includes('/tv/api/component')) {
        return { status: 200, headers: {}, body: JSON.stringify(options.apiBody ?? apiOk) };
      }
      throw new Error(`unexpected request: ${url}`);
    },
    follow: async () => ({ status: 200, url: 'https://weibo.com/tv/show/1042142:0', headers: {}, body: '' })
  };
  return {
    calls,
    ctx: {
      http,
      host: { call: async () => ({ value: options.credential || '' }) }
    }
  };
}

test('解析成功：取最高画质，其余进候选', async () => {
  const { resolve } = freshWeibo();
  const { ctx } = makeCtx();
  const result = await resolve({ url: 'https://weibo.com/tv/show/1042142:0' }, ctx);

  assert.equal(result.resource.platform, 'weibo');
  assert.equal(result.resource.kind, 'video');
  assert.equal(result.resource.title, '测试视频');
  assert.equal(result.resource.author, '某作者');
  assert.equal(result.resource.cover, 'https://wx1.sinaimg.cn/large/cover.jpg');
  assert.equal(result.meta.duration, '12s');

  const item = result.resource.media[0];
  assert.equal(item.url, 'https://f.video.weibocdn.com/a.mp4?label=1080');
  assert.equal(item.mime, 'video/mp4');
  assert.equal(item.candidates.length, 1);
  assert.match(item.candidates[0].url, /b\.mp4/);
  assert.equal(item.candidates[0].note, '标清 480P');

  // 未配置凭据时走访客身份，并如实标注
  assert.equal(result.degraded.length, 1);
  assert.match(result.degraded[0].reason, /访客/);
});

test('访客 Cookie 会被复用，第二次不再请求 genvisitor', async () => {
  const { resolve } = freshWeibo();
  const { ctx, calls } = makeCtx();
  await resolve({ url: 'https://weibo.com/tv/show/1042142:0' }, ctx);
  await resolve({ url: 'https://weibo.com/tv/show/1042142:0' }, ctx);

  const genCalls = calls.filter((call) => call.url.includes('genvisitor')).length;
  assert.equal(genCalls, 1, '第二次应复用缓存的访客 Cookie');
  const apiCalls = calls.filter((call) => call.url.includes('/tv/api/component'));
  assert.equal(apiCalls.length, 2);
  assert.match(apiCalls[0].headers.Cookie, /SUB=abc/);
});

test('配置了 Cookie 时不走访客流程', async () => {
  const { resolve } = freshWeibo();
  const { ctx, calls } = makeCtx({ credential: 'SUB=user-cookie' });
  const result = await resolve({ url: 'https://weibo.com/tv/show/1042142:0' }, ctx);

  assert.equal(calls.some((call) => call.url.includes('genvisitor')), false);
  const apiCall = calls.find((call) => call.url.includes('/tv/api/component'));
  assert.equal(apiCall.headers.Cookie, 'SUB=user-cookie');
  assert.deepEqual(result.degraded, []);
});

test('Playinfo 为空时报 PARSE_FAILED（视频不存在或需登录）', async () => {
  const { resolve } = freshWeibo();
  const { ctx } = makeCtx({ apiBody: { code: '100000', msg: 'succ', data: { Component_Play_Playinfo: null } } });
  await assert.rejects(
    resolve({ url: 'https://weibo.com/tv/show/1042142:0' }, ctx),
    (error) => error.code === 'PARSE_FAILED'
  );
});

test('接口 code 非 100000 报 PLATFORM_REJECTED', async () => {
  const { resolve } = freshWeibo();
  const { ctx } = makeCtx({ apiBody: { code: '100001', msg: 'invalid' } });
  await assert.rejects(
    resolve({ url: 'https://weibo.com/tv/show/1042142:0' }, ctx),
    (error) => error.code === 'PLATFORM_REJECTED'
  );
});

test('访客授权拿不到 tid 时报 PARSE_FAILED', async () => {
  const { resolve } = freshWeibo();
  const { ctx } = makeCtx({ genBody: 'gen_callback({"retcode":-1});' });
  await assert.rejects(
    resolve({ url: 'https://weibo.com/tv/show/1042142:0' }, ctx),
    (error) => error.code === 'PARSE_FAILED'
  );
});

test('访客授权没下发 Cookie 时报 PARSE_FAILED', async () => {
  const { resolve } = freshWeibo();
  const { ctx } = makeCtx({ cookies: [] });
  await assert.rejects(
    resolve({ url: 'https://weibo.com/tv/show/1042142:0' }, ctx),
    (error) => error.code === 'PARSE_FAILED'
  );
});

test('短链先跟随再取 id', async () => {
  const { resolve } = freshWeibo();
  const { ctx, calls } = makeCtx();
  const result = await resolve({ url: 'https://t.cn/ABCDEF' }, ctx);
  assert.equal(result.resource.kind, 'video');
  assert.equal(calls.some((call) => call.url.includes('/tv/api/component')), true);
});

test('extractVideoId 覆盖各种形态', () => {
  const { extractVideoId } = freshWeibo();
  assert.equal(extractVideoId('https://weibo.com/tv/show/1042142:0'), '1042142:0');
  assert.equal(extractVideoId('https://weibo.com/tv/v/1042142:1?fid=1042142:1'), '1042142:1');
  assert.equal(extractVideoId('https://video.weibo.com/show?fid=1034:4800000000000000'), '1034:4800000000000000');
  // 普通微博正文 id 不是 TV 接口要的 oid，取不到就返回 null，交给上层报错
  assert.equal(extractVideoId('https://m.weibo.cn/status/4800000000000000'), null);
});