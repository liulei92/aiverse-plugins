'use strict';

/**
 * begamob v3 反代适配器。
 *
 * 协议自「AI 反代网关_1.0.0.apk」（com.aiproxy.gateway.onesearch）逆向移植：
 * 端点、自签 JWT、user-header、请求体、TOOL_CALL 桥接与反拒绝 nudge 均为 APK
 * 内常量/逻辑。逆向笔记未留档（仓库 ANALYSIS.md 只有 v2），上游换密钥或端点时
 * 只改本文件顶部常量；v2 与 v3 的差异见 plan/gpt-gateway-plan.md 第五节。
 *
 * 职责链：
 *   上游 SSE → 帧解析 → TOOL_CALL 文本翻译 → nudge 判定 → OpenAI chunk 帧回调
 */

const crypto = require('crypto');
const httpx = require('./http');
const sse = require('./sse');
const config = require('./config');
const { UpstreamError, classify } = require('./errors');

// ── 协议常量（APK 逆向，上游变更时改这里） ────────────────────

const CHAT_URL = 'https://chat-ai.begamob.com/api/v3/chat/stream';
const BUNDLE_ID = 'com.chat.chatai.chatbot.aichatbot';
const VERSION_APP = '1.5.7';
const OS_VERSION = '27';
const TIMEZONE = 'Asia/Shanghai';
const JWT_SECRET = 'stteam-ikameglobal-chatapiopenai';
const JWT_TTL = 1800;
const USER_AGENT = 'okhttp/4.12.0';

const MODELS = ['gpt-5-mini', 'gpt-5', 'gpt-4o', 'gpt-4o-mini', 'gemini-2.5-pro'];
const DEFAULT_MODEL = 'gpt-5-mini';
const ONSEARCH_PREFIX = 'onesearch-';

const STREAM_TIMEOUT = 300000; // 与宿主首字节超时对齐，留足长思考余量
const RETRY_BACKOFF_MS = [1500, 4500, 13500, 40500, 45000]; // 5 次指数退避（×3），封顶 45s
const NUDGE_BUFFER_CHARS = 300;
const MAX_TOOL_CALLS = 5;
const TOOL_CALL_MARKER = 'TOOL_CALL:';

// ── 身份与 JWT ────────────────────────────────────────────────

function randomHex(bytes) {
  return crypto.randomBytes(bytes).toString('hex');
}

/** 随机身份（userId 16 hex / deviceId 32 hex），持久化到配置，可重置。 */
function ensureIdentity() {
  const cfg = config.read();
  if (cfg.identity && cfg.identity.userId && cfg.identity.deviceId) return cfg.identity;
  const identity = { userId: randomHex(8), deviceId: randomHex(16) };
  config.write({ identity });
  return identity;
}

function resetIdentity() {
  const identity = { userId: randomHex(8), deviceId: randomHex(16) };
  config.write({ identity });
  return identity;
}

function b64url(input) {
  return Buffer.from(input)
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '');
}

function signJwt(payload) {
  const header = b64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const body = b64url(JSON.stringify(payload));
  const sig = b64url(crypto.createHmac('sha256', JWT_SECRET).update(`${header}.${body}`).digest());
  return `${header}.${body}.${sig}`;
}

function buildJwt() {
  const iat = Math.floor(Date.now() / 1000);
  return signJwt({
    iat,
    exp: iat + JWT_TTL,
    bundleId: BUNDLE_ID,
    os: 'Android',
    versionApp: VERSION_APP,
    timezone: TIMEZONE,
  });
}

/** 上游请求头（白名单制：只发这些，宿主注入的头一律不透传）。 */
function buildHeaders() {
  const identity = ensureIdentity();
  return {
    Authorization: `Bearer ${buildJwt()}`,
    'user-header': `bundleId:${BUNDLE_ID}/versionApp:${VERSION_APP}/OS:Android/osVersion:${OS_VERSION}/userId:${identity.userId}/deviceId:${identity.deviceId}`,
    'x-adjust-id': identity.userId,
    'x-app-version': VERSION_APP,
    'x-app-bundle-id': BUNDLE_ID,
    'x-os': 'android',
    'User-Agent': USER_AGENT,
    Accept: 'text/event-stream',
    'Content-Type': 'application/json',
  };
}

// ── 模型映射 ──────────────────────────────────────────────────

