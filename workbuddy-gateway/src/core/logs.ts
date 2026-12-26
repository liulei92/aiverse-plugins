import fs from 'node:fs';
import path from 'node:path';
import { dataDir } from './config';

export const MAX_ENTRIES = 200;
export const MAX_LINES = 1000;
export const MAX_BYTES = 256 * 1024;
const FLUSH_DELAY_MS = 200;
const FLUSH_BATCH = 10;

export interface CallEntry {
  t?: number;
  kind?: string;
  model?: string;
  stream?: boolean;
  status?: number;
  ms?: number;
  ttftMs?: number;
  switches?: number;
  account?: string;
  accountKey?: string;
  region?: string;
  inputTokens?: number | null;
  outputTokens?: number | null;
  cacheRead?: number | null;
  error?: string;
  [key: string]: unknown;
}

const ring: CallEntry[] = [];
let pending: CallEntry[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
let writing: Promise<void> | null = null;

export function redact(text: string): string {
  return String(text ?? '')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi, '$1[redacted]')
    .replace(
      /((?:cookie|cookies|authorization|x-api-key|token|refresh[_-]?token|access[_-]?token)[\s"':=]{1,3})[^\s,;"']{8,}/gi,
      '$1[redacted]'
    )
    .replace(/((?:[A-Za-z0-9_.-]{2,32}=[^;\s]{6,})(?:;\s*[A-Za-z0-9_.-]{2,32}=[^;\s]{6,})+)/g, '[redacted-cookie]')
    .replace(/([A-Za-z0-9_-]{10,})\s*=\s*([^\s;]{16,})/g, '$1=[redacted]');
}

export function file(): string {
  return path.join(dataDir(), 'calls.jsonl');
}

export function push(entry: CallEntry): void {
  if (!entry) return;
  const item: CallEntry = { t: Date.now(), ...entry };
  if (item.model !== undefined) item.model = String(item.model).slice(0, 64);
  if (typeof item.error === 'string') item.error = redact(item.error).slice(0, 240);
  ring.push(item);
  if (ring.length > MAX_ENTRIES) ring.splice(0, ring.length - MAX_ENTRIES);
  pending.push(item);
  if (pending.length >= FLUSH_BATCH) {
    void flush();
    return;
  }
  if (!timer) {
    timer = setTimeout(() => {
      timer = null;
      void flush();
    }, FLUSH_DELAY_MS);
    if (typeof timer.unref === 'function') timer.unref();
  }
}

export function flush(): Promise<void> {
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (writing) return writing;
  if (pending.length === 0) return Promise.resolve();
  const batch = pending;
  pending = [];
  writing = fs.promises
    .appendFile(file(), batch.map((entry) => JSON.stringify(entry)).join('\n') + '\n', { mode: 0o600 })
    .catch(() => null)
    .then(rotate)
    .finally(() => {
      writing = null;
      if (pending.length > 0) return flush();
      return undefined;
    });
  return writing;
}

async function rotate(): Promise<void> {
  try {
    const stat = await fs.promises.stat(file());
    if (stat.size <= MAX_BYTES) return;
    const text = await fs.promises.readFile(file(), 'utf8');
    const lines = text.split('\n').filter(Boolean).slice(-MAX_LINES);
    const tmp = file() + '.tmp';
    await fs.promises.writeFile(tmp, lines.join('\n') + '\n', { mode: 0o600 });
    await fs.promises.rename(tmp, file());
  } catch {
    // 轮转失败不影响主流程
  }
}

function readTail(filePath: string, bytes: number): string {
  const fd = fs.openSync(filePath, 'r');
  try {
    const size = fs.fstatSync(fd).size;
    const start = Math.max(0, size - bytes);
    const length = size - start;
    const buf = Buffer.alloc(length);
    fs.readSync(fd, buf, 0, length, start);
    return buf.toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

export function load(): number {
  ring.length = 0;
  try {
    const stat = fs.statSync(file());
    try {
      fs.chmodSync(file(), 0o600);
    } catch {
      // 权限改不了不影响读
    }
    const text = stat.size > MAX_BYTES * 2 ? readTail(file(), MAX_BYTES * 2) : fs.readFileSync(file(), 'utf8');
    let lines = text.split('\n').filter(Boolean);
    if (stat.size > MAX_BYTES * 2 && lines.length > 0) lines = lines.slice(1);
    for (const line of lines.slice(-MAX_ENTRIES)) {
      try {
        const item = JSON.parse(line) as CallEntry;
        if (item && typeof item === 'object') ring.push(item);
      } catch {
        // 坏行跳过
      }
    }
    if (ring.length > MAX_ENTRIES) ring.splice(0, ring.length - MAX_ENTRIES);
    if (lines.length > MAX_LINES) {
      fs.writeFileSync(file(), lines.slice(-MAX_LINES).join('\n') + '\n', { mode: 0o600 });
    }
  } catch {
    // 文件不存在或读不了：从空开始
  }
  return ring.length;
}

export function list(): CallEntry[] {
  return ring.slice();
}

export async function clear(): Promise<void> {
  ring.length = 0;
  pending = [];
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  if (writing) {
    try {
      await writing;
    } catch {
      // 在途写失败也无所谓
    }
  }
  pending = [];
  ring.length = 0;
  try {
    fs.writeFileSync(file(), '', { mode: 0o600 });
  } catch {
    // 目录不可写时只清内存
  }
}

export function resetRing(): void {
  ring.length = 0;
  pending = [];
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
}
