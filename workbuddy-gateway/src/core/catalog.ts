import { createHash } from 'node:crypto';
import { REGION_IDS, cliAgent, getRegion, type RegionId } from './regions';
import { endpointOf, remoteConfigForKey, signedHeaders, type SignIn } from './workbuddy';
import { keepAliveFetch } from './http';

export interface CatalogModel {
  id: string;
  name: string;
  context: number;
  output?: number;
  efforts?: string[];
  defaultEffort?: string;
  free?: boolean;
  rate?: number;
  rateWas?: number;
  toolCall: boolean;
  vision: boolean;
  reasoning: boolean;
  region: RegionId;
  messages?: boolean;
  custom?: boolean;
}

export interface ResolvedModel {
  requested: string;
  region: RegionId;
  upstreamModel: string;
  info?: CatalogModel;
}

export interface CatalogAccount {
  uid: string;
  region: RegionId;
  domain?: string;
  enterpriseId?: string;
  kind?: string;
  key?: string;
  access?: string;
  refresh?: string;
  expiresAt?: number;
  refreshExpiresAt?: number;
  tokenType?: string;
  enabled?: boolean;
  invalidAt?: number;
}

export interface CatalogLoadOptions {
  accounts?: CatalogAccount[];
  regions?: RegionId[];
  fetchImpl?: typeof fetch;
  now?: number;
  refresh?: boolean;
  background?: boolean;
}

export interface CatalogLoadResult {
  models: CatalogModel[];
  sources: Partial<Record<RegionId, 'live' | 'snapshot'>>;
}

export const CATALOG_AS_OF = '2026-12-26';
export const CATALOG_TTL_MS = 10 * 60_000;
const CATALOG_FAILURE_TTL_MS = 60_000;
const CONFIG_TIMEOUT_MS = 15_000;
const ENTERPRISE_TIMEOUT_MS = 5_000;
const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'];
const OFF_TAKEN = new Set(['deepseek-v4.1-flash', 'deepseek-v4.1-flash-sg']);

type ModelTuple = [id: string, name: string, context: number, efforts?: string[], output?: number];

const CN_MODEL_TUPLES: ModelTuple[] = [
  ['auto', 'Auto', 168000],
  ['hy4-preview-f', 'Hy4 preview', 1000000, ['high']],
  ['hy3', 'Hy3', 192000, ['low', 'high']],
  ['hy3-x', 'Hy3-X', 192000, ['low', 'high']],
  ['deepseek-v4.1-flash', 'Deepseek-V4.1-Flash', 1000000, ['none', 'low', 'high', 'max'], 128000],
  ['glm-5.3', 'GLM-5.3', 1000000, ['low', 'high', 'max']],
  ['glm-5.3-flash', 'GLM-5.3-Flash', 1000000, ['low', 'high', 'max'], 131072],
  ['glm-5.2', 'GLM-5.2', 1000000, ['high', 'xhigh']],
  ['glm-5.1', 'GLM-5.1', 200000],
  ['glm-5v-turbo', 'GLM-5v-Turbo', 200000],
  ['minimax-m3', 'MiniMax-M3', 512000],
  ['kimi-k3.1-pro', 'Kimi-K3.1-Pro', 1000000, ['low', 'high', 'max'], 32000],
  ['kimi-k3.1-pro-highspeed', 'Kimi-K3.1-Pro-Highspeed', 1000000, ['low', 'high', 'max'], 32000],
  ['kimi-k3-1', 'Kimi-K3', 1000000, ['low', 'high', 'xhigh']],
  ['kimi-k2.7', 'Kimi-K2.7-Code', 256000],
  ['kimi-k2.6', 'Kimi-K2.6', 256000],
  ['deepseek-v4-pro', 'Deepseek-V4-Pro', 1000000, ['none', 'high', 'xhigh'], 128000],
  ['claude-opus-5.5', 'Claude Opus 5.5', 200000, ['low', 'high', 'xhigh', 'max']],
  ['claude-sonnet-5.5', 'Claude Sonnet 5.5', 200000, ['low', 'high', 'xhigh', 'max']],
  ['claude-opus-5', 'Claude Opus 5', 200000, ['low', 'high', 'xhigh', 'max']],
  ['claude-opus-4.8-1m', 'Claude Opus 4.8 1M', 1000000, ['low', 'high', 'xhigh', 'max']]
];

