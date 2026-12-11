---
name: sv-parser
description: 解析抖音、小红书、哔哩哔哩、微博的分享链接并下载到执行环境。用户发来短视频/图文分享文案，或要求保存视频、原图、封面、背景音乐时使用。
---

# 汲影

## 顺序

1. `svp_parse` — 传**整段分享文案**（文案里可能带 `xsec_token`），拿 `resourceId` 与 `media[]`。
2. **把清单交给用户**（见下），等用户说要哪些。
3. `svp_download` — 传 `resourceId`；只要某几条就带 `index`。立即返回 `jobId`，不要在此等待。
4. `svp_jobs` — 查 `jobId` 拿进度与 `files[].path`；不带 id 看最近任务（列表不含文件明细）。

`svp_status` 只在需要确认平台可用性或凭据时调，不必每次都调。

## 解析后必须列清单

只回一个 `resourceId` 用户没法选。按下面格式给：

```
抖音 · 雾屿集 ｜ 治愈系壁纸 · 暮色壁纸铺 · 4 项
1. 图片 · 雾屿集_1.webp · 60 KB
2. 图片 · 雾屿集_2.webp · 127 KB
3. 音频 · 雾屿集_audio.m4a · 2.2 MB

全部下载，还是只要其中几条？
```

`media[].size` 为空就省掉该列。只有一个条目时直接问「要下载吗」，不必列清单。

## 只要其中某几条

`index` 从 `media[].index` **原样复制**（0 起），不要自己换算；要两条就调两次 `svp_download`。

## 下载完发图

图片类下载完成后用 `sendFile` 展示前 1–3 张，其余只报数量和目录。视频/音频不要自动发（体积大、有大小上限）。插件自己没有往会话塞图的能力，这步只能由你做。

## 约束

- **不回传直链**：只给 `resourceId`，直链留在插件内存，10 分钟后过期；`RESOURCE_EXPIRED` 就重新解析。
- **画质不承诺原画**：B 站未登录 720p、小红书最高 720p、抖音图集是无水印压缩图；`quality=compressed` 时别说过「拿到原图」。
- **平台差异**：抖音图文的 `video` 字段是 BGM（单独一条音频）；小红书实况是图片 + 配套视频（同段号）。
- **抖音主页批量不可用**：feed 接口要 `a_bogus` 签名、页面又是 JSVMP 反爬挑战，已从平台选项和 `platform` 枚举摘掉；用户发主页链接时直接说明不支持，不要反复重试（报 `NOT_IMPLEMENTED`）。
- **冷却**：`RATE_LIMITED` 表示该平台刚被风控，返回里带剩余秒数，冷却期内不要重试。
- **下载**：默认落工作区 `download/`，并发 3；批量一次调用即可，不要逐条建任务。

## 失败怎么办

| 码 | 处理 |
|---|---|
| `LINK_UNSUPPORTED` / `PARSE_FAILED` | 让用户重发完整分享文案；小红书缺 `xsec_token` 最常见 |
| `NEED_CREDENTIAL` | 请用户在设置里录凭据；抖音主页要整段 Cookie |
| `PLATFORM_REJECTED` | 作品删除或需登录，如实告知，不重试 |
| `RATE_LIMITED` | 报剩余秒数，等待，别立刻重试 |
| `NO_ENGINE` / `NO_SPACE` | 执行环境缺 curl 或空间不足，告知用户 |
| `DOWNLOAD_FAILED` | 附退出码与末尾输出 |

微博目前未验证（`svp_status` 回 `verified: false`），解析失败属正常，别反复重试。