'use strict';
const { randomUUID } = require('node:crypto');

function contentText(content) {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => {
      if (typeof part === 'string') return part;
      if (part?.type === 'input_text' || part?.type === 'output_text' || part?.type === 'text') return part.text ?? '';
      return '';
    })
    .join('');
}

function responsesToChat(body) {
  const messages = [];
  if (typeof body.instructions === 'string' && body.instructions) {
    messages.push({ role: 'system', content: body.instructions });
  }
  const input = body.input;
  if (typeof input === 'string') {
    messages.push({ role: 'user', content: input });
  } else if (Array.isArray(input)) {
    for (const item of input) {
      if (!item || typeof item !== 'object') continue;
      const type = item.type ?? (item.role ? 'message' : undefined);
      if (type === 'function_call') {
        const call = {
          id: item.call_id || item.id || `call_${randomUUID().replace(/-/g, '')}`,
          type: 'function',
          function: {
            name: item.name ?? '',
            arguments: typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments ?? {}),
          },
        };
        const last = messages[messages.length - 1];
        if (last?.role === 'assistant') {
          last.tool_calls = [...(last.tool_calls ?? []), call];
        } else {
          messages.push({ role: 'assistant', content: null, tool_calls: [call] });
        }
        continue;
      }
      if (type === 'function_call_output') {
        messages.push({ role: 'tool', tool_call_id: item.call_id ?? item.id ?? '', content: contentText(item.output) });
        continue;
      }
      const role = item.role === 'developer' ? 'system' : (item.role || 'user');
      messages.push({ role, content: contentText(item.content) });
    }
  }
  const chat = { ...body, messages };
  delete chat.input;
  delete chat.instructions;
  if (body.max_output_tokens !== undefined && chat.max_tokens === undefined) {
    chat.max_tokens = body.max_output_tokens;
    delete chat.max_output_tokens;
  }
  if (Array.isArray(body.tools)) {
    chat.tools = body.tools
      .filter((tool) => tool && (tool.type === 'function' || tool.name))
      .map((tool) => (tool.function ? tool : { type: 'function', function: { name: tool.name, description: tool.description, parameters: tool.parameters } }));
  }
  return chat;
}

function messageToOutput(message) {
  const items = [];
  const text = typeof message?.content === 'string' ? message.content : '';
  if (text) {
    items.push({
      type: 'message',
      id: `msg_${randomUUID().replace(/-/g, '')}`,
      status: 'completed',
      role: 'assistant',
      content: [{ type: 'output_text', text, annotations: [] }],
    });
  }
  for (const call of message?.tool_calls ?? []) {
    items.push({
      type: 'function_call',
      id: `fc_${randomUUID().replace(/-/g, '')}`,
      call_id: call.id,
      name: call.function?.name ?? '',
      arguments: call.function?.arguments ?? '{}',
      status: 'completed',
    });
  }
  return items;
}

function responsesUsage(chatUsage = {}) {
  const usage = {
    input_tokens: chatUsage.prompt_tokens ?? 0,
    output_tokens: chatUsage.completion_tokens ?? 0,
    total_tokens: chatUsage.total_tokens ?? 0,
  };
  if (chatUsage.prompt_tokens_details) usage.input_tokens_details = chatUsage.prompt_tokens_details;
  return usage;
}

function chatToResponses(completion, model) {
  const message = completion?.choices?.[0]?.message ?? {};
  const usage = completion?.usage ?? {};
  return {
    id: `resp_${randomUUID().replace(/-/g, '')}`,
    object: 'response',
    created_at: completion?.created ?? Math.floor(Date.now() / 1000),
    status: 'completed',
    model: completion?.model ?? model,
    output: messageToOutput(message),
    usage: {
      input_tokens: usage.prompt_tokens ?? 0,
      output_tokens: usage.completion_tokens ?? 0,
      total_tokens: usage.total_tokens ?? 0,
    },
  };
}

