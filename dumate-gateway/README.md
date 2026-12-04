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

## 运行参数

- 默认监听 `127.0.0.1:8937`；设置页可开「允许局域网访问」，改为监听 `0.0.0.0`，页面给出并支持复制本机网段地址
- 端点：`/v1/models`、`/v1/chat/completions`、`/v1/me`、`/health`
- 调度策略：积分优先（默认）/ 轮转 / 顺序；签到按北京时间日去重
- 默认透传 `stream_options.include_usage`：上游回 usage，宿主才能显示 `↑in ↓out` 与首字/均速；上游 400 报不认这个字段时自动剥掉重试并记住，之后直接不带（此时统计为 0，不做伪造）

## 测试

```bash
node test/harness.mjs
```

离线冒烟：Cookie 解析与域过滤、推理档位改写、模型清单映射、SSE 翻译与聚合、token 单飞、
签到五分支、401 自愈、网关流式/非流式集成。不联网、不消耗积分。

## 许可

MIT。协议核心移植自 [R227BOUT/magpie-dumate](https://github.com/R227BOUT/magpie-dumate) **v0.3.0**（`1d950b3`），
原始版权声明见 `LICENSE`。上游更新时的同步范围见 `~/workspace/handoff/dumate-gateway-handoff.md`。