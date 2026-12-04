'use strict';

/**
 * DuMate 模型清单（渠道声明值，非可用性保证）。
 *
 * 来源：R227BOUT/magpie-dumate 的 models.default.json（2026-11-13，RanceLee 共享的 DuMate 安装快照），
 * 字段已映射成宿主 /v1/models 可解析的形状：context_length / max_output_tokens / tool_call / supports_vision。
 * 渠道声明 ≠ 账号一定有调用权限；调用失败按上游错误透传。
 */

const AS_OF = "2026-11-13";

const MODELS = [
  {
    "id": "deepseek-v4-flash-0731",
    "name": "deepseek-v4-flash-0731",
    "context": 200000,
    "output": 32000,
    "toolCall": true,
    "reasoning": false,
    "vision": false
  },
  {
    "id": "deepseek-v4-pro",
    "name": "deepseek-v4-pro",
    "context": 1000000,
    "output": 384000,
    "toolCall": true,
    "reasoning": false,
    "vision": false
  },
  {
    "id": "deepseek-v41-flash",
    "name": "deepseek-v41-flash",
    "context": 1000000,
    "output": 384000,
    "toolCall": true,
    "reasoning": true,
    "vision": true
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
    "name": "glm-53",
    "context": 1000000,
    "output": 128000,
    "toolCall": true,
    "reasoning": false,
    "vision": false
  },
  {
    "id": "glm-53-flash",
    "name": "glm-53-flash",
    "context": 1000000,
    "output": 128000,
    "toolCall": true,
    "reasoning": false,
    "vision": true
  },
  {
    "id": "kimi-k3",
    "name": "kimi-k3",
    "context": 1048576,
    "output": 1048576,
    "toolCall": true,
    "reasoning": false,
    "vision": true
  },
  {
    "id": "kimi-k31",
    "name": "kimi-k31",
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
    "vision": false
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
    "name": "qwen38-flash",
    "context": 983000,
    "output": 128000,
    "toolCall": true,
    "reasoning": false,
    "vision": true
  }
];

module.exports = { AS_OF, MODELS };
