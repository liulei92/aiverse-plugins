import { randomBytes } from 'node:crypto';
import {
  CLOUD_HOSTED_PATTERNS,
  IOA_HOSTS,
  cliAgent,
  getRegion,
  type RegionConfig,
  type RegionId
} from './regions';

export interface SignIn {
  access: string;
  refresh: string;
  expires: number;
  refreshExpiresAt?: number;
  domain: string;
  tokenType: string;
  enterpriseId?: string;
  uid?: string;
  nickname?: string;
  source?: 'oauth' | 'desktop' | 'imported' | 'key';
  key?: string;
}

export interface AccountDraft {
  name: string;
  uid: string;
  nickname?: string;
  region: RegionId;
  domain?: string;
  enterpriseId?: string;
  enterpriseName?: string;
  kind: 'oauth' | 'api_key' | 'imported';
  access?: string;
  refresh?: string;
  key?: string;
  expiresAt?: number;
  refreshExpiresAt?: number;
  tokenType?: string;
  lastLoginAt?: number;
}

export interface CallOptions {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
  now?: number;
}

export interface EnterpriseInfo {
  id: string;
  name: string;
}

export interface AuthState {
  state: string;
  authUrl: string;
}

export interface ImportWho {
  uid?: string;
  nickname?: string;
  phoneNumber?: string;
  type?: string;
  enterpriseId?: string;
  enterpriseName?: string;
  lastLogin?: boolean;
}

export interface ImportSignIn {
  access: string;
  refresh: string;
  expires: number;
  refreshExpiresAt?: number;
  domain: string;
  tokenType: string;
  enterpriseId?: string;
  uid?: string;
  nickname?: string;
}

export type ImportCandidate =
  | { kind: 'signin'; signIn: ImportSignIn; who: ImportWho | null; region?: RegionId; build?: RegionId }
  | { kind: 'sealed'; build?: RegionId }
  | { kind: 'error'; error: string };

export type ImportResult =
  | { type: 'success'; account: AccountDraft }
  | { type: 'failed'; error: string; accountId?: string };

export type LoginPollResult =
  | { status: 'pending' }
  | { status: 'done'; account: AccountDraft };

export class WBError extends Error {
  code: string | number | null;
  status: number;
  said: string;

  constructor(message: string, code: string | number | null, status: number, said: string) {
    super(message);
    this.name = 'WBError';
    this.code = code;
    this.status = status;
    this.said = said;
  }
}

const STATUS_TEXT: Record<number, string> = {
  400: 'Bad Request',
  401: 'Unauthorized',
  403: 'Forbidden',
  404: 'Not Found',
  408: 'Request Timeout',
  425: 'Too Early',
  429: 'Too Many Requests',
  500: 'Internal Server Error',
  502: 'Bad Gateway',
  503: 'Service Unavailable',
  504: 'Gateway Timeout'
};

function statusText(status: number): string {
  return STATUS_TEXT[status] || `HTTP ${status}`;
}

const str = (value: unknown): string => (typeof value === 'string' ? value.trim() : '');

const isRecord = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);

const sealed = (value: unknown): boolean => isRecord(value) && Boolean(value.$wbEncrypted);

function timeoutSignal(ms: number, signal?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(ms);
  if (!signal) return timeout;
  const anyFn = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  return anyFn ? anyFn([signal, timeout]) : timeout;
}

export async function call(
  region: RegionConfig,
  method: string,
  pathName: string,
  headers: Record<string, string> = {},
  body?: unknown,
  options: CallOptions = {}
): Promise<unknown> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const res = await fetchImpl(region.endpoint + pathName, {
    method,
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      'User-Agent': `WorkBuddy/${region.appVersion}`,
      ...headers
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: timeoutSignal(options.timeoutMs ?? 30000, options.signal)
  });
  const text = await res.text();
  let env: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) env = parsed;
  } catch {
    // 非 JSON 响应按空对象处理，错误分支使用原文
  }
  const rawCode = typeof env.code === 'string' || typeof env.code === 'number' ? env.code : null;
  const codeNumber = Number.parseInt(String(env.code ?? ''), 10) || 0;
  if (!res.ok) {
    const errorObj = isRecord(env.error) ? env.error : null;
    const why =
      str(env.msg) || str(env.message) || str(errorObj?.message) || text.slice(0, 200) || statusText(res.status);
    const said = codeNumber ? str(env.msg) || `error ${codeNumber}` : str(env.msg) || statusText(res.status);
    throw new WBError(
      `${region.name}: ${why} (HTTP ${res.status}${rawCode ? `, code ${String(rawCode)}` : ''})`,
      rawCode,
      res.status,
      said
    );
  }
  if (codeNumber) {
    throw new WBError(
      `${region.name}: ${str(env.msg) || 'error'} (${String(env.code)})`,
      rawCode,
      res.status,
      str(env.msg) || `error ${codeNumber}`
    );
  }
  return env.data ?? null;
}

export interface ParsedWorkbuddyError {
  status: number;
  code: number | null;
  codes: number[];
  message: string;
  text: string;
  requestId: string;
}

