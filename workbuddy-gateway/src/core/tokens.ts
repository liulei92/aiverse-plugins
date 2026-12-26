import { createHash } from 'node:crypto';
import * as lock from './account-lock';
import { getRegion, type RegionId } from './regions';
import { readState, writeState, type InvalidMark, type RefreshBackoffMark } from './state';
import {
  WBError,
  claimsOf,
  refreshTokens,
  signInGone,
  signInUnsure,
  type CallOptions,
  type SignIn
} from './workbuddy';

const EARLY_MS = 60 * 1000;
const AHEAD_MS = 10 * 86400 * 1000;
const LONG_MS = 2 * AHEAD_MS;
const AGED_MS = 86400 * 1000;
const RETRY_BASE_MS = 60 * 1000;
const UNSURE_MOST = 6;
const UNSURE_TOTAL = 12;

export interface TokenAccount {
  uid: string;
  region: RegionId;
  enterpriseId?: string;
  access: string;
  refresh: string;
  expiresAt: number;
  refreshExpiresAt?: number;
  domain?: string;
  tokenType?: string;
  source?: string;
  key?: string;
}

export interface TokenDeps {
  now?: () => number;
  loadAccount?: (account: TokenAccount) => Promise<TokenAccount | null>;
  saveAccount?: (account: TokenAccount) => Promise<void>;
  fetchImpl?: typeof fetch;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  timeoutMs?: number;
}

export class SignInExpiredError extends Error {
  status = 401;
  code = 'sign_in_expired';
  firstAt: number;
  reason: string;
  unsent: boolean;

  constructor(reason: string, firstAt: number, unsent = true) {
    super(`WorkBuddy 登录已失效：${reason}；${unsent ? 'unsent, ' : ''}first at ${formatStamp(firstAt)}；请重新登录该账号`);
    this.name = 'SignInExpiredError';
    this.firstAt = firstAt;
    this.reason = reason;
    this.unsent = unsent;
  }
}

const inFlight = new Map<string, Promise<TokenAccount>>();

export function resetTokenRuntime(): void {
  inFlight.clear();
}

export function tokenAccountKey(account: Pick<TokenAccount, 'region' | 'uid' | 'enterpriseId'>): string {
  return `${account.region}:${account.uid}:${account.enterpriseId || ''}`;
}

export function signInTag(account: Pick<TokenAccount, 'region' | 'uid' | 'enterpriseId'>): string {
  return createHash('sha256').update(tokenAccountKey(account)).digest('hex').slice(0, 8);
}

function hashToken(token: string): string {
  return createHash('sha256').update(String(token ?? '')).digest('hex').slice(0, 16);
}

export function formatStamp(ms: number): string {
  const date = new Date(ms);
  const pad = (value: number) => String(value).padStart(2, '0');
  const offset = -date.getTimezoneOffset();
  const sign = offset < 0 ? '-' : '+';
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())} ${sign}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
}

export function tokenLifeMs(access: string): number {
  const claims = claimsOf(access);
  const iat = Number(claims?.iat);
  const exp = Number(claims?.exp);
  return iat > 0 && exp > iat ? (exp - iat) * 1000 : 0;
}

export function tokenAgeMs(access: string, now = Date.now()): number {
  const iat = Number(claimsOf(access)?.iat);
  return iat > 0 ? Math.max(0, now - iat * 1000) : 0;
}

function effectiveExpiresAt(account: TokenAccount): number {
  if (account.expiresAt > 0) return account.expiresAt;
  const exp = Number(claimsOf(account.access)?.exp);
  return exp > 0 ? exp * 1000 : 0;
}

export function needsTokenRefresh(account: TokenAccount, now = Date.now()): boolean {
  if (!account.access) return true;
  const expires = effectiveExpiresAt(account);
  if (expires > 0 && now >= expires - EARLY_MS) return true;
  if (expires > 0 && tokenLifeMs(account.access) >= LONG_MS) {
    const left = expires - now;
    if (left <= AHEAD_MS) return true;
    if (tokenAgeMs(account.access, now) >= AGED_MS) return true;
  }
  return false;
}

