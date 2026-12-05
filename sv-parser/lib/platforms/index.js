'use strict';

/**
 * 平台清单的唯一来源：域名、显示名、是否已实现、凭据说明。
 * 加一家平台只改这里 + 新增 lib/platforms/<id>.js；schema 的 enum 由单测兜住。
 */
const PLATFORMS = [
  {
    id: 'douyin',
    name: '抖音',
    shortName: '抖音',
    hosts: ['douyin.com', 'iesdouyin.com', 'amemv.com'],
    implemented: true,
    credentialKey: 'SESSDATA',
    credentialHint: '抖音单作品免 Cookie，通常留空即可。',
    verified: true
  },
  {
    id: 'xiaohongshu',
    name: '小红书',
    shortName: '小红书',
    hosts: ['xiaohongshu.com', 'xhslink.com', 'xhslink.cn'],
    implemented: true,
    credentialKey: 'web_session',
    credentialHint: '登录 xiaohongshu.com 后从 Cookie 复制 web_session 的值。',
    verified: true
  },
  {
    id: 'bilibili',
    name: '哔哩哔哩',
    shortName: 'B站',
    hosts: ['b23.tv', 'bili2233.cn', 'bilibili.com'],
    implemented: true,
    credentialKey: 'SESSDATA',
    credentialHint: '登录 bilibili.com 后从 Cookie 复制 SESSDATA 的值。',
    verified: true
  },
  {
    id: 'weibo',
    name: '微博',
    shortName: '微博',
    hosts: ['weibo.com', 'weibo.cn', 't.cn'],
    implemented: true,
    credentialKey: 'SUB',
    credentialHint: '可选：填了就以登录身份访问，留空走微博访客授权。',
    // 授权链已验证，但没有真实视频样本跑通过解析，暂标未验证。
    verified: false
  }
];

const IDS = PLATFORMS.map((platform) => platform.id);
const IMPLEMENTED = new Set(PLATFORMS.filter((platform) => platform.implemented).map((platform) => platform.id));

function hostMatches(host, suffix) {
  return host === suffix || host.endsWith(`.${suffix}`);
}

function detectPlatform(url) {
  let host;
  try {
    host = new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
  for (const platform of PLATFORMS) {
    if (platform.hosts.some((suffix) => hostMatches(host, suffix))) return platform.id;
  }
  return null;
}

function platformById(id) {
  return PLATFORMS.find((platform) => platform.id === id) || null;
}

module.exports = { PLATFORMS, IDS, IMPLEMENTED, detectPlatform, platformById };