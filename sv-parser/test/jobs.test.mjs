/**
 * 任务状态机单测：用假宿主驱动 terminal 与文件系统，不碰执行环境也不碰网络。
 * 跑法：node --test test/jobs.test.mjs
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createJobManager } = require('../lib/jobs.js');

function createFakeHost(options = {}) {
  const files = new Map();
  const dirs = new Set();
  const terminals = new Map();
  const tips = [];
  const notifications = [];
  const calls = [];
  let tabSeq = 0;
  let engine = options.engine !== false;
  let freeKb = options.freeKb ?? 500000;

  const statOf = (target) => {
    if (files.has(target)) {
      const file = files.get(target);
      return { exists: true, isDir: false, size: file.size };
    }
    if (dirs.has(target)) return { exists: true, isDir: true, size: 0 };
    return { exists: false, isDir: false, size: 0 };
  };

  const host = {
    call: async (method, params) => {
      calls.push({ method, params });
      switch (method) {
        case 'host.bash': {
          const command = String(params.command || '');
          if (command.includes('command -v curl')) {
            return { output: engine ? '/usr/bin/curl\n' : '', exitCode: 0 };
          }
          if (command.startsWith('df -k')) {
            return { output: `Filesystem 1K-blocks Used Available Use% Mounted\n/dev/x ${freeKb} 0 ${freeKb} 0% /root/workspace`, exitCode: 0 };
          }
          return { output: '', exitCode: 0 };
        }
        case 'host.fs.mkdir':
          dirs.add(params.path);
          return { ok: true };
        case 'host.fs.stat':
          return statOf(params.path);
        case 'host.fs.write':
          files.set(params.path, { content: params.content, size: params.content.length });
          return { ok: true };
        case 'host.fs.read': {
          const file = files.get(params.path);
          if (!file) {
            const error = new Error('not found');
            error.code = 'NOT_FOUND';
            throw error;
          }
          return { content: file.content, size: file.size };
        }
        case 'host.fs.rename': {
          const file = files.get(params.from);
          if (!file) {
            const error = new Error('not found');
            error.code = 'NOT_FOUND';
            throw error;
          }
          files.delete(params.from);
          files.set(params.to, file);
          return { ok: true };
        }
        case 'host.fs.delete':
          files.delete(params.path);
          return { ok: true };
        case 'host.terminal.run': {
          const tabId = `tab-${++tabSeq}`;
          terminals.set(tabId, { command: params.command, state: 'running' });
          return { tabId, state: 'running' };
        }
        case 'host.terminal.poll': {
          const terminal = terminals.get(params.tabId);
          return { output: '', offset: params.offset || 0, state: terminal ? terminal.state : 'closed' };
        }
        case 'host.terminal.close':
        case 'host.terminal.stop': {
          const terminal = terminals.get(params.tabId);
          if (terminal) terminal.state = 'closed';
          return { ok: true };
        }
        case 'host.tip':
          tips.push(params.text);
          return { ok: true };
        case 'host.notify':
          notifications.push(params);
          return { ok: true };
        case 'host.log':
          return { ok: true };
        default:
          return {};
      }
    }
  };

  return {
    host,
    files,
    dirs,
    terminals,
    tips,
    notifications,
    calls,
    setEngine: (value) => { engine = value; },
    setFreeKb: (value) => { freeKb = value; }
  };
}

/** 模拟 curl 跑完：按命令行与配置文件回填哨兵与产物。 */
function completeCurl(env, tabId, { code = 0, size = 2048 } = {}) {
  const terminal = env.terminals.get(tabId);
  if (!terminal) throw new Error(`没有找到终端 ${tabId}`);
  const rcPath = /echo \$\? > "(.+)"$/.exec(terminal.command)[1];
  const cfgPath = /curl -K "(.+?)"/.exec(terminal.command)[1];
  const config = env.files.get(cfgPath)?.content || '';
  const partPath = /output = "(.+)"/.exec(config)[1];
  env.files.set(rcPath, { content: `${code}\n`, size: 4 });
  if (code === 0) env.files.set(partPath, { content: 'x'.repeat(16), size });
  terminal.state = 'finished';
}

const flush = async (rounds = 10) => {
  for (let i = 0; i < rounds; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
};

function makeManager(env, settings) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'svp-jobs-'));
  return createJobManager({
    host: env.host,
    http: {
      request: async () => ({ status: 206, headers: { 'content-range': 'bytes 0-0/2048' } })
    },
    dataDir,
    autoTick: false,
    getSettings: async () => settings || {}
  });
}

