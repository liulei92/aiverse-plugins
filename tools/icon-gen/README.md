# 图标生成器（hyper-color-themes）

把 Feather / Lucide / Material Symbols 的矢量路径渲染成 192×192 位图，按配色体系上色，供 `hyper-color-themes` 主题包使用。

不是通用工具：键集合、语义分组、配色映射都与 `hyper-color-themes` 绑定。

## 文件

| 文件 | 作用 |
| --- | --- |
| `all-keys.json` | 187 个 glyph 键清单，与 `snow-ridge-themes` 完全一致 |
| `groups.json` | 187 键按语义分成 12 族（导航/文件/通讯/设置/终端/Git/编辑/提示/人物/状态/成功/时间） |
| `classify.py` | 生成 `groups.json` 的分组规则（顺序即优先级，先命中先用） |
| `solid-map.json` | 187 键 → Material Symbols 名称映射（实心版用，逐条人工核对过） |
| `palette.py` / `palette2.py` | 色板求解：给定色相与目标相对亮度，二分求 HSL 明度 |
| `palette-C2.json` | 大地配色（7 槽位，浅/深两值） |
| `palette-graphite.json` | 石墨金配色 |
| `vivid-palette.json` | 电光配色（蓝/品红/中性三值） |
| `C2-colors.json` / `graphite-colors.json` / `vivid-colors-final.json` | 187 键 → 该套配色的浅/深色值 |
| `png.js` | 最小 PNG 解码器（拆 IHDR/IDAT，还原 filter），用于求 alpha 包围盒 |
| `render3.js` | 线性版渲染：Feather/Lucide 路径 + 指定线宽描边 |
| `render4.js` | 实心版渲染：Material Symbols Filled 路径填充 |

## 依赖

```bash
npm install @resvg/resvg-js
cd /tmp && npm pack feather-icons lucide-static @material-symbols/svg-400
# 各自 tar xzf 解压
```

实测版本：`@resvg/resvg-js` 2.6.2、`feather-icons` 4.29.2、`lucide-static` 1.97.0、`@material-symbols/svg-400` 0.51.0。

`render3.js` / `render4.js` 顶部有 SVG 源路径常量（`FEATHER`、`LUCIDE`、`MSYM`），换机器需要改这三行。

## 渲染

```bash
node -e "
const r3=require('./render3.js'), r4=require('./render4.js');
const colors=require('./C2-colors.json'), keys=require('./all-keys.json');
const mapping=require('./solid-map.json');
for (const k of keys) {
  // 线性版：线宽 2.55 圆头
  fs.writeFileSync('out/line/'+k+'.png', r3.png(k, colors[k][0], {strokeWidth:2.55}));
  // 实心版
  fs.writeFileSync('out/solid/'+k+'.png', r4.png(mapping[k], colors[k][0]));
}
"
```

要点：

- 每个图标先以 10 倍渲染求 alpha 包围盒，再按包围盒归一化到画布 86%，所以 187 枚视觉重量一致。
- `colors[k][0]` 是浅色值，`[1]` 是深色值。位图实际只吃 alpha（主题 JSON 写了 `lightColor`/`darkColor` 后宿主用 SrcIn 染色），所以渲染用哪个值只影响预览。
- 两个特例：`play-circle` 复用 `volume-2`（宿主三处 `PlayCircle` 全是语音朗读）；`chat.stop` 用 Material `stop` 缩到 0.65。

## 转 webp

```python
from PIL import Image
im = Image.open(src).convert('RGBA')
im.save(dst, 'WEBP', lossless=True, quality=100, method=4)
```

`method=6` 体积略小但慢十倍，190 个文件会超时，用 4。

## 历史教训

- 渐变描边在 24–26px 下几乎看不见，只在 192 大图明显，不要用它做特色。
- 十二色均分必然混乱；没有主色的多色体系就是「打翻的调色盘」。
- 颜色数量要与语义绑定：同族同色（文件族全蓝、Git 族全橙），否则看起来是随机上色。
- 「减重」不要用 alpha 减淡或 erode，24px 下会发虚发灰。
