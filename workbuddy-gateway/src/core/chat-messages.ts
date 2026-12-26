import { dataPayload, errorFrame, newId, safeJson, type ChatStreamError, type UsageNumbers } from './sse';

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function textOf(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const part of content) {
    if (typeof part === 'string') {
      parts.push(part);
      continue;
    }
    if (!isRecord(part)) continue;
    const type = str(part.type);
    if (type && type !== 'text' && type !== 'input_text' && type !== 'output_text') continue;
    if (typeof part.text === 'string') parts.push(part.text);
  }
  return parts.join('\n');
}

function imageBlock(url: string): Record<string, unknown> | null {
  const dataUrl = /^data:([^;,]+);base64,(.*)$/i.exec(url);
  if (dataUrl) {
    return {
      type: 'image',
      source: { type: 'base64', media_type: dataUrl[1], data: dataUrl[2] }
    };
  }
  if (/^https?:\/\//i.test(url)) {
    return { type: 'image', source: { type: 'url', url } };
  }
  return null;
}

function userBlocks(content: unknown): Record<string, unknown>[] {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  if (!Array.isArray(content)) return [{ type: 'text', text: '' }];
  const blocks: Record<string, unknown>[] = [];
  for (const part of content) {
    if (typeof part === 'string') {
      blocks.push({ type: 'text', text: part });
      continue;
    }
    if (!isRecord(part)) continue;
    const type = str(part.type);
    if (type === 'text' || type === 'input_text' || !type) {
      if (typeof part.text === 'string') blocks.push({ type: 'text', text: part.text });
      continue;
    }
    if (type === 'image_url') {
      const raw = part.image_url;
      const url = typeof raw === 'string' ? raw : isRecord(raw) ? str(raw.url) : '';
      const image = url ? imageBlock(url) : null;
      if (image) blocks.push(image);
      continue;
    }
  }
  return blocks.length ? blocks : [{ type: 'text', text: '' }];
}

function assistantBlocks(message: Record<string, unknown>): Record<string, unknown>[] {
  const blocks: Record<string, unknown>[] = [];
  const text = textOf(message.content);
  if (text) blocks.push({ type: 'text', text });
  const calls = Array.isArray(message.tool_calls) ? message.tool_calls : [];
  for (const call of calls) {
    if (!isRecord(call)) continue;
    const fn = isRecord(call.function) ? call.function : {};
    const name = str(fn.name);
    if (!name) continue;
    let input: Record<string, unknown> = {};
    if (typeof fn.arguments === 'string' && fn.arguments.trim()) {
      const parsed = safeJson<unknown>(fn.arguments);
      if (isRecord(parsed)) input = parsed;
    } else if (isRecord(fn.arguments)) {
      input = fn.arguments;
    }
    blocks.push({
      type: 'tool_use',
      id: str(call.id) || newId('call'),
      name,
      input
    });
  }
  if (!blocks.length) blocks.push({ type: 'text', text: '' });
  return blocks;
}

function maxTokensOf(payload: Record<string, unknown>): number {
  const raw = payload.max_tokens ?? payload.max_completion_tokens;
  const value = Number(raw);
  if (Number.isFinite(value) && value >= 1) return Math.min(1_000_000, Math.floor(value));
  return 4096;
}

function convertTools(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value)) return [];
  const out: Record<string, unknown>[] = [];
  for (const item of value) {
    if (!isRecord(item)) continue;
    if (typeof item.name === 'string' && isRecord(item.input_schema)) {
      out.push({
        name: item.name,
        ...(typeof item.description === 'string' ? { description: item.description } : {}),
        input_schema: item.input_schema
      });
      continue;
    }
    const fn = isRecord(item.function) ? item.function : null;
    if (!fn || typeof fn.name !== 'string' || !fn.name) continue;
    out.push({
      name: fn.name,
      ...(typeof fn.description === 'string' ? { description: fn.description } : {}),
      input_schema: isRecord(fn.parameters) ? fn.parameters : { type: 'object', properties: {} }
    });
  }
  return out;
}

