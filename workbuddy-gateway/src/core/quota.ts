import { keepAliveFetch } from './http';
import * as accounts from './accounts';
import * as tokens from './tokens';
import { getRegion, type RegionId } from './regions';
import { BARE_401_HINT, domainOf, endpointOf, enterpriseHeaders } from './workbuddy';
import { freeWindowsFor, type FreeWindowCard, type FreeWindowRow } from './free-window';
import * as catalog from './catalog';

export interface QuotaAccount {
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

export interface QuotaWindow {
  name: string;
  used?: number;
  display: string;
  amount?: number;
  limit?: number;
  unit?: string;
  aside?: boolean;
  resetsAt?: string;
  span?: number;
  runsOutAt?: string;
  runsOut?: number;
  outlasts?: number;
  balance?: number;
  refused?: boolean;
  models?: string[];
  [key: string]: unknown;
}

export interface PackageSummary {
  code: string;
  name: string;
  type: string;
  total: number;
  remain: number;
  used: number;
  endAt: number;
}

export interface QuotaResult {
  plan: string;
  windows: QuotaWindow[];
  fetchedAt: number;
  signIn: 'kept' | 'expired';
  error?: string;
  notice?: string;
  packagesKept?: boolean;
  packages?: PackageSummary[];
}

export interface QuotaOptions {
  fetchImpl?: typeof fetch;
  now?: number;
  refresh?: boolean;
  cnFlashEstimate?: boolean;
  aiFlashEstimate?: boolean;
  rows?: FreeWindowRow[];
  tokenDeps?: tokens.TokenDeps;
  log?: (level: 'info' | 'warn' | 'error', message: string) => void;
  signal?: AbortSignal;
}

function isUsageCacheEmpty(error: unknown): boolean {
  return (
    error instanceof MeterError &&
    error.code === 10084 &&
    /cache is empty|GetUsageCache failed/i.test(error.message)
  );
}

export class MeterError extends Error {
  status?: number;
  code?: number;
  unreadable?: boolean;
  invalidToken?: boolean;

