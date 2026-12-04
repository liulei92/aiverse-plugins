'use strict';

/**
 * SSE 工具：逐行解析、翻译、聚合。
 *
 * DuMate 上游本身就是 OpenAI 形状，所以翻译只做三件事：
 *   1. 把 model 改回宿主请求的名字（上游路由会回自己的别名）
 *   2. 透传 usage（上游给就透传，不给不伪造）
 *   3. 统一 `[DONE]` 与流内 error 帧
 * 非流式请求由本文件聚合成完整 completion。
 */

let seq = 0;

function newId(prefix) {
  seq += 1;
  const rand = Math.random().toString(36).slice(2, 10);
  return `${prefix || 'chatcmpl'}-${Date.now().toString(36)}${seq.toString(36)}${rand}`;
}

/** 按 SSE 规范切行；残行留在 buffer 等下一次。 */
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

/** 解析 `data: xxx` 行；非 data 行返回 null。 */
function dataPayload(line) {
  const trimmed = String(line || '').trim();
  if (!trimmed || trimmed.startsWith(':')) return null;
  if (!trimmed.startsWith('data:')) return null;
  return trimmed.slice(5).trim();
}

function safeJson(text) {
  try {
    return JSON.parse(text);
  } catch (e) {
    return null;
  }
}

function errorFrame(message, code) {
  return JSON.stringify({
    error: { message: String(message || '上游错误'), type: 'upstream_error', code: code === undefined ? null : code },
  });
}

/** 把一行上游 SSE 翻成若干待发帧（不含 `data: ` 前缀）。 */
function createTranslator(opts) {
  const o = opts || {};
  const model = o.model || '';
  let sawDone = false;
  let sawFinishReason = false;
  let usage = null;
  let lastError = null;

  function translate(line) {
    // 已收到 [DONE] 后不再转发任何行（上游多发的尾巴不当内容）
    if (sawDone) return [];
    const payload = dataPayload(line);
    if (payload === null) return [];
    if (payload === '[DONE]') {
      sawDone = true;
      return ['[DONE]'];
    }
    const obj = safeJson(payload);
    if (!obj || typeof obj !== 'object') return [];
    if (obj.error) {
      sawDone = true;
      lastError = { message: (obj.error && obj.error.message) || '上游返回错误', code: obj.error && obj.error.code };
      const message = (obj.error && obj.error.message) || '上游返回错误';
      return [errorFrame(message, obj.error && obj.error.code), '[DONE]'];
    }
    if (obj.usage && typeof obj.usage === 'object') usage = obj.usage;
    const out = Object.assign({}, obj);
    if (model) out.model = model;
    if (Array.isArray(out.choices)) {
      for (const choice of out.choices) {
        if (choice && choice.finish_reason) sawFinishReason = true;
      }
    }
    return [JSON.stringify(out)];
  }

  return {
    translate,
    // 只有真正收到 [DONE] 才算结束；finish_reason 不等于流已结束（上游可能不发 [DONE]）
    sawDone: () => sawDone,
    sawFinishReason: () => sawFinishReason,
    usage: () => usage,
    error: () => lastError,
  };
}

/** 把翻译后的帧聚合成完整 completion（非流式客户端用）。 */
function createAggregator(model) {
  const id = newId();
  const created = Math.floor(Date.now() / 1000);
  let content = '';
  let reasoning = '';
  let finishReason = null;
  let usage = null;
  let sawFinish = false;
  let sawDone = false;
  let errorInfo = null;
  const toolCalls = [];

  function push(frames) {
    for (const raw of frames) {
      if (raw === '[DONE]') {
        sawDone = true;
        continue;
      }
      const obj = safeJson(raw);
      if (!obj) continue;
      if (obj.usage && typeof obj.usage === 'object') usage = obj.usage;
      if (obj.error) {
        if (!errorInfo) {
          errorInfo = {
            message: (obj.error && obj.error.message) || '上游返回错误',
            code: obj.error && obj.error.code,
          };
        }
        continue;
      }
      if (!Array.isArray(obj.choices)) continue;
      for (const choice of obj.choices) {
        const delta = (choice && choice.delta) || {};
        if (typeof delta.content === 'string') content += delta.content;
        if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
        if (Array.isArray(delta.tool_calls)) {
          for (const tc of delta.tool_calls) {
            const idx = Number(tc.index || 0);
            if (!toolCalls[idx]) {
              toolCalls[idx] = { id: tc.id || newId('call'), type: 'function', function: { name: '', arguments: '' } };
            }
            const slot = toolCalls[idx];
            if (tc.id) slot.id = tc.id;
            if (tc.function) {
              if (tc.function.name) slot.function.name += tc.function.name;
              if (tc.function.arguments) slot.function.arguments += tc.function.arguments;
            }
          }
        }
        if (choice && choice.finish_reason) {
          finishReason = choice.finish_reason;
          sawFinish = true;
        }
      }
    }
  }

  function isEmpty() {
    return !content && !reasoning && toolCalls.filter(Boolean).length === 0;
  }

  /** 流是否正常收尾（见过 finish_reason 或 [DONE]）；两者都没有说明被截断。 */
  function complete() {
    return sawFinish || sawDone;
  }

  function error() {
    return errorInfo;
  }

  function usageOf() {
    return usage;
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
          logprobs: null,
        },
      ],
      usage: usage || { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    };
  }

  return { push, result, isEmpty, complete, error, usage: usageOf };
}

module.exports = {
  newId,
  createLineSplitter,
  dataPayload,
  createTranslator,
  createAggregator,
  errorFrame,
  safeJson,
};