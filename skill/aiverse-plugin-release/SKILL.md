---
name: "aiverse-plugin-release"
description: "AiVerse 插件从开发目录同步进 GitHub 仓库、打包、tag 发版、维护自建 index.json 索引与上架 yhdmgf/aiverseRules 商店的流程，版本以本地 plugin.json 为准，含可复制的常用提示词。用户说发布插件、发版、打 tag、上架商店、同步插件到仓库、release 没有、接入插件、商店索引时使用。"
---
# AiVerse 插件发布

开发在 `~/.aiverse/plugin-dev/<目录>/`（宿主监听、改完自动重打包），发布在 `~/workspace/aiverse-plugins/`（git 仓库）。源码以开发目录为准，仓库是镜像；开发目录丢失或换机时先 `python3 scripts/restore-dev.py <目录>` 从仓库恢复（目标已存在会拒绝，`--force` 才覆盖），再继续后续流程。

## 接入新插件

1. `plugin.json` 的 `repository` 改成 `https://github.com/liulei92/aiverse-plugins`；
2. `python3 scripts/sync-dev.py <目录>`，再 `python3 scripts/package.py <目录>`（打包前按宿主清单规则校验，报错按提示改）；
3. 根 README 插件表加一行，加 `## <目录>（中文名）` 章节；
4. 根 `index.json` 的 `plugins` 加条目（字段见[索引](#索引indexjson)），`python3 scripts/validate_index.py` 通过；
5. 提交 `feat(<目录>): 接入插件仓库（<版本>）`。

页面资源：新插件的页面优先用编译版，上游 1.16 起宿主不再内置 Vue 与 UI 组件库，新页面用 Vite + Vue SFC 构建，自行 `import` `vue`、`vue-router`、`@jieapi/plugin-sdk/ui` 与 `@jieapi/plugin-sdk/ui.css`（可从 `npm create aicode-plugin@latest` 起步）；仓库存量插件继续用 `pages/vendor/` 静态拷贝，不迁到编译版，也不把静态拷贝照抄到新插件。

## 发版

版本以本地 `plugin.json` 为准：本地跳到多少就发多少，云端不在远端版本上重算。

**先有明确发版指令再动手**：下面 1–6 步的 commit / tag / push 只在用户明确说了发版（「发吧」「可以发」「准备发布」都算）之后才做。「可以，按这个来」「就按你的建议改」「按这个来」只批准了改内容，不等于批准发版——改完停在「改动就绪、待验收」，报告改动与 harness / smoke 结果，等一句明确发版指令。2026-12-21 教训：loomy 1.0.7 把「可以，按这个来」当成发版授权直接 commit/tag/push 上去了，用户随后问「没得到我的明确指令你就发？」。

1. 确认目标版本没发过：

```bash
ver=$(node -p "require('./<目录>/plugin.json').version")
git tag -l "<目录>-v$ver"
```

有输出表示该版本已发布，先升清单版本再继续；

2. `python3 scripts/sync-dev.py <目录>`，`node <目录>/test/harness.mjs` 全绿，`python3 scripts/package.py <目录>` 通过清单校验；
3. 根 `index.json` 里该插件的 `version` 改成同一版本（漏改时商店仍指旧版），`python3 scripts/validate_index.py` 通过；
4. 文案同步：改动碰到 `plugin.json` 的贡献项（`contributes.tools` / `uiEntries` / `hooks`）或删除某个功能时，两份 README 一起改——插件目录那份（打进 zip，`package.py` 只收它）与仓库根 `## <目录>` 章节那份。按 `contributes.tools` 的 id 列表逐项核工具表和功能行；loomy-gateway 1.0.1 删了签到只改了前者，根 README 的 `checkin` 挂了一个版本才清掉；
5. `git add -A && git commit`，`git tag <目录>-v<版本>`，`git push origin main`，tag 按每批最多 3 个推（`git push origin <tag1> <tag2> <tag3>`）；
6. `release.yml` 校验 tag 与清单版本一致后自动出包 `{id}_{version}.zip`。

## 网关双写与发布续传

- 网关插件保留 `plugin.json` 的 `contributes.providers`，并在 `dist/main.js` 调用 `host.providers.register`；provider ID、名称、`format`、默认端口两侧保持一致。
- 版本递增后核对开发目录 `plugin.json`、仓库插件 `plugin.json`、根 `index.json` 三处一致，再跑 harness、`package.py`、`validate_index.py`；真机验收完成、**且用户明确说了发版**才 commit/tag/push（批准改内容 ≠ 批准发版，见「发版」开头）。
- 若 `main` 已推送但 tag 推送失败，不重复提交或创建 tag，直接重试已有 tag，并用 `git ls-remote --tags origin 'refs/tags/<tag>'` 核对远端：

```bash
git push origin <已有 tag>
git ls-remote --tags origin 'refs/tags/<已有 tag>'
```

## 商店

本仓库 `https://github.com/liulei92/aiverse-plugins` 已在官方地址池里：根 `index.json` 有条目、tag 推上去由 workflow 出 Release 资产，商店就能装到——**发版即分发**，不用逐个上传 zip。loomy / gpt / teleai / dumate 几个网关从没走过上传，都是这么上的。

只有这两种情况才单独处理：需要控制索引字段或抢先出条目（走 [yhdmgf/aiverseRules](https://github.com/yhdmgf/aiverseRules) 的 PR 流程），或把 zip 递宿主后台上传。后台上传那条线的审核限制：单文件 ≤ 2 MiB、解压 ≤ 16 MiB、禁可执行/脚本、`publisher` 等于 id 首段，`sources/` 与 `packages/` 由商店自己展开。索引 `repository` 与包内清单一致，这条两条路都适用。

## 索引（index.json）

根目录 `index.json` 是自建商店来源，旁人添加来源时填：

```
https://raw.githubusercontent.com/liulei92/aiverse-plugins/main/index.json
```

宿主只认 `{"schema_version": 1, "plugins": [...]}` 对象格式，旧式顶层数组直接判解析失败。index ≤ 2 MiB、条目 ≤ 5000、`id` 全表唯一。

| 字段 | 约束 |
| --- | --- |
| `id` | `作者名.插件名`，各段 1–32 字符 |
| `name` / `description` | 单一字符串或 `{"default": …, "zh-CN": …}` 语言映射，≤ 120 / 2000 字符且非空 |
| `author` | 必须等于 id 第一段，允许中文 |
| `repository` | https 且主机为 github.com，与包内清单一致 |
| `version` | 语义化版本，不带 v 前缀 |
| `tags` | ≤ 4 个不重复，取值 `provider` `tool` `skill` `agent` `mcp` `ui` `integration` `other` |
| `logo` / `homepage` | 可选，必须 https；无图标就不写，商店回落内置图标 |
| `min_app_version` | 可选，高于当前 App 版本时商店标「不兼容」 |
| `package_url` | 可选直链；不写时按 release 资产名 `{id}_{version}.zip` 解析，tag 格式不限 |

要点：

- 条目与 `plugin.json` 同源，`id` / `version` / `author`(=publisher) / `repository` 不一致会在安装预览被判 `PREVIEW_FAILED`，`repository` 不符另有 `REPOSITORY_MISMATCH`；
- `logo` 指向本仓库 `main` 分支的 `assets/icon.png` 时，该文件必须真实存在，否则商店列表裂图；
- `scripts/validate_index.py` 做结构校验并交叉核对每个 `plugin.json`，漏条目、版本漂移都会报错；CI 的 `verify` 同样跑它。

## 开发与侧载构建注意

官方开发规则在 `aiverse-plugin-skill`，作为子 skill 使用；本技能只记本仓库的发布链路与实测经验。

- 手工构建也带宿主环境变量：`AICODE_SKIP_PAGE_BUILD=1 npm run build`（pnpm 下为 `pnpm run build`）。宿主自动重载本来就带它；不带会多跑一遍 Vite 页面构建并写出 `test/harness-core.mjs`，而宿主 watcher 的忽略名单不含 `test/`，于是多触发一次重载。
- 侧载单次重载耗时构成（workbuddy-gateway 实测）：`npm install --no-audit --no-fund` 即使 up to date 约 2 s + 宿主构建约 0.78 s（`--no-minify` 约 0.43 s）+ 500 ms 去抖 + `reloadDevelopment` 的目录全量 SHA-256 指纹与内容重读 + `archiveSha256` 变化触发插件进程关闭重启。定位「侧载变慢」按这条链查，不要只看编译。
- 构建命令跟随宿主「插件依赖包管理器」设置：npm 时 `npm run build`，pnpm 时 `pnpm run build`（宿主开发模式默认 npm，1.0.8 起可在插件页右上角设置切换）。
- 不给编译型插件推荐常驻 `npm run watch` / `pnpm run watch`：与前一次保存后的宿主构建并行重复构建。纯 JS 插件无 `build` 脚本即不触发编译，存量插件不必迁 TS + Vue。切 pnpm 后依赖共享靠容器全局 pnpm store 的硬链接，写锁文件后 `pnpm install --frozen-lockfile` 可复现。pnpm 走 `--link2symlink` 的 PRoot 环境里不要手删 store 的 `.l2s.*` 条目，会留悬空链接把 store 弄坏；清 store 从宿主侧整体删目录。
- 容器里 pnpm 的可用性：环境安装会自动装 pnpm（固定 `pnpm@10`，失败再试 corepack，见 `env-common.sh`），宿主开发模式与依赖准备缺 pnpm 时也会自动安装并校验可执行性，不再默认「容器可能未装 pnpm」。
- 不要从 `build.mjs` 移除 `test/harness-core.mjs` 的生成：`scripts/preflight.py` 的 `GENERATED_PATHS` 在 `build` 与 `test` 前后比对产物哈希；`test/harness.mjs` 自带 mtime 检测可按需重编，但 build 不产出会导致 CI 报「构建产物与仓库不一致」。
- CI 依赖与脚本按锁文件选包管理器：目录有 `pnpm-lock.yaml` 走 `pnpm install --frozen-lockfile` + `pnpm run`，否则 `npm ci` + `npm run`；workflow 里 setup-node 之后需 `pnpm/action-setup@v4`（version 10）。仓库只留一份锁文件：选 pnpm 就删 `package-lock.json`，否则 `npm` 会在下一次安装重新生成它。

## 要点

- 清单限制：贡献项的 `description` ≤ 600 字符、`title`/`name` ≤ 80，超了宿主判「清单无效」，harness 与 CI 都不查这项；
- 包必须带 `lib/`（dist 依赖）；
- harness 用绝对路径，不依赖 cwd；
- 测试 HTTP 客户端加 `agent: false`；
- workflow 在 `set -e` 下用 `if`，不用 `[ ] &&`；
- GitHub 对一次推送超过 3 个 tag 不生成 push 事件，`release` 不会触发（官方文档：Events will not be created for tags when more than three tags are pushed at once）；多插件一起发版按每批 ≤3 个 tag 推。2026-12-23 七个 tag 一次推过，删远端 tag 重推才出 Release；
- PRoot 里不要 `mv` git 仓库；
- CI 的 node 用 22。

## 验证

harness 全绿、`package.py` 清单校验通过并输出正常、`python3 scripts/validate_index.py` 通过、Actions `verify` 与 `release` 都成功、App 里添加来源能拉到全部条目且安装预览不报 `PREVIEW_FAILED` / `REPOSITORY_MISMATCH`。

## 常用提示词

- 新插件接入：`把 <目录> 接入 aiverse-plugins 仓库：改 repository、同步、打包、README 加章节、提交。`
- 发版：`发布 <目录>：版本用本地 plugin.json 的值，确认没发过，同步、跑测试、提交、打 tag、推送，并核对 release 资产。`
- 只同步：`把 <目录> 同步到 aiverse-plugins 并提交。`
- 状态核对：`检查 <目录> 的 release 与商店条目状态。`
- 索引维护：`更新 aiverse-plugins 的 index.json：条目与各 plugin.json 对齐，跑 validate_index.py，提交。`
- CI 修复：`CI 挂了，拉 verify 日志定位并修，修完回写 plugin-dev 再同步。`

## 技能自身

母版在本仓库 `skill/aiverse-plugin-release/`（正文、脚本、workflow 镜像）。仓库改完安装到宿主技能：

```bash
python3 scripts/install-skill.py aiverse-plugin-release --force
```

直接改了 `~/.aiverse/skills/aiverse-plugin-release/` 时回写仓库：

```bash
python3 scripts/sync-skill.py aiverse-plugin-release
```
