import { createHash } from 'node:crypto';
import type { RegionId } from './regions';

export interface PoolAccount {
  uid: string;
  region: RegionId;
  enterpriseId?: string;
  kind?: string;
  key?: string;
  enabled?: boolean;
  invalidAt?: number;
  order?: number;
}

export interface PoolSelectRequest {
  region: RegionId;
  model?: string;
  conversationId?: string;
  excluded?: Iterable<string>;
}

export interface PoolOptions {
  now?: () => number;
  stickyLimit?: number;
  networkCooldownMs?: number;
  modelCooldownMs?: number;
  maxAccountsPerRequest?: number;
  isUsable?: (account: PoolAccount) => boolean;
  sticky?: Record<string, string>;
  strategy?: string;
  priority?: (account: PoolAccount) => number | null;
  expiry?: (account: PoolAccount) => number | null;
}

const DEFAULT_NETWORK_COOLDOWN_MS = 60 * 1000;
const DEFAULT_MODEL_COOLDOWN_MS = 10 * 60 * 1000;
const DEFAULT_STICKY_LIMIT = 256;
const DEFAULT_MAX_ACCOUNTS = 3;

export function accountPoolKey(account: PoolAccount): string {
  if (account.kind === 'api_key') {
    const key = account.key || account.uid;
    return `${account.region}|api|${createHash('sha256').update(key).digest('hex').slice(0, 16)}`;
  }
  return `${account.region}|${account.uid}|${account.enterpriseId || ''}`;
}

export class AccountPool {
  private accounts: PoolAccount[];
  private readonly accountCooldown = new Map<string, number>();
  private readonly modelCooldown = new Map<string, number>();
  private readonly modelExcluded = new Map<string, Set<string>>();
  private readonly sticky = new Map<string, string>();
  private readonly now: () => number;
  private readonly stickyLimit: number;
  private readonly networkCooldownMs: number;
  private readonly modelCooldownMs: number;
  private readonly maxAccountsPerRequest: number;
  private readonly isUsable: ((account: PoolAccount) => boolean) | null;
  private readonly strategy: 'order' | 'roundrobin' | 'credit' | 'expiry';
  private readonly priority: ((account: PoolAccount) => number | null) | null;
  private readonly expiry: ((account: PoolAccount) => number | null) | null;
  private readonly roundRobinCursor = new Map<string, number>();

  constructor(accounts: PoolAccount[], options: PoolOptions = {}) {
    this.accounts = [...accounts];
    this.now = options.now ?? (() => Date.now());
    this.stickyLimit = options.stickyLimit ?? DEFAULT_STICKY_LIMIT;
    this.networkCooldownMs = options.networkCooldownMs ?? DEFAULT_NETWORK_COOLDOWN_MS;
    this.modelCooldownMs = options.modelCooldownMs ?? DEFAULT_MODEL_COOLDOWN_MS;
    this.maxAccountsPerRequest = options.maxAccountsPerRequest ?? DEFAULT_MAX_ACCOUNTS;
    this.isUsable = options.isUsable ?? null;
    this.strategy =
      options.strategy === 'roundrobin' || options.strategy === 'credit' || options.strategy === 'expiry'
        ? options.strategy
        : 'order';
    this.priority = options.priority ?? null;
    this.expiry = options.expiry ?? null;
    if (options.sticky) {
      for (const [key, value] of Object.entries(options.sticky)) this.sticky.set(key, value);
    }
  }

  setAccounts(accounts: PoolAccount[]): void {
    this.accounts = [...accounts];
  }

  private stickyKey(region: RegionId, conversationId: string): string {
    return `${region}|${conversationId}`;
  }

  private touchSticky(key: string, accountKey: string): void {
    this.sticky.delete(key);
    this.sticky.set(key, accountKey);
    while (this.sticky.size > this.stickyLimit) {
      const oldest = this.sticky.keys().next().value;
      if (oldest === undefined) break;
      this.sticky.delete(oldest);
    }
  }

  private isEligible(account: PoolAccount, request: PoolSelectRequest, now: number): boolean {
    if (account.region !== request.region) return false;
    if (account.enabled === false) return false;
    if (account.invalidAt && account.invalidAt > 0) return false;
    if (this.isUsable && !this.isUsable(account)) return false;
    const key = accountPoolKey(account);
    const accountUntil = this.accountCooldown.get(key);
    if (accountUntil && accountUntil > now) return false;
    if (request.model) {
      const modelUntil = this.modelCooldown.get(`${key}|${request.model}`);
      if (modelUntil && modelUntil > now) return false;
      const excluded = this.modelExcluded.get(key);
      if (excluded?.has(request.model)) return false;
    }
    return true;
  }