const AI_MODEL_TUPLES: ModelTuple[] = [
  ['default-model', 'Default', 176000, undefined, 24000],
  ['fast-model', 'Fast', 200000, undefined, 32000],
  ['balanced-model', 'Balanced', 256000],
  ['primary-model', 'Primary', 272000, undefined, 72000],
  ['deep-model', 'Deep', 176000],
  ['gpt-5.5', 'GPT-5.5', 1000000],
  ['gpt-5.4', 'GPT-5.4', 272000],
  ['gpt-5.3-codex', 'GPT-5.3-Codex', 272000],
  ['gemini-3.1-pro', 'Gemini-3.1-Pro', 400000],
  ['gemini-3.5-flash', 'Gemini-3.5-Flash', 1000000, undefined, 65536],
  ['glm-5.3', 'GLM-5.3', 1000000, ['low', 'high', 'max']],
  ['glm-5.2', 'GLM-5.2', 1000000, ['high', 'xhigh'], 48000],
  ['hy3', 'Hy3', 192000, ['low', 'high'], 64000],
  ['kimi-k3', 'Kimi-K3', 1000000, undefined, 32000],
  ['kimi-k2.6', 'Kimi-K2.6', 256000],
  ['minimax-m3', 'MiniMax-M3', 512000]
];

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function buildModels(region: RegionId, tuples: ModelTuple[]): CatalogModel[] {
  return tuples.map(([id, name, context, efforts, output]) => ({
    id,
    name,
    context,
    ...(output ? { output } : {}),
    ...(efforts ? { efforts: [...efforts] } : {}),
    toolCall: true,
    vision:
      region === 'cn'
        ? /^claude-/i.test(id) || id === 'glm-5v-turbo'
        : /^(gpt-|gemini-)/i.test(id),
    reasoning: Array.isArray(efforts) && efforts.length > 0,
    region,
    ...(region === 'cn' && /^claude-/i.test(id) ? { messages: true } : {})
  }));
}

export const CATALOG_MODELS: CatalogModel[] = [
  ...buildModels('cn', CN_MODEL_TUPLES),
  ...buildModels('global', AI_MODEL_TUPLES)
];

export function snapshotModels(region: RegionId): CatalogModel[] {
  return CATALOG_MODELS.filter((model) => model.region === region).map((model) => ({
    ...model,
    ...(model.efforts ? { efforts: [...model.efforts] } : {})
  }));
}

export function isNativeMessagesModel(region: RegionId, model: string): boolean {
  return region === 'cn' && /^claude-/i.test(String(model ?? ''));
}

function textOnly(region: RegionId, model: string): boolean {
  return region === 'global' && (model === 'glm-5.3' || model === 'glm-5.2');
}

export function creditsOf(value: unknown): number | undefined {
  if (value === null || value === undefined || value === '') return undefined;
  const text = String(value)
    .trim()
    .toLowerCase()
    .replace(/\s+credits?$/, '')
    .replace(/^x/, '');
  const number = Number(text);
  return text !== '' && Number.isFinite(number) && number >= 0 ? number : undefined;
}

export function freeCredits(value: unknown): boolean {
  return creditsOf(value) === 0;
}

function discountOf(promotion: Record<string, unknown>, base: number | undefined): number | undefined {
  const discount = isRecord(promotion.discount) ? promotion.discount : null;
  const said = creditsOf(String(discount?.discountedCredits ?? '').trim().replace(/x$/i, ''));
  if (said !== undefined) return said;
  const factor = Number(discount?.factor);
  return Number.isFinite(factor) && factor >= 0 && base !== undefined ? base * factor : undefined;
}

function promotionRunning(promotion: Record<string, unknown>, now: number): boolean {
  if (promotion.enabled === false) return false;
  const schedule = isRecord(promotion.schedule) ? promotion.schedule : null;
  const from = Date.parse(String(schedule?.validFrom ?? ''));
  const until = Date.parse(String(schedule?.validUntil ?? ''));
  return !(from > now) && !(until <= now);
}

