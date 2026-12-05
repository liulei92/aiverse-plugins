'use strict';

const { CODES, fail } = require('./errors');
const { requireString, optionalString, optionalInteger, optionalEnum } = require('./args');
const { status, readSettings, writeSettings, withDefaults, DEFAULT_DOWNLOAD_DIR, credentialKey } = require('./status');
const { parseAndStore } = require('./parse');
const { planNames, probeSize, formatSize } = require('./download');

const { IDS } = require('./platforms');

const PLATFORM_VALUES = ['auto', ...IDS];
const CREDENTIAL_PLATFORMS = [...IDS];
const QUALITY_VALUES = ['highest', '720p', '480p'];

// handler 只做「校验 + 序列化」，业务在 lib/ 下；页面与工具共用同一业务函数。

async function startDownload(args, ctx) {
  const resourceId = requireString(args, 'resourceId');
  const index = optionalInteger(args, 'index', 0, 9999);
  const requestedDir = optionalString(args, 'dir');
  const resource = ctx.resources.get(resourceId);
  const settings = await readSettings(ctx.host).catch(() => ({}));
  const dir = requestedDir
    || (typeof settings.downloadDir === 'string' && settings.downloadDir.trim())
    || DEFAULT_DOWNLOAD_DIR;
  const job = ctx.jobs.create({ resourceId, resource, index, dir });
  return {
    jobId: job.id,
    dir,
    total: job.total,
    // 给模型可直接引用的路径，不用自己拼目录。
    files: job.files.map((file) => ({ name: file.name, path: file.path }))
  };
}

/** 工具通道的标题只取首行并限长，避免多行文案占满上下文。 */
function toolTitle(title) {
  const firstLine = String(title || '').split('\n')[0].trim();
  return firstLine.length > 60 ? `${firstLine.slice(0, 60)}…` : firstLine;
}

/** 设置里开了「大小提示」才逐条探测，只探前 10 条，失败给空串。 */
async function probeSizes(ctx, media, limit = 10) {
  const settings = withDefaults(await readSettings(ctx.host).catch(() => ({})));
  if (!settings.sizeHint) return [];
  return Promise.all(media.slice(0, limit).map((item) => probeSize(ctx.http, item)));
}

async function listJobs(args, ctx) {
  const id = optionalString(args, 'id');
  if (id) {
    const job = await ctx.jobs.get(id);
    if (!job) throw fail(CODES.JOB_NOT_FOUND, `任务不存在：${id}`);
    return job;
  }
  return { jobs: ctx.jobs.list(20) };
}

async function parseForPage(args, ctx) {
  const link = requireString(args, 'link');
  const platform = optionalEnum(args, 'platform', PLATFORM_VALUES);
  const page = optionalInteger(args, 'page', 1, 1000);
  const result = await parseAndStore(link, { platform, page }, ctx);
  const names = planNames(result.resource);

  const settings = withDefaults(await readSettings(ctx.host).catch(() => ({})));
  const probes = await probeSizes(ctx, result.resource.media);

  return {
    platform: result.resource.platform,
    title: result.resource.title,
    author: result.resource.author,
    cover: result.resource.cover,
    kind: result.resource.kind,
    quality: result.resource.quality,
    duration: result.meta.duration,
    parts: result.meta.parts,
    resourceId: result.resourceId,
    degraded: result.degraded || [],
    // 只给展示所需的元信息；thumb 是给页面加载的预览地址，工具通道不返回直链。
    media: result.resource.media.map((item, position) => ({
      index: position,
      name: names[position] ? names[position].name : '',
      role: item.role,
      mime: item.mime,
      segment: item.segment,
      size: probes[position] ? formatSize(probes[position]) : '',
      thumb: item.role === 'image' ? item.url : result.resource.cover
    }))
  };
}

const handlers = {
  'tools.svp_status': async (_args, ctx) => status(ctx),

  'tools.svp_parse': async (args, ctx) => {
    const result = await parseAndStore(
      requireString(args, 'link'),
      {
        platform: optionalEnum(args, 'platform', PLATFORM_VALUES),
        page: optionalInteger(args, 'page', 1, 1000)
      },
      ctx
    );
    const names = planNames(result.resource);
    const probes = await probeSizes(ctx, result.resource.media);
    return {
      platform: result.resource.platform,
      title: toolTitle(result.resource.title),
      author: result.resource.author,
      kind: result.resource.kind,
      items: [{
        resourceId: result.resourceId,
        kind: result.resource.kind,
        quality: result.resource.quality,
        duration: result.meta.duration,
        parts: result.meta.parts
      }],
      // 给模型看条目清单，才能用 index 只下某一张。
      media: result.resource.media.map((item, position) => ({
        index: position,
        role: item.role,
        mime: item.mime,
        name: names[position] ? names[position].name : '',
        size: probes[position] ? formatSize(probes[position]) : ''
      })),
      degraded: result.degraded || []
    };
  },

  'tools.svp_download': async (args, ctx) => startDownload(args, ctx),
  'tools.svp_jobs': async (args, ctx) => listJobs(args, ctx),

  // 页面通道：与工具同源，只是回传字段更多（仍然不含直链）。
  'ui.status': async (_args, ctx) => status(ctx),
  'ui.parse': async (args, ctx) => parseForPage(args, ctx),
  'ui.download': async (args, ctx) => startDownload(args, ctx),
  'ui.jobs': async (args, ctx) => listJobs(args, ctx),
  'ui.cancel': async (args, ctx) => {
    const jobId = requireString(args, 'jobId');
    return ctx.jobs.cancel(jobId);
  },

  'ui.removeJob': async (args, ctx) => {
    const jobId = requireString(args, 'jobId');
    return ctx.jobs.remove(jobId, { deleteFiles: args.deleteFiles === true });
  },

  'ui.clearJobs': async (args, ctx) => ctx.jobs.clearFinished({ deleteFiles: args.deleteFiles === true }),

  'ui.saveSettings': async (args, ctx) => {
    const patch = {};
    if (args.concurrency !== undefined) patch.concurrency = optionalInteger(args, 'concurrency', 1, 5);
    for (const key of ['tip', 'share', 'sizeHint']) {
      if (args[key] === undefined) continue;
      if (typeof args[key] !== 'boolean') throw fail(CODES.PARAM_INVALID, `${key} 必须是布尔值`);
      patch[key] = args[key];
    }
    if (args.quality !== undefined) patch.quality = optionalEnum(args, 'quality', QUALITY_VALUES);
    if (args.downloadDir !== undefined) patch.downloadDir = requireString(args, 'downloadDir');

    const settings = await writeSettings(ctx.host, patch);
    if (patch.concurrency !== undefined && ctx.jobs) ctx.jobs.setConcurrency(patch.concurrency);
    return { settings };
  },

  'ui.setCredential': async (args, ctx) => {
    const platform = optionalEnum(args, 'platform', CREDENTIAL_PLATFORMS);
    const value = requireString(args, 'value');
    await ctx.host.call('host.secrets.set', { key: credentialKey(platform), value });
    return { platform, credential: 'configured' };
  },

  'ui.clearCredential': async (args, ctx) => {
    const platform = optionalEnum(args, 'platform', CREDENTIAL_PLATFORMS);
    await ctx.host.call('host.secrets.delete', { key: credentialKey(platform) });
    return { platform, credential: 'missing' };
  }
};

module.exports = { handlers };