import http from 'node:http';
import os from 'node:os';
import { isModelDisabled, readConfig, type PluginConfig } from './config';
import * as accounts from './accounts';
import * as lock from './account-lock';
import * as tokens from './tokens';
import * as logs from './logs';
import { AccountPool } from './pool';
import { makeTokenDeps } from './token-deps';
import {
  CATALOG_AS_OF,
  catalogModelObjects,
  clearModelOffline,
  isModelOffline,
  isNativeMessagesModel,
  loadCatalog,
  markModelOffline,
  resolveModel,
  type ResolvedModel
} from './catalog';
import * as quota from './quota';
import * as freeWindow from './free-window';
import { keepAliveFetch } from './http';
import { conversationHeaders, conversationIdFrom, isCustomModel, prepareChatRequest } from './chat';
import { prepareMessagesBody, stripAllThinking } from './messages';
import {
  anthropicMessageToChatCompletion,
  buildMessagesBodyFromChat,
  createMessagesToChatTranslator
} from './chat-messages';
import {
  classifyWorkbuddyError,
  endpointOf,
  isBareUnauthorized,
  signedHeaders,
  type NormalizedWorkbuddyError,
  type SignIn
} from './workbuddy';
import { getRegion, type RegionConfig } from './regions';
import { readState, writeState } from './state';
import { pluginVersion } from './version';
import {
  createAnthropicUsageTracker,
  createChatAggregator,
  createChatStreamProcessor,
  errorFrame as openAiErrorFrame,
  usageNumbers,
  type UsageNumbers
} from './sse';

export interface GatewayOptions {
  fetchImpl?: typeof fetch;
  log?: (level: 'debug' | 'info' | 'warn' | 'error', message: string) => void;
  now?: () => number;
}

type UpstreamFetch = (
  url: string,
  init: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
    idleTimeoutMs?: number;
  }
) => Promise<Response>;

const MAX_BODY_BYTES = 32 * 1024 * 1024;
const FIRST_BYTE_TIMEOUT_MS = 300 * 1000;
const BODY_IDLE_TIMEOUT_MS = 300 * 1000;
const NON_STREAM_TOTAL_TIMEOUT_MS = 600 * 1000;
const NETWORK_COOLDOWN_MS = 60 * 1000;
const EXHAUSTED_COOLDOWN_MS = 5 * 60 * 1000;
const AUTH_ERROR_MESSAGE = '访问密钥不匹配：请在插件页复制「访问密钥」填进宿主提供商，或在设置里关闭访问校验';

let server: http.Server | null = null;
let listenPort = 0;
let listenHost = '127.0.0.1';
let runtimeOptions: GatewayOptions = {};
let poolInstance: AccountPool | null = null;
let poolSignature = '';

interface CallInfo {
  kind: 'chat' | 'messages';
  model: string;
  stream: boolean;
  switches: number;
  account: string;
  accountKey: string;
  region: string;
  inputTokens: number | null;
  outputTokens: number | null;
  cacheRead: number | null;
  ttftMs: number;
  startedAt: number;
  error: string;
}

interface UpstreamFailure {
  status: number;
  text: string;
  normalized: NormalizedWorkbuddyError;
  headers: Headers;
}

interface Selection {
  pool: AccountPool;
  candidates: accounts.Account[];
  nextAvailableAt: number | null;
}

function nowMs(): number {
  return runtimeOptions.now ? runtimeOptions.now() : Date.now();
}

export function isRunning(): boolean {
  return server !== null;
}

export function port(): number {
  return listenPort;
}

export function bindHost(): string {
  return listenHost;
}

export function lanAddresses(): string[] {
  const out: { name: string; address: string }[] = [];
  let interfaces: NodeJS.Dict<os.NetworkInterfaceInfo[]> = {};
  try {
    interfaces = os.networkInterfaces();
  } catch {
    return [];
  }
  for (const [name, items] of Object.entries(interfaces)) {
    for (const item of items ?? []) {
      if (!item || item.family !== 'IPv4' || item.internal) continue;
      if (/^169\.254\./.test(item.address)) continue;
      out.push({ name, address: item.address });
    }
  }
  const rank = (name: string): number => {
    if (/^wlan|^wl/i.test(name)) return 0;
    if (/^eth|^en/i.test(name)) return 1;
    if (/^ap|^swlan/i.test(name)) return 2;
    if (/^rmnet|^ccmni/i.test(name)) return 4;
    return 3;
  };
  return out.sort((a, b) => rank(a.name) - rank(b.name)).map((item) => item.address);
}

export async function start(
  requestedPort = 8957,
  host = '127.0.0.1',
  options: GatewayOptions = {}
): Promise<{ port: number; host: string }> {
  if (server) return { port: listenPort, host: listenHost };
  runtimeOptions = options;
  poolInstance = null;
  poolSignature = '';
  const created = http.createServer((req, res) => {
    void handleRequest(req, res).catch((error) => {
      const message = error instanceof Error ? error.message : String(error);
      runtimeOptions.log?.('error', `网关处理 ${req.method ?? ''} ${req.url ?? ''} 失败：${message}`);
      if (!res.headersSent) sendOpenAiError(res, 500, message || '内部错误', 'proxy_error');
      else if (!res.writableEnded) res.end();
    });
  });
  created.on('clientError', (_error, socket) => {
    try {
      socket.end('HTTP/1.1 400 Bad Request\r\n\r\n');
    } catch {
      // 连接已断
    }
  });
  await new Promise<void>((resolve, reject) => {
    const onError = (error: NodeJS.ErrnoException) => {
      created.removeListener('listening', onListening);
      const message =
        error.code === 'EADDRINUSE'
          ? `端口 ${requestedPort} 已被占用（可能同时启用了开发版与正式版，或被其它程序占用），请在插件设置里换一个端口或停用重复实例`
          : `网关监听失败：${error.message}`;
      const failure = new Error(message) as Error & { code?: string };
      failure.code = error.code;
      reject(failure);
    };
    const onListening = () => {
      created.removeListener('error', onError);
      resolve();
    };
    created.once('error', onError);
    created.once('listening', onListening);
    created.listen(requestedPort, host);
  });
  server = created;
  const address = created.address();
  listenPort = address && typeof address === 'object' ? address.port : requestedPort;
  listenHost = host;
  logs.load();
  return { port: listenPort, host: listenHost };
}

export async function stop(): Promise<{ stopped: boolean }> {
  quota.cancelBackgroundRefresh();
  const current = server;
  if (!current) return { stopped: false };
  server = null;
  listenPort = 0;
  poolInstance = null;
  poolSignature = '';
  await new Promise<void>((resolve) => {
    current.close(() => resolve());
    current.closeAllConnections?.();
  });
  return { stopped: true };
}

function presentedKey(req: http.IncomingMessage): string {
  const header = String(req.headers.authorization || '');
  if (header) {
    const index = header.indexOf(' ');
    if (index > 0 && header.slice(0, index).toLowerCase() === 'bearer') return header.slice(index + 1).trim();
  }
  return String(req.headers['x-api-key'] || '').trim();
}

function authorized(req: http.IncomingMessage, cfg: PluginConfig): boolean {
  const key = String(cfg.apiKey || '').trim();
  if (!key) return true;
  return presentedKey(req) === key;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  obj: unknown,
  headers: Record<string, string> = {}
): void {
  if (res.destroyed || res.writableEnded || res.headersSent) return;
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Access-Control-Allow-Origin': '*',
    ...headers
  });
  res.end(body);
}

