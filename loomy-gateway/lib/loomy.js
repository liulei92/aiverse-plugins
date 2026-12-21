'use strict';

/**
 * Loomy 协议核心（P1 范围：账号域签名登录、会话请求、模型目录、请求适配纯函数）。
 *
 * 请求形态移植自：
 *   - Loomy 2.0 桌面客户端的模型请求头与账号域签名（见下）
 *   - aimod-cc/agent2api 的 providers/loomy（MIT）
 *   - magpie-community/plugins packages/loomy@0.1.19（提交 e1a7017，对照树 b2116249）
 *
 * 端点（全部由上游提交核实）：
 *   POST {account}/login/phone/sendMsgCode   发短信验证码（HMAC-SHA1 签名）
 *   POST {account}/login/phone/checkCode     校验验证码换 session（14 天）
 *   GET  {gateway}/api/v1/models             模型目录
 *   POST {gateway}/api/v1/chat/completions   对话
 *   POST {gateway}/api/v1/images/generations 生图
 *   GET  {gateway}/api/v2/points/records     积分记录（含双钱包余额）
 *   POST {web}/api/workspace/points/daily-check-in  每日签到（要网页会话 Cookie）
 */

const crypto = require('crypto');

const env = (name, fallback) => {
  const v = process.env[name];
  const text = typeof v === 'string' ? v.trim() : '';
  return text ? text.replace(/\/+$/, '') : fallback;
};

// 积分/模型/对话网关
const integrationBase = () => env('LOOMY_POINTS_BASE_URL', 'https://loomyad.xunfei.cn');
// 账号域（讯飞 CAccount）；签名常量是客户端安装包内置值，只在此处使用
const xfyunBase = () => env('LOOMY_XFYUN_BASE_URL', 'https://account.xfinfr.com');
// 网页域：上游 0.1.19 把每日签到接口接在这里（本地已核实每日额度不靠它，见下面注释）
const webBase = () => env('LOOMY_WEB_BASE_URL', 'https://loomy.xunfei.cn');
const accessKeyId = () => env('LOOMY_XFYUN_ACCESS_KEY_ID', '2thryby66wxi53sk');
const accessKeySecret = () => env('LOOMY_XFYUN_ACCESS_KEY_SECRET', 'zsak6eadrbawz683wf5r3m2snrwj868r');
const appId = () => env('LOOMY_XFYUN_APP_ID', 'GM3LOOMY');
const modelBase = () => `${integrationBase()}/api/v1`;

// 业务码：000000 成功；020002 / 100002 登录态失效
const OK = '000000';
const AUTH_CODES = new Set(['020002', '100002']);
const REQUEST_TIMEOUT = 20_000;

// 客户端登录时申请的时长（14 天）；服务端不提供续期
const SESSION_TTL = 14 * 86400e3;

const CLIENT_VERSION = '2.0.0';
const KERNEL = 'pi/1.4.0';

// ── 账号域签名 ────────────────────────────────────────────────

