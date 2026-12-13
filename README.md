# aiverse-plugins

个人开发的 AiVerse 插件源码合集。每个插件一个子目录，安装包通过本仓库的 GitHub Release 发布。

## 插件

| 插件 | 目录 | 插件 ID | 说明 |
|---|---|---|---|
| 百度搭子网关 | [`dumate-gateway/`](dumate-gateway/) | `liulei92.dumate-gateway` | 把百度搭子账号的模型积分接成本地 OpenAI 兼容网关 |
| 剪贴板助手 | [`clip/`](clip/) | `liulei92.clip` | 写入或读取系统剪贴板，生成文本后主动复制并弹提示条 |
| GPT 网关 | [`gpt-gateway/`](gpt-gateway/) | `liulei92.gpt-gateway` | 把 begamob 反代模型与 goatchat 生图接成本地 OpenAI 兼容网关 |
| 秒悟网关 | [`meoo-gateway/`](meoo-gateway/) | `liulei92.meoo-gateway` | 把秒悟（Meoo）账号经 OpenAI 兼容网关接成本地网关，设备/Cookie 登录 |
| 星辰文生图网关 | [`teleai-gateway/`](teleai-gateway/) | `liulei92.teleai-gateway` | 把星辰 MaaS 的 Xing-Image2.0 文生图接成本地 OpenAI 兼容网关 |
| 汲影 | [`sv-parser/`](sv-parser/) | `liulei92.sv-parser` | 解析抖音、小红书、哔哩哔哩、微博的分享链接并下载到执行环境 |
| 破甲微实验室 | [`dsh-purge/`](dsh-purge/) | `liulei92.purge-lab` | 浏览、编辑并注入破甲提示词，安装随包红队技能包 |
| 预设提示词 | [`prompt-presets/`](prompt-presets/) | `liulei92.prompt-presets` | 把常用提示词一键插入输入框光标处，支持开关、排序与增删改 |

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
| 内置模型 | 22 个渠道声明模型（上下文 / 输出 / 工具 / 推理 / 识图标记） |

功能：

- 多账号池：积分优先（默认）/ 轮转 / 顺序三种调度，401 自动标失效并换号，429 冷却 10 分钟、5xx 与网络错误冷却 60 秒；
- 网页登录取 Cookie，登录页不可用时用粘贴 Cookie 兜底，入库只保留四项关键 Cookie；
- 每日签到与积分查询，按北京时间日去重，App 启动或聊天请求时自动触发；
- 局域网访问开关：开启后监听 `0.0.0.0`，账号页网关卡片上下两行显示本机 / 局域网地址并各自可复制；
- 请求日志：模型、账号尾号、流式、状态码、耗时、首字、tokens、换号次数，不记请求体与回复正文，日志自动脱敏。

上手：

1. 插件页「添加账号」：网页登录，或粘贴 `console.bce.baidu.com` 请求头里的 Cookie；
2. 宿主提供商选「百度搭子（插件内置）」，API Key 必须非空；插件默认不校验，填任意值即可，想加锁就到插件设置里生成访问密钥并填同一个；
3. 拉取模型列表。模型清单是渠道声明值，账号实际能调哪些以调用结果为准。

已知限制：

- 登录会话无法本地续期，过期只能重新登录；
- 同一个登录 WebView 里多账号会互相挤下线，被挤的会标红；
- 上游接口或客户端版本变化可能导致失效，插件直接透传上游错误，不做伪造；
- 不记录用量明细（上游没有明细接口），只有请求元数据。