const videoResource = (count = 1) => ({
  platform: 'bilibili',
  title: '测试视频',
  quality: 'compressed',
  media: Array.from({ length: count }, (_, index) => ({
    url: `https://cdn/${index}.mp4`,
    headers: { 'User-Agent': 'UA', Referer: 'https://www.bilibili.com' },
    mime: 'video/mp4',
    role: 'video',
    segment: index + 1,
    candidates: []
  }))
});

test('下载成功：哨兵为 0 时改名并提示', async () => {
  const env = createFakeHost();
  const manager = makeManager(env);
  const job = manager.create({ resourceId: 'res_1', resource: videoResource(1), dir: 'download' });
  await flush();

  assert.equal(env.terminals.size, 1);
  const tabId = [...env.terminals.keys()][0];
  completeCurl(env, tabId, { code: 0, size: 2048 });
  await manager.tick();

  const summary = await manager.get(job.id);
  assert.equal(summary.status, 'done');
  assert.equal(summary.files[0].name, '测试视频.mp4');
  assert.equal(summary.files[0].status, 'done');
  assert.equal(env.files.has('download/测试视频.mp4'), true);
  assert.equal(env.files.has('download/测试视频.mp4.part'), false, '产物应改名，不留 .part');
  assert.equal(env.tips.length, 1);
  assert.match(env.tips[0], /已下载 测试视频\.mp4/);
  manager.dispose();
});

test('curl 退出码非 0 判失败并清理临时文件', async () => {
  const env = createFakeHost();
  const manager = makeManager(env);
  const job = manager.create({ resourceId: 'res_2', resource: videoResource(1), dir: 'download' });
  await flush();
  const tabId = [...env.terminals.keys()][0];
  completeCurl(env, tabId, { code: 22 });
  await manager.tick();

  const summary = await manager.get(job.id);
  assert.equal(summary.status, 'failed');
  assert.match(summary.files[0].error, /curl 退出码 22/);
  assert.equal(env.files.has('download/测试视频.mp4.rc'), false);
  assert.match(env.tips[0], /下载未完成/);
  manager.dispose();
});

test('没有 curl 时报 NO_ENGINE', async () => {
  const env = createFakeHost({ engine: false });
  const manager = makeManager(env);
  const job = manager.create({ resourceId: 'res_3', resource: videoResource(1), dir: 'download' });
  await flush();

  const summary = await manager.get(job.id);
  assert.equal(summary.status, 'failed');
  assert.match(summary.files[0].error, /NO_ENGINE/);
  assert.equal(env.terminals.size, 0);
  manager.dispose();
});

test('磁盘空间不足时报 NO_SPACE', async () => {
  const env = createFakeHost({ freeKb: 100 });
  const manager = makeManager(env);
  const job = manager.create({ resourceId: 'res_4', resource: videoResource(1), dir: 'download' });
  await flush();

  const summary = await manager.get(job.id);
  assert.equal(summary.status, 'failed');
  assert.match(summary.files[0].error, /NO_SPACE/);
  assert.equal(env.terminals.size, 0);
  manager.dispose();
});

test('目标已存在时自动加序号', async () => {
  const env = createFakeHost();
  env.files.set('download/测试视频.mp4', { content: 'old', size: 3 });
  const manager = makeManager(env);
  manager.create({ resourceId: 'res_5', resource: videoResource(1), dir: 'download' });
  await flush();

  const tabId = [...env.terminals.keys()][0];
  completeCurl(env, tabId);
  await manager.tick();
  assert.equal(env.files.has('download/测试视频 (1).mp4'), true);
  assert.equal(env.files.get('download/测试视频.mp4').content, 'old', '不能覆盖已有文件');
  manager.dispose();
});

test('并发不超过 3，完成后自动接续', async () => {
  const env = createFakeHost();
  const manager = makeManager(env);
  const job = manager.create({ resourceId: 'res_6', resource: videoResource(5), dir: 'download' });
  await flush();
  assert.equal(env.terminals.size, 3, '同时最多跑 3 个');

  let done = 0;
  while (done < 5) {
    const open = [...env.terminals.entries()].filter(([, terminal]) => terminal.state === 'running');
    if (open.length === 0) break;
    for (const [tabId] of open) {
      completeCurl(env, tabId);
      done += 1;
    }
    await manager.tick();
    await flush(4);
  }
  await manager.tick();

  const summary = await manager.get(job.id);
  assert.equal(summary.status, 'done');
  assert.equal(summary.done, 5);
  assert.equal(env.terminals.size, 5);
  manager.dispose();
});

test('取消任务会停掉终端并标记取消', async () => {
  const env = createFakeHost();
  const manager = makeManager(env);
  const job = manager.create({ resourceId: 'res_7', resource: videoResource(3), dir: 'download' });
  await flush();

  const summary = await manager.cancel(job.id);
  assert.equal(summary.status, 'cancelled');
  const stopped = env.calls.some((call) => call.method === 'host.terminal.stop');
  assert.equal(stopped, true);
  manager.dispose();
});