function escapeSegment(segment) {
  return encodeURIComponent(segment).replace(
    /[!'()*]/g,
    (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase(),
  );
}

function escapedPath(path) {
  let clean = path.startsWith('/') ? path : `/${path}`;
  if (clean.length > 1 && clean.endsWith('/')) clean = clean.slice(0, -1);
  return clean.split('/').map(escapeSegment).join('/');
}

function contentMD5(bodyString) {
  if (!bodyString) return '';
  return crypto.createHash('md5').update(bodyString).digest('base64');
}

/** 九段待签串；后两段（签名头、规范头）在此场景恒为空。 */
function stringToSign(method, path, bodyString, date, nonce) {
  return [
    String(method).toUpperCase(),
    escapedPath(path),
    '',
    contentMD5(bodyString),
    'application/json',
    date,
    nonce,
    '',
    '',
  ].join('\n');
}

/** 构建签名头；date/nonce 可注入，便于离线测试固定比对。 */
function signHeaders(method, path, bodyString, opts) {
  const o = opts || {};
  const date = o.date || new Date().toUTCString();
  const nonce = o.nonce || crypto.randomUUID();
  const signature = crypto
    .createHmac('sha1', accessKeySecret())
    .update(stringToSign(method, path, bodyString, date, nonce))
    .digest('base64');
  const headers = {
    Authorization: `account ${accessKeyId()}:${signature}`,
    Date: date,
    Nonce: nonce,
    'Content-Type': 'application/json',
  };
  const md5 = contentMD5(bodyString);
  if (md5) headers['Content-MD5'] = md5;
  return headers;
}

/** 客户端 `_makeBase()` 信封。 */
function makeBase() {
  const trace =
    [...crypto.createHash('md5').update(crypto.randomUUID()).digest().slice(0, 16)]
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  return {
    appid: appId(),
    modelid: 'Web',
    version: '1.0.0',
    devid: 'web',
    ua: 'Loomy|Desktop|Electron|macOS',
    traceid: trace,
  };
}

// ── 响应解析 ──────────────────────────────────────────────────

const codeOf = (payload) => String((payload && payload.code) || '').trim();
const messageOf = (payload) =>
  String((payload && (payload.desc || payload.message)) || '').trim();

function expired(message) {
  const err = new Error(message || 'Loomy 登录态已失效，请重新登录');
  err.signIn = 'expired';
  return err;
}

function httpError(status, said) {
  const words = String(said == null ? '' : said)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 200);
  return new Error(`Loomy 账号接口返回 HTTP ${status}${words ? `：${words}` : ''}`);
}

/**
 * 401/403 只有带登录失效业务码才算 session 结束。
 * 不带码的多是代理/防火墙拦了这次请求，账号保留有效。
 */
function deniedText(status, said) {
  const words = String(said == null ? '' : said)
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 300);
  return `Loomy 网关返回 HTTP ${status}，不是登录失效（Loomy 的登录失效是 HTTP 200 加业务码 100002），多半是代理或网络拦截了这次请求${words ? `：${words}` : ''}`;
}

function beijingDate(ts) {
  const d = new Date((ts || Date.now()) + 8 * 3600e3);
  return `${d.getUTCMonth() + 1} 月 ${d.getUTCDate()} 日`;
}

/** 北京时间的 YYYY-MM-DD；签到接口的 businessDate 要它，与本机时区无关。 */
function businessDate(ts) {
  return new Date((ts || Date.now()) + 8 * 3600e3).toISOString().slice(0, 10);
}

/** 失效提示里带上这次登录的日期；粘贴登录不知道日期就不提。 */
function lapsedText(account, said) {
  const at = Number(account && account.signedInAt);
  const when = Number.isFinite(at) && at > 0 ? `；这次登录在 ${beijingDate(at)}` : '';
  return `Loomy 登录态已失效（${said || 'code=100002'}${when}），请重新登录`;
}

// ── 账号域请求 ────────────────────────────────────────────────

/** 一次签名 POST；body 只序列化一次，签名覆盖实际发送的字节。 */
async function signedPost(pathname, body) {
  const bodyString = JSON.stringify(body);
  let res;
  try {
    res = await fetch(xfyunBase() + pathname, {
      method: 'POST',
      headers: signHeaders('POST', pathname, bodyString),
      body: bodyString,
      signal: AbortSignal.timeout(REQUEST_TIMEOUT),
    });
  } catch (e) {
    throw new Error(`连不上 Loomy 账号接口：${(e && e.message) || e}`);
  }
  const payload = await res.json().catch(() => null);
  if (!payload) throw new Error(`Loomy 账号接口返回了无法解析的内容（HTTP ${res.status}）`);
  if (!res.ok) throw httpError(res.status, messageOf(payload) || JSON.stringify(payload).slice(0, 200));
  return payload;
}

