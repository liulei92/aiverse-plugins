'use strict';
const crypto = require('crypto');
const config = require('./config');
const models = require('./models');
const accounts = require('./accounts');
const modelState = require('./model-catalog');
const { DoubaoSession } = require('./doubao-work');
const { prepareRequest, upstreamBody, decodeReply } = require('./protocol');
const { readDoubao } = require('./stream');
const { ConversationRegistry, conversationKey } = require('./context');
const { ConversationLease } = require('./lease');
const { loadImage, uploadImage } = require('./image-upload');
const { ProviderError, quotaWallError } = require('./errors');
const { probeQuotaWall } = require('./quota-wall');
const accountLock = require('./account-lock');
const accountPool = require('./account-pool');

function uidSuffix(uid) {
  return String(uid || '').slice(-4);
}

function minRequestGapMs() {
  const raw = Number(process.env.DOUBAO_MIN_GAP_MS);
  return Number.isFinite(raw) && raw >= 0 ? raw : 3000;
}

async function probeChallenge(account, fetcher) {
  try {
    const session = new DoubaoSession(account.cookies, { fetcher });
    await session.json('/alice/user/launch', {});
    return true;
  } catch {
    return false;
  }
}

function usableAccounts(model) {
  return accountPool.ordered(model);
}

function normalizeChatError(error) {
  if (error instanceof ProviderError) return error;
  if (error && (error.code === 'UPSTREAM_TIMEOUT' || error.code === 'UPSTREAM_CONNECT_TIMEOUT')) {
    return new ProviderError('等待豆包首帧超时。', 504, 'upstream_timeout');
  }
  if (error && (error.name === 'AbortError' || error.code === 'ABORTED')) {
    return new ProviderError('请求已取消。', 499, 'client_closed_request');
  }
  if (error && error.status === 401) {
    return new ProviderError(error.message || '豆包登录态已失效，请重新登录账号', 401, 'authentication_error', { signIn: 'expired' });
  }
  if (error && error.status === 429) {
    return new ProviderError(error.message || '豆包侧限流，稍后再试', 429, 'rate_limit_exceeded');
  }
  if (error && error.status === 403) {
    return new ProviderError(error.message || '豆包要求人工验证，请到网页过验证后再试', 403, 'captcha_required');
  }
  return new ProviderError(String(error?.message || error || '豆包请求失败'), 502, 'upstream_error');
}

async function resolveCatalog(requested) {
  const current = models.mergeCatalogs(modelState.current().catalog, models.BASELINE);
  const id = String(requested || '').trim();
  if (current.has(id) || current.has(id.replace(/^doubao-/, ''))) return current;
  const view = await modelState.refresh();
  return models.mergeCatalogs(view.catalog, models.BASELINE);
}

function selectChatModel(catalog, prepared) {
  const id = String(prepared.request.model || '').trim();
  if (!id) throw new ProviderError('请求缺少 model。', 400, 'invalid_request');
  const model = catalog.get(id) || catalog.get(id.replace(/^doubao-/, ''));
  if (!model) {
    if (models.resolveDrawModel(id)) {
      throw new ProviderError(`模型 ${id} 是绘画模型，请使用 POST /v1/images/generations。`, 400, 'invalid_request_error');
    }
    throw new ProviderError(`当前账号没有模型 ${id}，请重新获取模型列表。`, 404, 'unknown_model');
  }
  const requestedEffort = prepared.request.reasoning_effort ?? model.defaultEffort;
  if (requestedEffort && !(requestedEffort in model.levels)) {
    throw new ProviderError(
      `模型 ${model.name} 不支持推理强度 ${requestedEffort}（可选：${Object.keys(model.levels).join(' / ')}）。`,
      400, 'invalid_reasoning_effort',
    );
  }
  const level = requestedEffort && model.levels[requestedEffort] !== undefined
    ? model.levels[requestedEffort]
    : (model.defaultEffort && model.levels[model.defaultEffort] !== undefined ? model.levels[model.defaultEffort] : 8);
  return { ...model, effort: requestedEffort, level };
}

function estimateTokens(text) {
  if (!text) return 0;
  let cjk = 0;
  for (const ch of text) {
    const code = ch.codePointAt(0);
    if ((code >= 0x3040 && code <= 0x30ff) || (code >= 0x3400 && code <= 0x9fff) ||
        (code >= 0xac00 && code <= 0xd7af) || (code >= 0xf900 && code <= 0xfaff) ||
        (code >= 0xff00 && code <= 0xffef)) cjk += 1;
  }
  return Math.ceil(cjk + (text.length - cjk) / 4);
}