function sendOpenAiError(
  res: http.ServerResponse,
  status: number,
  message: string,
  type = 'proxy_error',
  code: string | number | null = null,
  headers: Record<string, string> = {}
): void {
  sendJson(res, status, { error: { message: String(message), type, code } }, headers);
}

function anthropicErrorType(type: string): string {
  if (
    type === 'authentication_error' ||
    type === 'permission_error' ||
    type === 'not_found_error' ||
    type === 'rate_limit_error' ||
    type === 'invalid_request_error'
  ) {
    return type;
  }
  if (type === 'insufficient_quota') return 'invalid_request_error';
  return 'api_error';
}

function sendAnthropicError(
  res: http.ServerResponse,
  status: number,
  message: string,
  type = 'api_error',
  headers: Record<string, string> = {}
): void {
  sendJson(res, status, { type: 'error', error: { type, message: String(message) } }, headers);
}

function statusForNormalized(error: NormalizedWorkbuddyError): number {
  if (
    error.kind === 'auth_pending' ||
    error.kind === 'refresh_revoked' ||
    error.kind === 'refresh_unsure' ||
    error.kind === 'unauthorized'
  ) {
    return 401;
  }
  if (error.kind === 'rate_limited') return 429;
  if (error.kind === 'restricted') return 403;
  if (error.kind === 'refused') return error.status === 403 ? 403 : 400;
  if (error.kind === 'exhausted') return error.status >= 400 && error.status < 500 ? error.status : 400;
  if (error.kind === 'offline') return [400, 404, 410, 422].includes(error.status) ? error.status : 400;
  if (error.kind === 'bad_signature') return 400;
  if (error.kind === 'forbidden') return 403;
  if (error.status >= 400 && error.status < 600) return error.status;
  return 502;
}

function sendNormalizedError(
  res: http.ServerResponse,
  path: string,
  error: NormalizedWorkbuddyError,
  extraHeaders: Record<string, string> = {}
): void {
  const status = statusForNormalized(error);
  const headers: Record<string, string> = { ...extraHeaders };
  if (error.kind === 'rate_limited' && error.resetAt) {
    headers['Retry-After'] = String(Math.max(1, Math.ceil((error.resetAt - nowMs()) / 1000)));
  }
  if (path.startsWith('/v1/messages')) {
    sendAnthropicError(res, status, error.message, anthropicErrorType(error.type), headers);
  } else {
    const code = error.kind === 'offline' ? 'model_not_found' : error.code;
    sendOpenAiError(res, status, error.message, error.type, code, headers);
  }
}

function readBody(req: http.IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        const error = new Error(`请求体过大（超过 ${MAX_BODY_BYTES / 1024 / 1024}MB 上限）`) as Error & {
          code?: string
        };
        error.code = 'BODY_TOO_LARGE';
        // 暂停读取即可：先让上层把 413 写回并 flush，再在 res finish 时断连，
        // 若这里直接 req.destroy() 会先毁 socket，导致客户端收不到 413 正文。
        reject(error);
        req.pause();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
    req.on('close', () => {
      if (!req.complete) {
        const error = new Error('请求已中断') as Error & { code?: string };
        error.code = 'REQUEST_ABORTED';
        reject(error);
      }
    });
  });
}

function setupCallLogging(
  res: http.ServerResponse,
  info: CallInfo,
  isClientAborted: () => boolean
): void {
  let logged = false;
  const finish = () => {
    if (logged) return;
    logged = true;
    const aborted = isClientAborted() && !res.writableFinished;
    const status = aborted ? 499 : res.statusCode || 0;
    logs.push({
      kind: info.kind,
      model: info.model,
      stream: info.stream,
      status,
      ms: Date.now() - info.startedAt,
      ttftMs: info.ttftMs,
      switches: info.switches,
      account: info.account,
      ...(info.accountKey ? { accountKey: info.accountKey } : {}),
      ...(info.region ? { region: info.region } : {}),
      inputTokens: info.inputTokens,
      outputTokens: info.outputTokens,
      cacheRead: info.cacheRead,
      ...(info.error ? { error: info.error } : {})
    });
  };
  res.on('finish', finish);
  res.on('close', finish);
}

function applyUsage(info: CallInfo, numbers: UsageNumbers): void {
  if (numbers.inputTokens !== null) info.inputTokens = numbers.inputTokens;
  if (numbers.outputTokens !== null) info.outputTokens = numbers.outputTokens;
  if (numbers.cacheRead !== null) info.cacheRead = numbers.cacheRead;
}

function toSignIn(account: accounts.Account): SignIn {
  return {
    access: account.access,
    refresh: account.refresh,
    expires: account.expiresAt,
    ...(account.refreshExpiresAt ? { refreshExpiresAt: account.refreshExpiresAt } : {}),
    domain: account.domain,
    tokenType: account.tokenType,
    ...(account.enterpriseId ? { enterpriseId: account.enterpriseId } : {}),
    uid: account.uid,
    source: account.kind === 'api_key' ? 'key' : account.kind === 'imported' ? 'imported' : 'oauth',
    ...(account.key ? { key: account.key } : {})
  };
}

function buildUpstreamHeaders(
  region: RegionConfig,
  account: accounts.Account,
  payload: Record<string, unknown>,
  conversationId: string
): Record<string, string> {
  const signIn = toSignIn(account);
  const headers: Record<string, string> = {
    ...signedHeaders(region, signIn),
    ...conversationHeaders(signIn, conversationId, payload)
  };
  const model = typeof payload.model === 'string' ? payload.model : '';
  if (isCustomModel(model)) {
    delete headers['X-Private-Data'];
    delete headers['X-Agent-Intent'];
  } else {
    headers['X-Private-Data'] = 'true';
  }
  headers['X-Agent-Type'] = 'main';
  headers['X-Agent-Runtime'] = 'local-agent';
  headers['Accept'] = 'application/json';
  return headers;
}

function tokenDeps(): tokens.TokenDeps {
  return makeTokenDeps({
    ...(runtimeOptions.fetchImpl ? { fetchImpl: runtimeOptions.fetchImpl } : {}),
    ...(runtimeOptions.now ? { now: runtimeOptions.now } : {}),
    log: (level, message) => runtimeOptions.log?.(level, message)
  });
}

function getPool(accountsList: accounts.Account[], cfg: PluginConfig): AccountPool {
  const signature = `${cfg.maxAccountsPerRequest || 3}|${cfg.sessionSticky !== false}|${cfg.strategy || 'order'}`;
  if (!poolInstance || poolSignature !== signature) {
    poolInstance = new AccountPool(accountsList, {
      now: runtimeOptions.now ?? (() => Date.now()),
      maxAccountsPerRequest: cfg.maxAccountsPerRequest || 3,
      sticky: readState().sticky,
      strategy: cfg.strategy || 'order',
      priority: (account) =>
        quota.cachedCreditRemaining(
          tokens.tokenAccountKey(account as { region: accounts.Account['region']; uid: string; enterpriseId?: string })
        ),
      expiry: (account) => {
        const at = quota.cachedCreditExpiry(
          tokens.tokenAccountKey(account as { region: accounts.Account['region']; uid: string; enterpriseId?: string })
        );
        return at && at > nowMs() ? at : null;
      },
      isUsable: (account) => !tokens.isAccountInvalid(account as tokens.TokenAccount)
    });
    poolSignature = signature;
  } else {
    poolInstance.setAccounts(accountsList);
  }
  return poolInstance;
}

