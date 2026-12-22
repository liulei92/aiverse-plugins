'use strict';

const EFFORT_NAMES = Object.freeze({ 3: 'low', 4: 'medium', 5: 'high', 6: 'xhigh', 7: 'max', 8: 'auto' });

const FALLBACK_MENU = {
  modeId: '3',
  agentMode: 1,
  models: [
    { key: '9', name: '自动', itemId: 9, window: 256000, levels: [3, 8, 5], defaultLevel: 8, tag: '小额免费', vision: false, toolCall: true },
    { key: 'seed-lite-7b', name: '豆包 2.1 Lite', itemId: 10001, window: 256000, levels: [3, 4, 5], defaultLevel: 5, tag: '限时优惠 0.01x', vision: false, toolCall: true },
    { key: '5', id: 'doubao-2.1-pro', name: '豆包 2.1 Pro', itemId: 5, window: 256000, levels: [3, 4, 5], defaultLevel: 5, tag: '0.65x', vision: false, toolCall: true },
    { key: 'person-deepseek-v4-1-flash-261017', id: 'deepseek-v4.1-flash', name: 'DeepSeek V4.1 Flash', itemId: 10001, window: 300000, levels: [3, 4, 5, 6, 7], defaultLevel: 5, tag: '限时优惠 0.01x', vision: false, toolCall: true },
    { key: 'person-kimi-k3-1-pro-261111', id: 'kimi-k3.1-pro', name: 'Kimi K3.1 Pro', itemId: 10001, window: 300000, levels: [3, 4, 5, 6, 7], defaultLevel: 5, tag: '0.95x', vision: false, toolCall: true },
    { key: 'person-kimi-k3-1-pro-highspeed-261111', id: 'kimi-k3.1-pro-fast', name: 'Kimi K3.1 Pro 高速', itemId: 10001, window: 300000, levels: [3, 4, 5, 6, 7], defaultLevel: 5, tag: '1.44x', vision: false, toolCall: true },
    { key: 'person-kimi-k3-261111', id: 'kimi-k3', name: 'Kimi K3', itemId: 10001, window: 300000, levels: [3, 4, 5, 6, 7], defaultLevel: 5, tag: '1.48x', vision: false, toolCall: true },
    { key: 'person-glm-5-4', id: 'glm-5.4', name: 'GLM 5.4', itemId: 10001, window: 300000, levels: [3, 5, 7], defaultLevel: 5, tag: '0.80x', vision: false, toolCall: true },
    { key: 'person-glm-5-3-261111', id: 'glm-5.3', name: 'GLM 5.3', itemId: 10001, window: 300000, levels: [3, 5, 7], defaultLevel: 5, tag: '0.80x', vision: false, toolCall: true },
    { key: 'person-glm-5-3-flash-261111', id: 'glm-5.3-flash', name: 'GLM 5.3 Flash', itemId: 10001, window: 300000, levels: [3, 5, 7], defaultLevel: 5, tag: '0.08x', vision: false, toolCall: true },
    { key: 'person-deepseek-v4-pro-ga-260813', id: 'deepseek-v4-pro', name: 'DeepSeek V4 Pro', itemId: 10001, window: 300000, levels: [3, 4, 5, 6, 7], defaultLevel: 5, tag: '0.46x', vision: false, toolCall: true },
    { key: 'person-qwen4-max', id: 'qwen-4-max', name: 'Qwen4 Max', itemId: 10001, window: 300000, levels: [3, 5, 7], defaultLevel: 5, tag: '0.47x', vision: true, toolCall: true },
    { key: 'person-qwen3-8-max', id: 'qwen-3.8-max', name: 'Qwen3.8 Max', itemId: 10001, window: 300000, levels: [3, 5, 7], defaultLevel: 5, tag: '0.74x', vision: false, toolCall: true },
    { key: 'person-qwen3-8-flash', id: 'qwen-3.8-flash', name: 'Qwen3.8 Flash', itemId: 10001, window: 300000, levels: [3, 5, 7], defaultLevel: 5, tag: '0.05x', vision: false, toolCall: true },
    { key: 'person-mimo-v2-6-pro', id: 'mimo-v2.6-pro', name: 'MiMo V2.6 Pro', itemId: 10001, window: 300000, levels: [3, 5, 7], defaultLevel: 5, tag: '0.07x', vision: false, toolCall: true },
    { key: 'person-mimo-v2-6-flash', id: 'mimo-v2.6-flash', name: 'MiMo V2.6 Flash', itemId: 10001, window: 300000, levels: [3, 5, 7], defaultLevel: 5, tag: '0.03x', vision: false, toolCall: true },
  ],
};

