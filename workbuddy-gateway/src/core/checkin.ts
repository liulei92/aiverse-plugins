import * as tokens from './tokens';
import * as accountsStore from './accounts';
import { readState, writeState, type CheckinRecord } from './state';
import { checkinUserAgent, getRegion, type RegionId } from './regions';
import { MeterError, invalidateQuotaCache, meterRequest } from './quota';

export type CheckinOutcome = 'claimed' | 'done' | 'inactive' | 'ineligible' | 'failed';

export interface CheckinResult {
  outcome: CheckinOutcome;
  credit?: number;
  streak?: number;
  message?: string;
  until?: number;
  kept?: boolean;
  at?: number;
}

export interface CheckinAccount {
  region: RegionId;
  uid: string;
  enterpriseId?: string;
  domain?: string;
  kind?: string;
  key?: string;
  access: string;
  refresh?: string;
  expiresAt?: number;
  refreshExpiresAt?: number;
  tokenType?: string;
}

export interface CheckinOptions {
  force?: boolean;
  fetchImpl?: typeof fetch;
  now?: number;
  waits?: number[];
  tokenDeps?: tokens.TokenDeps;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
}

const STATUS_PATH = '/v2/billing/meter/checkin-activity-status';
const CLAIM_PATH = '/v2/billing/meter/daily-checkin';
const CHECKIN_BLOCKED = /blocked for security/i;
// 上游 WorkBuddy 协议没有网页签到端点；410105（客户端版本/身份校验）按当日失败处理，手动可重试。
const CHECKIN_VERSION_REFUSED = 410105;

export function beijingDay(ms: number): string {
  return new Date(ms + 8 * 3600_000).toISOString().slice(0, 10);
}

export function nextBeijingMidnight(ms: number): number {
  const day = 24 * 3600_000;
  const zone = 8 * 3600_000;
  return (Math.floor((ms + zone) / day) + 1) * day - zone;
}

