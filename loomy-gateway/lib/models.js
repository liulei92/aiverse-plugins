'use strict';

/**
 * 模型目录：静态表 + 实时目录 + 图像模型并集。
 *
 * 静态表是未登录时给选择器用的（上游 2026-10-16 实抓的 chat 模型），
 * 登录后以 `/api/v1/models` 为准，目录没列的静态 id 不再给出。图像模型
 * 只从实时目录的 `type` 认，未登录时靠内置三条兜底——否则宿主的「生图
 * 模型」选择器里永远选不到。视频模型本网关不转发，拉目录时就滤掉。
 *
 * id 用上游原始 id（宿主拿它发请求），显示名另放 name，倍率拆到 rate。
 */

const STATIC = [
  { id: 'DeepSeek-V4.1-Flash', name: 'DeepSeek V4.1 Flash', rate: 'x2.0', context: 1048576, output: 384000, toolCall: true, reasoning: true },
  { id: 'deepseek-v4-flash-0731', name: 'DeepSeek V4 Flash 0731', rate: 'x3.0', context: 1048576, output: 384000, toolCall: true, reasoning: true },
  { id: 'MiniMax-M3', name: 'MiniMax M3', rate: 'x4.0', context: 1048576, output: 512000, toolCall: true, reasoning: true },
  { id: 'Kimi-k2.6', name: 'Kimi k2.6', rate: 'x6.5', context: 262144, output: 65536, toolCall: true, reasoning: true },
  { id: 'qwen-3.8-max', name: 'Qwen 3.8 Max', rate: 'x12.0', context: 1000000, output: 65536, toolCall: true, reasoning: true },
  { id: 'GLM-5.3-Flash', name: 'GLM 5.3 Flash', rate: 'x0.8', context: 1048576, output: 131072, toolCall: true, reasoning: true },
  { id: 'qwen3.8-flash', name: 'qwen 3.8 flash', rate: 'x0.8', context: 1000000, output: 131072, toolCall: true, reasoning: true },
  { id: 'spark-x', name: 'Spark-X2.5（限时免费）', rate: 'x0.0', context: 1048576, output: 65536, toolCall: true, reasoning: false },
  { id: 'mimo-v2.5', name: 'MiMo V2.5', rate: 'x3.3', context: 1048576, output: 131072, toolCall: true, reasoning: true },
  { id: 'auto', name: '自动 · 均衡', rate: undefined, context: null, output: null, toolCall: true, reasoning: false },
];

// 图像模型只从实时目录来；这三条是上游 README 点名的，未登录时先占位，
// 登录后若目录里出现同名条目以目录为准（名称、上下文、倍率都刷新）。
const IMAGE = [
  { id: 'doubao-seedream-5-lite', name: 'doubao-seedream-5-lite', context: null, output: null },
  { id: 'qwen-image-3.0-pro', name: 'qwen-image-3.0-pro', context: null, output: null },
  { id: 'Hy-Image-3.5-preview', name: 'Hy-Image-3.5-preview', context: null, output: null },
];

const AS_OF_STATIC = '2026-10-16';

let liveCache = null; // { at, entries }

function staticEntries() {
  return STATIC.map((m) => Object.assign({ modelType: 'chat', source: 'static' }, m));
}

function imageEntries() {
  return IMAGE.map((m) => Object.assign({ modelType: 'image', source: 'image' }, m));
}

/**
 * 合并：静态 → 实时覆盖同 id / 追加新 id → 图像模型并集（实时优先）。
 *
 * 实时目录非空时，静态表里目录没点名的 id 去掉：Loomy 对已下线的 id 不报错，
 * 而是悄悄用 spark-x2.6-low 回答（上游 plugins#2273），留着它就是一个挂着
 * 其它名字、实际跑另一个模型的选项。`auto` 是 Loomy 自己的路由，从不在目录
 * 里列出，保留；目录为空或没读到（传 []）时不动，静态表继续给选择器兼底。
 */