const STABLE_IDS = {
  'person-qwen4-max': 'qwen-4-max',
  'person-qwen-4-max': 'qwen-4-max',
  'person-qwen3-8-max': 'qwen-3.8-max',
  'person-qwen-3.8-max': 'qwen-3.8-max',
  'person-qwen3-8-flash': 'qwen-3.8-flash',
  'person-qwen-3.8-flash': 'qwen-3.8-flash',
  'person-glm-5-4': 'glm-5.4',
  'person-glm-5.4': 'glm-5.4',
  'person-glm-5-3': 'glm-5.3',
  'person-glm-5.3': 'glm-5.3',
  'person-glm-5-3-flash': 'glm-5.3-flash',
  'person-glm-5.3-flash': 'glm-5.3-flash',
  'person-kimi-k3': 'kimi-k3',
  'person-kimi-k3-1-pro': 'kimi-k3.1-pro',
  'person-kimi-k3.1-pro': 'kimi-k3.1-pro',
  'person-kimi-k3-1-pro-highspeed': 'kimi-k3.1-pro-fast',
  'person-deepseek-v4-pro-ga': 'deepseek-v4-pro',
  'person-deepseek-v4-pro': 'deepseek-v4-pro',
  'person-deepseek-v4-1-flash': 'deepseek-v4.1-flash',
  'person-deepseek-v4.1-flash': 'deepseek-v4.1-flash',
};

const ONE_MILLION_CONTEXT = 1_000_000;
const ONE_MILLION_KEY_PATTERNS = [
  /^person-deepseek-v4[.-]1-flash(?:-|$)/,
  /^person-deepseek-v4-pro(?:-|$)/,
  /^person-glm-5[.-]3(?:-flash)?(?:-|$)/,
  /^person-glm-5[.-]4(?:-|$)/,
  /^person-kimi-k3(?:[.-]1-pro(?:-highspeed)?)?(?:-|$)/,
  /^person-mimo-v2[.-]6-flash(?:-|$)/,
  /^person-qwen4-max(?:-|$)/,
];
const ONE_MILLION_IDS = new Set(['deepseek-v4.1-flash', 'deepseek-v4-pro']);

function readRate(tags) {
  for (const tag of Array.isArray(tags) ? tags : []) {
    const text = String(tag?.text ?? tag ?? '')
      .replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0))
      .replace(/．/g, '.')
      .replace(/[ｘＸ]/g, 'x')
      .trim();
    const match = text.match(/(\d+(?:\.\d+)?)\s*[xX×倍]/);
    if (match) return { rate: Number(match[1]), free: Number(match[1]) === 0, text };
    if (/免费/.test(text)) return { free: true, text };
  }
  return { text: '' };
}

function slugify(name, key) {
  const direct = STABLE_IDS[key];
  if (direct) return direct;
  const bare = String(key).replace(/-(261017|261111|260813|261010|\d{6})$/, '');
  if (STABLE_IDS[bare]) return STABLE_IDS[bare];
  if (/^\d+$/.test(String(key))) return ({ 5: 'pro', 9: 'auto' }[key] || `mode-${key}`);
  return String(bare).replace(/^person-/, '').replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase().replace(/^-+|-+$/g, '') ||
    String(name).replace(/[^a-zA-Z0-9]+/g, '-').toLowerCase().replace(/^-+|-+$/g, 'model');
}

