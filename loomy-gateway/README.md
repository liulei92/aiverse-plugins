# Loomy 网关（AiVerse 插件）

把 Loomy 账号接成本地 OpenAI 兼容网关：短信验证码或粘贴 session 登录、账号池、模型目录、对话、生图、积分与每日刷新。

当前版本 **1.0.0（开发中）**。已交付：插件骨架、凭据存储、登录协议、模型目录、对话、生图、积分与每日刷新；正在进行真机联调。

## 安装

插件在宿主里以常驻进程运行，自己起一个本地网关，并在启用时把提供商条目写进「设置 → 提供商」。

- 默认端口 **8947**，只监听 `127.0.0.1`；需要同网段设备访问时在插件页打开「允许局域网访问」。
- 宿主的提供商编辑页要求 API Key 非空：插件页可生成一枚随机密钥（推荐），或关闭访问校验后随便填一个非空值（如 `loomy`）。

## 账号与积分

- 账号行可开关启停、签到、⋯ 菜单（置顶/上移/下移/刷新积分/签到/重新登录/删除）。
- 积分卡显示可用合计与「今日已刷新 x / y」，可一键刷新全部；单个账号的刷新在 ⋯ 菜单里。
- 每日刷新（签到）是 Loomy 的 first-login：服务端对当日首登与重复调用都回成功，所以插件用调用前后的每日余额差判定——涨了才算领取（claimed +N），没涨就是已领过（done），读不到前置余额报 failed，不冒充成功。
- 凭每日额度北京时间零点重置；每日积分用完但永久积分还有时账号仍可用。

## 配置模型

- 聊天模型：到「设置 → 默认模型」选 `Loomy（插件内置）` 下的条目。
- 生图模型：到「设置 → 默认模型 → 生图模型」里选 Loomy 的 `image` 模型（`doubao-seedream-5-lite` 等）。
- 未登录时模型页只有静态表；登录后点「重新拉取」换成账号的实时目录。

## 登录

- **短信验证码**：填中国大陆 11 位手机号 → 发送 → 填 6 位码。验证码与 `msgid` 只在插件进程内存里停留，5 分钟作废，页面不保存。
- **粘贴 session**：从 Loomy 客户端或网页拿到 `token` 头的值粘进来。每条 session 各自成一个账号。
- 同一手机号重新登录会覆盖原记录（保留启用状态、顺序与积分）。session 申请时长为 14 天，Loomy 没有续期接口，过期要重新登录。

## 凭据存放

账号池整体存宿主的 `host.secrets`（Android Keystore AES-256-GCM 加密，按插件隔离，卸载即清除），落在配置目录里的只有端口、策略、密钥这类偏好。日志、页面、工具返回与 `/v1/me` 一律只出掩码与尾号。

## 能力边界

- 路由：`/v1/models`、`/v1/me`、`/v1/chat/completions`（非流式 + SSE + 工具调用透传）、`/v1/images/generations`、`/health`。
- 不转发 `/images/edits`（Loomy 网关是否接受 multipart 改图未实测，固定 404 + 说明）。
- 不在宿主设置页显示余额；积分只在插件页展示。
- 只支持 `openai` 格式；不支持 `anthropic` / `gemini` 上游转换。

## 对话与生图

- 宿主用 `max_completion_tokens`，上游不认时自动降级成 `max_tokens` 重试一次，进程内记住不再试。
- 思考档折进 low/medium/high（minimal→low，max→high，未知删除）；只有旧版 deepseek 线把 data-URI 图片转 `<image_base64>` 标记。
- 请求头带 `charset=utf-8`（上游对无 charset 的 body 按 GBK 解）与 Loomy 2.0 客户端身份头；生图另带 `X-Loomy-Request-Purpose: image_generate`。
- 登录失效（业务码 020002/100002）→ 401 并标红账号换号重试；不带登录码的 401/403 视为代理拦截，账号保留有效；400/413/422 提到 `max_completion_tokens` 或 `stream_options` 会自动降级。
- 同一 Loomy 账号的对话、生图、积分和签到请求共享 FIFO 串行队列，避免宿主批量模型测试并发打爆账号限流；上游 429 后记录账号级冷却（生图/对话同时记录模型级），按 `Retry-After`（秒数或 HTTP-date）恢复前不会继续请求该账号。账号行显示冷却剩余时间，⋯ 菜单可手动解除。
- 上游中文说「内容太长」时改写成宿主认的 `maximum context length exceeded`，状态码不动，让宿主走上下文压缩。
- 生图只透传 `model`/`prompt`/`n`/`size` 四个字段；返回的 `data[].url` 原样给宿主，由宿主自行下载。

## 宿主侧降级说明

宿主 v1.0.6 上启动时会看到一条「提供商注册跳过：unknown host method: host.providers.register」，这是该版本的预期行为（条目由清单写入），不是错误。

请求形态移植自 Loomy 2.0 桌面客户端与 [aimod-cc/agent2api](https://github.com/aimod-cc/agent2api)（MIT）的 `providers/loomy`，并对照 `magpie-community/plugins` 的 `packages/loomy@0.1.14`。账号域签名（HMAC-SHA1 九段待签串）复现客户端行为，其 AK/SK 为客户端安装包内置常量，只在插件代码内使用，不写入文档、日志或界面。

## 排障

- 插件日志页或 App 日志里搜 `Loomy`。
- `curl http://127.0.0.1:8947/v1/me -H "Authorization: Bearer <key>"` 看账号池概览（只有掩码与尾号）。
- 宿主 v1.0.6 上启动时会看到一条「提供商注册跳过：unknown host method: host.providers.register」，这是该版本的预期行为（条目由清单写入），不是错误。

## 许可

MIT。