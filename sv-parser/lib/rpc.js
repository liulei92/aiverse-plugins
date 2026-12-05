'use strict';

const DEFAULT_TIMEOUT_MS = 20000;

/**
 * 插件进程调宿主的通道：写一行 JSON-RPC 请求到 stdout，宿主回的响应从 stdin 回流。
 * 主循环把「有 id 无 method」的消息交给 settle()。
 */
function createHostClient(send) {
  let seq = 0;
  const pending = new Map();

  function call(method, params = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
    const id = `host-${++seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        const error = new Error(`host call timeout: ${method}`);
        error.code = 'HOST_TIMEOUT';
        reject(error);
      }, timeoutMs);

      pending.set(id, { resolve, reject, timer, method });
      try {
        send({ jsonrpc: '2.0', id, method, params });
      } catch (error) {
        clearTimeout(timer);
        pending.delete(id);
        reject(error);
      }
    });
  }

  function settle(message) {
    const entry = pending.get(message.id);
    if (!entry) return false;
    pending.delete(message.id);
    clearTimeout(entry.timer);

    if (message.error) {
      const error = new Error(message.error.message || entry.method);
      error.code = message.error.code || 'HOST_ERROR';
      entry.reject(error);
    } else {
      entry.resolve(message.result);
    }
    return true;
  }

  return { call, settle, pendingCount: () => pending.size };
}

module.exports = { createHostClient };