function cacheDetail(promptTokens, prepared, sentChars) {
  const total = prepared?.prompt?.length ?? 0;
  if (!total || sentChars === undefined || sentChars >= total) {
    return promptTokens > 0 ? { prompt_tokens_details: { cached_tokens: 0 } } : {};
  }
  const hit = Math.min(promptTokens, Math.round((promptTokens * (total - sentChars)) / total));
  return hit > 0 ? { prompt_tokens_details: { cached_tokens: hit } } : { prompt_tokens_details: { cached_tokens: 0 } };
}

function buildUsage(prepared, output, reported, sentChars) {
  const completionTokens = estimateTokens(output);
  if (reported && Number.isFinite(reported.system_prompt) && Number.isFinite(reported.messages)) {
    const promptTokens = reported.system_prompt + reported.messages + (reported.skills ?? 0) + (reported.tools ?? 0);
    return {
      prompt_tokens: promptTokens,
      completion_tokens: completionTokens,
      total_tokens: promptTokens + completionTokens,
      ...cacheDetail(promptTokens, prepared, sentChars),
    };
  }
  const promptTokens = estimateTokens(prepared.prompt);
  return {
    prompt_tokens: promptTokens,
    completion_tokens: completionTokens,
    total_tokens: promptTokens + completionTokens,
    ...cacheDetail(promptTokens, prepared, sentChars),
  };
}

function startAttempt(account, prepared, selected, { fetcher, clientSignal, firstByteMs }) {
  return accountLock.acquire(account.uid).then(async (release) => {
    const gap = minRequestGapMs();
    const waitMs = accountPool.lastRequestTime(account.uid) + gap - Date.now();
    if (waitMs > 0) await new Promise((resolve) => setTimeout(resolve, waitMs));
    accountPool.markRequestTime(account.uid);
    const startedAt = Date.now();
    const timing = { startedAt, sessionReadyMs: null, upstreamHeadersMs: null, upstreamFirstDeltaMs: null };
    const controller = new AbortController();
    let onClientAbort = null;
    if (clientSignal) {
      if (clientSignal.aborted) controller.abort(clientSignal.reason);
      else {
        onClientAbort = () => controller.abort(clientSignal.reason || Object.assign(new Error('请求已取消'), { code: 'ABORTED' }));
        clientSignal.addEventListener('abort', onClientAbort, { once: true });
      }
    }
    const session = new DoubaoSession(account.cookies, { fetcher });
    let registry = null;
    let ctxKey = 'empty';
    let reuse = undefined;
    let lease = null;
    let firstTimer = null;
    let timedOut = false;

    const clearFirstTimer = () => {
      if (firstTimer) { clearTimeout(firstTimer); firstTimer = null; }
    };
    const detach = () => {
      clearFirstTimer();
      if (onClientAbort && clientSignal) clientSignal.removeEventListener('abort', onClientAbort);
    };

    try {
      const identity = await session.ready();
      timing.sessionReadyMs = Date.now() - startedAt;
      if (String(identity.uid) !== String(account.uid)) {
        throw new ProviderError('Cookie 对应的账号 UID 与保存记录不匹配。', 401, 'account_mismatch');
      }
      const attachments = prepared.images?.length
        ? await Promise.all(prepared.images.map(async (url) => uploadImage(session, await loadImage(url, controller.signal, fetcher), controller.signal)))
        : [];
      registry = new ConversationRegistry(account.uid);
      ({ key: ctxKey } = conversationKey(prepared.conversation, selected, { contextSignature: prepared.contextSignature }));
      reuse = await registry.get(ctxKey);
      const upstream = upstreamBody(session, prepared, selected, attachments, reuse);
      const sentChars = upstream.messages[0].content_block
        .filter((block) => block.block_type === 10000)
        .reduce((sum, block) => sum + (block.content?.text_block?.text?.length ?? 0), 0);
      lease = new ConversationLease(session, upstream, reuse);
      firstTimer = setTimeout(() => {
        timedOut = true;
        controller.abort(Object.assign(new Error('等待豆包首帧超时'), { code: 'UPSTREAM_TIMEOUT' }));
      }, firstByteMs);
      const response = await session.openCompletion(upstream, { signal: controller.signal });
      timing.upstreamHeadersMs = Date.now() - startedAt;

      let reportedUsage;
      const iterator = readDoubao(response, controller.signal, async (event, data) => {
        lease.observe(event, data);
      }, (usage) => { reportedUsage = usage; });

      let first;
      try {
        first = await iterator.next();
      } catch (error) {
        if (!iterator.return) throw error;
        await iterator.return().catch(() => {});
        throw error;
      }
      if (first.done) throw new ProviderError('豆包事件流没有回复内容。', 502, 'empty_stream');
      clearFirstTimer();
      timing.upstreamFirstDeltaMs = Date.now() - startedAt;

      return {
        uid: account.uid,
        session,
        iterator,
        response,
        controller,
        first,
        detach,
        finish() { return finishAttempt(this); },
        cleanup() { return cleanupAttempt(this); },
        getConversationId: () => lease.getConversationId(),
        getSentChars: () => sentChars,
        getUsage: () => reportedUsage,
        registry,
        ctxKey,
        reuse,
        lease,
        prepared,
        selected,
        timing,
        release,
      };
    } catch (error) {
      detach();
      if (lease) await lease.finish().catch(() => {});
      if (reuse && registry) registry.delete(ctxKey).catch(() => {});
      release();
      if (timedOut) throw new ProviderError('等待豆包首帧超时。', 504, 'upstream_timeout');
      if (error && error.name === 'AbortError' && clientSignal && clientSignal.aborted) {
        throw new ProviderError('请求已取消。', 499, 'client_closed_request');
      }
      throw error;
    }
  });
}