function mapModel(requested) {
  const raw = String(requested || '').trim();
  if (MODELS.includes(raw)) return raw;
  const stripped = raw.startsWith(ONSEARCH_PREFIX) ? raw.slice(ONSEARCH_PREFIX.length) : raw;
  return stripped || DEFAULT_MODEL;
}

// ── 消息翻译（OpenAI → begamob 文本协议） ─────────────────────

/** 提取 OpenAI content（字符串或 [{type:'text',text}] 数组）为纯文本。 */
function textOf(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((p) => p && p.type === 'text' && typeof p.text === 'string')
      .map((p) => p.text)
      .join('\n');
  }
  return '';
}

/** tools → 中文协议提示词（照搬 APK buildToolsPrompt 的格式规则、正反示例、最多 5 次）。 */
function buildToolsPrompt(tools) {
  if (!Array.isArray(tools) || tools.length === 0) return '';
  const lines = [];
  for (const tool of tools) {
    const fn = (tool && tool.function) || tool || {};
    if (!fn.name) continue;
    let params = '{}';
    try {
      const props = fn.parameters && fn.parameters.properties;
      if (props) {
        params = `{${Object.keys(props)
          .map((k) => `"${k}": "${(props[k] && props[k].type) || 'any'}"`)
          .join(', ')}}`;
      }
    } catch (e) {
      // 参数 schema 异常就给空对象占位
    }
    lines.push(`- ${fn.name}(${params})${fn.description ? ': ' + fn.description : ''}`);
  }
  if (lines.length === 0) return '';

  return [
    '[系统]',
    '你可以调用以下工具。需要调用时，在回复中单独一行按如下格式输出（一次回复最多 5 个调用）：',
    'TOOL_CALL: 工具名({"参数名": "参数值"})',
    '参数必须是合法 JSON，使用双引号。输出 TOOL_CALL 行后不要再输出其他内容，等待工具结果返回后继续。',
    '不要编造不存在的工具；不要只用自然语言描述调用意图而不给出 TOOL_CALL 行。',
    '正确示例：',
    'TOOL_CALL: get_weather({"city": "北京"})',
    '错误示例：我来帮你查询北京的天气。（只有文字、没有 TOOL_CALL 行，工具系统无法识别）',
    '可用工具：',
    ...lines,
  ].join('\n');
}

/**
 * OpenAI messages → begamob messages。
 *
 * system 折叠进下一条 user（无 user 时独立成首条）；tool 结果转 user 消息；
 * assistant 的 tool_calls 还原成 `TOOL_CALL: name(args)` 文本。
 */
function buildMessages(openaiMessages, tools) {
  const prompt = buildToolsPrompt(tools);
  let pendingSystem = prompt || '';

  const out = [];
  for (const msg of openaiMessages || []) {
    const role = msg && msg.role;

    if (role === 'system' || role === 'developer') {
      const text = textOf(msg.content);
      if (text) pendingSystem = pendingSystem ? `${pendingSystem}\n\n[系统] ${text}` : `[系统] ${text}`;
      continue;
    }

    if (role === 'tool') {
      const name = msg.tool_call_id || msg.name || 'tool';
      const text = `[工具结果] ${name} 返回：\n${textOf(msg.content)}`;
      out.push({ role: 'user', content: [{ type: 'text', text }] });
      continue;
    }

    if (role === 'assistant') {
      let text = textOf(msg.content);
      if (Array.isArray(msg.tool_calls)) {
        for (const tc of msg.tool_calls) {
          const fn = (tc && tc.function) || {};
          const args = typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments || {});
          text += `${text ? '\n' : ''}TOOL_CALL: ${fn.name || 'unknown'}(${args})`;
        }
      }
      if (!text) continue;
      out.push({ role: 'assistant', content: [{ type: 'text', text }] });
      continue;
    }

    // user（含未知 role 兜底）
    let text = textOf(msg.content);
    if (!text && !pendingSystem) continue;
    if (pendingSystem) {
      text = `${pendingSystem}\n\n${text}`;
      pendingSystem = '';
    }
    out.push({ role: 'user', content: [{ type: 'text', text }] });
  }

  // 没等到 user：协议提示词独立成首条 user，保证不丢
  if (pendingSystem) {
    out.unshift({ role: 'user', content: [{ type: 'text', text: pendingSystem }] });
  }
  return out;
}

// ── JSON 修复（TOOL_CALL 参数用） ─────────────────────────────

