'use strict';
const { detectQuotaWall } = require('./quota-wall');

class ProviderError extends Error {
  constructor(message, status = 502, code = 'upstream_error', extra = {}) {
    super(message);
    this.name = 'ProviderError';
    this.status = status;
    this.code = code;
    Object.assign(this, extra);
  }
}

const CODE_MAP = {
  710012000: [401, 'sign_in_required'],
  710012001: [401, 'sign_in_expired'],
  710010202: [400, 'invalid_param'],
  710020202: [400, 'invalid_param'],
  710022004: [403, 'captcha_required'],
  710012004: [429, 'rate_limited'],
  710010702: [403, 'checkin_rejected'],
  13: [401, 'sign_in_expired'],
};

const CODE_HINT = {
  captcha_required: '豆包要求人工验证：打开 https://www.doubao.com/chat/ 手动发一句话，过掉验证后再试。',
  invalid_param: '豆包拒绝了请求参数。',
  rate_limited: '豆包侧限流，稍等一会儿再试。',
  checkin_rejected: '签到只能在豆包电脑版完成，网页接口会被服务端拒绝。',
};

function readDecision(payload) {
  const raw = payload?.extra?.decision ?? payload?.decision;
  if (typeof raw === 'string') {
    try { return JSON.parse(raw); } catch { return undefined; }
  }
  if (raw && typeof raw === 'object') return raw;
  return undefined;
}

function isChallenge(code, payload) {
  if (code === 710022004) return true;
  if (code !== 710012004) return false;
  return readDecision(payload) !== undefined;
}

function challengeHint(payload) {
  const decision = readDecision(payload);
  const subtype = String(decision?.subtype ?? '');
  if (/device|session|fingerprint/i.test(subtype)) {
    return '这次请求缺设备标识，被判定成异常会话。重新登录一次插件（用浏览器登录或粘贴完整 Cookie）通常就好了，去网页点验证没用。';
  }
  if (/rate|frequen|speed/i.test(subtype)) {
    return '请求太密被限流了。停几分钟再用，期间别一直重试——越试恢复越慢。';
  }
  return CODE_HINT.captcha_required;
}

function upstreamError(payload, fallbackStatus) {
  const inner = payload?.data && typeof payload.data === 'object' ? payload.data : undefined;
  const code = payload?.error?.code ?? payload?.error_code ?? payload?.code ?? inner?.error_code ?? inner?.code;
  const message = payload?.error?.message ?? payload?.error_msg
    ?? inner?.description ?? inner?.error_msg ?? inner?.message
    ?? payload?.message ?? payload?.msg
    ?? '豆包返回未知错误';
  const mapped = CODE_MAP[code] || (inner?.error_code ? CODE_MAP[inner.error_code] : undefined);
  const [status, ourCode] = mapped || [fallbackStatus || 502, 'upstream_error'];
  const challenge = isChallenge(Number(code ?? inner?.error_code), payload);
  const effectiveCode = challenge ? 'captcha_required' : ourCode;
  const hint = challenge ? challengeHint(payload) : CODE_HINT[ourCode];
  const text = hint ? `${message}（${hint}）` : String(message);
  const error = new ProviderError(text.slice(0, 500), status, effectiveCode);
  if (challenge) error.challengeSubtype = String(readDecision(payload)?.subtype ?? '');
  if (ourCode === 'sign_in_required' || ourCode === 'sign_in_expired') error.signIn = 'expired';
  return error;
}

function quotaWallError(text) {
  const hit = detectQuotaWall(text);
  if (!hit) return null;
  const error = new ProviderError(String(text).trim().slice(0, 300), 429, 'quota_exhausted');
  if (hit.resetsAt) error.resetsAt = hit.resetsAt;
  return error;
}

module.exports = { ProviderError, upstreamError, quotaWallError, CODE_MAP };