function convertToolChoice(value: unknown): Record<string, unknown> | null {
  if (value === 'auto') return { type: 'auto' };
  if (value === 'required') return { type: 'any' };
  if (isRecord(value)) {
    const fn = isRecord(value.function) ? value.function : value;
    const name = str(fn.name);
    if (name) return { type: 'tool', name };
  }
  return null;
}

export function buildMessagesBodyFromChat(payload: Record<string, unknown>, upstreamModel: string): string {
  const input = Array.isArray(payload.messages) ? payload.messages : [];
  const systemParts: string[] = [];
  const converted: Array<{ role: 'user' | 'assistant'; content: Record<string, unknown>[] }> = [];
  const push = (role: 'user' | 'assistant', blocks: Record<string, unknown>[]): void => {
    if (!blocks.length) return;
    const last = converted[converted.length - 1];
    if (last && last.role === role) last.content.push(...blocks);
    else converted.push({ role, content: [...blocks] });
  };
  for (const item of input) {
    if (!isRecord(item)) continue;
    const role = str(item.role);
    if (role === 'system' || role === 'developer') {
      const text = textOf(item.content);
      if (text) systemParts.push(text);
      continue;
    }
    if (role === 'user') {
      push('user', userBlocks(item.content));
      continue;
    }
    if (role === 'assistant') {
      push('assistant', assistantBlocks(item));
      continue;
    }
    if (role === 'tool') {
      const toolId = str(item.tool_call_id);
      push('user', [
        {
          type: 'tool_result',
          tool_use_id: toolId,
          content: textOf(item.content)
        }
      ]);
    }
  }
  if (!converted.length) converted.push({ role: 'user', content: [{ type: 'text', text: '' }] });
  const body: Record<string, unknown> = {
    model: upstreamModel,
    max_tokens: maxTokensOf(payload),
    stream: true,
    messages: converted
  };
  if (systemParts.length) body.system = systemParts.join('\n\n');
  if (typeof payload.temperature === 'number') body.temperature = payload.temperature;
  if (typeof payload.top_p === 'number') body.top_p = payload.top_p;
  const toolChoiceOff = payload.tool_choice === 'none';
  const tools = toolChoiceOff ? [] : convertTools(payload.tools);
  if (tools.length) {
    body.tools = tools;
    const choice = convertToolChoice(payload.tool_choice);
    if (choice) body.tool_choice = choice;
  }
  return JSON.stringify(body);
}

function finishReasonOf(stopReason: string, hasToolCalls: boolean): string {
  if (stopReason === 'tool_use') return 'tool_calls';
  if (stopReason === 'max_tokens') return 'length';
  if (stopReason === 'end_turn' || stopReason === 'stop_sequence' || stopReason === 'refusal') return 'stop';
  return hasToolCalls ? 'tool_calls' : 'stop';
}

export interface MessagesToChatTranslator {
  feedLine: (line: string) => string[];
  finished: () => boolean;
  error: () => ChatStreamError | null;
  numbers: () => UsageNumbers;
  framesFromMessage: (message: Record<string, unknown>) => string[];
}

