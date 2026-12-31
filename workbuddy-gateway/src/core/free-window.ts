import { readFileSync, statSync } from 'node:fs';
import * as logs from './logs';
import { windowReset } from './workbuddy';
import type { RegionId } from './regions';

export interface FreeWindowRow {
  t?: number | string;
  status?: number;
  model?: string;
  kind?: string;
  region?: RegionId | '';
  accountKey?: string;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheRead?: number | null;
  error?: string;
  resetAt?: number;
}

export interface FreeWindowSpec {
  region: RegionId;
  model: string;
  aliases: string[];
  cap: number;
  span: number;
  name: string;
  refusedName: string;
  short: string;
  refusedOnly?: boolean;
}

export interface FreeWindowCard {
  name: string;
  used: number;
  amount?: number;
  limit?: number;
  unit?: string;
  display: string;
  resetsAt?: string;
  span: number;
  models: string[];
  refused?: boolean;
  aside?: boolean;
}

export interface FreeWindowArgs {
  region: RegionId;
  accountKey: string;
  now?: number;
  rows?: FreeWindowRow[];
  cnFlashEstimate?: boolean;
  aiFlashEstimate?: boolean;
  models?: Array<{ id: string; free?: boolean }> | null;
}

// 实时目录未确认模型收费（含未读目录、空目录、别名条目）时按适用处理
function aiWindowApplies(models: FreeWindowArgs['models'], spec: FreeWindowSpec): boolean {
  if (!Array.isArray(models) || models.length === 0) return true;
  const found = models.find((item) => item && typeof item.id === 'string' && windowModel(item.id, spec));
  return !!found && found.free !== false;
}

export const FREE_WINDOW_SPAN = 24 * 3600_000;

export const FREE_WINDOW_AI_DEEPSEEK: FreeWindowSpec = {
  region: 'global',
  model: 'deepseek-v4.1-flash',
  aliases: ['deepseek-v4.1-flash-sg'],
  cap: 5e7,
  span: FREE_WINDOW_SPAN,
  name: 'deepseek-v4.1-flash tokens (est.)',
  refusedName: 'deepseek-v4.1-flash tokens',
  short: '~50M'
};

export const FREE_WINDOW_AI_KIMI: FreeWindowSpec = {
  region: 'global',
  model: 'kimi-k3.2-flash',
  aliases: [],
  cap: 25e6,
  span: 5 * 3600_000,
  name: 'kimi-k3.2-flash tokens (est.)',
  refusedName: 'kimi-k3.2-flash tokens',
  short: '~25M'
};

export const FREE_WINDOW_CN_DEEPSEEK: FreeWindowSpec = {
  region: 'cn',
  model: 'deepseek-v4.1-flash',
  aliases: ['deepseek-v4.1-flash-sg'],
  cap: 2e8,
  span: FREE_WINDOW_SPAN,
  name: 'deepseek-v4.1-flash tokens (est.)',
  refusedName: 'deepseek-v4.1-flash tokens',
  short: '~200M',
  refusedOnly: true
};

function count(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0;
}

