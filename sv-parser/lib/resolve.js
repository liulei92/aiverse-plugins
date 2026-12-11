'use strict';

const { CODES, fail } = require('./errors');
const { extractUrl } = require('./http');
const { detectPlatform, IMPLEMENTED, IDS, platformById } = require('./platforms');

async function resolve(link, options, ctx) {
  const { page } = options;
  // auto 是「不指定」，不参与一致性校验；之前把它当强制平台，自动模式永远报不一致。
  const forced = options.platform && options.platform !== 'auto' ? options.platform : undefined;
  const url = extractUrl(link);
  if (!url) throw fail(CODES.LINK_UNSUPPORTED, '没能从文案里找到链接');

  const detected = detectPlatform(url);
  if (forced && detected && forced !== detected) {
    // 短链分不出主页与单作品：同域名家族且用户明确选了主页平台时放行，跟随后由解析层定论。
    const tolerant = platformById(forced);
    if (tolerant && tolerant.acceptsHostsOf !== detected) {
      throw fail(CODES.LINK_UNSUPPORTED, `链接属于 ${detected}，与指定的 ${forced} 不一致`);
    }
  }
  const platform = forced || detected;
  if (!platform) throw fail(CODES.LINK_UNSUPPORTED, `识别不出平台: ${url}`);

  const degraded = [];
  if (page !== undefined && platform !== 'bilibili') {
    degraded.push({ reason: 'page 仅哔哩哔哩有效，已忽略' });
  }

  if (!IMPLEMENTED.has(platform)) {
    const reason = platformById(platform) && platformById(platform).unavailableReason;
    throw fail(CODES.NOT_IMPLEMENTED, reason || `${platform} 解析尚未接入`);
  }

  const cooling = ctx.cooldowns ? ctx.cooldowns.remaining(platform) : 0;
  if (cooling > 0) {
    throw fail(CODES.RATE_LIMITED, `${platform} 触发风控冷却中，还需 ${cooling} 秒`);
  }

  try {
    const result = await require(`./platforms/${platform}`).resolve({ url, page }, ctx);
    return { ...result, degraded: [...degraded, ...(result.degraded || [])] };
  } catch (error) {
    // 平台报限流时把这个平台整体冷一段时间，期间不再打请求。
    if (error.code === CODES.RATE_LIMITED && ctx.cooldowns) ctx.cooldowns.record(platform);
    throw error;
  }
}

module.exports = { resolve, detectPlatform, IMPLEMENTED, IDS };