export function createMessagesToChatTranslator(model: string): MessagesToChatTranslator {
  const id = newId();
  const created = Math.floor(Date.now() / 1000);
  let started = false;
  let finished = false;
  let finishReason: string | null = null;
  let lastError: ChatStreamError | null = null;
  let inputTokens: number | null = null;
  let outputTokens: number | null = null;
  let cacheRead: number | null = null;
  const toolIndexByBlock = new Map<number, number>();
  let nextToolIndex = 0;

  function usageObject(): Record<string, unknown> | null {
    if (inputTokens === null && outputTokens === null && cacheRead === null) return null;
    const prompt = inputTokens ?? 0;
    const completion = outputTokens ?? 0;
    const cached = cacheRead ?? 0;
    return {
      prompt_tokens: prompt,
      completion_tokens: completion,
      total_tokens: prompt + completion,
      ...(cached > 0 ? { prompt_tokens_details: { cached_tokens: cached } } : {})
    };
  }

  function chunk(
    delta: Record<string, unknown>,
    finish: string | null = null,
    usage?: Record<string, unknown> | null
  ): string {
    return JSON.stringify({
      id,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: finish }],
      ...(usage ? { usage } : {})
    });
  }

  function roleFrame(): string[] {
    if (started) return [];
    started = true;
    return [chunk({ role: 'assistant', content: '' })];
  }

  function finishFrames(): string[] {
    if (finished) return [];
    finished = true;
    const reason = finishReason ?? (nextToolIndex > 0 ? 'tool_calls' : 'stop');
    return [chunk({}, reason, usageObject()), '[DONE]'];
  }

  function feedLine(line: string): string[] {
    const payload = dataPayload(line);
    if (!payload) return [];
    const event = safeJson<Record<string, unknown>>(payload);
    if (!event) return [];
    const type = str(event.type);
    if (type === 'message_start') {
      const message = isRecord(event.message) ? event.message : {};
      const usage = isRecord(message.usage) ? message.usage : null;
      if (usage) {
        inputTokens = num(usage.input_tokens) ?? inputTokens;
        cacheRead = num(usage.cache_read_input_tokens) ?? cacheRead;
        outputTokens = num(usage.output_tokens) ?? outputTokens;
      }
      return roleFrame();
    }
    if (type === 'content_block_start') {
      const index = Number(event.index ?? 0);
      const block = isRecord(event.content_block) ? event.content_block : {};
      const blockType = str(block.type);
      const frames = roleFrame();
      if (blockType === 'tool_use') {
        const toolIndex = nextToolIndex;
        nextToolIndex += 1;
        toolIndexByBlock.set(index, toolIndex);
        frames.push(
          chunk({
            tool_calls: [
              {
                index: toolIndex,
                id: str(block.id) || newId('call'),
                type: 'function',
                function: { name: str(block.name), arguments: '' }
              }
            ]
          })
        );
      }
      return frames;
    }
    if (type === 'content_block_delta') {
      const index = Number(event.index ?? 0);
      const delta = isRecord(event.delta) ? event.delta : {};
      const deltaType = str(delta.type);
      const frames = roleFrame();
      if (deltaType === 'text_delta') {
        const text = str(delta.text);
        if (text) frames.push(chunk({ content: text }));
      } else if (deltaType === 'input_json_delta') {
        const partial = str(delta.partial_json);
        if (partial) {
          frames.push(
            chunk({
              tool_calls: [{ index: toolIndexByBlock.get(index) ?? 0, function: { arguments: partial } }]
            })
          );
        }
      } else if (deltaType === 'thinking_delta') {
        const thinking = str(delta.thinking);
        if (thinking) frames.push(chunk({ reasoning_content: thinking }));
      }
      return frames;
    }
    if (type === 'message_delta') {
      const delta = isRecord(event.delta) ? event.delta : {};
      if (typeof delta.stop_reason === 'string') {
        finishReason = finishReasonOf(delta.stop_reason, nextToolIndex > 0);
      }
      const usage = isRecord(event.usage) ? event.usage : null;
      if (usage) {
        outputTokens = num(usage.output_tokens) ?? outputTokens;
        inputTokens = num(usage.input_tokens) ?? inputTokens;
        cacheRead = num(usage.cache_read_input_tokens) ?? cacheRead;
      }
      return [];
    }
    if (type === 'message_stop') return finishFrames();
    if (type === 'error') {
      const err = isRecord(event.error) ? event.error : {};
      const message = str(err.message) || '上游返回错误';
      lastError = { message, code: err.type };
      finished = true;
      return [errorFrame(message, lastError.code), '[DONE]'];
    }
    return [];
  }

  function framesFromMessage(message: Record<string, unknown>): string[] {
    const frames: string[] = [];
    const usage = isRecord(message.usage) ? message.usage : null;
    if (usage) {
      inputTokens = num(usage.input_tokens) ?? inputTokens;
      outputTokens = num(usage.output_tokens) ?? outputTokens;
      cacheRead = num(usage.cache_read_input_tokens) ?? cacheRead;
    }
    frames.push(...roleFrame());
    const content = Array.isArray(message.content) ? message.content : [];
    let toolIndex = 0;
    for (const block of content) {
      if (!isRecord(block)) continue;
      const type = str(block.type);
      if (type === 'text') {
        const text = str(block.text);
        if (text) frames.push(chunk({ content: text }));
      } else if (type === 'thinking') {
        const thinking = str(block.thinking);
        if (thinking) frames.push(chunk({ reasoning_content: thinking }));
      } else if (type === 'tool_use') {
        frames.push(
          chunk({
            tool_calls: [
              {
                index: toolIndex,
                id: str(block.id) || newId('call'),
                type: 'function',
                function: { name: str(block.name), arguments: JSON.stringify(isRecord(block.input) ? block.input : {}) }
              }
            ]
          })
        );
        toolIndex += 1;
      }
    }
    if (typeof message.stop_reason === 'string') {
      finishReason = finishReasonOf(message.stop_reason, toolIndex > 0);
    } else if (toolIndex > 0) {
      finishReason = 'tool_calls';
    }
    if (!finished) {
      finished = true;
      frames.push(chunk({}, finishReason ?? 'stop', usageObject()));
      frames.push('[DONE]');
    }
    return frames;
  }

  return {
    feedLine,
    finished: () => finished,
    error: () => lastError,
    numbers: () => ({ inputTokens, outputTokens, cacheRead }),
    framesFromMessage
  };
}