export function parseWorkbuddyError(status: number, bodyText: string): ParsedWorkbuddyError {
  const text = String(bodyText ?? '');
  let parsed: unknown = null;
  try {
    parsed = JSON.parse(text);
  } catch {
    parsed = null;
  }
  const root = isRecord(parsed) ? parsed : null;
  const at = root && isRecord(root.error) ? root.error : root;
  const inner =
    at?.internal_code ??
    (root && typeof root.error === 'string' ? /^(\d{5}):/.exec(root.error)?.[1] : undefined);
  const rawCodes: unknown[] = [
    inner,
    at && isRecord(at.data) ? at.data.code : undefined,
    at?.code,
    root?.code,
    root && isRecord(root.data) ? root.data.code : undefined
  ];
  const codes = rawCodes
    .map((code) => (code === null || code === undefined || code === '' ? NaN : Number(code)))
    .filter((code) => Number.isFinite(code));
  const code = codes.find((item) => item !== 0) ?? null;
  let message = '';
  if (at && typeof at.message === 'string') message = at.message;
  else if (at && isRecord(at.data) && typeof at.data.msg === 'string') message = at.data.msg;
  else if (root && typeof root.error === 'string') message = root.error;
  else if (root && typeof root.msg === 'string') message = root.msg;
  else if (root && isRecord(root.data) && typeof root.data.msg === 'string') message = root.data.msg;
  else message = text.trim().slice(0, 200) || statusText(status);
  const requestIdCandidates = [
    root?.requestId,
    root?.request_id,
    at?.requestId,
    at?.request_id,
    at && isRecord(at.data) ? at.data.requestId : undefined,
    root && isRecord(root.data) ? root.data.requestId : undefined
  ];
  const requestId =
    requestIdCandidates.find((item): item is string => typeof item === 'string' && item.trim().length > 0)?.trim() ?? '';
  return { status, code, codes, message: message.trim() || statusText(status), text, requestId };
}

export function signInGone(error: unknown): boolean {
  if (!(error instanceof WBError)) return false;
  const said = `${error.said ?? ''} ${error.message ?? ''}`;
  return /invalid_grant/i.test(said) || ((Number(error.code) === 12153 || error.status === 401) && /revoked/i.test(said));
}

export function signInUnsure(error: unknown): boolean {
  if (!(error instanceof WBError) || signInGone(error)) return false;
  return [12153, 10000].includes(Number(error.code)) || (error.status < 500 && ![408, 425, 429].includes(error.status));
}

export function headerValue(headers: HeadersInit | undefined, name: string): string {
  if (!headers) return '';
  if (typeof (headers as Headers).get === 'function') return (headers as Headers).get(name) ?? '';
  if (Array.isArray(headers)) {
    for (const pair of headers as [string, string][]) {
      if (pair[0].toLowerCase() === name.toLowerCase()) return pair[1];
    }
    return '';
  }
  for (const [key, value] of Object.entries(headers as Record<string, string>)) {
    if (key.toLowerCase() === name.toLowerCase()) return String(value);
  }
  return '';
}

// 登录失效只认 invalid_token（挑战头）或正文登录文案；裸 401 不再一律算失效（上游 0.2.100）
export function isLoginExpiredResponse(_status: number, bodyText: string, headers?: HeadersInit): boolean {
  if (/invalid_token/i.test(headerValue(headers, 'www-authenticate'))) return true;
  return /重新登录|请登录|登录已失效|登录失效|sign in again|invalid_token|invalid_grant|revoked/i.test(
    String(bodyText ?? '')
  );
}

export const BARE_401_HINT =
  'WorkBuddy 回了不带 invalid_token 的 401：本次不消耗 refresh token，登录态保留';

// 裸 401：CDN/边缘回的 HTML 401 页，既无 WWW-Authenticate 的 invalid_token，也无 WorkBuddy 错误码。
// 它不代表 access token 被拒，不能花一次性的 refresh token（刷新失败可能 12153 吊销，plugins#2156）；
// 对齐上游 0.2.100：#3143。
export function isBareUnauthorized(status: number, bodyText: string, headers?: HeadersInit): boolean {
  if (status !== 401) return false;
  if (/invalid_token/i.test(headerValue(headers, 'www-authenticate'))) return false;
  if (parseWorkbuddyError(status, bodyText).codes.length > 0) return false;
  return /text\/html/i.test(headerValue(headers, 'content-type'));
}

export function windowOffset(text: string): number | null {
  const match = /\b(?:UTC|GMT)\s*([+-])\s*(\d{1,2})(?::?(\d{2}))?\b/i.exec(String(text ?? ''));
  if (!match) return null;
  const minutes = Number(match[2]) * 60 + Number(match[3] ?? 0);
  if (minutes > 14 * 60) return null;
  return match[1] === '-' ? -minutes : minutes;
}

export function windowReset(text: string): number {
  const source = String(text ?? '');
  const match =
    /reset at (\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(source) ||
    /将在\s*(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2}):(\d{2})/.exec(source);
  if (!match) return NaN;
  const offset = windowOffset(source);
  if (offset === null) return NaN;
  return (
    Date.UTC(
      Number(match[1]),
      Number(match[2]) - 1,
      Number(match[3]),
      Number(match[4]),
      Number(match[5]),
      Number(match[6])
    ) -
    offset * 60000
  );
}

export type WorkbuddyErrorKind =
  | 'auth_pending'
  | 'refresh_revoked'
  | 'refresh_unsure'
  | 'refused'
  | 'restricted'
  | 'exhausted'
  | 'offline'
  | 'bad_signature'
  | 'rate_limited'
  | 'unauthorized'
  | 'forbidden'
  | 'other';

export interface NormalizedWorkbuddyError {
  kind: WorkbuddyErrorKind;
  status: number;
  code: number | null;
  type: string;
  message: string;
  resetAt?: number;
  requestId?: string;
  offline?: { id: string; since: string; replacement: string };
  loginExpired: boolean;
  parsed: ParsedWorkbuddyError;
}

export const REFUSED_HINT =
  'WorkBuddy 判定该请求来自未授权渠道（11128）：请求的系统或助手消息里可能含其他 agent 的身份行，请检查客户端提示词后重试';
export const SYSTEM_FIRST_HINT =
  'WorkBuddy 要求对话首条消息是 system（11128）；网关会自动补一条默认 system 提示词，若仍失败请反馈';
