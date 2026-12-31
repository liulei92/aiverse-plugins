import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const PLUGIN_ID = 'liulei92.workbuddy-gateway';
export type StrategyId = 'order' | 'roundrobin' | 'credit' | 'expiry';

export interface PluginConfig {
  port: number;
  lan: boolean;
  apiKey: string;
  strategy: StrategyId;
  sessionSticky: boolean;
  maxAccountsPerRequest: number;
  freeOnly: boolean;
  hideHarnessName: boolean;
  cnFlashEstimate: boolean;
  aiFlashEstimate: boolean;
  disabledModels: string[];
}

export const DEFAULT_CONFIG: PluginConfig = {
  port: 8957,
  lan: false,
  apiKey: '',
  strategy: 'order',
  sessionSticky: true,
  maxAccountsPerRequest: 3,
  freeOnly: false,
  hideHarnessName: false,
  cnFlashEstimate: false,
  aiFlashEstimate: false,
  disabledModels: []
};

export function dataDir(): string {
  const injected = process.env.AICODE_DATA_DIR;
  const dir =
    injected && injected.trim()
      ? injected
      : path.join(os.tmpdir(), 'aiverse-plugin-data', process.env.AICODE_PLUGIN_ID || PLUGIN_ID);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function configPath(): string {
  return path.join(dataDir(), 'config.json');
}

export function normalizeDisabledModels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const id = item.trim();
    if (!id || id.length > 200 || seen.has(id)) continue;
    seen.add(id);
    out.push(id);
    if (out.length >= 1000) break;
  }
  return out;
}

export function isModelDisabled(cfg: PluginConfig, exposedId: string): boolean {
  return Array.isArray(cfg.disabledModels) && cfg.disabledModels.includes(String(exposedId ?? '').trim());
}

export function readConfig(): PluginConfig {
  try {
    const raw = fs.readFileSync(configPath(), 'utf8');
    if (!raw.trim()) return { ...DEFAULT_CONFIG, disabledModels: [] };
    const parsed: unknown = JSON.parse(raw);
    const values = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
    const merged = { ...DEFAULT_CONFIG, ...(values as Partial<PluginConfig>) };
    return {
      ...merged,
      strategy: normalizeStrategy(merged.strategy),
      disabledModels: normalizeDisabledModels(merged.disabledModels)
    };
  } catch {
    return { ...DEFAULT_CONFIG, disabledModels: [] };
  }
}

function normalizeStrategy(value: unknown): StrategyId {
  return value === 'roundrobin' || value === 'credit' || value === 'expiry' ? value : 'order';
}

export function writeConfig(config: PluginConfig): void {
  const file = configPath();
  const tmp = `${file}.${process.pid}.tmp`;
  const normalized: PluginConfig = { ...config, disabledModels: normalizeDisabledModels(config.disabledModels) };
  fs.writeFileSync(tmp, JSON.stringify(normalized, null, 2), { encoding: 'utf8', mode: 0o600 });
  fs.renameSync(tmp, file);
}