  candidates(request: PoolSelectRequest): PoolAccount[] {
    const now = this.now();
    const excluded = request.excluded ? new Set(request.excluded) : null;
    let eligible = [...this.accounts]
      .sort((a, b) => (a.order ?? 0) - (b.order ?? 0))
      .filter((account) => this.isEligible(account, request, now));
    if (this.strategy === 'roundrobin' && eligible.length > 0) {
      const cursor = this.roundRobinCursor.get(request.region) ?? 0;
      const start = cursor % eligible.length;
      eligible = [...eligible.slice(start), ...eligible.slice(0, start)];
      this.roundRobinCursor.set(request.region, (start + 1) % eligible.length);
    } else if (this.strategy === 'credit' && this.priority) {
      const scored = eligible.map((account) => ({ account, score: this.priority!(account) }));
      scored.sort((a, b) => {
        const av = typeof a.score === 'number' && Number.isFinite(a.score) ? a.score : -Infinity;
        const bv = typeof b.score === 'number' && Number.isFinite(b.score) ? b.score : -Infinity;
        if (av !== bv) return bv - av;
        return (a.account.order ?? 0) - (b.account.order ?? 0);
      });
      eligible = scored.map((item) => item.account);
    } else if (this.strategy === 'expiry' && this.expiry) {
      const scored = eligible.map((account) => ({ account, at: this.expiry!(account) }));
      scored.sort((a, b) => {
        const av = typeof a.at === 'number' && Number.isFinite(a.at) && a.at > 0 ? a.at : Infinity;
        const bv = typeof b.at === 'number' && Number.isFinite(b.at) && b.at > 0 ? b.at : Infinity;
        if (av !== bv) return av - bv;
        return (a.account.order ?? 0) - (b.account.order ?? 0);
      });
      eligible = scored.map((item) => item.account);
    }

    const result: PoolAccount[] = [];
    const stickyKey = request.conversationId ? this.stickyKey(request.region, request.conversationId) : '';
    if (stickyKey) {
      const stuckKey = this.sticky.get(stickyKey);
      if (stuckKey) {
        const stuck = eligible.find((account) => accountPoolKey(account) === stuckKey && !excluded?.has(stuckKey));
        if (stuck) {
          result.push(stuck);
          this.touchSticky(stickyKey, stuckKey);
        }
      }
    }
    for (const account of eligible) {
      if (result.length >= this.maxAccountsPerRequest) break;
      const key = accountPoolKey(account);
      if (excluded?.has(key)) continue;
      if (result.some((item) => accountPoolKey(item) === key)) continue;
      const firstPick = result.length === 0;
      result.push(account);
      if (stickyKey && firstPick) this.touchSticky(stickyKey, key);
    }
    return result;
  }

  select(request: PoolSelectRequest): PoolAccount | null {
    return this.candidates(request)[0] ?? null;
  }

  nextAvailableAt(request: PoolSelectRequest): number | null {
    const now = this.now();
    let earliest: number | null = null;
    for (const account of this.accounts) {
      if (account.region !== request.region) continue;
      if (account.enabled === false) continue;
      if (account.invalidAt && account.invalidAt > 0) continue;
      if (this.isUsable && !this.isUsable(account)) continue;
      const key = accountPoolKey(account);
      const accountUntil = this.accountCooldown.get(key) ?? 0;
      const modelUntil = request.model ? this.modelCooldown.get(`${key}|${request.model}`) ?? 0 : 0;
      const until = Math.max(accountUntil, modelUntil);
      if (until > now && (earliest === null || until < earliest)) earliest = until;
    }
    return earliest;
  }

  stickyAccountKey(region: RegionId, conversationId: string): string | null {
    return this.sticky.get(this.stickyKey(region, conversationId)) ?? null;
  }

  stickySnapshot(): Record<string, string> {
    return Object.fromEntries(this.sticky.entries());
  }

  markAccountCooldown(account: PoolAccount, ms = this.networkCooldownMs): number {
    const until = this.now() + Math.max(0, ms);
    this.accountCooldown.set(accountPoolKey(account), until);
    return until;
  }

  markModelCooldown(account: PoolAccount, model: string, resetAtMs?: number): number {
    const now = this.now();
    const until =
      typeof resetAtMs === 'number' && Number.isFinite(resetAtMs) && resetAtMs > now
        ? resetAtMs
        : now + Math.max(0, this.modelCooldownMs);
    this.modelCooldown.set(`${accountPoolKey(account)}|${model}`, until);
    return until;
  }

  excludeModel(account: PoolAccount, model: string): void {
    const key = accountPoolKey(account);
    let set = this.modelExcluded.get(key);
    if (!set) {
      set = new Set<string>();
      this.modelExcluded.set(key, set);
    }
    set.add(model);
  }

  isModelExcluded(account: PoolAccount, model: string): boolean {
    return this.modelExcluded.get(accountPoolKey(account))?.has(model) ?? false;
  }

  noteSuccess(account: PoolAccount): void {
    this.accountCooldown.delete(accountPoolKey(account));
  }

  reset(account?: PoolAccount): void {
    if (!account) {
      this.accountCooldown.clear();
      this.modelCooldown.clear();
      this.modelExcluded.clear();
      return;
    }
    const key = accountPoolKey(account);
    this.accountCooldown.delete(key);
    this.modelExcluded.delete(key);
    for (const mapKey of [...this.modelCooldown.keys()]) {
      if (mapKey.startsWith(`${key}|`)) this.modelCooldown.delete(mapKey);
    }
  }
}
