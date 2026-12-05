'use strict';

const fs = require('node:fs');
const path = require('node:path');

const { CODES, fail } = require('./errors');
const { planNames, buildCurlConfig, buildCommand, parseDfAvailableKb, probeSize } = require('./download');

const DEFAULT_CONCURRENCY = 3;
const DEFAULT_KEEP_DONE = 40;
const DEFAULT_POLL_MS = 1200;
const MIN_FREE_KB = 10 * 1024; // 低于 10 MiB 直接判空间不足

function quoteShell(value) {
  return `"${String(value).replace(/(["\\$`])/g, '\\$1')}"`;
}

/**
 * 下载任务：排队 → 下载中 → 完成 / 失败 / 取消。
 *
 * 关键约束（M0 实测）：
 * - host.terminal.poll 的 exitCode 恒为 null，完成与否靠哨兵文件；
 * - host.bash 有 300 秒上限，长下载只能走 terminal；
 * - 任务状态写 AICODE_DATA_DIR（容器内），与执行环境无关。
 */
function createJobManager(options) {
  const {
    host,
    http,
    dataDir,
    keepDone = DEFAULT_KEEP_DONE,
    pollMs = DEFAULT_POLL_MS,
    now = Date.now,
    autoTick = true,
    getSettings
  } = options;
  let concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;

  const jobs = new Map();
  const queue = [];
  const running = new Map();
  let seq = 0;
  let timer = null;
  let engineReady = null;
  let store = load();

  function storePath() {
    return path.join(dataDir, 'jobs.json');
  }

  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(storePath(), 'utf8'));
      return parsed && Array.isArray(parsed.jobs) ? parsed : { jobs: [], cooldowns: {} };
    } catch {
      return { jobs: [], cooldowns: {} };
    }
  }

  function persist() {
    try {
      fs.mkdirSync(dataDir, { recursive: true });
      const finished = [...jobs.values()]
        .filter((job) => job.status === 'done' || job.status === 'failed' || job.status === 'cancelled')
        .sort((a, b) => b.finishedAt - a.finishedAt)
        .slice(0, keepDone);
      fs.writeFileSync(storePath(), JSON.stringify({ jobs: finished, cooldowns: store.cooldowns || {} }, null, 1));
    } catch {
      // 落盘失败不影响本次任务；下次启动顶多丢历史记录。
    }
  }

  function newId() {
    seq += 1;
    return `dl_${now().toString(36)}${seq.toString(36)}`;
  }

  function summarize(job, withFiles = true) {
    const summary = {
      id: job.id,
      status: job.status,
      platform: job.platform,
      title: job.title,
      dir: job.dir,
      total: job.items.length,
      done: job.items.filter((item) => item.status === 'done').length,
      failed: job.items.filter((item) => item.status === 'failed').length,
      error: job.error,
      createdAt: job.createdAt,
      finishedAt: job.finishedAt
    };
    if (withFiles) {
      summary.files = job.items.map((item) => ({
        name: item.name,
        // 给模型直接可用的工作区相对路径，不用自己拼目录。
        path: `${job.dir}/${item.name}`,
        status: item.status,
        size: item.size,
        error: item.error
      }));
    }
    return summary;
  }

  async function ensureEngine() {
    if (!engineReady) {
      engineReady = (async () => {
        try {
          const result = await host.call('host.bash', { command: 'command -v curl', timeout: 10 });
          const output = String(result && result.output || '').trim();
          return output !== '';
        } catch {
          return false;
        }
      })();
    }
    const ok = await engineReady;
    if (!ok) throw fail(CODES.NO_ENGINE, '执行环境里没有 curl，无法下载');
  }

  async function checkSpace(dir, needBytes) {
    try {
      const result = await host.call('host.bash', { command: `df -k ${quoteShell(dir)}`, timeout: 15 });
      const availableKb = parseDfAvailableKb(result && result.output);
      if (availableKb === null) return null;
      if (availableKb < MIN_FREE_KB) return { ok: false, availableKb };
      if (needBytes > 0 && availableKb * 1024 < needBytes * 1.2) return { ok: false, availableKb };
      return { ok: true, availableKb };
    } catch {
      return null;
    }
  }

  async function uniqueTarget(dir, name) {
    let candidate = name;
    for (let counter = 1; counter < 50; counter += 1) {
      const stat = await host.call('host.fs.stat', { path: `${dir}/${candidate}` }).catch(() => null);
      if (!stat || !stat.exists) return candidate;
      const dot = name.lastIndexOf('.');
      candidate = dot > 0 ? `${name.slice(0, dot)} (${counter})${name.slice(dot)}` : `${name} (${counter})`;
    }
    return candidate;
  }

  async function startTask(task) {
    const job = jobs.get(task.jobId);
    const item = job.items[task.itemIndex];
    item.status = 'downloading';

    await ensureEngine();
    await host.call('host.fs.mkdir', { path: job.dir }).catch(() => {});

    const finalName = await uniqueTarget(job.dir, item.name);
    item.name = finalName;
    const target = `${job.dir}/${finalName}`;
    const needBytes = await probeSize(http, item);
    const space = await checkSpace(job.dir, needBytes);
    if (space && !space.ok) {
      throw fail(CODES.NO_SPACE, `磁盘空间不足：剩余 ${space.availableKb} KB`);
    }

    const cfg = `${job.dir}/.svp-${job.id}-${task.itemIndex}.curlrc`;
    const part = `${target}.part`;
    const rc = `${target}.rc`;
    await host.call('host.fs.write', {
      path: cfg,
      content: buildCurlConfig(item.url, item.headers, part)
    });

    const started = await host.call('host.terminal.run', {
      command: buildCommand(cfg, rc),
      title: `汲影 ${finalName}`.slice(0, 120)
    });

    Object.assign(task, { tabId: started && started.tabId, offset: 0, target, part, rc, cfg, output: '' });
    running.set(task.key, task);
  }

  async function finishTask(task, status, detail) {
    const job = jobs.get(task.jobId);
    const item = job.items[task.itemIndex];
    if (status === 'done') {
      item.status = 'done';
      const stat = await host.call('host.fs.stat', { path: task.target }).catch(() => null);
      item.size = stat && stat.exists ? stat.size : 0;
    } else {
      item.status = 'failed';
      item.error = detail || '下载失败';
    }
    running.delete(task.key);
    await host.call('host.terminal.close', { tabId: task.tabId }).catch(() => {});
    await host.call('host.fs.delete', { path: task.cfg }).catch(() => {});
    if (status !== 'done') await host.call('host.fs.delete', { path: task.part }).catch(() => {});
    await host.call('host.fs.delete', { path: task.rc }).catch(() => {});
    advance();
  }

  async function pollTask(task) {
    const job = jobs.get(task.jobId);
    if (!job || job.status === 'cancelled') return;
    if (!task.tabId) return; // 还在启动阶段，没拿到终端标签

    try {
      const poll = await host.call('host.terminal.poll', { tabId: task.tabId, offset: task.offset });
      if (poll) {
        task.offset = poll.offset || task.offset;
        task.output = `${task.output}${poll.output || ''}`.slice(-2000);
      }
    } catch {
      // 轮询失败不影响哨兵判断。
    }

    const rcStat = await host.call('host.fs.stat', { path: task.rc }).catch(() => null);
    if (!rcStat || !rcStat.exists) {
      const state = await host.call('host.terminal.poll', { tabId: task.tabId, offset: task.offset }).catch(() => null);
      if (state && state.state && state.state !== 'running' && !rcStat?.exists) {
        // 终端已结束但没写哨兵：多半是 shell 层面就没跑起来。
        await finishTask(task, 'failed', `终端已结束但没写退出码${task.output ? `：${task.output.slice(-200)}` : ''}`);
      }
      return;
    }

    const rcFile = await host.call('host.fs.read', { path: task.rc }).catch(() => null);
    const code = String((rcFile && rcFile.content) || '').trim();
    if (code !== '0') {
      await finishTask(task, 'failed', `curl 退出码 ${code}${task.output ? `：${task.output.slice(-200)}` : ''}`);
      return;
    }

    const partStat = await host.call('host.fs.stat', { path: task.part }).catch(() => null);
    if (!partStat || !partStat.exists || partStat.size <= 0) {
      await finishTask(task, 'failed', 'curl 退出码正常但文件为空');
      return;
    }

    await host.call('host.fs.rename', { from: task.part, to: task.target });
    await finishTask(task, 'done');
  }

  function advance() {
    while (running.size < concurrency && queue.length > 0) {
      const task = queue.shift();
      const job = jobs.get(task.jobId);
      if (!job || job.status === 'cancelled') continue;
      job.status = 'downloading';
      if (!job.startedAt) job.startedAt = now();
      // 先占住并发位再异步启动；键用「任务 + 文件序号」，
      // 同一任务的多个文件必须各占一位，否则 running.size 永远算成 1。
      running.set(task.key, task);
      startTask(task).catch(async (error) => {
        const item = job.items[task.itemIndex];
        item.status = 'failed';
        item.error = `${error.code || ''} ${error.message || error}`.trim();
        job.error = item.error;
        running.delete(task.key);
        advance();
        await finalize(job);
      });
    }
    for (const job of jobs.values()) {
      if (job.status === 'downloading' || job.status === 'queued') finalize(job);
    }
  }

  async function finalize(job) {
    if (!job) return;
    const settled = job.items.every((item) => item.status === 'done' || item.status === 'failed');
    if (!settled) return;
    if (job.status === 'cancelled') return;
    job.finishedAt = now();
    job.status = job.items.every((item) => item.status === 'done') ? 'done' : 'failed';
    persist();
    await notify(job);
  }

  async function notify(job) {
    const done = job.items.filter((item) => item.status === 'done');
    const failed = job.items.filter((item) => item.status === 'failed');
    const totalSize = done.reduce((sum, item) => sum + (item.size || 0), 0);
    const mb = (totalSize / 1024 / 1024).toFixed(1);
    let text;
    if (job.status === 'done') {
      text = done.length === 1
        ? `已下载 ${done[0].name}（${mb} MB）→ ${job.dir}`
        : `${done.length} 个文件已完成，共 ${mb} MB → ${job.dir}`;
    } else {
      const names = failed.map((item) => item.name).join('、');
      text = `下载未完成：${failed.length} 个失败（${names}）`;
    }

    const settings = getSettings ? await getSettings().catch(() => ({})) : {};
    if (settings.tip === false) {
      // 用户关掉提示就只写日志，不打扰。
      await host.call('host.log', { level: 'info', message: text }).catch(() => {});
    } else {
      try {
        await host.call('host.tip', { text });
      } catch {
        try {
          await host.call('host.notify', { title: '汲影', body: text });
        } catch {
          await host.call('host.log', { level: 'info', message: text }).catch(() => {});
        }
      }
    }

    // 分享与提示解耦；宿主对单个文件有 20 MiB 上限。
    if (settings.share && done.length > 0) {
      const target = done[0];
      if (target.size <= 20 * 1024 * 1024) {
        await host.call('host.share.file', { path: `${job.dir}/${target.name}`, title: target.name }).catch(() => {});
      }
    }
  }

  function create({ resourceId, resource, index, dir }) {
    const names = planNames(resource);
    const items = names
      .filter((entry) => index === undefined || entry.mediaIndex === index)
      .map((entry) => ({
        index: entry.mediaIndex,
        name: entry.name,
        url: resource.media[entry.mediaIndex].url,
        headers: resource.media[entry.mediaIndex].headers,
        status: 'queued',
        size: 0
      }));

    if (items.length === 0) {
      throw fail(CODES.PARAM_INVALID, index === undefined ? '资源里没有可下载条目' : `条目序号越界：${index}`);
    }

    const job = {
      id: newId(),
      resourceId,
      platform: resource.platform,
      title: resource.title,
      dir,
      status: 'queued',
      createdAt: now(),
      items
    };
    jobs.set(job.id, job);
    // 队列里的 itemIndex 必须是 job.items 的数组下标（位置），不是媒体的原始序号；
    // 指定 index 时数组是过滤过的，两者不相等。
    items.forEach((item, position) => queue.push({ jobId: job.id, itemIndex: position, key: `${job.id}:${position}` }));
    advance();
    if (autoTick) schedule();
    return summarize(job);
  }

  function schedule() {
    if (timer) return;
    timer = setInterval(() => {
      void tick();
    }, pollMs);
    if (timer.unref) timer.unref();
  }

  async function tick() {
    if (running.size === 0 && queue.length === 0) {
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      return;
    }
    for (const task of [...running.values()]) {
      await pollTask(task).catch(() => {});
    }
    advance();
  }

  async function get(id) {
    const job = jobs.get(id);
    return job ? summarize(job) : null;
  }

  /** 删除一条已结束的任务（进行中的要先取消）。deleteFiles 为 true 时连磁盘上的产物一起删。 */
  async function remove(id, options = {}) {
    const job = jobs.get(id);
    if (!job) throw fail(CODES.JOB_NOT_FOUND, `任务不存在：${id}`);
    if (job.status === 'queued' || job.status === 'downloading') {
      throw fail(CODES.PARAM_INVALID, '任务还在进行，先取消再删除');
    }
    const deleted = options.deleteFiles ? await deleteJobFiles(job) : 0;
    jobs.delete(id);
    persist();
    return { id, removed: true, deletedFiles: deleted };
  }

  /** 清空全部已结束的任务，进行中的保留。 */
  async function clearFinished(options = {}) {
    let removed = 0;
    let deletedFiles = 0;
    for (const [id, job] of [...jobs.entries()]) {
      if (job.status === 'done' || job.status === 'failed' || job.status === 'cancelled') {
        if (options.deleteFiles) deletedFiles += await deleteJobFiles(job);
        jobs.delete(id);
        removed += 1;
      }
    }
    persist();
    return { removed, deletedFiles };
  }

  /** 删除任务目录里的产物；只删状态为完成且已知文件名的条目。 */
  async function deleteJobFiles(job) {
    let deleted = 0;
    for (const item of job.items) {
      if (item.status !== 'done' || !item.name) continue;
      const target = `${job.dir}/${item.name}`;
      try {
        await host.call('host.fs.delete', { path: target });
        deleted += 1;
      } catch {
        // 文件可能已被用户手动删掉，忽略。
      }
    }
    return deleted;
  }

  function list(limit = 20) {
    return [...jobs.values()]
      .sort((a, b) => b.createdAt - a.createdAt)
      .slice(0, limit)
      // 列表不带文件明细，避免多任务时把 token 撑满。
      .map((job) => summarize(job, false));
  }

  async function cancel(id) {
    const job = jobs.get(id);
    if (!job) throw fail(CODES.JOB_NOT_FOUND, `任务不存在：${id}`);
    if (job.status === 'done' || job.status === 'failed') return summarize(job);

    job.status = 'cancelled';
    job.finishedAt = now();
    job.items.forEach((item) => {
      if (item.status !== 'done') item.status = 'failed';
    });
    const task = [...running.values()].find((entry) => entry.jobId === id);
    if (task) {
      await host.call('host.terminal.stop', { tabId: task.tabId }).catch(() => {});
      running.delete(task.key);
      await host.call('host.fs.delete', { path: task.part }).catch(() => {});
      await host.call('host.fs.delete', { path: task.rc }).catch(() => {});
    }
    persist();
    return summarize(job);
  }

  function setConcurrency(value) {
    const next = Math.min(5, Math.max(1, Number(value) || DEFAULT_CONCURRENCY));
    concurrency = next;
    advance();
    return concurrency;
  }

  function dispose() {
    if (timer) clearInterval(timer);
    timer = null;
    persist();
  }

  return { create, get, list, cancel, remove, clearFinished, tick, dispose, summarize, storePath, setConcurrency };
}

module.exports = { createJobManager, DEFAULT_CONCURRENCY, DEFAULT_KEEP_DONE };