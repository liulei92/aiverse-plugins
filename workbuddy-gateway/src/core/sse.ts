let seq = 0;

export function newId(prefix = 'chatcmpl'): string {
  seq += 1;
  return `${prefix}-${Date.now().toString(36)}${seq.toString(36)}${Math.random().toString(36).slice(2, 10)}`;
}

export function createLineSplitter(onLine: (line: string) => void): (chunk: Buffer | string) => void {
  let buffer = '';
  return (chunk: Buffer | string) => {
    buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      onLine(line);
    }
  };
}

export function dataPayload(line: string): string | null {
  const trimmed = String(line || '').trim();
  if (!trimmed || trimmed.startsWith(':')) return null;
  if (!trimmed.startsWith('data:')) return null;
  return trimmed.slice(5).trim();
}

export function safeJson<T = unknown>(text: string): T | null {
  try {
    return JSON.parse(text) as T;
  } catch {
    return null;
  }
}

export function errorFrame(message: string, code?: unknown): string {
  return JSON.stringify({
    error: { message: String(message || '上游错误'), type: 'upstream_error', code: code === undefined ? null : code }
  });
}

export interface ChatStreamError {
  message: string;
  code?: unknown;
}

export function createChatStreamProcessor(model: string) {
  let sawDone = false;
  let sawFinish = false;
  let usage: Record<string, unknown> | null = null;
  let lastError: ChatStreamError | null = null;

  function feed(line: string): string[] {
    if (sawDone) return [];
    const payload = dataPayload(line);
    if (payload === null) return [];
    if (payload === '[DONE]') {
      sawDone = true;
      return ['[DONE]'];
    }
    const obj = safeJson<Record<string, unknown>>(payload);
    if (!obj || typeof obj !== 'object') return [];
    if (obj.error) {
      sawDone = true;
      const error = obj.error as Record<string, unknown>;
      const message = typeof error.message === 'string' ? error.message : '上游返回错误';
      lastError = { message, code: error.code };
      return [errorFrame(message, error.code), '[DONE]'];
    }
    if (obj.usage && typeof obj.usage === 'object') usage = obj.usage as Record<string, unknown>;
    const out = { ...obj };
    if (model) out.model = model;
    if (Array.isArray(out.choices)) {
      for (const choice of out.choices as Record<string, unknown>[]) {
        if (choice && choice.finish_reason) sawFinish = true;
      }
    }
    return [JSON.stringify(out)];
  }

  return {
    feed,
    sawDone: () => sawDone,
    sawFinishReason: () => sawFinish,
    usage: () => usage,
    error: () => lastError
  };
}

export function createChatAggregator(model: string) {
  const id = newId();
  const created = Math.floor(Date.now() / 1000);
  let content = '';
  let reasoning = '';
  let finishReason: string | null = null;
  let usage: Record<string, unknown> | null = null;
  let sawFinish = false;
  let sawDone = false;
  let errorInfo: ChatStreamError | null = null;
  const toolCalls: Record<string, unknown>[] = [];

  function push(frame: string): void {
    if (frame === '[DONE]') {
      sawDone = true;
      return;
    }
    const obj = safeJson<Record<string, unknown>>(frame);
    if (!obj) return;
    if (obj.usage && typeof obj.usage === 'object') usage = obj.usage as Record<string, unknown>;
    if (obj.error) {
      if (!errorInfo) {
        const error = obj.error as Record<string, unknown>;
        errorInfo = {
          message: typeof error.message === 'string' ? error.message : '上游返回错误',
          code: error.code
        };
      }
      return;
    }
    if (!Array.isArray(obj.choices)) return;
    for (const choice of obj.choices as Record<string, unknown>[]) {
      const delta = (choice?.delta ?? {}) as Record<string, unknown>;
      if (typeof delta.content === 'string') content += delta.content;
      if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls as Record<string, unknown>[]) {
          const index = Number(tc.index ?? 0);
          if (!toolCalls[index]) {
            toolCalls[index] = {
              id: typeof tc.id === 'string' ? tc.id : newId('call'),
              type: 'function',
              function: { name: '', arguments: '' }
            };
          }
          const slot = toolCalls[index] as { id: string; function: { name: string; arguments: string } };
          if (typeof tc.id === 'string' && tc.id) slot.id = tc.id;
          const fn = tc.function as Record<string, unknown> | undefined;
          if (fn) {
            if (typeof fn.name === 'string') slot.function.name += fn.name;
            if (typeof fn.arguments === 'string') slot.function.arguments += fn.arguments;
          }
        }
      }
      if (choice?.finish_reason) {
        finishReason = String(choice.finish_reason);
        sawFinish = true;
      }
    }
  }

  function isEmpty(): boolean {
    return !content && !reasoning && toolCalls.filter(Boolean).length === 0;
  }

  function complete(): boolean {
    return sawFinish || sawDone;
  }

  function result(): Record<string, unknown> {
    const message: Record<string, unknown> = { role: 'assistant', content };
    if (reasoning) message.reasoning_content = reasoning;
    const filled = toolCalls.filter(Boolean);
    if (filled.length > 0) message.tool_calls = filled;
    return {
      id,
      object: 'chat.completion',
      created,
      model,
      choices: [
        {
          index: 0,
          message,
          finish_reason: filled.length > 0 ? 'tool_calls' : finishReason,
          logprobs: null
        }
      ],
      usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
    };
  }

  return {
    push,
    result,
    isEmpty,
    complete,
    error: () => errorInfo,
    usage: () => usage
  };
}

export interface UsageNumbers {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheRead: number | null;
}

const num = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) ? value : null;

export function usageNumbers(usage: Record<string, unknown> | null | undefined): UsageNumbers {
  if (!usage || typeof usage !== 'object') return { inputTokens: null, outputTokens: null, cacheRead: null };
  const input = num(usage.prompt_tokens) ?? num(usage.input_tokens);
  const output = num(usage.completion_tokens) ?? num(usage.output_tokens);
  const details = usage.prompt_tokens_details;
  const fromDetails =
    details && typeof details === 'object'
      ? num((details as Record<string, unknown>).cached_tokens) ??
        num((details as Record<string, unknown>).cache_read_input_tokens)
      : null;
  const cacheRead =
    fromDetails ??
    num(usage.cache_read_input_tokens) ??
    num(usage.cache_read) ??
    num(usage.cached_tokens) ??
    null;
  return { inputTokens: input, outputTokens: output, cacheRead };
}

export function createAnthropicUsageTracker() {
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let cacheRead: number | null = null;
  let buffer = '';

  function feed(chunk: string): void {
    buffer += chunk;
    let index;
    while ((index = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, index).replace(/\r$/, '');
      buffer = buffer.slice(index + 1);
      const payload = dataPayload(line);
      if (!payload) continue;
      const obj = safeJson<Record<string, unknown>>(payload);
      if (!obj) continue;
      const message = obj.message as Record<string, unknown> | undefined;
      const usage = (message?.usage ?? obj.usage) as Record<string, unknown> | undefined;
      if (!usage || typeof usage !== 'object') continue;
      if (num(usage.input_tokens) !== null) inputTokens = num(usage.input_tokens);
      if (num(usage.output_tokens) !== null) outputTokens = num(usage.output_tokens);
      if (num(usage.cache_read_input_tokens) !== null) cacheRead = num(usage.cache_read_input_tokens);
    }
  }

  return {
    feed,
    numbers: (): UsageNumbers => ({ inputTokens, outputTokens, cacheRead })
  };
}