function refreshTrigger(account: TokenAccount, now: number): string {
  const expires = effectiveExpiresAt(account);
  if (expires > 0 && now >= expires - EARLY_MS) return 'near its end';
  if (tokenLifeMs(account.access) >= LONG_MS) {
    if (expires - now <= AHEAD_MS) return 'ahead of its end';
    if (tokenAgeMs(account.access, now) >= AGED_MS) return 'a day old';
  }
  return 'near its end';
}

function formatAge(ageMs: number): string {
  if (!ageMs) return 'names no time of issue';
  if (ageMs >= 3600_000) return `issued ${(ageMs / 3600_000).toFixed(1)} h ago`;
  if (ageMs >= 60_000) return `issued ${Math.round(ageMs / 60_000)} min ago`;
  return `issued ${Math.round(ageMs / 1000)} s ago`;
}

function invalidMarkFor(account: TokenAccount): InvalidMark | null {
  const state = readState();
  const mark = state.invalid[tokenAccountKey(account)];
  if (!mark) return null;
  if (mark.accessDigest && mark.accessDigest !== hashToken(account.access)) return null;
  return mark;
}

export function isAccountInvalid(account: TokenAccount): boolean {
  return invalidMarkFor(account) !== null;
}

export function markAccountInvalid(account: TokenAccount, reason: string, now = Date.now()): InvalidMark {
  const state = readState();
  const key = tokenAccountKey(account);
  const accessDigest = hashToken(account.access);
  const existing = state.invalid[key];
  const mark: InvalidMark =
    existing && existing.accessDigest === accessDigest
      ? existing
      : {
          reason: String(reason || 'WorkBuddy 登录已失效').slice(0, 300),
          at: now,
          digest: signInTag(account),
          accessDigest
        };
  state.invalid[key] = mark;
  delete state.refreshBackoff[key];
  writeState(state);
  return mark;
}

export function clearInvalidMark(account: TokenAccount): void {
  const state = readState();
  const key = tokenAccountKey(account);
  if (!state.invalid[key]) return;
  delete state.invalid[key];
  writeState(state);
}

export function noteRequestSuccess(account: TokenAccount): void {
  clearInvalidMark(account);
}

