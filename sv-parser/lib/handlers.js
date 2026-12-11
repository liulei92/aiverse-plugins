'use strict';

const { CODES, fail } = require('./errors');
const { requireString, optionalString, optionalInteger, optionalEnum } = require('./args');
const { status, readSettings, writeSettings, withDefaults, DEFAULT_DOWNLOAD_DIR, credentialKey } = require('./status');
const { parseAndStore } = require('./parse');
const { planNames, probeSize, formatSize } = require('./download');
const { LOGIN_URL: DOUYIN_LOGIN_URL, LOGIN_TARGET_DOMAIN: DOUYIN_TARGET_DOMAIN } = require('./platforms/douyin_home');

const { IDS, IMPLEMENTED } = require('./platforms');

// 解析可选面与 schema 保持一致（只列已接通平台）；凭据录入保留全部平台，未接通的也要能存 Cookie。
const PLATFORM_VALUES = ['auto', ...IDS.filter((id) => IMPLEMENTED.has(id))];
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

// 宿主 host.webview.login 会校验 loginUrl 的 host 必须等于 targetDomain 或其子域，这里提前拦住给可读错误。
const DOUYIN_HOST_RE = /^(?:[\w-]+\.)*douyin\.com$/;

function normalizeLoginUrl(value) {
  const text = String(value || '').trim();
  let parsed;
  try {
    parsed = new URL(text);
  } catch {
    throw fail(CODES.PARAM_INVALID, `登录地址不是合法 URL：${text.slice(0, 60)}`);
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw fail(CODES.PARAM_INVALID, '登录地址只支持 http / https');
  }
  if (!DOUYIN_HOST_RE.test(parsed.hostname)) {
    throw fail(CODES.PARAM_INVALID, `登录地址必须是 douyin.com 或其子域，当前是 ${parsed.hostname}`);
  }
  return parsed.toString();
}

// 三层超时必须从小到大套：宿主给页面动作只留 120s（PluginsViewModel.kt:1047 ACTION_TIMEOUT_MS），
// 所以登录页上限取 100s、本插件 RPC 取 115s；任何一层反过来都会让下层的结果没人接。
const LOGIN_HOST_TIMEOUT_MS = 100000;
const LOGIN_RPC_TIMEOUT_MS = 115000;

// 宿主的域名不符 / 无 Cookie 两个分支只弹 toast 不回传错误（PluginLoginActivity.kt:229/:236），
// 插件侧只能等到超时；把三种已知码的成因直接写进提示，免得分不清是哪种。
const LOGIN_FAILURE_HINTS = {
  TIMEOUT: `登录页在 ${LOGIN_HOST_TIMEOUT_MS / 1000} 秒内没收到「保存」`,
  CANCELLED: '登录页是用返回键或关闭按钮退出的；Cookie 只在点右上角「保存」那一刻回传',
  REQUEST_EXISTS: '已有一个登录请求在进行中，先等它结束'
};

async function loginDouyin(_args, ctx) {
  // 抖音主页 feed 要的是整串 Cookie（ttwid、msToken、passport_csrf_token 等一整个集合），
  // 所以不传 cookieName，整串取回后原样存进密钥库。
  const settings = await readSettings(ctx.host).catch(() => ({}));
  const loginUrl = normalizeLoginUrl(settings.douyinLoginUrl || DOUYIN_LOGIN_URL);
  const result = await ctx.host.call(
    'host.webview.login',
    {
      loginUrl,
      targetDomain: DOUYIN_TARGET_DOMAIN,
      timeoutMs: LOGIN_HOST_TIMEOUT_MS
    },
    // 不传第三个参数就走 rpc.js 的默认 20 秒，登录根本来不及走完就被本地判超时。
    LOGIN_RPC_TIMEOUT_MS
  ).catch((error) => {
    const code = error && error.code ? error.code : CODES.PARSE_FAILED;
    const message = error && error.message ? error.message : String(error);
    const hint = LOGIN_FAILURE_HINTS[code];
    throw fail(code, `抖音登录未完成（${code}）：${message}${hint ? '；' + hint : ''}`);
  });

  const cookies = result && result.cookies;
  if (!cookies || typeof cookies !== 'object' || Object.keys(cookies).length === 0) {
    throw fail(CODES.NEED_CREDENTIAL, '没读到抖音 Cookie，请在登录页完成登录后点「保存」');
  }

  const cookieHeader = Object.entries(cookies)
    .map(([name, value]) => `${name}=${value}`)
    .join('; ');
  await ctx.host.call('host.secrets.set', { key: credentialKey('douyin_home'), value: cookieHeader });
  return { platform: 'douyin_home', credential: 'configured', cookies: Object.keys(cookies).length, loginUrl };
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
    if (args.douyinLoginUrl !== undefined) patch.douyinLoginUrl = normalizeLoginUrl(args.douyinLoginUrl);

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
  },

  'ui.loginDouyin': async (args, ctx) => loginDouyin(args, ctx)
};

module.exports = { handlers };