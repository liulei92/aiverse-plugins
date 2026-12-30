import { createHash, randomBytes } from 'node:crypto';
import type { SignIn } from './workbuddy';

const SMALL_BUDGET = 1024;
const DEFAULT_SYSTEM = 'You are a helpful assistant.';

function namesEffort(body: Record<string, unknown>): boolean {
  if (body.reasoning_effort !== undefined) return true;
  const reasoning = body.reasoning;
  return !!reasoning && typeof reasoning === 'object' && (reasoning as Record<string, unknown>).effort !== undefined;
}

export function prepareChatRequest(
  payload: Record<string, unknown>,
  upstreamModel: string,
  defaultEffort?: string
): string {
  const body: Record<string, unknown> = { ...payload, model: upstreamModel, stream: true };
  // WorkBuddy 要求 chat 首条消息是 system（11128 "first message is not system prompt"，
  // 两个区域都一样）：developer 当作 system，缺 system 首条时补默认 system，与上游 magpie
  // 的 systemOn 一致。不动 payload 原件（会话 ID 等依赖它），/v1/messages 直透不补。
  if (Array.isArray(body.messages) && body.messages.length) {
    const messages = body.messages.map((message) => {
      if (message && typeof message === 'object' && (message as Record<string, unknown>).role === 'developer') {
        return { ...(message as Record<string, unknown>), role: 'system' };
      }
      return message;
    });
    if ((messages[0] as Record<string, unknown> | undefined)?.role !== 'system') {
      messages.unshift({ role: 'system', content: DEFAULT_SYSTEM });
    }
    body.messages = messages;
  }
  if (body.max_completion_tokens !== undefined && body.max_tokens === undefined) {
    body.max_tokens = body.max_completion_tokens;
  }
  delete body.max_completion_tokens;
  if (defaultEffort && !namesEffort(body)) {
    const limit = body.max_tokens;
    const small = typeof limit === 'number' && limit > 0 && limit <= SMALL_BUDGET;
    if (!small) body.reasoning_effort = defaultEffort;
  }
  return JSON.stringify(body);
}

export function isCustomModel(model: string): boolean {
  return /^custom(-local)?:/.test(String(model ?? ''));
}

function headerString(headers: Record<string, string | string[] | undefined>, name: string): string {
  const value = headers[name];
  if (Array.isArray(value)) return String(value[0] ?? '');
  return typeof value === 'string' ? value : '';
}

export function conversationIdFrom(
  headers: Record<string, string | string[] | undefined>,
  payload: Record<string, unknown>
): string {
  const session = headerString(headers, 'x-aicode-session-id').trim();
  if (session) return `session:${session.slice(0, 128)}`;
  const user = typeof payload.user === 'string' ? payload.user.trim() : '';
  if (user) return 'user:' + createHash('sha256').update(user).digest('hex').slice(0, 16);
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  const firstUser = messages.find(
    (message) => message && typeof message === 'object' && (message as Record<string, unknown>).role === 'user'
  ) as Record<string, unknown> | undefined;
  if (firstUser) return 'msg:' + createHash('sha256').update(JSON.stringify(firstUser)).digest('hex').slice(0, 16);
  return '';
}

function scopeOf(account: SignIn): string {
  const keyPart =
    account.source === 'key'
      ? createHash('sha256').update(account.key ?? '').digest('hex').slice(0, 8)
      : '';
  return `${account.uid ?? ''}|${account.enterpriseId ?? ''}|${keyPart}`;
}

function lastUserSignature(payload: Record<string, unknown>): string {
  const messages = Array.isArray(payload.messages) ? payload.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index] as Record<string, unknown> | null;
    if (message && message.role === 'user') {
      return createHash('sha256').update(JSON.stringify(message.content ?? message)).digest('hex').slice(0, 16);
    }
  }
  return '';
}

export function conversationHeaders(
  account: SignIn,
  conversationId: string,
  payload: Record<string, unknown>
): Record<string, string> {
  const messageId = randomBytes(16).toString('hex');
  const headers: Record<string, string> = {
    'X-Conversation-Message-ID': messageId,
    'X-Request-ID': messageId
  };
  if (conversationId) {
    const scope = scopeOf(account);
    headers['X-Conversation-ID'] = createHash('sha256')
      .update(`conversation|${scope}|${conversationId}`)
      .digest('hex')
      .slice(0, 32);
    headers['X-Conversation-Request-ID'] = createHash('sha256')
      .update(`turn|${scope}|${conversationId}|${lastUserSignature(payload)}`)
      .digest('hex')
      .slice(0, 32);
  } else {
    headers['X-Conversation-Request-ID'] = randomBytes(16).toString('hex');
  }
  return headers;
}