function wordsOf(error: unknown): string {
  const text =
    error instanceof WBError
      ? `${error.said ?? ''} ${error.message ?? ''}`
      : error instanceof Error
        ? error.message
        : String(error);
  return text
    .toLowerCase()
    .replace(/[0-9a-f-]*\d[0-9a-f-]*/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

export function refreshBackoffFor(account: TokenAccount): RefreshBackoffMark | null {
  const state = readState();
  const mark = state.refreshBackoff[tokenAccountKey(account)];
  if (!mark) return null;
  if (mark.refreshDigest && mark.refreshDigest !== hashToken(account.refresh)) return null;
  return mark;
}

export function shouldSkipRefresh(account: TokenAccount, now = Date.now()): boolean {
  const mark = refreshBackoffFor(account);
  if (!mark) return false;
  if (mark.givenUp) return true;
  return mark.until > now;
}

function recordRefreshFailure(account: TokenAccount, error: unknown, now: number): RefreshBackoffMark {
  const state = readState();
  const key = tokenAccountKey(account);
  const refreshDigest = hashToken(account.refresh);
  const previous = state.refreshBackoff[key];
  const validPrevious = previous && previous.refreshDigest === refreshDigest ? previous : undefined;
  const words = wordsOf(error);
  const n = (validPrevious?.n ?? 0) + 1;
  const same = validPrevious && validPrevious.words === words ? validPrevious.same + 1 : 1;
  const givenUp = same >= UNSURE_MOST || n >= UNSURE_TOTAL;
  const wait = Math.min(RETRY_BASE_MS * 2 ** Math.min(n - 1, 4), 16 * 60 * 1000);
  const mark: RefreshBackoffMark = {
    n,
    same,
    words,
    until: givenUp ? 0 : now + wait,
    at: validPrevious?.at ?? now,
    refreshDigest,
    ...(givenUp ? { givenUp: true } : {})
  };
  state.refreshBackoff[key] = mark;
  writeState(state);
  return mark;
}

function toSignIn(account: TokenAccount): SignIn {
  return {
    access: account.access,
    refresh: account.refresh,
    expires: account.expiresAt,
    ...(account.refreshExpiresAt ? { refreshExpiresAt: account.refreshExpiresAt } : {}),
    domain: account.domain ?? '',
    tokenType: account.tokenType ?? '',
    ...(account.enterpriseId ? { enterpriseId: account.enterpriseId } : {}),
    ...(account.uid ? { uid: account.uid } : {}),
    ...(account.source ? { source: account.source as SignIn['source'] } : {}),
    ...(account.key ? { key: account.key } : {})
  };
}

async function saveRenewed(previous: TokenAccount, next: TokenAccount, deps: TokenDeps): Promise<void> {
  if (!deps.saveAccount) return;
  const unchanged =
    previous.access === next.access &&
    previous.refresh === next.refresh &&
    previous.expiresAt === next.expiresAt &&
    (previous.refreshExpiresAt ?? 0) === (next.refreshExpiresAt ?? 0) &&
    previous.domain === next.domain &&
    previous.tokenType === next.tokenType;
  if (unchanged) return;
  let lastError: unknown;
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      await deps.saveAccount(next);
      return;
    } catch (error) {
      lastError = error;
      if (attempt < 2) await new Promise((resolve) => setTimeout(resolve, 100 * (attempt + 1)));
    }
  }
  throw lastError instanceof Error ? lastError : new Error(String(lastError));
}

function clearTokenState(previous: TokenAccount): void {
  const state = readState();
  const key = tokenAccountKey(previous);
  let changed = false;
  if (state.invalid[key]) {
    delete state.invalid[key];
    changed = true;
  }
  if (state.refreshBackoff[key]) {
    delete state.refreshBackoff[key];
    changed = true;
  }
  if (changed) writeState(state);
}

async function performRefresh(
  account: TokenAccount,
  deps: TokenDeps,
  trigger: string,
  now: number
): Promise<TokenAccount> {
  const region = getRegion(account.region);
  const log = deps.log ?? (() => {});
  const tag = signInTag(account);
  const age = formatAge(tokenAgeMs(account.access, now));
  const options: CallOptions = {
    now,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    ...(deps.timeoutMs ? { timeoutMs: deps.timeoutMs } : {})
  };
  try {
    const refreshed = await refreshTokens(region, toSignIn(account), options);
    const next: TokenAccount = {
      ...account,
      access: refreshed.access,
      refresh: refreshed.refresh || account.refresh,
      expiresAt: refreshed.expires,
      refreshExpiresAt: refreshed.refreshExpiresAt ?? 0,
      domain: refreshed.domain || account.domain,
      tokenType: refreshed.tokenType || account.tokenType
    };
    await saveRenewed(account, next, deps);
    clearTokenState(account);
    log(
      'info',
      `renewed the ${region.name} sign-in (${trigger}; sign-in ${tag}, its access token ${age}): ${next.access === account.access ? 'the same' : 'a new'} access token, ${next.refresh === account.refresh ? 'the same' : 'a new'} refresh token`
    );
    return next;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (signInGone(error)) {
      const mark = markAccountInvalid(account, message, now);
      log(
        'warn',
        `renewing the ${region.name} sign-in ${trigger} failed: ${message}; WorkBuddy said the sign-in is gone, marked (sign-in ${tag}, its access token ${age})`
      );
      throw new SignInExpiredError(mark.reason, mark.at, false);
    }
    if (signInUnsure(error)) {
      const backoff = recordRefreshFailure(account, error, now);
      log(
        'warn',
        `renewing the ${region.name} sign-in ${trigger} failed: ${message}; its current access token is kept (sign-in ${tag}, its access token ${age})`
      );
      if (backoff.givenUp) {
        if (account.access) return account;
        throw new SignInExpiredError(`WorkBuddy 连续拒绝续期：${message}`, backoff.at, false);
      }
      if (account.access) return account;
      throw error;
    }
    log(
      'warn',
      `renewing the ${region.name} sign-in ${trigger} failed: ${message}; its current access token is kept (sign-in ${tag}, its access token ${age})`
    );
    if (account.access) return account;
    throw error;
  }
}

