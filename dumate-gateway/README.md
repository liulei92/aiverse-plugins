# 百度搭子网关（liulei92.dumate-gateway）

把百度搭子（DuMate）账号的个人模型积分接成本地 OpenAI 兼容网关，供 AiVerse 聊天直接调用。
支持多账号池、每日自动签到、积分展示。

## 侧载后的三步

1. 插件页「添加账号」→ 网页登录（登录后等页面跳回 `console.bce.baidu.com`，再点右上角「保存」）。
   登录在后台跑，页面轮询状态，最多等 5 分钟；网页登录不可用时用「粘贴 Cookie」兜底（DevTools → Network → 请求头 Cookie 整行）。
   入库时只保留 `bce-sessionid`、`bce-user-info`、`BDUSS`、`STOKEN` 四项。
2. 宿主「提供商 → 百度搭子（插件内置）」的 API Key **必须非空**（空值拉不到模型列表）。
   插件默认不开访问校验：随便填一个值（比如 `dumate`）即可；想加一道锁就到插件「设置 → 访问密钥」生成，再填同一个。
3. 在提供商里拉取模型列表。模型清单是渠道声明值，账号实际能调哪些以调用结果为准。
   清单里的模型名已按宿主 `models.dev` 目录做过映射（如 `glm-5.3`、`kimi-k3.1-pro`），
   让宿主能匹配上下文与能力（temperature 约束、推理档位等）；聊天时网关会反查回搭子真实 id 再发上游，
   旧客户端仍用原名请求也照常能用。目录里没有对应条目的模型（`model-text`、`dm-auto-model/*` 等）保持原名。
   当前共 24 个。2026-12-10 按官方 `models` 接口校对过：线上还列着 BG-5.6 / BG-6 系、`minimax-m4`、
   `glm-54`、`doubao-seed-2-1-lite`、`ernie-v55-flash-preview`，但这些模型实测返回
   `400 required headers invalid`：补 `X-Dumate-Request-Id` / `traceparent` / `baggage` / appbuilder 头均无效，
   差异只剩需要桌面客户端设备身份的 `X-Dumate-Device-Id`（Windows MachineGuid 派生，Android 拿不到）。
   **它们不录入清单**——录了宿主会列出来、选中却 400。官方若放开设备校验，照线上目录补即可。

## 运行参数

- 默认监听 `127.0.0.1:8937`；设置页可开「允许局域网访问」，改为监听 `0.0.0.0`，页面给出并支持复制本机网段地址
- 端点：`/v1/models`、`/v1/chat/completions`、`/v1/me`、`/health`
- 模型名映射：`/v1/models` 的 `id`/`name` 是映射后的名称，`internal_id` 是搭子真实 id；
  请求里映射名与真实 id 都认（大小写不敏感），发上游前统一转回真实 id
