'use strict';
const { randomUUID } = require('node:crypto');
const { upstreamError } = require('./errors');
const BASE = 'https://www.doubao.com';
const PARAMS = { aid: '497858', real_aid: '497858', device_platform: 'web', doubao_device_platform: 'web', version_code: '20800', language: 'zh', samantha_web: '1', 'use-olympus-account': '1', pkg_type: 'release_version', web_platform: 'browser' };
const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/147.0.0.0 Safari/537.36';

class DoubaoSession {
  constructor(cookies, options = {}) {
    this.cookies = { ...cookies };
    this.fetcher = options.fetcher || fetch;
    this.readyAt = 0;
    this.pending = null;
    this.device = { webId: '', ttwid: '' };
  }

  deviceQuery() {
    const out = {};
    if (this.device.webId) {
      out.web_id = this.device.webId;
      out.device_id = this.device.webId;
      out.tea_uuid = this.device.webId;
    }
    if (this.device.ttwid) out.ttwid = this.device.ttwid;
    if (this.cookies && this.cookies.s_v_web_id) out.fp = String(this.cookies.s_v_web_id);
    try { out.tz_name = Intl.DateTimeFormat().resolvedOptions().timeZone; } catch {}
    return out;
  }

  buildUrl(path, params = {}) {
    const url = new URL(path, BASE);
    if (url.origin !== BASE) throw new Error('请求主机不匹配');
    url.search = new URLSearchParams({ ...PARAMS, ...this.deviceQuery(), ...params }).toString();
    return url;
  }

  headers(extra = {}) {
    return {
      'Content-Type': 'application/json',
      'Agw-Js-Conv': 'str',
      Origin: BASE,
      Referer: `${BASE}/`,
      'User-Agent': UA,
      Cookie: Object.entries(this.cookies).map(([k, v]) => `${k}=${v}`).join('; '),
      ...extra,
    };
  }