function createResponsesStreamAdapter(meta, { buffered = false, onEvent } = {}) {
  const responseId = `resp_${randomUUID().replace(/-/g, '')}`;
  const itemId = `msg_${randomUUID().replace(/-/g, '')}`;
  let created = false;
  let finished = false;
  let text = '';
  let chatUsage = null;
  let toolCalls = [];

  const send = (event, data) => { if (onEvent) onEvent(event, data); };
  const ensureStart = () => {
    if (created) return;
    created = true;
    send('response.created', {
      type: 'response.created',
      response: { id: responseId, object: 'response', created_at: meta.created, status: 'in_progress', model: meta.model, output: [] },
    });
  };

  function finalize(finishReason) {
    if (finished) return;
    finished = true;
    ensureStart();
    const output = [];
    if (toolCalls.length) {
      for (let index = 0; index < toolCalls.length; index++) {
        const call = toolCalls[index];
        const callId = call.id || `call_${randomUUID().replace(/-/g, '')}`;
        const item = {
          type: 'function_call',
          id: `fc_${randomUUID().replace(/-/g, '')}`,
          call_id: callId,
          name: call.function?.name ?? call.name ?? '',
          arguments: call.function?.arguments ?? call.arguments ?? '{}',
          status: 'completed',
        };
        send('response.output_item.added', {
          type: 'response.output_item.added',
          output_index: index,
          item: { ...item, status: 'in_progress', arguments: '' },
        });
        send('response.function_call_arguments.delta', {
          type: 'response.function_call_arguments.delta',
          item_id: item.id,
          output_index: index,
          delta: item.arguments,
        });
        send('response.function_call_arguments.done', {
          type: 'response.function_call_arguments.done',
          item_id: item.id,
          output_index: index,
          arguments: item.arguments,
        });
        send('response.output_item.done', { type: 'response.output_item.done', output_index: index, item });
        output.push(item);
      }
      if (text) {
        const message = { type: 'message', id: itemId, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] };
        send('response.content_part.done', {
          type: 'response.content_part.done',
          item_id: itemId, output_index: 0, content_index: 0,
          part: { type: 'output_text', text, annotations: [] },
        });
        send('response.output_item.done', { type: 'response.output_item.done', output_index: toolCalls.length, item: message });
        output.push(message);
      }
    } else {
      send('response.output_item.added', {
        type: 'response.output_item.added',
        output_index: 0,
        item: { type: 'message', id: itemId, status: 'in_progress', role: 'assistant', content: [] },
      });
      send('response.content_part.added', {
        type: 'response.content_part.added',
        item_id: itemId, output_index: 0, content_index: 0,
        part: { type: 'output_text', text: '', annotations: [] },
      });
      if (buffered && text) {
        send('response.output_text.delta', {
          type: 'response.output_text.delta',
          item_id: itemId, output_index: 0, content_index: 0, delta: text,
        });
      }
      send('response.output_text.done', {
        type: 'response.output_text.done',
        item_id: itemId, output_index: 0, content_index: 0, text,
      });
      send('response.content_part.done', {
        type: 'response.content_part.done',
        item_id: itemId, output_index: 0, content_index: 0,
        part: { type: 'output_text', text, annotations: [] },
      });
      const message = { type: 'message', id: itemId, status: 'completed', role: 'assistant', content: [{ type: 'output_text', text, annotations: [] }] };
      send('response.output_item.done', { type: 'response.output_item.done', output_index: 0, item: message });
      output.push(message);
    }
    send('response.completed', {
      type: 'response.completed',
      response: {
        id: responseId, object: 'response', created_at: meta.created, status: 'completed', model: meta.model,
        output,
        usage: responsesUsage(chatUsage || {}),
      },
    });
  }

  function onChunk(chunk) {
    if (finished) return;
    ensureStart();
    if (chunk.usage) chatUsage = chunk.usage;
    const choice = chunk.choices && chunk.choices[0];
    const delta = choice?.delta || {};
    const finish = choice?.finish_reason;
    if (delta.tool_calls) toolCalls = delta.tool_calls.map((call) => ({ ...call }));
    if (delta.content) {
      text += delta.content;
      if (!buffered && !delta.tool_calls) {
        send('response.output_text.delta', {
          type: 'response.output_text.delta',
          item_id: itemId, output_index: 0, content_index: 0, delta: delta.content,
        });
      }
    }
    if (finish) finalize(finish);
  }

  function fail(error) {
    if (finished) return;
    finished = true;
    ensureStart();
    const detail = { code: error?.code ?? 'upstream_error', message: error?.message ?? '豆包返回错误' };
    if (error?.code === 'quota_exhausted') {
      detail.status = error.status ?? 429;
      if (error.resets_at) detail.resets_at = error.resets_at;
    }
    send('response.failed', {
      type: 'response.failed',
      response: {
        id: responseId, object: 'response', created_at: meta.created, status: 'failed', model: meta.model, output: [],
        error: detail,
      },
    });
  }

  return { onChunk, finalize, fail, isFinished: () => finished };
}

module.exports = {
  responsesToChat,
  chatToResponses,
  createResponsesStreamAdapter,
  responsesUsage,
  _internal: { contentText, messageToOutput },
};
