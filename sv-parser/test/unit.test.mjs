/**
 * M2 通用层单测：不依赖外网，重定向与超时全部用本地 127.0.0.1 服务验证。
 * 跑法：node --test test/unit.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { request, follow, extractUrl } = require('../lib/http.js');
const { buildResource, createMediaItem, createResourceTable, RESOURCE_CAPACITY } = require('../lib/media.js');

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => {
      resolve({ server, base: `http://127.0.0.1:${server.address().port}` });
    });
  });
}

const routes = {
  '/ok': (req, res) => {
    res.writeHead(200, { 'content-type': 'text/plain' });
    res.end('hello-svp');
  },
  '/r1': (req, res) => {
    res.writeHead(302, { location: '/r2' });
    res.end();
  },
  '/r2': (req, res) => {
    res.writeHead(302, { location: '/ok' });
    res.end();
  },
  '/rel': (req, res) => {
    res.writeHead(302, { location: 'ok' });
    res.end();
  },
  '/loop-a': (req, res) => {
    res.writeHead(302, { location: '/loop-b' });
    res.end();
  },
  '/loop-b': (req, res) => {
    res.writeHead(302, { location: '/loop-a' });
    res.end();
  },
  '/slow': () => {
    // 故意不响应，验证请求超时
  },
  '/big': (req, res) => {
    res.writeHead(200, { 'content-type': 'application/octet-stream' });
    res.end(Buffer.alloc(4096, 0x61));
  }
};

let server;
let base;

test.before(async () => {
  const started = await startServer((req, res) => {
    const handler = routes[new URL(req.url, 'http://127.0.0.1').pathname];
    if (handler) return handler(req, res);
    res.writeHead(404);
    res.end('not found');
    return undefined;
  });
  server = started.server;
  base = started.base;
});

test.after(() => {
  server.closeAllConnections();
  server.close();
});

test('request 返回状态码与正文', async () => {
  const response = await request(`${base}/ok`);
  assert.equal(response.status, 200);
  assert.equal(response.body, 'hello-svp');
  assert.equal(response.truncated, false);
});

test('request 未给 UA 时补默认 UA', async () => {
  let seen = '';
  const { server: probe, base: probeBase } = await startServer((req, res) => {
    seen = req.headers['user-agent'] || '';
    res.writeHead(200);
    res.end('ok');
  });
  try {
    await request(`${probeBase}/`);
    assert.match(seen, /Mozilla\/5\.0/);
  } finally {
    probe.closeAllConnections();
    probe.close();
  }
});

test('follow 跟随两跳重定向并返回终点 URL', async () => {
  const response = await follow(`${base}/r1`);
  assert.equal(response.status, 200);
  assert.equal(response.body, 'hello-svp');
  assert.equal(response.url, `${base}/ok`);
  assert.equal(response.hops.length, 2);
  assert.equal(response.hops[0].status, 302);
});

test('follow 支持相对 Location', async () => {
  const response = await follow(`${base}/rel`);
  assert.equal(response.url, `${base}/ok`);
  assert.equal(response.body, 'hello-svp');
});

test('follow 遇到成环报 HTTP_REDIRECT_LOOP', async () => {
  await assert.rejects(follow(`${base}/loop-a`), (error) => error.code === 'HTTP_REDIRECT_LOOP');
});

test('follow 超过 maxRedirects 报 HTTP_TOO_MANY_REDIRECTS', async () => {
  await assert.rejects(
    follow(`${base}/r1`, { maxRedirects: 1 }),
    (error) => error.code === 'HTTP_TOO_MANY_REDIRECTS'
  );
});

test('request 超时报 HTTP_TIMEOUT', async () => {
  await assert.rejects(
    request(`${base}/slow`, { timeoutMs: 150 }),
    (error) => error.code === 'HTTP_TIMEOUT'
  );
});

test('request 超过 maxBytes 截断并标记', async () => {
  const response = await request(`${base}/big`, { maxBytes: 100 });
  assert.equal(response.truncated, true);
  assert.equal(response.size, 100);
  assert.equal(response.buffer.length, 100);
});

test('request 拒绝非 http(s) 协议', async () => {
  await assert.rejects(request('file:///etc/passwd'), (error) => error.code === 'HTTP_INVALID_URL');
});

test('extractUrl 从分享文案取链接', () => {
  const text = '2.82 复制打开抖音，看看【汤圆看剧（十五）的作品】一路的护送 https://v.douyin.com/XMjD-7WExwk/ S@y.gb uSl:/ :4pm 09/28';
  assert.equal(extractUrl(text), 'https://v.douyin.com/XMjD-7WExwk/');
});

test('extractUrl 去掉中文标点尾巴', () => {
  assert.equal(extractUrl('看这个 https://xhslink.cn/o/45egFgoAb3q，很有意思'), 'https://xhslink.cn/o/45egFgoAb3q');
});

test('extractUrl 无链接返回 null', () => {
  assert.equal(extractUrl('没有链接的一段话'), null);
  assert.equal(extractUrl(''), null);
  assert.equal(extractUrl(null), null);
});

test('createMediaItem 补 UA 并校验地址与 role', () => {
  const item = createMediaItem({ url: 'https://example.com/a.mp4', mime: 'video/mp4', role: 'video', segment: 2 });
  assert.equal(item.segment, 2);
  assert.equal(item.headers['User-Agent'].includes('Mozilla'), true);
  assert.throws(() => createMediaItem({ url: 'ftp://x/a' }), (error) => error.code === 'PARSE_FAILED');
  assert.throws(() => createMediaItem({ url: 'https://x/a', role: 'subtitle' }), (error) => error.code === 'PARSE_FAILED');
  assert.throws(() => createMediaItem({ url: 'https://x/a', segment: 0 }), (error) => error.code === 'PARSE_FAILED');
});

test('createMediaItem 保留传入的 UA 与候选', () => {
  const item = createMediaItem({
    url: 'https://example.com/a.mp4',
    headers: { 'User-Agent': 'custom-ua', Referer: 'https://example.com/' },
    candidates: [{ url: 'https://example.com/b.mp4', mime: 'video/mp4', note: 'compressed' }, { url: 'bad' }]
  });
  assert.equal(item.headers['User-Agent'], 'custom-ua');
  assert.equal(item.candidates.length, 1);
});

test('buildResource 拒绝空条目与非法规格', () => {
  assert.throws(
    () => buildResource({ platform: 'douyin', media: [] }),
    (error) => error.code === 'PARSE_FAILED'
  );
  assert.throws(
    () => buildResource({ platform: 'douyin', kind: 'gif', media: [{ url: 'https://x/a.mp4' }] }),
    (error) => error.code === 'PARSE_FAILED'
  );
  const resource = buildResource({
    platform: 'douyin',
    title: '标题',
    kind: 'images',
    quality: 'compressed',
    media: [{ url: 'https://x/a.webp', mime: 'image/webp', role: 'image' }]
  });
  assert.equal(resource.media.length, 1);
  assert.equal(resource.media[0].role, 'image');
});

test('资源表 put/get 分配 id 并可取回', () => {
  const table = createResourceTable();
  const resource = buildResource({ platform: 'douyin', media: [{ url: 'https://x/a.mp4' }] });
  const { id, expiresAt } = table.put(resource);
  assert.match(id, /^res_/);
  assert.equal(expiresAt > Date.now(), true);
  assert.deepEqual(table.get(id), resource);
  assert.equal(table.size(), 1);
});

test('资源表过期后取回报 RESOURCE_EXPIRED', () => {
  let clock = 1000;
  const table = createResourceTable({ now: () => clock });
  const { id } = table.put(buildResource({ platform: 'douyin', media: [{ url: 'https://x/a.mp4' }] }));
  clock += table.ttlMs - 1;
  assert.ok(table.get(id));
  clock += 2;
  assert.throws(() => table.get(id), (error) => error.code === 'RESOURCE_EXPIRED');
  assert.equal(table.size(), 0);
});

test('资源表按 LRU 淘汰，get 会刷新顺序', () => {
  const table = createResourceTable({ capacity: 2 });
  const make = () => buildResource({ platform: 'douyin', media: [{ url: 'https://x/a.mp4' }] });
  const first = table.put(make()).id;
  const second = table.put(make()).id;
  table.get(first);
  const third = table.put(make()).id;

  assert.equal(table.size(), 2);
  assert.throws(() => table.get(second), (error) => error.code === 'RESOURCE_EXPIRED');
  assert.ok(table.get(first));
  assert.ok(table.get(third));
});

test('资源表容量上限为 64', () => {
  const table = createResourceTable();
  const make = () => buildResource({ platform: 'douyin', media: [{ url: 'https://x/a.mp4' }] });
  const ids = [];
  for (let i = 0; i < RESOURCE_CAPACITY + 1; i += 1) ids.push(table.put(make()).id);
  assert.equal(table.size(), RESOURCE_CAPACITY);
  assert.throws(() => table.get(ids[0]), (error) => error.code === 'RESOURCE_EXPIRED');
  assert.ok(table.get(ids[ids.length - 1]));
});