export const RESTRICTED_HINT = 'WorkBuddy 以账号异常行为限制了该账号（11140），需在 WorkBuddy 申诉解除后才能恢复使用';
export const EXHAUSTED_HINT =
  'WorkBuddy 要求账号有有效套餐/额度，即使免费模型也一样（14018）；请检查账号额度或更换账号';
export const BAD_SIGNATURE_HINT = 'thinking 块签名与当前对话不匹配（11159）；请丢弃无签名 thinking 块或新开会话后重试';

const REFUSED_TEXT = /unapproved channel|illegal api invocation/i;
const RESTRICTED_TEXT =
  /account has been restricted due to unusual activity|账号存在异常行为|帳號存在異常行為|["']code["']\s*:\s*["']?11140(?![\d.])/i;
const EXHAUSTED_TEXT = /credits exhausted|额度已用尽|["']code["']\s*:\s*["']?14018(?![\d.])/i;
const BAD_SIGNATURE_TEXT =
  /thinking_signature_invalid|invalid\s+`?signature`?\s+in\s+`?thinking|block is bound to a different conversation|["']internal_code["']\s*:\s*["']?11159/i;

// 上游模型目录仍列出但已下线时返回 11166：model [x] is offline since <date> (replacement: <y>)
const OFFLINE_CODE = 11166;
const OFFLINE_TEXT =
  /model \[([^\]\s]{1,200})\] is offline(?:\s+since\s+([^\s()]{1,40}))?(?:\s*\(replacement:\s*([^\s()]{1,200})\))?/i;

export interface OfflineModelInfo {
  id: string;
  since: string;
  replacement: string;
  message: string;
}

export function offlineSaid(text: string, model = '', knownCodes: number[] = []): OfflineModelInfo | null {
  const raw = String(text ?? '');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    parsed = null;
  }
  const record = isRecord(parsed) ? parsed : null;
  const envelope = record && isRecord(record.error) ? record.error : record;
  const codes = [
    ...knownCodes,
    ...[
      envelope?.internal_code,
      isRecord(envelope?.data) ? envelope.data.code : undefined,
      envelope?.code,
      record?.code,
      isRecord(record?.data) ? record.data.code : undefined
    ]
      .filter((code) => code !== null && code !== undefined)
      .map(Number)
  ];
  const candidates = [
    envelope?.message,
    envelope?.msg,
    isRecord(envelope?.data) ? envelope.data.msg : undefined,
    record?.msg,
    isRecord(record?.data) ? record.data.msg : undefined,
    record && typeof record.error === 'string' ? record.error : undefined
  ];
  const said = candidates.find((value): value is string => typeof value === 'string' && OFFLINE_TEXT.test(value));
  const match = (said ?? raw).match(OFFLINE_TEXT);
  if (!match && !codes.includes(OFFLINE_CODE)) return null;
  const id = match?.[1] || String(model ?? '').trim();
  if (!id) return null;
  return { id, since: match?.[2] ?? '', replacement: match?.[3] ?? '', message: (said ?? match?.[0] ?? '').trim() };
}

export function classifyWorkbuddyError(
  status: number,
  bodyText: string,
  headers?: HeadersInit,
  model = ''
): NormalizedWorkbuddyError {
  const text = String(bodyText ?? '');
  const parsed = parseWorkbuddyError(status, text);
  const codes = parsed.codes;
  const gone = /invalid_grant/i.test(text) || ((codes.includes(12153) || status === 401) && /revoked/i.test(text));
  const offline = offlineSaid(text, model, codes);
  let kind: WorkbuddyErrorKind = 'other';
  let type = status >= 500 ? 'server_error' : 'invalid_request_error';
  let message = parsed.message;
  let resetAt: number | undefined;
  let offlineInfo: NormalizedWorkbuddyError['offline'];

  if (gone) {
    kind = 'refresh_revoked';
    type = 'authentication_error';
  } else if (codes.includes(11217)) {
    kind = 'auth_pending';
    type = 'authentication_error';
  } else if (codes.includes(12153) || codes.includes(10000)) {
    kind = 'refresh_unsure';
    type = 'authentication_error';
  } else if (REFUSED_TEXT.test(text) || codes.includes(11128)) {
    kind = 'refused';
    type = 'permission_error';
    const hint = /first message is not system prompt/i.test(text) ? SYSTEM_FIRST_HINT : REFUSED_HINT;
    message = `${parsed.message} — ${hint}`;
  } else if (RESTRICTED_TEXT.test(text) || codes.includes(11140)) {
    kind = 'restricted';
    type = 'permission_error';
    message = `${parsed.message} — ${RESTRICTED_HINT}`;
  } else if (EXHAUSTED_TEXT.test(text) || codes.includes(14018)) {
    kind = 'exhausted';
    type = 'insufficient_quota';
    message = `${parsed.message} — ${EXHAUSTED_HINT}`;
  } else if (BAD_SIGNATURE_TEXT.test(text) || codes.includes(11159)) {
    kind = 'bad_signature';
    type = 'invalid_request_error';
    message = `${parsed.message} — ${BAD_SIGNATURE_HINT}`;
  } else if (offline) {
    kind = 'offline';
    type = 'invalid_request_error';
    offlineInfo = { id: offline.id, since: offline.since, replacement: offline.replacement };
    const since = offline.since ? `（自 ${offline.since} 起）` : '';
    const instead = offline.replacement ? `；建议改用 ${offline.replacement}` : '';
    message = `${offline.message || `model [${offline.id}] is offline`} — 模型 ${offline.id} 已在 WorkBuddy 下线${since}，上游模型列表可能仍列出它${instead}`;
  } else if (status === 429) {
    kind = 'rate_limited';
    type = 'rate_limit_error';
    const reset = windowReset(text);
    if (Number.isFinite(reset)) resetAt = reset;
  } else if (status === 401) {
    kind = 'unauthorized';
    type = 'authentication_error';
    if (isBareUnauthorized(status, text, headers)) message = `${parsed.message} — ${BARE_401_HINT}`;
  } else if (status === 403) {
    kind = 'forbidden';
    type = 'permission_error';
  }

  const loginExpired = kind === 'refresh_revoked' || isLoginExpiredResponse(status, text, headers);
  return {
    kind,
    status,
    code: parsed.code,
    type,
    message,
    ...(resetAt !== undefined ? { resetAt } : {}),
    ...(parsed.requestId ? { requestId: parsed.requestId } : {}),
    ...(offlineInfo ? { offline: offlineInfo } : {}),
    loginExpired,
    parsed
  };
}

export function claimsOf(token: string): Record<string, unknown> | null {
  const segment = String(token ?? '').split('.')[1];
  if (!segment) return null;
  try {
    const json = Buffer.from(segment.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');
    const parsed: unknown = JSON.parse(json);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function atMs(at: unknown, inSec: unknown, now: number): number {
  const value = Number(at);
  if (Number.isFinite(value) && value > 0) return value < 1e11 ? value * 1000 : value;
  const seconds = Number(inSec);
  return Number.isFinite(seconds) && seconds > 0 ? now + seconds * 1000 : 0;
}

export function stale(account: Pick<SignIn, 'expires'>, now = Date.now()): boolean {
  return !!account.expires && now >= account.expires - 60_000;
}

export function refreshable(account: Pick<SignIn, 'refresh' | 'refreshExpiresAt'>, now = Date.now()): boolean {
  return !!account.refresh && !(account.refreshExpiresAt && now >= account.refreshExpiresAt);
}

export function mergeToken(base: SignIn, got: Record<string, unknown>, now = Date.now()): SignIn {
  const out: SignIn = { ...base };
  const access = str(got.accessToken);
  if (access) out.access = access;
  const refresh = str(got.refreshToken);
  if (refresh) out.refresh = refresh;
  if (str(got.domain)) out.domain = str(got.domain);
  if (str(got.tokenType)) out.tokenType = str(got.tokenType);
  if (Number(got.expiresAt) > 0) out.expires = Number(got.expiresAt);
  else if (Number(got.expiresIn) > 0) out.expires = now + Number(got.expiresIn) * 1000;
  if (Number(got.refreshExpiresAt) > 0) out.refreshExpiresAt = Number(got.refreshExpiresAt);
  else if (Number(got.refreshExpiresIn) > 0) out.refreshExpiresAt = now + Number(got.refreshExpiresIn) * 1000;
  else if (refresh) {
    const exp = Number(claimsOf(refresh)?.exp);
    if (exp > 0) out.refreshExpiresAt = exp * 1000;
    else delete out.refreshExpiresAt;
  }
  return out;
}

export function domainOf(region: RegionConfig, account: { domain?: string }): string {
  const domain = str(account.domain).toLowerCase();
  return domain || new URL(region.endpoint).host;
}

export function endpointOf(region: RegionConfig, account: { domain?: string; source?: string } = {}): string {
  const domain = str(account.domain).toLowerCase();
  if (!domain || IOA_HOSTS.has(domain) || account.source === 'key') return region.endpoint;
  return CLOUD_HOSTED_PATTERNS.some((pattern) => pattern.test(domain)) ? `https://${domain}` : region.endpoint;
}

