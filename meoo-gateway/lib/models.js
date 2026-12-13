'use strict';

/**
 * 模型目录。
 *
 * 与 dumate 的静态清单不同，Meoo 的模型目录来自项目 AK 动态拉取
 * （`api.meoo.host/.../models`），所以这里做成「拉取 → 规整 → 缓存 → 失效重试」，
 * 而不是硬编码表。
 *
 * 对外统一成宿主 /v1/models 能解析的形状；模型 ID 用 `模型名@Meoo（秒悟）`
 * 形式回给宿主，避免和别的供应商同名合并。请求进来时剥掉后缀再用真实 id 发上游。
 *
 * 缓存随账号集合/有效性变化自动失效（signature），另加 TTL 兜底。
 */

const OWNER = 'Meoo（秒悟）';
const CACHE_TTL_MS = 5 * 60 * 1000;

let cache = { sig: '', data: [], at: 0 };

/** 规整 provider.fetchModels 的输出为内部条目。 */
function normalize(list) {
  const out = [];
  const seen = new Set();
  for (const m of Array.isArray(list) ? list : []) {
    if (!m || typeof m !== 'object') continue;
    const id = String(m.id || '').trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: String(m.name || id),
      contextWindow: Number(m.contextWindow) || 0,
      maxOutput: Number(m.maxOutput) || 0,
      supportsTools: m.supportsTools === true,
      supportsReasoning: m.supportsReasoning === true,
      supportsVision: m.supportsVision === true,
    });
  }
  return out;
}

/** 缓存签名：账号集合 + 有效性变化时失效。 */
function signature(accountsList) {
  return (accountsList || [])
    .map((a) => `${a.uid}:${a.valid || ''}:${a.enabled !== false ? 1 : 0}`)
    .join('|');
}

/**
 * 取模型目录（带缓存）。
 *
 * @param {object} deps { accountsList, fetchModels, allowList }
 * @param {object} [opts] { force }
 * @returns {Promise<{models:Array, fromCache:boolean, error?:string}>}
 */
async function getCatalog(deps, opts) {
  const options = opts || {};
  const sig = signature(deps.accountsList);
  if (!options.force && cache.sig === sig && Date.now() - cache.at < CACHE_TTL_MS) {
    return { models: cache.data, fromCache: true };
  }
  let models = [];
  let error;
  try {
    const raw = await deps.fetchModels();
    models = normalize(raw);
    // 白名单：勾了就只留勾选的原始 id；没勾（空）全放行
    const allow = Array.isArray(deps.allowList) ? deps.allowList : [];
    if (allow.length > 0) models = models.filter((m) => allow.includes(m.id));
    // 只有成功拉到才写缓存，失败保留旧缓存不清空（上游抖动一次不该让列表空掉）
    cache = { sig, data: models, at: Date.now() };
  } catch (e) {
    error = e.message || String(e);
    // 失败：有旧缓存就先用旧的（标记 fromCache），没有就返回空 + error
    if (cache.data.length > 0) return { models: cache.data, fromCache: true, error };
    return { models: [], fromCache: false, error };
  }
  return { models, fromCache: false };
}

/** 内部条目 → 宿主 /v1/models 条目。 */
function toHostModel(m) {
  return {
    id: `${m.id}@${OWNER}`,
    object: 'model',
    created: 0,
    owned_by: OWNER,
    provider: 'meoo',
    name: m.name || m.id,
    internal_id: m.id,
    context_length: m.contextWindow || 0,
    context_window: m.contextWindow || 0,
    max_context_tokens: m.contextWindow || 0,
    max_output_tokens: m.maxOutput || 0,
    capabilities: {
      tools: m.supportsTools === true,
      tool_calls: m.supportsTools === true,
      reasoning: m.supportsReasoning === true,
      thinking: m.supportsReasoning === true,
      vision: m.supportsVision === true,
    },
    supports_tools: m.supportsTools === true,
    supports_reasoning: m.supportsReasoning === true,
    supports_vision: m.supportsVision === true,
  };
}

/** 剥掉 `@Meoo（秒悟）` 后缀（或任意 `@昵称`），返回真实 model id。 */
function stripOwnerSuffix(raw) {
  const text = String(raw || '');
  const at = text.lastIndexOf('@');
  return at > 0 ? text.slice(0, at) : text;
}

/** 清缓存（配置变化、手动刷新时用）。 */
function clearCache() {
  cache = { sig: '', data: [], at: 0 };
}

module.exports = {
  OWNER,
  CACHE_TTL_MS,
  normalize,
  getCatalog,
  toHostModel,
  stripOwnerSuffix,
  clearCache,
};
