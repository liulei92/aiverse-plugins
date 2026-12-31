const { Resvg } = require('/tmp/resvgtest/node_modules/@resvg/resvg-js');
const fs = require('fs');
const path = require('path');
const { decodePng } = require('./png.js');
const MSYM = '/tmp/msym/package/rounded';
function inner(name) {
  const file = path.join(MSYM, name + '-fill.svg');
  if (!fs.existsSync(file)) throw new Error('missing material symbol: ' + name);
  const svg = fs.readFileSync(file, 'utf8').replace(/<!--[\s\S]*?-->/g, '');
  return svg.match(/<svg[^>]*>([\s\S]*)<\/svg>/)[1];
}
function bboxOf(name, color) {
  const probe = 240; // 960 网格按 0.25 缩放
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${probe}" height="${probe}" viewBox="0 0 960 960">
    <g fill="${color}" transform="translate(0,960)">${inner(name)}</g></svg>`;
  const png = new Resvg(svg, { fitTo: { mode: 'width', value: probe } }).render().asPng();
  const { w, h, data } = decodePng(png);
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    if (data[(y * w + x) * 4 + 3] > 8) { if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y; }
  }
  if (x1 < 0) throw new Error('empty: ' + name);
  return { x: x0, y: y0, w: x1 - x0 + 1, h: y1 - y0 + 1, probe };
}
function build(name, color, o = {}) {
  const S = 192, fill = o.fill || 0.86;
  const bb = bboxOf(name, color);
  // probe 像素 -> 192 画布像素
  const k = S / bb.probe;
  const bxp = bb.x * k, byp = bb.y * k, bwp = bb.w * k, bhp = bb.h * k;
  const f = (S * fill) / Math.max(bwp, bhp);
  const tx = (S - bwp * f) / 2 - bxp * f;
  const ty = (S - bhp * f) / 2 - byp * f;
  const scale = f * (S / 960); // 960 网格 -> 192 画布，再乘 bbox 归一化因子
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${S}" height="${S}" viewBox="0 0 ${S} ${S}">
    <g transform="translate(${tx.toFixed(2)},${ty.toFixed(2)}) scale(${scale.toFixed(6)}) translate(0,960)" fill="${color}">${inner(name)}</g></svg>`;
}
function png(name, color, o) {
  return new Resvg(build(name, color, o), { fitTo: { mode: 'width', value: 192 } }).render().asPng();
}
module.exports = { build, png, inner, bboxOf };
