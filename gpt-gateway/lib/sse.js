'use strict';

/**
 * SSE 工具：逐行解析、聚合。
 *
 * fork 自 pojia-gateway 的 lib/sse.js（MIT）。本插件的上游（begamob）帧形状
 * 与 OpenAI 差异较大，翻译在 lib/begamob.js 内完成；这里只保留行切分与
 * OpenAI chunk 聚合器（非流式请求用，支持 tool_calls 增量合并）。
 */

let seq = 0;

function newId(prefix) {
  seq += 1;
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix || 'chatcmpl'}-${Date.now().toString(36)}${seq.toString(36)}${rand}`;
}

/**
 * 按 SSE 规范切分数据块。
 *
 * 返回完整的行（以 \n 结尾）；残行留在 buffer 里等下一次。
 */
function createLineSplitter(onLine) {
  let buffer = '';
  return function feed(chunk) {
    buffer += chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx).replace(/\r$/, '');
      buffer = buffer.slice(idx + 1);
      onLine(line);
    }
  };
}

/** 解析 `data: xxx` 行，返回 payload 字符串；非 data 行返回 null。 */
function dataPayload(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed || trimmed.startsWith(':')) return null;
  if (!trimmed.startsWith('data:')) return null;
  return trimmed.slice(5).trim();
}

function errorFrame(code, message) {
  return JSON.stringify({
    error: {
      message: String(message || '上游错误'),
      type: 'upstream_error',
      code,
    },
  });
}

/**
 * 把翻译后的 OpenAI chunk 帧聚合成一个完整 completion。
 *
 * 客户端要非流式（stream:false）时用：上游只给流，本地拼成一段 JSON。
 */
function createAggregator(model) {
  const id = newId();
  const created = Math.floor(Date.now() / 1000);
  let content = '';
  let reasoning = '';
  let finishReason = 'stop';
  const toolCalls = [];

  function push(frames) {
    for (const raw of frames) {
      if (raw === '[DONE]') continue;
      const obj = safeJson(raw);
      if (!obj || !Array.isArray(obj.choices)) continue;
      for (const choice of obj.choices) {
        const delta = choice.delta || {};
        if (typeof delta.content === 'string') content += delta.content;
        if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = Number(tc.index || 0);
            if (!toolCalls[idx]) {
              toolCalls[idx] = {
                id: tc.id || newId('call'),
                type: 'function',
                function: { name: '', arguments: '' },
              };
            }
            const slot = toolCalls[idx];
            if (tc.id) slot.id = tc.id;
            if (tc.function) {
              if (tc.function.name) slot.function.name += tc.function.name;
              if (tc.function.arguments) slot.function.arguments += tc.function.arguments;
            }
          }
        }
        if (choice.finish_reason) finishReason = choice.finish_reason;
      }
    }
  }

  function result() {
    const message = { role: 'assistant', content };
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
        },
      ],
      usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
  }

  return { push, result, isEmpty: () => !content && !reasoning && toolCalls.filter(Boolean).length === 0 };
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

module.exports = {
  newId,
  createLineSplitter,
  dataPayload,
  createAggregator,
  errorFrame,
  safeJson,
};