export function anthropicMessageToChatCompletion(
  message: Record<string, unknown>,
  model: string
): Record<string, unknown> {
  const translator = createMessagesToChatTranslator(model);
  const frames = translator.framesFromMessage(message);
  let id = newId();
  let created = Math.floor(Date.now() / 1000);
  let content = '';
  let reasoning = '';
  let finishReason = 'stop';
  const toolCalls: Array<Record<string, unknown>> = [];
  let usage: Record<string, unknown> | undefined;
  for (const frame of frames) {
    if (frame === '[DONE]') continue;
    const obj = safeJson<Record<string, unknown>>(frame);
    if (!obj) continue;
    if (typeof obj.id === 'string') id = obj.id;
    if (typeof obj.created === 'number') created = obj.created;
    if (isRecord(obj.usage)) usage = obj.usage;
    if (!Array.isArray(obj.choices)) continue;
    for (const choice of obj.choices) {
      if (!isRecord(choice)) continue;
      const delta = isRecord(choice.delta) ? choice.delta : {};
      if (typeof delta.content === 'string') content += delta.content;
      if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
      if (Array.isArray(delta.tool_calls)) {
        for (const tc of delta.tool_calls) {
          if (!isRecord(tc)) continue;
          const index = Number(tc.index ?? 0);
          if (!toolCalls[index]) {
            toolCalls[index] = {
              id: str(tc.id) || newId('call'),
              type: 'function',
              function: { name: '', arguments: '' }
            };
          }
          const slot = toolCalls[index] as { id: string; function: { name: string; arguments: string } };
          const fn = isRecord(tc.function) ? tc.function : {};
          if (typeof fn.name === 'string') slot.function.name += fn.name;
          if (typeof fn.arguments === 'string') slot.function.arguments += fn.arguments;
        }
      }
      if (typeof choice.finish_reason === 'string' && choice.finish_reason) finishReason = choice.finish_reason;
    }
  }
  const messageOut: Record<string, unknown> = { role: 'assistant', content };
  if (reasoning) messageOut.reasoning_content = reasoning;
  const filled = toolCalls.filter(Boolean);
  if (filled.length) messageOut.tool_calls = filled;
  return {
    id,
    object: 'chat.completion',
    created,
    model,
    choices: [
      {
        index: 0,
        message: messageOut,
        finish_reason: filled.length ? 'tool_calls' : finishReason,
        logprobs: null
      }
    ],
    usage: usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 }
  };
}