/** 手机号按客户端规则归一：去空白与横线、剥 +86 / 86，必须为中国大陆 11 位。 */
function normalizePhone(raw) {
  const trimmed = String(raw == null ? '' : raw).replace(/[\s-]/g, '');
  let digits = trimmed.replace(/^\+86/, '');
  if (digits.length === 13 && digits.startsWith('86')) digits = digits.slice(2);
  if (/^1[3-9]\d{9}$/.test(digits)) return digits;
  return null;
}

function maskPhone(phone) {
  const text = String(phone || '');
  if (text.length !== 11) return text;
  return `${text.slice(0, 3)}****${text.slice(-4)}`;
}

/** 发验证码，返回 msgid（后续校验用，5 分钟有效）。 */
async function sendMsgCode(phone) {
  const payload = await signedPost('/login/phone/sendMsgCode', {
    base: makeBase(),
    param: { ccode: '86', phone, expire: 300 },
  });
  const code = codeOf(payload);
  if (code !== OK) throw new Error(`验证码发送失败：${messageOf(payload) || 'code=' + code}`);
  const msgid = payload && payload.data && payload.data.msgid;
  if (!msgid) throw new Error('验证码已发送，但上游没有返回 msgid');
  return { msgid: String(msgid) };
}

/** 校验验证码换 session；返回 { session, userId }。 */
async function checkCode(phone, mcode, msgid) {
  const payload = await signedPost('/login/phone/checkCode', {
    base: makeBase(),
    param: { ccode: '86', phone, mcode: String(mcode), msgid, expire: SESSION_TTL / 1000 },
  });
  const code = codeOf(payload);
  if (AUTH_CODES.has(code)) throw new Error('登录失败：登录态已失效，请重新获取验证码');
  if (code !== OK) throw new Error(`登录失败：${messageOf(payload) || 'code=' + code}`);
  const session = String((payload.data && payload.data.session) || '').trim();
  if (!session) throw new Error('登录成功但上游没有返回 session');
  return {
    session,
    userId: String((payload.data && payload.data.userid) || ''),
    signedInAt: Date.now(),
  };
}

// ── 会话请求与客户端身份头 ────────────────────────────────────

/**
 * `X-Loomy-Device-ID`：客户端每次安装一个，按账号稳定派生，让一个账号
 * 始终看起来是同一台机器。没有 userId 时不发这个头（上游同样处理）。
 */
