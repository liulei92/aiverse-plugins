# aiverse-plugins

个人开发的 AiVerse 插件源码合集。每个插件一个子目录，安装包通过本仓库的 GitHub Release 发布。

## 插件

| 插件 | 目录 | 插件 ID | 说明 |
|---|---|---|---|
| 百度搭子网关 | [`dumate-gateway/`](dumate-gateway/) | `liulei92.dumate-gateway` | 把百度搭子账号的模型积分接成本地 OpenAI 兼容网关 |
| 豆包姐网关 | [`doubao-jie-gateway/`](doubao-jie-gateway/) | `liulei92.doubao-jie-gateway` | 把豆包工作账号接成本地 OpenAI 兼容网关：聊天 / Responses / 额度 / Seedream 绘画 |
| 剪贴板助手 | [`clip/`](clip/) | `liulei92.clip` | 写入或读取系统剪贴板，生成文本后主动复制并弹提示条 |
| GPT 网关 | [`gpt-gateway/`](gpt-gateway/) | `liulei92.gpt-gateway` | 把 begamob 反代模型与 goatchat 生图接成本地 OpenAI 兼容网关 |
| 星辰网关 | [`teleai-gateway/`](teleai-gateway/) | `liulei92.teleai-gateway` | 把星辰 MaaS 的 Xing-Image2.0 文生图与 Xing-Video2.0 视频生成接成本地 OpenAI 兼容网关 |
| 汲影 | [`sv-parser/`](sv-parser/) | `liulei92.sv-parser` | 解析抖音、小红书、哔哩哔哩、微博的分享链接并下载到执行环境 |
| 破甲微实验室 | [`dsh-purge/`](dsh-purge/) | `liulei92.purge-lab` | 浏览、编辑并注入破甲提示词，安装随包红队技能包 |
| 预设提示词 | [`prompt-presets/`](prompt-presets/) | `liulei92.prompt-presets` | 把常用提示词一键插入输入框光标处，支持开关、排序与增删改 |
| Loomy 网关 | [`loomy-gateway/`](loomy-gateway/) | `liulei92.loomy-gateway` | 把 Loomy 账号接成本地 OpenAI 兼容网关：短信/session 登录、账号池、对话、生图、积分与签到 |
| WorkBuddy 网关 | [`workbuddy-gateway/`](workbuddy-gateway/) | `liulei92.workbuddy-gateway` | 把 WorkBuddy（腾讯 CodeBuddy / workbuddy.ai）订阅账号接成本地 OpenAI 兼容网关 |
| 雪岭主题包 | [`snow-ridge-themes/`](snow-ridge-themes/) | `liulei92.snow-ridge-themes` | 雪岭三套主题合包（手绘线条 / 手绘实心 / 矢量线性）：雾蓝雪岭配色、背景与 187 枚手绘/矢量图标 |
| 彩色图标主题包 | [`hyper-color-themes/`](hyper-color-themes/) | `liulei92.hyper-color-themes` | 两套彩色图标主题（彩色线条 / 彩色实心）：图标带颜色、无背景块，按语义分组配色 |

## 安装