test('任务列表按时间倒序，未知 id 返回 null', async () => {
  const env = createFakeHost();
  const manager = makeManager(env);
  manager.create({ resourceId: 'res_8', resource: videoResource(1), dir: 'download' });
  await flush();
  const list = manager.list();
  assert.equal(list.length, 1);
  assert.equal(await manager.get('dl_nope'), null);
  manager.dispose();
});

test('关掉完成后提示时不走 host.tip', async () => {
  const env = createFakeHost();
  const manager = makeManager(env, { tip: false, share: false });
  const job = manager.create({ resourceId: 'res_9', resource: videoResource(1), dir: 'download' });
  await flush();
  completeCurl(env, [...env.terminals.keys()][0]);
  await manager.tick();

  assert.equal(env.tips.length, 0);
  assert.equal((await manager.get(job.id)).status, 'done');
  assert.equal(env.calls.some((call) => call.method === 'host.log'), true, '至少写一条日志');
  manager.dispose();
});

test('删除已完成任务，清空只清已结束的', async () => {
  const env = createFakeHost();
  const manager = makeManager(env);
  const first = manager.create({ resourceId: 'r1', resource: videoResource(1), dir: 'download' });
  await flush();
  completeCurl(env, [...env.terminals.keys()][0]);
  await manager.tick();
  assert.equal((await manager.get(first.id)).status, 'done');

  // 再开一个进行中的任务
  const running = manager.create({ resourceId: 'r2', resource: videoResource(1), dir: 'download' });
  await flush();

  // 进行中不能删
  await assert.rejects(
    Promise.resolve().then(() => manager.remove(running.id)),
    (error) => error.code === 'PARAM_INVALID'
  );

  // 删除已完成
  const removed = await manager.remove(first.id);
  assert.equal(removed.removed, true);
  assert.equal(await manager.get(first.id), null);

  // 清空：只清已结束的，进行中的保留
  await manager.cancel(running.id);
  await manager.tick();
  const cleared = await manager.clearFinished();
  assert.equal(cleared.removed, 1);
  assert.equal(manager.list().length, 0);
  manager.dispose();
});

test('删除任务可选是否连文件一起删', async () => {
  const env = createFakeHost();
  const manager = makeManager(env);

  const first = manager.create({ resourceId: 'a', resource: videoResource(1), dir: 'download' });
  await flush();
  completeCurl(env, [...env.terminals.keys()][0]);
  await manager.tick();
  assert.equal(env.files.has('download/测试视频.mp4'), true);

  manager.remove(first.id);
  assert.equal(env.files.has('download/测试视频.mp4'), true, '仅删记录时文件应保留');

  env.files.delete('download/测试视频.mp4');
  const second = manager.create({ resourceId: 'b', resource: videoResource(1), dir: 'download' });
  await flush();
  const running = [...env.terminals.entries()].filter(([, t]) => t.state === 'running');
  completeCurl(env, running[0][0]);
  await manager.tick();
  assert.equal(env.files.has('download/测试视频.mp4'), true);

  const result = await manager.remove(second.id, { deleteFiles: true });
  assert.equal(result.deletedFiles, 1);
  assert.equal(env.files.has('download/测试视频.mp4'), false, '选删文件时应删掉产物');
  manager.dispose();
});

test('只下指定 index 时任务能正常完成（队列下标对齐）', async () => {
  const env = createFakeHost();
  const manager = makeManager(env);
  const resource = videoResource(3);
  const job = manager.create({ resourceId: 'res_one', resource, index: 1, dir: 'download' });
  await flush();

  assert.equal(job.total, 1);
  assert.equal(job.files[0].name, '测试视频_part2.mp4', '应只取第 2 个媒体');

  const tabId = [...env.terminals.keys()][0];
  completeCurl(env, tabId, { code: 0, size: 4096 });
  await manager.tick();

  const summary = await manager.get(job.id);
  assert.equal(summary.status, 'done');
  assert.equal(summary.files[0].status, 'done');
  assert.equal(env.files.has('download/测试视频_part2.mp4'), true);
  manager.dispose();
});

test('开启完成后分享时调用 host.share.file', async () => {
  const env = createFakeHost();
  const manager = makeManager(env, { tip: true, share: true });
  manager.create({ resourceId: 'res_10', resource: videoResource(1), dir: 'download' });
  await flush();
  completeCurl(env, [...env.terminals.keys()][0], { size: 1024 });
  await manager.tick();

  const share = env.calls.find((call) => call.method === 'host.share.file');
  assert.ok(share, '应当调用分享');
  assert.equal(share.params.path, 'download/测试视频.mp4');
  manager.dispose();
});