async function handoffConversation(attempt, success) {
  const conversationId = attempt.lease ? attempt.lease.getConversationId() : '';
  if (!conversationId) return;
  const message = success?.message || { role: 'assistant', content: success?.content ?? '' };
  const assistantEntry = {
    role: 'assistant',
    content: message.content ?? '',
    ...(message.tool_calls?.length ? { tool_calls: message.tool_calls } : {}),
  };
  const { key: nextKey } = conversationKey([...attempt.prepared.conversation, assistantEntry], attempt.selected, { contextSignature: attempt.prepared.contextSignature });
  if (nextKey === 'empty') return;
  await attempt.registry.put(nextKey, {
    conversationId,
    messageIndex: (attempt.reuse?.messageIndex ?? 0) + 2,
  }).catch(() => {});
  if (attempt.reuse && attempt.ctxKey !== nextKey) await attempt.registry.delete(attempt.ctxKey);
  attempt.lease.handoff();
  attempt.registry.prune((record) => attempt.session.deleteConversation(record.conversationId).catch(() => {})).catch(() => {});
}

async function cleanupAttempt(attempt, { failed = false } = {}) {
  if (!attempt || attempt.finished) return;
  attempt.finished = true;
  try { await attempt.iterator.return(); } catch {}
  if (attempt.detach) attempt.detach();
  if (failed && attempt.reuse) attempt.registry.delete(attempt.ctxKey).catch(() => {});
  if (attempt.lease) await attempt.lease.finish();
  attempt.release();
}

function logSlowAttempt(attempt) {
  const t = attempt && attempt.timing;
  if (!t) return;
  const total = Date.now() - t.startedAt;
  if (total < 10000) return;
  const parts = [`sessionReady=${t.sessionReadyMs ?? '-'}ms`];
  if (t.upstreamHeadersMs != null) parts.push(`upstreamHeaders=${t.upstreamHeadersMs}ms`);
  if (t.upstreamFirstDeltaMs != null) parts.push(`upstreamFirstDelta=${t.upstreamFirstDeltaMs}ms`);
  accounts.log('info', `聊天请求完成 总耗时 ${total}ms（${parts.join(' ')}）`);
}

async function finishAttempt(attempt, { abort = false, success = null } = {}) {
  if (!attempt || attempt.finished) return;
  logSlowAttempt(attempt);
  if (abort) {
    try { attempt.controller.abort(); } catch {}
  }
  if (success) await handoffConversation(attempt, success).catch(() => {});
  await cleanupAttempt(attempt, { failed: !success });
}

async function collectAttempt(attempt, prepared) {
  let content = '';
  let reasoning = '';
  const consume = (delta) => {
    if (delta.content) content += delta.content;
    if (delta.reasoning_content) reasoning += delta.reasoning_content;
  };
  consume(attempt.first.value);
  for (;;) {
    const next = await attempt.iterator.next();
    if (next.done) break;
    consume(next.value);
  }
  const wall = quotaWallError(content);
  if (wall) throw wall;
  const message = decodeReply(content, prepared);
  if (reasoning) message.reasoning_content = reasoning;
  return { content, reasoning, message, reportedUsage: attempt.getUsage() };
}

