'use strict';
const { validateCookies } = require('./doubao-work');
const LOGIN_URL = 'https://www.doubao.com/chat/';
const TARGET_DOMAIN = 'doubao.com';
async function verifyAndStore(cookieInput, accounts, options) {
  const verified = await validateCookies(cookieInput, options);
  const saved = await accounts.update((list) => {
    const current = accounts.find(list, verified.uid);
    if (current) { current.cookies = verified.cookies; current.name = verified.name || current.name; current.valid = 'ok'; current.lastLoginAt = Date.now(); current.invalidAt = 0; return { updated: true }; }
    list.push(accounts.makeAccount(verified)); return { updated: false };
  });
  return { ok: true, uid: verified.uid, name: verified.name, updated: saved.updated };
}
function validateFinalUrl(url) { let parsed; try { parsed = new URL(String(url)); } catch { throw new Error('宿主没有返回有效的登录完成 URL'); } if (parsed.protocol !== 'https:' || !(parsed.hostname === TARGET_DOMAIN || parsed.hostname.endsWith(`.${TARGET_DOMAIN}`))) throw new Error('登录完成页面不属于豆包目标域'); return parsed.href; }
module.exports = { LOGIN_URL, TARGET_DOMAIN, verifyAndStore, validateFinalUrl };
