export const MAX_VALUE_BYTES = 64 * 1024;

type HostCaller = (method: string, params: Record<string, unknown>) => Promise<unknown>;

let caller: HostCaller | null = null;
let memory: Map<string, string> | null = null;

export function attachHost(fn: HostCaller): void {
  caller = fn;
  memory = null;
}

export function attachMemory(): void {
  caller = null;
  memory = new Map();
}

export function backendKind(): 'host' | 'memory' | 'unavailable' {
  if (caller) return 'host';
  return memory ? 'memory' : 'unavailable';
}

function requireBackend(): 'host' | 'memory' {
  if (caller) return 'host';
  if (memory) return 'memory';
  const error = new Error('凭据存储尚未连接宿主通道');
  (error as Error & { code?: string }).code = 'STORAGE_UNAVAILABLE';
  throw error;
}

function checkSize(key: string, value: string): void {
  if (Buffer.byteLength(value, 'utf8') <= MAX_VALUE_BYTES) return;
  const error = new Error(`凭据「${key}」超过 64 KiB 上限（UTF-8），无法保存`);
  (error as Error & { code?: string }).code = 'TOO_LARGE';
  throw error;
}

export async function get(key: string): Promise<string> {
  const backend = requireBackend();
  if (backend === 'memory') return memory?.has(key) ? memory.get(key) ?? '' : '';
  const result = await caller!('host.secrets.get', { key });
  const value = result && typeof result === 'object' && 'value' in result ? (result as { value?: unknown }).value : '';
  return typeof value === 'string' ? value : '';
}

export async function set(key: string, value: string): Promise<boolean> {
  const text = String(value ?? '');
  checkSize(key, text);
  const backend = requireBackend();
  if (backend === 'memory') memory?.set(key, text);
  else await caller!('host.secrets.set', { key, value: text });
  return true;
}

export async function remove(key: string): Promise<boolean> {
  const backend = requireBackend();
  if (backend === 'memory') memory?.delete(key);
  else await caller!('host.secrets.delete', { key });
  return true;
}

export async function keys(): Promise<string[]> {
  const backend = requireBackend();
  if (backend === 'memory') return Array.from(memory?.keys() ?? []);
  const result = await caller!('host.secrets.list', {});
  if (Array.isArray(result)) return result.filter((item): item is string => typeof item === 'string');
  if (result && typeof result === 'object' && 'keys' in result) {
    const list = (result as { keys?: unknown }).keys;
    if (Array.isArray(list)) return list.filter((item): item is string => typeof item === 'string');
  }
  return [];
}
