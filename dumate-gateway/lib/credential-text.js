'use strict';

/**
 * 账号凭据文本的批量拆分与导出拼装（纯函数，供 dist/main.js 与 harness 共用）。
 */

/** 一个账号的 cookies 数组拼成 Cookie 头串；无可用项返回空串。 */
function cookieHeaderOf(cookies) {
  return (Array.isArray(cookies) ? cookies : [])
    .map((item) => ({
      name: String((item && item.name) || '').trim(),
      value: item && item.value != null ? String(item.value) : '',
    }))
    .filter((item) => item.name && item.value !== '')
    .map((item) => `${item.name}=${item.value}`)
    .join('; ');
}

/** 导出文本：一行一个账号的 Cookie 头串；无凭据账号记入 skipped。 */
function exportBundle(accounts) {
  const lines = [];
  const skipped = [];
  for (const account of Array.isArray(accounts) ? accounts : []) {
    const line = cookieHeaderOf(account && account.cookies);
    if (line) lines.push(line);
    else skipped.push((account && account.name) || String((account && account.uid) || '').slice(-4) || '未命名账号');
  }
  return { text: lines.join('\n'), count: lines.length, skipped };
}

/** 批量导入文本拆分：按换行与 --- 分隔，去空行，批内去重（保留首次出现顺序）。 */
function splitCredentialTexts(text) {
  const out = [];
  const seen = new Set();
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^-{3,}$/.test(line)) continue;
    if (seen.has(line)) continue;
    seen.add(line);
    out.push(line);
  }
  return out;
}

module.exports = { cookieHeaderOf, exportBundle, splitCredentialTexts };
