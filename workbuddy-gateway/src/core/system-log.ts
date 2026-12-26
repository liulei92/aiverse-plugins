import { redact } from './logs';

export type SystemLogLevel = 'debug' | 'info' | 'warn' | 'error';

export interface SystemLogEntry {
  t: number;
  level: SystemLogLevel;
  message: string;
}

const MAX_ENTRIES = 200;
const ring: SystemLogEntry[] = [];

export function push(level: SystemLogLevel, message: string): void {
  const text = redact(String(message ?? '')).slice(0, 500);
  if (!text) return;
  ring.push({ t: Date.now(), level, message: text });
  if (ring.length > MAX_ENTRIES) ring.splice(0, ring.length - MAX_ENTRIES);
}

export function list(): SystemLogEntry[] {
  return ring.slice();
}

export function clear(): void {
  ring.length = 0;
}

export function reset(): void {
  ring.length = 0;
}
