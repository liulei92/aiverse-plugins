import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { dataDir, isModelDisabled, readConfig } from '../core/config';
import * as accounts from '../core/accounts';
import * as tokens from '../core/tokens';
import * as quota from '../core/quota';
import * as freeWindow from '../core/free-window';
import * as state from '../core/state';
import * as catalog from '../core/catalog';
import { beijingDay, type CheckinBatchItem } from '../core/checkin';
import { makeTokenDeps } from '../core/token-deps';
import { publicAccountView, type PublicAccount } from '../core/account-view';
import { getRegion, type RegionId } from '../core/regions';
import * as workbuddy from '../core/workbuddy';
import * as systemLog from '../core/system-log';

export function parseRegion(value: unknown): RegionId {
  const text = String(value ?? '').trim();
  if (!text) return 'cn';
  if (text === 'cn' || text === 'global') return text;
  throw new Error(`未知区域：${text}`);
}

export type ImportRegion = RegionId | 'all';

export function parseImportRegion(value: unknown): ImportRegion {
  const text = String(value ?? '').trim();
  if (text === 'all') return 'all';
  return parseRegion(value);
}

export type CredentialScope = 'all' | RegionId;

export function parseCredentialScope(value: unknown): CredentialScope {
  const text = String(value ?? '').trim();
  if (text === 'all' || text === 'cn' || text === 'global') return text;
  throw new Error(`未知导出范围：${text}`);
}

export function accountRef(account: accounts.Account): {
  region: RegionId;
  uid: string;
  enterpriseId: string;
  credentialRef: string;
} {
  return {
    region: account.region,
    uid: account.uid,
    enterpriseId: account.enterpriseId,
    credentialRef: account.credentialRef
  };
}

export async function listAccountsSafe(): Promise<accounts.Account[]> {
  try {
    return await accounts.listAccounts();
  } catch (error) {
    systemLog.push('warn', `读取账号失败：${error instanceof Error ? error.message : String(error)}`);
    return [];
  }
}

export async function findAccountById(id: unknown): Promise<accounts.Account | null> {
  const target = String(id ?? '').trim();
  if (!target) return null;
  const list = await accounts.listAccounts();
  return list.find((account) => account.credentialRef === target) ?? null;
}

export async function publicAccounts(): Promise<PublicAccount[]> {
  const list = await accounts.listAccounts();
  const saved = state.readState();
  const today = beijingDay(Date.now());
  return list.map((account) => {
    const record = saved.checkin[tokens.tokenAccountKey(account)];
    return publicAccountView(
      account,
      record && record.day === today ? record : undefined,
      saved.collapsed[account.credentialRef]
    );
  });
}

export interface ImportOutcome {
  type: 'success' | 'failed';
  id?: string;
  name?: string;
  region?: RegionId;
  updated?: boolean;
  error?: string;
}

export async function importCredentialTexts(
  texts: string[],
  regionId: ImportRegion,
  options: workbuddy.CallOptions = {}
): Promise<{ ok: boolean; results: ImportOutcome[] }> {
  const cleaned = texts.map((text) => String(text ?? '').trim()).filter(Boolean);
  if (cleaned.length === 0) throw new Error('导入内容为空');
  const now = options.now ?? Date.now();
  const results = await workbuddy.importSignIns(regionId === 'all' ? 'all' : getRegion(regionId), cleaned, {
    ...options,
    now
  });
  const out: ImportOutcome[] = [];
  for (const result of results) {
    if (result.type === 'success') {
      const updated = accounts.hasAccount(result.account);
      const saved = await accounts.saveAccount(result.account, now);
      quota.invalidateQuotaCache(tokens.tokenAccountKey(saved));
      systemLog.push('info', `${updated ? '已更新' : '已导入'}账号：${saved.name || saved.uid.slice(-4)}（${saved.region}）`);
      out.push({
        type: 'success',
        id: saved.credentialRef,
        name: saved.name,
        region: saved.region,
        updated
      });
    } else {
      out.push({ type: 'failed', error: result.error });
    }
  }
  return { ok: out.some((item) => item.type === 'success'), results: out };
}

export async function importCredentialText(
  text: string,
  regionId: ImportRegion,
  options: workbuddy.CallOptions = {}
): Promise<{ ok: boolean; results: ImportOutcome[] }> {
  return importCredentialTexts([text], regionId, options);
}

export async function addApiKeyAccount(key: string, regionId: RegionId, now = Date.now()): Promise<PublicAccount> {
  const trimmed = String(key ?? '').trim();
  if (!trimmed) throw new Error('API Key 不能为空');
  const draft = workbuddy.apiKeyAccount(getRegion(regionId), trimmed, now);
  const saved = await accounts.saveAccount(draft, now);
  quota.invalidateQuotaCache(tokens.tokenAccountKey(saved));
  systemLog.push('info', `已添加 API Key 账号：${saved.name}`);
  return publicAccountView(saved);
}

export function credentialTextFor(account: accounts.Account): string {
  return accounts.exportAccount(account);
}

