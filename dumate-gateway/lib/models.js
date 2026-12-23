'use strict';

/**
 * DuMate 模型清单（渠道声明值，非可用性保证）。
 *
 * 来源：R227BOUT/magpie-dumate 的 models.default.json（2026-11-13，RanceLee 共享的 DuMate 安装快照），
 * 字段已映射成宿主 /v1/models 可解析的形状：context_length / max_output_tokens / tool_call / supports_vision。
 *
 * 2026-12-10 按 live `/gateway/apis/v1/models` 校对：列表接口返回 58 个 id，过滤内部/非聊天后 34 个；
 * 本表 22 个全部仍在售，另新增 glm-5、qwen4-max，并修正 qwen38-flash 的推理标记（live 为 switchable，
 * 实测先回 reasoning_content）。其余 live 新增模型（BG-5.6/BG-6 系 7 个、minimax-m4、glm-54、
 * doubao-seed-2-1-lite、ernie-v55-flash-preview）实测返回 400 `required headers invalid`：
 * 补 X-Dumate-Request-Id / traceparent / baggage / appbuilder 头均无效，差异只剩 X-Dumate-Device-Id，
 * 该项需要桌面客户端设备身份（Windows MachineGuid 派生），Android 端拿不到，故不录入——
 * 录了宿主会列出来但选中即 400。官方若放开设备校验，照 live 目录补即可。
 * 渠道声明 ≠ 账号一定有调用权限；调用失败按上游错误透传。
 * 会员限制（2026-12-20 免费档 live `/gateway/apis/v1/models` 实测 42 个，静态 24 个缺 7 个）：
 * deepseek-v4-flash-0731 / deepseek-v4-pro / deepseek-v41-flash / glm-53 / glm-53-flash /
 * kimi-k3 标 memberOnly；ernie-4.5-turbo-vl-32k 缺权限但 PR #22 已映射到 model-text 自动路由（不标）。
 * 其余免费档可用（实测 glm-5、doubao、dm-auto、kimi-k31、qwen3.5-27b 均 200）。
 *
 * 名称映射：`id` 是搭子上游真实 id，`name` 是对外暴露的模型名（宿主模型目录按 models.dev id
 * 匹配上下文/能力，所以能对上的条目改用标准名，聊天请求进来时再反查回 `id` 发上游）。
 * 目录里没有对应条目的模型，`name` 保持与 `id` 相同。
 */

const AS_OF = "2026-12-10";

