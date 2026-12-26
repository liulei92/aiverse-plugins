interface Waiter {
  resolve: (release: () => void) => void;
  reject: (error: unknown) => void;
  signal?: AbortSignal;
  onAbort: (() => void) | null;
  timer: ReturnType<typeof setTimeout> | null;
}

interface LockEntry {
  active: boolean;
  queue: Waiter[];
}

const accounts = new Map<string, LockEntry>();

function abortError(signal: AbortSignal): Error {
  if (signal.reason instanceof Error) return signal.reason;
  const error = new Error('The operation was aborted');
  error.name = 'AbortError';
  return error;
}

function cleanupWaiter(waiter: Waiter): void {
  if (waiter.signal && waiter.onAbort) {
    waiter.signal.removeEventListener('abort', waiter.onAbort);
    waiter.onAbort = null;
  }
  if (waiter.timer) {
    clearTimeout(waiter.timer);
    waiter.timer = null;
  }
}

function makeRelease(key: string, entry: LockEntry): () => void {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = entry.queue.shift();
    if (next) {
      cleanupWaiter(next);
      next.resolve(makeRelease(key, entry));
      return;
    }
    entry.active = false;
    if (accounts.get(key) === entry) accounts.delete(key);
  };
}

export function tryAcquire(key: string): (() => void) | null {
  const name = String(key || '');
  if (!name) return () => {};
  let entry = accounts.get(name);
  if (!entry) {
    entry = { active: false, queue: [] };
    accounts.set(name, entry);
  }
  if (entry.active) return null;
  entry.active = true;
  return makeRelease(name, entry);
}

export function acquire(
  key: string,
  options: { signal?: AbortSignal; timeoutMs?: number } = {}
): Promise<() => void> {
  const name = String(key || '');
  if (!name) return Promise.resolve(() => {});
  const { signal, timeoutMs } = options;
  if (signal?.aborted) return Promise.reject(abortError(signal));

  let entry = accounts.get(name);
  if (!entry) {
    entry = { active: false, queue: [] };
    accounts.set(name, entry);
  }
  if (!entry.active) {
    entry.active = true;
    return Promise.resolve(makeRelease(name, entry));
  }

  return new Promise((resolve, reject) => {
    const waiter: Waiter = { resolve, reject, signal, onAbort: null, timer: null };
    const removeWaiter = () => {
      const index = entry!.queue.indexOf(waiter);
      if (index !== -1) entry!.queue.splice(index, 1);
      cleanupWaiter(waiter);
    };
    if (signal) {
      waiter.onAbort = () => {
        removeWaiter();
        reject(abortError(signal));
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
      if (signal.aborted) {
        waiter.onAbort();
        return;
      }
    }
    if (typeof timeoutMs === 'number' && Number.isFinite(timeoutMs) && timeoutMs >= 0) {
      waiter.timer = setTimeout(() => {
        removeWaiter();
        const error = new Error('等待账号空闲超时');
        (error as Error & { code?: string }).code = 'ACCOUNT_QUEUE_TIMEOUT';
        reject(error);
      }, timeoutMs);
    }
    entry!.queue.push(waiter);
  });
}

export function size(): number {
  return accounts.size;
}

export function reset(): void {
  accounts.clear();
}
