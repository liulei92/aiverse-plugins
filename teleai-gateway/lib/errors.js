'use strict';

/**
 * 上游错误分类与 HTTP 状态映射。
 *
 * 精简自 pojia-gateway 的 lib/errors.js（MIT）：本插件只有单一上游、没有账号池，
 * 去掉轮换（rotate）概念，保留「类别 → 状态码 / 是否可重试」与文案猜测。
 * gateway 据此决定响应状态码；rate_limit 附带 Retry-After，让宿主按节奏重试。
 */

const KINDS = {
  rate_limit: { status: 429, retry: true },
  auth: { status: 401, retry: false },
  forbidden: { status: 403, retry: false },
  model_not_found: { status: 404, retry: false },
  not_found: { status: 404, retry: false },
  content_blocked: { status: 400, retry: false },
  client: { status: 400, retry: false },
  upstream: { status: 502, retry: true },
};

class UpstreamError extends Error {
  /**
   * @param {string} kind KINDS 的键；未知类别落 upstream
   * @param {string} message 可读信息（截断后给客户端）
   * @param {number} retryAfterMs 建议客户端等待的毫秒数（仅限流类有意义）
   */
  constructor(kind, message, retryAfterMs) {
    super(String(message || '上游错误'));
    this.name = 'UpstreamError';
    this.kind = KINDS[kind] ? kind : 'upstream';
    this.status = KINDS[this.kind].status;
    this.retry = KINDS[this.kind].retry;
    this.retryAfterMs = Number(retryAfterMs) || 0;
  }
}

/**
 * 从上游响应猜错误类别。
 *
 * 先看结构化文案，再按 HTTP 状态码兜底。CF 的 429/503 拦截页是 HTML，
 * 按 rate_limit 处理（等冷却重试），不能当普通 5xx 直接失败。
 */
function classify(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body || '');
  const lower = text.toLowerCase();
  const brief = () => text.replace(/\s+/g, ' ').trim().slice(0, 200);

  if (lower.includes('just a moment') || lower.includes('cloudflare') || lower.includes('cf-error')) {
    return new UpstreamError('rate_limit', '上游被 Cloudflare 拦截（限流或人机验证）', 8000);
  }
  if (status === 429 || /rate.?limit|too many|too frequent|请求过于频繁|限频|稍后再试|操作频繁/.test(lower)) {
    return new UpstreamError('rate_limit', brief() || '上游限频', 5000);
  }
  if (status === 401 || /token_expired|token_invalid|invalid_token|unauthorized|登录已过期|请重新登录/.test(lower)) {
    return new UpstreamError('auth', brief() || '上游鉴权失败');
  }
  if (status === 403) {
    return new UpstreamError('forbidden', brief() || '上游拒绝访问');
  }
  if (/model_not_found|no such model|unknown model|模型不存在|不支持该模型/.test(lower)) {
    return new UpstreamError('model_not_found', brief() || '模型不存在');
  }
  if (/content.?blocked|sensitive|违规|审核不通过|内容政策/.test(lower)) {
    return new UpstreamError('content_blocked', brief() || '内容被拦截');
  }
  if (status >= 500) {
    return new UpstreamError('upstream', brief() || `上游 HTTP ${status}`);
  }
  if (status >= 400) {
    return new UpstreamError('client', brief() || `上游 HTTP ${status}`);
  }
  return new UpstreamError('upstream', brief() || '上游错误');
}

module.exports = { UpstreamError, classify, KINDS };