  async request(path, body, params = {}, extraHeaders = {}) {
    const url = this.buildUrl(path, params);
    const response = await this.fetcher(url, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'error',
      headers: this.headers(extraHeaders),
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    if (!response.ok) {
      const text = await response.text();
      const e = new Error(`豆包请求失败（HTTP ${response.status}）`);
      e.status = response.status;
      e.upstream = text.slice(0, 200);
      throw e;
    }
    return response;
  }

  async json(path, body, params) {
    const response = await this.request(path, body, params);
    let value;
    try { value = JSON.parse(await response.text()); } catch { throw new Error('豆包返回的不是 JSON'); }
    if ((value.code !== undefined && value.code !== 0) || value.message === 'error') {
      const inner = value.data || {};
      const code = Number(value.error_code ?? value.code ?? inner.error_code);
      const e = new Error(String(value.error_msg || inner.description || value.message || '豆包返回错误').slice(0, 240));
      e.upstreamCode = code;
      e.status = code === 13 || code === 710012000 || code === 710012001 ? 401 : code === 710012004 ? 429 : code === 710022004 ? 403 : 502;
      e.code = code === 710022004 ? 'captcha_required' : 'upstream_error';
      throw e;
    }
    if (!value.data || typeof value.data !== 'object') throw new Error('豆包响应缺少 data 字段');
    return value.data;
  }

  async ready() {
    if (Date.now() - this.readyAt < 60000) return this.identity;
    if (!this.pending) this.pending = this.initialize().finally(() => { this.pending = null; });
    return this.pending;
  }

  async initialize() {
    const identity = await this.json('/passport/account/info/v2/', undefined, { account_sdk_source: 'web', sdk_version: '2.2.5' });
    const uid = String(identity.user_id_str ?? identity.user_id ?? '');
    if (!uid || uid === '0' || identity.is_visitor_account) { const e = new Error('豆包登录态已失效'); e.status = 401; e.signIn = 'expired'; throw e; }
    const launch = await this.json('/alice/user/launch', {});
    const launchWebId = String(launch.config?.web_id ?? launch.web_id ?? '');
    this.device = {
      webId: /^[1-9]\d*$/.test(launchWebId) ? launchWebId : '',
      ttwid: String(launch.config?.ttwid ?? launch.ttwid ?? ''),
    };
    this.uid = uid;
    this.bot = String(launch.assistant_bot_id || '');
    this.identity = { uid, name: String(identity.screen_name || identity.name || uid), bot: this.bot };
    this.launch = launch;
    this.readyAt = Date.now();
    return this.identity;
  }

  async fetchModelCatalog() {
    await this.ready();
    const brief = await this.json('/alice/slot/action_bar_v3/brief_list', { language_code: 'zh', bot_id: this.identity.bot });
    const { parseModels, parseSsrModels } = require('./models');
    let catalog = parseModels(brief);
    if (catalog) return { catalog, source: 'live' };
    const response = await this.request('/chat', undefined, {}, { Accept: 'text/html' });
    catalog = parseSsrModels(await response.text());
    if (!catalog) { const error = new Error('SSR 页面中未解析到 office 模型菜单'); error.code = 'MODEL_MENU_EMPTY'; throw error; }
    return { catalog, source: 'ssr' };
  }

  async openCompletion(body, { signal, connectTimeoutMs = 60000, params } = {}) {
    await this.ready();
    const url = this.buildUrl('/chat/completion', params);
    const connectAbort = new AbortController();
    const timer = setTimeout(() => {
      connectAbort.abort(Object.assign(new Error('连接豆包超时'), { code: 'UPSTREAM_CONNECT_TIMEOUT' }));
    }, connectTimeoutMs);
    const requestSignal = signal && typeof AbortSignal.any === 'function'
      ? AbortSignal.any([signal, connectAbort.signal])
      : connectAbort.signal;
    let response;
    try {
      response = await this.fetcher(url, {
        method: 'POST',
        redirect: 'error',
        signal: requestSignal,
        headers: this.headers({ Accept: 'text/event-stream' }),
        body: JSON.stringify(body),
      });
    } finally {
      clearTimeout(timer);
    }
    if (!response.ok) {
      const text = await response.text();
      let payload;
      try { payload = JSON.parse(text); } catch { payload = { message: text.slice(0, 300) }; }
      const error = upstreamError(payload, response.status);
      error.upstreamCode = payload?.error?.code ?? payload?.error_code ?? payload?.code;
      const retryAfter = response.headers && typeof response.headers.get === 'function' ? response.headers.get('retry-after') : '';
      if (retryAfter) error.retryAfter = retryAfter;
      if (error.signIn) this.readyAt = 0;
      throw error;
    }
    return response;
  }

  async im(path, cmd, key, body, { timeoutMs = 5000 } = {}) {
    const url = this.buildUrl(path);
    const response = await this.fetcher(url, {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(timeoutMs),
      headers: this.headers({ 'Content-Type': 'application/json; encoding=utf-8' }),
      body: JSON.stringify({ cmd, sequence_id: randomUUID(), channel: 2, version: '1', uplink_body: { [key]: body } }),
    });
    const text = await response.text();
    let data;
    try { data = JSON.parse(text); } catch { throw new Error('豆包会话接口返回的不是 JSON'); }
    if (!response.ok || data.status_code !== 0) {
      throw new Error(`豆包会话接口失败：${data.status_desc || `HTTP ${response.status}`}（${data.status_code ?? response.status}）`);
    }
    if (!data.downlink_body) throw new Error('豆包会话接口缺少响应数据');
    return data.downlink_body;
  }

  async deleteConversation(conversationId) {
    if (!conversationId) return false;
    const data = await this.im(
      '/im/conversation/batch_del_user_conv',
      4171,
      'batch_delete_user_conversation_uplink_body',
      { conversation_id: [String(conversationId)], delete_all: false, conversation_type: 3 },
      { timeoutMs: 5000 },
    );
    const result = data?.batch_delete_user_conversation_downlink_body?.result;
    return Boolean(result && result[String(conversationId)] === true);
  }

  async sendCompletion(body, { timeoutMs = 300000, signal } = {}) {
    await this.ready();
    const url = this.buildUrl('/chat/completion');
    const controller = new AbortController();
    let onAbort = null;
    const timer = setTimeout(() => {
      const error = Object.assign(new Error('豆包绘画请求超时'), { code: 'UPSTREAM_TIMEOUT' });
      controller.abort(error);
    }, timeoutMs);
    if (signal) {
      if (signal.aborted) controller.abort(signal.reason || Object.assign(new Error('请求已取消'), { code: 'ABORTED' }));
      else {
        onAbort = () => controller.abort(signal.reason || Object.assign(new Error('请求已取消'), { code: 'ABORTED' }));
        signal.addEventListener('abort', onAbort, { once: true });
      }
    }
    try {
      const response = await this.fetcher(url, {
        method: 'POST',
        redirect: 'error',
        signal: controller.signal,
        headers: this.headers({ Accept: 'text/event-stream' }),
        body: JSON.stringify(body),
      });
      const text = await response.text();
      const header = (name) => (response.headers && typeof response.headers.get === 'function' ? response.headers.get(name) || '' : '');
      return {
        status: response.status,
        ok: Boolean(response.ok),
        contentType: header('content-type'),
        retryAfter: header('retry-after'),
        text,
      };
    } finally {
      clearTimeout(timer);
      if (onAbort && signal) signal.removeEventListener('abort', onAbort);
    }
  }
}

function parseCookieHeader(text) {
  const result = {}; const source = String(text || '').replace(/^\s*cookie\s*:\s*/i, '');
  for (const part of source.split(';')) { const index = part.indexOf('='); if (index <= 0) continue; const key = part.slice(0, index).trim(), value = part.slice(index + 1).trim(); if (key) result[key] = value; }
  return result;
}

function normalizeHostCookies(cookies) {
  const out = {};
  if (Array.isArray(cookies)) {
    for (const c of cookies) if (c && c.name && c.value != null) out[String(c.name)] = String(c.value);
  } else if (cookies && typeof cookies === 'object') {
    for (const [k, v] of Object.entries(cookies)) if (typeof v === 'string' || typeof v === 'number') out[k] = String(v);
  }
  return out;
}

async function validateCookies(cookies, options) {
  const jar = typeof cookies === 'string' ? parseCookieHeader(cookies) : normalizeHostCookies(cookies);
  if (!jar.sessionid && !jar.sessionid_ss) throw new Error('Cookie 里没有 sessionid 或 sessionid_ss');
  const session = new DoubaoSession(jar, options);
  const identity = await session.ready();
  return { ...identity, cookies: jar };
}

module.exports = { BASE, PARAMS, DoubaoSession, parseCookieHeader, normalizeHostCookies, validateCookies };