async function refreshUnderLock(
  account: TokenAccount,
  deps: TokenDeps,
  trigger: string,
  force: boolean,
  alreadyLocked = false
): Promise<TokenAccount> {
  const release = alreadyLocked ? () => {} : lock.tryAcquire(tokenAccountKey(account));
  if (!release) return account;
  try {
    const now = deps.now ? deps.now() : Date.now();
    let current = account;
    if (deps.loadAccount) {
      const latest = await deps.loadAccount(account).catch(() => null);
      if (latest) {
        const latestMark = invalidMarkFor(latest);
        if (latestMark) throw new SignInExpiredError(latestMark.reason, latestMark.at, true);
        if (latest.access !== account.access || latest.refresh !== account.refresh) {
          if (force) {
            if (latest.access !== account.access) return latest;
          } else if (!needsTokenRefresh(latest, now)) {
            return latest;
          }
          current = latest;
        } else {
          current = latest;
        }
      }
    }
    if (shouldSkipRefresh(current, now)) return current;
    return await performRefresh(current, deps, trigger, now);
  } finally {
    release();
  }
}

export async function ensureFreshToken(
  account: TokenAccount,
  deps: TokenDeps = {}
): Promise<{ account: TokenAccount; refreshed: boolean }> {
  const now = deps.now ? deps.now() : Date.now();
  const mark = invalidMarkFor(account);
  if (mark) throw new SignInExpiredError(mark.reason, mark.at, true);
  if (!needsTokenRefresh(account, now)) return { account, refreshed: false };
  if (account.source === 'key' || !account.refresh) return { account, refreshed: false };
  if (shouldSkipRefresh(account, now)) return { account, refreshed: false };

  const key = tokenAccountKey(account);
  const existing = inFlight.get(key);
  if (existing) {
    const next = await existing;
    return { account: next, refreshed: next.access !== account.access || next.refresh !== account.refresh };
  }
  const task = refreshUnderLock(account, deps, refreshTrigger(account, now), false);
  inFlight.set(key, task);
  try {
    const next = await task;
    return { account: next, refreshed: next.access !== account.access || next.refresh !== account.refresh };
  } finally {
    if (inFlight.get(key) === task) inFlight.delete(key);
  }
}

export async function refreshAfterUnauthorized(
  account: TokenAccount,
  deps: TokenDeps = {},
  options: { alreadyLocked?: boolean } = {}
): Promise<TokenAccount> {
  const now = deps.now ? deps.now() : Date.now();
  const mark = invalidMarkFor(account);
  if (mark) throw new SignInExpiredError(mark.reason, mark.at, true);
  if (account.source === 'key' || !account.refresh) {
    throw new SignInExpiredError('API Key 被拒绝或登录凭证没有 refresh token', now, false);
  }
  if (shouldSkipRefresh(account, now)) {
    const backoff = refreshBackoffFor(account);
    throw new SignInExpiredError(
      backoff?.givenUp ? '续期已被 WorkBuddy 多次拒绝，已停止重试' : '续期退避中',
      backoff?.at ?? now,
      true
    );
  }
  const key = tokenAccountKey(account);
  const existing = inFlight.get(key);
  if (existing) return existing;
  const task = refreshUnderLock(account, deps, 'a chat was refused (401)', true, options.alreadyLocked === true);
  inFlight.set(key, task);
  try {
    return await task;
  } finally {
    if (inFlight.get(key) === task) inFlight.delete(key);
  }
}
