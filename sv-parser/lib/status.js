'use strict';

const SETTINGS_PATH = 'data://config.json';
// 相对路径由宿主挂到工作区根，两种执行模式都对；不写死 ~/Downloads（容器里不存在）。
const DEFAULT_DOWNLOAD_DIR = 'download';

const { PLATFORMS: PLATFORM_LIST } = require('./platforms');

const credentialKey = (platformId) => `sv.credential.${platformId}`;

const SETTINGS_DEFAULTS = {
  downloadDir: DEFAULT_DOWNLOAD_DIR,
  concurrency: 3,
  tip: true,
  share: false,
  sizeHint: false,
  quality: 'highest',
  // 抖音站内登录页地址会随版本变，给个能改的默认值而不是写死在代码里。
  douyinLoginUrl: 'https://live.douyin.com/'
};

function withDefaults(settings) {
  return { ...SETTINGS_DEFAULTS, ...(settings || {}) };
}

/** 写设置：读旧值、合并白名单字段、写回 data://config.json。 */
async function writeSettings(host, patch) {
  const current = await readSettings(host);
  const merged = { ...current };
  for (const key of Object.keys(SETTINGS_DEFAULTS)) {
    if (patch[key] !== undefined) merged[key] = patch[key];
  }
  await host.call('host.fs.write', {
    path: SETTINGS_PATH,
    content: JSON.stringify(merged, null, 2)
  });
  return withDefaults(merged);
}

async function readSettings(host) {
  try {
    const result = await host.call('host.fs.read', { path: SETTINGS_PATH });
    const parsed = JSON.parse(result && result.content ? result.content : '{}');
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    // 还没写过配置就是正常状态，不当作错误上报。
    return {};
  }
}

async function readCredentialKeys(host) {
  try {
    const result = await host.call('host.secrets.list', {});
    const keys = result && Array.isArray(result.keys) ? result.keys : [];
    return new Set(keys);
  } catch {
    return new Set();
  }
}

async function statSafe(host, target) {
  try {
    const result = await host.call('host.fs.stat', { path: target });
    return { exists: Boolean(result && result.exists), isDir: Boolean(result && result.isDir) };
  } catch {
    return { exists: false, isDir: false };
  }
}

async function status(ctx) {
  const settings = withDefaults(await readSettings(ctx.host));
  const credentialKeys = await readCredentialKeys(ctx.host);
  const dir = typeof settings.downloadDir === 'string' && settings.downloadDir.trim()
    ? settings.downloadDir.trim()
    : DEFAULT_DOWNLOAD_DIR;
  const jobList = ctx.jobs ? ctx.jobs.list(50) : [];
  const running = jobList.filter((job) => job.status === 'queued' || job.status === 'downloading').length;
  const dirStat = await statSafe(ctx.host, dir);

  return {
    plugin: { id: ctx.pluginId, version: ctx.version },
    mode: ctx.mode,
    workspace: ctx.workspace,
    platforms: PLATFORM_LIST.map((platform) => {
      const entry = {
        id: platform.id,
        name: platform.name,
        shortName: platform.shortName,
        implemented: platform.implemented !== false,
        credentialKey: platform.credentialKey,
        credentialHint: platform.credentialHint,
        credential: credentialKeys.has(credentialKey(platform.id)) ? 'configured' : 'missing',
        verified: platform.verified !== false
      };
      const cooldown = ctx.cooldowns ? ctx.cooldowns.remaining(platform.id) : 0;
      if (cooldown > 0) entry.cooldown = cooldown;
      return entry;
    }),
    download: { dir, exists: dirStat.exists },
    settings,
    jobs: { total: jobList.length, running }
  };
}

module.exports = {
  status,
  readSettings,
  writeSettings,
  withDefaults,
  SETTINGS_DEFAULTS,
  PLATFORM_LIST,
  DEFAULT_DOWNLOAD_DIR,
  SETTINGS_PATH,
  credentialKey
};