  constructor(
    message: string,
    info: { status?: number; code?: number; unreadable?: boolean; invalidToken?: boolean } = {}
  ) {
    super(message);
    this.name = 'MeterError';
    if (info.status !== undefined) this.status = info.status;
    if (info.code !== undefined) this.code = info.code;
    if (info.unreadable) this.unreadable = true;
    if (info.invalidToken) this.invalidToken = true;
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

const RESOURCE_PATHS = new Set([
  '/billing/meter/get-user-resource-summary',
  '/billing/meter/get-user-resource-paid-packages',
  '/billing/meter/get-user-resource-free-packages'
]);

export const LISTS_KEPT = 30 * 60_000;
const SLOW_QUOTA_LOG_MS = 1500;
const SLICE = '4';
const CODE = (n: string, s: string): string => `TCACA_code_${n}_${s}`;

export const PAID_CODES = [
  CODE('002', 'AkiJS3ZHF5'),
  CODE('005', 'maRGyrHhw1'),
  CODE('003', 'FAnt7lcmRT'),
  CODE('023', '4xbGhMrE6q'),
  CODE('026', 'BaESVICNoi'),
  CODE('027', '0FCGVA6vSa'),
  CODE('043', '6oIkxT7Z0S'),
  CODE('009', '0XmEQc2xOf'),
  CODE('038', 'OhvqZtiPKr'),
  CODE('036', 'lupO5WgNdG')
];
export const DAILY_CODE = CODE('001', 'PqouKr6QWV');
export const FREE_CODES = [
  DAILY_CODE,
  CODE('008', 'cfWoLwvjU4'),
  CODE('035', 'ArVxJcGDsm'),
  CODE('006', 'DbXS0lrypC'),
  CODE('039', 'KRcQj7wUat'),
  CODE('040', 'mi9rCYg46x'),
  CODE('007', 'nzdH5h4Nl0'),
  CODE('028', 'NtpWi0jzXs'),
  CODE('037', 'WxOD3MpI2o'),
  CODE('029', '6wCGEWquYy'),
  CODE('030', 'BjSt89qTvr')
];
const PLAN_CODES = [
  CODE('002', 'AkiJS3ZHF5'),
  CODE('005', 'maRGyrHhw1'),
  CODE('003', 'FAnt7lcmRT'),
  CODE('023', '4xbGhMrE6q'),
  CODE('026', 'BaESVICNoi'),
  CODE('027', '0FCGVA6vSa'),
  CODE('043', '6oIkxT7Z0S'),
  CODE('035', 'ArVxJcGDsm'),
  CODE('039', 'KRcQj7wUat'),
  CODE('040', 'mi9rCYg46x')
];
const FREE_MON = CODE('008', 'cfWoLwvjU4');
const EXTRA_CODES = [
  CODE('028', 'NtpWi0jzXs'),
  CODE('037', 'WxOD3MpI2o'),
  CODE('009', '0XmEQc2xOf'),
  CODE('038', 'OhvqZtiPKr'),
  CODE('036', 'lupO5WgNdG'),
  CODE('007', 'nzdH5h4Nl0'),
  CODE('029', '6wCGEWquYy'),
  CODE('030', 'BjSt89qTvr')
];
const EXTRA_AI = [FREE_MON, CODE('006', 'DbXS0lrypC')];

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function statusText(status: number): string {
  return STATUS_TEXT[status] ?? `HTTP ${status}`;
}

function cleanMeterMessage(
  raw: string,
  env: Record<string, unknown>,
  parsed: boolean,
  access?: string
): string {
  const field = (value: unknown): string => (typeof value === 'string' && value.trim() ? value : '');
  const errorObject = isRecord(env.error) ? env.error : null;
  let more = field(env.message) || field(errorObject?.message) || (parsed ? '' : raw.trim().slice(0, 16384));
  more = (/^\s*</.test(more) ? more.replace(/<(script|style)[^>]*>[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]*>/g, ' ') : more)
    .replace(/\s+/g, ' ')
    .trim();
  if (more) {
    if (access && String(access).length >= 8) more = more.split(String(access)).join('…');
    more = more
      .replace(/\beyJ[\w-]{6,}\.[\w-]{6,}\.[\w-]*/g, '…')
      .replace(/\b(bearer)\s+[^\s"',;]+/gi, '$1 …');
    if (more.length > 200) more = `${more.slice(0, 200).trimEnd()}…`;
  }
  return more;
}

function meterEndpoint(region: RegionId, account: QuotaAccount): string {
  const regionCfg = getRegion(region);
  return endpointOf(regionCfg, {
    domain: account.domain ?? '',
    ...(account.kind === 'api_key' ? { source: 'key' } : {})
  });
}

type MeterFetch = (
  url: string,
  init: { method?: string; headers?: Record<string, string>; body?: string; signal?: AbortSignal }
) => Promise<Response>;

export async function meterRequest(
  region: RegionId,
  account: QuotaAccount,
  path: string,
  body: unknown = {},
  options: { fetchImpl?: typeof fetch; now?: number; signal?: AbortSignal } = {},
  headerOverrides: { userAgent?: string; includeLanguage?: boolean } = {}
): Promise<unknown> {
  const regionCfg = getRegion(region);
  const fetchImpl: MeterFetch = options.fetchImpl ?? keepAliveFetch;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'application/json',
    'User-Agent': headerOverrides.userAgent ?? `WorkBuddy/${regionCfg.appVersion}`,
    Authorization: `Bearer ${account.access}`,
    'X-User-Id': account.uid ?? '',
    'X-Domain': domainOf(regionCfg, account),
    'X-Product': 'SaaS',
    'X-IDE-Type': 'WorkBuddy',
    ...enterpriseHeaders(account)
  };
  if (headerOverrides.includeLanguage !== false && RESOURCE_PATHS.has(path)) {
    headers['Accept-Language'] = regionCfg.billingLanguage;
  }
  const res = await fetchImpl(meterEndpoint(region, account) + path, {
    method: 'POST',
    headers,
    body: JSON.stringify(body ?? {}),
    signal: requestSignal(20000, options.signal)
  });
  const raw = await res.text().catch(() => '');
  let parsed = true;
  let env: Record<string, unknown> = {};
  try {
    const value: unknown = JSON.parse(raw);
    env = isRecord(value) ? value : {};
  } catch {
    parsed = false;
  }
  if (res.ok && !parsed) {
    const unreadable = raw.trim().slice(0, 120) || '(empty)';
    throw new MeterError(`unreadable reply ${unreadable}`, { status: res.status, code: 0, unreadable: true });
  }
  const code = Number.parseInt(String(env.code ?? ''), 10) || 0;
  const invalidToken = res.status === 401 && /invalid_token/i.test(res.headers.get('www-authenticate') ?? '');
  if (!res.ok) {
    const more = cleanMeterMessage(raw, env, parsed, account.access);
    const message = code
      ? str(env.msg) || (more ? `error ${code}: ${more}` : `error ${code}`)
      : str(env.msg) || more || statusText(res.status);
    throw new MeterError(message, {
      status: res.status,
      code,
      ...(invalidToken ? { invalidToken: true } : {})
    });
  }
  if (code) {
    const more = cleanMeterMessage(raw, env, parsed, account.access);
    throw new MeterError(str(env.msg) || (more ? `error ${code}: ${more}` : `error ${code}`), {
      status: res.status,
      code
    });
  }
  return env.data ?? null;
}

function requestSignal(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeout = AbortSignal.timeout(timeoutMs);
  if (!external) return timeout;
  const controller = new AbortController();
  const forward = (source: AbortSignal): void => {
    if (source.aborted) controller.abort(source.reason);
    else source.addEventListener('abort', () => controller.abort(source.reason), { once: true });
  };
  forward(timeout);
  forward(external);
  return controller.signal;
}

export function capacity(value: unknown): number {
  if (value === null || value === undefined || value === '') return 0;
  if (typeof value === 'number') return value;
  const text = String(value);
  const number = Number(text);
  if (text.trim() !== text || Number.isNaN(number)) {
    throw new Error(`strconv.ParseFloat: parsing ${JSON.stringify(text)}: invalid syntax`);
  }
  return number;
}

export function compact(value: number): string {
  return Number.isInteger(value)
    ? String(value)
    : value
        .toFixed(2)
        .replace(/0+$/, '')
        .replace(/\.$/, '');
}

export function beijing(ms: number): string {
  return new Date(ms + 8 * 3600_000)
    .toISOString()
    .slice(0, 19)
    .replace('T', ' ');
}

export function beijingDay(ms: number): string {
  return beijing(ms).slice(0, 10);
}

export function planCodes(
  sum: Record<string, unknown>,
  region: RegionId
): (code: string | undefined) => boolean {
  const subscription = str(sum.SubscriptionPackageCode);
  const ai = region === 'global';
  return (code) => !!code && (code === subscription || PLAN_CODES.includes(code) || (!ai && code === FREE_MON));
}

export function creditWindow(name: string, counts: { used: number; total: number }): QuotaWindow {
  return {
    name,
    used: (100 * counts.used) / counts.total,
    display: `${compact(counts.used)} / ${compact(counts.total)}`,
    amount: counts.used,
    limit: counts.total,
    unit: 'credits'
  };
}

export function kindsOf(
  sum: Record<string, unknown>,
  region: RegionId
): { plan: { total: number; used: number }; extra: { total: number; used: number }; left: number; bags: number } {
  const ofPlan = planCodes(sum, region);
  const kinds = { plan: { total: 0, used: 0 }, extra: { total: 0, used: 0 }, left: 0, bags: 0 };
  const hasTotal = (p: Record<string, unknown>): boolean => p.CycleTotalCapacity !== null && p.CycleTotalCapacity !== undefined && p.CycleTotalCapacity !== '';
  const add = (kind: { total: number; used: number }, p: Record<string, unknown>): void => {
    kind.total += capacity(p.CycleTotalCapacity);
    kind.used += capacity(p.CycleUsedCapacity);
  };
  const groups = (Array.isArray(sum.CreditGroups) ? sum.CreditGroups : []).filter(isRecord).filter(hasTotal);
  for (const group of groups) add(kinds[group.Kind === 'plan_base' ? 'plan' : 'extra'], group);
  for (const item of Array.isArray(sum.Packages) ? sum.Packages : []) {
    if (!isRecord(item)) continue;
    if (hasTotal(item)) {
      if (!groups.length) add(kinds[ofPlan(typeof item.PackageCode === 'string' ? item.PackageCode : undefined) ? 'plan' : 'extra'], item);
    } else if (item.CycleRemainCapacity !== null && item.CycleRemainCapacity !== undefined && item.CycleRemainCapacity !== '') {
      kinds.left += capacity(item.CycleRemainCapacity);
      kinds.bags += 1;
    }
  }
  return kinds;
}

export function totalOf(plan: QuotaWindow, extra: QuotaWindow, lasting = 0): QuotaWindow {
  plan.aside = true;
  extra.aside = true;
  const window = creditWindow('Total credits', {
    used: (plan.amount ?? 0) + (extra.amount ?? 0),
    total: (plan.limit ?? 0) + (extra.limit ?? 0)
  });
  if (plan.resetsAt) window.resetsAt = plan.resetsAt;
  if (plan.span) window.span = plan.span;
  const at = (w: QuotaWindow): number => (w.runsOutAt ? Date.parse(w.runsOutAt) : 0);
  const a = at(plan);
  const b = at(extra);
  const soon = a > 0 && (!(b > 0) || a <= b) ? plan : b > 0 ? extra : null;
  if (soon) {
    window.runsOutAt = soon.runsOutAt;
    window.runsOut = (soon.runsOut ?? 0) + (a > 0 && a === b ? extra.runsOut ?? 0 : 0);
  }
  const outlasts = Math.min(lasting, (extra.limit ?? 0) - (extra.amount ?? 0));
  if (window.resetsAt && outlasts > 0) window.outlasts = outlasts;
  return window;
}

export function usageOf(
  sum: Record<string, unknown>,
  plan: string,
  region: RegionId
): { plan: string; windows: QuotaWindow[] } {
  const out: { plan: string; windows: QuotaWindow[] } = {
    plan: plan || (sum.IsPaidUser ? 'Pro' : 'Free plan'),
    windows: []
  };
  const { plan: mine, extra, left, bags } = kindsOf(sum, region);
  if (mine.total > 0 && extra.total > 0) {
    const credits = creditWindow('Credits', mine);
    const more = creditWindow('Extra credits', extra);
    out.windows.push(credits, more, totalOf(credits, more));
  } else {
    const total = mine.total + extra.total;
    const used = mine.used + extra.used;
    if (total > 0) out.windows.push(creditWindow('Credits', { used, total }));
  }
  const total = mine.total + extra.total;
  if (bags > 0 && (total === 0 || left > 0)) {
    out.windows.push({
      name: 'Prepaid credits',
      balance: left,
      display: `${compact(left)} credits`,
      unit: 'credits'
    });
  }
  return out;
}

export function endOf(p: Record<string, unknown>): number {
  const ms = Number(p.DeductionEndTime);
  if (ms > 0) return ms;
  for (const value of [p.ExpiredTime, p.CycleEndTime]) {
    if (typeof value !== 'string' || !value.trim()) continue;
    const text = value.trim();
    const parsed = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(text)
      ? Date.parse(text.replace(' ', 'T') + '+08:00')
      : Date.parse(text);
    if (parsed > 0) return parsed;
  }
  return 0;
}

export function summarizePackages(packages: Record<string, unknown>[]): PackageSummary[] {
  const out: PackageSummary[] = [];
  for (const item of packages) {
    try {
      const code = typeof item?.PackageCode === 'string' ? item.PackageCode : '';
      const slice =
        String(item?.CapacityType) === SLICE &&
        Array.isArray(item?.SlicePeriodUsageDetails) &&
        isRecord(item.SlicePeriodUsageDetails[0])
          ? item.SlicePeriodUsageDetails[0]
          : null;
      const total = capacity(
        slice ? slice.SlicePeriodCapacitySizePrecise ?? item?.CycleTotalCapacity : item?.CycleTotalCapacity ?? item?.CycleCapacitySizePrecise
      );
      const remain = capacity(
        slice ? slice.SlicePeriodCapacityRemainPrecise : item?.CycleCapacityRemainPrecise ?? item?.CycleCapacityRemain
      );
      const endAt = endOf(item);
      if (!code && !(total > 0)) continue;
      out.push({
        code,
        name:
          typeof item?.PackageName === 'string'
            ? item.PackageName
            : typeof item?.Name === 'string'
              ? item.Name
              : '',
        type: String(item?.CapacityType ?? ''),
        total,
        remain,
        used: Math.max(0, total - remain),
        endAt
      });
    } catch {
      // 单个套餐字段异常不影响其他套餐
    }
  }
  return out.slice(0, 100);
}

export function changeOf(packages: Record<string, unknown>[], now: number): number {
  let next = Date.parse(`${beijing(now).slice(0, 10)}T00:00:00+08:00`) + 24 * 3600_000;
  for (const item of packages) {
    const dates = [item?.CycleStartTime, item?.CycleEndTime].map((value) =>
      typeof value === 'string' ? Date.parse(value.trim().replace(' ', 'T') + '+08:00') : 0
    );
    for (const t of [endOf(item), ...dates]) {
      if (t > now && t < next) next = t;
    }
  }
  return next;
}

export function cycleOf(
  sum: Record<string, unknown>,
  packages: Record<string, unknown>[],
  now = Date.now()
): { resetsAt: string; span?: number } | null {
  const code = str(sum.SubscriptionPackageCode);
  const at = (value: unknown): number =>
    typeof value === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(value.trim())
      ? Date.parse(value.trim().replace(' ', 'T') + '+08:00')
      : 0;
  const of = (p: Record<string, unknown>): { resetsAt: string; span?: number } | null => {
    const end = at(p.CycleEndTime);
    const start = at(p.CycleStartTime);
    if (!(end > now)) return null;
    return {
      resetsAt: new Date(end).toISOString(),
      ...(start > 0 && start < end ? { span: (end - start) / 1000 } : {})
    };
  };
  if (code) {
    for (const item of packages) if (item?.PackageCode === code) return of(item);
    return null;
  }
  for (const item of packages) if (String(item?.CapacityType) === SLICE) return of(item);
  return null;
}

export function lapsing(
  sum: Record<string, unknown>,
  packages: Record<string, unknown>[],
  only: (code: string) => boolean,
  region?: RegionId
): { left: number; end: number }[] {
  const counted = new Set<string>();
  for (const item of Array.isArray(sum.Packages) ? sum.Packages : []) {
    if (isRecord(item) && typeof item.PackageCode === 'string') counted.add(item.PackageCode);
  }
  if (region) {
    for (const code of region === 'global' ? [...EXTRA_CODES, ...EXTRA_AI] : EXTRA_CODES) counted.add(code);
  }
  const out: { left: number; end: number }[] = [];
  for (const item of packages) {
    const code = typeof item?.PackageCode === 'string' ? item.PackageCode : '';
    if (!counted.has(code) || !only(code) || code === DAILY_CODE || String(item?.CapacityType) === SLICE) continue;
    const left = capacity(item?.CycleCapacityRemainPrecise ?? item?.CycleCapacityRemain);
    if (left > 0) out.push({ left, end: endOf(item) });
  }
  return out;
}

export function runsOutOf(
  sum: Record<string, unknown>,
  packages: Record<string, unknown>[],
  now = Date.now(),
  only: (code: string) => boolean = () => true,
  region?: RegionId
): { runsOutAt: string; runsOut: number } | null {
  let at = 0;
  let amount = 0;
  for (const { left, end } of lapsing(sum, packages, only, region)) {
    if (end <= now) continue;
    if (!at || end < at) {
      at = end;
      amount = left;
    } else if (end === at) {
      amount += left;
    }
  }
  return at ? { runsOutAt: new Date(at).toISOString(), runsOut: amount } : null;
}

export function outlastsOf(
  sum: Record<string, unknown>,
  packages: Record<string, unknown>[],
  by: number,
  only: (code: string) => boolean = () => true,
  region?: RegionId
): number {
  if (!(by > 0)) return 0;
  let count = 0;
  for (const { left, end } of lapsing(sum, packages, only, region)) if (end > by) count += left;
  return count;
}

export function listedExtra(
  sum: Record<string, unknown>,
  packages: Record<string, unknown>[],
  region: RegionId,
  now = Date.now()
): { total: number; used: number; runsOutAt?: string; runsOut?: number } | null {
  const summed = new Set<string>();
  for (const item of Array.isArray(sum.Packages) ? sum.Packages : []) {
    if (isRecord(item) && typeof item.PackageCode === 'string') summed.add(item.PackageCode);
  }
  const codes = region === 'global' ? [...EXTRA_CODES, ...EXTRA_AI] : EXTRA_CODES;
  let total = 0;
  let left = 0;
  let at = 0;
  let lapsingAmount = 0;
  for (const item of packages) {
    const code = typeof item?.PackageCode === 'string' ? item.PackageCode : '';
    if (!codes.includes(code) || summed.has(code)) continue;
    const end = endOf(item);
    if (end > 0 && end <= now) continue;
    const slice =
      String(item?.CapacityType) === SLICE && Array.isArray(item?.SlicePeriodUsageDetails) && isRecord(item.SlicePeriodUsageDetails[0])
        ? item.SlicePeriodUsageDetails[0]
        : null;
    const of = (value: unknown): number => {
      const number = Number(value);
      return Number.isFinite(number) && number > 0 ? number : 0;
    };
    const t = of(slice ? slice.SlicePeriodCapacitySizePrecise : item?.CycleCapacitySizePrecise);
    const l = Math.min(t, of(slice ? slice.SlicePeriodCapacityRemainPrecise : item?.CycleCapacityRemainPrecise));
    if (!(t > 0)) continue;
    total += t;
    left += l;
    if (l > 0 && end > 0 && !slice) {
      if (!at || end < at) {
        at = end;
        lapsingAmount = l;
      } else if (end === at) {
        lapsingAmount += l;
      }
    }
  }
  if (!(total > 0)) return null;
  return {
    total,
    used: total - left,
    ...(at ? { runsOutAt: new Date(at).toISOString(), runsOut: lapsingAmount } : {})
  };
}

export function enterpriseUsageOf(value: unknown): QuotaWindow | null {
  if (!isRecord(value)) return null;
  const limit = capacity(value.limitNum);
  if (!(limit > 0)) return null;
  const used = capacity(value.credit);
  const window: QuotaWindow = {
    name: 'Credits',
    used: (100 * used) / limit,
    display: `${compact(used)} / ${compact(limit)}`,
    amount: used,
    limit,
    unit: 'credits'
  };
  const at = (v: unknown): number =>
    typeof v === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(v.trim())
      ? Date.parse(v.trim().replace(' ', 'T') + '+08:00')
      : 0;
  const reset = at(value.cycleResetTime);
  const start = at(value.cycleStartTime);
  if (reset > 0) window.resetsAt = new Date(reset).toISOString();
  if (reset > start && start > 0) window.span = (reset - start) / 1000;
  return window;
}

export async function packagesOf(
  region: RegionId,
  account: QuotaAccount,
  options: { fetchImpl?: typeof fetch; now?: number; signal?: AbortSignal } = {},
  now = options.now ?? Date.now()
): Promise<Record<string, unknown>[]> {
  const day = beijing(now).slice(0, 10);
  const lists: Array<[string, Record<string, unknown>]> = [
    ['/billing/meter/get-user-resource-paid-packages', { PackageCodes: PAID_CODES, NeedRenewInfo: true }],
    [
      '/billing/meter/get-user-resource-free-packages',
      {
        PackageCodes: FREE_CODES,
        SlicePeriodStartTime: `${day} 00:00:00`,
        SlicePeriodEndTime: `${day} 23:59:59`
      }
    ]
  ];
  const pageItems = await Promise.all(
    lists.map(async ([path, extra]) => {
      const items: Record<string, unknown>[] = [];
      for (let page = 1; page <= 10; page += 1) {
        const data = await meterRequest(
          region,
          account,
          path,
          { PageNumber: page, PageSize: 200, Status: [0, 3], ...extra },
          options
        );
        const accountsList = isRecord(data) && Array.isArray(data.Accounts) ? data.Accounts.filter(isRecord) : [];
        items.push(...accountsList);
        if (accountsList.length < 200 || items.length >= (isRecord(data) ? Number(data.TotalCount ?? 0) : 0)) break;
      }
      return items;
    })
  );
  return pageItems.flat();
}

interface PackagesCacheEntry {
  at: number;
  day: string;
  packages: Record<string, unknown>[];
  next: number;
  total: number;
  used: number;
  left: number;
  expiringAt: number;
}

const packageCache = new Map<string, PackagesCacheEntry>();
const lastBackgroundAttempt = new Map<string, number>();
const backgroundInFlight = new Set<string>();
let backgroundAbort: AbortController | null = null;
const BACKGROUND_TTL_MS = 10 * 60_000;
const BACKGROUND_MIN_GAP_MS = 5 * 60_000;

export function invalidateQuotaCache(accountKey?: string): void {
  if (!accountKey) {
    packageCache.clear();
    return;
  }
  packageCache.delete(accountKey);
}

export function resetQuotaCache(): void {
  packageCache.clear();
  cancelBackgroundRefresh();
}

export function cancelBackgroundRefresh(): void {
  if (backgroundAbort) {
    backgroundAbort.abort();
    backgroundAbort = null;
  }
  backgroundInFlight.clear();
  lastBackgroundAttempt.clear();
}

export function forgetQuotaAccount(accountKey: string): void {
  packageCache.delete(accountKey);
  lastBackgroundAttempt.delete(accountKey);
}

export function cachedCreditRemaining(accountKey: string): number | null {
  const entry = packageCache.get(accountKey);
  if (!entry) return null;
  const remaining = entry.total > 0 ? Math.max(0, entry.total - entry.used) : entry.left > 0 ? entry.left : 0;
  return remaining > 0 ? remaining : null;
}

export function cachedCreditExpiry(accountKey: string): number | null {
  const entry = packageCache.get(accountKey);
  return entry && entry.expiringAt > 0 ? entry.expiringAt : null;
}

export function refreshQuotaIfStale(
  account: QuotaAccount,
  tokenDeps: tokens.TokenDeps,
  options: { now?: number; ttlMs?: number; minGapMs?: number } = {}
): void {
  if (account.kind === 'api_key') return;
  const now = options.now ?? Date.now();
  const key = tokens.tokenAccountKey({
    region: account.region,
    uid: account.uid,
    ...(account.enterpriseId ? { enterpriseId: account.enterpriseId } : {})
  });
  if (backgroundInFlight.has(key)) return;
  const entry = packageCache.get(key);
  const ttl = options.ttlMs ?? BACKGROUND_TTL_MS;
  const stale = !entry || now - entry.at >= ttl || (entry.expiringAt > 0 && entry.expiringAt <= now);
  if (!stale) return;
  const last = lastBackgroundAttempt.get(key) ?? 0;
  if (last && now - last < (options.minGapMs ?? BACKGROUND_MIN_GAP_MS)) return;
  lastBackgroundAttempt.set(key, now);
  backgroundInFlight.add(key);
  if (!backgroundAbort) backgroundAbort = new AbortController();
  const signal = backgroundAbort.signal;
  void fetchQuota(account, {
    now,
    refresh: true,
    tokenDeps,
    signal,
    ...(tokenDeps.fetchImpl ? { fetchImpl: tokenDeps.fetchImpl } : {})
  })
    .catch(() => {})
    .finally(() => {
      backgroundInFlight.delete(key);
    });
}

function expiringAtOf(
  sum: Record<string, unknown>,
  packages: Record<string, unknown>[],
  region: RegionId,
  now: number
): number {
  let at = 0;
  for (const item of lapsing(sum, packages, () => true, region)) {
    if (item.end > now && (!at || item.end < at)) at = item.end;
  }
  return at;
}

function tokenAccountOf(account: QuotaAccount): tokens.TokenAccount {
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

// 裸 401 时不刷新：只捡一次已经保存的另一个 access（并发另一请求刚刷过）
async function savedNewerToken(account: QuotaAccount, active: QuotaAccount): Promise<tokens.TokenAccount | null> {
  try {
    const { accounts: list } = await accounts.listAccountsBestEffort();
    const same = list.find(
      (item) =>
        item.region === account.region &&
        item.uid === account.uid &&
        (item.enterpriseId ?? '') === (account.enterpriseId ?? '')
    );
    if (!same || !same.access || same.access === active.access) return null;
    return tokenAccountOf({
      ...account,
      access: same.access,
      refresh: same.refresh || account.refresh,
      expiresAt: same.expiresAt,
      refreshExpiresAt: same.refreshExpiresAt
    });
  } catch {
    return null;
  }
}

function applyAccountTokens(account: QuotaAccount, next: tokens.TokenAccount): QuotaAccount {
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

export async function fetchQuota(account: QuotaAccount, options: QuotaOptions = {}): Promise<QuotaResult> {
  const now = options.now ?? Date.now();
  const key = tokens.tokenAccountKey({
    region: account.region,
    uid: account.uid,
    ...(account.enterpriseId ? { enterpriseId: account.enterpriseId } : {})
  });
  if (account.kind === 'api_key') {
    return {
      plan: '',
      windows: [],
      fetchedAt: now,
      signIn: 'kept',
      error: 'API Key 账号无法读取额度（WorkBuddy 客户端不用 Key 读积分）'
    };
  }
  const deps: tokens.TokenDeps = options.tokenDeps ?? {
    ...(options.fetchImpl ? { fetchImpl: options.fetchImpl } : {}),
    now: () => now,
    ...(options.log ? { log: options.log } : {})
  };
  let current = tokenAccountOf(account);
  let active = account;
  const startedAt = Date.now();
  const timings = { tokenMs: 0, summaryMs: 0, packagesMs: 0 };
  const logTimings = (ok: boolean): void => {
    const totalMs = Date.now() - startedAt;
    if (totalMs < SLOW_QUOTA_LOG_MS) return;
    const tag = `${account.region} 尾号 ${String(account.uid).slice(-4)}`;
    options.log?.(
      'info',
      `额度查询${ok ? '' : '失败'}（${tag}）${totalMs}ms：token ${timings.tokenMs}ms / summary ${timings.summaryMs}ms / packages ${timings.packagesMs}ms`
    );
  };
  const fail = (error: unknown): QuotaResult => {
    logTimings(false);
    if (options.signal?.aborted) {
      return { plan: '', windows: [], fetchedAt: now, signIn: 'kept', error: '已取消' };
    }
    invalidateQuotaCache(key);
    if (isUsageCacheEmpty(error)) {
      return {
        plan: '',
        windows: [],
        fetchedAt: now,
        signIn: 'kept',
        notice: 'WorkBuddy 额度缓存尚未生成（新账号首次使用后才会生成），稍后刷新即可'
      };
    }
    const expired = error instanceof tokens.SignInExpiredError;
    return {
      plan: '',
      windows: [],
      fetchedAt: now,
      signIn: expired ? 'expired' : 'kept',
      error: error instanceof Error ? error.message : String(error)
    };
  };
  const tokenStart = Date.now();
  try {
    const fresh = await tokens.ensureFreshToken(current, deps);
    timings.tokenMs = Date.now() - tokenStart;
    if (fresh.refreshed) {
      current = fresh.account;
      active = applyAccountTokens(active, current);
    }
  } catch (error) {
    timings.tokenMs = Date.now() - tokenStart;
    return fail(error);
  }

  let sum: unknown;
  const summaryStart = Date.now();
  try {
    sum = await meterRequest(account.region, active, '/billing/meter/get-user-resource-summary', {}, options);
    if (options.signal?.aborted) {
      timings.summaryMs = Date.now() - summaryStart;
      return fail(new Error('已取消'));
    }
  } catch (error) {
    if (error instanceof MeterError && error.status === 401) {
      // 裸 401（无 invalid_token、也无 WorkBuddy 错误码）不消耗 refresh token（上游 0.2.100）：
      // 只试一次已经保存的另一个 access；没有就报错、保留登录态
      if (!error.invalidToken && !error.code) {
        const newer = await savedNewerToken(account, active);
        if (!newer) {
          timings.summaryMs = Date.now() - summaryStart;
          return fail(new Error(`${error.message} — ${BARE_401_HINT}`));
        }
        current = newer;
        active = applyAccountTokens(active, newer);
        try {
          sum = await meterRequest(account.region, active, '/billing/meter/get-user-resource-summary', {}, options);
        } catch (retryError) {
          timings.summaryMs = Date.now() - summaryStart;
          const bareAgain =
            retryError instanceof MeterError && retryError.status === 401 && !retryError.invalidToken && !retryError.code;
          return fail(
            bareAgain ? new Error(`${retryError.message} — ${BARE_401_HINT}`) : retryError
          );
        }
      } else {
        try {
          const renewed = await tokens.refreshAfterUnauthorized(current, deps);
          current = renewed;
          active = applyAccountTokens(active, current);
        } catch (refreshError) {
          timings.summaryMs = Date.now() - summaryStart;
          return fail(refreshError);
        }
        try {
          sum = await meterRequest(account.region, active, '/billing/meter/get-user-resource-summary', {}, options);
        } catch (retryError) {
          timings.summaryMs = Date.now() - summaryStart;
          return fail(retryError);
        }
      }
    } else {
      timings.summaryMs = Date.now() - summaryStart;
      return fail(error);
    }
  }
  timings.summaryMs = Date.now() - summaryStart;

  const sumRecord = isRecord(sum) ? sum : {};
  let out: { plan: string; windows: QuotaWindow[] };
  try {
    out = usageOf(sumRecord, '', account.region);
  } catch (error) {
    return fail(error);
  }
  const windows = out.windows;

  if (windows.length === 0) {
    try {
      const enterprise = enterpriseUsageOf(
        await meterRequest(account.region, active, '/billing/meter/get-enterprise-user-usage', {}, options)
      );
      if (enterprise) {
        out.plan = 'Enterprise';
        windows.push(enterprise);
      }
    } catch {
      // 个人账号读企业额度会失败，保持空窗口
    }
  }

  let packagesKept = false;
  let packageSummaries: PackageSummary[] | undefined;
  const credits = windows.find((window) => window.name === 'Credits');
  const extra = windows.find((window) => window.name === 'Extra credits');
  if (credits) {
    let packages: Record<string, unknown>[] | null = null;
    try {
      const kinds = kindsOf(sumRecord, account.region);
      const stateNow = {
        total: kinds.plan.total + kinds.extra.total,
        used: kinds.plan.used + kinds.extra.used,
        left: kinds.left
      };
      // summary 没个人积分（企业账号等）时，用 Credits 窗口的额度兑底，供额度优先排序
      if (stateNow.total <= 0 && stateNow.left <= 0 && (credits.limit ?? 0) > 0) {
        stateNow.total = credits.limit ?? 0;
        stateNow.used = credits.amount ?? 0;
      }
      const cached = packageCache.get(key);
      const day = beijingDay(now);
      let due = options.refresh === true;
      if (!due && cached) {
        if (stateNow.total > cached.total || stateNow.left > cached.left || stateNow.used < cached.used) due = true;
        if (cached.day !== day) due = true;
        if (cached.next > 0 && now >= cached.next) due = true;
      }
      if (!due && cached && now - cached.at < LISTS_KEPT) {
        packages = cached.packages;
        packagesKept = true;
      } else {
        const packagesStart = Date.now();
        try {
          packages = await packagesOf(account.region, active, options, now);
          timings.packagesMs = Date.now() - packagesStart;
          if (options.signal?.aborted) return fail(new Error('已取消'));
          packageCache.set(key, {
            at: now,
            day,
            packages,
            next: changeOf(packages, now),
            expiringAt: expiringAtOf(sumRecord, packages, account.region, now),
            ...stateNow
          });
        } catch (error) {
          timings.packagesMs = Date.now() - packagesStart;
          if (cached && cached.day === day) {
            packages = cached.packages;
            packagesKept = true;
            packageCache.delete(key);
          } else {
            throw error;
          }
        }
      }
    } catch {
      packages = null;
    }
    if (packages) {
      const cachedEntry = packageCache.get(key);
      if (cachedEntry) cachedEntry.expiringAt = expiringAtOf(sumRecord, packages, account.region, now);
      packageSummaries = summarizePackages(packages);
      const cycle = cycleOf(sumRecord, packages, now);
      if (cycle) Object.assign(credits, cycle);
      const ofPlan = planCodes(sumRecord, account.region);
      if (extra) {
        Object.assign(credits, runsOutOf(sumRecord, packages, now, ofPlan) ?? {});
        Object.assign(extra, runsOutOf(sumRecord, packages, now, (code) => !ofPlan(code), account.region) ?? {});
        const lasting = outlastsOf(
          sumRecord,
          packages,
          Date.parse(credits.resetsAt ?? ''),
          (code) => !ofPlan(code),
          account.region
        );
        const total = totalOf(credits, extra, lasting);
        const index = windows.findIndex((window) => window.name === 'Total credits');
        if (index >= 0) windows.splice(index, 1, total);
        else windows.push(total);
      } else {
        const kinds = kindsOf(sumRecord, account.region);
        const more = kinds.plan.total > 0 && kinds.extra.total === 0 ? listedExtra(sumRecord, packages, account.region, now) : null;
        Object.assign(credits, runsOutOf(sumRecord, packages, now, () => true, more ? undefined : account.region) ?? {});
        if (more) {
          const { runsOutAt, runsOut, ...counts } = more;
          const extraWindow: QuotaWindow = {
            ...creditWindow('Extra credits', counts),
            ...(runsOutAt ? { runsOutAt, runsOut } : {})
          };
          const lasting = outlastsOf(
            sumRecord,
            packages,
            Date.parse(credits.resetsAt ?? ''),
            (code) => !ofPlan(code),
            account.region
          );
          const index = windows.indexOf(credits);
          windows.splice(index + 1, 0, extraWindow, totalOf(credits, extraWindow, lasting));
        }
      }
    }
  }

  const freeCards: FreeWindowCard[] = freeWindowsFor({
    region: account.region,
    accountKey: key,
    now,
    rows: options.rows,
    cnFlashEstimate: options.cnFlashEstimate === true,
    aiFlashEstimate: options.aiFlashEstimate === true,
    models: catalog.cachedLiveModels(account.region, account, now)
  });
  for (const card of freeCards) windows.push(card as QuotaWindow);

  logTimings(true);
  return {
    plan: out.plan,
    windows,
    fetchedAt: now,
    signIn: 'kept',
    ...(packagesKept ? { packagesKept: true } : {}),
    ...(packageSummaries ? { packages: packageSummaries } : {})
  };
}