export function priceOf(
  model: { id: string; credits?: unknown },
  promotions: unknown,
  now = Date.now()
): { free?: boolean; rate?: number; rateWas?: number } {
  const base = creditsOf(model.credits);
  const mine = (Array.isArray(promotions) ? promotions : [])
    .filter(isRecord)
    .filter(
      (promotion) =>
        promotion.kind === 'discount' &&
        Array.isArray(promotion.modelIds) &&
        promotion.modelIds.includes(model.id) &&
        promotionRunning(promotion, now)
    );
  if (mine.some((promotion) => isRecord(promotion.schedule) && Array.isArray(promotion.schedule.daily) && promotion.schedule.daily.length)) {
    const night = mine.filter(
      (promotion) =>
        isRecord(promotion.discount) &&
        isRecord(promotion.schedule) &&
        Array.isArray(promotion.schedule.daily) &&
        promotion.schedule.daily.length
    );
    if (base === undefined || (base === 0 && night.some((promotion) => discountOf(promotion, base) === 0))) {
      return { free: false };
    }
    return { free: false, rate: base };
  }
  const off = mine
    .filter((promotion) => isRecord(promotion.discount))
    .map((promotion) => discountOf(promotion, base))
    .filter((rate): rate is number => rate !== undefined);
  if (off.length) {
    const rate = Math.min(...off);
    return { free: rate === 0, rate, ...(base !== undefined && base > rate ? { rateWas: base } : {}) };
  }
  if (base === undefined) return {};
  return { free: base === 0, rate: base };
}

export function effortsOf(detail: Record<string, unknown>, region: RegionId, id: string): string[] {
  const reasoning = isRecord(detail.reasoning) ? detail.reasoning : null;
  const said = reasoning?.supportedEfforts;
  if (Array.isArray(said) && said.length) {
    const list = said.filter((value): value is string => typeof value === 'string');
    if (isNativeMessagesModel(region, id) && !list.includes('max')) return [...list, 'max'];
    return list;
  }
  if (detail.supportsReasoning !== true) return [];
  const own = typeof reasoning?.effort === 'string' ? reasoning.effort : '';
  const set = new Set<string>(['low', 'high', 'max', ...(EFFORT_ORDER.includes(own) ? [own] : [])]);
  return EFFORT_ORDER.filter((effort) => set.has(effort));
}

export function defaultEffortOf(detail: Record<string, unknown>, efforts: string[]): string | undefined {
  const reasoning = isRecord(detail.reasoning) ? detail.reasoning : null;
  const own = reasoning?.defaultEffort ?? reasoning?.effort;
  return typeof own === 'string' && efforts.includes(own) ? own : undefined;
}

function signInOf(account: CatalogAccount): SignIn {
  return {
    access: account.access ?? '',
    refresh: account.refresh ?? '',
    expires: account.expiresAt ?? 0,
    ...(account.refreshExpiresAt ? { refreshExpiresAt: account.refreshExpiresAt } : {}),
    domain: account.domain ?? '',
    tokenType: account.tokenType ?? '',
    ...(account.enterpriseId ? { enterpriseId: account.enterpriseId } : {}),
    uid: account.uid,
    source: account.kind === 'api_key' ? 'key' : 'oauth',
    ...(account.key ? { key: account.key } : {})
  };
}

type CatalogFetch = (
  url: string,
  init: { method?: string; headers?: Record<string, string>; signal?: AbortSignal }
) => Promise<Response>;

async function getJson(
  url: string,
  headers: Record<string, string>,
  timeoutMs: number,
  fetchImpl: CatalogFetch
): Promise<{ res: Response; env: Record<string, unknown> | null }> {
  const res = await fetchImpl(url, { method: 'GET', headers, signal: AbortSignal.timeout(timeoutMs) });
  const text = await res.text().catch(() => '');
  let env: Record<string, unknown> | null = null;
  try {
    const parsed: unknown = JSON.parse(text);
    if (isRecord(parsed)) env = parsed;
  } catch {
    env = null;
  }
  return { res, env };
}

function configHeaders(region: RegionId, account: CatalogAccount): Record<string, string> {
  const regionCfg = getRegion(region);
  return {
    ...signedHeaders(regionCfg, signInOf(account)),
    Accept: 'application/json',
    'User-Agent': cliAgent(regionCfg),
    'X-Requested-With': 'XMLHttpRequest'
  };
}