function deviceIdOf(userId) {
  const who = String(userId || '').trim();
  if (!who) return '';
  const h = crypto.createHash('sha256').update(`loomy-device:${who}`).digest('hex');
  const v = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `desktop-${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${v}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

const hex = (n) => crypto.randomUUID().replace(/-/g, '').slice(0, n);

/** 对话与生图共用的客户端身份头；生图不带 Kernel，带用途标记。 */
function clientHeaders(account, options) {
  const o = options || {};
  const device = (account && account.deviceId) || deviceIdOf(account && account.userId);
  const headers = {
    'X-Loomy-Client': `loomy-desktop/${CLIENT_VERSION}`,
    traceparent: `00-${hex(32)}-${hex(16)}-01`,
    TurnId: crypto.randomUUID(),
  };
  if (o.kernel !== false) headers['X-Loomy-Kernel'] = KERNEL;
  if (o.purpose) headers['X-Loomy-Request-Purpose'] = String(o.purpose);
  if (device) headers['X-Loomy-Device-ID'] = device;
  return headers;
}

// ── 对话标识头（chatid / msgid）──────────────────────────────

// 客户端 2.0.2 起在对话请求上带 chatid（同一对话每轮相同）与 msgid（每次新生成），
// 上游 0.1.23 / #2779。宿主每个请求带当前会话 id（X-AiCode-Session-Id），它跟账号
// 一起哈希成一个 UUID，不回传原值；没带会话头的请求，同一账号共用一个随机 UUID。
const CONVERSATION_HEADERS = ['x-aicode-session-id', 'x-session-id', 'x-session-affinity'];
const loneChats = new Map();

/** 由对话标识与账号派生一个 v4 形状的 UUID（上游同款算法）。 */
function uuidOf(seed, who) {
  const b = crypto
    .createHash('sha256')
    .update('loomy chat\0')
    .update(String(who))
    .update('\0')
    .update(String(seed))
    .digest()
    .subarray(0, 16);
  b[6] = (b[6] & 0x0f) | 0x40;
  b[8] = (b[8] & 0x3f) | 0x80;
  const x = b.toString('hex');
  return `${x.slice(0, 8)}-${x.slice(8, 12)}-${x.slice(12, 16)}-${x.slice(16, 20)}-${x.slice(20)}`;
}

/** chatid + msgid；headers 是 Node 收到的请求头（键已小写）。 */
function chatHeaders(account, headers) {
  const h = headers || {};
  const who = String((account && (account.userId || account.uid)) || '');
  const named = CONVERSATION_HEADERS.map((k) => (typeof h[k] === 'string' ? h[k].trim() : '')).find(Boolean);
  let chatid;
  if (named) chatid = uuidOf(named, who);
  else {
    if (!loneChats.has(who)) loneChats.set(who, crypto.randomUUID());
    chatid = loneChats.get(who);
  }
  return { chatid, msgid: crypto.randomUUID() };
}

/** 读响应体：返回 { text, unread }。读失败不是空响应，不能伪装成厂商没说话（上游 0.1.20 / #2342）。 */
async function readReply(res) {
  try {
    return { text: await res.text() };
  } catch (e) {
    const unread = e instanceof Error && e.message ? e.message : String(e);
    return { text: '', unread };
  }
}

/** 一次带 session 的网关请求；401/403 按业务码判定登录态。 */
async function tokenRequest(method, path, session, body, options) {
  const o = options || {};
  const text = String(session || '').trim();
  if (!text) throw expired('Loomy 账号缺少 session，请重新登录');
  const headers = { token: text, Authorization: `Bearer ${text}` };
  const init = { method, headers, signal: o.signal || AbortSignal.timeout(REQUEST_TIMEOUT) };
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(integrationBase() + path, init);
  } catch (e) {
    if (e && (e.name === 'AbortError' || e.name === 'TimeoutError')) throw e;
    throw new Error(`连不上 Loomy 网关：${(e && e.message) || e}`);
  }
  const { text: replyText, unread } = await readReply(res);
  // 401/403 读不出来时没有业务码可言，仍算网关拒绝而不是登录失效
  if (unread && (res.status === 401 || res.status === 403)) {
    throw new Error(deniedText(res.status, `响应读不出来：${unread}`));
  }
  if (unread) throw new Error(`Loomy 接口返回 HTTP ${res.status}，响应读不出来：${unread}`);
  let payload = null;
  try {
    payload = JSON.parse(replyText);
  } catch (e) {
    payload = null;
  }
  if (res.status === 401 || res.status === 403) {
    if (AUTH_CODES.has(codeOf(payload))) throw expired(messageOf(payload) || `code=${codeOf(payload)}`);
    throw new Error(deniedText(res.status, messageOf(payload) || replyText));
  }
  if (!res.ok) throw httpError(res.status, payload ? messageOf(payload) : replyText.slice(0, 200));
  if (!payload) throw new Error('Loomy 网关返回了无法解析的内容');
  return payload;
}



// ── 每日签到（网页域）───────────────────────────────────

const CHECKIN_PATH = '/api/workspace/points/daily-check-in';

// 上游 plugins#2489 称网关 first-login 回成功却不发当日积分、入账靠下面这个网页接口。
// 本账号池不成立：2026-12-18 用户确认 Loomy 客户端多日未开、插件（1.0.1 起）也从没
// 发过签到请求，而每日赠送积分每天自己回到 5000——这跟上游签到回答里的
// `amount: 5000` 与目录里的 `dailyLimitPoints: 5000` 是同一个数，说明厂商按日自动
// 重置，上游把「调用前后无差」误读成了「这个接口不发积分」。上游旧版正是拿余额差
// 判 claimed/done，当天已自动入账时差值恒为 0。
// first-login 依旧不调（无论有没有用都是多余的一次写请求）；下面的网页签到保留为
// 手动入口：幂等、无 cookie 不发请求、失败不动登录态，但它在自动额度之外还会不会
// 另给一笔尚未验证（验证法：零点后刷新看到 5000 → 点签到 → 再刷一次看是不是变 10000）。
const NO_WEB_SESSION =
  '未签到：Loomy 的每日签到要用网页会话 loomy_web_session，这个账号没有。请在 loomy.xunfei.cn 网页登录，从浏览器 Cookie 复制 loomy_web_session 的值，再在账号菜单里填入（客户端登录的 session 不能代替它）';

/**
 * 归一网页会话：允许粘整串 Cookie 或只粘值；含空白、分号、引号与控制
 * 字符的不当合法值（避免把整段 Cookie 头当值发出去）。
 */
function webSessionOf(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  const named = /(?:^|;\s*)loomy_web_session=([^;]*)/.exec(s);
  const v = (named ? named[1] : s).trim();
  if (!v || /[\s;,"\\\x00-\x1f\x7f]/.test(v)) return '';
  return v;
}

/** 签到被拒时回答里说了什么：有结构化字段就拼字段，否则取正文前 200 字。 */
function webSaid(payload, text) {
  const e = payload && payload.error;
  const words = [
    typeof e === 'string' ? e : e && e.code,
    e && e.message,
    payload && payload.code,
    payload && payload.message,
    payload && payload.msg,
  ]
    .filter((x) => (typeof x === 'string' && x.trim()) || typeof x === 'number')
    .map((x) => String(x).trim());
  if (words.length) return [...new Set(words)].join(' ');
  const said = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
  return said.length > 200 ? `${said.slice(0, 200).trimEnd()}…` : said;
}

/**
 * 发一次网页签到，返回原始回答（判定交给 checkinOutcome，便于离线测）。
 * redirect 手动跟随：跳到登录页本身就是「会话失效」的回答。
 */
async function dailyCheckIn(webSession, options) {
  const o = options || {};
  const cookie = webSessionOf(webSession);
  if (!cookie) {
    const err = new Error(NO_WEB_SESSION);
    err.code = 'no_web_session';
    throw err;
  }
  const date = o.businessDate || businessDate();
  let res;
  try {
    res = await fetch(webBase() + CHECKIN_PATH, {
      method: 'POST',
      headers: { Cookie: `loomy_web_session=${cookie}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ businessDate: date }),
      redirect: 'manual',
      signal: o.signal || AbortSignal.timeout(REQUEST_TIMEOUT),
    });
  } catch (e) {
    if (e && (e.name === 'AbortError' || e.name === 'TimeoutError')) throw e;
    throw new Error(`连不上 Loomy 网页签到接口：${(e && e.message) || e}`);
  }
  const text = await res.text().catch(() => '');
  let payload = null;
  try {
    payload = JSON.parse(text);
  } catch (e) {
    payload = null;
  }
  return {
    status: res.status,
    redirected: res.status >= 300 && res.status < 400,
    payload,
    text,
    date,
  };
}