export function checkinRefused(error: Error & { code?: number }, now = Date.now()): CheckinResult {
  const out: CheckinResult = { outcome: 'failed', message: error.message };
  if (CHECKIN_BLOCKED.test(error.message) || error.code === CHECKIN_VERSION_REFUSED) {
    out.until = nextBeijingMidnight(now);
  }
  return out;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function tokenAccountOf(account: CheckinAccount): tokens.TokenAccount {
  return {
    uid: account.uid,
    region: account.region,
    ...(account.enterpriseId ? { enterpriseId: account.enterpriseId } : {}),
    access: account.access,
    refresh: account.refresh ?? '',
    expiresAt: account.expiresAt ?? 0,
    ...(account.refreshExpiresAt ? { refreshExpiresAt: account.refreshExpiresAt } : {}),
    domain: account.domain ?? '',
    tokenType: account.tokenType ?? '',
    source: account.kind === 'api_key' ? 'key' : 'oauth',
    ...(account.key ? { key: account.key } : {})
  };
}

function applyTokens(account: CheckinAccount, next: tokens.TokenAccount): CheckinAccount {
  return {
    ...account,
    access: next.access,
    refresh: next.refresh,
    expiresAt: next.expiresAt,
    ...(next.refreshExpiresAt ? { refreshExpiresAt: next.refreshExpiresAt } : {}),
    domain: next.domain || account.domain,
    tokenType: next.tokenType || account.tokenType
  };
}

function persistResult(
  key: string,
  result: CheckinResult,
  day: string,
  now: number,
  manual: boolean
): void {
  const state = readState();
  const record: CheckinRecord = {
    day,
    at: now,
    outcome: result.outcome,
    ...(result.credit !== undefined ? { credit: result.credit } : {}),
    ...(result.streak !== undefined ? { streak: result.streak } : {}),
    ...(result.message ? { message: result.message.slice(0, 300) } : {}),
    ...(result.until ? { until: result.until } : {}),
    ...(manual ? { manual: true } : {})
  };
  state.checkin[key] = record;
  const history = (state.checkinHistory ?? []).filter((item) => !(item.key === key && item.day === day));
  state.checkinHistory = [...history, { key, ...record }].slice(-100);
  writeState(state);
  if (result.outcome === 'claimed' || result.outcome === 'done') invalidateQuotaCache(key);
}

function sleep(ms: number): Promise<void> {
  return ms > 0 ? new Promise((resolve) => setTimeout(resolve, ms)) : Promise.resolve();
}

export async function checkin(account: CheckinAccount, options: CheckinOptions = {}): Promise<CheckinResult> {
  const now = options.now ?? Date.now();
  const manual = options.force === true;
  if (account.kind === 'api_key') {
    return { outcome: 'ineligible', message: '签到需要登录账号，API Key 不支持' };
  }
  const region = getRegion(account.region);
  const key = tokens.tokenAccountKey({
    region: account.region,
    uid: account.uid,
    ...(account.enterpriseId ? { enterpriseId: account.enterpriseId } : {})
  });
  const day = beijingDay(now);
  const state = readState();
  const kept = state.checkin[key];
  if (!manual && kept) {
    if (kept.day === day && kept.outcome === 'inactive') {
      return {
        outcome: 'inactive',
        kept: true,
        at: kept.at,
        ...(kept.message ? { message: kept.message } : {})
      };
    }
    if (kept.until && kept.until > now && kept.outcome === 'failed') {
      return {
        outcome: 'failed',
        kept: true,
        at: kept.at,
        until: kept.until,
        ...(kept.message ? { message: kept.message } : {})
      };
    }
  }

  const finish = (result: CheckinResult): CheckinResult => {
    const record = { ...result, at: now };
    persistResult(key, record, day, now, manual);
    options.log?.(
      'info',
      `${region.name} check-in ${record.outcome}${record.credit !== undefined ? ` (+${record.credit})` : ''}${record.message ? `: ${record.message}` : ''} (sign-in ${tokens.signInTag(account)})`
    );
    return record;
  };

  const deps: tokens.TokenDeps = options.tokenDeps ?? {
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    now: () => now,
    ...(options.log ? { log: options.log } : {})
  };
  let current = tokenAccountOf(account);
  let active = account;
  try {
    const fresh = await tokens.ensureFreshToken(current, deps);
    if (fresh.refreshed) {
      current = fresh.account;
      active = applyTokens(active, current);
    }
  } catch (error) {
    if (error instanceof tokens.SignInExpiredError) {
      await accountsStore
        .markAccountInvalidAt({
          region: account.region,
          uid: account.uid,
          ...(account.enterpriseId ? { enterpriseId: account.enterpriseId } : {})
        })
        .catch(() => {});
      return finish({ outcome: 'ineligible', message: error.message });
    }
    throw error;
  }

  const requestOptions = { ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}), now };
  const headers = { userAgent: checkinUserAgent(region) };
  let status: unknown;
  try {
    status = await meterRequest(region.id, active, STATUS_PATH, {}, requestOptions, headers);
  } catch (error) {
    if (error instanceof MeterError) {
      if (error.code === 1001) return finish({ outcome: 'done' });
      if (typeof error.status === 'number') {
        return finish(checkinRefused(error, now));
      }
    }
    throw error;
  }
  const statusRecord = isRecord(status) ? status : {};
  if (!statusRecord.active) return finish({ outcome: 'inactive' });
  if (statusRecord.today_checked_in ?? statusRecord.todayCheckedIn) {
    const credit = Number(statusRecord.today_credit ?? statusRecord.daily_credit);
    return finish({ outcome: 'done', ...(Number.isFinite(credit) && credit > 0 ? { credit } : {}) });
  }

  const waits = options.waits ?? [2000, 4000];
  for (let attempt = 0; ; attempt += 1) {
    try {
      const got = await meterRequest(region.id, active, CLAIM_PATH, {}, requestOptions, headers);
      const record = isRecord(got) ? got : {};
      const credit = Number(record.credit);
      const streak = Number(record.streak_days);
      return finish({
        outcome: 'claimed',
        ...(Number.isFinite(credit) && credit > 0 ? { credit } : {}),
        ...(Number.isFinite(streak) && streak > 0 ? { streak } : {}),
        ...(record.message ? { message: String(record.message) } : {})
      });
    } catch (error) {
      if (!(error instanceof MeterError)) throw error;
      if (error.code === 1001) return finish({ outcome: 'done' });
      if (error.code === 1002) return finish({ outcome: 'ineligible', message: error.message });
      if (error.code === 1003) return finish({ outcome: 'inactive', message: error.message });
      if (error.status === 401) {
        try {
          await meterRequest(region.id, active, '/billing/meter/get-user-resource-summary', {}, requestOptions);
        } catch {
          throw error;
        }
        return finish({ outcome: 'ineligible', message: `${region.name} 的签到只接受官方桌面端` });
      }
      if (error.unreadable) return finish({ outcome: 'failed', message: `check-in: ${error.message}` });
      const transient =
        ((error.status !== undefined && error.status >= 500) || error.code === 10000) &&
        !CHECKIN_BLOCKED.test(error.message);
      if (transient && attempt < waits.length) {
        await sleep(waits[attempt]);
        continue;
      }
      if (typeof error.status === 'number') return finish(checkinRefused(error, now));
      throw error;
    }
  }
}

export interface CheckinBatchItem {
  id: string;
  name?: string;
  account: CheckinAccount;
}

export interface CheckinBatchResult {
  id: string;
  name: string;
  region: RegionId;
  outcome: CheckinOutcome;
  credit?: number;
  streak?: number;
  message?: string;
  until?: number;
  kept?: boolean;
}

export async function checkinMany(
  items: CheckinBatchItem[],
  options: CheckinOptions & { concurrency?: number; onResult?: (result: CheckinBatchResult) => void } = {}
): Promise<CheckinBatchResult[]> {
  const concurrency = Math.max(1, Math.min(4, options.concurrency ?? 2));
  const results: CheckinBatchResult[] = new Array(items.length);
  let next = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = next;
      next += 1;
      if (index >= items.length) return;
      const item = items[index];
      const base = {
        id: item.id,
        name: item.name || String(item.account.uid).slice(-4),
        region: item.account.region
      };
      let result: CheckinBatchResult;
      try {
        const out = await checkin(item.account, options);
        result = { ...base, ...out };
      } catch (error) {
        if (error instanceof tokens.SignInExpiredError) {
          await accountsStore
            .markAccountInvalidAt({
              region: item.account.region,
              uid: item.account.uid,
              ...(item.account.enterpriseId ? { enterpriseId: item.account.enterpriseId } : {})
            })
            .catch(() => {});
        }
        result = {
          ...base,
          outcome: 'failed',
          message: error instanceof Error ? error.message : String(error)
        };
      }
      results[index] = result;
      options.onResult?.(result);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, () => worker()));
  return results;
}
