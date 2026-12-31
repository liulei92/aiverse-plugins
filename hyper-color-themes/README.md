# 彩色图标主题包 / Colorful Icon Themes

一个主题包内含六套图标主题：三套配色（**大地**、**石墨金**、**电光**）× 两种图形（**线条**、**实心**）。图标无背景块。

## 四套主题

| theme id | 名称 | 配色 | 图形 |
| --- | --- | --- | --- |
| `earth-line` | 大地 · 线条 | 雾蓝主 / 陶土·橄榄·赭·暖灰 | Feather / Lucide 路径，线宽 2.55 圆头 |
| `earth-solid` | 大地 · 实心 | 同上 | Material Symbols Filled |
| `graphite-line` | 石墨 · 线条 | 冷灰主 / 暖灰辅 / 金点睛 | Feather / Lucide 路径，线宽 2.55 圆头 |
| `graphite-solid` | 石墨 · 实心 | 同上 | Material Symbols Filled |
| `vivid-line` | 电光 · 线条 | 电蓝主 / 品红 / 少量中性灰 | Feather / Lucide 路径，线宽 2.55 圆头 |
| `vivid-solid` | 电光 · 实心 | 同上 | Material Symbols Filled |

## 大地配色

| 层 | 数量 | 浅色 / 深色 |
| --- | --- | --- |
| 雾蓝（主） | 92 | `#799AB1` / `#AABFCD` |
| 陶土 | 34 | `#BD8973` / `#D6B5A7` |
| 橄榄 | 19 | `#899C54` / `#B3C18D` |
| 暖灰 | 15 | `#A19388` / `#C4BAB3` |
| 赭石 | 13 | `#B58E4B` / `#D1B98E` |
| 点睛红 | 8 | `#D05E4D` / `#E29C91` |
| 点睛青 | 6 | `#3A8E88` / `#5CBCB6` |

## 石墨金配色

| 层 | 数量 | 浅色 / 深色 |
| --- | --- | --- |
| 冷灰（主） | 155 | `#8997A6` / `#B4BDC6` |
| 金（Git / 分享 / 刷新 / 铃铛） | 14 | `#A98228` / `#D5AD4D` |
| 警示红 | 8 | `#C06654` / `#D79F94` |
| 成功青 | 6 | `#618991` / `#96B3B9` |
| 浅驼（星标 / 心形 / 书签 / 旗） | 4 | `#B18E79` / `#CEB8AB` |

## 电光配色

| 层 | 数量 | 浅色 / 深色 |
| --- | --- | --- |
| 电蓝（主） | 121 | `#4075F3` / `#629CF3` |
| 品红（动作 / 状态 / 媒体） | 55 | `#EF4198` / `#F279B2` |
| 中性灰（箭头 / 更多 / 菜单） | 11 | `#969EAD` / `#B7BCC4` |

## 设计约定

- 图标 192×192 RGBA webp（无损），图形按 alpha 包围盒归一化到画布 86%，视觉重量统一。
- 187 个 glyph 均写 `lightColor` / `darkColor`，随明暗模式切换；写了颜色后不跟随选中、错误等角色色（与雪岭主题一致）。
- `play-circle` 复用喇叭（宿主三处 `PlayCircle` 均为语音朗读），`play` 保留三角（WebServer 启动服务用）。
- 三个位置键中 `chat.idleSend`、`chat.stop` 保留白色 tint（描在 primary 底按钮上），`settings.proxy` 跟主色。

## 已知取舍

- `file-minus` 在 Material Symbols 中没有「文件减号」，实心版用 `file_copy_off`（文件加斜线）代替。
- `circle` 在实心版为实心圆盘，线性版为空心圆环。

## 许可

MIT