/**
 * 签到回答 → 结果。只有 `success:true` 且 `data.dailyCheckIn` 是
 * `status:"claimed"`、日期对得上，才算今天已签到。这个接口幂等，重复
 * 调用回答一模一样，分不出这一次是不是新领的，所以从不报 claimed。
 * 网页会话过期不影响网关 session（对话照走），这里只把签到报失败。
 */
function checkinOutcome(answer) {
  const a = answer || {};
  const payload = a.payload;
  const said = webSaid(payload, a.text);
  if (a.status === 401 || a.redirected) {
    return {
      outcome: 'failed',
      webSessionDead: true,
      message: `未签到：Loomy 网页签到返回 HTTP ${a.status}${a.redirected ? '（跳登录页）' : ''}，网页会话 loomy_web_session 多半已失效，请在网页重新登录后重新填入${said ? `（${said}）` : ''}`,
    };
  }
  if (a.status < 200 || a.status >= 300) {
    return { outcome: 'failed', message: `未签到：Loomy 网页签到返回 HTTP ${a.status}${said ? `：${said}` : ''}` };
  }
  const day = payload && payload.data ? payload.data.dailyCheckIn : null;
  if (payload && payload.success !== true) {
    return {
      outcome: 'failed',
      message: `未确认今日（${a.date}）签到：Loomy 回答 ${String(a.text || '').replace(/\s+/g, ' ').trim().slice(0, 200) || '空'}`,
    };
  }
  if (!day || day.status !== 'claimed' || day.businessDate !== a.date) {
    return {
      outcome: 'failed',
      message: `未确认今日（${a.date}）签到：Loomy 回答 ${String(a.text || '').replace(/\s+/g, ' ').trim().slice(0, 200) || '空'}`,
    };
  }
  const amount = toNum(day.amount);
  return {
    outcome: 'done',
    date: a.date,
    amount,
    until: typeof day.resetsAt === 'string' && day.resetsAt ? day.resetsAt : '',
    message: `今日（${a.date}）签到已确认${amount != null ? `：每日赠送 ${amount} 积分` : ''}`,
  };
}