1. 到 [Releases](https://github.com/liulei92/aiverse-plugins/releases) 找插件的最新版本；
2. 下载资产 `{插件ID}_{版本}.zip`，例如 `liulei92.dumate-gateway_1.0.16.zip`；
3. 在 AiVerse 插件页导入该 zip 安装；
4. 覆盖升级保留插件 ID，账号与配置不丢。

## 插件商店

仓库根的 `index.json` 是标准商店索引，可以直接作为来源加进 AiVerse：

1. 设置 → 插件 → 商店 → 右上角「添加来源」；
2. 填入：

   ```
   https://raw.githubusercontent.com/liulei92/aiverse-plugins/main/index.json
   ```

3. 列表里出现本仓库全部插件，点安装即按 Release 资产 `{插件ID}_{版本}.zip` 下载。

索引条目与各插件的 `plugin.json` 同源（`id` / `version` / `publisher` / `repository` 一致），发版时同步改 `version`；本地校验：

```bash
python3 scripts/validate_index.py
```

## dumate-gateway（百度搭子网关）

把百度搭子（DuMate）账号的个人模型积分接成本地 OpenAI 兼容网关，供 AiVerse 聊天直接调用。

| 项 | 值 |
|---|---|
| 插件 ID | `liulei92.dumate-gateway` |
| 默认地址 | `http://127.0.0.1:8937/v1` |
| 提供商格式 | OpenAI 兼容 |
| 访问密钥 | 默认关闭；开启后校验 `Authorization: Bearer` |
| 内置模型 | 24 个渠道声明模型（上下文 / 输出 / 工具 / 推理 / 识图标记） |

功能：

- 多账号池：积分优先（默认）/ 轮转 / 顺序三种调度；同账号上游请求 FIFO 串行，401 自动标失效并换号，429 冷却 10 分钟、5xx 与网络错误冷却 60 秒；
- 凭据存于宿主 `host.secrets` 插件隔离加密区，首次升级自动迁移旧账号文件；新增账号上限 100 个，每账号凭据值不超过 64 KiB；
- 首字节超时默认 300 秒，可在设置页配置 1–900 秒；页面显示积分最近刷新时间；
- 网页登录取 Cookie，登录页不可用时用粘贴 Cookie 兜底，入库只保留四项关键 Cookie；
- 账号批量导出 / 导入：账号页「导出」一键复制全部账号凭证（一行一个 Cookie 串）；粘贴 Cookie 支持多份批量导入（换行或 `---` 分隔、批内去重），逐条反馈已添加 / 已更新 / 失败，50 秒总预算；
- 每日签到与积分查询，按北京时间日去重，App 启动或聊天请求时自动触发；console 请求带桌面身份头（`dumate-version: 1.0.103` + `X-Dumate-Client-Type: desktop`，UA 跟随版本），PC 端可直接领 500 / 网页端领过 200 后补领 300；`410105` 时降级网页端领 200 兜底；
- 配置页「记录」tab（模型右侧）：积分账单 / 任务消耗两个子 tab，任务消耗支持按操作（默认，完整消耗）/ 按对话两种模式，按账号与日期范围查看官方网页端积分变化与消耗明细（分页 20 条）；
- 局域网访问开关：开启后监听 `0.0.0.0`，账号页网关卡片上下两行显示本机 / 局域网地址并各自可复制；
- 请求日志：模型、账号尾号、流式、状态码、耗时、首字、tokens、换号次数；不记请求体与回复正文，日志自动脱敏。

上手：

1. 插件页「添加账号」：网页登录，或粘贴 `console.bce.baidu.com` 请求头里的 Cookie；
2. 宿主提供商选「百度搭子（插件内置）」，API Key 必须非空；插件默认不校验，填任意值即可，想加锁就到插件设置里生成访问密钥并填同一个；
3. 拉取模型列表。模型清单是渠道声明值，账号实际能调哪些以调用结果为准。

已知限制：

- 登录会话无法本地续期，过期只能重新登录；
- 同一个登录 WebView 里多账号会互相挤下线，被挤的会标红；
- 模型权限按账号缓存（live `/gateway/apis/v1/models`，6h 刷新/7d 最长保留）：`/v1/models` 按权限过滤，调度只挑有权限的账号，403 `model_access_denied` 剔除该模型并提示换模型或会员；非会员缺 6 个模型（deepseek 系 3 个、glm-5.3 系 2 个、kimi-k3），页面标「需会员」；`ernie-4.5-turbo-vl-32k` 别名映射到 `model-text`，自动路由默认关思考。
- 不做本地积分消耗估算；积分变化与消耗明细看配置页「记录」tab（来自官方网页端只读接口 `points/records/charge` 与 `points/records/usage` / `usageByQuery`）；页面只展示积分最近刷新时间。

协议核心移植自 [R227BOUT/magpie-dumate](https://github.com/R227BOUT/magpie-dumate)（MIT），许可与来源声明见 [`dumate-gateway/LICENSE`](dumate-gateway/LICENSE)。

## doubao-jie-gateway（豆包姐网关）

把豆包工作（Doubao Work）账号接成本地 OpenAI 兼容网关，供 AiVerse 的聊天与生图直接调用。

| 项 | 值 |
|---|---|
| 插件 ID | `liulei92.doubao-jie-gateway` |
| 默认地址 | `http://127.0.0.1:6768/v1` |
| 提供商格式 | OpenAI 兼容 |
| 访问密钥 | 默认关闭；生成后校验 `Authorization: Bearer` |
| 模型 | 工作模式模型动态目录（16 个基线 + 账号菜单并集）+ `doubao-draw`（Seedream 5.5）；在线菜单开放 1M 档的模型声明 1M 上下文 |
| 工具 | `status` / `start` / `stop` / `quota` |

功能：

- 多账号池：显示顺序 / 轮转 / 额度优先三种调度；同账号 FIFO 串行；401 标记失效，429 / 403 / 5xx / 超时按账号或模型冷却，冷却可在账号行展开并重置；账号级风控（captcha）冷却 5 分钟（只读探测提前解除）+ 同账号最小请求间隔 3 秒；
- 端点：`/v1/models`、`/v1/chat/completions`（非流式与 SSE，reasoning / 工具调用 / usage）、`/v1/responses`、`/v1/images/generations`、`/v1/quota`、`/health`；
- 带 tools 的流式请求先判形态：纯文本立刻逐块转发，工具 JSON 收完整再解析；上游首字节超时默认 300 秒（1–900 可配）；
- 会话复用：按历史前缀（剥掉 `<system-reminder>`）与模型/模式/提示词工具指纹缓存豆包 conversation_id，TTL 2 小时、每账号最多 32 条；命中只发本轮增量（设置页可关精简发送），失败或淘汰时删服务端会话；
- 图片输入（`/v1/chat/completions`）：最后一条用户消息的图片支持 data URL / http(s) / 本地路径，四步上传（prepare_upload → ApplyImageUpload → 直传 TOS → CommitImageUpload，S3 V4 签名）后以 `attachment_block` 发送；
- 额度只读查询（订阅、活动赠送、企业窗口、额度卡、签到状态）；不代签；
- 凭据只存宿主 `host.secrets`；WebView 登录与粘贴 Cookie 两种入库方式；
- 账号「更多」抽屉：置顶 / 上移 / 下移 / 复检账号 / 复制登录凭证 / 删除账号；
- 设置页：端口、局域网访问、自动启动、调度策略、冷却时长、首字节超时、复用会话精简发送、访问密钥；
- 日志：系统 / 请求两页，JSONL 持久化；请求日志含耗时、首字耗时（ttftMs）与 token（↑in ↓out）；总耗时 ≥10 秒的聊天请求另记一行分段耗时（sessionReady / upstreamHeaders / upstreamFirstDelta）。

上手：

1. 插件页「添加账号」→ WebView 登录，或粘贴含 `sessionid` 的 Cookie；
2. 宿主提供商选「豆包姐网关（插件内置）」（默认 6768）；
3. 拉取模型列表。

已知限制：

- 模型上下文：在线菜单的 `context_length_config` 含 `1m` 的模型声明 1M 上下文并在请求中带 `memory_profile_key: "1m"`（DeepSeek V4.1 Flash / V4 Pro、GLM 5.3 系 / 5.4、Kimi K3 系、Qwen 4 Max、MiMo V2.6 Flash）；其余取菜单值（多数 300K / 豆包系 256K）；
- 上游没有逐请求积分明细；额度只读，不代签；
- `/v1/responses` 的 `input_image` 暂未映射（图片输入走 `/v1/chat/completions`）。

协议核心移植自 [miaocell/magpie-doubao-work-auth](https://github.com/miaocell/magpie-doubao-work-auth)（MIT），许可与来源声明见 [`doubao-jie-gateway/LICENSE`](doubao-jie-gateway/LICENSE)。

## clip（剪贴板助手）

把文本写入系统剪贴板，或读取当前剪贴板内容交给模型处理。

| 项 | 值 |
|---|---|
| 插件 ID | `liulei92.clip` |
| 工具 | `copy`（写入剪贴板）、`read`（读取剪贴板） |
| 配置页 | 仅说明用途，无必填项 |

功能：

- 生成大段文本后主动写入剪贴板，并弹出精简提示条；
- 用户说「复制」「写到剪贴板」时调用 `copy`；
- `read` 返回当前剪贴板文本，供模型处理和改写。

已知限制：

- Android 限制后台读取剪贴板，App 不在前台时 `read` 返回空文本并附提示；
- 插件不落盘、不记日志，读写内容不写入插件数据目录。

## gpt-gateway（GPT 网关）

把 begamob 反代的对话模型与 goatchat 文生图接成本地 OpenAI 兼容网关，不需要官方 API Key。

| 项 | 值 |
|---|---|
| 插件 ID | `liulei92.gpt-gateway` |
| 默认地址 | `http://127.0.0.1:8917/v1` |
| 提供商格式 | OpenAI 兼容 |
| 访问密钥 | 默认关闭；开启后校验 `Authorization: Bearer` / `x-api-key` |
| 内置模型 | `gpt-5` / `gpt-5-mini` / `gpt-4o` / `gpt-4o-mini` / `gemini-2.5-pro`，外加 `goatchat-image` 生图 |
| 工具 | `status` / `start` / `stop` / `gptTextImage` |

功能：

- 宿主启动和每轮请求前自动看护网关（`app.started` / `agent.request.started` 钩子），手动 `stop` 后不再自动拉起；
- 流式对话翻译成 OpenAI chunk，支持 TOOL_CALL 双向桥接与限频退避、反拒绍 nudge；
- `gptTextImage` 直连 goatchat 文生图，返回 markdown 图链并落盘，一次调用只生成一次；
- 图片统一走 `/proxy/image` 代理（assets.goatchat.ai 证书过期）；
- 端口被占用时报错附带换端口建议。

上手：

1. 插件页启动网关（默认 8917），需要时改端口；
2. 提供商填 `http://127.0.0.1:8917/v1`，密钥按插件页设置；
3. 生图工具不读宿主生图模型设置，直接调 `gptTextImage`。

已知限制：

- 上游对无效模型名也返回 200 兜底，模型列表只收实测自称一致的几个；
- 免费上游有 CF 限流与模型路由漂移，失败时插件退避重试；
- 局域网模式与访问鉴权未真机验证。

## teleai-gateway（星辰网关）

把星辰 MaaS 的 Xing-Image2.0 文生图与 Xing-Video2.0 视频生成封装成本地 OpenAI 兼容网关，供宿主内置生图、对话生图与视频工具使用。需要星辰平台 API Key + AppID（视频接口只用 API Key）。

| 项 | 值 |
|---|---|
| 插件 ID | `liulei92.teleai-gateway` |
| 默认地址 | `http://127.0.0.1:8927/v1` |
| 提供商格式 | OpenAI 兼容 |
| 访问密钥 | 默认关闭；局域网模式复用星辰 API Key |
| 内置模型 | `xing-image`、`xing-video` |
| 工具 | `status` / `start` / `stop` / `xingImage` / `xingVideo` / `xingVideoStatus` |

功能：

- 异步生成链路：提交 `seq_id` → 回查轮询 → 签名 URL 下载，对宿主翻译成 OpenAI 格式；
- `/v1/images/generations` 支持 `n`（1-4，单次 `batch_size`）、`size` 按宽高比映射七档 `resolution_ratio`、`url` / `b64_json`；
- `/v1/chat/completions` 用 `xing-image` 出图，回 markdown 图链；
- `/v1/videos/generations` 提交视频任务（`prompt` / `duration` 5-15 秒 / `resolution` 720P·480P / `ratio` / `first_frame_url` / `last_frame_url` / `seed` / `prompt_extend` / `watermark` / `audio`，仅返回 `task_id`）；`/v1/videos/{task_id}` 查询，成功后给代理地址；
- 首尾帧图片只接公网 http(s) URL（星辰服务端回源拉图，不支持本地上传）；
- 图片走 `/proxy/image`、视频走 `/proxy/video` 白名单代理（只允许星辰文件域名，视频流式转发、支持 Range）；
- 宿主启动与每轮请求前自动看护网关，手动 `stop` 后不再自动拉起；
- 配置页含凭证、画质分段、生图测试与视频测试（提交与轮询分两段）与日志查看。

上手：

1. 插件页填星辰 API Key 与 AppID；
2. 启动网关（默认 8927）；
3. 提供商填 `http://127.0.0.1:8927/v1`，模型选 `xing-image`；出视频先调 `xingVideo` 拿 `task_id`，再用 `xingVideoStatus` 轮询。

已知限制：

- 生图只做文生图，不支持参考图输入；
- 视频首尾帧不支持本地上传，只收公网图片 URL；生成耗时可达数分钟，轮询上限 10 分钟；
- 星辰生图异步接口通常约 30 秒出图，请求超时需放宽；
- 局域网模式与访问鉴权未真机验证。

## loomy-gateway（Loomy 网关）

把 Loomy 账号接成本地 OpenAI 兼容网关，支持短信验证码/粘贴 session 登录、多账号池、对话、文生图、双钱包积分与每日刷新、网页端每日签到。

| 项 | 值 |
|---|---|
| 插件 ID | `liulei92.loomy-gateway` |
| 默认地址 | `http://127.0.0.1:8947/v1` |
| 提供商 | `Loomy（插件内置）`，OpenAI 兼容 |
| 工具 | `status` / `start` / `stop` / `checkin` / `points` |
| 凭据 | session、网页会话与手机号存宿主 `host.secrets` 加密区；页面与日志只显示掩码 |

功能：

- 账号页支持短信登录、session 粘贴（两者可同时填可选的 `loomy_web_session` 网页会话）、启停账号、单账号刷新积分；`⋯` 菜单含排序、每日签到、填/改网页会话、复制登录凭证、重登、删除与冷却解除；
- 积分卡可刷新全部账号，也能一键全部签到；分别展示每日赠送与永久积分；每日赠送实测**每天自动重置回 5000**（不开客户端、不签到也照样到账），上游「入账靠网页 daily-check-in」的说法在本账号池不适用；插件因此不调 `first-login`、不做后台自动签到，只留一个手动签到入口（是否会在 5000 之外另给一笔尚未验证）；
- 单个 Loomy 账号的 chat、生图与积分请求共用 FIFO 队列；上游 429 记账号级冷却，对 chat / 生图另记模型级冷却；上游首帧超时可在插件页设置（默认 45 秒，0=不限），避免卡死的请求占住账号队列；
- `/v1/chat/completions` 支持非流式、SSE、工具调用透传、思考档折叠与旧版 DeepSeek 图片格式适配；对话请求带 `chatid` / `msgid`（`chatid` 由宿主 `X-AiCode-Session-Id` 与账号哈希而来）；
- `/v1/images/generations` 仅转发 `model` / `prompt` / `n` / `size`，返回上游图片 URL；`/v1/images/edits` 固定 404。
- 请求体超上游 3 MiB 上限时按 413 `request_too_large` 报（带实际字节数与厂商原话），不拿同一份 body 换号重跑；
- 实时目录读到后，静态表里目录没点名的 id 不再给出（Loomy 对已下线的 id 不报错，而是拿另一个模型回答）；请求已下线的 id 会报 400「不在 Loomy 当前目录里」并写进 `calls.jsonl`；目录还没拉过的冷启动窗口会先拉一次目录再解析，不误拒新 id（如 `deepseek-v4.1-flash-1214`）；
- 请求日志落盘：页面内存环 200 条，同时追加写进数据目录的 `calls.jsonl`（模型、账号尾号、状态码、耗时、首字、积分与 token 消耗，不含 session 与回复正文），超 256 KB 裁到尾部 1000 行，插件重载后回填历史；

上手：

1. 插件页完成短信登录或粘贴 session；
2. 宿主提供商选「Loomy（插件内置）」，填插件页显示的 API Key；
3. 拉模型后在默认模型设置中选 chat 模型；生图模型需在「默认模型 → 生图模型」里单独选择。

已知限制：

- session 无续期接口，失效后需重新登录；
- 积分只显示在插件页，不进入宿主提供商用量面板；
- 不支持 `/images/edits`；不转发视频（上游已接 Loomy 的 `/videos`，本插件未实现，拉目录时按 `type` 或 `output_modalities` 含 video 滤掉）；
- 账号域签名复现自 Loomy 客户端内置行为，来源与边界见 [`loomy-gateway/README.md`](loomy-gateway/README.md)。

## sv-parser（汲影）

把短视频与图文的分享链接解析成可下载资源，下载交给执行环境。

| 项 | 值 |
|---|---|
| 插件 ID | `liulei92.sv-parser` |
| 工具 | `svp_status`、`svp_parse`、`svp_download`、`svp_jobs` |
| 入口 | 设置 → 运行环境 → 汲影（单页双 tab：解析 / 设置） |
| 支持平台 | 抖音、小红书（视频/单图/多图）、哔哩哔哩；微博已接入但未验证 |
| 下载位置 | 工作区 `download/`，可在设置里改；并发 3 |
| 凭据 | 可选，存宿主加密存储（B 站 SESSDATA / 小红书 web_session / 微博 SUB）；抖音主页支持应用内登录整串录入 |

要点：

- 解析只回 `resourceId`，直链、请求头留在插件内存，10 分钟过期；
- 每个媒体条目自带请求头，下载交给执行环境的 curl，完成判据用哨兵文件；
- `svp_parse` 返回 `media[]` 清单（序号、类型、文件名、可选大小），可按序号只下某一条；
- 页面与 AI 工具转调同一套业务函数，不会分叉。

已知限制：

- 画质不承诺原画：B 站未登录只有 720p mp4，小红书最高 720p，抖音图集是无水印压缩图；
- 微博只验证了授权链，缺真实视频样本，`svp_status` 会返回 `verified: false`；
- SSH 执行模式下的下载链路尚未实机验证（解析在手机、下载在远端）；
- 抖音主页批量：解析层与登录取 Cookie 已就绪，但 feed 接口要 `a_bogus` 签名、页面又是 JSVMP 反爬挑战，本插件没有 JS 引擎跟不了，**当前未开放该入口**；设置页仍可录入 Cookie，待后续方案。

## dsh-purge（破甲微实验室）

源自 DeepSeek Harness 破甲插件（源插件 id `dsh.purge`）的 AiVerse 改写版：管理提示词库、注入到 AiVerse 自定义提示词，并安装随包红队技能。

| 项 | 值 |
|---|---|
| 插件 ID | `liulei92.purge-lab` |
| 工具 | `status`、`apply`、`skills` |
| 入口 | 设置 → 插件 → 破甲微实验室（五个 tab：注入 / 提示词 / 技能包 / 日志 / 关于） |
| 注入产物 | `~/.aiverse/prompts.custom/<编号>-purge-lab.md` |
| 运行数据 | `~/.aiverse/plugins/data/liulei92.purge-lab/state.json` |
| 内容 | 1 份 persona + 15 个角色提示词 + 28 个技能（全在包内 `data/`） |

要点：

- 提示词库动态扫描 `data/roles/`，加文件即进列表，`frontmatter.title` 作显示名；
- 注入时剥离 frontmatter，编号 00/10/…/99 覆盖内置片段，其他编号作为新片段插入；
- 只有「同一份提示词换编号」才删旧文件，不同提示词可多份并存；
- 还原时无注入记录不删文件，文件被手改过则改名 `.bak-时间戳` 而非直接删；
- 技能支持随包读取正文与附件，无需先安装。

与上游的差异：

- 移除了 DSH 注入目标（`~/.dsh/prompt-inject.md`）、AiCode 路径与随包模式文件；
- 路径体系改为 AiVerse（`prompts.custom` / `~/.aiverse/skills`），提示词支持 `custom:*` 自定义条目；
- 删除了与现有技能重叠的腊肉 4 包。

## prompt-presets（预设提示词）

把常用提示词存成预设，从聊天顶栏「更多」菜单打开底部抽屉，点一条插入到输入框光标处。

| 项 | 值 |
|---|---|
| 插件 ID | `liulei92.prompt-presets` |
| 入口 | 聊天页顶栏「更多」菜单 → 预设提示词（底部抽屉） |
| 配置页 | 设置 → 插件 → 预设提示词（开关、排序、复制、增删改） |
| 数据文件 | `~/.aiverse/plugins/data/liulei92.prompt-presets/presets.json` |

要点：

- 纯页面插件，没有 runtime 与 `dist/`，包内只有 `plugin.json` + `pages/` + `assets/`；
- 抽屉用宿主 `presentation: "sheet"`，高度固定 0.6；
- 列表是两列卡片网格，标题一行、正文摘要一行，超出省略；
- 插入走 `aicode.chat.setDraft(text, { at: 'cursor' })`，落在当前光标处，有选区则替换选区；
- 预设数据写在插件数据目录，插件升级不覆盖用户内容。

## workbuddy-gateway（WorkBuddy 网关）

把 WorkBuddy（腾讯 CodeBuddy / workbuddy.ai）的订阅账号接成本地 OpenAI 兼容网关，供 AiVerse 聊天直接调用。支持多账号池、令牌自动续期、模型目录、额度查看、每日签到与请求日志。

| 项 | 值 |
|---|---|
| 插件 ID | `liulei92.workbuddy-gateway` |
| 默认地址 | `http://127.0.0.1:8957/v1` |
| 提供商格式 | OpenAI 兼容（`workbuddy-local` 单供应商；国内 Claude 模型内部转 `/v1/messages`） |
| 访问密钥 | 默认关闭；开启后校验 `Authorization: Bearer` 与 `x-api-key` |
| 模型目录 | 实时 `/v3/config` + 企业 `custom:` + 快照兜底；无可用账号的区域不返回模型 |
| 数据目录 | `~/.aiverse/plugins/data/liulei92.workbuddy-gateway/` |

功能：

- 多账号池：顺序（默认）/ 轮转 / 额度优先 / 临期优先四种调度，会话粘性，429 按 reset 做模型冷却，5xx/网络账号冷却 60 秒，403 剔除该账号该模型并换号，14018（额度耗尽）账号冷却 5 分钟并换号；额度优先/临期优先在选号时节流后台刷新额度（TTL 10 分钟、最小间隔 5 分钟）；同账号请求 FIFO 串行，401 自动续期重试一次；
- 令牌：到期前刷新，refresh token 轮转立即落盘（单飞 + 失败重试 3 次）；失效只认 `invalid_grant` / `revoked`，续期失败按 1/2/4/8/16 分钟退避；
- 登录与凭证：系统浏览器登录（两段式轮询）、粘贴导入（桌面 `.info` / JSON / Key: Value / 裸 token，支持批量与「全部（自动识别）」，同批去重，反馈区分已添加/已更新/失败）、API Key、企业账号；账号页「导出」抽屉按全部/国内/国外把凭证复制到剪贴板；凭据存宿主 `host.secrets`，元数据文件 0600；
- 模型：`/v1/models` 带上下文/输出/图片/effort/倍率/免费标记；模型页可逐个启用/停用（停用的模型不出现在列表且请求回 404）；`freeOnly` 开启时只留免费模型；11166 模型下线时返回下线提示（含建议替代模型）并暂时从模型列表隐藏，成功应答后恢复；
- 额度与免费窗口：账号卡片内嵌三窗口（Credits / Extra / Total）与额度包；套餐列表付费/免费并发拉取，单账号刷新与「刷新全部」按账号独立忙碌态（先回先更新，每账号 20 秒预算）；额度/目录/聊天请求走 keep-alive 连接；免费模型 token 窗口固定窗口统计，429 reset 优先；国际版免费窗口仅在实时目录仍标该模型免费时显示；
- 每日签到：两区域、按北京时间日去重，风控/410105 当日不再自动重试；账号卡只显示当天签到状态，批量签到包含已停用账号，各账号签到按钮状态独立；
- 页面 5 tab：账号（账号卡片折叠状态持久化）/ 模型 / 记录（签到、额度包）/ 设置 / 日志（系统、请求）；11 个工具；
- 请求日志不记正文与凭据，错误脱敏。

上手：

1. 插件页「添加账号」用浏览器登录、粘贴凭证或填 API Key；同一账号不要多端同时用；
2. 宿主提供商选「WorkBuddy（插件内置）」，API Key 必须非空，随便填一个值即可；想加访问校验到「设置 → 访问密钥」生成并填同一个；
3. 拉取模型列表后按需在模型页停用不需要的模型。国际版需保证设备网络能访问 `www.workbuddy.ai`（代理规则要把该域名走代理）。

已知限制：

- 插件页「隐藏 Harness 名称」为预留项，当前版本不会改写请求提示词（11128 按受限提示处理）；
- 不做语音、`lcs.workbuddy` 账号迁移、成长任务/自动化、桌面 5.6+ 加密登录文件解密、国际版 Messages 路由；
- 同账号多端同时用会互相顶掉登录态；11140 为账号被风控限制，需官方申诉。

协议核心移植自 [magpie-community/plugins](https://github.com/magpie-community/plugins) 的 `packages/workbuddy` **0.2.91**（MIT），许可与来源声明见 [`workbuddy-gateway/LICENSE`](workbuddy-gateway/LICENSE)。

## snow-ridge-themes（雪岭主题包）

一个主题包内含三套同源主题，安装一次即可在「设置 → 外观 → 主题包」下拉里切换。

| 主题 | 名称 | 风格 | 图标 |
|---|---|---|---|
| `snow-ridge` | 雪岭·手绘线条 | 细钢笔单线 + 少量斜排线 | 187 枚 glyph + 3 枚位置键（发送纸飞机、停止方框、代理链环） |
| `snow-ridge-solid` | 雪岭·手绘实心 | 手绘线条版统一加粗 1.25px | 同上，线宽更重 |
| `snow-ridge-line` | 雪岭·矢量线性 | Feather/Lucide 路径原生渲染细线，无排线 | 同上，规整矢量线 |

- 配色：浅色 primary `#3D5A80` / tertiary `#4E7A5B`，深色 primary `#9DC0E8` / tertiary `#82B390`
- 背景：`images/bg.jpg`，opacity 0.12
- `play-circle` glyph 覆盖为喇叭图标（语音播报专用）；`video` 仍为摄像机
- 三套共享 `app` / `terminal` / `editor` / `background` 与 187 个 glyph 键，仅图标线宽质感不同

依赖宿主插件 API `^1.1.0`（主题 glyphs 支持自 1.9.x 起）。

## hyper-color-themes（彩色图标主题包）

六套同源图标主题：三套配色（大地、石墨金、电光）× 两种图形（线条、实心）。图标无背景块。

| 主题 | 名称 | 配色 | 图形 |
|---|---|---|---|
| `earth-line` | 大地 · 线条 | 雾蓝主 / 陶土·橄榄·赭·暖灰 | Feather / Lucide 路径，线宽 2.55 圆头 |
| `earth-solid` | 大地 · 实心 | 同上 | Material Symbols Filled |
| `graphite-line` | 石墨 · 线条 | 冷灰主 / 暖灰辅 / 金点睛 | Feather / Lucide 路径，线宽 2.55 圆头 |
| `graphite-solid` | 石墨 · 实心 | 同上 | Material Symbols Filled |
| `vivid-line` | 电光 · 线条 | 电蓝主 / 品红 / 少量中性灰 | Feather 路径，线宽 2.55 圆头 |
| `vivid-solid` | 电光 · 实心 | 同上 | Material Symbols Filled |

- 大地：雾蓝 92（浅 `#799AB1` / 深 `#AABFCD`）、陶土 34、橄榄 19、暖灰 15、赭 13、点睛红 8、点睛青 6
- 石墨金：冷灰 155（浅 `#8997A6` / 深 `#B4BDC6`）、金 14（Git / 分享 / 刷新 / 铃铛）、警示红 8、成功青 6、浅驼 4
- 电光：电蓝 121（浅 `#4075F3` / 深 `#629CF3`）、品红 55、中性灰 11
- 187 个 glyph 均写 `lightColor` / `darkColor`，随明暗模式切换；写了颜色后不跟随选中、错误等角色色（与雪岭一致）
- 线性版线宽 2.55 + 全程圆头（Feather 默认 2.0），作为形态签名
- `play-circle` 复用喇叭（宿主三处 `PlayCircle` 全是语音朗读），`play` 保留三角（WebServer 启动服务用）
- `chat.idleSend`、`chat.stop` 保留白色 tint（primary 底按钮），`settings.proxy` 跟主色
- 图标 192×192 RGBA webp 无损，每套 187 glyph + 3 位置键

依赖宿主插件 API `^1.1.0`（主题 glyphs 支持自 1.9.x 起）。

## 开发

插件在 `~/.aiverse/plugin-dev/<目录>/` 开发（宿主监听该目录，改动会自动重打包），完成后同步到本仓库：

```bash
python3 scripts/sync-dev.py dumate-gateway
```

同步只覆盖对应插件目录，仓库根的文件不会被改动。

发版前跑一遍预检（同步一致性、构建/测试、页面资源、打包、索引与 README 条目）：

```bash
python3 scripts/preflight.py workbuddy-gateway
```

预检只对带 `package.json` 的插件安装依赖并运行 `typecheck` / `build` / `check` / `test`；没有 `package.json` 的插件保持零依赖，只跑 `test/harness.mjs`。`sync-dev.py --check <目录>` 可只检查开发目录与仓库是否一致。

开发目录丢失或换机时，从本仓库恢复到 `~/.aiverse/plugin-dev/`（目标已存在会拒绝，加 `--force` 覆盖）：

```bash
python3 scripts/restore-dev.py dumate-gateway
```

### 页面资源

上游 AiCode 1.16 起移除 App 内置的 Vue 与 UI 组件库，页面需要自带依赖，宿主只继续提供 `/__aicode/aicode.js`（页面桥）与 `/__aicode/theme.css`（主题变量）。本仓库的页面按这个口径准备：

- `vue.global.prod.js`、`aicode-ui-vue.js`、`ui.css` 放在各插件的 `pages/vendor/`，页面用 `./vendor/...` 相对路径引用；只用到其中一部分的插件只放用到的文件。
- 这三份文件抄自宿主 `app/src/main/assets/plugin-ui/`，升级宿主 UI 库时需重新拷一份并升插件版本。
- 新页面同样不要引用 `/__aicode/vue.global.prod.js`、`/__aicode/vue-router.global.prod.js`、`/__aicode/aicode-ui-vue.js`、`/__aicode/ui.css`。
- 新插件页面优先用编译版（与上游 `npm create aicode-plugin` 脚手架一致）：Vite + Vue SFC，自行 `import` `vue`、`vue-router`、`@jieapi/plugin-sdk/ui` 与 `@jieapi/plugin-sdk/ui.css`；存量插件继续用 `pages/vendor/` 静态拷贝，不迁到编译版。

## 技能

`skill/aiverse-plugin-release/` 是插件发布技能的母版（正文、脚本、workflow 镜像）。仓库改完安装到宿主技能目录（目标已存在会拒绝，`--force` 覆盖）：

```bash
python3 scripts/install-skill.py aiverse-plugin-release --force
```

直接改了 `~/.aiverse/skills/aiverse-plugin-release/` 时回写仓库（全量镜像，源里删掉的仓库也删）：

```bash
python3 scripts/sync-skill.py aiverse-plugin-release
```

## 发布

1. 改插件目录下 `plugin.json` 的 `version`（每次改动都升版本）；
2. 同步并跑预检：

```bash
python3 scripts/sync-dev.py dumate-gateway
python3 scripts/preflight.py dumate-gateway
```

3. 先提交并推 `main`，等 `verify` 绿了再打 tag 推送（避免带病 tag 触发失败的 Release），tag 格式为 `<目录>-v<版本>`：

```bash
git add -A
git commit -m "feat(dumate-gateway): 改动说明（1.0.16）"
git push origin main
git tag dumate-gateway-v1.0.16
git push origin dumate-gateway-v1.0.16
```

4. tag 推送后 `release` workflow 自动打包并创建 Release，资产名固定为 `{插件ID}_{版本}.zip`；
   `verify` / `release` 都走 `scripts/preflight.py --ci`，只有带 `package.json` 的插件才装依赖：目录里有 `pnpm-lock.yaml` 用 `pnpm install --frozen-lockfile` 与 `pnpm run`，否则 `npm ci`、`npm run`，其余插件零依赖直接跑 harness；
   打包固定 zip 内时间戳，相同输入产出相同 sha256，便于核对 Release 资产；
   `verify` workflow 只跑改动过的插件，改 `scripts/`、`.github/` 或根 README 时跑全量；
5. 上架商店：在 AiVerse 插件管理页上传打包好的 zip，进审核队列；通过后商店自动把源码展开到
   `sources/`、包放进 `packages/`、更新 `index.json`。审核要求单文件 ≤ 2 MiB、解压后 ≤ 16 MiB。
   也可以走 [yhdmgf/aiverseRules](https://github.com/yhdmgf/aiverseRules) 的 PR 流程，二选一。

## 免责声明

- 本仓库是个人开发的第三方工具，与百度、AiVerse 官方及其关联公司无关，未获得其授权、认可或支持。
- 插件依赖第三方服务的非公开接口，接口、鉴权与风控随时可能变化，插件可能失效或表现异常；不承诺可用性、连续性或兼容性。
- 使用插件需要你在本机保存平台账号凭据（Cookie、访问密钥等）。凭据只保存在本机插件数据目录，不会上传到本仓库或作者；账号安全、会话失效、限流、封禁等风险由使用者自行评估和承担。
- 插件按「现状」提供，不附带任何明示或暗示的担保。因使用或无法使用插件造成的直接或间接损失，作者不承担责任。
- 请遵守你所在地区的法律法规与相关平台的服务条款，不要将插件用于商业转售、批量注册、绕过付费或其他违规用途。
- 各插件目录内的 `LICENSE`、来源声明优先于本节；插件名称与商标归各自所有者。

## 许可

除各插件目录另有声明外，本仓库内容采用 MIT 许可，见 [LICENSE](LICENSE)。