function toEntry(item, modeId, modeAgentMode) {
  if (item?.subscribe_config?.need_upgrade || item?.needUpgrade) return null;
  const key = String(item?.model_item_key ?? item?.key ?? '');
  if (!key) return null;
  const modes = Array.isArray(item.conversation_mode_list) ? item.conversation_mode_list : item.modes;
  if (Array.isArray(modes) && modes.length && !modes.includes('office')) return null;
  const name = String(item.name ?? key);
  const id = String(item.id || slugify(name, key));
  if (!id) return null;
  const rawLevels = Array.isArray(item.reasoning_effort_config?.option_list)
    ? item.reasoning_effort_config.option_list.map((x) => x.level)
    : (Array.isArray(item.levels) ? item.levels : []);
  const levels = {};
  for (const level of rawLevels) if (EFFORT_NAMES[level] && levels[EFFORT_NAMES[level]] == null) levels[EFFORT_NAMES[level]] = level;
  const window = Number(item.model_extra_params?.total_window_size ?? item.window ?? 0);
  const extra = { ...(item.model_extra_params ?? {}) };
  if (!extra.total_window_size && Number.isSafeInteger(window) && window > 0) extra.total_window_size = String(window);
  if (!extra.memory_profile) extra.memory_profile = window >= 300000 ? '300k_230' : '256k';
  const rate = readRate(item.tag_list || (item.tag ? [{ text: item.tag }] : []));
  const lengthOptions = Array.isArray(item.context_length_config?.option_list) ? item.context_length_config.option_list : undefined;
  const oneMillion = lengthOptions
    ? lengthOptions.some((option) => option?.key === '1m')
    : (ONE_MILLION_IDS.has(id) || ONE_MILLION_KEY_PATTERNS.some((re) => re.test(key)));
  return {
    id,
    name,
    key,
    itemId: Number(item.item_id ?? item.itemId ?? 0),
    modeId: String(modeId ?? ''),
    agentMode: Number(item.agent_mode ?? item.agentMode ?? modeAgentMode ?? 1),
    extraParams: extra,
    ...(oneMillion ? { memoryProfileKey: '1m' } : {}),
    context: oneMillion ? ONE_MILLION_CONTEXT : (Number.isSafeInteger(window) && window > 0 ? window : 0),
    output: Number(item.max_output_tokens ?? item.output ?? 0),
    levels,
    defaultEffort: EFFORT_NAMES[item.reasoning_effort_config?.default_level ?? item.defaultLevel] || Object.keys(levels)[0] || '',
    rate: rate.rate,
    free: rate.free === true,
    rateText: rate.text,
    vision: item.vision === true || item.supportsVision === true,
    toolCall: item.toolCall !== false,
    reasoning: Object.keys(levels).length > 0,
  };
}

function parseModels(payload) {
  const data = payload?.data ?? payload;
  const conf = data?.modeSelectData?.menuConfV2 ?? data?.menuConfV2;
  const modes = conf?.mode_list?.item_list;
  if (!Array.isArray(modes)) return null;
  const work = modes.find((m) => m.default_conversation_mode === 'office' && Array.isArray(m.model_list?.item_list));
  if (!work) return null;
  const result = new Map();
  for (const item of work.model_list.item_list) {
    const entry = toEntry(item, work.mode_id, work.agent_mode);
    if (entry && !result.has(entry.id)) result.set(entry.id, entry);
  }
  return result.size ? result : null;
}

function endOfObject(source, start) {
  let depth = 0; let quoted = false; let escaped = false;
  for (let i = start; i < source.length; i += 1) {
    const c = source[i];
    if (escaped) { escaped = false; continue; }
    if (quoted && c === '\\') { escaped = true; continue; }
    if (c === '"') { quoted = !quoted; continue; }
    if (quoted) continue;
    if (c === '{') depth += 1;
    if (c === '}' && --depth === 0) return i + 1;
  }
  return -1;
}

function parseSsrModels(html) {
  if (typeof html !== 'string') return null;
  for (const marker of ['"modeSelectData"', '"menuConfV2"']) {
    let at = 0;
    for (;;) {
      const found = html.indexOf(marker, at);
      if (found < 0) break;
      at = found + marker.length;
      let i = at;
      while (/\s/.test(html[i] || '')) i += 1;
      if (html[i++] !== ':') continue;
      while (/\s/.test(html[i] || '')) i += 1;
      if (html[i] !== '{') continue;
      const end = endOfObject(html, i);
      if (end < 0) continue;
      try {
        const data = JSON.parse(html.slice(i, end));
        const parsed = marker === '"modeSelectData"' ? parseModels({ modeSelectData: data }) : parseModels({ menuConfV2: data });
        if (parsed) return parsed;
      } catch {}
      at = end;
    }
  }
  return null;
}

function fallbackModels() {
  const result = new Map();
  for (const item of FALLBACK_MENU.models) {
    const entry = toEntry(item, FALLBACK_MENU.modeId, FALLBACK_MENU.agentMode);
    if (entry && !result.has(entry.id)) result.set(entry.id, entry);
  }
  return result;
}

function mergeCatalogs(...catalogs) {
  const result = new Map();
  for (const catalog of catalogs) for (const [id, model] of catalog || []) if (!result.has(id)) result.set(id, model);
  return result;
}

