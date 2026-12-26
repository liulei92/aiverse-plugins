import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { dataDir } from './config';
import * as store from './store';
import { exportCredential, type AccountDraft } from './workbuddy';
import type { RegionId } from './regions';

export type AccountKind = AccountDraft['kind'];

export interface Account {
  uid: string;
  name: string;
  nickname: string;
  region: RegionId;
  domain: string;
  enterpriseId: string;
  enterpriseName: string;
  kind: AccountKind;
  expiresAt: number;
  refreshExpiresAt: number;
  invalidAt: number;
  lastLoginAt: number;
  enabled: boolean;
  order: number;
  credentialRef: string;
  access: string;
  refresh: string;
  key: string;
  tokenType: string;
}

interface AccountMetadata {
  uid: string;
  name: string;
  nickname: string;
  region: RegionId;
  domain: string;
  enterpriseId: string;
  enterpriseName: string;
  kind: AccountKind;
  expiresAt: number;
  refreshExpiresAt: number;
  invalidAt: number;
  lastLoginAt: number;
  enabled: boolean;
  order: number;
  credentialRef: string;
}

interface AccountFile {
  version: 1;
  accounts: AccountMetadata[];
}

interface StoredCredential {
  access: string;
  refresh: string;
  key: string;
  tokenType: string;
}

interface AccountRef {
  region: RegionId;
  uid: string;
  enterpriseId?: string;
  credentialRef?: string;
}

function accountsFile(): string {
  return path.join(dataDir(), 'accounts.json');
}

function findMeta(file: AccountFile, ref: AccountRef): AccountMetadata | undefined {
  if (ref.credentialRef) {
    const byRef = file.accounts.find((account) => account.credentialRef === ref.credentialRef);
    if (byRef) return byRef;
  }
  const identity = accountIdentity(ref);
  return file.accounts.find((account) => accountIdentity(account) === identity);
}

