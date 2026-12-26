import { randomBytes } from 'node:crypto';
import { getRegion, type RegionId } from './regions';
import { completeAuth, pollAuthToken, startAuth } from './workbuddy';
import * as accountsStore from './accounts';
import * as tokens from './tokens';
import * as quota from './quota';
import * as systemLog from './system-log';
import { readState, writeState } from './state';
import { publicAccountView, type PublicAccount } from './account-view';

export type LoginStatus = 'pending' | 'done' | 'failed' | 'cancelled';

export interface LoginSnapshot {
  sessionId: string;
  region: RegionId;
  status: LoginStatus;
  authUrl: string;
  startedAt: number;
  expiresAt: number;
  account?: PublicAccount;
  error?: string;
}

export interface LoginOptions {
  fetchImpl?: typeof fetch;
  now?: () => number;
  pollIntervalMs?: number;
  timeoutMs?: number;
  auto?: boolean;
  force?: boolean;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

interface LoginSession {
  id: string;
  region: RegionId;
  state: string;
  authUrl: string;
  status: LoginStatus;
  startedAt: number;
  expiresAt: number;
  errors: number;
  error: string;
  polling: boolean;
  lastPollAt: number;
  tokenData?: Record<string, unknown>;
  account?: PublicAccount;
  fetchImpl?: typeof fetch;
  now: () => number;
  pollIntervalMs: number;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

const POLL_THROTTLE_MS = 500;
const sessions = new Map<string, LoginSession>();
let latestId = '';

function snapshot(session: LoginSession): LoginSnapshot {
  return {
    sessionId: session.id,
    region: session.region,
    status: session.status,
    authUrl: session.authUrl,
    startedAt: session.startedAt,
    expiresAt: session.expiresAt,
    ...(session.account ? { account: session.account } : {}),
    ...(session.error ? { error: session.error } : {})
  };
}

function latestSession(): LoginSession | null {
  if (!latestId) return null;
  return sessions.get(latestId) ?? null;
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

function persistLogin(session: LoginSession): void {
  try {
    const saved = readState();
    saved.login = {
      region: session.region,
      state: session.state,
      authUrl: session.authUrl,
      startedAt: session.startedAt,
      expiresAt: session.expiresAt
    };
    writeState(saved);
  } catch {
    // 状态落盘失败不影响内存登录
  }
}

function clearPersistedLogin(): void {
  try {
    const saved = readState();
    if (!saved.login) return;
    saved.login = null;
    writeState(saved);
  } catch {
    // 忽略清理失败
  }
}

function startLoop(id: string): void {
  const loop = async (): Promise<void> => {
    for (;;) {
      const session = sessions.get(id);
      if (!session || session.status !== 'pending') return;
      await pollLoginOnce(id, { force: true });
      if (session.status !== 'pending') return;
      await sleep(session.pollIntervalMs);
    }
  };
  void loop().catch((error) => {
    const session = sessions.get(id);
    if (!session) return;
    session.status = 'failed';
    session.error = error instanceof Error ? error.message : String(error);
    clearPersistedLogin();
    systemLog.push('error', `登录轮询异常：${session.error}`);
  });
}

function createSession(
  regionId: RegionId,
  auth: { state: string; authUrl: string },
  options: {
    startedAt: number;
    expiresAt: number;
    pollIntervalMs: number;
    fetchImpl?: typeof fetch;
    now: () => number;
    log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  }
): LoginSession {
  const id = randomBytes(8).toString('hex');
  const session: LoginSession = {
    id,
    region: regionId,
    state: auth.state,
    authUrl: auth.authUrl,
    status: 'pending',
    startedAt: options.startedAt,
    expiresAt: options.expiresAt,
    errors: 0,
    error: '',
    polling: false,
    lastPollAt: 0,
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    now: options.now,
    pollIntervalMs: options.pollIntervalMs,
    ...(options.log ? { log: options.log } : {})
  };
  sessions.set(id, session);
  latestId = id;
  while (sessions.size > 5) {
    const oldest = sessions.keys().next().value;
    if (oldest === undefined) break;
    sessions.delete(oldest);
  }
  persistLogin(session);
  return session;
}

export function resetLoginSessions(): void {
  for (const session of sessions.values()) session.status = 'cancelled';
  sessions.clear();
  latestId = '';
}

export async function startLogin(regionId: RegionId, options: LoginOptions = {}): Promise<LoginSnapshot> {
  const previous = latestSession();
  if (previous && previous.status === 'pending') {
    previous.status = 'cancelled';
    previous.error = '已开始新的登录';
  }
  clearPersistedLogin();
  const region = getRegion(regionId);
  const nowFn = options.now ?? (() => Date.now());
  const fetchImpl = options.fetchImpl;
  const auth = await startAuth(region, {
    ...(fetchImpl ? { fetchImpl } : {}),
    now: nowFn()
  });
  const now = nowFn();
  const session = createSession(
    regionId,
    auth,
    {
      startedAt: now,
      expiresAt: now + Math.max(10_000, options.timeoutMs ?? 300_000),
      pollIntervalMs: Math.max(10, options.pollIntervalMs ?? 1000),
      ...(fetchImpl ? { fetchImpl } : {}),
      now: nowFn,
      ...(options.log ? { log: options.log } : {})
    }
  );
  systemLog.push('info', `开始 WorkBuddy 登录（${region.name}）`);
  if (options.auto !== false) startLoop(session.id);
  return snapshot(session);
}

export function resumePersistedLogin(options: LoginOptions = {}): LoginSnapshot | null {
  const existing = latestSession();
  if (existing && existing.status === 'pending') return snapshot(existing);
  let saved;
  try {
    saved = readState().login;
  } catch {
    saved = null;
  }
  if (!saved) return null;
  const nowFn = options.now ?? (() => Date.now());
  const now = nowFn();
  if (now >= saved.expiresAt) {
    clearPersistedLogin();
    systemLog.push('info', '清理已过期的登录会话');
    return null;
  }
  const session = createSession(saved.region, { state: saved.state, authUrl: saved.authUrl }, {
    startedAt: saved.startedAt,
    expiresAt: saved.expiresAt,
    pollIntervalMs: Math.max(10, options.pollIntervalMs ?? 1000),
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    now: nowFn,
    ...(options.log ? { log: options.log } : {})
  });
  systemLog.push('info', `恢复未完成的登录（${getRegion(saved.region).name}）`);
  if (options.auto !== false) startLoop(session.id);
  return snapshot(session);
}

export async function pollLoginOnce(sessionId: string, options: LoginOptions = {}): Promise<LoginSnapshot | null> {
  const session = sessions.get(sessionId);
  if (!session) return null;
  if (session.status !== 'pending') return snapshot(session);
  if (session.polling) return snapshot(session);
  const nowFn = options.now ?? session.now;
  const now = nowFn();
  if (now >= session.expiresAt) {
    session.status = 'failed';
    session.error = '登录超时，请重新发起或改用粘贴导入';
    clearPersistedLogin();
    systemLog.push('warn', `登录超时（${getRegion(session.region).name}）`);
    return snapshot(session);
  }
  if (!options.force && now - session.lastPollAt < POLL_THROTTLE_MS) return snapshot(session);
  session.polling = true;
  session.lastPollAt = now;
  try {
    const region = getRegion(session.region);
    const fetchImpl = options.fetchImpl ?? session.fetchImpl;
    const callOptions = {
      ...(fetchImpl ? { fetchImpl } : {}),
      now
    };
    let token = session.tokenData;
    if (!token) {
      const got = await pollAuthToken(region, session.state, callOptions);
      if (!got) return snapshot(session);
      const access = typeof got.accessToken === 'string' ? got.accessToken.trim() : '';
      if (!access) throw new Error(`${region.name} 没有返回 access token`);
      token = got;
      session.tokenData = token;
      systemLog.push('info', `已取得 WorkBuddy 授权 token（${region.name}），正在读取账号信息`);
    }
    const draft = await completeAuth(region, session.state, token, callOptions);
    if (session.status !== 'pending') return snapshot(session);
    if (!draft) {
      // login/account 尚未返回（12151）；保留已拿到的 token，下一轮继续查
      session.errors = 0;
      return snapshot(session);
    }
    if (!draft.uid) throw new Error(`${region.name} 没有返回账号 uid`);
    const saved = await accountsStore.saveAccount(draft, now);
    session.status = 'done';
    session.account = publicAccountView(saved);
    session.error = '';
    session.tokenData = undefined;
    clearPersistedLogin();
    quota.invalidateQuotaCache(tokens.tokenAccountKey(saved));
    systemLog.push('info', `登录成功：${saved.name || saved.uid.slice(-4)}（${saved.region}）`);
    session.log?.('info', `登录成功：${saved.name || saved.uid.slice(-4)}`);
    return snapshot(session);
  } catch (error) {
    session.errors += 1;
    session.error = error instanceof Error ? error.message : String(error);
    systemLog.push('warn', `登录轮询失败（${session.errors}）：${session.error}`);
  } finally {
    session.polling = false;
  }
  return snapshot(session);
}

export async function refreshLogin(sessionId?: string, options: LoginOptions = {}): Promise<LoginSnapshot | null> {
  let session = sessionId ? sessions.get(sessionId) ?? null : latestSession();
  if (!session && !sessionId) {
    const resumed = resumePersistedLogin(options);
    if (!resumed) return null;
    session = sessions.get(resumed.sessionId) ?? null;
  }
  if (!session) return null;
  if (session.status === 'pending') return await pollLoginOnce(session.id, options);
  return snapshot(session);
}

export function pollLoginSnapshot(sessionId?: string): LoginSnapshot | null {
  let session = sessionId ? sessions.get(sessionId) ?? null : latestSession();
  if (!session && !sessionId) {
    const resumed = resumePersistedLogin();
    if (resumed) session = sessions.get(resumed.sessionId) ?? null;
  }
  return session ? snapshot(session) : null;
}

export function cancelLogin(sessionId?: string): LoginSnapshot | null {
  const session = sessionId ? sessions.get(sessionId) : latestSession();
  if (!session) return null;
  if (session.status === 'pending') {
    session.status = 'cancelled';
    session.error = '已取消';
    clearPersistedLogin();
    systemLog.push('info', '已取消 WorkBuddy 登录');
  }
  return snapshot(session);
}

export function cancelActiveLogin(): boolean {
  const session = latestSession();
  if (!session || session.status !== 'pending') return false;
  session.status = 'cancelled';
  session.error = '已取消';
  clearPersistedLogin();
  return true;
}
