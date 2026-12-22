'use strict';
const { ProviderError } = require('./errors');

/**
 * 会话租约：跟踪本轮 conversation_id 与归属。
 *
 * 成功后调用 handoff() 把会话所有权交给 ConversationRegistry，下一轮继续用，
 * finish() 时不再删服务端会话；未交接（失败或前缀为空）时由 finish() 删掉临时会话。
 */
class ConversationLease {
  constructor(session, upstream, reuse = undefined) {
    this.session = session;
    this.localId = String(upstream?.client_meta?.local_conversation_id ?? '');
    this.reused = Boolean(reuse?.conversationId);
    this.conversationId = reuse?.conversationId ? String(reuse.conversationId) : '';
    this.handedOff = false;
    this.finished = false;
  }

  observe(event, data) {
    if (event !== 'SSE_ACK') return;
    const meta = data?.ack_client_meta;
    const id = String(meta?.conversation_id ?? '');
    const ackLocal = meta?.local_conversation_id;
    const localMatch = ackLocal === undefined ? true : ackLocal === this.localId;
    const reuseMatch = this.reused && id && id === this.conversationId;
    if (!localMatch && !reuseMatch) {
      throw new ProviderError('豆包确认的临时会话与本次请求不匹配。', 502, 'conversation_ownership_error');
    }
    if (!/^[1-9]\d*$/.test(id)) return;
    if (this.conversationId && this.conversationId !== id) {
      throw new ProviderError('豆包返回了多个临时会话标识。', 502, 'conversation_ownership_error');
    }
    this.conversationId = id;
  }

  getConversationId() {
    return this.conversationId;
  }

  handoff() {
    this.handedOff = true;
  }

  async finish() {
    if (this.finished) return;
    this.finished = true;
    if (this.handedOff || !this.conversationId) return;
    await this.session.deleteConversation(this.conversationId).catch(() => {});
  }
}

module.exports = { ConversationLease };