// ── 请求体适配（纯函数，可离线测） ────────────────────────

/** 思考档折进客户端的 low / medium / high；更宽或未知的档位直接删掉。 */
function foldReasoning(body) {
  let changed = false;
  const fold = (v) => {
    if (v === 'minimal' || v === 'low') return 'low';
    if (v === 'medium') return 'medium';
    if (v === 'high' || v === 'max') return 'high';
    return null;
  };
  if (typeof body.reasoning_effort === 'string') {
    const folded = fold(body.reasoning_effort);
    if (folded !== body.reasoning_effort) {
      if (folded) body.reasoning_effort = folded;
      else delete body.reasoning_effort;
      changed = true;
    }
  }
  if (body.reasoning && typeof body.reasoning === 'object' && typeof body.reasoning.effort === 'string') {
    const folded = fold(body.reasoning.effort);
    if (folded !== body.reasoning.effort) {
      if (folded) body.reasoning.effort = folded;
      else delete body.reasoning.effort;
      changed = true;
    }
  }
  return changed;
}

/**
 * 只有旧版 deepseek 线（`deepseek-v4-flash` / `-0731`）读 `<image_base64>` 标记；
 * DeepSeek-V4.1-Flash 与 `-1017` 收 OpenAI `image_url`，转标记会变成纯文本。
 */