function merge(liveEntries) {
  const live = Array.isArray(liveEntries) ? liveEntries : [];
  const byId = new Map();
  for (const entry of staticEntries()) byId.set(entry.id, entry);
  for (const raw of live) {
    const entry = Object.assign({}, raw);
    if (!entry.modelType) delete entry.modelType; // 目录没声明类型就给默认 chat
    const existing = byId.get(entry.id);
    byId.set(
      entry.id,
      Object.assign({ modelType: 'chat', source: 'live' }, existing || {}, entry, { source: 'live' }),
    );
  }
  if (live.length) {
    // 大小写归一比对：上游同一个模型有过大小写两种写法，不能当成下线
    const listed = new Set(live.map((m) => String(m && m.id).toLowerCase()));
    for (const entry of STATIC) {
      if (entry.id !== 'auto' && !listed.has(entry.id.toLowerCase())) byId.delete(entry.id);
    }
  }
  for (const entry of imageEntries()) {
    const existing = byId.get(entry.id);
    byId.set(entry.id, Object.assign({}, entry, existing || {}, { modelType: 'image' }));
  }
  return Array.from(byId.values());
}

function setLive(entries) {
  liveCache = { at: Date.now(), entries: Array.isArray(entries) ? entries : [] };
  return liveCache;
}

/** 回到未拉过目录的状态（登录前/测试用）。 */
function __reset() {
  liveCache = null;
}

function liveInfo() {
  return liveCache ? { at: liveCache.at, count: liveCache.entries.length } : null;
}

/** 当前可用目录；`stale` 表示实时刷新失败、返回的是上次缓存。 */
function current() {
  const base = merge(liveCache ? liveCache.entries : []);
  return {
    entries: base,
    asOf: liveCache ? liveCache.at : AS_OF_STATIC,
    source: liveCache ? 'live' : 'static',
    stale: false,
  };
}

function staleView() {
  const base = merge(liveCache ? liveCache.entries : []);
  return { entries: base, asOf: liveCache ? liveCache.at : AS_OF_STATIC, source: 'live', stale: true };
}

/** 按 id 找条目：先精确，再忽略大小写（上游同一模型大小写写法不一）。 */
function resolve(id) {
  const list = merge(liveCache ? liveCache.entries : []);
  const raw = String(id || '').trim();
  const exact = list.find((m) => m.id === raw);
  if (exact) return exact;
  const lower = raw.toLowerCase();
  return list.find((m) => m.id.toLowerCase() === lower) || null;
}

function displayNameOf(id) {
  const entry = resolve(id);
  return entry ? entry.name || entry.id : String(id || '');
}

/** 拼成宿主 `parseFetchedMetadata` 认的 OpenAI 模型形状。 */
function toOpenAI(entries) {
  return entries.map((m) => ({
    id: m.id,
    object: 'model',
    created: 0,
    owned_by: 'Loomy',
    name: m.name || m.id,
    display_name: m.name || m.id,
    model_type: m.modelType || 'chat',
    rate: m.rate || null,
    context_length: m.context == null ? undefined : m.context,
    context_window: m.context == null ? undefined : m.context,
    max_output_tokens: m.output == null ? undefined : m.output,
    tool_call: m.toolCall === true,
    supports_tools: m.toolCall === true,
    supports_vision: m.vision === true,
    supports_reasoning: m.reasoning === true,
    capabilities: {
      tools: m.toolCall === true,
      vision: m.vision === true,
      reasoning: m.reasoning === true,
      image_output: m.modelType === 'image',
    },
  }));
}

module.exports = {
  STATIC,
  IMAGE,
  AS_OF_STATIC,
  staticEntries,
  imageEntries,
  merge,
  setLive,
  __reset,
  liveInfo,
  current,
  staleView,
  resolve,
  displayNameOf,
  toOpenAI,
};