function atRegion(region: RegionConfig, account: { domain?: string; source?: string }): RegionConfig {
  const endpoint = endpointOf(region, account);
  return endpoint === region.endpoint ? region : { ...region, endpoint };
}

export function apiUrl(region: RegionConfig, account: { domain?: string; source?: string }, pathName: string): string {
  return endpointOf(region, account) + pathName;
}

export function enterpriseHeaders(account: { enterpriseId?: string }): Record<string, string> {
  const id = str(account.enterpriseId);
  return id ? { 'X-Enterprise-Id': id, 'X-Tenant-Id': id } : {};
}

export function signedHeaders(region: RegionConfig, account: SignIn): Record<string, string> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${account.access}`,
    'X-User-Id': account.uid ?? '',
    'X-Product': 'SaaS',
    'X-IDE-Type': 'WorkBuddy',
    'User-Agent': cliAgent(region),
    'X-Requested-With': 'XMLHttpRequest',
    'X-Agent-Intent': 'craft',
    'X-Agent-Purpose': 'conversation',
    'X-IDE-Name': 'WorkBuddy',
    'X-IDE-Version': region.appVersion
  };
  if (account.source === 'key') headers['X-API-Key'] = account.key ?? '';
  else headers['X-Domain'] = domainOf(region, account);
  return { ...headers, ...enterpriseHeaders(account) };
}

export function apiHeaders(region: RegionConfig, account: SignIn): Record<string, string> {
  return { ...signedHeaders(region, account), Accept: 'application/json' };
}

export function keySignIn(key: string): SignIn {
  const trimmed = str(key);
  if (!trimmed) throw new Error('API Key 不能为空');
  return {
    key: trimmed,
    access: trimmed,
    uid: 'anonymous_' + trimmed.slice(-8),
    source: 'key',
    refresh: '',
    expires: 0,
    domain: '',
    tokenType: 'Bearer'
  };
}

export function remoteConfigForKey(key: string): boolean {
  return /^(ck_|pt_)/.test(str(key));
}

export function apiKeyAccount(region: RegionConfig, key: string, now = Date.now()): AccountDraft {
  const signIn = keySignIn(key);
  const tail = signIn.key ? signIn.key.slice(-8) : '';
  return {
    name: `API Key ${tail}`,
    uid: signIn.uid ?? '',
    nickname: '',
    region: region.id,
    domain: '',
    enterpriseId: '',
    enterpriseName: '',
    kind: 'api_key',
    access: signIn.access,
    refresh: '',
    key: signIn.key,
    expiresAt: 0,
    refreshExpiresAt: 0,
    tokenType: 'Bearer',
    lastLoginAt: now
  };
}

export function accountName(
  who: { nickname?: string; phoneNumber?: string; uid?: string } | null | undefined,
  enterprise: EnterpriseInfo | null
): string {
  const person = str(who?.nickname) || str(who?.phoneNumber) || str(who?.uid);
  if (!enterprise?.id) return person;
  const team = enterprise.name || `enterprise ${enterprise.id.slice(-6)}`;
  return person ? `${person} · ${team}` : team;
}

export function regionOfDomain(domain: string): RegionId | '' {
  const value = str(domain).toLowerCase();
  if (!value) return '';
  if (/(^|\.)(workbuddy\.cn|codebuddy\.cn|tencent\.com|qq\.com)$/.test(value)) return 'cn';
  if (/(^|\.)workbuddy\.ai$/.test(value)) return 'global';
  return '';
}

export function otherRegionOf(region: RegionConfig, domain: string): RegionId | '' {
  const detected = regionOfDomain(domain);
  return detected && detected !== region.id ? detected : '';
}

function regionHintOf(value: unknown): RegionId | '' {
  const text = str(value);
  return text === 'cn' || text === 'global' ? text : '';
}

function plainWho(who: Record<string, unknown>): ImportWho {
  const out: ImportWho = {};
  const uid = str(who.uid);
  if (uid) out.uid = uid;
  const nickname = str(who.nickname);
  if (nickname) out.nickname = nickname;
  const phoneNumber = str(who.phoneNumber);
  if (phoneNumber) out.phoneNumber = phoneNumber;
  const type = str(who.type);
  if (type) out.type = type;
  const enterpriseId = str(who.enterpriseId);
  if (enterpriseId) out.enterpriseId = enterpriseId;
  const enterpriseName = str(who.enterpriseName);
  if (enterpriseName) out.enterpriseName = enterpriseName;
  if (who.lastLogin === true) out.lastLogin = true;
  return out;
}

function signInFromFields(source: Record<string, unknown>, fallbackEnterpriseId: string, now: number): ImportSignIn {
  const access = str(source.access ?? source.accessToken ?? source.access_token);
  const refresh = str(source.refresh ?? source.refreshToken ?? source.refresh_token);
  const expires = atMs(source.expires ?? source.expiresAt ?? source.expires_at, source.expiresIn ?? source.expires_in, now);
  let refreshExpiresAt = atMs(
    source.refreshExpiresAt ?? source.refresh_expires_at,
    source.refreshExpiresIn ?? source.refresh_expires_in,
    now
  );
  if (!refreshExpiresAt && refresh) {
    const exp = Number(claimsOf(refresh)?.exp);
    if (exp > 0) refreshExpiresAt = exp * 1000;
  }
  const enterpriseId = str(source.enterpriseId) || fallbackEnterpriseId;
  return {
    access,
    refresh,
    expires,
    ...(refreshExpiresAt ? { refreshExpiresAt } : {}),
    domain: str(source.domain),
    tokenType: str(source.tokenType ?? source.token_type),
    ...(enterpriseId ? { enterpriseId } : {})
  };
}

// 混合备份的 provider map 用 workbuddy / workbuddy-ai（含 workbuddy-1 这类编号副本）作键，
// 键名标出这条凭证属于哪个构建；条目自带 domain 时以 domain 为准（regionOfDomain）。
function buildKeyOf(key: string): RegionId | '' {
  const match = /^(workbuddy(?:-ai)?)(?:-\d+)?$/i.exec(key);
  if (!match) return '';
  return match[1].toLowerCase() === 'workbuddy' ? 'cn' : 'global';
}

function walkJson(
  value: unknown,
  depth: number,
  seen: Set<unknown>,
  out: ImportCandidate[],
  now: number,
  build: RegionId | '' = ''
): void {
  if (!value || typeof value !== 'object' || depth > 4 || seen.has(value)) return;
  seen.add(value);
  if (Array.isArray(value)) {
    for (const item of value) walkJson(item, depth + 1, seen, out, now, build);
    return;
  }
  const obj = value as Record<string, unknown>;
  const auth = obj.auth;
  if (isRecord(auth) && ('accessToken' in auth || 'refreshToken' in auth)) {
    if (sealed(auth.accessToken) || sealed(auth.refreshToken)) {
      out.push({ kind: 'sealed', ...(build ? { build } : {}) });
      return;
    }
    const account = isRecord(obj.account) ? obj.account : null;
    const signIn = signInFromFields(auth, str(account?.enterpriseId), now);
    const who = account && str(account.uid) ? plainWho(account) : null;
    const hint = regionHintOf(obj.region);
    if (signIn.access || signIn.refresh)
      out.push({ kind: 'signin', signIn, who, ...(hint ? { region: hint } : {}), ...(build ? { build } : {}) });
    return;
  }
  const accessRaw = obj.access ?? obj.accessToken ?? obj.access_token;
  const refreshRaw = obj.refresh ?? obj.refreshToken ?? obj.refresh_token;
  if (sealed(accessRaw) || sealed(refreshRaw)) {
    out.push({ kind: 'sealed', ...(build ? { build } : {}) });
    return;
  }
  if (str(accessRaw) || str(refreshRaw)) {
    const signIn = signInFromFields(obj, '', now);
    const uid = str(obj.uid);
    let who: ImportWho | null = null;
    if (uid) {
      const nickname = str(obj.nickname) || str(obj.accountId);
      who = {
        uid,
        ...(nickname ? { nickname } : {}),
        ...(str(obj.enterpriseId) ? { enterpriseId: str(obj.enterpriseId) } : {}),
        ...(str(obj.enterpriseName) ? { enterpriseName: str(obj.enterpriseName) } : {})
      };
    }
    const hint = regionHintOf(obj.region);
    out.push({ kind: 'signin', signIn, who, ...(hint ? { region: hint } : {}), ...(build ? { build } : {}) });
    return;
  }
  for (const [key, child] of Object.entries(obj)) {
    walkJson(child, depth + 1, seen, out, now, buildKeyOf(key) || build);
  }
}

function parseKeyValueText(raw: string, now: number): ImportCandidate[] {
  const blocks = raw.split(/\r?\n\s*\r?\n|\r?\n\s*---+\s*\r?\n/);
  const out: ImportCandidate[] = [];
  const keyMap: Record<string, string> = {
    access: 'access',
    accesstoken: 'accessToken',
    refresh: 'refresh',
    refreshtoken: 'refreshToken',
    xrefreshtoken: 'refreshToken',
    expires: 'expires',
    expiresat: 'expiresAt',
    expiresin: 'expiresIn',
    refreshexpiresat: 'refreshExpiresAt',
    refreshexpiresin: 'refreshExpiresIn',
    domain: 'domain',
    tokentype: 'tokenType',
    uid: 'uid',
    accountid: 'accountId',
    nickname: 'nickname',
    phonenumber: 'phoneNumber',
    enterpriseid: 'enterpriseId',
    enterprisename: 'enterpriseName',
    type: 'type'
  };
  for (const block of blocks) {
    const fields: Record<string, unknown> = {};
    for (const line of block.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('//')) continue;
      const match = /^([A-Za-z][A-Za-z0-9_-]*)\s*[:=]\s*(.*)$/.exec(trimmed);
      if (!match) continue;
      const key = match[1].toLowerCase().replace(/[_-]/g, '');
      let value = match[2].trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      value = value.replace(/[;,]\s*$/, '').trim();
      if (key === 'authorization') {
        const bearer = /^Bearer\s+(.+)$/i.exec(value);
        if (bearer) fields.access = bearer[1].trim();
        continue;
      }
      const mapped = keyMap[key];
      if (mapped) fields[mapped] = value;
    }
    const access = str(fields.access ?? fields.accessToken);
    const refresh = str(fields.refresh ?? fields.refreshToken);
    if (!access && !refresh) continue;
    const signIn = signInFromFields(fields, '', now);
    const who = str(fields.uid) ? plainWho(fields) : null;
    out.push({ kind: 'signin', signIn, who });
  }
  return out;
}

function looksLikeBareToken(value: string): boolean {
  return value.length >= 20 && !/\s/.test(value) && /^[A-Za-z0-9._~+/=-]+$/.test(value);
}

export function parseImportText(text: string, now = Date.now()): ImportCandidate[] {
  const raw = String(text ?? '').trim();
  if (!raw) return [{ kind: 'error', error: '内容为空' }];
  if (raw.startsWith('{') || raw.startsWith('[')) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      const blocks = raw
        .split(/\r?\n\s*\r?\n|\r?\n\s*---+\s*\r?\n/)
        .map((block) => block.trim())
        .filter(Boolean);
      if (blocks.length > 1) {
        const out: ImportCandidate[] = [];
        for (const block of blocks) out.push(...parseImportText(block, now));
        return out;
      }
      return [{ kind: 'error', error: '不是合法 JSON' }];
    }
    const out: ImportCandidate[] = [];
    walkJson(parsed, 0, new Set<unknown>(), out, now);
    return out.length ? out : [{ kind: 'error', error: '未找到 WorkBuddy 登录凭证' }];
  }
  const keyValues = parseKeyValueText(raw, now);
  if (keyValues.length) return keyValues;
  if (looksLikeBareToken(raw)) {
    return [
      {
        kind: 'signin',
        signIn: { access: raw, refresh: '', expires: 0, domain: '', tokenType: 'Bearer' },
        who: null
      }
    ];
  }
  return [{ kind: 'error', error: '未找到 WorkBuddy 登录凭证' }];
}

export function sealedImportMessage(region: RegionConfig): string {
  return `${region.name} 桌面版 5.6+ 的登录凭证已加密，无法读取；请改用设备码登录`;
}

export async function startAuth(region: RegionConfig, options: CallOptions = {}): Promise<AuthState> {
  const data = await call(
    region,
    'POST',
    `/v2/plugin/auth/state?platform=${encodeURIComponent(region.platform)}`,
    {
      'X-No-Authorization': 'true',
      'X-No-User-Id': 'true',
      'X-No-Enterprise-Id': 'true',
      'X-No-Department-Info': 'true'
    },
    {},
    options
  );
  if (!isRecord(data)) throw new Error(`${region.name} 没有返回登录信息`);
  const state = str(data.state);
  const authUrl = str(data.authUrl);
  if (!state || !authUrl) throw new Error(`${region.name} 没有返回登录地址`);
  const url = new URL(authUrl);
  if (url.protocol !== 'https:') throw new Error(`${region.name} 的登录地址不是 https`);
  url.searchParams.set('version', region.appVersion);
  url.searchParams.set('loginSessionId', randomBytes(16).toString('hex'));
  return { state, authUrl: url.toString() };
}

export async function pollAuthToken(
  region: RegionConfig,
  state: string,
  options: CallOptions = {}
): Promise<Record<string, unknown> | null> {
  try {
    const data = await call(
      region,
      'GET',
      `/v2/plugin/auth/token?state=${encodeURIComponent(state)}`,
      {},
      undefined,
      options
    );
    return isRecord(data) && Object.keys(data).length > 0 ? data : null;
  } catch (error) {
    if (error instanceof WBError && (Number(error.code) === 11217 || error.status === 408 || error.status === 429)) {
      return null;
    }
    throw error;
  }
}

async function fetchLoginAccount(
  region: RegionConfig,
  state: string,
  account: SignIn,
  options: CallOptions
): Promise<Record<string, unknown> | null> {
  try {
    const data = await call(
      atRegion(region, account),
      'GET',
      `/v2/plugin/login/account?state=${encodeURIComponent(state)}`,
      {
        Authorization: `Bearer ${account.access}`,
        'X-Domain': domainOf(region, account),
        'X-No-User-Id': 'true',
        'X-No-Enterprise-Id': 'true'
      },
      undefined,
      options
    );
    return isRecord(data) ? data : null;
  } catch (error) {
    if (error instanceof WBError && Number(error.code) === 12151) return null;
    throw error;
  }
}

export async function enterpriseOf(
  region: RegionConfig,
  account: SignIn,
  who: Record<string, unknown>,
  options: CallOptions = {}
): Promise<EnterpriseInfo> {
  const enterpriseName = (value: unknown): string => (isRecord(value) ? str(value.enterpriseName) : '');
  const own = str(who.enterpriseId);
  const type = str(who.type).toLowerCase();
  if (!own && (!type || type === 'personal')) return { id: '', name: '' };
  if (own && enterpriseName(who)) return { id: own, name: enterpriseName(who) };
  let list: Record<string, unknown>[] = [];
  try {
    const data = await call(
      atRegion(region, account),
      'GET',
      '/v2/plugin/accounts',
      { Authorization: `Bearer ${account.access}`, 'X-Domain': domainOf(region, account) },
      undefined,
      options
    );
    if (isRecord(data) && Array.isArray(data.accounts)) list = data.accounts.filter(isRecord);
  } catch {
    return { id: own, name: '' };
  }
  const uid = str(who.uid);
  const mine = list.filter((item) => str(item.uid) === uid && str(item.enterpriseId));
  if (own) return { id: own, name: enterpriseName(mine.find((item) => str(item.enterpriseId) === own)) };
  const same = mine.filter((item) => str(item.type).toLowerCase() === type);
  const last = mine.filter((item) => Boolean(item.lastLogin));
  const pick = same.length === 1 ? same[0] : last.length === 1 ? last[0] : mine.length === 1 ? mine[0] : undefined;
  return pick ? { id: str(pick.enterpriseId), name: enterpriseName(pick) } : { id: '', name: '' };
}

async function fetchAccounts(
  region: RegionConfig,
  account: SignIn,
  options: CallOptions & { withEnterprise?: boolean } = {}
): Promise<Record<string, unknown>[]> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${account.access}`,
    'X-Domain': domainOf(region, account),
    ...(options.withEnterprise ? enterpriseHeaders(account) : {})
  };
  const data = await call(atRegion(region, account), 'GET', '/v2/plugin/accounts', headers, undefined, options);
  return isRecord(data) && Array.isArray(data.accounts) ? data.accounts.filter(isRecord) : [];
}

