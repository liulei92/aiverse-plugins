'use strict';
const chat = require('./chat');
const { responsesToChat, chatToResponses, createResponsesStreamAdapter } = require('./responses');

async function complete(body, options = {}) {
  const input = body && typeof body === 'object' && !Array.isArray(body) ? body : {};
  const chatBody = responsesToChat(input);
  const requested = String(chatBody.model || '').trim();
  if (chatBody.stream !== true) {
    const result = await chat.complete({ ...chatBody, stream: false }, options);
    return { payload: chatToResponses(result.payload, requested), account: result.account };
  }
  const meta = { created: Math.floor(Date.now() / 1000), model: requested };
  const adapter = createResponsesStreamAdapter(meta, {
    onEvent: (event, data) => { if (options.onEvent) options.onEvent(event, data); },
  });
  let started = false;
  const start = () => {
    if (started) return;
    started = true;
    if (options.onStart) options.onStart();
  };
  const result = await chat.complete({ ...chatBody, stream: true }, {
    fetcher: options.fetcher,
    signal: options.signal,
    onStart: start,
    onChunk: (chunk) => { start(); adapter.onChunk(chunk); },
    onEnd: () => {
      start();
      adapter.finalize('stop');
      if (options.onEnd) options.onEnd();
    },
    onError: (error) => {
      start();
      adapter.fail(error);
      if (options.onEnd) options.onEnd();
    },
  });
  return {
    streamed: true,
    account: result.account,
    status: result.streamError ? (result.streamError.status || 502) : 200,
    streamError: result.streamError,
    usage: result.usage,
  };
}

module.exports = { complete };