function persistSticky(pool: AccountPool): void {
  const state = readState();
  state.sticky = pool.stickySnapshot();
  writeState(state);
}

function remindQuota(account: accounts.Account, cfg: PluginConfig): void {
  const strategy = cfg.strategy || 'order';
  if (strategy !== 'credit' && strategy !== 'expiry') return;
  quota.refreshQuotaIfStale(account, tokenDeps(), { now: nowMs() });
}

async function selectCandidates(
  resolved: ResolvedModel,
  conversationId: string,
  cfg: PluginConfig
): Promise<Selection> {
  let list = await accounts.listAccounts();
  let refusalNext: number | null = null;
  try {
    const rows = freeWindow.readCallRowsSync();
    const now = nowMs();
    const all = list;
    list = all.filter((account) => {
      const key = tokens.tokenAccountKey(account);
      const until = freeWindow.refusedUntil(
        rows,
        key,
        resolved.region,
        resolved.upstreamModel,
        now,
        cfg.cnFlashEstimate === true,
        cfg.aiFlashEstimate === true
      );
      if (until && until > now && (refusalNext === null || until < refusalNext)) refusalNext = until;
      return !(until && until > now);
    });
  } catch {
    // 读取调用日志失败不影响选号
  }
  const pool = getPool(list, cfg);
  const sticky = cfg.sessionSticky !== false;
  const request = {
    region: resolved.region,
    model: resolved.requested,
    ...(sticky && conversationId ? { conversationId } : {})
  };
  const candidates = pool.candidates(request) as accounts.Account[];
  if (sticky && conversationId) persistSticky(pool);
  for (const account of candidates) remindQuota(account, cfg);
  const nextAvailableAt = pool.nextAvailableAt(request) ?? refusalNext;
  return { pool, candidates, nextAvailableAt };
}

function sendFreeOnlyReject(
  res: http.ServerResponse,
  path: string,
  model: string,
  unknown: boolean
): void {
  const status = unknown ? 503 : 404;
  const code = unknown ? 'free_only_unknown' : 'model_not_found';
  const message = unknown
    ? `WorkBuddy 模型目录暂时无法读取，无法判断 ${model} 是否免费；「仅免费模型」开启时不发送请求`
    : `模型 ${model} 在「仅免费模型」开启时不可用：WorkBuddy 会收取积分；可在设置中关闭「仅免费模型」`;
  if (path.startsWith('/v1/messages')) sendAnthropicError(res, status, message, 'invalid_request_error');
  else sendOpenAiError(res, status, message, 'invalid_request_error', code);
}

async function freeOnlyReject(
  res: http.ServerResponse,
  path: string,
  region: ResolvedModel['region'],
  model: string,
  cfg: PluginConfig
): Promise<boolean> {
  if (!cfg.freeOnly) return false;
  let list: accounts.Account[] = [];
  try {
    list = await accounts.listAccounts();
  } catch {
    list = [];
  }
  const loaded = await loadCatalog({
    accounts: list,
    regions: [region],
    ...(runtimeOptions.fetchImpl ? { fetchImpl: runtimeOptions.fetchImpl } : {}),
    now: nowMs()
  });
  if (loaded.sources[region] !== 'live') {
    sendFreeOnlyReject(res, path, model, true);
    return true;
  }
  const found = loaded.models.find((item) => item.region === region && item.id === model);
  if (!found || found.free !== true) {
    if (!found && isModelOffline(region, model, nowMs())) {
      const message = `模型 ${model} 已在 WorkBuddy 下线（11166），上游模型列表可能仍列出它；请更换模型`;
      if (path.startsWith('/v1/messages')) sendAnthropicError(res, 404, message, 'invalid_request_error');
      else sendOpenAiError(res, 404, message, 'invalid_request_error', 'model_not_found');
      return true;
    }
    sendFreeOnlyReject(res, path, model, false);
    return true;
  }
  return false;
}

function logHiddenRefusal(callInfo: CallInfo, failure: UpstreamFailure): void {
  logs.push({
    kind: callInfo.kind,
    model: callInfo.model,
    stream: callInfo.stream,
    status: failure.status,
    ms: Date.now() - callInfo.startedAt,
    ttftMs: 0,
    switches: callInfo.switches,
    account: callInfo.account,
    ...(callInfo.accountKey ? { accountKey: callInfo.accountKey } : {}),
    ...(callInfo.region ? { region: callInfo.region } : {}),
    inputTokens: 0,
    outputTokens: 0,
    cacheRead: 0,
    error: failure.normalized.message
  });
}

function sendNoCandidates(
  res: http.ServerResponse,
  path: string,
  resolved: ResolvedModel,
  selection: Selection
): void {
  const now = nowMs();
  if (selection.nextAvailableAt && selection.nextAvailableAt > now) {
    const retryAfter = Math.max(1, Math.ceil((selection.nextAvailableAt - now) / 1000));
    const message = `WorkBuddy：该模型正在冷却，${retryAfter} 秒后自动恢复；其他模型不受影响`;
    if (path.startsWith('/v1/messages')) {
      sendAnthropicError(res, 429, message, 'rate_limit_error', { 'Retry-After': String(retryAfter) });
    } else {
      sendOpenAiError(res, 429, message, 'rate_limit_error', 'rate_limit_exceeded', {
        'Retry-After': String(retryAfter)
      });
    }
    return;
  }
  const message = `WorkBuddy：区域 ${resolved.region} 没有可用账号（region_unavailable）`;
  if (path.startsWith('/v1/messages')) sendAnthropicError(res, 503, message, 'api_error');
  else sendOpenAiError(res, 503, message, 'upstream_error', 'region_unavailable');
}

async function postUpstream(
  url: string,
  headers: Record<string, string>,
  body: string,
  clientSignal: AbortSignal
): Promise<{ response: Response; dispose: () => void }> {
  const controller = new AbortController();
  const onAbort = () => controller.abort(clientSignal.reason ?? new Error('客户端已断开'));
  if (clientSignal.aborted) controller.abort(clientSignal.reason ?? new Error('客户端已断开'));
  else clientSignal.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(new Error('上游首字节超时（300 秒）')), FIRST_BYTE_TIMEOUT_MS);
  const fetchImpl: UpstreamFetch = runtimeOptions.fetchImpl ?? keepAliveFetch;
  try {
    const response = await fetchImpl(url, {
      method: 'POST',
      headers,
      body,
      signal: controller.signal,
      idleTimeoutMs: BODY_IDLE_TIMEOUT_MS
    });
    clearTimeout(timer);
    return {
      response,
      dispose: () => {
        clearTimeout(timer);
        clientSignal.removeEventListener('abort', onAbort);
      }
    };
  } catch (error) {
    clearTimeout(timer);
    clientSignal.removeEventListener('abort', onAbort);
    throw error;
  }
}

async function readFailure(response: Response, model = ''): Promise<UpstreamFailure> {
  const text = await response.text().catch(() => '');
  const normalized = classifyWorkbuddyError(response.status, text, response.headers, model);
  return { status: response.status, text, normalized, headers: response.headers };
}

function failureFromError(error: unknown, status = 502): UpstreamFailure {
  const message = error instanceof Error ? error.message : String(error);
  return { status, text: message, normalized: classifyWorkbuddyError(status, message), headers: new Headers() };
}