export async function refreshTokens(
  region: RegionConfig,
  account: SignIn,
  options: CallOptions = {}
): Promise<SignIn> {
  if (!account.refresh) throw new Error('登录凭证没有 refresh token，无法续期');
  const now = options.now ?? Date.now();
  const data = await call(
    atRegion(region, account),
    'POST',
    '/v2/plugin/auth/token/refresh',
    {
      'X-Refresh-Token': account.refresh,
      'X-Auth-Refresh-Source': 'plugin',
      'X-Domain': domainOf(region, account),
      ...enterpriseHeaders(account)
    },
    {},
    options
  );
  if (!isRecord(data)) throw new Error(`${region.name} 没有返回新的登录凭证`);
  const merged = mergeToken(account, data, now);
  if (!merged.access) throw new Error(`${region.name} 没有返回新的 access token`);
  return merged;
}

function draftFromSignIn(
  region: RegionConfig,
  account: SignIn,
  who: { nickname?: string; phoneNumber?: string; uid?: string } & Record<string, unknown>,
  enterprise: EnterpriseInfo,
  kind: AccountDraft['kind'],
  now: number
): AccountDraft {
  return {
    name: accountName(who, enterprise) || str(who.uid) || region.name,
    uid: str(who.uid),
    nickname: str(who.nickname) || str(who.phoneNumber) || '',
    region: region.id,
    domain: str(account.domain),
    enterpriseId: enterprise.id,
    enterpriseName: enterprise.name,
    kind,
    access: account.access,
    refresh: account.refresh,
    expiresAt: account.expires,
    refreshExpiresAt: account.refreshExpiresAt ?? 0,
    tokenType: account.tokenType,
    lastLoginAt: now
  };
}