function modelFromDetail(
  region: RegionId,
  id: string,
  detail: Record<string, unknown> | undefined,
  promotions: unknown,
  now: number
): CatalogModel {
  const model: CatalogModel = {
    id,
    name: str(detail?.name) || id,
    context: Number(detail?.maxInputTokens) > 0 ? Number(detail?.maxInputTokens) : 0,
    ...(Number(detail?.maxOutputTokens) > 0 ? { output: Number(detail?.maxOutputTokens) } : {}),
    toolCall: true,
    vision: detail ? detail.supportsImages === true && !textOnly(region, id) : false,
    reasoning: false,
    region,
    ...(isNativeMessagesModel(region, id) ? { messages: true } : {}),
    ...(id.startsWith('custom:') ? { custom: true } : {})
  };
  if (detail) {
    const price = priceOf({ id, credits: detail.credits }, promotions, now);
    if (price.free !== undefined) model.free = price.free;
    if (price.rate !== undefined) model.rate = price.rate;
    if (price.rateWas !== undefined) model.rateWas = price.rateWas;
    const efforts = effortsOf(detail, region, id);
    if (efforts.length) {
      const reasoning = isRecord(detail.reasoning) ? detail.reasoning : null;
      const canOff = reasoning?.canDisableThinking;
      const off = (!detail.onlyReasoning && (canOff === undefined || canOff === null || canOff === true)) || OFF_TAKEN.has(id);
      model.efforts = [...(off ? ['none'] : []), ...efforts];
      model.reasoning = true;
      const defaultEffort = defaultEffortOf(detail, efforts);
      if (defaultEffort) model.defaultEffort = defaultEffort;
    }
  }
  return model;
}

function parseLiveModels(region: RegionId, cfg: Record<string, unknown>, now: number): CatalogModel[] {
  const modelsList = Array.isArray(cfg.models) ? cfg.models.filter(isRecord) : [];
  const promotions = Array.isArray(cfg.modelPromotions) ? cfg.modelPromotions : [];
  const out: CatalogModel[] = [];
  const seen = new Set<string>();
  const add = (id: string, detail: Record<string, unknown> | undefined): void => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push(modelFromDetail(region, id, detail, promotions, now));
  };
  let cli = false;
  for (const agent of Array.isArray(cfg.agents) ? cfg.agents : []) {
    if (!isRecord(agent) || agent.name !== 'cli') continue;
    cli = true;
    for (const id of Array.isArray(agent.models) ? agent.models : []) {
      if (typeof id !== 'string') continue;
      add(id, modelsList.find((item) => item.id === id));
    }
  }
  if (cli) {
    for (const detail of modelsList) {
      if (typeof detail.id === 'string' && detail.id.startsWith('custom:')) add(detail.id, detail);
    }
  }
  if (!cli && out.length) {
    for (const model of snapshotModels(region)) {
      if (!seen.has(model.id)) {
        seen.add(model.id);
        out.unshift(model);
      }
    }
  }
  const alike = new Map<string, CatalogModel[]>();
  for (const model of out) alike.set(model.name, [...(alike.get(model.name) ?? []), model]);
  for (const [name, list] of alike) {
    if (list.length < 2) continue;
    const base = list.find((candidate) => list.every((other) => other === candidate || other.id.startsWith(`${candidate.id}-`))) ?? list[0];
    for (const model of list) {
      if (model === base) continue;
      const rest = model.id.startsWith(`${base.id}-`) ? model.id.slice(base.id.length + 1) : '';
      model.name = `${name} (${rest ? rest.toUpperCase() : model.id})`;
    }
  }
  return out;
}

export async function fetchLiveModels(
  region: RegionId,
  account: CatalogAccount,
  options: CatalogLoadOptions = {}
): Promise<CatalogModel[]> {
  const regionCfg = getRegion(region);
  const fetchImpl: CatalogFetch = options.fetchImpl ?? keepAliveFetch;
  const now = options.now ?? Date.now();
  const headers = configHeaders(region, account);
  const endpoint = endpointOf(regionCfg, signInOf(account));
  const { res, env } = await getJson(`${endpoint}/v3/config`, headers, CONFIG_TIMEOUT_MS, fetchImpl);
  if (!res.ok) throw new Error(`${regionCfg.name} 的模型目录读取失败：HTTP ${res.status}`);
  if (env && Number(env.code)) throw new Error(`${regionCfg.name} 的模型目录读取失败：${str(env.msg) || String(env.code)}`);
  const cfg = env && isRecord(env.data) ? env.data : {};
  const out = parseLiveModels(region, cfg, now);
  const seen = new Set(out.map((model) => model.id));
  const promotions = Array.isArray(cfg.modelPromotions) ? cfg.modelPromotions : [];
  const enterpriseId = str(account.enterpriseId);
  if (enterpriseId) {
    try {
      const url = `${endpoint}/console/enterprises/${encodeURIComponent(enterpriseId)}/config/models`;
      const got = await getJson(url, headers, ENTERPRISE_TIMEOUT_MS, fetchImpl);
      if (got.res.ok && got.env && !Number(got.env.code) && Array.isArray(got.env.data)) {
        for (const item of got.env.data) {
          if (!isRecord(item)) continue;
          const id = typeof item.id === 'string' ? item.id : '';
          if (!id.startsWith('custom:') || seen.has(id)) continue;
          seen.add(id);
          out.push(modelFromDetail(region, id, item, promotions, now));
        }
      }
    } catch {
      // 企业模型列表失败不影响主目录
    }
  }
  return out;
}

