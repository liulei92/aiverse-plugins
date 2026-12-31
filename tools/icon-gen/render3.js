const { Resvg } = require('/tmp/resvgtest/node_modules/@resvg/resvg-js');
const fs = require('fs');
const path = require('path');
const FEATHER = '/tmp/feather-icons/package/dist/icons';
const LUCIDE = '/tmp/lucide/package/icons';
// PNG 尺寸读取（避免依赖额外库，直接解析 IHDR）
function pngSize(buf) {
  return { w: buf.readUInt32BE(16), h: buf.readUInt32BE(20) };
}
function inner(name) {
  let file = path.join(FEATHER, name + '.svg');
  if (!fs.existsSync(file)) file = path.join(LUCIDE, name + '.svg');
  if (!fs.existsSync(file)) throw new Error('missing svg: ' + name);
  const svg = fs.readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  return svg.match(/<svg[^>]*>([\s\S]*)<\/svg>/)[1];
}
// 先用 10x 渲染求 alpha 包围盒（alpha 扫描用粗糙网格即可）
function bboxOf(name, color, sw) {
  const probe = 240; // 24 * 10
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${probe}" height="${probe}" viewBox="0 0 24 24">
    <g fill="none" stroke="${color}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">${inner(name)}</g></svg>`;
  const png = new Resvg(svg, { fitTo: { mode: 'width', value: probe } }).render().asPng();
  const { decodePng } = require('./png.js');
  const { w, h, data } = decodePng(png);
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (data[(y * w + x) * 4 + 3] > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) throw new Error('empty render: ' + name);
  const k = 10; // probe = 24 * 10 缩放
  return { x: x0 / k, y: y0 / k, w: (x1 - x0 + 1) / k, h: (y1 - y0 + 1) / k };
}
function build(name, color, o = {}) {
  const S = 192, fill = o.fill || 0.86, sw = o.strokeWidth || 2;
  const bb = bboxOf(name, color, sw);
  const s = (S * fill) / Math.max(bb.w, bb.h);
  const tx = (S - bb.w * s) / 2 - bb.x * s;
  const ty = (S - bb.h * s) / 2 - bb.y * s;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${S}" height="${S}" viewBox="0 0 ${S} ${S}">
    <g transform="translate(${tx},${ty}) scale(${s})" fill="none" stroke="${color}" stroke-width="${sw}" stroke-linecap="round" stroke-linejoin="round">${inner(name)}</g></svg>`;
}
function png(name, color, o) {
  return new Resvg(build(name, color, o), { fitTo: { mode: 'width', value: 192 } }).render().asPng();
}
module.exports = { build, png, inner, bboxOf };