export async function completeAuth(
  region: RegionConfig,
  state: string,
  token: Record<string, unknown>,
  options: CallOptions = {}
): Promise<AccountDraft | null> {
  const now = options.now ?? Date.now();
  const base: SignIn = { access: '', refresh: '', expires: 0, domain: '', tokenType: '' };
  const account = mergeToken(base, token, now);
  if (!account.access) throw new Error(`${region.name} 没有返回 access token`);
  const who = await fetchLoginAccount(region, state, account, options);
  if (!who) return null;
  account.uid = str(who.uid);
  const enterprise = await enterpriseOf(region, account, who, options);
  if (enterprise.id) account.enterpriseId = enterprise.id;
  return draftFromSignIn(region, account, who, enterprise, 'oauth', now);
}

export async function pollLogin(
  region: RegionConfig,
  state: string,
  options: CallOptions = {}
): Promise<LoginPollResult> {
  const token = await pollAuthToken(region, state, options);
  if (!token) return { status: 'pending' };
  const account = await completeAuth(region, state, token, options);
  return account ? { status: 'done', account } : { status: 'pending' };
}

function candidateDedupeKey(candidate: {
  signIn: ImportSignIn;
  who: ImportWho | null;
  region?: RegionId;
  build?: RegionId;
}): string {
  const region = regionOfDomain(candidate.signIn.domain) || candidate.build || candidate.region || '';
  const uid = str(candidate.who?.uid);
  if (uid) return `id:${region}|${uid}|${candidate.signIn.enterpriseId ?? ''}`;
  return `fp:${candidate.signIn.domain}|${candidate.signIn.access}|${candidate.signIn.refresh}`;
}