- 调度策略：积分优先（默认）/ 轮转 / 顺序；同账号上游请求按 FIFO 串行；签到按北京时间日去重
- 账号 Cookie 存在宿主 `host.secrets` 插件隔离加密区；首次升级自动迁移旧 `accounts.json`，普通文件只保存账号元数据；新增账号上限 100 个，每账号凭据值受宿主 64 KiB 限制
- 上游首字节超时默认 300 秒，可在设置页配置 1–900 秒；收到响应头后不限制长回答
- 积分刷新只更新余额与刷新时间（页面显示「积分刷新于 HH:MM:SS」）；不做本地消耗估算，积分变化与消耗明细看「记录」tab（官方网页端接口）
- 账号批量导入/导出：账号页「导出」一键把所有账号的登录凭证（一行一个 Cookie 串，跳过无凭据账号）复制到剪贴板；「粘贴 Cookie」支持多份（每行一份或 `---` 分隔，批内去重），逐条返回已添加 / 已更新 / 失败，50 秒总预算，超时剩余提示再次导入；批量导入结束后统一复检其他会话一次
- 模型权限按账号缓存：用网关 token 拉 live `GET /gateway/apis/v1/models`（`models.allowed.json`，6h 刷新 / 7d 最长保留，失败不拦）；`/v1/models` 按池内账号权限并集过滤（权限未知时返回完整清单）；调度只挑有权限的账号；遇 `403 model_access_denied` 从该账号缓存剔除模型并提示需会员或换模型，不标账号失效、不冷却；静态清单中 6 个会员限制模型另标 `memberOnly`（页面显示「需会员」）
- 推理与模型别名（上游 PR #22）：`ernie-4.5-turbo-vl-32k` 请求映射到 `model-text` 自动路由（权限也按 `model-text` 判断）；`model-text` / `dm-auto-model/text.L0` 未显式指定思考时默认下发 `thinking.type=disabled`、`enable_thinking=false`，显式 `thinking`/`enable_thinking` 保留，`reasoning_effort:none` 也转为关闭思考；DeepSeek V4.1 档位归一保持原样
- 默认透传 `stream_options.include_usage`：上游回 usage，宿主才能显示 `↑in ↓out` 与首字/均速；上游 400 报不认这个字段时自动剥掉重试并记住，之后直接不带（此时统计为 0，不做伪造）
- 上游非 2xx（不只 429）都会在请求日志记录脱敏后的错误码/摘要，429 另带 `Retry-After`、请求 ID 与账号尾号；不记录完整响应体或凭据
- 积分只算搭子池（`product=dumate`）且 `status=active` 的包：`status=used` 的历史包与其它产品池（如 comate）不计入余额。其它产品池余额在账号页单独展示，不参与「积分优先」排序
- 429 冷却按账号+模型单独记录，时长优先取上游 `guard-retry-after-ms`（毫秒），没有才用设置页的值（默认 10 分钟，范围 1–1440 分钟）；该模型冷却期间网关回 **429 + `Retry-After`**，宿主按秒退避，不会被误判成模型不存在。账号页可展开模型冷却并单项或按账号重置。5xx/网络错误仍按账号冷却 60 秒
- token 接口主域（`console.bce.baidu.com`）网络错误或 5xx 时自动切 `dumate.baidu.com` / `www.dumate.cn`；登录失效与 4xx 不切换
- 配置页「记录」tab（模型右侧）：页内顶部子 tab「积分账单 / 任务消耗」；任务消耗再分「按操作（`points/records/usage`，默认，完整消耗清单）/ 按对话（`points/records/usageByQuery`）」；账号切换 + 日期范围（默认最近 7 天）+ 分页 20 条；只读接口，不进请求日志
- 配置页自己会更新：倒计时每秒走，冷却到期自动消失；页面重新可见（宿主 `ui.lifecycle` 推送，`visibilitychange` 兼容）时重拉账号、把**设置项还原成已保存的配置**（未保存的草稿不跨页面保留），并顺手刷一次积分（与手动刷新共用 5 分钟节流，避免反复切前后台打上游），不用手动刷新。只用事件驱动，不开定时轮询
- 每日签到：console 请求带桌面客户端身份头 `dumate-version: 1.0.103`（可用环境变量 `DUMATE_APP_VERSION` 覆盖）与 `X-Dumate-Client-Type: desktop`，UA 跟随版本（Chrome/150 Electron/43.1.1）；PC 端直接领 500、网页端已领 200 后可补领 300；仍保留 `410105` 时降级网页端 `dumate.baidu.com` 领 200 的兜底；网页端 401/登录失效才判账号失效

## 测试

```bash
node test/harness.mjs
node test/storage.mjs
node test/account-lock.mjs
node test/smoke.mjs
```

离线冒烟：Cookie 解析与域过滤、推理档位改写、模型清单映射与名称双向解析、SSE 翻译与聚合、token 单飞与备用 host、
积分分池（搭子池 / 混合池 / 历史包）、签到多分支（含 PC 410105 降级网页端双端流程与请求头断言）、积分记录接口参数与字段映射、模型权限缓存与过滤、401 自愈、429 冷却时长与 `guard-retry-after-ms`、
4xx 错误摘要脱敏落日志、账号批量导入导出与回灌、网关流式/非流式集成。其余测试覆盖 secrets 迁移与事务、账号 FIFO，以及子进程 JSON-RPC / 真实监听 / provider 刷新与回滚。不联网、不消耗积分。

## 许可

MIT。协议核心移植自 [R227BOUT/magpie-dumate](https://github.com/R227BOUT/magpie-dumate) **v0.3.0**（`1d950b3`），
原始版权声明见 `LICENSE`。上游更新时的同步范围见 `~/workspace/handoff/dumate-gateway-handoff.md`。