# WorkBuddy 网关（liulei92.workbuddy-gateway）

把 WorkBuddy（腾讯 CodeBuddy / workbuddy.ai 桌面 agent）的订阅账号接成本地 OpenAI 兼容网关，供 AiVerse 聊天直接调用。
支持多账号池、令牌自动续期、模型目录、额度查看、每日签到与请求日志。

> 重要：**同一个 WorkBuddy 账号不要在多端同时使用**（桌面端与插件各持一个 refresh token 会互相轮转顶掉，导致掉线）。插件页账号页顶部也有同样提示。

## 侧载后的三步

1. 在插件页「账号 → 添加账号」里登录或导入：优先「浏览器登录」（系统浏览器打开授权页，页面自动轮询入池，最多等 5 分钟），也可以粘贴凭证（支持批量，区域可选「全部（自动识别）」）或填 API Key；粘贴的备份若是以 `workbuddy` / `workbuddy-ai`（含 `workbuddy-1` 这类编号副本）作键的混合 provider map，只会导入所选区域对应的条目，另一构建的凭证在刷新前被拒绝，凭证自带 domain 时以 domain 为准。
   导入/登录会刷新一次凭证，**会顶掉原客户端的登录态**；请先在原客户端退出或接受掉线。
   桌面端 5.6+ 加密的 `.info` 文件无法解密，请改用浏览器登录。
2. 宿主「提供商 → WorkBuddy（插件内置）」的 API Key **必须非空**（空值拉不到模型列表）。插件默认不开访问校验，随便填一个值（比如 `workbuddy`）即可；想加一道锁就到插件「设置 → 访问密钥」生成，再填同一个。
3. 在提供商里拉取模型列表。国内模型直接用 id，国际模型带 `global:` 前缀（如 `global:glm-5.3`）。目录来自上游实时配置，附带上下文/输出/图片/effort/倍率/免费标记与「（国内）/（国际）」展示名。

## 运行参数

