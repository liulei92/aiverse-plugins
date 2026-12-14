'use strict';

const accounts = new Map();

function abortError(signal) {
  return signal.reason instanceof Error
    ? signal.reason
    : new DOMException('The operation was aborted', 'AbortError');
}

function acquire(uid, { signal, timeoutMs } = {}) {
  const key = String(uid || '');
  if (!key) return Promise.resolve(() => {});
  if (signal?.aborted) return Promise.reject(abortError(signal));

  let account = accounts.get(key);
  if (!account) {
    account = { active: false, queue: [] };
    accounts.set(key, account);
  }

  if (!account.active) {
    account.active = true;
    return Promise.resolve(makeRelease(key, account));
  }

  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, signal, onAbort: null, timer: null };
    const removeWaiter = () => {
      const index = account.queue.indexOf(waiter);
      if (index !== -1) account.queue.splice(index, 1);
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

    if (Number.isFinite(timeoutMs) && timeoutMs >= 0) {
      waiter.timer = setTimeout(() => {
        removeWaiter();
        const error = new Error('等待账号空闲超时');
        error.code = 'ACCOUNT_QUEUE_TIMEOUT';
        reject(error);
      }, timeoutMs);
    }

    account.queue.push(waiter);
  });
}

function cleanupWaiter(waiter) {
  if (waiter.signal && waiter.onAbort) {
    waiter.signal.removeEventListener('abort', waiter.onAbort);
    waiter.onAbort = null;
  }
  if (waiter.timer) {
    clearTimeout(waiter.timer);
    waiter.timer = null;
  }
}

function makeRelease(key, account) {
  let released = false;
  return () => {
    if (released) return;
    released = true;

    const next = account.queue.shift();
    if (next) {
      cleanupWaiter(next);
      next.resolve(makeRelease(key, account));
      return;
    }

    account.active = false;
    if (accounts.get(key) === account) accounts.delete(key);
  };
}

function size() {
  return accounts.size;
}

module.exports = { acquire, size };