function makeStreamEmitter(meta, prepared, options, attempt) {
  let roleSent = false;
  let closed = false;
  const emit = (delta, finishReason = null, usage) => {
    if (closed) return;
    const chunk = {
      id: meta.id,
      object: 'chat.completion.chunk',
      created: meta.created,
      model: meta.model,
      choices: [{ index: 0, delta, finish_reason: finishReason }],
    };
    if (usage) chunk.usage = usage;
    options.onChunk && options.onChunk(chunk);
  };
  const emitContent = (text) => {
    if (!text || closed) return;
    const delta = { content: text };
    if (!roleSent) { delta.role = 'assistant'; roleSent = true; }
    emit(delta);
  };
  const finish = (finishReason, usage) => {
    if (closed) return;
    emit({}, finishReason, usage);
    closed = true;
    options.onEnd && options.onEnd();
  };
  const fail = (error) => {
    if (closed) return;
    closed = true;
    options.onError && options.onError(error);
  };
  return { emit, emitContent, finish, fail };
}

async function streamPlainAttempt(attempt, meta, prepared, options) {
  const emitter = makeStreamEmitter(meta, prepared, options, attempt);
  if (options.onStart) options.onStart(meta);
  let wallProbe = '';
  let wallProbing = true;
  let content = '';
  let reasoning = '';
  const handle = (piece) => {
    if (piece.reasoning_content) {
      reasoning += piece.reasoning_content;
      emitter.emit({ reasoning_content: piece.reasoning_content });
    }
    if (!piece.content) return;
    if (wallProbing) {
      wallProbe += piece.content;
      const probe = probeQuotaWall(wallProbe);
      if (probe.wall) {
        const wall = quotaWallError(wallProbe);
        throw wall;
      }
      if (probe.hold) return;
      wallProbing = false;
      const held = wallProbe;
      wallProbe = '';
      content += held;
      emitter.emitContent(held);
    } else {
      content += piece.content;
      emitter.emitContent(piece.content);
    }
  };
  try {
    handle(attempt.first.value);
    for (;;) {
      const next = await attempt.iterator.next();
      if (next.done) break;
      handle(next.value);
    }
    if (wallProbe) {
      const held = wallProbe;
      wallProbe = '';
      content += held;
      emitter.emitContent(held);
    }
    const usage = buildUsage(prepared, content + reasoning, attempt.getUsage(), attempt.getSentChars());
    emitter.finish('stop', usage);
    await finishAttempt(attempt, { success: { content, message: { role: 'assistant', content } } });
    await accountPool.touch(attempt.uid, prepared.request.model).catch(() => {});
    return { streamed: true, account: uidSuffix(attempt.uid), status: 200, usage };
  } catch (error) {
    const mapped = normalizeChatError(error);
    emitter.fail(mapped);
    await finishAttempt(attempt, { abort: true });
    return { streamed: true, account: uidSuffix(attempt.uid), status: mapped.status || 502, streamError: mapped };
  }
}

function decidedShape(text) {
  const head = String(text ?? '').trimStart();
  if (!head) return false;
  if (head.startsWith('{')) return true;
  if (head.startsWith('`')) return head.startsWith('```');
  return true;
}