// 裸 401 时不刷新：只捡一次已经保存的另一个 access（并发另一请求刚刷过）再试，
// 都没有就把 401 原样带回、不标失效（上游 0.2.100，#3143）。
async function savedNewerAccount(account: accounts.Account): Promise<accounts.Account | null> {
  try {
    const { accounts: list } = await accounts.listAccountsBestEffort();
    const same =
      list.find((item) => item.credentialRef === account.credentialRef) ??
      list.find(
        (item) =>
          item.region === account.region &&
          item.uid === account.uid &&
          (item.enterpriseId ?? '') === (account.enterpriseId ?? '')
      );
    if (same && same.access && same.access !== account.access) return same;
  } catch {
    // 读不到存储就当作没有更新的凭证
  }
  return null;
}

async function markInvalidIfNeeded(account: accounts.Account, normalized: NormalizedWorkbuddyError): Promise<void> {
  if (!normalized.loginExpired) return;
  await accounts
    .markAccountInvalidAt({ region: account.region, uid: account.uid, enterpriseId: account.enterpriseId, credentialRef: account.credentialRef })
    .catch(() => {});
}

function headerValueOf(req: http.IncomingMessage, name: string): string {
  const value = req.headers[name.toLowerCase()];
  if (Array.isArray(value)) return String(value[0] ?? '');
  return typeof value === 'string' ? value : '';
}

