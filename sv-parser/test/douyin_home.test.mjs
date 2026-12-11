/**
 * 抖音主页批量单测：用 fixtures/douyin/home-feed.json 的合成 feed 样本，不碰网络。
 * 跑法：node --test test/douyin_home.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { resolve, extractSecUid, cookieNames, HOME_COUNT } = require('../lib/platforms/douyin_home.js');
const { planNames } = require('../lib/download.js');

const feed = JSON.parse(
  fs.readFileSync(path.join(ROOT, 'test', 'fixtures', 'douyin', 'home-feed.json'), 'utf8')
);

const HOME_URL = 'https://www.douyin.com/user/MS4wLjABAAAA_test_sec_uid';
const FEED_HOST = 'https://www.douyin.com/aweme/v1/web/aweme/post/';

function makeCtx(options = {}) {
  const { cookie = 'ttwid=1; msToken=2', body = feed, status = 200, followTo = HOME_URL } = options;
  const seen = { requests: [], follows: [], secrets: [] };
  const ctx = {
    http: {
      request: async (url, reqOptions) => {
        seen.requests.push({ url, headers: (reqOptions && reqOptions.headers) || {} });
        if (url.startsWith(FEED_HOST)) {
          return { status, headers: {}, body: typeof body === 'string' ? body : JSON.stringify(body), url };
        }
        throw new Error(`unexpected request: ${url}`);
      },
      follow: async (url) => {
        seen.follows.push(url);
        return { status: 200, url: followTo, headers: {}, body: '' };
      }
    },
    host: {
      call: async (method, params) => {
        seen.secrets.push({ method, params });
        if (method === 'host.secrets.get') return { value: cookie };
        return {};
      }
    }
  };
  return { ctx, seen };
}

test('sec_uid 提取与短链跟随', async () => {
  assert.equal(extractSecUid(HOME_URL), 'MS4wLjABAAAA_test_sec_uid');
  assert.equal(extractSecUid('https://www.douyin.com/video/7400000000000000001'), null);

  const { ctx, seen } = makeCtx();
  const result = await resolve({ url: 'https://v.douyin.com/short/' }, ctx);
  assert.equal(seen.follows.length, 1, '短链应跟随一次');
  assert.equal(result.resource.platform, 'douyin_home');
});

test('缺少 Cookie 时明确要凭据', async () => {
  const { ctx } = makeCtx({ cookie: '' });
  await assert.rejects(
    () => resolve({ url: HOME_URL }, ctx),
    (error) => {
      assert.equal(error.code, 'NEED_CREDENTIAL');
      assert.match(error.message, /Cookie/);
      return true;
    }
  );
});

test('feed 作品展开成下载条目，图集逐张、视频取直链', async () => {
  const { ctx, seen } = makeCtx();
  const result = await resolve({ url: HOME_URL }, ctx);

  assert.equal(result.resource.platform, 'douyin_home');
  assert.equal(result.resource.author, '测试作者');
  assert.equal(result.resource.kind, 'video', '混合作品按视频资源处理');
  assert.equal(result.resource.cover, 'https://p3-sign.douyinpic.com/cover1.jpeg');

  // 作品1: 1 视频；作品2: 2 张有效图；作品3 无直链被跳过。
  assert.equal(result.resource.media.length, 3);
  assert.equal(result.meta.parts, 2, '只有取到媒体的作品才计入');

  const [video, img1, img2] = result.resource.media;
  assert.equal(video.role, 'video');
  assert.equal(video.url, 'https://v3-web.douyinvod.com/aaa/video.mp4?token=abc', '取首条并升 https');
  assert.equal(video.title, '01 第一条 海边风景 #旅行');
  assert.equal(video.segment, 101);

  assert.equal(img1.role, 'image');
  assert.equal(img1.mime, 'image/webp', '按 URL 后缀判 mime');
  assert.equal(img1.title, '02 无标题', '空描述给占位名，避免同名');
  assert.equal(img1.segment, 201);
  assert.equal(img2.segment, 202);

  assert.ok(result.degraded.some((item) => /跳过/.test(item.reason)), '跳过的作品要报出来');
  assert.ok(result.degraded.some((item) => new RegExp(`${HOME_COUNT} 条`).test(item.reason)));

  const request = seen.requests[0];
  assert.match(request.url, /sec_user_id=MS4wLjABAAAA_test_sec_uid/);
  assert.match(request.url, /count=18/);
  assert.equal(request.headers.Cookie, 'ttwid=1; msToken=2', 'feed 请求必须带 Cookie');
  assert.equal(request.headers.Referer, `https://www.douyin.com/user/MS4wLjABAAAA_test_sec_uid`);

  // 下载条目不得带 Cookie：它会随 curl 配置文件落盘。
  for (const item of result.resource.media) {
    assert.equal(item.headers.Cookie, undefined, `${item.title} 不该带 Cookie`);
    assert.ok(item.headers.Referer, 'Referer 要留着防部分 CDN 拒空 referer');
    assert.ok(item.headers['User-Agent'], 'UA 不能缺');
  }
});

test('批量条目按作品分组命名', async () => {
  const { ctx } = makeCtx();
  const result = await resolve({ url: HOME_URL }, ctx);
  const names = planNames(result.resource).map((entry) => entry.name);

  // 单文件作品不加序号，图集作品组内从 1 数起。
  assert.deepEqual(names, [
    '01 第一条 海边风景 #旅行.mp4',
    '02 无标题_1.webp',
    '02 无标题_2.jpg'
  ]);
});

test('短链跟随后不是主页时报错带落点', async () => {
  const { ctx } = makeCtx({ followTo: 'https://www.douyin.com/video/7400000000000000001' });
  await assert.rejects(
    () => resolve({ url: 'https://v.douyin.com/short/' }, ctx),
    (error) => {
      assert.equal(error.code, 'LINK_UNSUPPORTED');
      assert.match(error.message, /不是主页/);
      assert.match(error.message, /\/video\//);
      return true;
    }
  );
});

test('403 归因到缺 UIFID，并报出已有键名', async () => {
  const { ctx } = makeCtx({ status: 403, body: 'Blocked by ArgusSecurityPlugin Uifid Not Found' });
  await assert.rejects(
    () => resolve({ url: HOME_URL }, ctx),
    (error) => {
      assert.equal(error.code, 'PLATFORM_REJECTED');
      assert.match(error.message, /缺少 UIFID/);
      assert.match(error.message, /ttwid,msToken/, '要报出已有键名');
      return true;
    }
  );
});

test('已有 UIFID 仍 403 时指向接口签名', async () => {
  const { ctx } = makeCtx({ cookie: 'ttwid=1; UIFID=abc; msToken=2', status: 403, body: 'Blocked' });
  await assert.rejects(
    () => resolve({ url: HOME_URL }, ctx),
    (error) => {
      assert.equal(error.code, 'PLATFORM_REJECTED');
      assert.match(error.message, /接口签名限制/);
      assert.match(error.message, /UIFID/);
      return true;
    }
  );
});

test('cookieNames 只取键名不泄露值', () => {
  assert.deepEqual(cookieNames('ttwid=1%7Csecret; UIFID=abc'), ['ttwid', 'UIFID']);
  assert.deepEqual(cookieNames(''), []);
});

test('主页为空时提示 Cookie 可能失效', async () => {
  const { ctx } = makeCtx({ body: { status_code: 0, aweme_list: [] } });
  await assert.rejects(
    () => resolve({ url: HOME_URL }, ctx),
    (error) => {
      assert.equal(error.code, 'PARSE_FAILED');
      assert.match(error.message, /Cookie/);
      return true;
    }
  );
});

test('status_code 非 0 报平台拒绝', async () => {
  const { ctx } = makeCtx({ body: { status_code: 8, aweme_list: [] } });
  await assert.rejects(
    () => resolve({ url: HOME_URL }, ctx),
    (error) => {
      assert.equal(error.code, 'PLATFORM_REJECTED');
      assert.match(error.message, /status_code=8/);
      return true;
    }
  );
});

test('非 JSON 响应报解析失败', async () => {
  const { ctx } = makeCtx({ body: '<html>登录</html>' });
  await assert.rejects(
    () => resolve({ url: HOME_URL }, ctx),
    (error) => {
      assert.equal(error.code, 'PARSE_FAILED');
      return true;
    }
  );
});