- 默认监听 `127.0.0.1:8957`；启动时若端口被占，先探测 `/health`：占用者是同一插件同一数据目录的旧进程（如宿主热重载后未退出的旧实例）就自动结束并接管端口，是另一个实例（正式版/另一份开发版）或被其它程序占用则报错（可在设置页改端口）；设置页可开「允许局域网访问」，改为监听 `0.0.0.0` 并显示可复制的局域网地址
- 端点：`GET /health`（无鉴权）、`GET /v1/models`、`GET /v1/me`、`POST /v1/chat/completions`、`POST /v1/messages`、`POST /v1/messages/count_tokens`（404，宿主回落估算）
- 鉴权：`Authorization: Bearer` 与 `x-api-key` 都收；访问密钥为空时放行
- 供应商只有一个 `workbuddy-local`（OpenAI 格式，`http://127.0.0.1:8957/v1`）。国内 Claude 模型（`claude-*`）通过 `/v1/chat/completions` 调用时，网关内部转成 Anthropic Messages 请求发上游 `/v1/messages`，再把流式/非流式响应转回 OpenAI 格式（含 tools/tool_result/usage/reasoning_content）
- `/v1/messages` 直接透传仅支持国内版 Claude 模型，非 Claude 或国际版返回 400 提示改用 chat；无签名 thinking 块会被清掉（上游 11159 会整单拒），带签名原样保留；遇 11159 自动丢全部 thinking 重试一次
- 区域路由：裸模型 id 走国内，`global:` 前缀走国际；归属区域没有可用账号时直接拒绝（`region_unavailable`），不跨区打
- 调度策略：顺序（默认）/ 轮转 / 额度优先 / 临期优先，可在设置页切换；额度优先按剩余积分从多到少、临期优先按剩余积分最早到期先用（未查过额度的账号排后），这两种策略选号时会对无缓存或超 10 分钟的账号后台节流刷新额度（每账号最小间隔 5 分钟、不阻塞请求，其它策略不刷新）；会话粘性默认开（按 `X-AiCode-Session-Id` 或 `user` / 首条 user 消息哈希，LRU 持久化到 `state.json`）；同账号请求按 FIFO 串行
- 429 按上游 reset 时长做模型级冷却；5xx/网络错误账号冷却 60 秒；403 剔除该账号该模型并换号；14018（额度耗尽）账号冷却 5 分钟并换号；11166（模型已下线）直接返回下线提示（含 replacement，错误码 `model_not_found`）并从 `/v1/models` 隐藏该模型（内存记 7 天，成功应答后恢复），不换号不冷却账号；单次请求最多换号数默认 3
- 令牌：到期前 1 分钟刷新；每次刷新轮转 refresh token 并立即落盘（单飞、失败重试 3 次）；带 `invalid_token` 或 WorkBuddy 错误码的 401 才强制续期重试一次；**裸 401（HTML 页 / JSON 无 code / 空体，既无 `invalid_token` 也无错误码）不消耗 refresh token**（只换已保存的另一个 access 试一次，都没有就报错并保留登录态）；登录失效只认 `invalid_grant` / `revoked`，其他续期失败按 1/2/4/8/16 分钟退避，同文案连续 6 次或累计 12 次停止重试
- 超时：上游首字节 300 秒，非流式聚合总超时 600 秒；客户端断开取消上游请求并记 499
- 模型目录：实时拉取 `/v3/config`（按区域/企业，缓存 10 分钟，过期后台刷新，失败保留旧目录 1 分钟），失败用内置快照兜底；企业账号追加 console custom 模型；API Key 仅 `ck_`/`pt_` 前缀拉实时目录；某个区域没有可用账号（已启用且未失效）时不返回也不拉取该区域模型；模型页可逐个停用/启用，停用的模型不出现在 `/v1/models`，请求回 404 `model_not_found`；目录请求默认走 keep-alive 连接（见额度）
- 开关：`freeOnly`（仅免费模型，付费模型直接 404 不发上游）、`cnFlashEstimate`（国内 deepseek 免费窗口本地估算并参与路由）、`aiFlashEstimate`（国际版 deepseek/kimi 免费窗口本地估算并参与选号，默认关）、`hideHarnessName` 配置项已保留但当前版本不会改写请求内容（遇 11128 按受限提示处理）
- 额度：账号卡片内嵌三窗口（Credits / Extra credits / Total credits）与到期时间，记录页另列额度包；企业账号走企业额度接口；API Key 模式额度未知；套餐列表的付费/免费两个列表并发拉取；批量刷新包含停用账号、每账号 20 秒总预算（超时只报该账号超时，不拖整批），页面按账号并发请求、谁先回谁先更新；额度与目录请求以及聊天流式请求默认走 keep-alive 连接（`node:https` keep-alive Agent，避免国际版每次冷连接 TLS 握手 2–6 秒；流式响应仍边收边吐，注入 `fetchImpl` 时仍走注入）；单次查询总耗时 ≥1.5 秒写一条系统日志（token / summary / packages 分段耗时）
- 免费模型 token 窗口：按本网关 `calls.jsonl` 统计 `input + cache_read + output`，固定窗口非滑动；国际 deepseek 5e7/24h、kimi 25e6/5h；国内 deepseek 2e8/24h 默认只出拒绝态，开启 `cnFlashEstimate` 才出估算卡；429 带 reset 时以拒绝态为准；网关选号时会跳过窗口已满的账号；国际窗口仅在实时目录仍标该模型免费时显示（未读目录时照旧）；默认仅展示，开启 `aiFlashEstimate` 后按本机日志估算并参与选号（估算到窗口满即跳过该账号该模型，不必等上游 429）；窗口结束后到下次请求打开新窗口前，该账号最近一天（24 小时）内问过该模型就仍显示一张 0 值仅展示卡（不带重置时间，超过一天不显示）
- 每日签到：两区域；按北京时间日去重，记录写入 `state.json` 并在记录页按「账号 + 北京日」合并；已签/不活跃/仅桌面端（401 且额度可读）/风控拦截等结果分状态显示，风控与 `410105` 当日不再自动询问（手动可重试）；账号卡只显示当天签到状态（跨天自动不显示，历史仍在记录页）；批量签到包含停用账号，单账号签到与「全部签到」按钮状态独立（各自置灰/显示「签到中…」，可并发）；不自动做成长任务/邀请等账号自动化
- 请求日志：内存环 200 条 + `calls.jsonl`（0600，攒批刷盘，256 KB 裁剪保留 1000 行，启动回填）；只记元数据与 token 用量，不记请求体、回复正文与凭据，错误摘要脱敏
- 页面 5 tab：账号（网关状态、登录/导入/API Key、卡片内嵌额度、启停、排序、复制/导出凭证、删除；账号卡片操作行 `[刷新] [签到] [今日签到] …… [更多]`，刷新与签到均按账号独立忙碌态；账号卡片收起/展开记住手动状态（已停用默认收起），存在 `state.json`；「导出」抽屉先选范围（全部/国内/国外）再点「导出」，把凭证复制到剪贴板，用于跨版本/设备批量导入，不含 API Key 账号；抽屉内按钮统一右对齐）、模型（区域/免费/搜索筛选、元数据、逐个启用/停用开关）、记录（签到/额度包，可切账号；「已签」文案不限定当天）、设置（访问密钥、端口/LAN、调度策略与开关；保存仅 toast 提示）、日志（系统/请求，可清空；请求日志只在这里展示）
- 工具 11 个：`status`、`start`、`stop`、`login`、`import`、`export`、`accounts`、`quota`、`checkin`、`models`、`logs`
- 凭据存在宿主 `host.secrets` 隔离加密区（key 形如 `acct_<sha256前24>`），普通文件只保存账号元数据；导出凭证写到数据目录 `exports/` 下 0600 JSON 文件
- 数据目录：`~/.aiverse/plugins/data/liulei92.workbuddy-gateway/`（`config.json`、`accounts.json`、`state.json`、`calls.jsonl`）

