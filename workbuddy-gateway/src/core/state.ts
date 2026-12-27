import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from './config';
import type { RegionId } from './regions';

export interface PersistedLogin {
  region: RegionId;
  state: string;
  authUrl: string;
  startedAt: number;
  expiresAt: number;
}

export interface InvalidMark {
  reason: string;
  at: number;
  digest: string;
  accessDigest: string;
}

export interface RefreshBackoffMark {
  n: number;
  same: number;
  words: string;
  until: number;
  at: number;
  refreshDigest: string;
  givenUp?: boolean;
}

export interface CheckinRecord {
  day: string;
  at: number;
  outcome: string;
  credit?: number;
  streak?: number;
  message?: string;
  until?: number;
  manual?: boolean;
  key?: string;
}

export interface PluginState {
  version: 1;
  invalid: Record<string, InvalidMark>;
  refreshBackoff: Record<string, RefreshBackoffMark>;
  sticky: Record<string, string>;
  checkin: Record<string, CheckinRecord>;
  checkinHistory: CheckinRecord[];
  login: PersistedLogin | null;
  collapsed: Record<string, boolean>;
}

export function statePath(): string {
  return path.join(dataDir(), 'state.json');
}

function emptyState(): PluginState {
  return { version: 1, invalid: {}, refreshBackoff: {}, sticky: {}, checkin: {}, checkinHistory: [], login: null, collapsed: {} };
}

function booleansOf(value: unknown): Record<string, boolean> {
  const out: Record<string, boolean> = {};
  if (!value || typeof value !== 'object' || Array.isArray(value)) return out;
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (typeof item === 'boolean') out[key] = item;
  }
  return out;
}

function asRecord<T>(value: unknown): Record<string, T> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, T>) : {};
}

export function readState(): PluginState {
  let raw = '';
  try {
    raw = fs.readFileSync(statePath(), 'utf8');
  } catch {
    return emptyState();
  }
  if (!raw.trim()) return emptyState();
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return emptyState();
    const value = parsed as Partial<PluginState>;
    const checkinHistory = Array.isArray(value.checkinHistory)
      ? value.checkinHistory.filter((item): item is CheckinRecord => !!item && typeof item === 'object' && !Array.isArray(item)).slice(-100)
      : [];
    const rawLogin = value.login;
    const login: PersistedLogin | null =
      rawLogin &&
      typeof rawLogin === 'object' &&
      !Array.isArray(rawLogin) &&
      (rawLogin.region === 'cn' || rawLogin.region === 'global') &&
      typeof rawLogin.state === 'string' &&
      typeof rawLogin.authUrl === 'string' &&
      Number.isFinite(Number(rawLogin.startedAt)) &&
      Number.isFinite(Number(rawLogin.expiresAt))
        ? {
            region: rawLogin.region,
            state: rawLogin.state,
            authUrl: rawLogin.authUrl,
            startedAt: Number(rawLogin.startedAt),
            expiresAt: Number(rawLogin.expiresAt)
          }
        : null;
    return {
      version: 1,
      invalid: asRecord<InvalidMark>(value.invalid),
      refreshBackoff: asRecord<RefreshBackoffMark>(value.refreshBackoff),
      sticky: asRecord<string>(value.sticky),
      checkin: asRecord<CheckinRecord>(value.checkin),
      checkinHistory,
      login,
      collapsed: booleansOf(value.collapsed)
    };
  } catch {
    return emptyState();
  }
}

export function writeState(state: PluginState): void {
  const target = statePath();
  const tmp = `${target}.${process.pid}.tmp`;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, target);
}

export function setCollapsed(key: string, collapsed: boolean): void {
  const saved = readState();
  saved.collapsed[key] = collapsed;
  writeState(saved);
}

export function clearCollapsed(key: string): void {
  const saved = readState();
  if (!(key in saved.collapsed)) return;
  delete saved.collapsed[key];
  writeState(saved);
}