const DRAW_MODEL = Object.freeze({
  id: 'doubao-draw',
  name: '豆包绘画（Seedream 5.5，工作）',
  key: '9',
  itemId: 9,
  modeId: '3',
  agentMode: 1,
  context: 256000,
  output: 0,
  levels: { auto: 8 },
  defaultEffort: 'auto',
  level: 8,
  extraParams: { total_window_size: '256000' },
  rate: undefined,
  free: false,
  rateText: '按图计费',
  vision: false,
  toolCall: false,
  reasoning: false,
  kind: 'image',
  imageGeneration: true,
  source: 'builtin',
  sourceText: '内置绘画模型',
});

const DRAW_ALIASES = Object.freeze({
  'doubao-draw': 'doubao-draw',
  seedream: 'doubao-draw',
  'seedream-5.5': 'doubao-draw',
  'seedream-5-5': 'doubao-draw',
  draw: 'doubao-draw',
  image: 'doubao-draw',
  'doubao-image': 'doubao-draw',
  painting: 'doubao-draw',
});

function resolveDrawModel(name) {
  const raw = String(name || '').trim().toLowerCase();
  if (!raw) return null;
  return DRAW_ALIASES[raw] === DRAW_MODEL.id ? DRAW_MODEL : null;
}

function drawPublicEntry() {
  return {
    id: DRAW_MODEL.id,
    name: DRAW_MODEL.name,
    context: DRAW_MODEL.context,
    output: DRAW_MODEL.output,
    rate: DRAW_MODEL.rate,
    rateText: DRAW_MODEL.rateText,
    reasoning: DRAW_MODEL.reasoning,
    vision: DRAW_MODEL.vision,
    toolCall: DRAW_MODEL.toolCall,
    internal_id: DRAW_MODEL.key,
    kind: DRAW_MODEL.kind,
    source: DRAW_MODEL.source,
    sourceText: DRAW_MODEL.sourceText,
    capabilities: { image_generation: true, image_output: true },
  };
}

function drawOpenAiEntry() {
  return {
    id: DRAW_MODEL.id,
    object: 'model',
    created: 0,
    owned_by: 'Doubao Work',
    name: DRAW_MODEL.name,
    display_name: DRAW_MODEL.name,
    internal_id: DRAW_MODEL.key,
    context_length: DRAW_MODEL.context,
    context_window: DRAW_MODEL.context,
    max_context_tokens: DRAW_MODEL.context,
    max_output_tokens: DRAW_MODEL.output,
    tool_call: false,
    supports_tools: false,
    supports_vision: false,
    supports_reasoning: false,
    supports_image_output: true,
    image_generation: true,
    kind: DRAW_MODEL.kind,
    capabilities: { tools: false, vision: false, reasoning: false, image_output: true, image_generation: true },
    rate_text: DRAW_MODEL.rateText,
    source: DRAW_MODEL.source,
    source_text: DRAW_MODEL.sourceText,
  };
}

function publicModels(catalog, { includeImage = true } = {}) {
  const result = [...(catalog || [])].map(([id, model]) => ({
    id,
    name: model.name,
    context: model.context,
    output: model.output,
    rate: model.free ? 0 : model.rate,
    rateText: model.rateText,
    reasoning: model.reasoning,
    vision: model.vision,
    toolCall: model.toolCall,
    internal_id: model.key,
    kind: 'chat',
  }));
  if (includeImage) result.push(drawPublicEntry());
  return result;
}

function openAiModels(catalog, { includeImage = true } = {}) {
  const result = publicModels(catalog, { includeImage: false }).map((model) => ({
    id: model.id,
    object: 'model',
    created: 0,
    owned_by: 'Doubao Work',
    name: model.name,
    internal_id: model.internal_id,
    context_length: model.context,
    context_window: model.context,
    max_context_tokens: model.context,
    max_output_tokens: model.output,
    tool_call: model.toolCall,
    supports_tools: model.toolCall,
    supports_vision: model.vision,
    supports_reasoning: model.reasoning,
    capabilities: { tools: model.toolCall, vision: model.vision, reasoning: model.reasoning, image_output: false, image_generation: false },
    rate: model.rate,
    rate_text: model.rateText,
    kind: 'chat',
    source: 'catalog',
  }));
  if (includeImage) result.push(drawOpenAiEntry());
  return result;
}

const BASELINE = fallbackModels();
module.exports = {
  EFFORT_NAMES,
  FALLBACK_MENU,
  BASELINE,
  DRAW_MODEL,
  DRAW_ALIASES,
  resolveDrawModel,
  readRate,
  parseModels,
  parseSsrModels,
  fallbackModels,
  mergeCatalogs,
  publicModels,
  openAiModels,
  _internal: { slugify, toEntry, endOfObject },
};
