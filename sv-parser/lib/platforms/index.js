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
    id: 'douyin_home',
    name: '抖音主页批量',
    shortName: '抖音主页',
    hosts: ['douyin.com', 'iesdouyin.com'],
    // 与 douyin 同域名族，靠路径区分：/user/ 与分享长链的 /share/user/ 才是主页，其余仍按单作品。
    pathPrefixes: ['/user/', '/share/user/'],
    // v.douyin.com 这类分享短链在识别阶段看不出落点是主页还是单作品，
    // 允许用户手工指定本平台后放行，由解析层跟随后再判。
    acceptsHostsOf: 'douyin',
    // 入口暂摘：feed 接口要 `a_bogus` 签名，而 share/user 与 www/user 页面返的是 JSVMP 反爬挑战页，
    // 本插件按设计无 JS 引擎，拿不到完整登录 Cookie 也解不出作品。解析层与登录链路保留，改回 true 即可恢复。
    implemented: false,
    unavailableReason: '抖音主页 feed 需要接口签名（a_bogus），页面又是 JSVMP 反爬挑战，本插件没有 JS 引擎跟不了',
    credentialKey: 'Cookie',
    credentialHint: '主页批量必须登录：粘贴浏览器里 douyin.com 的整段 Cookie（含 ttwid、msToken），单个 SESSDATA 不够。当前因接口签名不可用，凭据录入保留。',
    verified: false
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
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  // 路径与域名口径一致，都先归一小写；否则 /User/ 这类链接会漏分流到单作品。
  const path = (parsed.pathname || '').toLowerCase();
  const candidates = PLATFORMS.filter((platform) =>
    platform.hosts.some((suffix) => hostMatches(host, suffix))
  );
  if (candidates.length === 0) return null;

  // 同一域名下可能挂着不同入口（抖音主页 /user/ 与单作品），带路径前缀的先匹配。
  const byPath = candidates.find((platform) =>
    Array.isArray(platform.pathPrefixes)
    && platform.pathPrefixes.some((prefix) => path.startsWith(prefix))
  );
  if (byPath) return byPath.id;

  const plain = candidates.find((platform) =>
    !Array.isArray(platform.pathPrefixes) || platform.pathPrefixes.length === 0
  );
  return plain ? plain.id : null;
}

function platformById(id) {
  return PLATFORMS.find((platform) => platform.id === id) || null;
}

module.exports = { PLATFORMS, IDS, IMPLEMENTED, detectPlatform, platformById };