export async function importSignIns(
  regionOrAll: RegionConfig | 'all',
  texts: string[],
  options: CallOptions = {}
): Promise<ImportResult[]> {
  const results: ImportResult[] = [];
  const now = options.now ?? Date.now();
  const seenCandidates = new Set<string>();
  const seenAccounts = new Set<string>();
  for (const text of texts) {
    for (const candidate of parseImportText(text, now)) {
      if (candidate.kind === 'error') {
        results.push({ type: 'failed', error: candidate.error });
        continue;
      }
      if (candidate.kind === 'sealed') {
        if (regionOrAll !== 'all' && candidate.build && candidate.build !== regionOrAll.id) continue;
        results.push({
          type: 'failed',
          error:
            regionOrAll === 'all'
              ? '桌面版 5.6+ 的登录凭证已加密，无法读取；请改用设备码登录'
              : sealedImportMessage(regionOrAll)
        });
        continue;
      }
      const preKey = candidateDedupeKey(candidate);
      if (seenCandidates.has(preKey)) continue;
      seenCandidates.add(preKey);
      // 凭证所属构建：domain 优先于 provider map 的键名
      const build = regionOfDomain(candidate.signIn.domain) || candidate.build || '';
      let region: RegionConfig;
      if (regionOrAll === 'all') {
        const detected = build || candidate.region || '';
        if (!detected) {
          results.push({ type: 'failed', error: '无法判断区域，请选择国内或国外后重试' });
          continue;
        }
        region = getRegion(detected);
      } else {
        region = regionOrAll;
      }
      const who = candidate.who;
      const accountId = who ? accountName(who, null) : '';
      try {
        if (build && build !== region.id) {
          throw new Error(`这是 ${getRegion(build).name} 的登录凭证，请在对应区域导入`);
        }
        let account: SignIn = { ...candidate.signIn, source: 'imported' };
        if (refreshable(account, now)) {
          account = await refreshTokens(region, account, options);
        } else if (!account.access || stale(account, now)) {
          throw new Error('登录凭证已过期，请在原工具重新登录后再导入');
        }
        let owner: ImportWho | Record<string, unknown> | null = who;
        if (!owner || !str(owner.uid)) {
          const list = await fetchAccounts(region, account, { ...options, withEnterprise: true });
          const all = list.filter((item) => str(item.uid));
          const enterpriseId = str(account.enterpriseId);
          const picked = enterpriseId
            ? all.filter((item) => str(item.enterpriseId) === enterpriseId)
            : all.filter((item) => Boolean(item.lastLogin));
          const chosen = picked.length === 1 ? picked[0] : all.length === 1 ? all[0] : null;
          owner = chosen ? plainWho(chosen) : null;
          if (!owner) throw new Error(`${region.name} 没有说明这份登录凭证属于哪个账号`);
        }
        account.uid = str(owner.uid);
        const enterprise = await enterpriseOf(region, account, owner as Record<string, unknown>, options);
        if (enterprise.id) account.enterpriseId = enterprise.id;
        const draft = draftFromSignIn(
          region,
          account,
          owner as Record<string, unknown>,
          enterprise,
          'imported',
          now
        );
        const accountKey = `${draft.region}|${draft.uid}|${draft.enterpriseId ?? ''}`;
        if (seenAccounts.has(accountKey)) continue;
        seenAccounts.add(accountKey);
        results.push({ type: 'success', account: draft });
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        results.push({ type: 'failed', error: message, ...(accountId ? { accountId } : {}) });
      }
    }
  }
  return results;
}