function prefersTagFormat(model) {
  const m = String(model || '')
    .toLowerCase()
    .replace(/^.*\//, '');
  return /^deepseek-v4-flash(?:-0731)?$/.test(m);
}

function toTagText(part) {
  const kind = String((part && part.type) || '').trim().toLowerCase();
  if (kind !== 'image_url' && kind !== 'input_image') return null;
  const url = typeof part.image_url === 'string' ? part.image_url : part.image_url && part.image_url.url;
  if (typeof url !== 'string' || !url.startsWith('data:')) return null;
  return `<image_base64>${url}</image_base64>`;
}

/** 把 data-URI 图片转成标记并并入相邻文本；返回转换数量。 */
function rewriteImagesToTags(body) {
  let converted = 0;
  for (const message of body.messages || []) {
    if (!Array.isArray(message.content)) continue;
    for (let i = message.content.length - 1; i >= 0; i--) {
      const tag = toTagText(message.content[i]);
      if (!tag) continue;
      message.content.splice(i, 1);
      const prev =
        i > 0 && message.content[i - 1] && message.content[i - 1].type === 'text'
          ? message.content[i - 1]
          : null;
      if (prev) prev.text += `\n${tag}`;
      else if (message.content[i] && message.content[i].type === 'text') {
        message.content[i].text = `${tag}\n${message.content[i].text}`;
      } else {
        message.content.splice(i, 0, { type: 'text', text: tag });
      }
      converted++;
    }
  }
  return converted;
}

// ── 模型目录 ──────────────────────────────────────────────────

/** 显示名尾部的点率 `(x3.0)` / `（x3.0）` 拆成独立字段。 */
function splitRateSuffix(name) {
  const trimmed = String(name == null ? '' : name).trimEnd();
  for (const [close, open] of [
    [')', '('],
    ['）', '（'],
  ]) {
    if (!trimmed.endsWith(close)) continue;
    const body = trimmed.slice(0, -1);
    const at = body.lastIndexOf(open);
    if (at < 0) continue;
    const inner = body.slice(at + 1).trim();
    if (!/^x\d+(\.\d+)?$/i.test(inner)) return { name: trimmed, rate: undefined };
    const bare = body.slice(0, at).trimEnd();
    return { name: bare || trimmed, rate: inner.toLowerCase() };
  }
  return { name: trimmed, rate: undefined };
}

const toNum = (v) => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() ? Number(v) : NaN;
  return Number.isFinite(n) ? n : null;
};

/** 目录行里声明的模态：嵌套的 `capabilities.input_modalities` 优先，扁平的 `input_modalities` 只补不减。 */
function modalitiesOf(entry) {
  const list = (...values) => {
    const v = values.find(Array.isArray);
    if (!v) return undefined;
    return [...new Set(v.filter((k) => typeof k === 'string').map((k) => k.trim().toLowerCase()).filter(Boolean))];
  };
  const inputs = list(
    entry && entry.capabilities && entry.capabilities.input_modalities,
    entry && entry.modalities && entry.modalities.input,
    entry && entry.architecture && entry.architecture.input_modalities,
  );
  const added = inputs ? undefined : list(entry && entry.input_modalities);
  const type = typeof (entry && entry.type) === 'string' ? String(entry.type).trim().toLowerCase() : '';
  const outputs =
    list(
      entry && entry.capabilities && entry.capabilities.output_modalities,
      entry && entry.modalities && entry.modalities.output,
      entry && entry.architecture && entry.architecture.output_modalities,
    ) ??
    (['image', 'video'].includes(type) ? [type] : undefined) ??
    list(entry && entry.output_modalities);
  return { inputs, outputs, added, type };
}

/** 上游目录条目 → 中间结构（models.js 再拼成 OpenAI 形状）。 */
function catalogEntry(entry) {
  const id = String((entry && entry.id) || '').trim();
  if (!id) return null;
  const caps = (entry && entry.capabilities) || {};
  const split = splitRateSuffix((entry && (entry.name || entry.display_name)) || id);
  const context = toNum(entry && (entry.context_window || entry.context_length));
  const output = toNum(entry && (entry.max_tokens || entry.max_output_tokens));
  const { inputs, outputs, added, type } = modalitiesOf(entry);
  const takes = [...new Set([...(inputs || []), ...(added || [])])];
  // 视频模型也可能行里没带 type，只写了 output_modalities: ["video"]，两个信号哪个说了都算；
  // 视频本网关不转发，拉目录时就滤掉。
  const makes = Array.isArray(outputs) ? outputs : [];
  const video = type === 'video' || makes.includes('video');
  const image = type === 'image' || (makes.includes('image') && !makes.includes('text'));
  return {
    id,
    name: split.name || id,
    rate: split.rate,
    context: context == null ? null : context,
    output: output == null ? null : output,
    toolCall: caps.function_calling === true,
    reasoning: caps.reasoning === true,
    // 能力位与模态列表取并：上游扁平的 input_modalities 会把能读图的 qwen-3.8-max 标成纯文本
    vision: caps.vision === true || takes.includes('image'),
    modelType: video ? 'video' : image ? 'image' : '',
  };
}