export async function credentialBundleForScope(
  scope: CredentialScope
): Promise<{ ok: boolean; text: string; count: number; skipped: string[] }> {
  const { accounts: list, skipped } = await accounts.listAccountsBestEffort();
  const picked = list.filter(
    (account) => account.kind !== 'api_key' && (scope === 'all' || account.region === scope)
  );
  if (!picked.length) throw new Error('没有可导出的账号');
  const skippedLabels = skipped
    .filter((item) => item.kind !== 'api_key' && (scope === 'all' || item.region === scope))
    .map((item) => item.label);
  return {
    ok: true,
    text: `[${picked.map((account) => accounts.exportAccount(account)).join(',\n')}]`,
    count: picked.length,
    skipped: skippedLabels
  };
}

export function writeCredentialFile(account: accounts.Account, now = Date.now()): string {
  const dir = path.join(dataDir(), 'exports');
  mkdirSync(dir, { recursive: true });
  const safe = (account.name || String(account.uid).slice(-4)).replace(/[^\w.-]+/g, '_').slice(0, 40) || 'account';
  const file = path.join(dir, `workbuddy-${safe}-${String(account.uid).slice(-4)}-${now}.json`);
  const text = accounts.exportAccount(account);
  writeFileSync(file, text, { encoding: 'utf8', mode: 0o600 });
  try {
    chmodSync(file, 0o600);
  } catch {
    // 权限设置失败不影响导出
  }
  return file;
}

export interface QuotaAccountResult {
  id: string;
  name: string;
  region: RegionId;
  quota: quota.QuotaResult;
}

const ACCOUNT_QUOTA_BUDGET_MS = 20_000;

export async function quotaFor(
  args: { id?: string; refresh?: boolean; fetchImpl?: typeof fetch; budgetMs?: number } = {}
): Promise<QuotaAccountResult[]> {
  const cfg = readConfig();
  const list = await listAccountsSafe();
  const filtered = args.id ? list.filter((account) => account.credentialRef === String(args.id)) : list;
  if (args.id && filtered.length === 0) throw new Error('账号不存在');
  const rows = freeWindow.readCallRowsSync();
  const deps = makeTokenDeps({
    ...(args.fetchImpl ? { fetchImpl: args.fetchImpl } : {}),
    log: (level, message) => systemLog.push(level, message)
  });
  const budgetMs = Number(args.budgetMs) > 0 ? Number(args.budgetMs) : ACCOUNT_QUOTA_BUDGET_MS;
  const budgetLabel = budgetMs >= 1000 ? `${Math.round(budgetMs / 1000)} 秒` : `${budgetMs} 毫秒`;
  return Promise.all(
    filtered.map(async (account) => {
      const controller = new AbortController();
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, budgetMs);
      try {
        const result = await quota.fetchQuota(account, {
          ...(args.fetchImpl ? { fetchImpl: args.fetchImpl } : {}),
          now: Date.now(),
          refresh: args.refresh === true,
          cnFlashEstimate: cfg.cnFlashEstimate === true,
          aiFlashEstimate: cfg.aiFlashEstimate === true,
          rows,
          tokenDeps: deps,
          signal: controller.signal,
          log: (level, message) => systemLog.push(level, message)
        });
        const quotaResult =
          timedOut && result.error === '已取消' ? { ...result, error: `额度查询超时（${budgetLabel}）` } : result;
        return { id: account.credentialRef, name: account.name, region: account.region, quota: quotaResult };
      } catch (error) {
        return {
          id: account.credentialRef,
          name: account.name,
          region: account.region,
          quota: {
            plan: '',
            windows: [],
            fetchedAt: Date.now(),
            signIn: 'kept' as const,
            error: timedOut
              ? `额度查询超时（${budgetLabel}）`
              : error instanceof Error
                ? error.message
                : String(error)
          }
        };
      } finally {
        clearTimeout(timer);
      }
    })
  );
}

export async function modelsFor(args: { refresh?: boolean } = {}): Promise<{
  models: Record<string, unknown>[];
  asOf: string;
  freeOnly: boolean;
  sources: Partial<Record<RegionId, 'live' | 'snapshot'>>;
}> {
  const cfg = readConfig();
  const list = await listAccountsSafe();
  const loaded = await catalog.loadCatalog({ accounts: list, now: Date.now(), refresh: args.refresh === true });
  const models = catalog
    .catalogModelObjects(loaded.models, cfg.freeOnly === true)
    .map((item) => ({ ...item, disabled: isModelDisabled(cfg, String(item.id ?? '')) }));
  return {
    models,
    asOf: catalog.CATALOG_AS_OF,
    freeOnly: cfg.freeOnly === true,
    sources: loaded.sources
  };
}

export async function checkinItemsFor(args: { id?: string } = {}): Promise<CheckinBatchItem[]> {
  const list = await listAccountsSafe();
  const target = args.id
    ? list.filter((account) => account.credentialRef === String(args.id))
    : list;
  if (args.id && target.length === 0) throw new Error('账号不存在');
  return target.map((account) => ({
    id: account.credentialRef,
    name: account.name,
    account
  }));
}