function looksLikeToolJson(text) {
  const head = String(text ?? '').trimStart();
  if (!head) return false;
  if (head.startsWith('{')) return true;
  if (head.startsWith('```')) return true;
  const brace = head.indexOf('{');
  if (brace > 0 && brace < 200) {
    const before = head.slice(0, brace);
    if (/[：:，,、（(]\s*$/.test(before)) return false;
    if (/[。！？.!?]\s*$/.test(before)) return false;
    return /tool|调用|执行|读取|运行/.test(before);
  }
  return false;
}

/**
 * 带 tools / structured 的流式请求：先看开头定形态，纯文本立刻逐块转发。
 * 只有像工具 JSON（或 structured 输出）才收完整段。
 */
async function streamToolAttempt(attempt, meta, prepared, options) {
  const emitter = makeStreamEmitter(meta, prepared, options, attempt);
  if (options.onStart) options.onStart(meta);
  let wallProbe = '';
  let wallProbing = true;
  let content = '';
  let reasoning = '';
  let pending = '';
  let ended = false;
  let tookFirst = false;
  const pull = async () => {
    if (!tookFirst) { tookFirst = true; return attempt.first.value; }
    if (ended) return null;
    const next = await attempt.iterator.next();
    if (next.done) { ended = true; return null; }
    return next.value;
  };
  const handleText = (piece) => {
    if (piece.reasoning_content) {
      reasoning += piece.reasoning_content;
      emitter.emit({ reasoning_content: piece.reasoning_content });
    }
    if (!piece.content) return;
    if (wallProbing) {
      wallProbe += piece.content;
      const probe = probeQuotaWall(wallProbe);
      if (probe.wall) throw quotaWallError(wallProbe);
      if (probe.hold) return;
      wallProbing = false;
      const held = wallProbe;
      wallProbe = '';
      content += held;
      emitter.emitContent(held);
    } else {
      content += piece.content;
      emitter.emitContent(piece.content);
    }
  };
  try {
    let mode = prepared.structured ? 'tool' : '';
    if (mode === '') {
      let guard = 0;
      while (guard++ < 32) {
        const piece = await pull();
        if (piece === null) break;
        if (piece.reasoning_content) {
          reasoning += piece.reasoning_content;
          emitter.emit({ reasoning_content: piece.reasoning_content });
        }
        if (piece.content) pending += piece.content;
        if (decidedShape(pending)) break;
      }
      mode = pending && !looksLikeToolJson(pending) ? 'text' : 'tool';
    }

    if (mode === 'text') {
      if (pending) handleText({ content: pending });
      pending = '';
      for (;;) {
        const piece = await pull();
        if (piece === null) break;
        handleText(piece);
      }
      if (wallProbe) {
        const held = wallProbe;
        wallProbe = '';
        content += held;
        emitter.emitContent(held);
      }
      const usage = buildUsage(prepared, content + reasoning, attempt.getUsage(), attempt.getSentChars());
      emitter.finish('stop', usage);
      await finishAttempt(attempt, { success: { content, message: { role: 'assistant', content } } });
      await accountPool.touch(attempt.uid, prepared.request.model).catch(() => {});
      return { streamed: true, account: uidSuffix(attempt.uid), status: 200, usage };
    }

    let collected = pending;
    pending = '';
    for (;;) {
      const piece = await pull();
      if (piece === null) break;
      if (piece.reasoning_content) {
        reasoning += piece.reasoning_content;
        emitter.emit({ reasoning_content: piece.reasoning_content });
      }
      if (piece.content) collected += piece.content;
    }
    const wall = quotaWallError(collected);
    if (wall) throw wall;
    const message = decodeReply(collected, prepared);
    const delta = { role: 'assistant' };
    if (message.content) delta.content = message.content;
    if (message.tool_calls) delta.tool_calls = message.tool_calls.map((call, index) => ({ index, ...call }));
    if (delta.content || delta.tool_calls) emitter.emit(delta);
    const usage = buildUsage(prepared, collected + reasoning, attempt.getUsage(), attempt.getSentChars());
    emitter.finish(message.tool_calls ? 'tool_calls' : 'stop', usage);
    await finishAttempt(attempt, { success: { content: collected, message } });
    await accountPool.touch(attempt.uid, prepared.request.model).catch(() => {});
    return { streamed: true, account: uidSuffix(attempt.uid), status: 200, usage };
  } catch (error) {
    const mapped = normalizeChatError(error);
    emitter.fail(mapped);
    await finishAttempt(attempt, { abort: true });
    return { streamed: true, account: uidSuffix(attempt.uid), status: mapped.status || 502, streamError: mapped };
  }
}

async function runChat(prepared, selected, meta, options) {
  const fetcher = options.fetcher || fetch;
  const clientSignal = options.signal;
  const firstByteMs = Math.max(1000, Math.round(Number(config.read().firstByteTimeoutSeconds || 300) * 1000));
  const candidates = usableAccounts(prepared.request.model);
  if (!candidates.length) {
    const all = accounts.listAll();
    const serviceable = all.some((account) => account.enabled !== false && account.valid !== 'invalid' && account.cookies && Object.keys(account.cookies).length);
    const retryAt = serviceable ? accountPool.nextCooldownAt(prepared.request.model) : 0;
    const retryAfter = retryAt ? Math.max(1, Math.ceil((retryAt - Date.now()) / 1000)) : undefined;
    throw new ProviderError(serviceable ? '所有可用账号正在冷却，请稍后重试。' : '没有可用账号，请先在插件里登录豆包账号。', serviceable ? 429 : 503, serviceable ? 'rate_limit_exceeded' : 'no_credential', retryAfter ? { retryAfter } : {});
  }
  let lastError = null;
  let lastSuffix = '';
  for (const candidate of candidates) {
    const account = accounts.find(accounts.listAll(), candidate.uid) || candidate;
    if (account.enabled === false || account.valid === 'invalid' || !account.cookies) continue;
    const suffix = uidSuffix(account.uid);
    if (accountPool.challengeLeft(account.uid) > 0) {
      if (accountPool.claimChallengeProbe(account.uid)) {
        const released = await probeChallenge(account, fetcher);
        if (released) accountPool.clearChallenge(account.uid);
      }
      const left = accountPool.challengeLeft(account.uid);
      if (left > 0) {
        lastError = new ProviderError(`豆包风控冷却中（约 ${Math.ceil(left / 60000)} 分钟后自动恢复）。打开 https://www.doubao.com/chat/ 手动发一句话，过掉验证后再试。`, 403, 'captcha_required');
        lastSuffix = suffix;
        continue;
      }
    }
    let attempt = null;
    try {
      attempt = await startAttempt(account, prepared, selected, { fetcher, clientSignal, firstByteMs });
      if (!prepared.request.stream) {
        const collected = await collectAttempt(attempt, prepared);
        const usage = buildUsage(prepared, collected.content + collected.reasoning, collected.reportedUsage, attempt.getSentChars());
        const payload = {
          id: meta.id,
          object: 'chat.completion',
          created: meta.created,
          model: meta.model,
          choices: [{
            index: 0,
            message: collected.message,
            finish_reason: collected.message.tool_calls ? 'tool_calls' : 'stop',
          }],
          usage,
        };
        await finishAttempt(attempt, { success: { content: collected.content, message: collected.message } });
        await accountPool.touch(account.uid, prepared.request.model).catch(() => {});
        return { payload, account: suffix };
      }
      if (prepared.tools || prepared.structured) {
        return await streamToolAttempt(attempt, meta, prepared, options);
      }
      return await streamPlainAttempt(attempt, meta, prepared, options);
    } catch (error) {
      const mapped = normalizeChatError(error);
      if (attempt && !attempt.finished) await finishAttempt(attempt, { abort: true });
      if (mapped.code === 'account_mismatch') {
        accounts.log('warn', `聊天账号 ···${suffix} UID 校验失败`);
      } else if (mapped.signIn === 'expired') {
        await accounts.markInvalid(account.uid).catch(() => {});
        accounts.log('warn', `聊天账号 ···${suffix} 登录态失效，已标记无效`);
      } else if (mapped.status === 401) {
        await accounts.markInvalid(account.uid).catch(() => {});
        accounts.log('warn', `聊天账号 ···${suffix} 登录态失效，已标记无效`);
      } else {
        accounts.log('warn', `聊天请求失败（账号 ···${suffix}）：${mapped.message.slice(0, 160)}${mapped.challengeSubtype ? `（subtype ${mapped.challengeSubtype}）` : ''}`);
      }
      if (mapped.code === 'captcha_required') accountPool.noteChallenge(account.uid);
      if (mapped.status === 429 || mapped.status === 403 || mapped.status >= 500) {
        await accountPool.markCooldown(account.uid, { model: prepared.request.model, reason: mapped.code, seconds: mapped.retryAfter }).catch(() => {});
      }
      if (clientSignal && clientSignal.aborted) throw mapped;
      lastError = mapped;
      lastSuffix = suffix;
      continue;
    }
  }
  const finalError = lastError || new ProviderError('豆包聊天失败。', 502, 'upstream_error');
  if (lastSuffix) finalError.accountSuffix = lastSuffix;
  throw finalError;
}

async function complete(body, options = {}) {
  const prepared = prepareRequest(body, { compactReuseDelta: config.read().compactReuseDelta !== false });
  const requested = String(prepared.request.model || '').trim();
  if (!requested) throw new ProviderError('请求缺少 model。', 400, 'invalid_request');
  const catalog = await resolveCatalog(requested);
  const selected = selectChatModel(catalog, prepared);
  const meta = {
    id: `chatcmpl-${crypto.randomUUID()}`,
    created: Math.floor(Date.now() / 1000),
    model: requested,
  };
  return runChat(prepared, selected, meta, options);
}

module.exports = {
  complete,
  prepareRequest,
  upstreamBody,
  decodeReply,
  buildUsage,
  estimateTokens,
  normalizeChatError,
  selectChatModel,
  decidedShape,
  looksLikeToolJson,
};