function rowTime(row: FreeWindowRow): number {
  const value = row?.t;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function rowRegion(row: FreeWindowRow): RegionId | '' {
  if (row.region === 'cn' || row.region === 'global') return row.region;
  const text = String(row.model ?? '');
  return text.startsWith('global:') ? 'global' : '';
}

function bareModel(model: unknown): string {
  const text = String(model ?? '').trim();
  return text.startsWith('global:') ? text.slice('global:'.length) : text;
}

function windowModel(model: unknown, spec: FreeWindowSpec): boolean {
  const text = bareModel(model);
  return text === spec.model || spec.aliases.includes(text);
}

function counted(row: FreeWindowRow): number {
  return count(row.inputTokens) + count(row.cacheRead) + count(row.outputTokens);
}

function resetOf(row: FreeWindowRow): number {
  if (typeof row.resetAt === 'number' && Number.isFinite(row.resetAt)) return row.resetAt;
  return windowReset(String(row.error ?? ''));
}

export function tokensShort(value: number): string {
  if (value >= 1e6) return `${(value / 1e6).toFixed(1)}M`;
  if (value >= 1e3) return `${Math.round(value / 1e3)}k`;
  return String(Math.round(value));
}

function windowCard(
  spec: FreeWindowSpec,
  amount: number,
  resetsAt: number,
  refused: boolean,
  routed: boolean
): FreeWindowCard {
  return {
    name: refused ? spec.refusedName : spec.name,
    used: refused ? 100 : Math.min(100, (100 * amount) / spec.cap),
    ...(refused
      ? { display: '' }
      : { amount, limit: spec.cap, unit: '', display: `${tokensShort(amount)} / ${spec.short}` }),
    resetsAt: new Date(resetsAt).toISOString(),
    span: spec.span / 1000,
    models: [spec.model, ...spec.aliases],
    ...(refused ? { refused: true } : routed ? {} : { aside: true })
  };
}

export function freeWindowOf(
  rows: FreeWindowRow[],
  accountKey: string,
  now: number,
  spec: FreeWindowSpec,
  options: { estimate?: boolean } = {}
): FreeWindowCard | null {
  const mine = (Array.isArray(rows) ? rows : []).filter(
    (row) =>
      row &&
      rowRegion(row) === spec.region &&
      row.accountKey === accountKey &&
      typeof row.model === 'string' &&
      windowModel(row.model, spec) &&
      rowTime(row) > 0
  );
  if (!mine.length) return null;

  const span = spec.span;
  const edges: number[] = [];
  for (const row of mine) {
    if (Number(row.status) !== 429) continue;
    const reset = resetOf(row);
    if (Number.isFinite(reset)) edges.push(reset);
  }
  edges.sort((a, b) => a - b);

  const answered = mine
    .filter((row) => Number(row.status) === 200 && rowTime(row) > 0)
    .map((row) => ({ row, t: rowTime(row) }))
    .sort((a, b) => a.t - b.t);
  if (!answered.length) return null;

  const head = (from: number): { start: number; used: number } | null => {
    let start: number | null = null;
    let used = 0;
    let edge = 0;
    for (let index = from; index < answered.length; index += 1) {
      const { row, t } = answered[index];
      while (edge < edges.length && edges[edge] <= t) {
        start = null;
        used = 0;
        edge += 1;
      }
      if (start === null) start = t;
      else if (t - start >= span) {
        start = t;
        used = 0;
      }
      used += counted(row);
    }
    return start === null ? null : { start, used };
  };

  let current: { start: number; used: number } | null = null;
  for (let index = 0; index < answered.length; index += 1) {
    if (index && answered[index].t - answered[index - 1].t < span) continue;
    const found = head(index);
    if (found === null) continue;
    if (found.start + span <= now) continue;
    current = found;
    break;
  }
  if (!current) return null;
  const end = current.start + span;
  if (now >= end) return null;

  let live: number | null = null;
  for (const row of mine) {
    if (Number(row.status) !== 429) continue;
    const reset = resetOf(row);
    if (!Number.isFinite(reset) || reset <= now || reset <= current.start) continue;
    if (live === null || reset > live) live = reset;
  }
  if (live !== null) return windowCard(spec, 0, live, true, false);

  if (spec.refusedOnly && !options.estimate) return null;
  const routed = options.estimate === true;
  return windowCard(spec, current.used, end, false, routed);
}

// 窗口结束后到下次请求打开前，最近一天问过该模型的账号仍显示一张 0 卡（不带重置时间），
// 与上游 idleWindowOf 一致：不给不存在的结束时间编造值。
function idleWindowOf(
  rows: FreeWindowRow[],
  accountKey: string,
  now: number,
  spec: FreeWindowSpec
): FreeWindowCard | null {
  const asked = (Array.isArray(rows) ? rows : []).some(
    (row) =>
      row &&
      rowRegion(row) === spec.region &&
      row.accountKey === accountKey &&
      typeof row.model === 'string' &&
      windowModel(row.model, spec) &&
      now - rowTime(row) < FREE_WINDOW_SPAN
  );
  if (!asked) return null;
  const card = windowCard(spec, 0, now, false, false);
  delete card.resetsAt;
  return card;
}

export function routedWindowOf(
  rows: FreeWindowRow[],
  accountKey: string,
  now: number,
  spec: FreeWindowSpec
): FreeWindowCard {
  const open = freeWindowOf(rows, accountKey, now, spec, { estimate: true });
  if (open) return open;
  let live: number | null = null;
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || rowRegion(row) !== spec.region || row.accountKey !== accountKey) continue;
    if (typeof row.model !== 'string' || !windowModel(row.model, spec)) continue;
    if (Number(row.status) !== 429) continue;
    const reset = resetOf(row);
    if (Number.isFinite(reset) && reset > now && (live === null || reset > live)) live = reset;
  }
  if (live !== null) return windowCard(spec, 0, live, true, false);
  return {
    name: spec.name,
    used: 0,
    amount: 0,
    limit: spec.cap,
    unit: '',
    display: `0 / ${spec.short}`,
    span: spec.span / 1000,
    models: [spec.model, ...spec.aliases]
  };
}