interface CacheEntry {
  key: string;
  models: CatalogModel[];
  fetchedAt: number;
  source: 'live' | 'snapshot';
  retryAt?: number;
}

const cache = new Map<string, CacheEntry>();

const OFFLINE_FOR = 7 * 24 * 3600_000;
const offlineModels = new Map<string, number>();

export function markModelOffline(region: RegionId, model: string, now = Date.now()): void {
  const id = String(model ?? '').trim();
  if (!id) return;
  offlineModels.set(`${region}|${id}`, now);
}

export function clearModelOffline(region: RegionId, model: string): void {
  const id = String(model ?? '').trim();
  if (!id) return;
  offlineModels.delete(`${region}|${id}`);
  if (id.endsWith('-sg')) offlineModels.delete(`${region}|${id.slice(0, -3)}`);
}

export function isModelOffline(region: RegionId, model: string, now = Date.now()): boolean {
  const key = `${region}|${model}`;
  const at = offlineModels.get(key);
  if (at === undefined) return false;
  if (now - at >= OFFLINE_FOR) {
    offlineModels.delete(key);
    return false;
  }
  return true;
}

export function cachedLiveModels(region: RegionId, account: CatalogAccount, now = Date.now()): CatalogModel[] | null {
  const entry = cache.get(accountCacheKey(region, account));
  if (!entry || entry.source !== 'live') return null;
  return entry.models.filter((model) => !isModelOffline(region, model.id, now));
}

export function resetCatalogCache(): void {
  cache.clear();
  offlineModels.clear();
}

function accountCacheKey(region: RegionId, account: CatalogAccount): string {
  if (account.kind === 'api_key') {
    if (!remoteConfigForKey(account.key ?? '')) return `${region}|key-snapshot`;
    const digest = createHash('sha256').update(account.key ?? '').digest('hex').slice(0, 8);
    return `${region}|key|${digest}`;
  }
  return `${region}|${account.enterpriseId || ''}`;
}

async function refreshGroup(
  region: RegionId,
  account: CatalogAccount,
  key: string,
  options: CatalogLoadOptions
): Promise<CacheEntry> {
  const now = options.now ?? Date.now();
  const prev = cache.get(key);
  try {
    if (account.kind === 'api_key' && !remoteConfigForKey(account.key ?? '')) {
      const entry: CacheEntry = { key, models: snapshotModels(region), fetchedAt: now, source: 'snapshot' };
      cache.set(key, entry);
      return entry;
    }
    const models = await fetchLiveModels(region, account, options);
    const entry: CacheEntry = { key, models, fetchedAt: now, source: 'live' };
    cache.set(key, entry);
    return entry;
  } catch {
    if (prev && prev.source === 'live') {
      const stale: CacheEntry = { ...prev, retryAt: now + CATALOG_FAILURE_TTL_MS };
      cache.set(key, stale);
      return stale;
    }
    const entry: CacheEntry = {
      key,
      models: snapshotModels(region),
      fetchedAt: now,
      source: 'snapshot',
      retryAt: now + CATALOG_FAILURE_TTL_MS
    };
    cache.set(key, entry);
    return entry;
  }
}

async function loadGroup(
  region: RegionId,
  account: CatalogAccount,
  options: CatalogLoadOptions
): Promise<CacheEntry> {
  const key = accountCacheKey(region, account);
  const now = options.now ?? Date.now();
  const existing = cache.get(key);
  const force = options.refresh === true;
  if (!force && existing) {
    if (existing.retryAt && now < existing.retryAt) return existing;
    const ttl = existing.source === 'live' ? CATALOG_TTL_MS : CATALOG_FAILURE_TTL_MS;
    if (now - existing.fetchedAt < ttl) return existing;
    if (existing.source === 'live' && options.background !== false) {
      void refreshGroup(region, account, key, options).catch(() => {});
      return existing;
    }
  }
  return await refreshGroup(region, account, key, options);
}