## 明确不做

- 语音相关端点（`/v1/audio/*`）
- 旧 `lcs.workbuddy` 账号迁移（只支持导入/导出；上线前请手动禁用或卸载它，provider 重名且端口冲突）
- 成长任务 / 领取奖励 / 邀请等账号自动化
- 桌面端 5.6+ 加密登录文件解密
- 国际版 Messages 路由（走 chat 即可）
- 自托管企业端点、`backup.data` 备份钩子（refresh token 轮转，恢复备份必掉线）

## 风险与免责声明

- 本插件为非官方适配，协议依据上游 magpie-community/plugins 的 workbuddy 包实现；上游接口与字段可能随时变更，不保证长期可用。
- 使用订阅账号接入第三方客户端可能触发上游限流、风控或封号（例如 11128 / 11140 / 429），请自行评估风险，仅用于自己的账号自用。
- **同一个账号不要在多端同时使用**，多端各自续期会互相踢掉登录态；插件导入/登录时也会刷新凭证并顶掉原客户端。
- 页面上的「登录」「签到」「额度」都会访问上游接口，请勿用于批量账号或自动化滥用。

## 测试

```bash
npm run typecheck   # tsc --noEmit
npm run build       # esbuild 打 dist/main.js + Vite 构建页面
npm test            # test/harness.mjs + test/smoke.mjs
npm run check       # 插件清单校验（scripts/check.mjs 经 esbuild 转译 plugin_release.ts）
```

harness 覆盖：区域常量与请求头、错误码归一与 429 reset 解析、导入解析与导入流程、登录（设备码/两段式轮询/持久化恢复）、账号存储事务边界、令牌刷新阈值/轮转/退避/失效/单飞、账号锁与账号池（含策略与冷却）、网关鉴权/模型列表/me/count_tokens、Chat 流式与非流式、Claude Messages 透传与 thinking 清理、Claude 经 chat 转 Messages（含工具调用流式细节）、401 续期重试与换号、客户端中断 499、区域路由、429/403/5xx 换号、模型目录（动态/企业 custom/免费/倍率/effort/缓存/兜底/freeOnly）、额度三窗口与套餐缓存、免费窗口（固定窗口/cache_read/429 reset/估算与拒绝）、两区域签到与去重、批量签到后台任务、页面 RPC 与日志脱敏、导出范围打包、区域自动识别导入与去重/新增更新反馈、卡片折叠持久化、临期优先/额度优先缓存与节流刷新、14018 换号冷却、11166 下线解析与目录隐藏/恢复、国际免费窗口按实时目录过滤。smoke 用真实插件进程验证状态、网关启停、单 provider 注册与停用。

## 许可

MIT。协议核心移植自 [magpie-community/plugins](https://github.com/magpie-community/plugins) 的 `packages/workbuddy` **0.2.91**（MIT），原始版权声明见 [`LICENSE`](LICENSE)。协议偏移与同步口径见 `~/workspace/handoff/workbuddy-gateway-handoff.md`。
