# 豆包姐网关（liulei92.doubao-jie-gateway）

把豆包工作（Doubao Work）账号接成本地 OpenAI 兼容网关，供 AiVerse 的聊天与生图调用。
支持多账号池、额度查询、Responses API、Seedream 绘画与聊天的工具调用。

## 上手

1. 插件页「添加账号」→「WebView 登录」：在登录页完成登录并点右上角「保存」，插件会验证 UID 与昵称后再保存凭据；
   网页登录不可用时用「粘贴 Cookie」兜底（需含 `sessionid` 或 `sessionid_ss`）。
2. 宿主里使用内置提供商「豆包姐网关（插件内置）」，默认地址 `http://127.0.0.1:6768/v1`。
3. 到提供商页拉取模型列表。

## 端点与功能

- `/v1/models`：工作模式模型基线（16 个）与账号动态目录取并集，含倍率 / 能力 / 推理强度；在线菜单的 `context_length_config` 含 `1m` 的模型声明 1000000 上下文，请求时带 `memory_profile_key: "1m"`
- `/v1/chat/completions`：非流式与 SSE，支持 reasoning、工具调用、usage、图片输入；
  图片支持 data URL / http(s) / 本地路径，四步上传（`prepare_upload` → `ApplyImageUpload` → 直传 TOS → `CommitImageUpload`，S3 V4 签名）后以 `attachment_block` 随消息发送；
  带 tools 的请求先判形态——纯文本立刻逐块转发，工具 JSON 收完整再解析；
  会话复用：按最后一条 assistant 之前的历史前缀（剥掉 `<system-reminder>`）加模型/模式/提示词工具指纹缓存豆包 conversation_id，TTL 2 小时、每账号最多 32 条，命中只发本轮增量，失败或淘汰时删服务端临时会话
- `/v1/responses`：非流式与 SSE
- `/v1/images/generations`：Seedream 5.5（`doubao-draw`），支持 `n` / `size` / `quality` / `response_format`；
  `size`、`quality` 是提示词软约束，不是上游原生参数
- `/v1/quota`：只读额度汇总（订阅、活动赠送、企业窗口、额度卡、签到状态）；不代签
- `/health`

## 账号与调度

- 账号启停、复检、删除、排序（置顶 / 上移 / 下移）；账号「更多」抽屉支持「复制登录凭证」
- 调度策略：显示顺序 / 轮转 / 额度优先；同账号上游请求 FIFO 串行
- 401 标记登录失效；429 / 403 / 5xx / 超时按账号或模型进入冷却，冷却可在账号行展开查看并重置

## 设置

- 端口（默认 6768）、允许局域网访问（监听 `0.0.0.0`）、自动启动、调度策略、限流冷却（1–1440 分钟）、
  上游首字节超时（1–900 秒，默认 300，只卡首帧）、复用会话精简发送（默认开，限本轮原文加短提醒）、访问密钥
- 凭据只存宿主 `host.secrets`，普通元数据只存引用
- 日志：系统 / 请求两个页签，JSONL 持久化；请求日志含耗时、首字耗时（ttftMs）与 token（↑in ↓out）；总耗时 ≥10 秒的聊天请求另记一行分段耗时（sessionReady / upstreamHeaders / upstreamFirstDelta）

## 测试

```bash
node test/harness.mjs
```

离线 harness（临时数据目录）：账号与凭据存储、模型目录、聊天非流式与流式、工具调用解析、
图片四步上传、会话复用与清理、Responses、生图参数映射、额度、账号池策略、配置页结构检查。不联网、不消耗额度。

## 许可

MIT。核心协议移植自 [miaocell/magpie-doubao-work-auth](https://github.com/miaocell/magpie-doubao-work-auth)，
原始版权声明见 `LICENSE`。