export async function loadCatalog(options: CatalogLoadOptions = {}): Promise<CatalogLoadResult> {
  const now = options.now ?? Date.now();
  const regions = options.regions ?? REGION_IDS;
  const accounts = (options.accounts ?? []).filter(
    (account) => account.enabled !== false && !(account.invalidAt && account.invalidAt > 0)
  );
  const models: CatalogModel[] = [];
  const sources: Partial<Record<RegionId, 'live' | 'snapshot'>> = {};
  const seen = new Set<string>();
  for (const region of regions) {
    const regionAccounts = accounts.filter((account) => account.region === region);
    if (regionAccounts.length === 0) continue;
    let source: 'live' | 'snapshot' = 'snapshot';
    const groups = new Map<string, CatalogAccount>();
    for (const account of regionAccounts) {
      const key = accountCacheKey(region, account);
      if (!groups.has(key)) groups.set(key, account);
    }
    const entries = await Promise.all([...groups.values()].map((account) => loadGroup(region, account, options)));
    for (const entry of entries) {
      if (entry.source === 'live') source = 'live';
      for (const model of entry.models) {
        if (isModelOffline(region, model.id, now)) continue;
        const key = `${region}|${model.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        models.push(model);
      }
    }
    sources[region] = source;
  }
  return { models, sources };
}

export function lookupModel(region: RegionId, model: string): CatalogModel | undefined {
  const id = String(model ?? '');
  for (const entry of cache.values()) {
    if (!entry.key.startsWith(`${region}|`)) continue;
    const found = entry.models.find((item) => item.id === id);
    if (found) return found;
  }
  return CATALOG_MODELS.find((item) => item.region === region && item.id === id);
}

export function resolveModel(requested: string): ResolvedModel {
  const text = String(requested ?? '').trim();
  if (text.startsWith('global:')) {
    const upstreamModel = text.slice('global:'.length);
    return {
      requested: text,
      region: 'global',
      upstreamModel,
      info: lookupModel('global', upstreamModel)
    };
  }
  return {
    requested: text,
    region: 'cn',
    upstreamModel: text,
    info: lookupModel('cn', text)
  };
}

export function catalogModelObjects(models: CatalogModel[], freeOnly = false): Record<string, unknown>[] {
  const filtered = freeOnly ? models.filter((model) => model.free === true) : models;
  const counts = new Map<string, number>();
  for (const model of filtered) counts.set(model.id, (counts.get(model.id) ?? 0) + 1);
  return filtered.map((model) => {
    const exposedId = model.region === 'global' ? `global:${model.id}` : model.id;
    const duplicate = (counts.get(model.id) ?? 0) > 1;
    const name = duplicate ? `${model.name}（${model.region === 'cn' ? '国内' : '国际'}）` : model.name;
    return {
      id: exposedId,
      object: 'model',
      created: 0,
      owned_by: 'WorkBuddy',
      name,
      context_length: model.context,
      context_window: model.context,
      max_context_tokens: model.context,
      ...(model.output ? { max_output_tokens: model.output } : {}),
      tool_call: model.toolCall,
      supports_tools: model.toolCall,
      supports_vision: model.vision,
      supports_reasoning: model.reasoning,
      ...(model.efforts ? { reasoning_levels: model.efforts } : {}),
      ...(model.defaultEffort ? { default_effort: model.defaultEffort } : {}),
      free: model.free === true,
      ...(model.rate !== undefined ? { rate: model.rate } : {}),
      ...(model.rateWas !== undefined ? { rate_was: model.rateWas } : {}),
      region: model.region,
      capabilities: { tools: model.toolCall, vision: model.vision, reasoning: model.reasoning },
      ...(model.messages ? { messages: true } : {}),
      ...(model.custom ? { custom: true } : {})
    };
  });
}

export async function catalogModels(
  options: CatalogLoadOptions & { freeOnly?: boolean } = {}
): Promise<Record<string, unknown>[]> {
  const loaded = await loadCatalog(options);
  return catalogModelObjects(loaded.models, options.freeOnly === true);
}
