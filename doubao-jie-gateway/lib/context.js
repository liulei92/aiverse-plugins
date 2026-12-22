'use strict';
/**
 * 会话复用：给一段对话前缀算稳定的键，把豆包 conversation_id 存下来复用。
 *
 * 键取「最后一条 assistant 之前」的全部消息（去掉 <system-reminder> 噪声），
 * 连同模型/模式一起做 sha256。这样：
 *   - 同一段历史继续聊 → 前缀不变 → 命中同一个会话
 *   - 历史被改或换模型 → 键不同 → 新建会话
 */
const { createHash, randomUUID } = require('node:crypto');
const { mkdir, readdir, readFile, rename, unlink, writeFile, stat } = require('node:fs/promises');
const path = require('node:path');
const config = require('./config');

const TTL_MS = 2 * 60 * 60 * 1000;
const MAX_ENTRIES = 32;

/** 剥掉客户端注入的 <system-reminder> 块，避免它随上下文变化导致会话键漂移 */
function stripSystemReminder(content) {
  return String(content ?? '')
    .replace(/<system-reminder>[\s\S]*?<\/system-reminder>/gi, '')
    .trim();
}

/** 已定型的前缀：最后一条 assistant 之前的全部消息 */
function settledPrefix(messages) {
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i]?.role === 'assistant') return messages.slice(0, i);
  }
  return [];
}

function conversationKey(messages, selected, options = {}) {
  const list = Array.isArray(messages) ? messages : [];
  const prefix = settledPrefix(list);
  if (!prefix.length) return { key: 'empty', prefixCount: 0 };
  const shape = {
    model: `${selected?.key}|${selected?.modeId}|${selected?.agentMode}`,
    // 全局提示词 / 工具定义变化也要换会话
    context: options.contextSignature ?? '',
    history: prefix.map((m) => [m.role, stripSystemReminder(m.content), m.tool_calls ? m.tool_calls.length : 0]),
  };
  return {
    key: createHash('sha256').update(JSON.stringify(shape)).digest('hex').slice(0, 32),
    prefixCount: prefix.length,
  };
}

class ConversationRegistry {
  constructor(uid) {
    this.dir = path.join(
      config.dataDir(),
      'contexts',
      createHash('sha256').update(String(uid)).digest('hex'),
    );
  }

  file(key) {
    return path.join(this.dir, `${key}.json`);
  }

  async get(key) {
    if (!key || key === 'empty') return undefined;
    try {
      const raw = await readFile(this.file(key), 'utf8');
      const record = JSON.parse(raw);
      if (!record?.conversationId) return undefined;
      if (Date.now() - (record.updatedAt ?? 0) > TTL_MS) return undefined;
      return record;
    } catch (error) {
      if (error?.code !== 'ENOENT') {
        await unlink(this.file(key)).catch(() => {});
        console.warn(`[doubao] 会话缓存损坏已丢弃（${String(key).slice(0, 8)}…）：${error.message}`);
      }
      return undefined;
    }
  }

  async put(key, record) {
    if (!key || key === 'empty') return;
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    const next = { ...record, updatedAt: Date.now() };
    const temp = `${this.file(key)}.${randomUUID()}.part`;
    await writeFile(temp, JSON.stringify(next), { mode: 0o600 });
    await rename(temp, this.file(key));
  }

  async delete(key) {
    if (!key || key === 'empty') return;
    await unlink(this.file(key)).catch(() => {});
  }

  /**
   * 清掉过期和超量记录；淘汰前先回调 onEvict，把服务端会话一并删掉。
   */
  async prune(onEvict = undefined) {
    let names;
    try { names = await readdir(this.dir); }
    catch { return; }
    const entries = [];
    const now = Date.now();
    for (const name of names) {
      const file = path.join(this.dir, name);
      if (/\.part$/.test(name)) {
        await unlink(file).catch(() => {});
        continue;
      }
      if (!/^[a-f0-9]{32}\.json$/.test(name)) continue;
      try {
        const info = await stat(file);
        entries.push({ path: file, mtime: info.mtimeMs });
      } catch { /* 已不存在 */ }
    }
    const expired = entries.filter((item) => now - item.mtime > TTL_MS);
    const alive = entries
      .filter((item) => now - item.mtime <= TTL_MS)
      .sort((a, b) => b.mtime - a.mtime);
    for (const item of [...expired, ...alive.slice(MAX_ENTRIES)]) {
      if (onEvict) {
        try {
          const record = JSON.parse(await readFile(item.path, 'utf8'));
          if (record?.conversationId) await onEvict(record);
        } catch { /* 清理服务端失败也要删本地，否则永远重试 */ }
      }
      await unlink(item.path).catch(() => {});
    }
  }
}

module.exports = {
  TTL_MS,
  MAX_ENTRIES,
  stripSystemReminder,
  conversationKey,
  ConversationRegistry,
};
