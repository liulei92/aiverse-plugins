/**
 * 下载层纯函数单测：命名、curl 配置、df 解析。
 * 跑法：node --test test/download.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const {
  extFromMime,
  sanitizeFilename,
  planNames,
  buildCurlConfig,
  buildCommand,
  parseDfAvailableKb
} = require('../lib/download.js');

test('extFromMime 覆盖常见类型', () => {
  assert.equal(extFromMime('video/mp4'), '.mp4');
  assert.equal(extFromMime('audio/mp4'), '.m4a');
  assert.equal(extFromMime('image/webp'), '.webp');
  assert.equal(extFromMime('image/jpeg; charset=binary'), '.jpg');
  assert.equal(extFromMime('application/octet-stream'), '');
});

test('sanitizeFilename 去掉路径分隔符与控制字符', () => {
  assert.equal(sanitizeFilename('a/b\\c:d*e?f"g<h>i|j'), 'a b c d e f g h i j');
  assert.equal(sanitizeFilename('  留白  '), '留白');
  assert.equal(sanitizeFilename(''), 'svp');
  assert.equal(sanitizeFilename('...'), 'svp');
  assert.equal(sanitizeFilename('x'.repeat(100)).length, 32);
});

test('sanitizeFilename 只取首行并清掉话题标记', () => {
  assert.equal(sanitizeFilename('第一行标题\n第二行正文'), '第一行标题');
  assert.equal(sanitizeFilename('#氛围感[话题]# #壁纸[话题]#'), '氛围感 #壁纸');
});

test('planNames 单条视频用名称.后缀', () => {
  const names = planNames({ title: '雾屿集', platform: 'douyin', media: [{ role: 'video', mime: 'video/mp4', segment: 1 }] });
  assert.deepEqual(names, [{ mediaIndex: 0, name: '雾屿集.mp4' }]);
});

test('planNames 图集按序号、多段视频按 part', () => {
  const names = planNames({
    title: '图集',
    platform: 'xiaohongshu',
    media: [
      { role: 'image', mime: 'image/webp', segment: 1 },
      { role: 'image', mime: 'image/jpeg', segment: 2 },
      { role: 'audio', mime: 'audio/mp4', segment: 3 }
    ]
  });
  assert.deepEqual(names.map((entry) => entry.name), ['图集_1.webp', '图集_2.jpg', '图集_audio.m4a']);

  const parts = planNames({
    title: '多P',
    platform: 'bilibili',
    media: [
      { role: 'video', mime: 'video/mp4', segment: 101 },
      { role: 'video', mime: 'video/mp4', segment: 201 }
    ]
  });
  assert.deepEqual(parts.map((entry) => entry.name), ['多P_part101.mp4', '多P_part201.mp4']);
});

test('planNames 同名条目自动加序号', () => {
  const names = planNames({
    title: 'x',
    platform: 'douyin',
    media: [
      { role: 'audio', mime: 'audio/mp4', segment: 1 },
      { role: 'audio', mime: 'audio/mp4', segment: 2 }
    ]
  });
  assert.deepEqual(names.map((entry) => entry.name), ['x_audio.m4a', 'x_audio (1).m4a']);
});

test('buildCurlConfig 写入地址、输出与请求头', () => {
  const config = buildCurlConfig('https://cdn/x.mp4?a=1&b=2', {
    'User-Agent': 'UA-1',
    Referer: 'https://www.bilibili.com',
    Skip: ''
  }, '/tmp/x.mp4.part');

  assert.match(config, /^location$/m);
  assert.match(config, /^fail$/m);
  assert.match(config, /^url = "https:\/\/cdn\/x\.mp4\?a=1&b=2"$/m);
  assert.match(config, /^output = "\/tmp\/x\.mp4\.part"$/m);
  assert.match(config, /^header = "User-Agent: UA-1"$/m);
  assert.match(config, /^header = "Referer: https:\/\/www\.bilibili\.com"$/m);
  assert.equal(config.includes('Skip'), false, '空值请求头应跳过');
});

test('buildCurlConfig 转义引号与反斜杠', () => {
  const config = buildCurlConfig('https://cdn/x', { 'X-Test': 'a"b\\c' }, '/tmp/o');
  assert.match(config, /header = "X-Test: a\\"b\\\\c"/);
});

test('buildCommand 把退出码写进哨兵文件', () => {
  const command = buildCommand('/tmp/a.curlrc', '/tmp/a.rc');
  assert.equal(command, 'curl -K "/tmp/a.curlrc"; echo $? > "/tmp/a.rc"');
});

test('parseDfAvailableKb 取可用块数', () => {
  const output = 'Filesystem 1K-blocks Used Available Use% Mounted\n/dev/block 100000 20000 80000 20% /root/workspace';
  assert.equal(parseDfAvailableKb(output), 80000);
  assert.equal(parseDfAvailableKb(''), null);
  assert.equal(parseDfAvailableKb('garbage'), null);
});