function accountIdentity(input: {
  region: string;
  uid: string;
  enterpriseId?: string;
  kind?: string;
  key?: string;
}): string {
  if (input.kind === 'api_key') {
    const key = input.key || input.uid;
    return `${input.region}|api|${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
  }
  return `${input.region}|${input.uid}|${input.enterpriseId ?? ''}`;
}

function credentialRefFor(identity: string): string {
  return 'acct_' + createHash('sha256').update(identity).digest('hex').slice(0, 24);
}

function readAccountFile(): AccountFile {
  let raw = '';
  try {
    raw = readFileSync(accountsFile(), 'utf8');
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'ENOENT') {
      return { version: 1, accounts: [] };
    }
    throw error;
  }
  if (!raw.trim()) return { version: 1, accounts: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('账号文件格式损坏：不是合法 JSON');
  }
  if (
    !parsed ||
    typeof parsed !== 'object' ||
    Array.isArray(parsed) ||
    (parsed as AccountFile).version !== 1 ||
    !Array.isArray((parsed as AccountFile).accounts)
  ) {
    throw new Error('账号文件格式损坏或版本不受支持');
  }
  const seen = new Set<string>();
  for (const account of (parsed as AccountFile).accounts) {
    if (!account || typeof account !== 'object' || typeof account.uid !== 'string' || !account.uid) {
      throw new Error('账号文件格式损坏：账号标识缺失');
    }
    if (seen.has(account.credentialRef)) throw new Error('账号文件格式损坏：凭据引用重复');
    seen.add(account.credentialRef);
  }
  return parsed as AccountFile;
}

function writeAccountFile(file: AccountFile): void {
  const target = accountsFile();
  const tmp = `${target}.${process.pid}.tmp`;
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(tmp, JSON.stringify(file, null, 2), { encoding: 'utf8', mode: 0o600 });
  chmodSync(tmp, 0o600);
  renameSync(tmp, target);
}

export async function listAccounts(): Promise<Account[]> {
  const file = readAccountFile();
  const sorted = [...file.accounts].sort((a, b) => a.order - b.order);
  const out: Account[] = [];
  for (const meta of sorted) {
    const raw = await store.get(meta.credentialRef);
    if (!raw) throw new Error(`账号 ${meta.name || meta.uid.slice(-4)} 的凭据缺失`);
    let credential: Partial<StoredCredential>;
    try {
      credential = JSON.parse(raw) as Partial<StoredCredential>;
    } catch {
      throw new Error(`账号 ${meta.name || meta.uid.slice(-4)} 的凭据格式损坏`);
    }
    out.push({
      ...meta,
      access: typeof credential.access === 'string' ? credential.access : '',
      refresh: typeof credential.refresh === 'string' ? credential.refresh : '',
      key: typeof credential.key === 'string' ? credential.key : '',
      tokenType: typeof credential.tokenType === 'string' ? credential.tokenType : ''
    });
  }
  return out;
}

export interface AccountListResult {
  accounts: Account[];
  skipped: Array<{ label: string; region: RegionId; kind: AccountKind }>;
}

/** 逐个读取凭据：单个账号凭据缺失或损坏时跳过并记录，不阻断批量操作。 */
export async function listAccountsBestEffort(): Promise<AccountListResult> {
  const file = readAccountFile();
  const sorted = [...file.accounts].sort((a, b) => a.order - b.order);
  const accounts: Account[] = [];
  const skipped: AccountListResult['skipped'] = [];
  for (const meta of sorted) {
    const label = meta.name || meta.uid.slice(-4);
    const raw = await store.get(meta.credentialRef);
    let credential: Partial<StoredCredential> | null = null;
    if (raw) {
      try {
        credential = JSON.parse(raw) as Partial<StoredCredential>;
      } catch {
        credential = null;
      }
    }
    if (!credential) {
      skipped.push({ label, region: meta.region, kind: meta.kind });
      continue;
    }
    accounts.push({
      ...meta,
      access: typeof credential.access === 'string' ? credential.access : '',
      refresh: typeof credential.refresh === 'string' ? credential.refresh : '',
      key: typeof credential.key === 'string' ? credential.key : '',
      tokenType: typeof credential.tokenType === 'string' ? credential.tokenType : ''
    });
  }
  return { accounts, skipped };
}

export function hasAccount(draft: AccountDraft): boolean {
  const file = readAccountFile();
  const identity = accountIdentity({
    region: draft.region,
    uid: draft.uid,
    enterpriseId: draft.enterpriseId,
    kind: draft.kind,
    key: draft.key
  });
  return file.accounts.some((account) => accountIdentity(account) === identity);
}

export async function saveAccount(draft: AccountDraft, now = Date.now()): Promise<Account> {
  const file = readAccountFile();
  const identity = accountIdentity({
    region: draft.region,
    uid: draft.uid,
    enterpriseId: draft.enterpriseId,
    kind: draft.kind,
    key: draft.key
  });
  const existing = file.accounts.find((account) => accountIdentity(account) === identity);
  const credentialRef = existing?.credentialRef ?? credentialRefFor(identity);
  const credential: StoredCredential = {
    access: draft.access ?? '',
    refresh: draft.refresh ?? '',
    key: draft.key ?? '',
    tokenType: draft.tokenType ?? ''
  };
  await store.set(credentialRef, JSON.stringify(credential));
  const order = existing?.order ?? file.accounts.reduce((max, account) => Math.max(max, account.order), 0) + 1;
  const metadata: AccountMetadata = {
    uid: draft.uid,
    name: draft.name,
    nickname: draft.nickname ?? '',
    region: draft.region,
    domain: draft.domain ?? '',
    enterpriseId: draft.enterpriseId ?? '',
    enterpriseName: draft.enterpriseName ?? '',
    kind: draft.kind,
    expiresAt: draft.expiresAt ?? 0,
    refreshExpiresAt: draft.refreshExpiresAt ?? 0,
    invalidAt: 0,
    lastLoginAt: draft.lastLoginAt ?? now,
    enabled: existing?.enabled ?? true,
    order,
    credentialRef
  };
  const accounts = existing
    ? file.accounts.map((account) => (account.credentialRef === existing.credentialRef ? metadata : account))
    : [...file.accounts, metadata];
  writeAccountFile({ version: 1, accounts });
  return {
    ...metadata,
    access: credential.access,
    refresh: credential.refresh,
    key: credential.key,
    tokenType: credential.tokenType
  };
}

export async function removeAccount(ref: AccountRef): Promise<boolean> {
  const file = readAccountFile();
  const existing = findMeta(file, ref);
  if (!existing) return false;
  await store.remove(existing.credentialRef);
  writeAccountFile({ version: 1, accounts: file.accounts.filter((account) => account !== existing) });
  return true;
}

export async function updateAccountTokens(
  ref: AccountRef,
  tokens: {
    access: string;
    refresh: string;
    expiresAt: number;
    refreshExpiresAt?: number;
    domain?: string;
    tokenType?: string;
  }
): Promise<Account | null> {
  const file = readAccountFile();
  const existing = findMeta(file, ref);
  if (!existing) return null;
  const raw = await store.get(existing.credentialRef);
  let credential: StoredCredential = { access: '', refresh: '', key: '', tokenType: '' };
  if (raw) {
    try {
      credential = { ...credential, ...(JSON.parse(raw) as Partial<StoredCredential>) };
    } catch {
      // 凭据损坏时按空值覆盖，下面会写入新值
    }
  }
  credential.access = tokens.access;
  credential.refresh = tokens.refresh;
  credential.tokenType = tokens.tokenType ?? credential.tokenType;
  await store.set(existing.credentialRef, JSON.stringify(credential));
  const metadata: AccountMetadata = {
    ...existing,
    expiresAt: tokens.expiresAt,
    refreshExpiresAt: tokens.refreshExpiresAt ?? 0,
    invalidAt: 0,
    ...(tokens.domain !== undefined ? { domain: tokens.domain } : {})
  };
  writeAccountFile({
    version: 1,
    accounts: file.accounts.map((account) => (account === existing ? metadata : account))
  });
  return {
    ...metadata,
    access: credential.access,
    refresh: credential.refresh,
    key: credential.key,
    tokenType: credential.tokenType
  };
}

export async function markAccountInvalidAt(ref: AccountRef, now = Date.now()): Promise<void> {
  const file = readAccountFile();
  const existing = findMeta(file, ref);
  if (!existing || existing.invalidAt) return;
  writeAccountFile({
    version: 1,
    accounts: file.accounts.map((account) =>
      account === existing ? { ...account, invalidAt: now } : account
    )
  });
}

export async function setAccountEnabled(ref: AccountRef, enabled: boolean): Promise<Account | null> {
  const file = readAccountFile();
  const existing = findMeta(file, ref);
  if (!existing) return null;
  const metadata: AccountMetadata = { ...existing, enabled };
  writeAccountFile({
    version: 1,
    accounts: file.accounts.map((account) => (account === existing ? metadata : account))
  });
  const raw = await store.get(existing.credentialRef);
  let credential: Partial<StoredCredential> = {};
  if (raw) {
    try {
      credential = JSON.parse(raw) as Partial<StoredCredential>;
    } catch {
      credential = {};
    }
  }
  return {
    ...metadata,
    access: typeof credential.access === 'string' ? credential.access : '',
    refresh: typeof credential.refresh === 'string' ? credential.refresh : '',
    key: typeof credential.key === 'string' ? credential.key : '',
    tokenType: typeof credential.tokenType === 'string' ? credential.tokenType : ''
  };
}

export async function moveAccount(ref: AccountRef, direction: 'up' | 'down' | 'top' | 'bottom'): Promise<boolean> {
  const file = readAccountFile();
  const targetMeta = findMeta(file, ref);
  if (!targetMeta) return false;
  const sorted = [...file.accounts].sort((a, b) => a.order - b.order);
  const index = sorted.findIndex((account) => account.credentialRef === targetMeta.credentialRef);
  if (index < 0) return false;
  let target = index;
  if (direction === 'up') target = Math.max(0, index - 1);
  else if (direction === 'down') target = Math.min(sorted.length - 1, index + 1);
  else if (direction === 'top') target = 0;
  else target = sorted.length - 1;
  if (target === index) return false;
  const [item] = sorted.splice(index, 1);
  sorted.splice(target, 0, item);
  writeAccountFile({
    version: 1,
    accounts: sorted.map((account, position) => ({ ...account, order: position + 1 }))
  });
  return true;
}

export function exportAccount(account: Account | AccountDraft): string {
  return exportCredential(account);
}