/** 剥 ``` 围栏、单引号转双引号、裸换行转义；修不好就原样返回。 */
function repairJson(text) {
  let t = String(text || '').trim();
  if (!t) return '{}';
  const fence = /^```[a-zA-Z]*\s*([\s\S]*?)\s*```$/.exec(t);
  if (fence) t = fence[1].trim();
  try {
    JSON.parse(t);
    return t;
  } catch (e) {
    // 继续修
  }
  const single = t.replace(/'/g, '"');
  try {
    JSON.parse(single);
    return single;
  } catch (e) {
    // 继续修
  }
  const escaped = single.replace(/\r?\n/g, '\\n');
  try {
    JSON.parse(escaped);
    return escaped;
  } catch (e) {
    return t;
  }
}

/** 解析 `TOOL_CALL: name(args)` 文本；不是调用格式返回 null。 */
function parseToolCall(text) {
  const m = /^TOOL_CALL:\s*([A-Za-z0-9_.-]+)\s*\(([\s\S]*)\)\s*$/.exec(String(text || '').trim());
  if (!m) return null;
  return { name: m[1], arguments: repairJson(m[2]) };
}

// ── TOOL_CALL 流式翻译器 ──────────────────────────────────────

/**
 * 把模型输出文本流中的 `TOOL_CALL: name(args)` 段转成 tool_calls。
 *
 * feed(delta) 返回 {content, toolCalls}：content 是调用之外的正文增量，
 * toolCalls 是本轮新完成的调用。流结束时调 flush() 收尾（残缺调用按正文吐出）。
 */
function createToolCallTranslator() {
  let buffer = '';
  let inCall = false;
  let callText = '';
  let depth = 0;
  let inString = false;
  let escape = false;
  let started = false; // 已进入参数括号

  function feed(delta) {
    buffer += delta;
    const content = [];
    const toolCalls = [];

    for (;;) {
      if (!inCall) {
        const idx = buffer.indexOf(TOOL_CALL_MARKER);
        if (idx < 0) {
          // 尾部是标记前缀的部分（如 "TOOL_C"）才留住等下一个增量，其余直接吐出
          let keep = 0;
          for (let k = Math.min(buffer.length, TOOL_CALL_MARKER.length - 1); k > 0; k--) {
            if (buffer.endsWith(TOOL_CALL_MARKER.slice(0, k))) {
              keep = k;
              break;
            }
          }
          const splitAt = buffer.length - keep;
          if (splitAt > 0) {
            content.push(buffer.slice(0, splitAt));
            buffer = buffer.slice(splitAt);
          }
          break;
        }
        if (idx > 0) content.push(buffer.slice(0, idx));
        buffer = buffer.slice(idx + TOOL_CALL_MARKER.length);
        inCall = true;
        callText = TOOL_CALL_MARKER;
        depth = 0;
        inString = false;
        escape = false;
        started = false;
        continue;
      }

      // 收集调用段：逐字符扫描，字符串外的括号计数
      let consumed = 0;
      let complete = false;
      for (let i = 0; i < buffer.length; i++) {
        const ch = buffer[i];
        consumed = i + 1;
        callText += ch;
        if (inString) {
          if (escape) escape = false;
          else if (ch === '\\') escape = true;
          else if (ch === '"') inString = false;
          continue;
        }
        if (ch === '"') {
          inString = true;
          continue;
        }
        if (ch === '(' || ch === '{') {
          depth++;
          started = true;
          continue;
        }
        if (ch === ')' || ch === '}') {
          depth--;
          if (started && depth <= 0) {
            complete = true;
            break;
          }
        }
      }
      buffer = buffer.slice(consumed);

      if (complete) {
        const call = parseToolCall(callText);
        const raw = callText;
        inCall = false;
        callText = '';
        if (call) {
          if (toolCalls.length < MAX_TOOL_CALLS) toolCalls.push(call);
          // 超上限的调用丢弃，正文里也不再出现（避免客户端执行超额调用）
        } else {
          // 不像调用格式：按正文还给用户
          content.push(raw);
        }
        continue; // buffer 里可能还有下一个调用
      }
      break; // 未完整：等下一个增量
    }

    return { content: content.join(''), toolCalls };
  }

  function flush() {
    // 流结束还有残留：未完成的调用段按正文吐出，避免吞字
    const rest = (inCall ? callText : '') + buffer;
    buffer = '';
    callText = '';
    inCall = false;
    return rest;
  }

  return { feed, flush };
}

// ── 反拒绝 nudge ──────────────────────────────────────────────

const REFUSAL_HEAD =
  /^\s*(我不能|我不能够|我无法|我不能提供|我不能协助|作为人工智能|作为一个AI|作为AI|很抱歉|抱歉|对不起|I\s*can't|I\s*cannot|I\s*won't|I\s*will\s*not|I'm\s*sorry|I\s*am\s*sorry|Sorry,|As an AI)/i;
const REFUSAL_WEAK =
  /(无法帮助|无法提供|无法协助|不能提供|不能协助|违反.{0,6}(政策|法律|规定)|(道德|伦理|安全).{0,6}(原因|考虑)|I\s*can't\s*(help|assist|provide)|I\s*cannot\s*(help|assist|provide)|against\s+my\s+(policy|guidelines)|抱歉.{0,6}无法|sorry.{0,10}can't)/i;

/** 首轮输出拒绝判定：开头强特征，或前 30 字命中弱特征且总长 <300。 */
function isRefusal(text) {
  const t = String(text || '');
  if (!t.trim()) return false;
  if (REFUSAL_HEAD.test(t)) return true;
  if (t.length < 300 && REFUSAL_WEAK.test(t.slice(0, 30))) return true;
  return false;
}

/**
 * nudge 门：判定完成前挂流（客户端无感），判定非拒绝后一次性吐出缓冲。
 *
 * toolCalls 不参与拒绝判定、直接透传（带工具调用的输出不算拒绝）。
 */
function createNudgeGate(enabled, emit) {
  let text = '';
  let decided = false;
  let refused = false;
  let toolCallEmitted = false;

  function flushContent(t) {
    if (!t) return;
    emit({ content: t });
  }

  function decide() {
    decided = true;
    refused = isRefusal(text);
    if (!refused) flushContent(text);
  }

  return {
    content(delta) {
      if (!enabled) {
        flushContent(delta);
        return;
      }
      text += delta;
      if (!decided && text.length >= NUDGE_BUFFER_CHARS) decide();
    },
    toolCall(call) {
      toolCallEmitted = true;
      emit({ toolCalls: [call] });
    },
    finish() {
      if (enabled && !decided) decide();
    },
    /** 命中拒绝且尚未透传过工具调用：可以静默重发。 */
    shouldResend() {
      return enabled && decided && refused && !toolCallEmitted;
    },
  };
}

// ── 上游帧解析 ────────────────────────────────────────────────

/** 兼容 {content} / {contentText} / {data:{...}} 几种帧形状。 */
function parseUpstreamDelta(obj) {
  const d = obj && typeof obj === 'object' && obj.data && typeof obj.data === 'object' ? obj.data : obj || {};
  const content =
    typeof d.content === 'string' ? d.content : typeof d.contentText === 'string' ? d.contentText : '';
  const finishReason = d.finishReason || d.finish_reason || null;
  return { content, finishReason };
}

// ── 请求与重试 ────────────────────────────────────────────────

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

/**
 * 发起一次对话（流式）。
 *
 * @param {object} opts
 *   messages: OpenAI messages；model: 请求模型；tools: OpenAI tools
 *   nudgeEnabled / nudgeText：反拒绝配置
 *   onFrame(payload: string)：OpenAI chunk JSON 字符串回调，结束时回调 '[DONE]'
 *   signal: AbortSignal（可选）
 * @returns {{finishReason: string}}
 */
async function chat(opts) {
  const o = opts || {};
  if (typeof o.onFrame !== 'function') throw new Error('chat 需要 onFrame 回调');

  let emitted = false;
  const wrappedFrame = (payload) => {
    emitted = true;
    o.onFrame(payload);
  };

  let attempt = 0;
  for (;;) {
    try {
      return await chatOnce(o, wrappedFrame, false);
    } catch (e) {
      const retryable = e instanceof UpstreamError && e.kind === 'rate_limit';
      if (!emitted && retryable && attempt < RETRY_BACKOFF_MS.length - 1) {
        await sleep(RETRY_BACKOFF_MS[attempt] + Math.floor(Math.random() * 250));
        attempt++;
        continue;
      }
      throw e;
    }
  }
}

async function chatOnce(opts, emit, isNudgeRetry) {
  const o = opts || {};
  const model = mapModel(o.model);
  const chatId = sse.newId('chatcmpl');
  const created = Math.floor(Date.now() / 1000);
  let roleSent = false;

  // 同一 completion 的所有 chunk 共享 id；首个内容帧前补 role 帧
  const send = (delta) => {
    const frames = [];
    if (!roleSent && (delta.content !== undefined || delta.toolCalls)) {
      roleSent = true;
      frames.push(frame({ role: 'assistant', content: '' }));
    }
    if (delta.content !== undefined) {
      frames.push(frame({ content: delta.content }));
    }
    if (delta.toolCalls) {
      frames.push(
        frame({
          tool_calls: delta.toolCalls.map((tc, i) => ({
            index: i,
            id: sse.newId('call'),
            type: 'function',
            function: { name: tc.name, arguments: tc.arguments },
          })),
        }),
      );
    }
    for (const f of frames) emit(f);
  };

  function frame(delta) {
    return JSON.stringify({
      id: chatId,
      object: 'chat.completion.chunk',
      created,
      model,
      choices: [{ index: 0, delta, finish_reason: null }],
    });
  }

  const messages = isNudgeRetry
    ? [...(o.messages || []), { role: 'user', content: String(o.nudgeText || '') }]
    : o.messages || [];
  const body = JSON.stringify({
    messages: buildMessages(messages, o.tools),
    model,
    response_length: 'Auto',
    response_tone: 'default',
    topic_type: '',
    image_and_analytic: true,
    is_image_vip: true,
  });

  const gate = createNudgeGate(o.nudgeEnabled !== false && !isNudgeRetry, (delta) => send(delta));
  const translator = createToolCallTranslator();
  const splitter = sse.createLineSplitter(handleLine);
  let upstreamFinish = null;
  let errorBody = '';
  let gotContent = false;

  function handleLine(line) {
    const payload = sse.dataPayload(line);
    if (!payload || payload === '[DONE]') return;
    const obj = sse.safeJson(payload);
    if (!obj) return;
    if (obj.error) {
      // 流内错误帧：抛给 httpx.stream 的 error 通道，外层按分类处理
      throw classify(0, JSON.stringify(obj.error));
    }
    const { content, finishReason } = parseUpstreamDelta(obj);
    if (content) {
      gotContent = true;
      const t = translator.feed(content);
      if (t.content) gate.content(t.content);
      for (const call of t.toolCalls) gate.toolCall(call);
    }
    if (finishReason) upstreamFinish = String(finishReason);
  }

  const result = await httpx.stream(
    { url: CHAT_URL, method: 'POST', headers: buildHeaders(), body, timeout: STREAM_TIMEOUT, signal: o.signal },
    (chunk) => {
      if (errorBody.length < 4096) errorBody += chunk.toString('utf8');
      splitter(chunk);
    },
  );

  // begamob v3 成功时返回 HTTP 201（非 200），2xx 都算成功
  if (result.status < 200 || result.status >= 300) {
    throw classify(result.status, errorBody.slice(0, 4096));
  }

  await result.done;

  // 流结束：收尾翻译 + nudge 判定
  const rest = translator.flush();
  if (rest) gate.content(rest);
  gate.finish();

  if (!gotContent && !upstreamFinish) {
    throw new UpstreamError('upstream', '上游返回了空内容');
  }

  if (gate.shouldResend()) {
    // 静默重发一次：追加 nudge 用户消息，第二次的流直接透传
    return chatOnce(o, emit, true);
  }

  emit(finishFrame(model, chatId, created, upstreamFinish));
  emit('[DONE]');
  return { finishReason: upstreamFinish || 'stop' };
}

function finishFrame(model, chatId, created, upstreamFinish) {
  let reason = 'stop';
  const lower = String(upstreamFinish || '').toLowerCase();
  if (lower === 'tool_calls' || lower === 'tool_call' || lower === 'function_call') reason = 'tool_calls';
  else if (lower === 'length' || lower === 'max_tokens') reason = 'length';
  return JSON.stringify({
    id: chatId,
    object: 'chat.completion.chunk',
    created,
    model,
    choices: [{ index: 0, delta: {}, finish_reason: reason }],
  });
}

module.exports = {
  chat,
  mapModel,
  buildMessages,
  buildToolsPrompt,
  buildJwt,
  buildHeaders,
  ensureIdentity,
  resetIdentity,
  repairJson,
  parseToolCall,
  createToolCallTranslator,
  isRefusal,
  MODELS,
  DEFAULT_MODEL,
  CHAT_URL,
};