协议核心移植自 [R227BOUT/magpie-dumate](https://github.com/R227BOUT/magpie-dumate)（MIT），许可与来源声明见 [`dumate-gateway/LICENSE`](dumate-gateway/LICENSE)。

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

## meoo-gateway（秒悟网关）

把秒悟（Meoo）账号接成本地 OpenAI 兼容网关。协议移植自 `@magpie-community/opencode-meoo-auth`（MIT，固定提交 b2116249）。

| 项 | 值 |
|---|---|
| 插件 ID | `liulei92.meoo-gateway` |
| 默认地址 | `http://127.0.0.1:19011/v1` |
| 提供商格式 | OpenAI 兼容（`api.meoo.host` 兼容网关） |
| 访问密钥 | 默认关闭；开启后校验 `Authorization: Bearer` / `x-api-key` |
| 内置模型 | 由项目 AK 拉取模型目录，ID 形如 `模型名@Meoo（秒悟）` |
| 工具 | `status` / `start` / `stop` / `models` / `accounts` / `add_account` / `remove_account` / `refresh_credit` / `checkin` |

功能：

- 三类凭据分开存：个人 AK（身份/积分/开项目）、项目 AK（模型网关）、网页 Cookie（签到与积分批次）；
- 设备授权与 Cookie 两种登录，Cookie 一次粘贴可完成登录 + 建个人 AK + 签到三件事；
- 项目凭证显式开通/复用（「开通项目」按钮），缺失时对话明确报错，**绝不把个人 AK 发到模型网关**；
- 对话经 `api.meoo.host` OpenAI 兼容网关转发，内置 1 MiB 请求体压缩（历史图片剥离、超长消息摇头去尾、tool 消息成对丢弃）；
- 积分优先个人 AK 总余额，失败退回 Cookie 批次合计；签到需 Cookie，无 Cookie 明确提示不可用；
- 宿主启动与每轮请求前自动看护网关（`app.started` / `agent.request.started`），手动 `stop` 后不再自动拉起。

上手：

1. 插件页登录（设备授权或粘贴 Cookie）；
2. 账号区点「开通 / 复用项目」拿到项目 AK，模型目录与对话就用它；
3. 提供商填 `http://127.0.0.1:19011/v1`，密钥按插件页设置；
4. 有 Cookie 的账号可在账号区「全部签到」领每日登录积分。

已知限制：

- 签到与积分批次需要网页 Cookie，设备授权拿不到 Cookie；
- 项目凭证开通会消耗 Meoo 云额度，额度满时只读复用已有项目、绝不删改远端项目；
- 宿主侧载与真机联调未验证，测试均为假上游桩；
- 本地不编译不跑宿主测试，验证以 harness 与真机为凭。

## teleai-gateway（星辰文生图网关）

把星辰 MaaS 的 Xing-Image2.0 文生图封装成本地 OpenAI 兼容网关，供宿主内置生图与对话生图使用。需要星辰平台 API Key + AppID。

| 项 | 值 |
|---|---|
| 插件 ID | `liulei92.teleai-gateway` |
| 默认地址 | `http://127.0.0.1:8927/v1` |
| 提供商格式 | OpenAI 兼容 |
| 访问密钥 | 默认关闭；局域网模式复用星辰 API Key |
| 内置模型 | `xing-image` |
| 工具 | `status` / `start` / `stop` |

功能：

- 异步生成链路：提交 `seq_id` → 回查轮询 → 签名 URL 下载，对宿主翻译成 OpenAI 格式；
- `/v1/images/generations` 支持 `n`（1-4，单次 `batch_size`）、`size` 按宽高比映射七档 `resolution_ratio`、`url` / `b64_json`；
- `/v1/chat/completions` 用 `xing-image` 出图，回 markdown 图链；
- 图片统一走 `/proxy/image` 白名单代理（只允许星辰文件域名）；
- 宿主启动与每轮请求前自动看护网关，手动 `stop` 后不再自动拉起；
- 配置页含凭证、画质分段、生图测试（提交与轮询分两段）与日志查看。

上手：

1. 插件页填星辰 API Key 与 AppID；
2. 启动网关（默认 8927）；
3. 提供商填 `http://127.0.0.1:8927/v1`，模型选 `xing-image`。

已知限制：

- 只做文生图，不支持参考图输入；
- 星辰异步接口通常约 30 秒出图，请求超时需放宽；
- 局域网模式与访问鉴权未真机验证。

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
| 内容 | 1 份 persona + 16 个角色提示词 + 28 个技能（全在包内 `data/`） |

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

## 开发

插件在 `~/.aiverse/plugin-dev/<目录>/` 开发（宿主监听该目录，改动会自动重打包），完成后同步到本仓库：

```bash
python3 scripts/sync-dev.py dumate-gateway
```

同步只覆盖对应插件目录，仓库根的文件不会被改动。

开发目录丢失或换机时，从本仓库恢复到 `~/.aiverse/plugin-dev/`（目标已存在会拒绝，加 `--force` 覆盖）：

```bash
python3 scripts/restore-dev.py dumate-gateway
```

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
2. 同步并跑自测：

```bash
python3 scripts/sync-dev.py dumate-gateway
node dumate-gateway/test/harness.mjs
```

3. 提交并打 tag，格式为 `<目录>-v<版本>`：

```bash
git add -A
git commit -m "feat(dumate-gateway): 改动说明（1.0.16）"
git tag dumate-gateway-v1.0.16
git push
git push --tags
```

4. tag 推送后 `release` workflow 自动打包并创建 Release，资产名固定为 `{插件ID}_{版本}.zip`；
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