async function streamChatResponse(args: {
  res: http.ServerResponse;
  response: Response;
  requestedModel: string;
  clientStream: boolean;
  callInfo: CallInfo;
  isClientAborted: () => boolean;
  dispose: () => void;
}): Promise<void> {
  const { res, response, requestedModel, clientStream, callInfo, isClientAborted, dispose } = args;
  const contentType = response.headers.get('content-type') || '';
  if (!/event-stream/i.test(contentType)) {
    const text = await response.text().catch(() => '');
    dispose();
    let parsed: Record<string, unknown> | null = null;
    try {
      const value: unknown = JSON.parse(text);
      if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>;
    } catch {
      parsed = null;
    }
    if (!parsed) {
      sendOpenAiError(res, 502, '上游返回了无法解析的响应', 'upstream_error');
      return;
    }
    if (parsed.usage && typeof parsed.usage === 'object') {
      applyUsage(callInfo, usageNumbers(parsed.usage as Record<string, unknown>));
    }
    if (clientStream) {
      if (!res.destroyed) {
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache',
          Connection: 'keep-alive',
          'Access-Control-Allow-Origin': '*'
        });
        res.write(`data: ${JSON.stringify(parsed)}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      }
      return;
    }
    sendJson(res, 200, parsed);
    return;
  }
  const reader = response.body?.getReader();
  if (!reader) {
    dispose();
    sendOpenAiError(res, 502, '上游没有返回内容', 'upstream_error');
    return;
  }
  const processor = createChatStreamProcessor(requestedModel);
  const aggregator = clientStream ? null : createChatAggregator(requestedModel);
  const decoder = new TextDecoder();
  let buffer = '';
  let headersSent = false;
  let emitted = 0;
  const writeHeaders = () => {
    if (headersSent || res.destroyed) return;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*'
    });
    headersSent = true;
  };
  const emitFrames = (frames: string[]) => {
    for (const frame of frames) {
      if (frame === '[DONE]') continue;
      if (aggregator) {
        aggregator.push(frame);
        continue;
      }
      if (res.destroyed) continue;
      if (!headersSent) writeHeaders();
      emitted += 1;
      res.write(`data: ${frame}\n\n`);
    }
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (!callInfo.ttftMs) callInfo.ttftMs = Date.now() - callInfo.startedAt;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        emitFrames(processor.feed(line));
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) emitFrames(processor.feed(buffer));
  } catch (error) {
    dispose();
    if (isClientAborted()) {
      if (!res.writableEnded) res.end();
      return;
    }
    if (!headersSent) {
      sendOpenAiError(res, 502, error instanceof Error ? error.message : '上游流读取失败', 'upstream_error');
    } else if (!res.writableEnded) {
      try {
        res.write(`data: ${openAiErrorFrame('上游流读取失败')}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      } catch {
        // 连接已断
      }
    }
    return;
  } finally {
    dispose();
  }
  applyUsage(callInfo, usageNumbers(processor.usage()));
  const streamError = processor.error();
  if (streamError) {
    callInfo.error = streamError.message;
    if (aggregator) {
      sendOpenAiError(res, 502, streamError.message, 'upstream_error', (streamError.code as string | number | null) ?? null);
      return;
    }
    if (!headersSent) {
      sendOpenAiError(res, 502, streamError.message, 'upstream_error', (streamError.code as string | number | null) ?? null);
      return;
    }
    try {
      res.write(`data: ${openAiErrorFrame(streamError.message, streamError.code)}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    } catch {
      // 连接已断
    }
    return;
  }
  if (aggregator) {
    if (!aggregator.complete()) {
      sendOpenAiError(res, 502, '上游流被截断（未收到结束标记）', 'upstream_error');
      return;
    }
    if (aggregator.isEmpty()) {
      sendOpenAiError(res, 502, '上游返回了空内容', 'upstream_error');
      return;
    }
    sendJson(res, 200, aggregator.result());
    return;
  }
  if (!headersSent) {
    if (emitted === 0) {
      sendOpenAiError(res, 502, '上游没有返回任何内容', 'upstream_error');
      return;
    }
    writeHeaders();
  }
  if (!res.destroyed) {
    res.write('data: [DONE]\n\n');
    res.end();
  }
}

async function passThroughMessagesResponse(args: {
  res: http.ServerResponse;
  response: Response;
  callInfo: CallInfo;
  isClientAborted: () => boolean;
  dispose: () => void;
}): Promise<void> {
  const { res, response, callInfo, isClientAborted, dispose } = args;
  const contentType = response.headers.get('content-type') || 'application/json';
  if (/event-stream/i.test(contentType)) {
    const reader = response.body?.getReader();
    if (!reader) {
      dispose();
      sendAnthropicError(res, 502, '上游没有返回内容', 'api_error');
      return;
    }
    const decoder = new TextDecoder();
    const tracker = createAnthropicUsageTracker();
    let headersSent = false;
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        if (!value) continue;
        if (!callInfo.ttftMs) callInfo.ttftMs = Date.now() - callInfo.startedAt;
        if (!headersSent) {
          if (res.destroyed) break;
          res.writeHead(200, {
            'Content-Type': 'text/event-stream; charset=utf-8',
            'Cache-Control': 'no-cache',
            Connection: 'keep-alive',
            'Access-Control-Allow-Origin': '*'
          });
          headersSent = true;
        }
        tracker.feed(decoder.decode(value, { stream: true }));
        res.write(value);
      }
      const tail = decoder.decode();
      if (tail) tracker.feed(tail);
      applyUsage(callInfo, tracker.numbers());
      if (!headersSent) {
        sendAnthropicError(res, 502, '上游没有返回任何内容', 'api_error');
        return;
      }
      if (!res.destroyed && !res.writableEnded) res.end();
    } catch (error) {
      if (isClientAborted()) {
        if (!res.writableEnded) res.end();
        return;
      }
      if (!headersSent) {
        sendAnthropicError(res, 502, error instanceof Error ? error.message : '上游流读取失败', 'api_error');
      } else if (!res.writableEnded) {
        try {
          res.end();
        } catch {
          // 连接已断
        }
      }
    } finally {
      dispose();
    }
    return;
  }
  const text = await response.text().catch(() => '');
  dispose();
  let parsed: Record<string, unknown> | null = null;
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>;
  } catch {
    parsed = null;
  }
  if (parsed?.usage && typeof parsed.usage === 'object') {
    applyUsage(callInfo, usageNumbers(parsed.usage as Record<string, unknown>));
  }
  if (res.destroyed || res.writableEnded) return;
  const body = Buffer.from(text, 'utf8');
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': body.length,
    'Access-Control-Allow-Origin': '*'
  });
  res.end(body);
}

async function streamChatFromMessagesResponse(args: {
  res: http.ServerResponse;
  response: Response;
  requestedModel: string;
  clientStream: boolean;
  callInfo: CallInfo;
  isClientAborted: () => boolean;
  dispose: () => void;
}): Promise<void> {
  const { res, response, requestedModel, clientStream, callInfo, isClientAborted, dispose } = args;
  const contentType = response.headers.get('content-type') || '';
  const translator = createMessagesToChatTranslator(requestedModel);
  const aggregator = clientStream ? null : createChatAggregator(requestedModel);
  let headersSent = false;
  const writeHeaders = () => {
    if (headersSent || res.destroyed) return;
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
      'Access-Control-Allow-Origin': '*'
    });
    headersSent = true;
  };
  const emit = (frames: string[]): void => {
    for (const frame of frames) {
      if (frame === '[DONE]') continue;
      if (aggregator) {
        aggregator.push(frame);
        continue;
      }
      if (res.destroyed) continue;
      if (!headersSent) writeHeaders();
      res.write(`data: ${frame}\n\n`);
    }
  };
  if (!/event-stream/i.test(contentType)) {
    const text = await response.text().catch(() => '');
    dispose();
    let parsed: Record<string, unknown> | null = null;
    try {
      const value: unknown = JSON.parse(text);
      if (value && typeof value === 'object' && !Array.isArray(value)) parsed = value as Record<string, unknown>;
    } catch {
      parsed = null;
    }
    if (!parsed) {
      sendOpenAiError(res, 502, '上游返回了无法解析的响应', 'upstream_error');
      return;
    }
    if (parsed.error && typeof parsed.error === 'object') {
      const error = parsed.error as Record<string, unknown>;
      const message = typeof error.message === 'string' ? error.message : '上游返回错误';
      sendOpenAiError(res, 502, message, 'upstream_error', (error.type as string | number | null) ?? null);
      return;
    }
    if (parsed.usage && typeof parsed.usage === 'object') {
      applyUsage(callInfo, usageNumbers(parsed.usage as Record<string, unknown>));
    }
    if (clientStream) {
      if (res.destroyed) return;
      writeHeaders();
      for (const frame of translator.framesFromMessage(parsed)) {
        if (frame === '[DONE]') continue;
        res.write(`data: ${frame}\n\n`);
      }
      res.write('data: [DONE]\n\n');
      res.end();
      return;
    }
    sendJson(res, 200, anthropicMessageToChatCompletion(parsed, requestedModel));
    return;
  }
  const reader = response.body?.getReader();
  if (!reader) {
    dispose();
    sendOpenAiError(res, 502, '上游没有返回内容', 'upstream_error');
    return;
  }
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value) continue;
      if (!callInfo.ttftMs) callInfo.ttftMs = Date.now() - callInfo.startedAt;
      buffer += decoder.decode(value, { stream: true });
      let index;
      while ((index = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, index).replace(/\r$/, '');
        buffer = buffer.slice(index + 1);
        emit(translator.feedLine(line));
      }
    }
    buffer += decoder.decode();
    if (buffer.trim()) emit(translator.feedLine(buffer));
  } catch (error) {
    dispose();
    if (isClientAborted()) {
      if (!res.writableEnded) res.end();
      return;
    }
    if (!headersSent) {
      sendOpenAiError(res, 502, error instanceof Error ? error.message : '上游流读取失败', 'upstream_error');
    } else if (!res.writableEnded) {
      try {
        res.write(`data: ${openAiErrorFrame('上游流读取失败')}\n\n`);
        res.write('data: [DONE]\n\n');
        res.end();
      } catch {
        // 连接已断
      }
    }
    return;
  } finally {
    dispose();
  }
  applyUsage(callInfo, translator.numbers());
  const streamError = translator.error();
  if (streamError) {
    callInfo.error = streamError.message;
    if (aggregator) {
      sendOpenAiError(res, 502, streamError.message, 'upstream_error', (streamError.code as string | number | null) ?? null);
      return;
    }
    if (!headersSent) {
      sendOpenAiError(res, 502, streamError.message, 'upstream_error', (streamError.code as string | number | null) ?? null);
      return;
    }
    try {
      res.write(`data: ${openAiErrorFrame(streamError.message, streamError.code)}\n\n`);
      res.write('data: [DONE]\n\n');
      res.end();
    } catch {
      // 连接已断
    }
    return;
  }
  if (aggregator) {
    if (!translator.finished()) {
      sendOpenAiError(res, 502, '上游流被截断（未收到结束标记）', 'upstream_error');
      return;
    }
    if (aggregator.isEmpty()) {
      sendOpenAiError(res, 502, '上游返回了空内容', 'upstream_error');
      return;
    }
    sendJson(res, 200, aggregator.result());
    return;
  }
  if (!headersSent) {
    sendOpenAiError(res, 502, '上游没有返回任何内容', 'upstream_error');
    return;
  }
  if (!res.destroyed) {
    res.write('data: [DONE]\n\n');
    res.end();
  }
}

async function handleChat(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const cfg = readConfig();
  const abortController = new AbortController();
  let clientAborted = false;
  const callInfo: CallInfo = {
    kind: 'chat',
    model: '',
    stream: false,
    switches: 0,
    account: '',
    accountKey: '',
    region: '',
    inputTokens: null,
    outputTokens: null,
    cacheRead: null,
    ttftMs: 0,
    startedAt: Date.now(),
    error: ''
  };
  res.on('close', () => {
    if (!res.writableEnded) {
      clientAborted = true;
      abortController.abort();
    }
  });
  setupCallLogging(res, callInfo, () => clientAborted);
  if (!authorized(req, cfg)) {
    return sendOpenAiError(res, 401, AUTH_ERROR_MESSAGE, 'authentication_error');
  }
  let rawBody: string;
  try {
    rawBody = await readBody(req);
  } catch (error) {
    const code = (error as Error & { code?: string }).code;
    const status = code === 'BODY_TOO_LARGE' ? 413 : code === 'REQUEST_ABORTED' ? 499 : 400;
    callInfo.error = (error as Error).message || '请求读取失败';
    if (status === 413) {
      res.on('finish', () => req.destroy());
      sendOpenAiError(res, status, callInfo.error, 'invalid_request_error', null, { Connection: 'close' });
      return;
    }
    return sendOpenAiError(res, status, callInfo.error, 'invalid_request_error');
  }
  let payload: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(rawBody);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not object');
    payload = parsed as Record<string, unknown>;
  } catch {
    return sendOpenAiError(res, 400, '请求体不是合法 JSON', 'invalid_request_error');
  }
  const requestedModel = typeof payload.model === 'string' ? payload.model.trim() : '';
  callInfo.model = requestedModel;
  callInfo.stream = payload.stream === true;
  if (!requestedModel) return sendOpenAiError(res, 400, '缺少 model', 'invalid_request_error');
  const resolved = resolveModel(requestedModel);
  callInfo.region = resolved.region;
  if (isModelDisabled(cfg, resolved.requested)) {
    return sendOpenAiError(
      res,
      404,
      `模型 ${resolved.requested} 已在插件页停用，请在模型列表重新启用`,
      'invalid_request_error',
      'model_not_found'
    );
  }
  const nativeViaChat = isNativeMessagesModel(resolved.region, resolved.upstreamModel);
  if (await freeOnlyReject(res, '/v1/chat/completions', resolved.region, resolved.upstreamModel, cfg)) return;
  const preparedBody = nativeViaChat
    ? buildMessagesBodyFromChat(payload, resolved.upstreamModel)
    : prepareChatRequest(payload, resolved.upstreamModel, resolved.info?.defaultEffort);
  const conversationId = conversationIdFrom(req.headers, payload);
  let selection: Selection;
  try {
    selection = await selectCandidates(resolved, conversationId, cfg);
  } catch (error) {
    return sendOpenAiError(res, 500, error instanceof Error ? error.message : '读取账号失败', 'proxy_error');
  }
  if (selection.candidates.length === 0) {
    return sendNoCandidates(res, '/v1/chat/completions', resolved, selection);
  }
  const deps = tokenDeps();
  const regionCfg = getRegion(resolved.region);
  let lastFailure: UpstreamFailure | null = null;

  for (let index = 0; index < selection.candidates.length; index += 1) {
    if (clientAborted) return;
    if (index > 0) callInfo.switches += 1;
    let account = selection.candidates[index];
    callInfo.account = account.uid.slice(-4);
    callInfo.accountKey = tokens.tokenAccountKey(account);
    let release: (() => void) | null = null;
    try {
      release = await lock.acquire(tokens.tokenAccountKey(account), {
        signal: abortController.signal,
        timeoutMs: 30000
      });
    } catch (error) {
      if (clientAborted) return;
      lastFailure = failureFromError(new Error('该账号仍在处理上一条请求'), 429);
      continue;
    }
    try {
      try {
        const fresh = await tokens.ensureFreshToken(account as tokens.TokenAccount, deps);
        account = { ...account, ...fresh.account } as accounts.Account;
      } catch (error) {
        if (error instanceof tokens.SignInExpiredError) {
          await accounts
            .markAccountInvalidAt({ region: account.region, uid: account.uid, enterpriseId: account.enterpriseId, credentialRef: account.credentialRef })
            .catch(() => {});
        }
        lastFailure = failureFromError(error, 401);
        continue;
      }
      let authRetried = false;
      for (;;) {
        if (clientAborted) return;
        const signIn = toSignIn(account);
        const headers = buildUpstreamHeaders(regionCfg, account, payload, conversationId);
        if (nativeViaChat) {
          headers['anthropic-version'] = headerValueOf(req, 'anthropic-version') || '2023-06-01';
          const beta = headerValueOf(req, 'anthropic-beta');
          if (beta) headers['anthropic-beta'] = beta;
        }
        const url = endpointOf(regionCfg, signIn) + (nativeViaChat ? '/v1/messages' : '/v2/chat/completions');
        let posted: { response: Response; dispose: () => void };
        try {
          posted = await postUpstream(url, headers, preparedBody, abortController.signal);
        } catch (error) {
          if (clientAborted) return;
          selection.pool.markAccountCooldown(account, NETWORK_COOLDOWN_MS);
          lastFailure = failureFromError(error, 502);
          break;
        }
        const response = posted.response;
        if (response.status === 401 && !authRetried) {
          const text = await response.text().catch(() => '');
          posted.dispose();
          // 裸 401（无 invalid_token 亦无 WorkBuddy 码：HTML/JSON 无 code/空体）不花 refresh token
          if (isBareUnauthorized(401, text, response.headers)) {
            const newer = account.refresh ? await savedNewerAccount(account) : null;
            if (newer) {
              account = newer;
              authRetried = true;
              continue;
            }
            const bare = classifyWorkbuddyError(401, text, response.headers);
            lastFailure = { status: 401, text, normalized: bare, headers: response.headers };
            break;
          }
          let refreshed: tokens.TokenAccount | null = null;
          try {
            refreshed = await tokens.refreshAfterUnauthorized(account as tokens.TokenAccount, deps, { alreadyLocked: true });
          } catch (error) {
            if (error instanceof tokens.SignInExpiredError) {
              await accounts
                .markAccountInvalidAt({ region: account.region, uid: account.uid, enterpriseId: account.enterpriseId, credentialRef: account.credentialRef })
                .catch(() => {});
            }
          }
          if (refreshed && (refreshed.access !== account.access || refreshed.refresh !== account.refresh)) {
            account = { ...account, ...refreshed } as accounts.Account;
            authRetried = true;
            continue;
          }
          const normalized = classifyWorkbuddyError(401, text, response.headers);
          await markInvalidIfNeeded(account, normalized);
          lastFailure = { status: 401, text, normalized, headers: response.headers };
          break;
        }
        if (response.status >= 400) {
          const failure = await readFailure(response, resolved.upstreamModel);
          posted.dispose();
          if (failure.normalized.kind === 'offline') {
            if (failure.normalized.offline) markModelOffline(resolved.region, failure.normalized.offline.id, nowMs());
            callInfo.error = failure.normalized.message;
            return sendNormalizedError(res, '/v1/chat/completions', failure.normalized);
          }
          quota.invalidateQuotaCache(tokens.tokenAccountKey(account));
          if (failure.status === 403) selection.pool.excludeModel(account, resolved.requested);
          else if (failure.status === 429) {
            selection.pool.markModelCooldown(account, resolved.requested, failure.normalized.resetAt);
          } else if (failure.status >= 500) {
            selection.pool.markAccountCooldown(account, NETWORK_COOLDOWN_MS);
          } else if (failure.normalized.kind === 'exhausted') {
            selection.pool.markAccountCooldown(account, EXHAUSTED_COOLDOWN_MS);
          }
          remindQuota(account, cfg);
          await markInvalidIfNeeded(account, failure.normalized);
          lastFailure = failure;
          if (
            failure.status === 401 ||
            failure.status === 403 ||
            failure.status === 429 ||
            failure.status >= 500 ||
            failure.normalized.kind === 'exhausted'
          ) {
            if (failure.status === 429 && index < selection.candidates.length - 1) {
              logHiddenRefusal(callInfo, failure);
            }
            break;
          }
          callInfo.error = failure.normalized.message;
          return sendNormalizedError(res, '/v1/chat/completions', failure.normalized);
        }
        clearModelOffline(resolved.region, resolved.upstreamModel);
        let totalTimer: ReturnType<typeof setTimeout> | null = null;
        if (!callInfo.stream) {
          totalTimer = setTimeout(
            () => abortController.abort(new Error('非流式聚合超时')),
            NON_STREAM_TOTAL_TIMEOUT_MS
          );
        }
        try {
          const streamArgs = {
            res,
            response,
            requestedModel: resolved.requested,
            clientStream: callInfo.stream,
            callInfo,
            isClientAborted: () => clientAborted,
            dispose: posted.dispose
          };
          if (nativeViaChat) await streamChatFromMessagesResponse(streamArgs);
          else await streamChatResponse(streamArgs);
        } catch (error) {
          posted.dispose();
          if (!res.headersSent) {
            sendOpenAiError(res, 502, error instanceof Error ? error.message : '响应转发失败', 'upstream_error');
          } else if (!res.writableEnded) {
            res.end();
          }
        } finally {
          if (totalTimer) clearTimeout(totalTimer);
        }
        return;
      }
    } finally {
      if (release) release();
    }
  }
  if (clientAborted) return;
  if (lastFailure) {
    callInfo.error = lastFailure.normalized.message;
    return sendNormalizedError(res, '/v1/chat/completions', lastFailure.normalized);
  }
  return sendOpenAiError(
    res,
    503,
    `WorkBuddy：区域 ${resolved.region} 没有可用账号（region_unavailable）`,
    'upstream_error',
    'region_unavailable'
  );
}

async function handleMessages(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const cfg = readConfig();
  const abortController = new AbortController();
  let clientAborted = false;
  const callInfo: CallInfo = {
    kind: 'messages',
    model: '',
    stream: false,
    switches: 0,
    account: '',
    accountKey: '',
    region: '',
    inputTokens: null,
    outputTokens: null,
    cacheRead: null,
    ttftMs: 0,
    startedAt: Date.now(),
    error: ''
  };
  res.on('close', () => {
    if (!res.writableEnded) {
      clientAborted = true;
      abortController.abort();
    }
  });
  setupCallLogging(res, callInfo, () => clientAborted);
  if (!authorized(req, cfg)) {
    return sendAnthropicError(res, 401, AUTH_ERROR_MESSAGE, 'authentication_error');
  }
  let rawBody: string;
  try {
    rawBody = await readBody(req);
  } catch (error) {
    const code = (error as Error & { code?: string }).code;
    const status = code === 'BODY_TOO_LARGE' ? 413 : code === 'REQUEST_ABORTED' ? 499 : 400;
    callInfo.error = (error as Error).message || '请求读取失败';
    if (status === 413) {
      res.on('finish', () => req.destroy());
      sendAnthropicError(res, status, callInfo.error, 'invalid_request_error', { Connection: 'close' });
      return;
    }
    return sendAnthropicError(res, status, callInfo.error, 'invalid_request_error');
  }
  const prepared = prepareMessagesBody(rawBody);
  if (!prepared.parsed) {
    return sendAnthropicError(res, 400, '请求体不是合法 JSON', 'invalid_request_error');
  }
  const payload = prepared.parsed;
  const requestedModel = typeof payload.model === 'string' ? payload.model.trim() : '';
  callInfo.model = requestedModel;
  callInfo.stream = payload.stream === true;
  if (!requestedModel) return sendAnthropicError(res, 400, '缺少 model', 'invalid_request_error');
  const resolved = resolveModel(requestedModel);
  callInfo.region = resolved.region;
  if (isModelDisabled(cfg, resolved.requested)) {
    return sendAnthropicError(
      res,
      404,
      `模型 ${resolved.requested} 已在插件页停用，请在模型列表重新启用`,
      'not_found_error'
    );
  }
  if (!isNativeMessagesModel(resolved.region, resolved.upstreamModel)) {
    return sendAnthropicError(
      res,
      400,
      `模型 ${requestedModel} 不支持 /v1/messages，请改用 /v1/chat/completions 调用`,
      'invalid_request_error'
    );
  }
  if (await freeOnlyReject(res, '/v1/messages', resolved.region, resolved.upstreamModel, cfg)) return;
  const conversationId = conversationIdFrom(req.headers, payload);
  let selection: Selection;
  try {
    selection = await selectCandidates(resolved, conversationId, cfg);
  } catch (error) {
    return sendAnthropicError(res, 500, error instanceof Error ? error.message : '读取账号失败', 'api_error');
  }
  if (selection.candidates.length === 0) {
    return sendNoCandidates(res, '/v1/messages', resolved, selection);
  }
  const deps = tokenDeps();
  const regionCfg = getRegion(resolved.region);
  const anthropicBeta = headerValueOf(req, 'anthropic-beta');
  const anthropicVersion = headerValueOf(req, 'anthropic-version') || '2023-06-01';
  let lastFailure: UpstreamFailure | null = null;

  for (let index = 0; index < selection.candidates.length; index += 1) {
    if (clientAborted) return;
    if (index > 0) callInfo.switches += 1;
    let account = selection.candidates[index];
    callInfo.account = account.uid.slice(-4);
    callInfo.accountKey = tokens.tokenAccountKey(account);
    let release: (() => void) | null = null;
    try {
      release = await lock.acquire(tokens.tokenAccountKey(account), {
        signal: abortController.signal,
        timeoutMs: 30000
      });
    } catch (error) {
      if (clientAborted) return;
      lastFailure = failureFromError(new Error('该账号仍在处理上一条请求'), 429);
      continue;
    }
    try {
      try {
        const fresh = await tokens.ensureFreshToken(account as tokens.TokenAccount, deps);
        account = { ...account, ...fresh.account } as accounts.Account;
      } catch (error) {
        if (error instanceof tokens.SignInExpiredError) {
          await accounts
            .markAccountInvalidAt({ region: account.region, uid: account.uid, enterpriseId: account.enterpriseId, credentialRef: account.credentialRef })
            .catch(() => {});
        }
        lastFailure = failureFromError(error, 401);
        continue;
      }
      let authRetried = false;
      let retriedThinking = false;
      let currentBody = prepared.body;
      for (;;) {
        if (clientAborted) return;
        const signIn = toSignIn(account);
        const headers = buildUpstreamHeaders(regionCfg, account, payload, conversationId);
        headers['anthropic-version'] = anthropicVersion;
        if (anthropicBeta) headers['anthropic-beta'] = anthropicBeta;
        const url = endpointOf(regionCfg, signIn) + '/v1/messages';
        let posted: { response: Response; dispose: () => void };
        try {
          posted = await postUpstream(url, headers, currentBody, abortController.signal);
        } catch (error) {
          if (clientAborted) return;
          selection.pool.markAccountCooldown(account, NETWORK_COOLDOWN_MS);
          lastFailure = failureFromError(error, 502);
          break;
        }
        const response = posted.response;
        if (response.status === 401 && !authRetried) {
          const text = await response.text().catch(() => '');
          posted.dispose();
          // 裸 401（无 invalid_token 亦无 WorkBuddy 码：HTML/JSON 无 code/空体）不花 refresh token
          if (isBareUnauthorized(401, text, response.headers)) {
            const newer = account.refresh ? await savedNewerAccount(account) : null;
            if (newer) {
              account = newer;
              authRetried = true;
              continue;
            }
            const bare = classifyWorkbuddyError(401, text, response.headers);
            lastFailure = { status: 401, text, normalized: bare, headers: response.headers };
            break;
          }
          let refreshed: tokens.TokenAccount | null = null;
          try {
            refreshed = await tokens.refreshAfterUnauthorized(account as tokens.TokenAccount, deps, { alreadyLocked: true });
          } catch (error) {
            if (error instanceof tokens.SignInExpiredError) {
              await accounts
                .markAccountInvalidAt({ region: account.region, uid: account.uid, enterpriseId: account.enterpriseId, credentialRef: account.credentialRef })
                .catch(() => {});
            }
          }
          if (refreshed && (refreshed.access !== account.access || refreshed.refresh !== account.refresh)) {
            account = { ...account, ...refreshed } as accounts.Account;
            authRetried = true;
            continue;
          }
          const normalized = classifyWorkbuddyError(401, text, response.headers);
          await markInvalidIfNeeded(account, normalized);
          lastFailure = { status: 401, text, normalized, headers: response.headers };
          break;
        }
        if (response.status >= 400) {
          const failure = await readFailure(response, resolved.upstreamModel);
          posted.dispose();
          if (failure.status === 400 && failure.normalized.kind === 'bad_signature' && !retriedThinking) {
            const stripped = stripAllThinking(currentBody);
            if (stripped) {
              currentBody = stripped;
              retriedThinking = true;
              continue;
            }
          }
          if (failure.normalized.kind === 'offline') {
            if (failure.normalized.offline) markModelOffline(resolved.region, failure.normalized.offline.id, nowMs());
            callInfo.error = failure.normalized.message;
            return sendNormalizedError(res, '/v1/messages', failure.normalized);
          }
          quota.invalidateQuotaCache(tokens.tokenAccountKey(account));
          if (failure.status === 403) selection.pool.excludeModel(account, resolved.requested);
          else if (failure.status === 429) {
            selection.pool.markModelCooldown(account, resolved.requested, failure.normalized.resetAt);
          } else if (failure.status >= 500) {
            selection.pool.markAccountCooldown(account, NETWORK_COOLDOWN_MS);
          } else if (failure.normalized.kind === 'exhausted') {
            selection.pool.markAccountCooldown(account, EXHAUSTED_COOLDOWN_MS);
          }
          remindQuota(account, cfg);
          await markInvalidIfNeeded(account, failure.normalized);
          lastFailure = failure;
          if (
            failure.status === 401 ||
            failure.status === 403 ||
            failure.status === 429 ||
            failure.status >= 500 ||
            failure.normalized.kind === 'exhausted'
          ) {
            if (failure.status === 429 && index < selection.candidates.length - 1) {
              logHiddenRefusal(callInfo, failure);
            }
            break;
          }
          callInfo.error = failure.normalized.message;
          return sendNormalizedError(res, '/v1/messages', failure.normalized);
        }
        clearModelOffline(resolved.region, resolved.upstreamModel);
        try {
          await passThroughMessagesResponse({
            res,
            response,
            callInfo,
            isClientAborted: () => clientAborted,
            dispose: posted.dispose
          });
        } catch (error) {
          posted.dispose();
          if (!res.headersSent) {
            sendAnthropicError(res, 502, error instanceof Error ? error.message : '响应转发失败', 'api_error');
          } else if (!res.writableEnded) {
            res.end();
          }
        }
        return;
      }
    } finally {
      if (release) release();
    }
  }
  if (clientAborted) return;
  if (lastFailure) {
    callInfo.error = lastFailure.normalized.message;
    return sendNormalizedError(res, '/v1/messages', lastFailure.normalized);
  }
  return sendAnthropicError(
    res,
    503,
    `WorkBuddy：区域 ${resolved.region} 没有可用账号（region_unavailable）`,
    'api_error'
  );
}

async function handleModels(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const cfg = readConfig();
  if (!authorized(req, cfg)) return sendOpenAiError(res, 401, AUTH_ERROR_MESSAGE, 'authentication_error');
  let list: accounts.Account[] = [];
  try {
    list = await accounts.listAccounts();
  } catch {
    list = [];
  }
  const loaded = await loadCatalog({
    accounts: list,
    ...(runtimeOptions.fetchImpl ? { fetchImpl: runtimeOptions.fetchImpl } : {}),
    now: nowMs()
  });
  sendJson(res, 200, {
    object: 'list',
    data: catalogModelObjects(loaded.models, cfg.freeOnly === true).filter(
      (item) => !isModelDisabled(cfg, String(item.id ?? ''))
    ),
    as_of: CATALOG_AS_OF
  });
}

async function handleMe(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const cfg = readConfig();
  if (!authorized(req, cfg)) return sendOpenAiError(res, 401, AUTH_ERROR_MESSAGE, 'authentication_error');
  let list: accounts.Account[] = [];
  try {
    list = await accounts.listAccounts();
  } catch (error) {
    return sendOpenAiError(res, 500, error instanceof Error ? error.message : '读取账号失败', 'proxy_error');
  }
  const quotaByKey = new Map<string, quota.QuotaResult>();
  const rows = freeWindow.readCallRowsSync();
  await Promise.all(
    list.map(async (account) => {
      const key = tokens.tokenAccountKey(account);
      try {
        quotaByKey.set(
          key,
          await quota.fetchQuota(account, {
            ...(runtimeOptions.fetchImpl ? { fetchImpl: runtimeOptions.fetchImpl } : {}),
            now: nowMs(),
            cnFlashEstimate: cfg.cnFlashEstimate === true,
            aiFlashEstimate: cfg.aiFlashEstimate === true,
            tokenDeps: tokenDeps(),
            rows,
            ...(runtimeOptions.log ? { log: runtimeOptions.log } : {})
          })
        );
      } catch (error) {
        quotaByKey.set(key, {
          plan: '',
          windows: [],
          fetchedAt: nowMs(),
          signIn: 'kept',
          error: error instanceof Error ? error.message : String(error)
        });
      }
    })
  );
  sendJson(res, 200, {
    object: 'proxy.me',
    accounts: list.map((account) => ({
      uidSuffix: account.uid.slice(-4),
      name: account.name,
      nickname: account.nickname,
      region: account.region,
      kind: account.kind,
      enabled: account.enabled,
      invalid: account.invalidAt > 0 || tokens.isAccountInvalid(account as tokens.TokenAccount),
      expiresAt: account.expiresAt,
      quota: quotaByKey.get(tokens.tokenAccountKey(account))
    })),
    listenPort,
    uptime: Math.floor(process.uptime())
  });
}

async function handleHealth(_req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  let total = 0;
  let available = 0;
  try {
    const list = await accounts.listAccounts();
    total = list.length;
    available = list.filter(
      (account) =>
        account.enabled !== false &&
        !(account.invalidAt > 0) &&
        !tokens.isAccountInvalid(account as tokens.TokenAccount)
    ).length;
  } catch {
    total = 0;
    available = 0;
  }
  sendJson(res, 200, {
    ok: true,
    service: 'workbuddy-gateway',
    version: pluginVersion(),
    running: true,
    port: listenPort,
    pid: process.pid,
    accounts: total,
    available
  });
}

async function handleCountTokens(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const cfg = readConfig();
  if (!authorized(req, cfg)) return sendAnthropicError(res, 401, AUTH_ERROR_MESSAGE, 'authentication_error');
  sendAnthropicError(res, 404, 'count_tokens 未提供，由宿主本地估算', 'not_found_error');
}

async function handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  if (req.method === 'OPTIONS') {
    res.writeHead(204, {
      'Access-Control-Allow-Origin': '*',
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Authorization, Content-Type, x-api-key, anthropic-beta, anthropic-version'
    });
    res.end();
    return;
  }
  const url = new URL(req.url || '/', 'http://127.0.0.1');
  const path = url.pathname;
  if (req.method === 'GET' && (path === '/health' || path === '/')) return handleHealth(req, res);
  if (req.method === 'GET' && path === '/v1/models') return handleModels(req, res);
  if (req.method === 'GET' && path === '/v1/me') return handleMe(req, res);
  if (req.method === 'POST' && path === '/v1/chat/completions') return handleChat(req, res);
  if (req.method === 'POST' && path === '/v1/messages') return handleMessages(req, res);
  if (req.method === 'POST' && path === '/v1/messages/count_tokens') return handleCountTokens(req, res);
  if (path.startsWith('/v1/messages')) {
    return sendAnthropicError(res, 404, `未知路由 ${req.method} ${path}`, 'not_found_error');
  }
  return sendOpenAiError(res, 404, `未知路由 ${req.method} ${path}`, 'not_found_error', 'not_found');
}