const MODELS = [
  {
    "id": "deepseek-v4-flash-0731",
    "name": "deepseek-v4-flash-0731",
    "context": 200000,
    "output": 32000,
    "toolCall": true,
    "reasoning": false,
    "vision": false,
    "memberOnly": true
  },
  {
    "id": "deepseek-v4-pro",
    "name": "deepseek-v4-pro",
    "context": 1000000,
    "output": 384000,
    "toolCall": true,
    "reasoning": false,
    "vision": false,
    "memberOnly": true
  },
  {
    "id": "deepseek-v41-flash",
    "name": "deepseek-v4.1-flash",
    "context": 1000000,
    "output": 384000,
    "toolCall": true,
    "reasoning": true,
    "vision": true,
    "memberOnly": true
  },
  {
    "id": "dm-auto-model/mm.L0",
    "name": "dm-auto-model/mm.L0",
    "context": 1000000,
    "output": 384000,
    "toolCall": true,
    "reasoning": false,
    "vision": true
  },
  {
    "id": "dm-auto-model/mm.L1",
    "name": "dm-auto-model/mm.L1",
    "context": 1000000,
    "output": 384000,
    "toolCall": true,
    "reasoning": false,
    "vision": true
  },
  {
    "id": "dm-auto-model/mm.L2",
    "name": "dm-auto-model/mm.L2",
    "context": 1000000,
    "output": 384000,
    "toolCall": true,
    "reasoning": false,
    "vision": true
  },
  {
    "id": "dm-auto-model/text.L0",
    "name": "dm-auto-model/text.L0",
    "context": 1000000,
    "output": 384000,
    "toolCall": true,
    "reasoning": false,
    "vision": true
  },
  {
    "id": "dm-auto-model/text.L1",
    "name": "dm-auto-model/text.L1",
    "context": 1048576,
    "output": 1048576,
    "toolCall": true,
    "reasoning": false,
    "vision": true
  },
  {
    "id": "dm-auto-model/text.L2",
    "name": "dm-auto-model/text.L2",
    "context": 983000,
    "output": 128000,
    "toolCall": true,
    "reasoning": false,
    "vision": true
  },
  {
    "id": "doubao-seed-2-0-pro",
    "name": "doubao-seed-2-0-pro",
    "context": 200000,
    "output": 32000,
    "toolCall": true,
    "reasoning": false,
    "vision": false
  },
  {
    "id": "ernie-4.5-turbo-vl-32k",
    "name": "ernie-4.5-turbo-vl-32k",
    "context": 200000,
    "output": 32000,
    "toolCall": true,
    "reasoning": false,
    "vision": false
  },
  {
    "id": "glm-53",
    "name": "glm-5.3",
    "context": 1000000,
    "output": 128000,
    "toolCall": true,
    "reasoning": false,
    "vision": false,
    "memberOnly": true
  },
  {
    "id": "glm-53-flash",
    "name": "glm-5.3-flash",
    "context": 1000000,
    "output": 128000,
    "toolCall": true,
    "reasoning": false,
    "vision": true,
    "memberOnly": true
  },
  {
    "id": "kimi-k3",
    "name": "kimi-k3",
    "context": 1048576,
    "output": 1048576,
    "toolCall": true,
    "reasoning": false,
    "vision": true,
    "memberOnly": true
  },
  {
    "id": "kimi-k31",
    "name": "kimi-k3.1-pro",
    "context": 1048576,
    "output": 1048576,
    "toolCall": true,
    "reasoning": false,
    "vision": true
  },
  {
    "id": "model-text",
    "name": "model-text",
    "context": 1000000,
    "output": 384000,
    "toolCall": true,
    "reasoning": false,
    "vision": true
  },
  {
    "id": "qwen2.5-vl-32b-instruct",
    "name": "qwen2.5-vl-32b-instruct",
    "context": 200000,
    "output": 32000,
    "toolCall": true,
    "reasoning": false,
    "vision": true
  },
  {
    "id": "qwen3.5-27b",
    "name": "qwen3.5-27b",
    "context": 200000,
    "output": 32000,
    "toolCall": true,
    "reasoning": false,
    "vision": false
  },
  {
    "id": "qwen3.5-35b-a3b",
    "name": "qwen3.5-35b-a3b",
    "context": 200000,
    "output": 32000,
    "toolCall": true,
    "reasoning": false,
    "vision": false
  },
  {
    "id": "qwen3.5-397b-a17b",
    "name": "qwen3.5-397b-a17b",
    "context": 200000,
    "output": 32000,
    "toolCall": true,
    "reasoning": false,
    "vision": false
  },
  {
    "id": "qwen3.8-max",
    "name": "qwen3.8-max",
    "context": 983000,
    "output": 128000,
    "toolCall": true,
    "reasoning": false,
    "vision": true
  },
  {
    "id": "qwen38-flash",
    "name": "qwen3.8-flash",
    "context": 983000,
    "output": 128000,
    "toolCall": true,
    "reasoning": true,
    "vision": true
  },
  {
    "id": "qwen4-max",
    "name": "qwen4-max",
    "context": 983000,
    "output": 128000,
    "toolCall": true,
    "reasoning": true,
    "vision": true
  },
  {
    "id": "glm-5",
    "name": "glm-5",
    "context": 1000000,
    "output": 128000,
    "toolCall": true,
    "reasoning": false,
    "vision": false
  }
];

// 暴露名与上游 id 都可能出现在请求里（旧客户端缓存过原名）：大小写不敏感，双向可查。
const BY_KEY = new Map();
for (const model of MODELS) {
  BY_KEY.set(model.id.toLowerCase(), model);
  BY_KEY.set(String(model.name || model.id).toLowerCase(), model);
}

/** 按请求里的模型名（upstream id 或暴露名）查条目；查不到返回 null。 */
function resolveModel(raw) {
  return BY_KEY.get(String(raw || '').trim().toLowerCase()) || null;
}

/** 请求模型名 → 发给搭子上游的真实 id；查不到回落第一条（与旧行为一致）。 */
function upstreamIdOf(raw, fallback = MODELS[0].id) {
  const model = resolveModel(raw);
  return model ? model.id : fallback;
}

/** 上游 id → 对外暴露名；查不到原样返回。 */
function displayNameOf(id) {
  const model = resolveModel(id);
  return model ? (model.name || model.id) : String(id || '');
}

module.exports = { AS_OF, MODELS, resolveModel, upstreamIdOf, displayNameOf };