export interface CredentialLike {
  kind?: string;
  region?: string;
  uid?: string;
  name?: string;
  nickname?: string;
  domain?: string;
  enterpriseId?: string;
  access?: string;
  refresh?: string;
  key?: string;
  expiresAt?: number;
  refreshExpiresAt?: number;
  tokenType?: string;
}

export function exportCredential(account: CredentialLike): string {
  if (account.kind === 'api_key' || (account.key && !account.access)) {
    return JSON.stringify(
      {
        type: 'api',
        region: account.region ?? 'cn',
        uid: account.uid ?? '',
        name: account.name ?? '',
        key: account.key ?? account.access ?? ''
      },
      null,
      2
    );
  }
  return JSON.stringify(
    {
      type: 'oauth',
      region: account.region ?? 'cn',
      uid: account.uid ?? '',
      nickname: account.nickname || account.name || '',
      domain: account.domain ?? '',
      ...(account.enterpriseId ? { enterpriseId: account.enterpriseId } : {}),
      access: account.access ?? '',
      refresh: account.refresh ?? '',
      expiresAt: account.expiresAt ?? 0,
      ...(account.refreshExpiresAt ? { refreshExpiresAt: account.refreshExpiresAt } : {}),
      tokenType: account.tokenType ?? ''
    },
    null,
    2
  );
}