export function freeWindowsFor(args: FreeWindowArgs): FreeWindowCard[] {
  const now = args.now ?? Date.now();
  const rows = args.rows ?? readCallRowsSync();
  const out: FreeWindowCard[] = [];
  if (args.region === 'global') {
    for (const spec of [FREE_WINDOW_AI_DEEPSEEK, FREE_WINDOW_AI_KIMI]) {
      if (!aiWindowApplies(args.models, spec)) continue;
      const found =
        freeWindowOf(rows, args.accountKey, now, spec, { estimate: args.aiFlashEstimate === true }) ??
        idleWindowOf(rows, args.accountKey, now, spec);
      if (found) out.push(found);
    }
    return out;
  }
  if (args.region === 'cn') {
    const spec = FREE_WINDOW_CN_DEEPSEEK;
    const found = args.cnFlashEstimate
      ? routedWindowOf(rows, args.accountKey, now, spec)
      : freeWindowOf(rows, args.accountKey, now, spec);
    if (found) out.push(found);
  }
  return out;
}

export function refusedUntil(
  rows: FreeWindowRow[],
  accountKey: string,
  region: RegionId,
  model: string,
  now: number,
  cnFlashEstimate = false,
  aiFlashEstimate = false
): number | null {
  if (!model) return null;
  if (region === 'global') {
    for (const spec of [FREE_WINDOW_AI_DEEPSEEK, FREE_WINDOW_AI_KIMI]) {
      if (!windowModel(model, spec)) continue;
      const card = freeWindowOf(rows, accountKey, now, spec, { estimate: aiFlashEstimate });
      if (!card) continue;
      const stopped =
        card.refused === true ||
        (aiFlashEstimate && typeof card.used === 'number' && card.used >= 100 && card.aside !== true);
      if (stopped && card.resetsAt) {
        const at = Date.parse(card.resetsAt);
        if (Number.isFinite(at)) return at;
      }
    }
    return null;
  }
  if (region === 'cn') {
    const spec = FREE_WINDOW_CN_DEEPSEEK;
    if (!windowModel(model, spec)) return null;
    const card = cnFlashEstimate
      ? routedWindowOf(rows, accountKey, now, spec)
      : freeWindowOf(rows, accountKey, now, spec);
    if (!card) return null;
    const stopped =
      card.refused === true || (cnFlashEstimate && typeof card.used === 'number' && card.used >= 100 && card.aside !== true);
    if (stopped && card.resetsAt) {
      const at = Date.parse(card.resetsAt);
      if (Number.isFinite(at)) return at;
    }
  }
  return null;
}

export function isRefusedFor(
  rows: FreeWindowRow[],
  accountKey: string,
  region: RegionId,
  model: string,
  now: number,
  cnFlashEstimate = false,
  aiFlashEstimate = false
): boolean {
  const until = refusedUntil(rows, accountKey, region, model, now, cnFlashEstimate, aiFlashEstimate);
  return until !== null && until > now;
}

interface ReadCache {
  file: string;
  sig: string;
  rows: FreeWindowRow[];
}

let readCache: ReadCache | null = null;

export function resetFreeWindowCache(): void {
  readCache = null;
}

export function readCallRowsSync(): FreeWindowRow[] {
  const file = logs.file();
  let fileRows: FreeWindowRow[] = [];
  let stat: { mtimeMs: number; size: number } | null = null;
  try {
    const info = statSync(file);
    stat = { mtimeMs: info.mtimeMs, size: info.size };
  } catch {
    stat = null;
  }
  if (stat) {
    const sig = `${stat.mtimeMs}:${stat.size}`;
    if (readCache && readCache.file === file && readCache.sig === sig) {
      fileRows = readCache.rows;
    } else {
      try {
        const text = readFileSync(file, 'utf8');
        const rows: FreeWindowRow[] = [];
        for (const line of text.split('\n')) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const parsed: unknown = JSON.parse(trimmed);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) rows.push(parsed as FreeWindowRow);
          } catch {
            // 坏行跳过
          }
        }
        fileRows = rows;
        readCache = { file, sig, rows };
      } catch {
        fileRows = [];
      }
    }
  }
  const pending = logs.list();
  if (!pending.length) return fileRows;
  const seen = new Set(fileRows.map((row) => JSON.stringify(row)));
  const merged = [...fileRows];
  for (const row of pending) {
    const key = JSON.stringify(row);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(row as FreeWindowRow);
  }
  return merged;
}