/** 拉实时目录；200 + 业务码非 0 视为拒绝（返回 null 由调用方保留缓存）。视频模型不收（本网关不转发 /videos）。 */
async function fetchCatalog(session) {
  const payload = await tokenRequest('GET', '/api/v1/models', session);
  const code = codeOf(payload);
  if (code && code !== OK) return null;
  const list = Array.isArray(payload && payload.data) ? payload.data : [];
  const entries = [];
  for (const item of list) {
    const entry = catalogEntry(item);
    if (entry && entry.modelType !== 'video') entries.push(entry);
  }
  return entries;
}

// ── 积分 ──────────────────────────────────────────────────────

const POINTS_PATH = '/api/v2/points/records?pageNo=1&pageSize=1&direction=debit&granularity=chat';

/**
 * 读双钱包。上游这个端点是「记录列表」，缺余额字段是常见情况：
 * 缺什么就留 null，调用方据此显示未知，不能当 0。
 */
async function fetchPoints(session) {
  const payload = await tokenRequest('GET', POINTS_PATH, session);
  const code = codeOf(payload);
  if (AUTH_CODES.has(code)) throw expired(messageOf(payload) || `code=${code}`);
  if (code !== OK) throw new Error(`积分查询失败：${messageOf(payload) || 'code=' + code}`);
  const data = (payload.data && payload.data.data) || payload.data || {};
  const daily = toNum(data.dailyBalance);
  const permanent = toNum(data.balance);
  const dailyLimit = toNum(data.dailyLimitPoints);
  const dailyRemaining = toNum(data.dailyRemainingPoints);
  const hasPair = dailyLimit != null && dailyRemaining != null;
  if (daily == null && permanent == null && !hasPair) {
    const err = new Error(`积分响应没有返回余额字段（${JSON.stringify(data).slice(0, 120)}）`);
    err.noBalance = true;
    throw err;
  }
  // 可用积分 = 每日剩余 + 永久；每日剩余优先用厂商自己的 dailyRemainingPoints
  const dailyLeft = hasPair ? Math.max(0, dailyRemaining) : daily == null ? null : Math.max(0, daily);
  const permanentLeft = permanent == null ? null : Math.max(0, permanent);
  const available =
    dailyLeft == null && permanentLeft == null ? null : (dailyLeft || 0) + (permanentLeft || 0);
  return {
    dailyBalance: daily,
    permanentBalance: permanent,
    dailyLimit,
    dailyRemaining,
    dailyLeft,
    permanentLeft,
    available,
    raw: data,
  };
}


module.exports = {
  INTEGRATION_BASE: integrationBase,
  XFYUN_BASE: xfyunBase,
  WEB_BASE: webBase,
  modelBase,
  OK,
  AUTH_CODES,
  REQUEST_TIMEOUT,
  SESSION_TTL,
  codeOf,
  messageOf,
  expired,
  escapedPath,
  contentMD5,
  stringToSign,
  signHeaders,
  makeBase,
  beijingDate,
  businessDate,
  lapsedText,
  deniedText,
  signedPost,
  normalizePhone,
  maskPhone,
  sendMsgCode,
  checkCode,
  deviceIdOf,
  clientHeaders,
  chatHeaders,
  uuidOf,
  readReply,
  tokenRequest,
  CHECKIN_PATH,
  NO_WEB_SESSION,
  webSessionOf,
  webSaid,
  dailyCheckIn,
  checkinOutcome,
  foldReasoning,
  prefersTagFormat,
  rewriteImagesToTags,
  splitRateSuffix,
  modalitiesOf,
  catalogEntry,
  fetchCatalog,
  fetchPoints,
  POINTS_PATH,
  toNum,
};