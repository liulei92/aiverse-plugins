/**
 * 平台清单一致性：schema、模块文件、域名识别三处不能和清单走散。
 * 跑法：node --test test/platforms.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { PLATFORMS, IDS, detectPlatform } = require('../lib/platforms/index.js');

test('schema 的平台枚举与已接通平台一致', () => {
  const schema = JSON.parse(fs.readFileSync(path.join(ROOT, 'schemas', 'svp_parse.input.json'), 'utf8'));
  // 枚举只列 implemented 的平台；未接通但保留代码的（抖音主页批量）不得出现在模型可选面里。
  const implementedIds = PLATFORMS.filter((platform) => platform.implemented).map((platform) => platform.id);
  assert.deepEqual(schema.properties.platform.enum, ['auto', ...implementedIds]);
});

test('已实现平台都有对应的模块文件', () => {
  for (const platform of PLATFORMS.filter((item) => item.implemented)) {
    const file = path.join(ROOT, 'lib', 'platforms', `${platform.id}.js`);
    assert.ok(fs.existsSync(file), `缺少平台模块: ${platform.id}.js`);
  }
});

test('平台清单字段完整', () => {
  for (const platform of PLATFORMS) {
    assert.ok(platform.id && platform.name && platform.shortName, `缺少展示名: ${platform.id}`);
    assert.ok(Array.isArray(platform.hosts) && platform.hosts.length > 0, `缺少域名: ${platform.id}`);
    assert.equal(typeof platform.implemented, 'boolean');
    assert.equal(typeof platform.verified, 'boolean', `缺少 verified 标记: ${platform.id}`);
  }
  assert.equal(new Set(IDS).size, IDS.length, '平台 id 不能重复');
});

test('域名识别覆盖各家且不误判', () => {
  assert.equal(detectPlatform('https://v.douyin.com/abc/'), 'douyin');
  assert.equal(detectPlatform('https://www.iesdouyin.com/share/video/1/'), 'douyin');
  assert.equal(detectPlatform('https://xhslink.cn/o/abc'), 'xiaohongshu');
  assert.equal(detectPlatform('https://www.xiaohongshu.com/explore/abc'), 'xiaohongshu');
  assert.equal(detectPlatform('https://b23.tv/abc'), 'bilibili');
  assert.equal(detectPlatform('https://www.bilibili.com/video/BV1xx411c7mD'), 'bilibili');
  assert.equal(detectPlatform('https://weibo.com/tv/show/1042142:0'), 'weibo');
  assert.equal(detectPlatform('https://t.cn/ABCDEF'), 'weibo');
  // 同域名下靠路径区分：主页批量与单作品不能互抢。
  assert.equal(detectPlatform('https://www.douyin.com/user/MS4wLjABAAAAxyz'), 'douyin_home');
  assert.equal(detectPlatform('https://www.douyin.com/video/7712700487874785482'), 'douyin');
  assert.equal(detectPlatform('https://www.douyin.com/user/'), 'douyin_home');
  // 路径与域名一样归一小写，/User/ 不能漏分流。
  assert.equal(detectPlatform('https://www.douyin.com/User/MS4wLjABAAAAxyz'), 'douyin_home');
  // 分享长链走 iesdouyin 域，/share/user/ 也是主页；/share/video/ 仍是单作品。
  assert.equal(detectPlatform('https://www.iesdouyin.com/share/user/MS4wLjABAAAAxyz'), 'douyin_home');
  assert.equal(detectPlatform('https://www.iesdouyin.com/share/video/7712700487874785482/'), 'douyin');
  assert.equal(detectPlatform('https://example.com/a'), null);
  assert.equal(detectPlatform('not a url'), null);
});