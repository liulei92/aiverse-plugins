import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { spawn } from 'node:child_process';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'workbuddy-harness-'));
const bundle = path.join(root, 'test/harness-core.mjs');

function newestSourceMtime() {
  let newest = 0;
  const visit = (target) => {
    const info = statSync(target);
    if (info.isDirectory()) {
      for (const name of readdirSync(target)) visit(path.join(target, name));
      return;
    }
    if (info.mtimeMs > newest) newest = info.mtimeMs;
  };
  visit(path.join(root, 'src/core'));
  visit(path.join(root, 'test/harness-entry.ts'));
  return newest;
}

if (!existsSync(bundle) || newestSourceMtime() > statSync(bundle).mtimeMs) {
  try {
    const { build } = await import('esbuild');
    const manifest = JSON.parse(readFileSync(path.join(root, 'plugin.json'), 'utf8'));
    await build({
      entryPoints: [path.join(root, 'test/harness-entry.ts')],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node22',
      outfile: bundle,
      logLevel: 'error',
      define: { __PLUGIN_VERSION__: JSON.stringify(String(manifest.version ?? '')) }
    });
  } catch (error) {
    if (!existsSync(bundle)) throw error;
  }
}

const { regions, workbuddy: wb, accounts, store, tokens, lock, pool, state, gateway, logs, catalog, quota, freeWindow, checkin, login, checkinJobs, systemLog, accountView, chatMessages, chat, instance, common, httpClient } = await import(pathToFileURL(bundle).href);

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

const jsonResponse = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { 'content-type': 'application/json', ...headers }
  });

const makeJwt = (iatSec, expSec) => {
  const encode = (value) => Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none' })}.${encode({ iat: iatSec, exp: expSec })}.sig`;
};

const tokenAccount = (overrides = {}) => ({
  uid: 'u-1',
  region: 'cn',
  enterpriseId: '',
  name: 'Ann',
  kind: 'oauth',
  access: 'access-1',
  refresh: 'refresh-1',
  expiresAt: 0,
  refreshExpiresAt: 0,
  domain: 'www.codebuddy.cn',
  tokenType: 'Bearer',
  source: 'oauth',
  ...overrides
});

const resetTokenEnv = (name) => {
  const dir = path.join(tmpDir, name);
  rmSync(dir, { recursive: true, force: true });
  process.env.AICODE_DATA_DIR = dir;
  tokens.resetTokenRuntime();
  lock.reset();
};

const resetGatewayEnv = async (name, cfg = {}) => {
  await gateway.stop();
  const dir = path.join(tmpDir, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  process.env.AICODE_DATA_DIR = dir;
  store.attachMemory();
  tokens.resetTokenRuntime();
  lock.reset();
  logs.resetRing();
  catalog.resetCatalogCache();
  quota.resetQuotaCache();
  freeWindow.resetFreeWindowCache();
  writeFileSync(
    path.join(dir, 'config.json'),
    JSON.stringify({ port: 0, lan: false, apiKey: '', maxAccountsPerRequest: 3, ...cfg }),
    'utf8'
  );
};

const httpJson = async (url, options = {}) => {
  const response = await fetch(url, options);
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return { status: response.status, headers: response.headers, text, json };
};

const sseResponse = (chunks, status = 200) => {
  const encoder = new TextEncoder();
  const stream = new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    }
  });
  return new Response(stream, { status, headers: { 'content-type': 'text/event-stream' } });
};

const saveGatewayAccount = async (overrides = {}) => {
  const now = Date.now();
  return accounts.saveAccount({
    name: 'Ann',
    uid: 'u-1',
    nickname: 'Ann',
    region: 'cn',
    domain: 'www.codebuddy.cn',
    enterpriseId: '',
    enterpriseName: '',
    kind: 'oauth',
    access: 'access-1',
    refresh: 'refresh-1',
    expiresAt: now + 3600_000,
    refreshExpiresAt: now + 86400_000,
    tokenType: 'Bearer',
    lastLoginAt: now,
    ...overrides
  });
};

test('regions：区域常量、UA 与版本头', () => {
  const cn = regions.getRegion('cn');
  const global = regions.getRegion('global');
  assert.equal(cn.endpoint, 'https://copilot.tencent.com');
  assert.equal(global.endpoint, 'https://www.workbuddy.ai');
  assert.equal(regions.cliAgent(cn), 'WorkBuddy/5.13.2 WorkBuddy/5.13.2 CLI/2.185.0');
  assert.equal(regions.cliAgent(global), 'WorkBuddy/5.13.4 workbuddy-ai/5.13.4 CLI/2.185.0');
  assert.equal(cn.platform, 'workbuddy');
  assert.equal(global.platform, 'workbuddy-ai');
  assert.equal(cn.authId, 'workbuddy-desktop');
  assert.equal(global.authId, 'workbuddy-desktop-ai');
  assert.equal(cn.keysUrl, 'https://www.workbuddy.cn/profile/keys');
  assert.equal(global.keysUrl, 'https://www.workbuddy.ai/profile/keys');
  assert.equal(cn.supportsMessages, true);
  assert.equal(global.supportsMessages, false);
  assert.deepEqual(regions.regionOfModel('deepseek-v4.1-flash'), { region: 'cn', model: 'deepseek-v4.1-flash' });
  assert.deepEqual(regions.regionOfModel('global:claude-opus-5.5'), { region: 'global', model: 'claude-opus-5.5' });
  assert.match(regions.checkinUserAgent(cn), /WorkBuddy\/5\.13\.2 Chrome\/138\.0\.7204\.251 Electron\/37\.10\.3/);
  assert.match(regions.checkinUserAgent(global), /WorkBuddyAI\/5\.13\.4 workbuddy-ai\/5\.13\.4/);
});

test('chat：首条不是 system 时补默认 system、developer 当 system（chat 路径）', () => {
  const parse = (payload) => JSON.parse(chat.prepareChatRequest(payload, 'up-model'));
  const bare = parse({ model: 'x', max_completion_tokens: 1, messages: [{ role: 'user', content: 'hi' }] });
  assert.deepEqual(bare.messages, [
    { role: 'system', content: 'You are a helpful assistant.' },
    { role: 'user', content: 'hi' }
  ]);
  assert.equal(bare.max_completion_tokens, undefined);
  assert.equal(bare.max_tokens, 1);

  const kept = parse({ model: 'x', messages: [{ role: 'system', content: 'sys' }, { role: 'user', content: 'hi' }] });
  assert.deepEqual(kept.messages.map((m) => m.role), ['system', 'user']);
  assert.equal(kept.messages[0].content, 'sys');

  const dev = parse({ model: 'x', messages: [{ role: 'developer', content: 'dev' }, { role: 'user', content: 'hi' }] });
  assert.deepEqual(dev.messages.map((m) => m.role), ['system', 'user']);
  assert.equal(dev.messages[0].content, 'dev');

  const late = parse({ model: 'x', messages: [{ role: 'user', content: 'hi' }, { role: 'system', content: 'late' }] });
  assert.equal(late.messages[0].role, 'system');
  assert.equal(late.messages[0].content, 'You are a helpful assistant.');
  assert.equal(late.messages.length, 3);
  assert.equal(late.messages[2].content, 'late');

  const empty = parse({ model: 'x', messages: [] });
  assert.deepEqual(empty.messages, []);
});

test('区域头：OAuth / API Key / 企业头与云托管端点', () => {
  const cn = regions.getRegion('cn');
  const global = regions.getRegion('global');
  const cnSignIn = { access: 'tok', refresh: '', expires: 0, domain: '', tokenType: 'Bearer', uid: 'u1', source: 'oauth' };
  const headers = wb.signedHeaders(cn, cnSignIn);
  assert.equal(headers.Authorization, 'Bearer tok');
  assert.equal(headers['X-User-Id'], 'u1');
  assert.equal(headers['X-Domain'], 'copilot.tencent.com');
  assert.equal(headers['X-API-Key'], undefined);
  assert.equal(headers['X-Product'], 'SaaS');
  assert.equal(headers['X-IDE-Type'], 'WorkBuddy');
  assert.equal(headers['X-IDE-Version'], '5.13.2');
  assert.equal(headers['User-Agent'], regions.cliAgent(cn));
  assert.equal(headers['X-Agent-Purpose'], 'conversation');
  assert.equal(headers['X-Agent-Intent'], 'craft');
  assert.equal(headers['X-IDE-Name'], 'WorkBuddy');
  assert.equal(headers['X-Requested-With'], 'XMLHttpRequest');
  assert.equal(headers['X-Enterprise-Id'], undefined);

  const globalHeaders = wb.signedHeaders(global, { ...cnSignIn, domain: 'www.workbuddy.ai' });
  assert.equal(globalHeaders['X-Domain'], 'www.workbuddy.ai');
  assert.equal(globalHeaders['X-IDE-Version'], '5.13.4');
  assert.equal(globalHeaders['User-Agent'], regions.cliAgent(global));

  const key = 'ck_test0000000000abcdefgh';
  const keySignIn = wb.keySignIn(key);
  assert.equal(keySignIn.uid, 'anonymous_abcdefgh');
  assert.equal(wb.remoteConfigForKey(key), true);
  assert.equal(wb.remoteConfigForKey('pt_1234567890'), true);
  assert.equal(wb.remoteConfigForKey('sk-123'), false);
  const keyHeaders = wb.signedHeaders(cn, keySignIn);
  assert.equal(keyHeaders['X-API-Key'], key);
  assert.equal(keyHeaders.Authorization, 'Bearer ' + key);
  assert.equal(keyHeaders['X-User-Id'], 'anonymous_abcdefgh');
  assert.equal(keyHeaders['X-Domain'], undefined);
  assert.equal(keyHeaders['X-Enterprise-Id'], undefined);
  assert.equal(keyHeaders['User-Agent'], regions.cliAgent(cn));

  const enterpriseHeaders = wb.signedHeaders(cn, { ...cnSignIn, enterpriseId: 'ent-1' });
  assert.equal(enterpriseHeaders['X-Enterprise-Id'], 'ent-1');
  assert.equal(enterpriseHeaders['X-Tenant-Id'], 'ent-1');
  assert.deepEqual(wb.enterpriseHeaders({}), {});

  assert.equal(wb.endpointOf(cn, { domain: 'acme.sso.copilot.tencent.com' }), 'https://acme.sso.copilot.tencent.com');
  assert.equal(wb.endpointOf(cn, { domain: 'acme.copilot.qq.com' }), 'https://acme.copilot.qq.com');
  assert.equal(wb.endpointOf(cn, { domain: 'acme.sso.codebuddy.cn' }), 'https://acme.sso.codebuddy.cn');
  assert.equal(wb.endpointOf(cn, { domain: 'tencent.sso.copilot.tencent.com' }), cn.endpoint);
  assert.equal(wb.endpointOf(cn, { domain: 'www.codebuddy.cn' }), cn.endpoint);
  assert.equal(wb.endpointOf(cn, { domain: '', source: 'key' }), cn.endpoint);
  assert.equal(
    wb.apiUrl(cn, { domain: 'acme.sso.copilot.tencent.com' }, '/v2/chat/completions'),
    'https://acme.sso.copilot.tencent.com/v2/chat/completions'
  );

  const apiKey = wb.apiKeyAccount(cn, key, 1700000000000);
  assert.equal(apiKey.uid, 'anonymous_abcdefgh');
  assert.equal(apiKey.kind, 'api_key');
  assert.equal(apiKey.key, key);
});

test('错误码归一：11217 / 12153 / 11128 / 11140 / 11159 / 14018', () => {
  const pending = wb.classifyWorkbuddyError(400, JSON.stringify({ code: 11217, msg: '授权未完成' }));
  assert.equal(pending.kind, 'auth_pending');
  assert.equal(pending.code, 11217);

  const revoked = wb.classifyWorkbuddyError(
    401,
    JSON.stringify({ code: 12153, msg: 'refresh token failed: invalid_grant: refresh token revoked' })
  );
  assert.equal(revoked.kind, 'refresh_revoked');
  assert.equal(revoked.loginExpired, true);

  const revoked2 = wb.classifyWorkbuddyError(400, JSON.stringify({ code: 12153, msg: 'revoked' }));
  assert.equal(revoked2.kind, 'refresh_revoked');

  const unsure = wb.classifyWorkbuddyError(400, JSON.stringify({ code: 12153, msg: '10000: token format error' }));
  assert.equal(unsure.kind, 'refresh_unsure');
  assert.equal(unsure.loginExpired, false);

  const refused = wb.classifyWorkbuddyError(
    400,
    JSON.stringify({ code: 11128, msg: 'Illegal API invocation from an unapproved channel' })
  );
  assert.equal(refused.kind, 'refused');
  assert.equal(refused.type, 'permission_error');
  assert.ok(refused.message.includes('11128'));
  assert.ok(refused.message.includes('身份行'));

  const systemFirst = wb.classifyWorkbuddyError(
    400,
    JSON.stringify({ error: { message: 'first message is not system prompt', code: 11128 } })
  );
  assert.equal(systemFirst.kind, 'refused');
  assert.ok(systemFirst.message.includes('system'));
  assert.equal(systemFirst.message.includes('身份行'), false);

  const restricted = wb.classifyWorkbuddyError(
    403,
    JSON.stringify({ error: { message: 'Your account has been restricted due to unusual activity', internal_code: '11140' } })
  );
  assert.equal(restricted.kind, 'restricted');
  assert.equal(restricted.code, 11140);

  const exhausted = wb.classifyWorkbuddyError(400, JSON.stringify({ code: 14018, msg: 'Credits exhausted' }));
  assert.equal(exhausted.kind, 'exhausted');
  assert.equal(exhausted.type, 'insufficient_quota');

  const signature = wb.classifyWorkbuddyError(
    400,
    JSON.stringify({ error: { code: '400001', internal_code: '11159', message: 'Invalid `signature` in `thinking` block' } })
  );
  assert.equal(signature.kind, 'bad_signature');
  assert.equal(signature.code, 11159);

  const nested = wb.parseWorkbuddyError(
    400,
    JSON.stringify({ error: { code: '400001', internal_code: '11159', message: 'x', requestId: 'req-1' } })
  );
  assert.equal(nested.code, 11159);
  assert.equal(nested.requestId, 'req-1');

  const innerString = wb.parseWorkbuddyError(400, JSON.stringify({ code: 11102, error: '11158:model not allowed' }));
  assert.equal(innerString.code, 11158);

  assert.equal(wb.isLoginExpiredResponse(401, '{}'), false);
  assert.equal(
    wb.isLoginExpiredResponse(401, '{}', { 'www-authenticate': 'Bearer realm="copilot", error="invalid_token"' }),
    true
  );
  assert.equal(wb.isLoginExpiredResponse(403, '{"msg":"forbidden"}'), false);
  assert.equal(wb.isLoginExpiredResponse(403, '{"msg":"请重新登录"}'), true);

  // 裸 401（无 invalid_token、无 WorkBuddy 码）：不算登录失效，不消耗 refresh token
  const bareHtml = { 'content-type': 'text/html' };
  assert.equal(wb.isBareUnauthorized(401, '<html>401 Authorization Required</html>', bareHtml), true);
  assert.equal(wb.isBareUnauthorized(401, '{"code":401,"msg":"unauthorized"}', { 'content-type': 'application/json' }), false);
  assert.equal(
    wb.isBareUnauthorized(401, '<html>401</html>', { ...bareHtml, 'www-authenticate': 'Bearer error="invalid_token"' }),
    false
  );
  // 0.2.104 起：JSON 无 code、空体也算裸 401（不再只看 HTML）
  assert.equal(wb.isBareUnauthorized(401, '{"msg":"unauthorized"}', { 'content-type': 'application/json' }), true);
  assert.equal(wb.isBareUnauthorized(401, '', {}), true);
  const bareClassified = wb.classifyWorkbuddyError(401, '<html>401 Authorization Required</html>', bareHtml);
  assert.equal(bareClassified.kind, 'unauthorized');
  assert.equal(bareClassified.loginExpired, false);
  assert.ok(bareClassified.message.includes('refresh token'));

  const goneError = new wb.WBError('x', 12153, 401, 'invalid_grant');
  assert.equal(wb.signInGone(goneError), true);
  const unsureError = new wb.WBError('x', 12153, 400, '10000: token format error');
  assert.equal(wb.signInGone(unsureError), false);
  assert.equal(wb.signInUnsure(unsureError), true);
});

test('429 reset 解析：UTC+8 / GMT-5 / UTC+05:30', () => {
  const utc8 = wb.windowReset(
    "429 usage exceeds frequency limit, but don't worry, your usage will reset at 2026-10-20 19:47:41 UTC+8, alternatively"
  );
  assert.equal(utc8, Date.UTC(2026, 9, 20, 19, 47, 41) - 8 * 3600_000);
  const cn = wb.windowReset('您的使用量已超出频率限制，将在 2026-11-02 19:17:02 UTC+8 重置，您也可以切换其他模型继续使用。');
  assert.equal(cn, Date.UTC(2026, 10, 2, 19, 17, 2) - 8 * 3600_000);
  const gmt5 = wb.windowReset('reset at 2026-12-01 08:00:00 GMT-5');
  assert.equal(gmt5, Date.UTC(2026, 11, 1, 8, 0, 0) + 5 * 3600_000);
  const half = wb.windowReset('reset at 2026-12-01 08:00:00 UTC+05:30');
  assert.equal(half, Date.UTC(2026, 11, 1, 8, 0, 0) - 5.5 * 3600_000);
  assert.ok(Number.isNaN(wb.windowReset('reset at 2026-12-01 08:00:00')));
  assert.ok(Number.isNaN(wb.windowReset('no reset time here')));
  const classified = wb.classifyWorkbuddyError(
    429,
    JSON.stringify({ code: 429, msg: 'usage exceeds frequency limit, your usage will reset at 2026-10-20 19:47:41 UTC+8' })
  );
  assert.equal(classified.kind, 'rate_limited');
  assert.equal(classified.resetAt, utc8);
  assert.equal(classified.type, 'rate_limit_error');
});

test('导入解析：桌面文件 / 数组 / 单对象 / auth.json / Key: Value / 裸 token / 加密拒绝', () => {
  const now = 1700000000000;
  const seconds = Math.floor(now / 1000);
  const desktop = JSON.stringify({
    account: { uid: 'u-1', nickname: 'Ann', type: 'personal' },
    auth: {
      accessToken: 'a-1',
      refreshToken: 'r-1',
      expiresAt: seconds + 30 * 86400,
      refreshExpiresAt: seconds + 45 * 86400,
      domain: 'www.codebuddy.cn',
      tokenType: 'Bearer'
    }
  });
  const [desktopCandidate] = wb.parseImportText(desktop, now);
  assert.equal(desktopCandidate.kind, 'signin');
  assert.equal(desktopCandidate.signIn.access, 'a-1');
  assert.equal(desktopCandidate.signIn.refresh, 'r-1');
  assert.equal(desktopCandidate.signIn.expires, (seconds + 30 * 86400) * 1000);
  assert.equal(desktopCandidate.signIn.refreshExpiresAt, (seconds + 45 * 86400) * 1000);
  assert.equal(desktopCandidate.signIn.domain, 'www.codebuddy.cn');
  assert.equal(desktopCandidate.signIn.tokenType, 'Bearer');
  assert.equal(desktopCandidate.signIn.enterpriseId, undefined);
  assert.equal(desktopCandidate.who.uid, 'u-1');
  assert.equal(desktopCandidate.who.nickname, 'Ann');

  const sealed = JSON.stringify({
    account: { uid: 'u-1' },
    auth: { accessToken: { $wbEncrypted: 1, envelope: 'x' }, refreshToken: { $wbEncrypted: 1, envelope: 'y' } }
  });
  assert.equal(wb.parseImportText(sealed, now)[0].kind, 'sealed');

  const array = JSON.stringify([
    { accessToken: 'a-2', refreshToken: 'r-2', expiresIn: 3600, uid: 'u-2', nickname: 'Bob' },
    { access_token: 'a-3', refresh_token: 'r-3', expires: seconds + 3600, domain: 'www.workbuddy.ai', enterpriseId: 'ent-3' }
  ]);
  const arr = wb.parseImportText(array, now);
  assert.equal(arr.length, 2);
  assert.equal(arr[0].signIn.access, 'a-2');
  assert.equal(arr[0].signIn.expires, now + 3600 * 1000);
  assert.equal(arr[0].who.uid, 'u-2');
  assert.equal(arr[1].signIn.refresh, 'r-3');
  assert.equal(arr[1].signIn.expires, (seconds + 3600) * 1000);
  assert.equal(arr[1].signIn.enterpriseId, 'ent-3');

  const authJson = JSON.stringify({
    'workbuddy-1': { type: 'oauth', access: 'x', refresh: 'r-9', expires: 1, uid: 'u-9' }
  });
  const [authCandidate] = wb.parseImportText(authJson, now);
  assert.equal(authCandidate.kind, 'signin');
  assert.equal(authCandidate.signIn.access, 'x');
  assert.equal(authCandidate.signIn.refresh, 'r-9');
  assert.equal(authCandidate.who.uid, 'u-9');

  const keyValue = 'accessToken: a-kv\nrefreshToken: r-kv\nuid: u-kv\ndomain: www.codebuddy.cn\nenterpriseId: ent-kv';
  const [kvCandidate] = wb.parseImportText(keyValue, now);
  assert.equal(kvCandidate.kind, 'signin');
  assert.equal(kvCandidate.signIn.access, 'a-kv');
  assert.equal(kvCandidate.signIn.refresh, 'r-kv');
  assert.equal(kvCandidate.signIn.domain, 'www.codebuddy.cn');
  assert.equal(kvCandidate.who.uid, 'u-kv');
  assert.equal(kvCandidate.signIn.enterpriseId, 'ent-kv');

  const bearerKeyValue = 'Authorization: Bearer a-bearer\nX-Refresh-Token: r-bearer';
  const [bearerCandidate] = wb.parseImportText(bearerKeyValue, now);
  assert.equal(bearerCandidate.signIn.access, 'a-bearer');
  assert.equal(bearerCandidate.signIn.refresh, 'r-bearer');

  const token = 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJ1In0.signature123';
  const [bare] = wb.parseImportText(token, now);
  assert.equal(bare.kind, 'signin');
  assert.equal(bare.signIn.access, token);
  assert.equal(bare.signIn.refresh, '');

  assert.equal(wb.parseImportText('nope', now)[0].kind, 'error');
  assert.equal(wb.parseImportText('{bad json', now)[0].kind, 'error');
  assert.equal(wb.parseImportText('', now)[0].kind, 'error');

  assert.equal(wb.otherRegionOf(regions.getRegion('global'), 'www.codebuddy.cn'), 'cn');
  assert.equal(wb.otherRegionOf(regions.getRegion('cn'), 'www.workbuddy.ai'), 'global');
  assert.equal(wb.otherRegionOf(regions.getRegion('cn'), 'www.codebuddy.cn'), '');
});

test('导入流程：先刷新、轮转 refresh token、补 uid、云托管端点与拒绝分支', async () => {
  const cn = regions.getRegion('cn');
  const now = 1700000000000;
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(String(url));
    const headers = new Headers(init?.headers);
    calls.push({ url: String(url), method: init?.method || 'GET', headers });
    if (parsed.pathname.endsWith('/v2/plugin/auth/token/refresh')) {
      return jsonResponse({
        code: 0,
        data: {
          accessToken: 'a2-' + headers.get('x-refresh-token'),
          refreshToken: 'r2-' + headers.get('x-refresh-token'),
          expiresIn: 3600
        }
      });
    }
    if (parsed.pathname.endsWith('/v2/plugin/accounts')) {
      return jsonResponse({
        code: 0,
        data: { accounts: [{ uid: 'u-9', nickname: 'Bob', type: 'personal', lastLogin: true }] }
      });
    }
    return jsonResponse({ code: 0, data: {} });
  };

  const desktop = JSON.stringify({
    account: { uid: 'u-1', nickname: 'Ann', type: 'personal' },
    auth: {
      accessToken: 'a-1',
      refreshToken: 'r-1',
      expiresIn: 3600,
      refreshExpiresIn: 86400,
      domain: 'www.codebuddy.cn',
      tokenType: 'Bearer'
    }
  });
  const results = await wb.importSignIns(cn, [desktop], { fetchImpl, now });
  assert.equal(results.length, 1);
  assert.equal(results[0].type, 'success');
  assert.equal(results[0].account.name, 'Ann');
  assert.equal(results[0].account.uid, 'u-1');
  assert.equal(results[0].account.access, 'a2-r-1');
  assert.equal(results[0].account.refresh, 'r2-r-1');
  assert.equal(results[0].account.kind, 'imported');
  assert.equal(results[0].account.expiresAt, now + 3600 * 1000);
  assert.equal(calls[0].url, 'https://copilot.tencent.com/v2/plugin/auth/token/refresh');
  assert.equal(calls[0].headers.get('x-refresh-token'), 'r-1');
  assert.equal(calls[0].headers.get('x-auth-refresh-source'), 'plugin');
  assert.equal(calls[0].headers.get('x-domain'), 'www.codebuddy.cn');

  calls.length = 0;
  const copy = JSON.stringify({ access: 'a-x', refresh: 'r-x', expires: now + 3600 * 1000 });
  const [copyResult] = await wb.importSignIns(cn, [copy], { fetchImpl, now });
  assert.equal(copyResult.type, 'success');
  assert.equal(copyResult.account.uid, 'u-9');
  assert.equal(copyResult.account.name, 'Bob');
  assert.ok(calls.some((call) => call.url === 'https://copilot.tencent.com/v2/plugin/accounts'));

  calls.length = 0;
  const enterpriseSign = JSON.stringify({
    access: 'a-e',
    refresh: 'r-e',
    uid: 'u-e',
    nickname: 'Eve',
    domain: 'acme.sso.copilot.tencent.com',
    enterpriseId: 'ent-1',
    enterpriseName: 'Acme'
  });
  const [enterpriseResult] = await wb.importSignIns(cn, [enterpriseSign], { fetchImpl, now });
  assert.equal(enterpriseResult.type, 'success');
  assert.equal(enterpriseResult.account.name, 'Eve · Acme');
  assert.equal(enterpriseResult.account.enterpriseId, 'ent-1');
  assert.equal(calls[0].url, 'https://acme.sso.copilot.tencent.com/v2/plugin/auth/token/refresh');
  assert.equal(calls[0].headers.get('x-domain'), 'acme.sso.copilot.tencent.com');
  assert.equal(calls[0].headers.get('x-enterprise-id'), 'ent-1');

  const sealed = JSON.stringify({
    account: { uid: 'u-1' },
    auth: { accessToken: { $wbEncrypted: 1 }, refreshToken: { $wbEncrypted: 1 } }
  });
  const sealedResult = await wb.importSignIns(cn, [sealed], { fetchImpl, now });
  assert.equal(sealedResult[0].type, 'failed');
  assert.ok(sealedResult[0].error.includes('加密'));

  const crossRegion = JSON.stringify({ access: 'a-ai', refresh: 'r-ai', uid: 'u-ai', domain: 'www.workbuddy.ai' });
  const crossResult = await wb.importSignIns(cn, [crossRegion], { fetchImpl, now });
  assert.equal(crossResult[0].type, 'failed');
  assert.ok(crossResult[0].error.includes('WorkBuddy AI'));
});

test('导入：混合 provider map 按构建分开、domain 优先、错配不刷新', async () => {
  const cn = regions.getRegion('cn');
  const now = 1700000000000;
  const refreshes = [];
  const hosts = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(String(url));
    hosts.push(parsed.hostname);
    if (parsed.pathname.endsWith('/v2/plugin/auth/token/refresh')) {
      refreshes.push(new Headers(init?.headers).get('x-refresh-token') ?? '');
      return jsonResponse({ code: 0, data: { accessToken: 'a2', refreshToken: 'r2', expiresIn: 3600 } });
    }
    if (parsed.pathname.endsWith('/v2/plugin/accounts')) {
      return jsonResponse({ code: 0, data: { accounts: [{ uid: 'u-9', nickname: 'Bob', type: 'personal', lastLogin: true }] } });
    }
    return jsonResponse({ code: 0, data: {} });
  };

  const mixed = JSON.stringify({
    workbuddy: { type: 'oauth', access: 'a-cn', refresh: 'r-cn', uid: 'u-cn', expiresIn: 3600 },
    'workbuddy-1': { type: 'oauth', access: 'a-cn-1', refresh: 'r-cn-1', uid: 'u-cn-1', expiresIn: 3600 },
    'workbuddy-ai': { type: 'oauth', access: 'a-ai', refresh: 'r-ai', uid: 'u-ai', expiresIn: 3600 },
    'workbuddy-ai-2': { type: 'oauth', access: 'a-ai-2', refresh: 'r-ai-2', uid: 'u-ai-2', expiresIn: 3600 }
  });
  const candidates = wb.parseImportText(mixed, now);
  assert.deepEqual(
    candidates.map((item) => [item.kind === 'signin' ? item.build : '', item.kind === 'signin' ? item.signIn.access : '']),
    [['cn', 'a-cn'], ['cn', 'a-cn-1'], ['global', 'a-ai'], ['global', 'a-ai-2']]
  );

  // 固定区域导入：另一个构建的条目在 refresh 之前就被拒绝
  refreshes.length = 0;
  const asGlobal = await wb.importSignIns(regions.getRegion('global'), [mixed], { fetchImpl, now });
  assert.equal(asGlobal.length, 4);
  const failed = asGlobal.filter((item) => item.type === 'failed');
  assert.equal(failed.length, 2);
  for (const item of failed) assert.ok(item.error.includes('WorkBuddy'));
  assert.deepEqual(refreshes.sort(), ['r-ai', 'r-ai-2']);

  // 全部导入：每个构建的条目各归其位
  refreshes.length = 0;
  hosts.length = 0;
  const all = await wb.importSignIns('all', [mixed], { fetchImpl, now });
  assert.equal(all.length, 4);
  assert.equal(all.filter((item) => item.type === 'success').length, 4);
  assert.deepEqual(all.map((item) => item.type === 'success' ? item.account.region : '').sort(), ['cn', 'cn', 'global', 'global']);
  assert.deepEqual(refreshes.sort(), ['r-ai', 'r-ai-2', 'r-cn', 'r-cn-1']);
  assert.ok(hosts.includes('copilot.tencent.com'));
  assert.ok(hosts.includes('www.workbuddy.ai'));

  // 条目自带 domain 时以 domain 为准（键名只是容器）
  const domainWins = JSON.stringify({
    'workbuddy-ai': { type: 'oauth', access: 'a-x', refresh: 'r-x', uid: 'u-x', domain: 'www.codebuddy.cn', expiresIn: 3600 }
  });
  refreshes.length = 0;
  hosts.length = 0;
  const [domainResult] = await wb.importSignIns('all', [domainWins], { fetchImpl, now });
  assert.equal(domainResult.type, 'success');
  assert.equal(domainResult.account.region, 'cn');
  assert.ok(hosts.includes('copilot.tencent.com'));
  assert.equal(hosts.includes('www.workbuddy.ai'), false);

  // workbuddy.cn 归国内
  const cnDomain = JSON.stringify({ access: 'a-w', refresh: 'r-w', uid: 'u-w', domain: 'www.workbuddy.cn' });
  const [wbcnResult] = await wb.importSignIns('all', [cnDomain], { fetchImpl, now });
  assert.equal(wbcnResult.type, 'success');
  assert.equal(wbcnResult.account.region, 'cn');
});

test('登录流程：auth/state、11217 轮询、login/account 企业名', async () => {
  const cn = regions.getRegion('cn');
  const now = 1700000000000;
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(String(url));
    const headers = new Headers(init?.headers);
    calls.push({ url: String(url), method: init?.method || 'GET', headers });
    if (parsed.pathname === '/v2/plugin/auth/state') {
      return jsonResponse({ code: 0, data: { state: 's-1', authUrl: 'https://www.codebuddy.cn/login?foo=1' } });
    }
    if (parsed.pathname === '/v2/plugin/auth/token') {
      const tokenCalls = calls.filter((call) => call.url.includes('/v2/plugin/auth/token'));
      if (tokenCalls.length === 1) return jsonResponse({ code: 11217, msg: 'not ready' }, 400);
      return jsonResponse({
        code: 0,
        data: {
          accessToken: 'a-login',
          refreshToken: 'r-login',
          expiresIn: 3600,
          refreshExpiresIn: 86400,
          domain: 'www.codebuddy.cn',
          tokenType: 'Bearer'
        }
      });
    }
    if (parsed.pathname === '/v2/plugin/login/account') {
      return jsonResponse({
        code: 0,
        data: { uid: 'u-login', nickname: 'Lin', type: 'ultimate', enterpriseId: 'ent-2', enterpriseName: 'WorkBuddy 教育公益版' }
      });
    }
    return jsonResponse({ code: 0, data: {} });
  };

  const started = await wb.startAuth(cn, { fetchImpl, now });
  assert.equal(started.state, 's-1');
  const authUrl = new URL(started.authUrl);
  assert.equal(authUrl.searchParams.get('version'), '5.13.2');
  assert.ok(authUrl.searchParams.get('loginSessionId'));
  const stateCall = calls.find((call) => call.url.includes('/v2/plugin/auth/state'));
  assert.ok(stateCall.url.includes('platform=workbuddy'));
  assert.equal(stateCall.headers.get('x-no-authorization'), 'true');
  assert.equal(stateCall.headers.get('x-no-user-id'), 'true');

  const pending = await wb.pollLogin(cn, 's-1', { fetchImpl, now });
  assert.equal(pending.status, 'pending');
  const done = await wb.pollLogin(cn, 's-1', { fetchImpl, now });
  assert.equal(done.status, 'done');
  assert.equal(done.account.name, 'Lin · WorkBuddy 教育公益版');
  assert.equal(done.account.uid, 'u-login');
  assert.equal(done.account.enterpriseId, 'ent-2');
  assert.equal(done.account.access, 'a-login');
  assert.equal(done.account.expiresAt, now + 3600 * 1000);
  assert.equal(done.account.kind, 'oauth');
  const accountCall = calls.find((call) => call.url.includes('/v2/plugin/login/account'));
  assert.equal(accountCall.headers.get('authorization'), 'Bearer a-login');
  assert.equal(accountCall.headers.get('x-domain'), 'www.codebuddy.cn');
  assert.equal(accountCall.headers.get('x-no-user-id'), 'true');
});

test('账号存储：元数据与 secrets 分离、导出可回导、重复保存更新', async () => {
  const dataRoot = path.join(tmpDir, 'data');
  const previousDataDir = process.env.AICODE_DATA_DIR;
  process.env.AICODE_DATA_DIR = dataRoot;
  store.attachMemory();
  try {
    const oauth = await accounts.saveAccount({
      name: 'Ann · Acme',
      uid: 'u-1',
      nickname: 'Ann',
      region: 'cn',
      domain: 'www.codebuddy.cn',
      enterpriseId: 'ent-1',
      enterpriseName: 'Acme',
      kind: 'oauth',
      access: 'a-secret',
      refresh: 'r-secret',
      expiresAt: 1700003600000,
      refreshExpiresAt: 1700086400000,
      tokenType: 'Bearer',
      lastLoginAt: 1700000000000
    });
    assert.equal(oauth.credentialRef.startsWith('acct_'), true);
    const apiKey = await accounts.saveAccount(
      wb.apiKeyAccount(regions.getRegion('cn'), 'ck_test0000000000abcdefgh', 1700000000000)
    );
    assert.equal(apiKey.uid, 'anonymous_abcdefgh');

    const list = await accounts.listAccounts();
    assert.equal(list.length, 2);
    assert.equal(list[0].uid, 'u-1');
    assert.equal(list[0].access, 'a-secret');
    assert.equal(list[1].uid, 'anonymous_abcdefgh');
    assert.equal(list[1].key, 'ck_test0000000000abcdefgh');

    const rawFile = readFileSync(path.join(dataRoot, 'accounts.json'), 'utf8');
    assert.equal(rawFile.includes('a-secret'), false);
    assert.equal(rawFile.includes('r-secret'), false);
    assert.equal(rawFile.includes('ck_test0000000000abcdefgh'), false);
    assert.equal((await store.keys()).length, 2);

    const exported = accounts.exportAccount(list[0]);
    assert.equal(exported.includes('a-secret'), true);
    const [roundTrip] = wb.parseImportText(exported, 1700000000000);
    assert.equal(roundTrip.kind, 'signin');
    assert.equal(roundTrip.signIn.access, 'a-secret');
    assert.equal(roundTrip.signIn.refresh, 'r-secret');
    assert.equal(roundTrip.who.uid, 'u-1');
    assert.equal(roundTrip.signIn.enterpriseId, 'ent-1');
    assert.equal(roundTrip.signIn.expires, 1700003600000);

    const updated = await accounts.saveAccount({
      name: 'Ann · Acme',
      uid: 'u-1',
      nickname: 'Ann',
      region: 'cn',
      domain: 'www.codebuddy.cn',
      enterpriseId: 'ent-1',
      enterpriseName: 'Acme',
      kind: 'oauth',
      access: 'a-secret-2',
      refresh: 'r-secret-2',
      expiresAt: 1700003600000,
      tokenType: 'Bearer',
      lastLoginAt: 1700000100000
    });
    assert.equal(updated.order, oauth.order);
    assert.equal((await accounts.listAccounts()).length, 2);

    const removed = await accounts.removeAccount({ region: 'cn', uid: 'u-1', enterpriseId: 'ent-1' });
    assert.equal(removed, true);
    assert.equal((await accounts.listAccounts()).length, 1);
    assert.equal((await store.keys()).length, 1);
  } finally {
    if (previousDataDir === undefined) delete process.env.AICODE_DATA_DIR;
    else process.env.AICODE_DATA_DIR = previousDataDir;
  }
});

test('tokens：到期前 1 分钟刷新并立即保存轮转后的 refresh token', async () => {
  resetTokenEnv('tokens-rotate');
  const now = 1700000000000;
  const account = tokenAccount({ access: 'old-access-token', refresh: 'old-refresh-token', expiresAt: now + 30 * 1000 });
  const calls = [];
  const saves = [];
  const logs = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(String(url));
    const headers = new Headers(init?.headers);
    calls.push({ url: String(url), headers });
    assert.equal(parsed.pathname, '/v2/plugin/auth/token/refresh');
    assert.equal(headers.get('x-refresh-token'), 'old-refresh-token');
    assert.equal(headers.get('x-domain'), 'www.codebuddy.cn');
    assert.equal(headers.get('x-enterprise-id'), null);
    return jsonResponse({
      code: 0,
      data: { accessToken: 'new-access-token', refreshToken: 'new-refresh-token', expiresIn: 3600, refreshExpiresIn: 86400 }
    });
  };
  const result = await tokens.ensureFreshToken(account, {
    now: () => now,
    fetchImpl,
    saveAccount: async (next) => { saves.push(next); },
    log: (level, message) => logs.push({ level, message })
  });
  assert.equal(result.refreshed, true);
  assert.equal(result.account.access, 'new-access-token');
  assert.equal(result.account.refresh, 'new-refresh-token');
  assert.equal(result.account.expiresAt, now + 3600 * 1000);
  assert.equal(result.account.refreshExpiresAt, now + 86400 * 1000);
  assert.equal(calls.length, 1);
  assert.equal(saves.length, 1);
  assert.equal(saves[0].refresh, 'new-refresh-token');
  assert.equal(logs.length, 1);
  assert.ok(logs[0].message.includes('sign-in ' + tokens.signInTag(account)));
  assert.ok(logs[0].message.includes('near its end'));
  assert.ok(logs[0].message.includes('a new access token'));
  assert.equal(logs[0].message.includes('old-access-token'), false);
  assert.equal(logs[0].message.includes('old-refresh-token'), false);
  assert.equal(logs[0].message.includes('new-access-token'), false);

  const second = await tokens.ensureFreshToken(result.account, {
    now: () => now + 1000,
    fetchImpl,
    saveAccount: async () => { throw new Error('不应再保存'); }
  });
  assert.equal(second.refreshed, false);
  assert.equal(calls.length, 1);
  const savedState = state.readState();
  assert.deepEqual(savedState.invalid, {});
  assert.deepEqual(savedState.refreshBackoff, {});
});

test('tokens：提前刷新阈值（1 分钟 / 长寿命剩 10 天 / 满 1 天）', () => {
  const now = 1700000000000;
  const nowSec = Math.floor(now / 1000);
  const short = tokenAccount({ access: makeJwt(nowSec - 1800, nowSec + 1800), expiresAt: now + 30 * 60 * 1000 });
  assert.equal(tokens.needsTokenRefresh(short, now), false);
  assert.equal(tokens.needsTokenRefresh({ ...short, expiresAt: now + 30 * 1000 }, now), true);

  const longIat = nowSec - 3600;
  const longExp = longIat + 28 * 86400;
  const long = tokenAccount({ access: makeJwt(longIat, longExp), expiresAt: longExp * 1000 });
  assert.equal(tokens.tokenLifeMs(long.access), 28 * 86400 * 1000);
  assert.equal(tokens.needsTokenRefresh(long, now), false);
  assert.equal(tokens.needsTokenRefresh({ ...long, expiresAt: now + 9 * 86400 * 1000 }, now), true);

  const agedIat = nowSec - 2 * 86400;
  const agedExp = agedIat + 28 * 86400;
  const aged = tokenAccount({ access: makeJwt(agedIat, agedExp), expiresAt: agedExp * 1000 });
  assert.equal(tokens.needsTokenRefresh(aged, now), true);
  assert.ok(tokens.tokenAgeMs(aged.access, now) >= 2 * 86400 * 1000);
});

test('tokens：续期被拒退避 1/2/4/8/16 分钟，同文案 6 次或累计 12 次停问', async () => {
  resetTokenEnv('tokens-backoff');
  let now = 1700000000000;
  let fetchCount = 0;
  const fetchImpl = async () => {
    fetchCount++;
    return jsonResponse({ code: 12153, msg: '10000: token format error' }, 400);
  };
  const account = tokenAccount({ access: 'still-valid', refresh: 'r-1', expiresAt: now + 30 * 1000 });
  const deps = { now: () => now, fetchImpl };
  const expectedWaits = [60_000, 120_000, 240_000, 480_000, 960_000];
  for (let i = 0; i < 5; i++) {
    const result = await tokens.ensureFreshToken(account, deps);
    assert.equal(result.refreshed, false);
    assert.equal(result.account.access, 'still-valid');
    assert.equal(fetchCount, i + 1);
    const backoff = tokens.refreshBackoffFor(account);
    assert.ok(backoff);
    assert.equal(backoff.n, i + 1);
    assert.equal(backoff.until, now + expectedWaits[i]);
    const skipped = await tokens.ensureFreshToken(account, deps);
    assert.equal(skipped.refreshed, false);
    assert.equal(fetchCount, i + 1);
    now = backoff.until;
  }
  const sixth = await tokens.ensureFreshToken(account, deps);
  assert.equal(sixth.refreshed, false);
  assert.equal(fetchCount, 6);
  const givenUp = tokens.refreshBackoffFor(account);
  assert.equal(givenUp.givenUp, true);
  assert.equal(givenUp.same, 6);
  now += 3600_000;
  await tokens.ensureFreshToken(account, deps);
  assert.equal(fetchCount, 6);
  const persisted = JSON.parse(readFileSync(path.join(process.env.AICODE_DATA_DIR, 'state.json'), 'utf8'));
  assert.equal(persisted.refreshBackoff['cn:u-1:'].givenUp, true);

  const account2 = tokenAccount({ uid: 'u-2', access: 'still-valid', refresh: 'r-2', expiresAt: now + 30 * 1000 });
  let variant = 0;
  const altFetch = async () => {
    const words = variant++ % 2 === 0 ? 'error alpha' : 'error beta';
    return jsonResponse({ code: 12153, msg: words }, 400);
  };
  for (let i = 0; i < 11; i++) {
    await tokens.ensureFreshToken(account2, { now: () => now, fetchImpl: altFetch });
    const mark = tokens.refreshBackoffFor(account2);
    assert.equal(mark.givenUp, undefined);
    now = mark.until;
  }
  await tokens.ensureFreshToken(account2, { now: () => now, fetchImpl: altFetch });
  assert.equal(tokens.refreshBackoffFor(account2).givenUp, true);
});

test('tokens：失效判定只认 invalid_grant / revoked，标记持久化并返回 unsent + first at', async () => {
  resetTokenEnv('tokens-invalid');
  const now = 1700000000000;
  const account = tokenAccount({ access: 'access-dead', refresh: 'refresh-dead', expiresAt: now + 30 * 1000 });
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    return jsonResponse({ code: 12153, msg: 'refresh token failed: invalid_grant: refresh token revoked' }, 401);
  };
  let caught;
  try {
    await tokens.ensureFreshToken(account, { now: () => now, fetchImpl });
  } catch (error) {
    caught = error;
  }
  assert.ok(caught);
  assert.equal(caught instanceof tokens.SignInExpiredError, true);
  assert.equal(caught.status, 401);
  assert.equal(caught.firstAt, now);
  assert.ok(caught.message.includes('first at'));
  assert.equal(calls, 1);
  const mark = state.readState().invalid['cn:u-1:'];
  assert.ok(mark);
  assert.equal(mark.at, now);
  assert.equal(mark.digest, tokens.signInTag(account));

  let second;
  try {
    await tokens.ensureFreshToken(account, { now: () => now + 5000, fetchImpl });
  } catch (error) {
    second = error;
  }
  assert.ok(second instanceof tokens.SignInExpiredError);
  assert.equal(second.firstAt, now);
  assert.equal(second.unsent, true);
  assert.ok(second.message.includes('unsent'));
  assert.ok(second.message.includes('first at'));
  assert.equal(calls, 1);

  const relogin = { ...account, access: 'access-new', refresh: 'refresh-new' };
  const okFetch = async () =>
    jsonResponse({ code: 0, data: { accessToken: 'access-newer', refreshToken: 'refresh-newer', expiresIn: 3600 } });
  const result = await tokens.ensureFreshToken(relogin, { now: () => now + 6000, fetchImpl: okFetch });
  assert.equal(result.refreshed, true);
  assert.equal(result.account.access, 'access-newer');
  assert.equal(state.readState().invalid['cn:u-1:'], undefined);

  const another = tokenAccount({ uid: 'u-2', access: 'a2', refresh: 'r2', expiresAt: now + 30 * 1000 });
  const failFetch = async () => jsonResponse({ code: 12153, msg: 'revoked' }, 401);
  let marked = false;
  try {
    await tokens.ensureFreshToken(another, { now: () => now, fetchImpl: failFetch });
  } catch {
    marked = true;
  }
  assert.equal(marked, true);
  tokens.noteRequestSuccess(another);
  assert.equal(state.readState().invalid['cn:u-2:'], undefined);
  const ok2 = await tokens.ensureFreshToken(another, {
    now: () => now + 1000,
    fetchImpl: async () => jsonResponse({ code: 0, data: { accessToken: 'a2-new', refreshToken: 'r2-new', expiresIn: 3600 } })
  });
  assert.equal(ok2.refreshed, true);

  for (const [label, failingFetch] of [
    ['network', async () => { throw new Error('ECONNRESET'); }],
    ['500', async () => jsonResponse({ code: 500, msg: 'oops' }, 500)],
    ['429', async () => jsonResponse({ code: 429, msg: 'rate limited' }, 429)]
  ]) {
    const acc = tokenAccount({ uid: `u-${label}`, access: 'a-keep', refresh: 'r-keep', expiresAt: now + 30 * 1000 });
    const res = await tokens.ensureFreshToken(acc, { now: () => now, fetchImpl: failingFetch });
    assert.equal(res.refreshed, false, label);
    assert.equal(res.account.access, 'a-keep');
    assert.equal(state.readState().invalid[`cn:u-${label}:`], undefined, label);
  }
});

test('tokens：刷新单飞、账号锁占用时用旧 token、刷新前重读', async () => {
  resetTokenEnv('tokens-singleflight');
  const now = 1700000000000;
  const account = tokenAccount({ access: 'a-old', refresh: 'r-old', expiresAt: now + 30 * 1000 });
  let fetchCalls = 0;
  let openGate;
  const gate = new Promise((resolve) => { openGate = resolve; });
  const fetchImpl = async () => {
    fetchCalls++;
    await gate;
    return jsonResponse({ code: 0, data: { accessToken: 'a-new', refreshToken: 'r-new', expiresIn: 3600 } });
  };
  const saves = [];
  const deps = { now: () => now, fetchImpl, saveAccount: async (next) => { saves.push(next); } };
  const first = tokens.ensureFreshToken(account, deps);
  const second = tokens.ensureFreshToken(account, deps);
  openGate();
  const [r1, r2] = await Promise.all([first, second]);
  assert.equal(fetchCalls, 1);
  assert.equal(saves.length, 1);
  assert.equal(r1.account.access, 'a-new');
  assert.equal(r2.account.access, 'a-new');
  assert.equal(r1.refreshed, true);

  const busy = tokenAccount({ uid: 'u-busy', access: 'a-busy', refresh: 'r-busy', expiresAt: now + 30 * 1000 });
  const release = lock.tryAcquire(tokens.tokenAccountKey(busy));
  assert.ok(release);
  let busyCalls = 0;
  const busyResult = await tokens.ensureFreshToken(busy, {
    now: () => now,
    fetchImpl: async () => {
      busyCalls++;
      return jsonResponse({ code: 0, data: {} });
    }
  });
  assert.equal(busyCalls, 0);
  assert.equal(busyResult.refreshed, false);
  assert.equal(busyResult.account.access, 'a-busy');
  release();

  const stale = tokenAccount({ uid: 'u-reread', access: 'a-stale', refresh: 'r-stale', expiresAt: now + 30 * 1000 });
  const fresh = tokenAccount({ uid: 'u-reread', access: 'a-fresh', refresh: 'r-fresh', expiresAt: now + 3600 * 1000 });
  let rereadCalls = 0;
  const reread = await tokens.ensureFreshToken(stale, {
    now: () => now,
    loadAccount: async () => fresh,
    fetchImpl: async () => {
      rereadCalls++;
      return jsonResponse({ code: 0, data: {} });
    }
  });
  assert.equal(rereadCalls, 0);
  assert.equal(reread.account.access, 'a-fresh');
});

test('account-lock：同账号 FIFO 与 tryAcquire', async () => {
  lock.reset();
  const release1 = await lock.acquire('k1');
  assert.equal(lock.tryAcquire('k1'), null);
  const order = [];
  const p2 = lock.acquire('k1').then((release) => {
    order.push(2);
    return release;
  });
  const p3 = lock.acquire('k1').then((release) => {
    order.push(3);
    return release;
  });
  release1();
  const release2 = await p2;
  assert.deepEqual(order, [2]);
  release2();
  const release3 = await p3;
  assert.deepEqual(order, [2, 3]);
  release3();
  assert.equal(lock.size(), 0);
});

test('pool：顺序选号、会话粘性、429 模型冷却、5xx 账号冷却、403 剔除与区域过滤', () => {
  const now = 1700000000000;
  let clock = now;
  const accounts = [
    { uid: 'u-a', region: 'cn', enterpriseId: '', kind: 'oauth', enabled: true, order: 1, key: '', invalidAt: 0 },
    { uid: 'u-b', region: 'cn', enterpriseId: '', kind: 'oauth', enabled: true, order: 2, key: '', invalidAt: 0 },
    { uid: 'u-c', region: 'cn', enterpriseId: '', kind: 'oauth', enabled: false, order: 0, key: '', invalidAt: 0 },
    { uid: 'u-g', region: 'global', enterpriseId: '', kind: 'oauth', enabled: true, order: 0, key: '', invalidAt: 0 },
    { uid: 'u-invalid', region: 'cn', enterpriseId: '', kind: 'oauth', enabled: true, order: 0, key: '', invalidAt: now - 1000 }
  ];
  const p = new pool.AccountPool(accounts, { now: () => clock, maxAccountsPerRequest: 2 });
  assert.equal(p.select({ region: 'cn', model: 'glm-5.3' }).uid, 'u-a');
  assert.equal(p.select({ region: 'global', model: 'claude-opus-5.5' }).uid, 'u-g');

  p.candidates({ region: 'cn', model: 'm', conversationId: 'conv-1' });
  assert.equal(p.stickyAccountKey('cn', 'conv-1'), pool.accountPoolKey(accounts[0]));
  const reordered = [
    { ...accounts[0], order: 5 },
    { ...accounts[1], order: 1 }
  ];
  p.setAccounts(reordered);
  assert.equal(p.select({ region: 'cn', model: 'm', conversationId: 'conv-1' }).uid, 'u-a');
  assert.equal(p.select({ region: 'cn', model: 'm', conversationId: 'conv-2' }).uid, 'u-b');
  p.setAccounts(accounts);

  p.markModelCooldown(accounts[0], 'm', now + 60_000);
  assert.equal(p.select({ region: 'cn', model: 'm' }).uid, 'u-b');
  assert.equal(p.select({ region: 'cn', model: 'other' }).uid, 'u-a');
  clock = now + 60_001;
  assert.equal(p.select({ region: 'cn', model: 'm' }).uid, 'u-a');

  clock = now;
  p.markAccountCooldown(accounts[0], 60_000);
  assert.equal(p.select({ region: 'cn', model: 'other' }).uid, 'u-b');
  clock = now + 60_001;
  assert.equal(p.select({ region: 'cn', model: 'other' }).uid, 'u-a');

  clock = now + 120_000;
  p.excludeModel(accounts[0], 'bad-model');
  assert.equal(p.isModelExcluded(accounts[0], 'bad-model'), true);
  assert.equal(p.select({ region: 'cn', model: 'bad-model' }).uid, 'u-b');
  assert.equal(p.select({ region: 'cn', model: 'good-model' }).uid, 'u-a');
  assert.deepEqual(p.candidates({ region: 'cn', model: 'good-model' }).map((a) => a.uid), ['u-a', 'u-b']);
  assert.deepEqual(
    p.candidates({ region: 'cn', model: 'good-model', excluded: [pool.accountPoolKey(accounts[0])] }).map((a) => a.uid),
    ['u-b']
  );

  p.markAccountCooldown(accounts[1], 60_000);
  p.noteSuccess(accounts[1]);
  assert.equal(
    p.select({ region: 'cn', model: 'good-model', excluded: [pool.accountPoolKey(accounts[0])] }).uid,
    'u-b'
  );
});

test('pool：轮转与额度优先策略', () => {
  const now = 1700000000000;
  const accounts = [
    { uid: 'u-a', region: 'cn', enterpriseId: '', kind: 'oauth', enabled: true, order: 1 },
    { uid: 'u-b', region: 'cn', enterpriseId: '', kind: 'oauth', enabled: true, order: 2 },
    { uid: 'u-c', region: 'cn', enterpriseId: '', kind: 'oauth', enabled: true, order: 3 }
  ];
  const rr = new pool.AccountPool(accounts, { now: () => now, strategy: 'roundrobin', maxAccountsPerRequest: 3 });
  assert.deepEqual(rr.candidates({ region: 'cn', model: 'm' }).map((a) => a.uid), ['u-a', 'u-b', 'u-c']);
  assert.deepEqual(rr.candidates({ region: 'cn', model: 'm' }).map((a) => a.uid), ['u-b', 'u-c', 'u-a']);
  assert.deepEqual(rr.candidates({ region: 'cn', model: 'm' }).map((a) => a.uid), ['u-c', 'u-a', 'u-b']);
  const scores = { 'cn|u-a|': 100, 'cn|u-b|': 500, 'cn|u-c|': null };
  const credit = new pool.AccountPool(accounts, {
    now: () => now,
    strategy: 'credit',
    priority: (a) => scores[pool.accountPoolKey(a)] ?? null,
    maxAccountsPerRequest: 3
  });
  assert.deepEqual(credit.candidates({ region: 'cn', model: 'm' }).map((a) => a.uid), ['u-b', 'u-a', 'u-c']);
  const fallback = new pool.AccountPool(accounts, { now: () => now, strategy: 'unknown', maxAccountsPerRequest: 3 });
  assert.deepEqual(fallback.candidates({ region: 'cn', model: 'm' }).map((a) => a.uid), ['u-a', 'u-b', 'u-c']);
});

test('gateway：鉴权（Bearer / x-api-key / 空密钥）、/v1/models、/v1/me、count_tokens', async () => {
  await resetGatewayEnv('gateway-auth', { apiKey: 'secret-key' });
  await saveGatewayAccount({ uid: 'user-1234', access: 'access-secret', refresh: 'refresh-secret' });
  const started = await gateway.start(0, '127.0.0.1', {
    fetchImpl: async () => { throw new Error('不应访问上游'); },
    log: () => {}
  });
  try {
    const base = `http://127.0.0.1:${started.port}`;
    const unauth = await httpJson(`${base}/v1/models`);
    assert.equal(unauth.status, 401);
    assert.equal(unauth.json.error.type, 'authentication_error');
    const unauthMessages = await httpJson(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    });
    assert.equal(unauthMessages.status, 401);
    assert.equal(unauthMessages.json.type, 'error');
    assert.equal(unauthMessages.json.error.type, 'authentication_error');

    const models = await httpJson(`${base}/v1/models`, { headers: { authorization: 'Bearer secret-key' } });
    assert.equal(models.status, 200);
    assert.equal(models.json.object, 'list');
    const ids = models.json.data.map((model) => model.id);
    assert.ok(ids.includes('glm-5.3'));
    assert.equal(ids.includes('global:glm-5.3'), false);
    assert.ok(ids.includes('claude-opus-5.5'));
    const claude = models.json.data.find((model) => model.id === 'claude-opus-5.5');
    assert.equal(claude.region, 'cn');
    assert.equal(claude.tool_call, true);
    assert.equal(claude.supports_vision, true);
    assert.ok(claude.context_length > 0);
    assert.ok(claude.reasoning_levels.includes('max'));

    const modelsByKey = await httpJson(`${base}/v1/models`, { headers: { 'x-api-key': 'secret-key' } });
    assert.equal(modelsByKey.status, 200);
    const me = await httpJson(`${base}/v1/me`, { headers: { 'x-api-key': 'secret-key' } });
    assert.equal(me.status, 200);
    assert.equal(me.json.object, 'proxy.me');
    assert.equal(me.json.accounts.length, 1);
    assert.equal(me.json.accounts[0].uidSuffix, '1234');
    assert.equal(me.text.includes('access-secret'), false);
    assert.equal(me.text.includes('refresh-secret'), false);

    const count = await httpJson(`${base}/v1/messages/count_tokens`, {
      method: 'POST',
      headers: { authorization: 'Bearer secret-key', 'content-type': 'application/json' },
      body: '{}'
    });
    assert.equal(count.status, 404);
    assert.equal(count.json.type, 'error');
    assert.equal(count.json.error.type, 'not_found_error');

    const health = await httpJson(`${base}/health`);
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);
    assert.equal(health.json.service, 'workbuddy-gateway');
    const manifestVersion = JSON.parse(readFileSync(path.join(root, 'plugin.json'), 'utf8')).version;
    assert.equal(health.json.version, manifestVersion, '未设 AICODE_PLUGIN_VERSION 时应回落到构建注入的 plugin.json 版本');
    assert.equal(health.json.pid, process.pid);
  } finally {
    await gateway.stop();
  }

  await resetGatewayEnv('gateway-auth-open', { apiKey: '' });
  const openStarted = await gateway.start(0, '127.0.0.1', {
    fetchImpl: async () => { throw new Error('不应访问上游'); },
    log: () => {}
  });
  try {
    const res = await httpJson(`http://127.0.0.1:${openStarted.port}/v1/models`);
    assert.equal(res.status, 200);
  } finally {
    await gateway.stop();
  }
});

test('gateway：/v1/chat/completions 流式透传、非流式聚合、强制 stream 与请求头', async () => {
  await resetGatewayEnv('gateway-chat');
  await saveGatewayAccount({ uid: 'u-1', access: 'access-1', refresh: 'refresh-1' });
  const calls = [];
  const encoder = new TextEncoder();
  const fetchImpl = async (url, init) => {
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body || '{}'));
    calls.push({ url: String(url), headers, body });
    const chunks = [
      'data: {"id":"cmpl-1","object":"chat.completion.chunk","model":"upstream-model","choices":[{"index":0,"delta":{"role":"assistant","content":"你好"}}]}\n\n',
      'data: {"id":"cmpl-1","object":"chat.completion.chunk","model":"upstream-model","choices":[{"index":0,"delta":{"content":"！"}}]}\n\n',
      'data: {"id":"cmpl-1","object":"chat.completion.chunk","model":"upstream-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":12,"completion_tokens":3,"total_tokens":15,"prompt_tokens_details":{"cached_tokens":4}}}\n\n',
      'data: [DONE]\n\n'
    ];
    const stream = new ReadableStream({
      start(controller) {
        for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
        controller.close();
      }
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const started = await gateway.start(0, '127.0.0.1', { fetchImpl, log: () => {} });
  try {
    const base = `http://127.0.0.1:${started.port}`;
    const streamRes = await httpJson(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-aicode-session-id': 'sess-1' },
      body: JSON.stringify({
        model: 'glm-5.3',
        stream: true,
        stream_options: { include_usage: true },
        messages: [{ role: 'user', content: '你好' }],
        max_completion_tokens: 256
      })
    });
    assert.equal(streamRes.status, 200);
    assert.match(streamRes.headers.get('content-type') || '', /event-stream/);
    assert.ok(streamRes.text.includes('"content":"你好"'));
    assert.ok(streamRes.text.includes('"content":"！"'));
    assert.ok(streamRes.text.includes('data: [DONE]'));
    assert.ok(streamRes.text.includes('"model":"glm-5.3"'));
    assert.ok(streamRes.text.includes('"cached_tokens":4'));
    assert.equal(calls.length, 1);
    const first = calls[0];
    assert.equal(first.url, 'https://copilot.tencent.com/v2/chat/completions');
    assert.equal(first.body.model, 'glm-5.3');
    assert.equal(first.body.stream, true);
    assert.deepEqual(first.body.stream_options, { include_usage: true });
    assert.equal(first.body.max_tokens, 256);
    assert.equal('max_completion_tokens' in first.body, false);
    assert.equal(first.headers.get('authorization'), 'Bearer access-1');
    assert.equal(first.headers.get('x-user-id'), 'u-1');
    assert.equal(first.headers.get('x-domain'), 'www.codebuddy.cn');
    assert.equal(first.headers.get('x-ide-type'), 'WorkBuddy');
    assert.equal(first.headers.get('x-ide-version'), '5.13.2');
    assert.equal(first.headers.get('user-agent'), regions.cliAgent(regions.getRegion('cn')));
    assert.equal(first.headers.get('x-agent-type'), 'main');
    assert.equal(first.headers.get('x-private-data'), 'true');
    assert.ok(first.headers.get('x-conversation-id'));
    assert.ok(first.headers.get('x-conversation-request-id'));
    assert.ok(first.headers.get('x-conversation-message-id'));
    assert.equal(first.headers.get('x-conversation-message-id'), first.headers.get('x-request-id'));
    assert.equal(first.headers.get('x-aicode-session-id'), null);

    calls.length = 0;
    const nonStream = await httpJson(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: '你好' }] })
    });
    assert.equal(nonStream.status, 200);
    assert.equal(nonStream.json.object, 'chat.completion');
    assert.equal(nonStream.json.model, 'glm-5.3');
    assert.equal(nonStream.json.choices[0].message.content, '你好！');
    assert.equal(nonStream.json.choices[0].finish_reason, 'stop');
    assert.equal(nonStream.json.usage.total_tokens, 15);
    assert.equal(calls[0].body.stream, true);

    await logs.flush();
    const entries = logs.list();
    const last = entries[entries.length - 1];
    assert.equal(last.kind, 'chat');
    assert.equal(last.model, 'glm-5.3');
    assert.equal(last.status, 200);
    assert.equal(last.inputTokens, 12);
    assert.equal(last.outputTokens, 3);
    assert.equal(last.cacheRead, 4);
    assert.ok(last.ttftMs >= 0);
    assert.equal(JSON.stringify(last).includes('你好'), false);
    const fileText = readFileSync(logs.file(), 'utf8');
    assert.ok(fileText.includes('glm-5.3'));
    assert.equal(fileText.includes('access-1'), false);
  } finally {
    await gateway.stop();
  }
});

test('gateway：请求体超过 32MB 返回 413、客户端收到错误正文、日志记录原因', async () => {
  await resetGatewayEnv('gateway-body-limit');
  const started = await gateway.start(0, '127.0.0.1', { fetchImpl: async () => new Response('{}'), log: () => {} });
  try {
    const base = `http://127.0.0.1:${started.port}`;
    const big = 'x'.repeat(32 * 1024 * 1024 + 1024);

    const chatRes = await httpJson(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: big
    });
    assert.equal(chatRes.status, 413);
    assert.ok(chatRes.json.error.message.includes('32MB'), chatRes.text);

    const msgRes = await httpJson(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: big
    });
    assert.equal(msgRes.status, 413);
    assert.ok(msgRes.json.error.message.includes('32MB'), msgRes.text);

    await logs.flush();
    const entries = logs.list();
    const last = entries[entries.length - 1];
    assert.equal(last.status, 413);
    assert.ok(last.error.includes('32MB'), JSON.stringify(last));
  } finally {
    await gateway.stop();
  }
});

test('gateway：Claude 走 /v1/messages，清无签名 thinking、透传 anthropic-beta、11159 重试', async () => {
  await resetGatewayEnv('gateway-messages');
  await saveGatewayAccount({ uid: 'u-1', access: 'access-1', refresh: 'refresh-1' });
  const calls = [];
  const fetchImpl = async (url, init) => {
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body || '{}'));
    calls.push({ url: String(url), headers, body, raw: String(init?.body || '') });
    const hasRetryMarker = JSON.stringify(body.messages || []).includes('retry-me');
    const hasThinking =
      Array.isArray(body.messages) &&
      body.messages.some(
        (message) =>
          message &&
          Array.isArray(message.content) &&
          message.content.some((part) => part && part.type === 'thinking')
      );
    if (hasRetryMarker && hasThinking) {
      return new Response(
        JSON.stringify({ error: { code: '400001', internal_code: '11159', message: 'Invalid `signature` in `thinking` block' } }),
        { status: 400, headers: { 'content-type': 'application/json' } }
      );
    }
    if (hasRetryMarker) {
      return jsonResponse({
        id: 'msg_2',
        type: 'message',
        role: 'assistant',
        model: 'claude-sonnet-5.5',
        content: [{ type: 'text', text: 'ok' }],
        usage: { input_tokens: 2, output_tokens: 1 }
      });
    }
    const chunks = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-opus-5.5","content":[],"usage":{"input_tokens":10,"output_tokens":0,"cache_read_input_tokens":6}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"要得"}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":5}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n'
    ];
    return sseResponse(chunks);
  };
  const started = await gateway.start(0, '127.0.0.1', { fetchImpl, log: () => {} });
  try {
    const base = `http://127.0.0.1:${started.port}`;
    const body = {
      model: 'claude-opus-5.5',
      max_tokens: 1024,
      stream: true,
      system: 'keep system as sent',
      messages: [
        { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        {
          role: 'assistant',
          content: [
            { type: 'thinking', thinking: 'unsigned thought' },
            { type: 'thinking', thinking: 'signed thought', signature: 'sig-1' },
            { type: 'text', text: 'answer' }
          ]
        },
        { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'result' }] }
      ]
    };
    const res = await httpJson(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'anthropic-beta': 'interleaved-thinking-2025-05-14' },
      body: JSON.stringify(body)
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /event-stream/);
    assert.ok(res.text.includes('message_start'));
    assert.ok(res.text.includes('content_block_delta'));
    assert.ok(res.text.includes('message_stop'));
    assert.equal(calls.length, 1);
    const call = calls[0];
    assert.equal(call.url, 'https://copilot.tencent.com/v1/messages');
    assert.equal(call.headers.get('anthropic-beta'), 'interleaved-thinking-2025-05-14');
    assert.equal(call.headers.get('anthropic-version'), '2023-06-01');
    assert.equal(call.headers.get('authorization'), 'Bearer access-1');
    assert.equal(call.headers.get('x-domain'), 'www.codebuddy.cn');
    assert.equal(call.headers.get('x-ide-version'), '5.13.2');
    assert.equal(call.body.model, 'claude-opus-5.5');
    assert.equal(call.body.max_tokens, 1024);
    assert.equal(call.body.system, 'keep system as sent');
    assert.deepEqual(call.body.messages[0].content, [{ type: 'text', text: 'hi' }]);
    const assistantContent = call.body.messages[1].content;
    assert.equal(assistantContent.length, 2);
    assert.equal(assistantContent.some((part) => part.type === 'thinking' && part.thinking === 'unsigned thought'), false);
    assert.equal(assistantContent.some((part) => part.type === 'thinking' && part.signature === 'sig-1'), true);
    assert.deepEqual(call.body.messages[2].content, [{ type: 'tool_result', tool_use_id: 'tool-1', content: 'result' }]);

    await logs.flush();
    const messageLog = logs.list().find((entry) => entry.kind === 'messages' && entry.model === 'claude-opus-5.5');
    assert.ok(messageLog);
    assert.equal(messageLog.inputTokens, 10);
    assert.equal(messageLog.outputTokens, 5);
    assert.equal(messageLog.cacheRead, 6);

    const nonClaude = await httpJson(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3', max_tokens: 10, messages: [] })
    });
    assert.equal(nonClaude.status, 400);
    assert.equal(nonClaude.json.type, 'error');
    assert.equal(nonClaude.json.error.type, 'invalid_request_error');
    assert.ok(nonClaude.json.error.message.includes('/v1/chat/completions'));
    const globalClaude = await httpJson(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'global:claude-opus-5.5', max_tokens: 10, messages: [] })
    });
    assert.equal(globalClaude.status, 400);

    calls.length = 0;
    const retry = await httpJson(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5.5',
        max_tokens: 64,
        stream: false,
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'retry-me' }] },
          {
            role: 'assistant',
            content: [
              { type: 'thinking', thinking: 't', signature: 'sig-x' },
              { type: 'text', text: 'a' }
            ]
          },
          { role: 'user', content: [{ type: 'text', text: 'go' }] }
        ]
      })
    });
    assert.equal(retry.status, 200);
    assert.equal(retry.json.content[0].text, 'ok');
    assert.equal(calls.length, 2);
    const retriedBody = calls[1].body;
    assert.equal(
      retriedBody.messages[1].content.some((part) => part.type === 'thinking'),
      false
    );
    assert.deepEqual(retriedBody.messages[1].content, [{ type: 'text', text: 'a' }]);
  } finally {
    await gateway.stop();
  }
});

test('gateway：Claude 模型经 /v1/chat/completions 自动转 /v1/messages 并转回 OpenAI 格式', async () => {
  await resetGatewayEnv('gateway-claude-chat');
  await saveGatewayAccount({ uid: 'u-1', access: 'access-1', refresh: 'refresh-1' });
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    const body = JSON.parse(String(init?.body || '{}'));
    calls.push({ path: u.pathname, headers: new Headers(init?.headers), body });
    const chunks = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-sonnet-5.5","content":[],"usage":{"input_tokens":10,"output_tokens":0,"cache_read_input_tokens":4}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"你好"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n'
    ];
    return sseResponse(chunks);
  };
  const started = await gateway.start(0, '127.0.0.1', { fetchImpl, log: () => {} });
  try {
    const base = `http://127.0.0.1:${started.port}`;
    const body = {
      model: 'claude-sonnet-5.5',
      stream: true,
      max_tokens: 128,
      messages: [
        { role: 'system', content: 'system prompt' },
        { role: 'user', content: 'hi' },
        {
          role: 'assistant',
          content: '',
          tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"q":"x"}' } }]
        },
        { role: 'tool', tool_call_id: 'call_1', content: 'result' }
      ],
      tools: [
        {
          type: 'function',
          function: { name: 'lookup', description: 'd', parameters: { type: 'object', properties: { q: { type: 'string' } } } }
        }
      ]
    };
    const res = await httpJson(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body)
    });
    assert.equal(res.status, 200);
    assert.ok(res.text.includes('"content":"你好"'));
    assert.ok(res.text.includes('data: [DONE]'));
    assert.equal(calls.length, 1);
    assert.equal(calls[0].path, '/v1/messages');
    assert.equal(calls[0].headers.get('anthropic-version'), '2023-06-01');
    assert.equal(calls[0].body.model, 'claude-sonnet-5.5');
    assert.equal(calls[0].body.system, 'system prompt');
    assert.equal(calls[0].body.stream, true);
    assert.equal(calls[0].body.max_tokens, 128);
    assert.equal(calls[0].body.tools[0].name, 'lookup');
    assert.equal(calls[0].body.tools[0].input_schema.type, 'object');
    assert.equal(calls[0].body.messages[0].role, 'user');
    assert.equal(calls[0].body.messages[1].role, 'assistant');
    assert.equal(calls[0].body.messages[1].content[0].type, 'tool_use');
    assert.equal(calls[0].body.messages[1].content[0].input.q, 'x');
    assert.equal(calls[0].body.messages[2].content[0].type, 'tool_result');
    assert.equal(calls[0].body.messages[2].content[0].tool_use_id, 'call_1');
    calls.length = 0;
    const nonStream = await httpJson(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-sonnet-5.5', messages: [{ role: 'user', content: 'hi' }] })
    });
    assert.equal(nonStream.status, 200);
    assert.equal(nonStream.json.object, 'chat.completion');
    assert.equal(nonStream.json.choices[0].message.content, '你好');
    assert.equal(nonStream.json.usage.prompt_tokens, 10);
    assert.equal(nonStream.json.usage.completion_tokens, 3);
    assert.equal(nonStream.json.usage.prompt_tokens_details.cached_tokens, 4);
    await logs.flush();
    const logEntry = logs.list().find((entry) => entry.model === 'claude-sonnet-5.5' && entry.status === 200);
    assert.ok(logEntry);
    assert.equal(logEntry.inputTokens, 10);
    assert.equal(logEntry.outputTokens, 3);
    assert.equal(logEntry.cacheRead, 4);
  } finally {
    await gateway.stop();
  }
});

test('gateway：区域路由 region_unavailable 与 global 端点', async () => {
  await resetGatewayEnv('gateway-region');
  await saveGatewayAccount({ uid: 'u-1', access: 'access-1', refresh: 'refresh-1' });
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), headers: new Headers(init?.headers), body: JSON.parse(String(init?.body || '{}')) });
    return jsonResponse({
      id: 'chatcmpl-1',
      object: 'chat.completion',
      created: 0,
      model: 'gpt-5.5',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 }
    });
  };
  const started = await gateway.start(0, '127.0.0.1', { fetchImpl, log: () => {} });
  try {
    const base = `http://127.0.0.1:${started.port}`;
    const noRegion = await httpJson(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'global:gpt-5.5', messages: [{ role: 'user', content: 'hi' }] })
    });
    assert.equal(noRegion.status, 503);
    assert.equal(noRegion.json.error.code, 'region_unavailable');
    assert.equal(calls.length, 0);

    await saveGatewayAccount({
      uid: 'u-g',
      name: 'G',
      region: 'global',
      domain: 'www.workbuddy.ai',
      access: 'g-access',
      refresh: 'g-refresh',
      expiresAt: Date.now() + 3600_000
    });
    const ok = await httpJson(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'global:gpt-5.5', messages: [{ role: 'user', content: 'hi' }] })
    });
    assert.equal(ok.status, 200);
    assert.equal(ok.json.choices[0].message.content, 'ok');
    assert.equal(calls.length, 1);
    assert.equal(calls[0].url, 'https://www.workbuddy.ai/v2/chat/completions');
    assert.equal(calls[0].body.model, 'gpt-5.5');
    assert.equal(calls[0].headers.get('x-domain'), 'www.workbuddy.ai');
    assert.equal(calls[0].headers.get('x-ide-version'), '5.13.4');
    assert.equal(calls[0].headers.get('user-agent'), regions.cliAgent(regions.getRegion('global')));
  } finally {
    await gateway.stop();
  }
});

test('gateway：429 模型冷却、403 剔除模型、5xx 账号冷却后换号', async () => {
  await resetGatewayEnv('gateway-failover');
  await saveGatewayAccount({ uid: 'u-a', name: 'A', access: 'access-a', refresh: 'refresh-a' });
  await saveGatewayAccount({ uid: 'u-b', name: 'B', access: 'access-b', refresh: 'refresh-b' });
  const attempts = [];
  const success = () =>
    sseResponse([
      'data: {"id":"c1","object":"chat.completion.chunk","model":"x","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n',
      'data: {"id":"c1","object":"chat.completion.chunk","model":"x","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n',
      'data: [DONE]\n\n'
    ]);
  const fetchImpl = async (url, init) => {
    const auth = new Headers(init?.headers).get('authorization') || '';
    const body = JSON.parse(String(init?.body || '{}'));
    attempts.push({ auth, model: body.model });
    if (auth === 'Bearer access-a') {
      if (body.model === 'glm-5.3') {
        return jsonResponse(
          { code: 429, msg: '您的使用量已超出频率限制，将在 2027-01-01 00:00:00 UTC+8 重置' },
          429
        );
      }
      if (body.model === 'glm-5.2') {
        return jsonResponse(
          { error: { message: 'Your account has been restricted due to unusual activity', internal_code: '11140' } },
          403
        );
      }
      if (body.model === 'kimi-k3-1') {
        return jsonResponse({ code: 500, msg: 'boom' }, 500);
      }
    }
    return success();
  };
  const started = await gateway.start(0, '127.0.0.1', { fetchImpl, log: () => {} });
  try {
    const base = `http://127.0.0.1:${started.port}`;
    let requestSeq = 0;
    const chat = (model) =>
      httpJson(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model,
          user: `req-${++requestSeq}`,
          messages: [{ role: 'user', content: 'hi' }]
        })
      });

    const first = await chat('glm-5.3');
    assert.equal(first.status, 200);
    assert.equal(first.json.choices[0].message.content, 'ok');
    assert.deepEqual(
      attempts.map((item) => item.auth),
      ['Bearer access-a', 'Bearer access-b']
    );
    attempts.length = 0;
    const second = await chat('glm-5.3');
    assert.equal(second.status, 200);
    assert.deepEqual(attempts.map((item) => item.auth), ['Bearer access-b']);

    attempts.length = 0;
    const restricted = await chat('glm-5.2');
    assert.equal(restricted.status, 200);
    assert.deepEqual(attempts.map((item) => item.auth), ['Bearer access-a', 'Bearer access-b']);
    attempts.length = 0;
    const afterExclude = await chat('glm-5.2');
    assert.equal(afterExclude.status, 200);
    assert.deepEqual(attempts.map((item) => item.auth), ['Bearer access-b']);

    attempts.length = 0;
    const failed = await chat('kimi-k3-1');
    assert.equal(failed.status, 200);
    assert.deepEqual(attempts.map((item) => item.auth), ['Bearer access-a', 'Bearer access-b']);
    attempts.length = 0;
    const afterCooldown = await chat('glm-5.3');
    assert.equal(afterCooldown.status, 200);
    assert.deepEqual(attempts.map((item) => item.auth), ['Bearer access-b']);

    await logs.flush();
    const switched = logs.list().find((entry) => entry.switches === 1);
    assert.ok(switched);
  } finally {
    await gateway.stop();
  }
});

const resetM5Env = (name) => {
  const dir = path.join(tmpDir, name);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  process.env.AICODE_DATA_DIR = dir;
  tokens.resetTokenRuntime();
  lock.reset();
  logs.resetRing();
  catalog.resetCatalogCache();
  quota.resetQuotaCache();
  freeWindow.resetFreeWindowCache();
  return dir;
};

test('catalog：/v3/config 动态目录、倍率/免费/promotion/effort/custom/企业 custom 与缓存', async () => {
  resetM5Env('catalog-live');
  const cn = regions.getRegion('cn');
  const now = Date.parse('2026-12-26T04:00:00Z');
  const config = {
    code: 0,
    data: {
      agents: [
        {
          name: 'cli',
          models: ['auto', 'glm-5.3-flash', 'deepseek-v4.1-flash', 'claude-opus-5.5', 'hy4-preview', 'glm-5.3', 'custom:team|my-model']
        }
      ],
      models: [
        { id: 'auto', name: 'Auto', maxInputTokens: 256000, maxOutputTokens: 32000 },
        { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', maxInputTokens: 1000000, maxOutputTokens: 131072, credits: 'x0.08 credits', supportsImages: true },
        {
          id: 'deepseek-v4.1-flash',
          name: 'Deepseek-V4.1-Flash',
          maxInputTokens: 1000000,
          maxOutputTokens: 128000,
          credits: 'x0.00',
          supportsReasoning: true,
          onlyReasoning: true,
          reasoning: { defaultEffort: 'high' }
        },
        {
          id: 'claude-opus-5.5',
          name: 'Claude Opus 5.5',
          maxInputTokens: 200000,
          supportsImages: true,
          credits: 'x1.00',
          supportsReasoning: true,
          reasoning: { supportedEfforts: ['low', 'high', 'xhigh'], defaultEffort: 'high' }
        },
        { id: 'hy4-preview', name: 'Hy4 preview', maxInputTokens: 1000000, credits: 'x0.29', supportsReasoning: true, reasoning: { supportedEfforts: ['high'] } },
        {
          id: 'glm-5.3',
          name: 'GLM-5.3',
          maxInputTokens: 1000000,
          credits: 'x0.34',
          supportsReasoning: true,
          reasoning: { supportedEfforts: ['low', 'high', 'max'], canDisableThinking: false }
        },
        {
          id: 'custom:team|my-model',
          name: 'my-model',
          maxInputTokens: 500000,
          maxOutputTokens: 64000,
          supportsImages: true,
          credits: 'x0.10',
          supportsReasoning: true,
          reasoning: { supportedEfforts: ['low', 'medium', 'high', 'xhigh', 'max'], defaultEffort: 'medium', canDisableThinking: false }
        }
      ],
      modelPromotions: [
        { kind: 'discount', enabled: true, modelIds: ['glm-5.3-flash'], discount: { discountedCredits: '0.00x', factor: 0 }, schedule: { validFrom: '2026-01-01T00:00:00Z', validUntil: '2027-01-01T00:00:00Z' } },
        { kind: 'discount', enabled: true, modelIds: ['hy4-preview'], discount: { discountedCredits: '0.00x', factor: 0 }, schedule: { daily: [{ start: '23:00', end: '23:59' }] } }
      ]
    }
  };
  const consoleModels = {
    code: 0,
    msg: 'OK',
    data: [
      {
        id: 'custom:ent|ent-model',
        name: 'ent-model',
        maxInputTokens: 800000,
        maxOutputTokens: 32000,
        supportsImages: true,
        supportsReasoning: true,
        reasoning: { supportedEfforts: ['low', 'high', 'max'], defaultEffort: 'high', canDisableThinking: false }
      }
    ]
  };
  const sent = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    sent.push({ path: u.pathname, origin: u.origin, headers: new Headers(init?.headers) });
    if (u.pathname === '/v3/config') return jsonResponse(config);
    if (u.pathname === '/console/enterprises/ent-1/config/models') return jsonResponse(consoleModels);
    return jsonResponse({ code: 0, data: {} });
  };
  const account = {
    uid: 'u-1',
    region: 'cn',
    domain: 'www.codebuddy.cn',
    enterpriseId: 'ent-1',
    kind: 'oauth',
    access: 'access-1',
    refresh: 'refresh-1',
    expiresAt: now + 3600_000,
    tokenType: 'Bearer',
    enabled: true
  };
  const loaded = await catalog.loadCatalog({ accounts: [account], regions: ['cn'], fetchImpl, now, background: false });
  assert.equal(loaded.sources.cn, 'live');
  assert.deepEqual(sent.map((item) => item.path), ['/v3/config', '/console/enterprises/ent-1/config/models']);
  assert.equal(sent[0].origin, cn.endpoint);
  assert.equal(sent[0].headers.get('authorization'), 'Bearer access-1');
  assert.equal(sent[0].headers.get('x-user-id'), 'u-1');
  assert.equal(sent[0].headers.get('x-domain'), 'www.codebuddy.cn');
  assert.equal(sent[0].headers.get('x-enterprise-id'), 'ent-1');
  assert.equal(sent[0].headers.get('x-tenant-id'), 'ent-1');
  assert.equal(sent[0].headers.get('user-agent'), regions.cliAgent(cn));
  assert.equal(sent[0].headers.get('accept'), 'application/json');
  assert.equal(sent[1].headers.get('authorization'), 'Bearer access-1');
  assert.equal(sent[1].headers.get('x-enterprise-id'), 'ent-1');

  const ids = loaded.models.map((model) => model.id);
  assert.ok(ids.includes('auto'));
  assert.ok(ids.includes('custom:team|my-model'));
  assert.ok(ids.includes('custom:ent|ent-model'));
  const flash = loaded.models.find((model) => model.id === 'glm-5.3-flash');
  assert.equal(flash.free, true);
  assert.equal(flash.rate, 0);
  assert.equal(flash.rateWas, 0.08);
  assert.equal(flash.vision, true);
  const nightly = loaded.models.find((model) => model.id === 'hy4-preview');
  assert.equal(nightly.free, false);
  assert.equal(nightly.rate, 0.29);
  const deepseek = loaded.models.find((model) => model.id === 'deepseek-v4.1-flash');
  assert.equal(deepseek.free, true);
  assert.equal(deepseek.rate, 0);
  assert.deepEqual(deepseek.efforts, ['none', 'low', 'high', 'max']);
  assert.equal(deepseek.defaultEffort, 'high');
  const claude = loaded.models.find((model) => model.id === 'claude-opus-5.5');
  assert.ok(claude.efforts.includes('max'));
  assert.equal(claude.messages, true);
  assert.equal(claude.defaultEffort, 'high');
  const glm = loaded.models.find((model) => model.id === 'glm-5.3');
  assert.deepEqual(glm.efforts, ['low', 'high', 'max']);
  assert.equal(glm.vision, false);
  assert.equal(glm.rate, 0.34);
  const mine = loaded.models.find((model) => model.id === 'custom:team|my-model');
  assert.equal(mine.custom, true);
  assert.equal(mine.defaultEffort, 'medium');
  assert.equal(mine.rate, 0.1);
  const ent = loaded.models.find((model) => model.id === 'custom:ent|ent-model');
  assert.equal(ent.custom, true);
  assert.equal(ent.context, 800000);
  assert.equal(ent.output, 32000);
  assert.equal(ent.defaultEffort, 'high');

  await catalog.loadCatalog({ accounts: [account], regions: ['cn'], fetchImpl, now: now + 1000, background: false });
  assert.equal(sent.length, 2);
  await catalog.loadCatalog({ accounts: [account], regions: ['cn'], fetchImpl, now: now + catalog.CATALOG_TTL_MS + 1, background: false });
  assert.equal(sent.length, 4);

  const failing = async () => { throw new Error('network down'); };
  const stale = await catalog.loadCatalog({ accounts: [account], regions: ['cn'], fetchImpl: failing, now: now + catalog.CATALOG_TTL_MS + 2, refresh: true, background: false });
  assert.equal(stale.sources.cn, 'live');
  assert.ok(stale.models.some((model) => model.id === 'custom:ent|ent-model'));

  catalog.resetCatalogCache();
  const fallback = await catalog.loadCatalog({ accounts: [account], regions: ['cn'], fetchImpl: failing, now, background: false });
  assert.equal(fallback.sources.cn, 'snapshot');
  assert.ok(fallback.models.some((model) => model.id === 'glm-5.3'));
  assert.equal(fallback.models.some((model) => model.id === 'custom:ent|ent-model'), false);
});

test('catalog：API Key 拉目录规则、国际版 textOnly 与 /v1/models 输出字段/免费过滤', async () => {
  resetM5Env('catalog-key');
  const now = Date.parse('2026-12-26T04:00:00Z');
  const sent = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    sent.push({ url: String(url), headers: new Headers(init?.headers) });
    return jsonResponse({
      code: 0,
      data: {
        agents: [{ name: 'cli', models: ['glm-5.3', 'glm-5.3-flash', 'kimi-k3'] }],
        models: [
          { id: 'glm-5.3', name: 'GLM-5.3', maxInputTokens: 1000000, credits: 'x0.34 credits', supportsImages: true, supportsReasoning: true, reasoning: { supportedEfforts: ['low', 'high'] } },
          { id: 'glm-5.3-flash', name: 'GLM-5.3-Flash', maxInputTokens: 1000000, credits: 'x0.00', supportsImages: true },
          { id: 'kimi-k3', name: 'Kimi-K3', maxInputTokens: 1000000, credits: 'x0.50', supportsImages: true }
        ]
      }
    });
  };
  const localKey = { uid: 'anonymous_local', region: 'cn', kind: 'api_key', key: 'sk-local-key-1234567890', access: 'sk-local-key-1234567890', enabled: true };
  const noFetch = await catalog.loadCatalog({ accounts: [localKey], regions: ['cn'], fetchImpl, now, background: false });
  assert.equal(sent.length, 0);
  assert.equal(noFetch.sources.cn, 'snapshot');

  catalog.resetCatalogCache();
  const remoteKey = { uid: 'anonymous_abcdefgh', region: 'global', kind: 'api_key', key: 'ck_test0000000000abcdefgh', access: 'ck_test0000000000abcdefgh', enabled: true };
  const remote = await catalog.loadCatalog({ accounts: [remoteKey], regions: ['global'], fetchImpl, now, background: false });
  assert.equal(remote.sources.global, 'live');
  assert.equal(sent.length, 1);
  assert.ok(sent[0].url.startsWith('https://www.workbuddy.ai/v3/config'));
  assert.equal(sent[0].headers.get('x-api-key'), 'ck_test0000000000abcdefgh');
  assert.equal(sent[0].headers.get('authorization'), 'Bearer ck_test0000000000abcdefgh');
  assert.equal(sent[0].headers.get('user-agent'), regions.cliAgent(regions.getRegion('global')));
  const globalGlm = remote.models.find((model) => model.id === 'glm-5.3');
  assert.equal(globalGlm.vision, false);
  assert.equal(globalGlm.rate, 0.34);
  const kimi = remote.models.find((model) => model.id === 'kimi-k3');
  assert.equal(kimi.vision, true);

  const objects = catalog.catalogModelObjects(remote.models, false);
  const glmObject = objects.find((item) => item.id === 'global:glm-5.3');
  assert.equal(glmObject.free, false);
  assert.equal(glmObject.rate, 0.34);
  assert.deepEqual(glmObject.reasoning_levels, ['none', 'low', 'high']);
  const flashObject = objects.find((item) => item.id === 'global:glm-5.3-flash');
  assert.equal(flashObject.free, true);
  const freeOnly = catalog.catalogModelObjects(remote.models, true);
  assert.equal(freeOnly.length, 1);
  assert.equal(freeOnly[0].id, 'global:glm-5.3-flash');
});

test('catalog：catalogModels 同名跨区展示名（国内/国际）与 effort/messages 输出', async () => {
  resetM5Env('catalog-objects');
  const list = await catalog.catalogModels({
    accounts: [
      { uid: 'cn-a', region: 'cn', kind: 'oauth', access: 'a', refresh: 'r', enabled: true },
      { uid: 'gl-a', region: 'global', kind: 'oauth', access: 'b', refresh: 'r', enabled: true }
    ],
    fetchImpl: async () => { throw new Error('离线'); }
  });
  const cnDup = list.find((item) => item.id === 'glm-5.3');
  const globalDup = list.find((item) => item.id === 'global:glm-5.3');
  assert.ok(cnDup.name.includes('（国内）'));
  assert.ok(globalDup.name.includes('（国际）'));
  const claude = list.find((item) => item.id === 'claude-opus-5.5');
  assert.equal(claude.messages, true);
  assert.ok(claude.reasoning_levels.includes('max'));
  assert.equal(list.some((item) => item.id === 'global:claude-opus-5.5'), false);
});

test('quota：三窗口（Credits / Extra / Total）、runsOutAt/outlasts/cycle、套餐缓存与请求头', async () => {
  resetM5Env('quota-three');
  const now = Date.parse('2026-12-26T04:00:00Z');
  const summary = {
    code: 0,
    data: {
      IsPaidUser: true,
      SubscriptionPackageCode: 'TCACA_code_002_AkiJS3ZHF5',
      CreditGroups: [
        { Kind: 'plan_base', CycleTotalCapacity: '1000', CycleUsedCapacity: '250' },
        { Kind: 'plan_bonus', CycleTotalCapacity: '200', CycleUsedCapacity: '50' },
        { Kind: 'addon', CycleTotalCapacity: '100', CycleUsedCapacity: '10' }
      ],
      Packages: [
        { PackageCode: 'TCACA_code_002_AkiJS3ZHF5', CycleTotalCapacity: '1000', CycleUsedCapacity: '250' },
        { PackageCode: 'TCACA_code_028_NtpWi0jzXs', CycleTotalCapacity: '200', CycleUsedCapacity: '50' },
        { PackageCode: 'TCACA_code_009_0XmEQc2xOf', CycleTotalCapacity: '100', CycleUsedCapacity: '10' }
      ]
    }
  };
  const paidAccounts = [
    {
      PackageCode: 'TCACA_code_002_AkiJS3ZHF5',
      CycleCapacityRemainPrecise: '750',
      CycleStartTime: '2026-12-01 00:00:00',
      CycleEndTime: '2026-12-31 23:59:59',
      CapacityType: '1',
      Status: 0
    },
    { PackageCode: 'TCACA_code_028_NtpWi0jzXs', CycleCapacityRemainPrecise: '150', DeductionEndTime: now + 2 * 3600_000, Status: 0 },
    { PackageCode: 'TCACA_code_009_0XmEQc2xOf', CycleCapacityRemainPrecise: '90', DeductionEndTime: now + 8 * 86400_000, Status: 0 }
  ];
  const freeAccounts = [
    {
      PackageCode: 'TCACA_code_001_PqouKr6QWV',
      CapacityType: '4',
      CycleCapacityRemainPrecise: '500',
      DeductionEndTime: now + 86400_000,
      SlicePeriodUsageDetails: [{ SlicePeriodCapacitySizePrecise: '500', SlicePeriodCapacityRemainPrecise: '500' }]
    }
  ];
  let summaryData = summary;
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    const headers = new Headers(init?.headers);
    const body = JSON.parse(String(init?.body || '{}'));
    calls.push({ path: u.pathname, headers, body });
    if (u.pathname === '/billing/meter/get-user-resource-summary') return jsonResponse(summaryData);
    if (u.pathname === '/billing/meter/get-user-resource-paid-packages') {
      return jsonResponse({ code: 0, data: { Accounts: paidAccounts, TotalCount: paidAccounts.length } });
    }
    if (u.pathname === '/billing/meter/get-user-resource-free-packages') {
      return jsonResponse({ code: 0, data: { Accounts: freeAccounts, TotalCount: freeAccounts.length } });
    }
    return jsonResponse({ code: 0, data: {} });
  };
  const account = { region: 'cn', uid: 'u-1', domain: '', kind: 'oauth', access: 'access-1', refresh: 'refresh-1', expiresAt: now + 3600_000 };
  const result = await quota.fetchQuota(account, { fetchImpl, now });
  assert.equal(result.plan, 'Pro');
  assert.deepEqual(result.windows.map((w) => w.name), ['Credits', 'Extra credits', 'Total credits']);
  const credits = result.windows.find((w) => w.name === 'Credits');
  const extra = result.windows.find((w) => w.name === 'Extra credits');
  const total = result.windows.find((w) => w.name === 'Total credits');
  assert.equal(credits.amount, 250);
  assert.equal(credits.limit, 1000);
  assert.equal(credits.used, 25);
  assert.equal(credits.display, '250 / 1000');
  assert.equal(credits.aside, true);
  assert.equal(credits.resetsAt, '2026-12-31T15:59:59.000Z');
  assert.ok(credits.span > 0);
  assert.equal(credits.runsOutAt, '2026-12-31T15:59:59.000Z');
  assert.equal(credits.runsOut, 750);
  assert.equal(extra.amount, 60);
  assert.equal(extra.limit, 300);
  assert.equal(extra.used, 20);
  assert.equal(extra.aside, true);
  assert.equal(extra.runsOutAt, new Date(now + 2 * 3600_000).toISOString());
  assert.equal(extra.runsOut, 150);
  assert.equal(total.amount, 310);
  assert.equal(total.limit, 1300);
  assert.equal(total.aside, undefined);
  assert.equal(total.resetsAt, '2026-12-31T15:59:59.000Z');
  assert.equal(total.runsOutAt, new Date(now + 2 * 3600_000).toISOString());
  assert.equal(total.runsOut, 150);
  assert.equal(total.outlasts, 90);

  const summaryCall = calls.find((c) => c.path === '/billing/meter/get-user-resource-summary');
  assert.equal(summaryCall.headers.get('authorization'), 'Bearer access-1');
  assert.equal(summaryCall.headers.get('x-user-id'), 'u-1');
  assert.equal(summaryCall.headers.get('x-domain'), 'copilot.tencent.com');
  assert.equal(summaryCall.headers.get('x-product'), 'SaaS');
  assert.equal(summaryCall.headers.get('x-ide-type'), 'WorkBuddy');
  assert.equal(summaryCall.headers.get('user-agent'), 'WorkBuddy/5.13.2');
  assert.equal(summaryCall.headers.get('accept-language'), 'zh');
  assert.equal(summaryCall.headers.get('x-private-data'), null);
  assert.deepEqual(summaryCall.body, {});
  const paidCall = calls.find((c) => c.path === '/billing/meter/get-user-resource-paid-packages');
  assert.equal(paidCall.body.PackageCodes.length, 10);
  assert.equal(paidCall.body.NeedRenewInfo, true);
  assert.equal(paidCall.body.PageNumber, 1);
  assert.equal(paidCall.body.PageSize, 200);
  assert.deepEqual(paidCall.body.Status, [0, 3]);
  const freeCall = calls.find((c) => c.path === '/billing/meter/get-user-resource-free-packages');
  assert.equal(freeCall.body.PackageCodes.length, 11);
  assert.equal(freeCall.body.SlicePeriodStartTime, '2026-12-26 00:00:00');
  assert.equal(freeCall.body.SlicePeriodEndTime, '2026-12-26 23:59:59');

  const beforeCache = calls.length;
  const cached = await quota.fetchQuota(account, { fetchImpl, now: now + 1000 });
  assert.equal(cached.packagesKept, true);
  assert.equal(calls.length, beforeCache + 1);
  assert.equal(calls.filter((c) => c.path.includes('packages')).length, 2);

  summaryData = {
    code: 0,
    data: {
      ...summary.data,
      CreditGroups: [
        { Kind: 'plan_base', CycleTotalCapacity: '1200', CycleUsedCapacity: '250' },
        { Kind: 'plan_bonus', CycleTotalCapacity: '200', CycleUsedCapacity: '50' },
        { Kind: 'addon', CycleTotalCapacity: '100', CycleUsedCapacity: '10' }
      ]
    }
  };
  const refreshed = await quota.fetchQuota(account, { fetchImpl, now: now + 2000 });
  assert.equal(refreshed.packagesKept, undefined);
  assert.equal(calls.filter((c) => c.path.includes('packages')).length, 4);

  quota.invalidateQuotaCache(tokens.tokenAccountKey(account));
  await quota.fetchQuota(account, { fetchImpl, now: now + 3000 });
  assert.equal(calls.filter((c) => c.path.includes('packages')).length, 6);
});

test('quota：企业额度、API Key 未知、401 续期重试与 listedExtra 补窗口', async () => {
  resetM5Env('quota-enterprise');
  const now = Date.parse('2026-12-26T04:00:00Z');
  const paths = [];
  const fetchImpl = async (url) => {
    const u = new URL(String(url));
    paths.push(u.pathname);
    if (u.pathname === '/billing/meter/get-user-resource-summary') return jsonResponse({ code: 0, data: { Packages: [] } });
    if (u.pathname === '/billing/meter/get-enterprise-user-usage') {
      return jsonResponse({
        code: 0,
        data: { limitNum: '500', credit: '100', cycleStartTime: '2026-12-01 00:00:00', cycleResetTime: '2027-01-01 00:00:00' }
      });
    }
    return jsonResponse({ code: 0, data: {} });
  };
  const account = { region: 'cn', uid: 'u-ent', enterpriseId: 'ent-1', domain: '', kind: 'oauth', access: 'access-e', refresh: 'r', expiresAt: now + 3600_000 };
  const enterprise = await quota.fetchQuota(account, { fetchImpl, now });
  assert.equal(enterprise.plan, 'Enterprise');
  assert.equal(enterprise.windows.length, 1);
  assert.equal(enterprise.windows[0].name, 'Credits');
  assert.equal(enterprise.windows[0].display, '100 / 500');
  assert.equal(enterprise.windows[0].used, 20);
  assert.equal(enterprise.windows[0].resetsAt, '2026-12-31T16:00:00.000Z');
  assert.equal(enterprise.windows[0].span, (31 * 24 * 3600));
  assert.ok(paths.includes('/billing/meter/get-enterprise-user-usage'));

  let keyCalls = 0;
  const keyResult = await quota.fetchQuota(
    { region: 'cn', uid: 'anonymous_abcdefgh', kind: 'api_key', key: 'ck_x', access: 'ck_x' },
    { fetchImpl: async () => { keyCalls++; return jsonResponse({ code: 0, data: {} }); }, now }
  );
  assert.equal(keyCalls, 0);
  assert.equal(keyResult.windows.length, 0);
  assert.ok(keyResult.error.includes('API Key'));

  resetM5Env('quota-renew');
  const renewCalls = [];
  let summaryHits = 0;
  const renewFetch = async (url, init) => {
    const u = new URL(String(url));
    renewCalls.push({ path: u.pathname, headers: new Headers(init?.headers) });
    if (u.pathname === '/billing/meter/get-user-resource-summary') {
      summaryHits += 1;
      if (summaryHits === 1) {
        return new Response(JSON.stringify({ code: 401, msg: 'unauthorized' }), {
          status: 401,
          headers: { 'content-type': 'application/json', 'www-authenticate': 'Bearer realm="copilot", error="invalid_token"' }
        });
      }
      return jsonResponse({ code: 0, data: { IsPaidUser: false, Packages: [{ CycleTotalCapacity: '500', CycleUsedCapacity: '50' }] } });
    }
    if (u.pathname === '/v2/plugin/auth/token/refresh') {
      return jsonResponse({ code: 0, data: { accessToken: 'new-access', refreshToken: 'new-refresh', expiresIn: 3600 } });
    }
    if (u.pathname.includes('packages')) return jsonResponse({ code: 0, data: { Accounts: [], TotalCount: 0 } });
    return jsonResponse({ code: 0, data: {} });
  };
  const renewAccount = { region: 'global', uid: 'u-g', domain: 'www.workbuddy.ai', kind: 'oauth', access: 'old-access', refresh: 'old-refresh', expiresAt: now + 3600_000 };
  const renewed = await quota.fetchQuota(renewAccount, {
    fetchImpl: renewFetch,
    now,
    tokenDeps: { fetchImpl: renewFetch, now: () => now, saveAccount: async () => {} }
  });
  assert.equal(renewed.plan, 'Free plan');
  assert.equal(renewed.windows[0].display, '50 / 500');
  assert.equal(renewCalls.filter((c) => c.path === '/billing/meter/get-user-resource-summary').length, 2);
  const refreshCall = renewCalls.find((c) => c.path === '/v2/plugin/auth/token/refresh');
  assert.ok(refreshCall);
  assert.equal(refreshCall.headers.get('x-refresh-token'), 'old-refresh');
  assert.equal(renewCalls[2].headers.get('authorization'), 'Bearer new-access');
  assert.equal(renewCalls[0].headers.get('accept-language'), 'en');
  assert.equal(renewCalls[0].headers.get('user-agent'), 'WorkBuddy/5.13.4');

  resetM5Env('quota-listed-extra');
  const listedFetch = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === '/billing/meter/get-user-resource-summary') {
      return jsonResponse({
        code: 0,
        data: {
          IsPaidUser: false,
          Packages: [{ PackageCode: 'TCACA_code_002_AkiJS3ZHF5', CycleTotalCapacity: '500', CycleUsedCapacity: '100' }]
        }
      });
    }
    if (u.pathname === '/billing/meter/get-user-resource-paid-packages') {
      return jsonResponse({
        code: 0,
        data: {
          Accounts: [
            {
              PackageCode: 'TCACA_code_002_AkiJS3ZHF5',
              CycleCapacityRemainPrecise: '400',
              CycleStartTime: '2026-12-01 00:00:00',
              CycleEndTime: '2026-12-31 23:59:59'
            }
          ],
          TotalCount: 1
        }
      });
    }
    if (u.pathname === '/billing/meter/get-user-resource-free-packages') {
      return jsonResponse({
        code: 0,
        data: {
          Accounts: [
            {
              PackageCode: 'TCACA_code_037_WxOD3MpI2o',
              CycleCapacitySizePrecise: '40',
              CycleCapacityRemainPrecise: '15',
              DeductionEndTime: now + 3 * 86400_000
            }
          ],
          TotalCount: 1
        }
      });
    }
    return jsonResponse({ code: 0, data: {} });
  };
  const listed = await quota.fetchQuota(
    { region: 'cn', uid: 'u-listed', domain: '', kind: 'oauth', access: 'a', refresh: 'r', expiresAt: now + 3600_000 },
    { fetchImpl: listedFetch, now }
  );
  assert.deepEqual(listed.windows.map((w) => w.name), ['Credits', 'Extra credits', 'Total credits']);
  const extraWindow = listed.windows.find((w) => w.name === 'Extra credits');
  assert.equal(extraWindow.display, '25 / 40');
  assert.equal(extraWindow.amount, 25);
  assert.equal(extraWindow.limit, 40);
  assert.equal(extraWindow.runsOutAt, new Date(now + 3 * 86400_000).toISOString());
  const totalWindow = listed.windows.find((w) => w.name === 'Total credits');
  assert.equal(totalWindow.display, '125 / 540');
});

test('quota：裸 401（无 invalid_token）不消耗 refresh token，只换已保存的另一个 token', async () => {
  const now = Date.parse('2026-12-26T04:00:00Z');
  resetM5Env('quota-bare-401');
  store.attachMemory();
  const quotaAccount = {
    region: 'global',
    uid: 'u-q',
    domain: 'www.workbuddy.ai',
    kind: 'oauth',
    access: 'q-access',
    refresh: 'q-refresh',
    expiresAt: now + 3600_000
  };
  const saveQ = (access) =>
    accounts.saveAccount({
      name: 'Q',
      uid: 'u-q',
      nickname: 'Q',
      region: 'global',
      domain: 'www.workbuddy.ai',
      enterpriseId: '',
      enterpriseName: '',
      kind: 'oauth',
      access,
      refresh: 'q-refresh',
      expiresAt: now + 3600_000,
      refreshExpiresAt: now + 86400_000,
      tokenType: 'Bearer',
      lastLoginAt: now
    });
  await saveQ('q-access');

  // 裸 401（HTML 401 页，无 invalid_token、无错误码）：不刷新，报错但保留登录态
  let bareRefresh = 0;
  const bareFetch = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === '/v2/plugin/auth/token/refresh') {
      bareRefresh += 1;
      return jsonResponse({ code: 0, data: {} });
    }
    if (u.pathname === '/billing/meter/get-user-resource-summary') {
      return new Response('<html><body>401 Authorization Required</body></html>', {
        status: 401,
        headers: { 'content-type': 'text/html' }
      });
    }
    return jsonResponse({ code: 0, data: {} });
  };
  const bareResult = await quota.fetchQuota(quotaAccount, {
    fetchImpl: bareFetch,
    now,
    tokenDeps: { fetchImpl: bareFetch, now: () => now, saveAccount: async () => {} }
  });
  assert.equal(bareRefresh, 0);
  assert.equal(bareResult.signIn, 'kept');
  assert.ok(bareResult.error.includes('refresh token'), bareResult.error);
  assert.equal(bareResult.windows.length, 0);

  // 存储里已经有更新的 access（并发另一请求刷过）：不刷新，换用它重试一次就成功
  let adoptRefresh = 0;
  let adoptSummary = 0;
  const adoptedAuths = [];
  const adoptFetch = async (url, init) => {
    const u = new URL(String(url));
    const headers = new Headers(init?.headers);
    if (u.pathname === '/v2/plugin/auth/token/refresh') {
      adoptRefresh += 1;
      return jsonResponse({ code: 0, data: {} });
    }
    if (u.pathname === '/billing/meter/get-user-resource-summary') {
      adoptSummary += 1;
      adoptedAuths.push(headers.get('authorization'));
      if (adoptSummary === 1) {
        await saveQ('q-access-2');
        return new Response('<html>401</html>', { status: 401, headers: { 'content-type': 'text/html' } });
      }
      return jsonResponse({ code: 0, data: { IsPaidUser: false, Packages: [{ CycleTotalCapacity: '500', CycleUsedCapacity: '50' }] } });
    }
    if (u.pathname.includes('packages')) return jsonResponse({ code: 0, data: { Accounts: [], TotalCount: 0 } });
    return jsonResponse({ code: 0, data: {} });
  };
  const adopted = await quota.fetchQuota(quotaAccount, {
    fetchImpl: adoptFetch,
    now,
    tokenDeps: { fetchImpl: adoptFetch, now: () => now, saveAccount: async () => {} }
  });
  assert.equal(adoptRefresh, 0);
  assert.equal(adopted.plan, 'Free plan');
  assert.deepEqual(adoptedAuths, ['Bearer q-access', 'Bearer q-access-2']);
});

test('quota：套餐列表 paid/free 并发拉取，分页按各自列表计数', async () => {
  const now = Date.parse('2026-12-26T04:00:00Z');
  const account = { region: 'cn', uid: 'u-page', domain: '', kind: 'oauth', access: 'a', refresh: 'r', expiresAt: now + 3600_000 };
  const paidAccounts = [{ PackageCode: 'PAID-1', Status: 0 }];
  const freePage1 = Array.from({ length: 200 }, (_, i) => ({ PackageCode: `FREE-${i}`, Status: 0 }));
  const freePage2 = [{ PackageCode: 'FREE-200', Status: 0 }];
  let released = 0;
  let barrierResolve;
  const barrier = new Promise((resolve) => {
    barrierResolve = resolve;
  });
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    const body = JSON.parse(String(init?.body || '{}'));
    const isPaid = u.pathname.endsWith('paid-packages');
    calls.push({ paid: isPaid, page: body.PageNumber });
    released += 1;
    if (released === 2) barrierResolve(true);
    const together = await Promise.race([
      barrier,
      new Promise((resolve) => setTimeout(() => resolve(false), 300))
    ]);
    assert.equal(together, true, 'paid 与 free 应并发发出');
    if (isPaid) return jsonResponse({ code: 0, data: { Accounts: paidAccounts, TotalCount: paidAccounts.length } });
    if (body.PageNumber === 1) return jsonResponse({ code: 0, data: { Accounts: freePage1, TotalCount: 201 } });
    return jsonResponse({ code: 0, data: { Accounts: freePage2, TotalCount: 201 } });
  };
  const list = await quota.packagesOf('cn', account, { fetchImpl, now });
  assert.equal(list.length, 202, '免费列表应翻到第 2 页（不被付费列表条数提前截断）');
  assert.deepEqual(calls.filter((c) => !c.paid).map((c) => c.page), [1, 2]);
});

test('quotaFor：批量包含停用账号、单账号超预算不拖整批', async () => {
  resetTokenEnv('quota-for-budget');
  store.attachMemory();
  systemLog.reset();
  const now = Date.parse('2026-12-26T04:00:00Z');
  const exp = Date.now() + 3600_000;
  const save = (uid, name) =>
    accounts.saveAccount(
      {
        name,
        uid,
        nickname: name,
        region: 'cn',
        domain: '',
        enterpriseId: '',
        enterpriseName: '',
        kind: 'oauth',
        access: `${uid}-access`,
        refresh: `${uid}-refresh`,
        expiresAt: exp,
        refreshExpiresAt: 0,
        tokenType: 'Bearer',
        lastLoginAt: now
      },
      now
    );
  const fast = await save('u-fast', 'Fast');
  const slow = await save('u-slow', 'Slow');
  const off = await save('u-off', 'Off');
  await accounts.setAccountEnabled({ region: 'cn', uid: 'u-off' }, false);
  const called = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    const auth = new Headers(init?.headers).get('authorization') || '';
    called.push(auth);
    if (auth.includes('u-slow-access')) {
      await new Promise((resolve, reject) => {
        const signal = init?.signal;
        const fail = () => reject(new DOMException('aborted', 'AbortError'));
        if (signal?.aborted) return fail();
        const timer = setTimeout(resolve, 5000);
        signal?.addEventListener(
          'abort',
          () => {
            clearTimeout(timer);
            fail();
          },
          { once: true }
        );
      });
      return jsonResponse({ code: 0, data: {} });
    }
    if (u.pathname.endsWith('summary')) {
      return jsonResponse({
        code: 0,
        data: {
          IsPaidUser: true,
          SubscriptionPackageCode: 'TCACA_code_002_AkiJS3ZHF5',
          CreditGroups: [{ Kind: 'plan_base', CycleTotalCapacity: '1000', CycleUsedCapacity: '100' }],
          Packages: [{ PackageCode: 'TCACA_code_002_AkiJS3ZHF5', CycleTotalCapacity: '1000', CycleUsedCapacity: '100' }]
        }
      });
    }
    return jsonResponse({ code: 0, data: { Accounts: [], TotalCount: 0 } });
  };
  const startedAt = Date.now();
  const results = await common.quotaFor({ refresh: true, fetchImpl, budgetMs: 100 });
  const elapsed = Date.now() - startedAt;
  assert.ok(elapsed < 1000, `慢账号不应拖住整批（${elapsed}ms）`);
  assert.deepEqual(
    results.map((item) => item.id).sort(),
    [fast.credentialRef, slow.credentialRef, off.credentialRef].sort()
  );
  assert.equal(called.some((auth) => auth.includes('u-off-access')), true, '批量应包含停用账号');
  const offRow = results.find((item) => item.id === off.credentialRef);
  assert.ok(offRow.quota.windows.length > 0, '停用账号也应返回额度');
  const slowRow = results.find((item) => item.id === slow.credentialRef);
  assert.ok(slowRow.quota.error && slowRow.quota.error.includes('超时'), `慢账号应报超时：${slowRow.quota.error}`);
  const fastRow = results.find((item) => item.id === fast.credentialRef);
  assert.ok(fastRow.quota.windows.length > 0, '正常账号应返回额度');
});

test('quota：慢查询写耗时日志（含 token/summary/packages 分段）', async () => {
  resetM5Env('quota-slow-log');
  const now = Date.parse('2026-12-26T04:00:00Z');
  const logs = [];
  const fetchImpl = async (url) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith('summary')) {
      await new Promise((resolve) => setTimeout(resolve, 1600));
      return jsonResponse({
        code: 0,
        data: {
          IsPaidUser: true,
          SubscriptionPackageCode: 'TCACA_code_002_AkiJS3ZHF5',
          CreditGroups: [{ Kind: 'plan_base', CycleTotalCapacity: '1000', CycleUsedCapacity: '100' }],
          Packages: [{ PackageCode: 'TCACA_code_002_AkiJS3ZHF5', CycleTotalCapacity: '1000', CycleUsedCapacity: '100' }]
        }
      });
    }
    return jsonResponse({ code: 0, data: { Accounts: [], TotalCount: 0 } });
  };
  const account = { region: 'cn', uid: 'u-slow-log', domain: '', kind: 'oauth', access: 'a', refresh: 'r', expiresAt: now + 3600_000 };
  const result = await quota.fetchQuota(account, { fetchImpl, now, log: (level, message) => logs.push({ level, message }) });
  assert.ok(result.windows.length > 0);
  const line = logs.find((item) => item.message.includes('额度查询'));
  assert.ok(line, '超过 1.5s 应写耗时日志');
  assert.ok(
    line.message.includes('token') && line.message.includes('summary') && line.message.includes('packages'),
    `耗时日志应含分段：${line.message}`
  );
});

test('http：keepAliveFetch 连接复用、响应形状与中止', async () => {
  let connections = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/hang') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
      res.write('a');
      return;
    }
    if (req.url === '/stream') {
      res.writeHead(200, { 'Content-Type': 'text/event-stream', Connection: 'keep-alive' });
      res.write('a');
      setTimeout(() => res.end('b'), 20);
      return;
    }
    if (req.url === '/slow') {
      setTimeout(() => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end('{"ok":1}');
      }, 300);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'application/json', 'X-Test': 'yes' });
    res.end('{"ok":true}');
  });
  server.on('connection', () => {
    connections += 1;
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  try {
    const first = await httpClient.keepAliveFetch(`${base}/a`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{}'
    });
    assert.equal(first.ok, true);
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('x-test'), 'yes');
    assert.equal(await first.text(), '{"ok":true}');
    const streamed = await httpClient.keepAliveFetch(`${base}/stream`);
    assert.equal(streamed.headers.get('content-type'), 'text/event-stream');
    const reader = streamed.body.getReader();
    const decoder = new TextDecoder();
    let streamedText = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      if (value) streamedText += decoder.decode(value, { stream: true });
    }
    assert.equal(streamedText, 'ab');
    await httpClient.keepAliveFetch(`${base}/b`);
    await httpClient.keepAliveFetch(`${base}/c`);
    assert.equal(connections, 1, '连续请求应复用同一条连接');
    const controller = new AbortController();
    const pending = httpClient.keepAliveFetch(`${base}/slow`, { signal: controller.signal });
    controller.abort(new Error('上游首字节超时（300 秒）'));
    await assert.rejects(pending, /上游首字节超时/);
    const hangController = new AbortController();
    const hanging = await httpClient.keepAliveFetch(`${base}/hang`, { signal: hangController.signal });
    const hangReader = hanging.body.getReader();
    await hangReader.read();
    hangController.abort(new Error('非流式聚合超时'));
    await assert.rejects(hangReader.read(), /非流式聚合超时/);
    const idle = await httpClient.keepAliveFetch(`${base}/hang`, { idleTimeoutMs: 60 });
    const idleReader = idle.body.getReader();
    await idleReader.read();
    await assert.rejects(idleReader.read(), /没有数据/);
  } finally {
    server.closeAllConnections?.();
    server.close();
  }
});

test('free-window：固定窗口/cache_read/-sg/429 reset/aside/refused 与国内估算开关', () => {
  const now = Date.parse('2026-10-20T21:00:00+08:00');
  const accountKey = 'global:me:';
  const row = (t, opts = {}) => ({
    t: typeof t === 'number' ? t : Date.parse(t),
    status: 200,
    model: 'global:deepseek-v4.1-flash',
    region: 'global',
    accountKey,
    inputTokens: 0,
    cacheRead: 0,
    outputTokens: 0,
    ...opts
  });
  const rows = [
    row('2026-10-20T19:53:48+08:00', { inputTokens: 1_000_000, cacheRead: 4_000_000, outputTokens: 100_000 }),
    row('2026-10-20T20:00:00+08:00', { inputTokens: 500_000, cacheRead: 2_000_000 })
  ];
  const w = freeWindow.freeWindowOf(rows, accountKey, now, freeWindow.FREE_WINDOW_AI_DEEPSEEK);
  assert.equal(w.amount, 7_600_000);
  assert.ok(Math.abs(w.used - 15.2) < 1e-6);
  assert.equal(w.resetsAt, '2026-10-21T11:53:48.000Z');
  assert.equal(w.span, 86400);
  assert.equal(w.limit, 5e7);
  assert.equal(w.display, '7.6M / ~50M');
  assert.equal(w.aside, true);
  assert.deepEqual(w.models, ['deepseek-v4.1-flash', 'deepseek-v4.1-flash-sg']);

  const cacheFull = freeWindow.freeWindowOf(
    [row('2026-10-20T19:53:48+08:00', { inputTokens: 200, cacheRead: 99_000_000, outputTokens: 300 })],
    accountKey,
    now,
    freeWindow.FREE_WINDOW_AI_DEEPSEEK
  );
  assert.ok(cacheFull.used > 98 && cacheFull.used <= 100);

  const sg = freeWindow.freeWindowOf(
    [row('2026-10-20T19:53:48+08:00', { model: 'global:deepseek-v4.1-flash-sg', inputTokens: 1000 })],
    accountKey,
    now,
    freeWindow.FREE_WINDOW_AI_DEEPSEEK
  );
  assert.equal(sg.amount, 1000);
  const kimiPaid = freeWindow.freeWindowOf(
    [row('2026-10-20T19:53:48+08:00', { model: 'global:kimi-k3.2-flash-paid', inputTokens: 1000 })],
    accountKey,
    now,
    freeWindow.FREE_WINDOW_AI_KIMI
  );
  assert.equal(kimiPaid, null);

  const refusal = 'WorkBuddy AI: usage exceeds frequency limit, but don\'t worry, your usage will reset at 2026-10-17 15:40:03 UTC+8, alternatively';
  const chain = [
    row('2026-10-16T15:40:03+08:00', { inputTokens: 60_000_000 }),
    row('2026-10-17T08:00:00+08:00', { inputTokens: 40_000_000 }),
    row('2026-10-17T08:00:13+08:00', { status: 429, error: refusal }),
    row('2026-10-17T16:08:00+08:00', { inputTokens: 1000 })
  ];
  const live = freeWindow.freeWindowOf(chain.slice(0, 3), accountKey, Date.parse('2026-10-17T09:00:00+08:00'), freeWindow.FREE_WINDOW_AI_DEEPSEEK);
  assert.equal(live.refused, true);
  assert.equal(live.used, 100);
  assert.equal(live.display, '');
  assert.equal(live.name, 'deepseek-v4.1-flash tokens');
  assert.equal(live.resetsAt, '2026-10-17T07:40:03.000Z');
  assert.equal(live.aside, undefined);
  const nextWindow = freeWindow.freeWindowOf(chain, accountKey, Date.parse('2026-10-17T17:00:00+08:00'), freeWindow.FREE_WINDOW_AI_DEEPSEEK);
  assert.equal(nextWindow.amount, 1000);
  assert.equal(nextWindow.resetsAt, '2026-10-18T08:08:00.000Z');
  assert.equal(freeWindow.freeWindowOf([row('2026-10-20T19:53:48+08:00', { status: 429, error: refusal })], accountKey, now, freeWindow.FREE_WINDOW_AI_DEEPSEEK), null);

  const t0 = Date.parse('2026-12-24T10:00:00+08:00');
  const kimiRows = [row(t0, { model: 'global:kimi-k3.2-flash', inputTokens: 5_000_000 })];
  const kimi = freeWindow.freeWindowOf(kimiRows, accountKey, t0 + 4 * 3600_000, freeWindow.FREE_WINDOW_AI_KIMI);
  assert.equal(kimi.resetsAt, new Date(t0 + 5 * 3600_000).toISOString());
  assert.equal(kimi.span, 5 * 3600);
  assert.equal(kimi.limit, 25e6);
  assert.equal(freeWindow.freeWindowOf(kimiRows, accountKey, t0 + 5 * 3600_000, freeWindow.FREE_WINDOW_AI_KIMI), null);

  const cnKey = 'cn:me:';
  const cnRow = (t, opts = {}) => row(t, { model: 'deepseek-v4.1-flash', region: 'cn', accountKey: cnKey, ...opts });
  const cnRows = [cnRow('2026-11-02T10:00:00+08:00', { inputTokens: 50_000_000 })];
  const cnNow = Date.parse('2026-11-02T11:00:00+08:00');
  assert.equal(freeWindow.freeWindowOf(cnRows, cnKey, cnNow, freeWindow.FREE_WINDOW_CN_DEEPSEEK), null);
  assert.equal(freeWindow.freeWindowsFor({ region: 'cn', accountKey: cnKey, now: cnNow, rows: cnRows, cnFlashEstimate: false }).length, 0);
  const cnEstimate = freeWindow.freeWindowsFor({ region: 'cn', accountKey: cnKey, now: cnNow, rows: cnRows, cnFlashEstimate: true });
  assert.equal(cnEstimate.length, 1);
  assert.equal(cnEstimate[0].amount, 50_000_000);
  assert.equal(cnEstimate[0].used, 25);
  assert.equal(cnEstimate[0].aside, undefined);
  assert.equal(freeWindow.freeWindowsFor({ region: 'cn', accountKey: cnKey, now: cnNow, rows: [], cnFlashEstimate: true })[0].used, 0);
  const cnRefused = [
    cnRow('2026-11-02T10:00:00+08:00', { inputTokens: 10_000_000 }),
    cnRow('2026-11-02T10:30:00+08:00', { status: 429, error: 'WorkBuddy: 您的使用量已超出频率限制，将在 2026-11-02 14:00:00 UTC+8 重置' })
  ];
  const cnRefusedCard = freeWindow.freeWindowsFor({ region: 'cn', accountKey: cnKey, now: cnNow, rows: cnRefused, cnFlashEstimate: false });
  assert.equal(cnRefusedCard.length, 1);
  assert.equal(cnRefusedCard[0].refused, true);
  assert.equal(cnRefusedCard[0].used, 100);
  assert.equal(cnRefusedCard[0].resetsAt, '2026-11-02T06:00:00.000Z');

  const otherAccount = freeWindow.freeWindowOf([row('2026-10-20T19:53:48+08:00', { accountKey: 'global:other:', inputTokens: 1000 })], accountKey, now, freeWindow.FREE_WINDOW_AI_DEEPSEEK);
  assert.equal(otherAccount, null);
  const otherModel = freeWindow.freeWindowOf([row('2026-10-20T19:53:48+08:00', { model: 'global:gpt-5.5', inputTokens: 1000 })], accountKey, now, freeWindow.FREE_WINDOW_AI_DEEPSEEK);
  assert.equal(otherModel, null);
});

test('free-window：calls.jsonl 读取、窗口拒绝过滤与国内估算路由', () => {
  const dir = resetM5Env('free-window-log');
  const now = Date.parse('2026-12-26T04:00:00Z');
  const accountKey = 'global:u-1:';
  const lines = [
    { t: now - 3600_000, kind: 'chat', model: 'global:deepseek-v4.1-flash', region: 'global', accountKey, status: 200, inputTokens: 1000, cacheRead: 2000, outputTokens: 500 },
    { t: now - 60_000, kind: 'chat', model: 'global:deepseek-v4.1-flash', region: 'global', accountKey, status: 429, inputTokens: 0, outputTokens: 0, cacheRead: 0, error: 'usage exceeds frequency limit, your usage will reset at 2026-12-26 13:00:00 UTC+8' }
  ];
  writeFileSync(path.join(dir, 'calls.jsonl'), lines.map((line) => JSON.stringify(line)).join('\n') + '\n', 'utf8');
  freeWindow.resetFreeWindowCache();
  const rows = freeWindow.readCallRowsSync();
  assert.equal(rows.length, 2);
  assert.equal(freeWindow.isRefusedFor(rows, accountKey, 'global', 'deepseek-v4.1-flash', now), true);
  assert.equal(freeWindow.isRefusedFor(rows, accountKey, 'global', 'gpt-5.5', now), false);
  const cards = freeWindow.freeWindowsFor({ region: 'global', accountKey, now, rows });
  assert.equal(cards.length, 1);
  assert.equal(cards[0].refused, true);
  const cnRows = [
    { t: now - 3600_000, kind: 'chat', model: 'deepseek-v4.1-flash', region: 'cn', accountKey: 'cn:u-1:', status: 200, inputTokens: 100_000_000, cacheRead: 0, outputTokens: 0 }
  ];
  assert.equal(freeWindow.isRefusedFor(cnRows, 'cn:u-1:', 'cn', 'deepseek-v4.1-flash', now, false), false);
  assert.equal(freeWindow.isRefusedFor(cnRows, 'cn:u-1:', 'cn', 'deepseek-v4.1-flash', now, true), false);
  const nearlyFull = [{ ...cnRows[0], inputTokens: 200_000_000 }];
  assert.equal(freeWindow.isRefusedFor(nearlyFull, 'cn:u-1:', 'cn', 'deepseek-v4.1-flash', now, true), true);
});

test('checkin：两区域状态/领取/已签/不活跃保留/风控与 410105/401/重试', async () => {
  resetM5Env('checkin-cn');
  const now = Date.parse('2026-12-22T14:31:00+08:00');
  const account = { region: 'cn', uid: 'u-1', domain: '', kind: 'oauth', access: 'at', refresh: 'r', expiresAt: now + 3600_000 };
  const calls = [];
  const makeFetch = (routes) => async (url, init) => {
    const u = new URL(String(url));
    const headers = new Headers(init?.headers);
    calls.push({ path: u.pathname, headers, body: String(init?.body || '') });
    const route = routes[u.pathname];
    return route ? route() : new Response('', { status: 404 });
  };
  const ok = (data = {}) => new Response(JSON.stringify({ code: 0, msg: 'ok', data }));
  const business = (code, msg, status = 200) => new Response(JSON.stringify({ code, msg }), { status });

  const fetch1 = makeFetch({
    '/v2/billing/meter/checkin-activity-status': () => ok({ active: true, todayCheckedIn: false }),
    '/v2/billing/meter/daily-checkin': () => ok({ credit: 30, streak_days: 3, message: '签到成功' })
  });
  const claimed = await checkin.checkin(account, { fetchImpl: fetch1, now, waits: [0, 0] });
  assert.equal(claimed.outcome, 'claimed');
  assert.equal(claimed.credit, 30);
  assert.equal(claimed.streak, 3);
  assert.equal(claimed.message, '签到成功');
  assert.deepEqual(calls.map((c) => c.path), ['/v2/billing/meter/checkin-activity-status', '/v2/billing/meter/daily-checkin']);
  assert.equal(calls[1].body, '{}');
  assert.equal(calls[1].headers.get('authorization'), 'Bearer at');
  assert.equal(calls[1].headers.get('x-user-id'), 'u-1');
  assert.equal(calls[1].headers.get('x-domain'), 'copilot.tencent.com');
  assert.equal(calls[1].headers.get('x-product'), 'SaaS');
  assert.equal(calls[1].headers.get('x-ide-type'), 'WorkBuddy');
  assert.equal(calls[1].headers.get('user-agent'), regions.checkinUserAgent(regions.getRegion('cn')));
  assert.equal(calls[1].headers.get('accept-language'), null);
  const saved = state.readState();
  assert.equal(saved.checkin['cn:u-1:'].outcome, 'claimed');
  assert.equal(saved.checkin['cn:u-1:'].credit, 30);
  assert.equal(saved.checkinHistory.length, 1);

  calls.length = 0;
  const doneFetch = makeFetch({
    '/v2/billing/meter/checkin-activity-status': () => ok({ active: true, today_checked_in: true, today_credit: 30, daily_credit: 100 })
  });
  const done = await checkin.checkin(account, { fetchImpl: doneFetch, now: now + 1000, waits: [0, 0] });
  assert.equal(done.outcome, 'done');
  assert.equal(done.credit, 30);
  assert.equal(calls.length, 1);
  const afterDone = state.readState();
  assert.equal(afterDone.checkinHistory.length, 1);
  assert.equal(afterDone.checkinHistory[0].outcome, 'done');

  calls.length = 0;
  const done1001 = await checkin.checkin(account, {
    fetchImpl: makeFetch({ '/v2/billing/meter/checkin-activity-status': () => business(1001, '今天已签到') }),
    now: now + 2000,
    waits: [0, 0]
  });
  assert.equal(done1001.outcome, 'done');
  assert.equal(calls.length, 1);

  resetM5Env('checkin-inactive');
  calls.length = 0;
  const inactiveFetch = makeFetch({ '/v2/billing/meter/checkin-activity-status': () => ok({ active: false }) });
  const inactive = await checkin.checkin(account, { fetchImpl: inactiveFetch, now, waits: [0, 0] });
  assert.equal(inactive.outcome, 'inactive');
  assert.equal(calls.length, 1);
  let keptCalls = 0;
  const keptInactive = await checkin.checkin(account, {
    fetchImpl: async () => { keptCalls++; throw new Error('不应请求'); },
    now: now + 60_000,
    waits: [0, 0]
  });
  assert.equal(keptInactive.outcome, 'inactive');
  assert.equal(keptInactive.kept, true);
  assert.equal(keptCalls, 0);
  const forcedInactive = await checkin.checkin(account, { fetchImpl: inactiveFetch, now: now + 60_000, force: true, waits: [0, 0] });
  assert.equal(forcedInactive.outcome, 'inactive');
  assert.equal(keptCalls, 0);
  assert.equal(calls.length, 2);

  for (const [code, expected] of [[1002, 'ineligible'], [1003, 'inactive']]) {
    resetM5Env(`checkin-${code}`);
    const out = await checkin.checkin(account, {
      fetchImpl: makeFetch({
        '/v2/billing/meter/checkin-activity-status': () => ok({ active: true, todayCheckedIn: false }),
        '/v2/billing/meter/daily-checkin': () => business(code, code === 1002 ? 'not eligible' : 'event over')
      }),
      now,
      waits: [0, 0]
    });
    assert.equal(out.outcome, expected);
  }

  resetM5Env('checkin-401');
  const calls401 = [];
  const out401 = await checkin.checkin(account, {
    fetchImpl: async (url, init) => {
      const u = new URL(String(url));
      calls401.push(u.pathname);
      if (u.pathname === '/v2/billing/meter/checkin-activity-status') return ok({ active: true, todayCheckedIn: false });
      if (u.pathname === '/v2/billing/meter/daily-checkin') return new Response('', { status: 401 });
      if (u.pathname === '/billing/meter/get-user-resource-summary') return ok({});
      return new Response('', { status: 404 });
    },
    now,
    waits: [0, 0]
  });
  assert.equal(out401.outcome, 'ineligible');
  assert.ok(out401.message.includes('官方桌面端'));
  assert.equal(calls401.length, 3);

  resetM5Env('checkin-unreadable');
  const unreadable = await checkin.checkin(account, {
    fetchImpl: makeFetch({
      '/v2/billing/meter/checkin-activity-status': () => ok({ active: true, todayCheckedIn: false }),
      '/v2/billing/meter/daily-checkin': () => new Response('<html>bad gateway</html>')
    }),
    now,
    waits: [0, 0]
  });
  assert.equal(unreadable.outcome, 'failed');
  assert.ok(unreadable.message.includes('unreadable'));

  resetM5Env('checkin-retry');
  let claimCalls = 0;
  const retried = await checkin.checkin(account, {
    fetchImpl: makeFetch({
      '/v2/billing/meter/checkin-activity-status': () => ok({ active: true, todayCheckedIn: false }),
      '/v2/billing/meter/daily-checkin': () => {
        claimCalls++;
        return business(10000, 'API request failed with status code: 500', 500);
      }
    }),
    now,
    waits: [0, 0]
  });
  assert.equal(retried.outcome, 'failed');
  assert.equal(claimCalls, 3);

  resetM5Env('checkin-blocked');
  const said = 'This check-in was blocked for security reasons. Please try again later.';
  let blockedCalls = 0;
  const blockedFetch = makeFetch({
    '/v2/billing/meter/checkin-activity-status': () => ok({ active: true, todayCheckedIn: false }),
    '/v2/billing/meter/daily-checkin': () => { blockedCalls++; return business(4003, said); }
  });
  const blocked = await checkin.checkin(account, { fetchImpl: blockedFetch, now, waits: [0, 0] });
  assert.equal(blocked.outcome, 'failed');
  assert.equal(blocked.until, checkin.nextBeijingMidnight(now));
  assert.equal(blocked.until, Date.parse('2026-12-22T16:00:00Z'));
  let blockedSkipped = 0;
  const skipped = await checkin.checkin(account, {
    fetchImpl: async () => { blockedSkipped++; throw new Error('不应请求'); },
    now: now + 60_000,
    waits: [0, 0]
  });
  assert.equal(skipped.kept, true);
  assert.equal(blockedSkipped, 0);
  const forcedBlocked = await checkin.checkin(account, { fetchImpl: blockedFetch, now: now + 60_000, force: true, waits: [0, 0] });
  assert.equal(forcedBlocked.outcome, 'failed');
  assert.equal(blockedCalls, 2);
  assert.equal(checkin.checkinRefused(Object.assign(new Error(said), {}), Date.parse('2026-12-22T23:59:59+08:00')).until, Date.parse('2026-12-22T16:00:00Z'));
  assert.equal(checkin.checkinRefused(Object.assign(new Error(said), {}), Date.parse('2026-12-23T00:00:00+08:00')).until, Date.parse('2026-12-23T16:00:00Z'));

  resetM5Env('checkin-410105');
  const versionErr = await checkin.checkin(account, {
    fetchImpl: makeFetch({
      '/v2/billing/meter/checkin-activity-status': () => ok({ active: true, todayCheckedIn: false }),
      '/v2/billing/meter/daily-checkin': () => business(410105, 'client version rejected')
    }),
    now,
    waits: [0, 0]
  });
  assert.equal(versionErr.outcome, 'failed');
  assert.equal(versionErr.until, checkin.nextBeijingMidnight(now));

  resetM5Env('checkin-global');
  const globalCalls = [];
  const globalAccount = { region: 'global', uid: 'u-g', domain: '', kind: 'oauth', access: 'at-g', refresh: 'r', expiresAt: now + 3600_000 };
  const globalFetch = async (url, init) => {
    const u = new URL(String(url));
    globalCalls.push({ origin: u.origin, path: u.pathname, headers: new Headers(init?.headers) });
    if (u.pathname === '/v2/billing/meter/checkin-activity-status') return ok({ active: true, today_checked_in: false, daily_credit: 25 });
    if (u.pathname === '/v2/billing/meter/daily-checkin') return ok({ credit: 25, streak_days: 1 });
    return new Response('', { status: 404 });
  };
  const globalResult = await checkin.checkin(globalAccount, { fetchImpl: globalFetch, now, waits: [0, 0] });
  assert.equal(globalResult.outcome, 'claimed');
  assert.equal(globalResult.credit, 25);
  assert.equal(globalCalls[0].origin, 'https://www.workbuddy.ai');
  assert.equal(globalCalls[1].path, '/v2/billing/meter/daily-checkin');
  assert.equal(globalCalls[1].headers.get('user-agent'), regions.checkinUserAgent(regions.getRegion('global')));
  assert.equal(globalCalls[1].headers.get('accept-language'), null);

  resetM5Env('checkin-key');
  let keyCalls = 0;
  const keyResult = await checkin.checkin(
    { region: 'cn', uid: 'anonymous_x', kind: 'api_key', key: 'ck_x', access: 'ck_x' },
    { fetchImpl: async () => { keyCalls++; return ok({}); }, now, waits: [0, 0] }
  );
  assert.equal(keyResult.outcome, 'ineligible');
  assert.equal(keyCalls, 0);

  resetM5Env('checkin-network');
  let threw = false;
  try {
    await checkin.checkin(account, { fetchImpl: async () => { throw new TypeError('ECONNRESET'); }, now, waits: [0, 0] });
  } catch (error) {
    threw = error instanceof TypeError;
  }
  assert.equal(threw, true);

  resetM5Env('checkin-refresh');
  const refreshCalls = [];
  const refreshAccount = { ...account, access: 'old-access', refresh: 'old-refresh', expiresAt: now + 30_000 };
  const refreshed = await checkin.checkin(refreshAccount, {
    fetchImpl: async (url, init) => {
      const u = new URL(String(url));
      refreshCalls.push({ path: u.pathname, headers: new Headers(init?.headers) });
      if (u.pathname === '/v2/plugin/auth/token/refresh') return jsonResponse({ code: 0, data: { accessToken: 'new-access', refreshToken: 'new-refresh', expiresIn: 3600 } });
      if (u.pathname === '/v2/billing/meter/checkin-activity-status') return ok({ active: true, todayCheckedIn: false });
      if (u.pathname === '/v2/billing/meter/daily-checkin') return ok({});
      return new Response('', { status: 404 });
    },
    now,
    waits: [0, 0]
  });
  assert.equal(refreshed.outcome, 'claimed');
  assert.equal(refreshCalls[0].path, '/v2/plugin/auth/token/refresh');
  assert.equal(refreshCalls[1].headers.get('authorization'), 'Bearer new-access');
});

test('gateway：M5 动态目录/freeOnly/默认 effort/免费窗口拒绝过滤/隐藏 429 日志/额度', async () => {
  await resetGatewayEnv('gateway-m5', { apiKey: '' });
  const now = Date.parse('2026-12-26T04:00:00Z');
  const config = {
    code: 0,
    data: {
      agents: [{ name: 'cli', models: ['glm-5.3', 'deepseek-v4.1-flash', 'claude-opus-5.5'] }],
      models: [
        {
          id: 'glm-5.3',
          name: 'GLM-5.3',
          maxInputTokens: 1000000,
          credits: 'x0.34',
          supportsReasoning: true,
          reasoning: { supportedEfforts: ['low', 'high', 'max'], canDisableThinking: false }
        },
        {
          id: 'deepseek-v4.1-flash',
          name: 'Deepseek-V4.1-Flash',
          maxInputTokens: 1000000,
          maxOutputTokens: 128000,
          credits: 'x0.00',
          supportsReasoning: true,
          onlyReasoning: true,
          reasoning: { defaultEffort: 'high' }
        },
        {
          id: 'claude-opus-5.5',
          name: 'Claude Opus 5.5',
          maxInputTokens: 200000,
          supportsImages: true,
          credits: 'x1.00',
          supportsReasoning: true,
          reasoning: { supportedEfforts: ['low', 'high', 'xhigh'] }
        }
      ]
    }
  };
  const chatCalls = [];
  let failConfig = false;
  let failAForGlm = false;
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    const headers = new Headers(init?.headers);
    if (u.pathname === '/v3/config') {
      if (failConfig) throw new Error('config down');
      return jsonResponse(config);
    }
    if (u.pathname === '/v2/chat/completions') {
      const body = JSON.parse(String(init?.body || '{}'));
      const auth = headers.get('authorization') || '';
      chatCalls.push({ auth, body });
      if (failAForGlm && auth === 'Bearer access-a' && body.model === 'glm-5.3') {
        return jsonResponse(
          { code: 429, msg: '您的使用量已超出频率限制，将在 2026-12-27 00:00:00 UTC+8 重置' },
          429
        );
      }
      return sseResponse([
        'data: {"id":"c1","object":"chat.completion.chunk","model":"x","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n',
        'data: {"id":"c1","object":"chat.completion.chunk","model":"x","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n',
        'data: [DONE]\n\n'
      ]);
    }
    if (u.pathname === '/billing/meter/get-user-resource-summary') {
      return jsonResponse({
        code: 0,
        data: {
          IsPaidUser: false,
          Packages: [{ PackageCode: 'TCACA_code_002_AkiJS3ZHF5', CycleTotalCapacity: '500', CycleUsedCapacity: '100' }]
        }
      });
    }
    if (u.pathname.includes('packages')) return jsonResponse({ code: 0, data: { Accounts: [], TotalCount: 0 } });
    return jsonResponse({ code: 0, data: {} });
  };
  await saveGatewayAccount({ uid: 'u-a', name: 'A', access: 'access-a', refresh: 'refresh-a', expiresAt: now + 3600_000 });
  await saveGatewayAccount({ uid: 'u-b', name: 'B', access: 'access-b', refresh: 'refresh-b', expiresAt: now + 3600_000 });
  const started = await gateway.start(0, '127.0.0.1', { fetchImpl, log: () => {}, now: () => now });
  try {
    const base = `http://127.0.0.1:${started.port}`;
    const models = await httpJson(`${base}/v1/models`);
    assert.equal(models.status, 200);
    const glm = models.json.data.find((model) => model.id === 'glm-5.3');
    assert.equal(glm.free, false);
    assert.equal(glm.rate, 0.34);
    assert.deepEqual(glm.reasoning_levels, ['low', 'high', 'max']);
    const deepseek = models.json.data.find((model) => model.id === 'deepseek-v4.1-flash');
    assert.equal(deepseek.free, true);
    assert.equal(deepseek.default_effort, 'high');
    assert.deepEqual(deepseek.reasoning_levels, ['none', 'low', 'high', 'max']);
    const claude = models.json.data.find((model) => model.id === 'claude-opus-5.5');
    assert.ok(claude.reasoning_levels.includes('max'));
    assert.equal(claude.messages, true);
    assert.equal(models.json.data.some((model) => model.id === 'global:glm-5.3'), false);

    const chat = (model, extra = {}) =>
      httpJson(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model, messages: [{ role: 'user', content: 'hi' }], ...extra })
      });
    const first = await chat('deepseek-v4.1-flash');
    assert.equal(first.status, 200);
    assert.equal(chatCalls[chatCalls.length - 1].body.reasoning_effort, 'high');
    const small = await chat('deepseek-v4.1-flash', { max_tokens: 64 });
    assert.equal(small.status, 200);
    assert.equal('reasoning_effort' in chatCalls[chatCalls.length - 1].body, false);
    const named = await chat('deepseek-v4.1-flash', { reasoning_effort: 'low' });
    assert.equal(named.status, 200);
    assert.equal(chatCalls[chatCalls.length - 1].body.reasoning_effort, 'low');

    const configPath = path.join(process.env.AICODE_DATA_DIR, 'config.json');
    writeFileSync(configPath, JSON.stringify({ port: 0, lan: false, apiKey: '', freeOnly: true }), 'utf8');
    const freeModels = await httpJson(`${base}/v1/models`);
    assert.deepEqual(freeModels.json.data.map((model) => model.id), ['deepseek-v4.1-flash']);
    const paidChat = await chat('glm-5.3');
    assert.equal(paidChat.status, 404);
    assert.equal(paidChat.json.error.code, 'model_not_found');
    assert.ok(paidChat.json.error.message.includes('仅免费模型'));
    const freeChat = await chat('deepseek-v4.1-flash');
    assert.equal(freeChat.status, 200);
    writeFileSync(configPath, JSON.stringify({ port: 0, lan: false, apiKey: '', freeOnly: false }), 'utf8');

    logs.resetRing();
    freeWindow.resetFreeWindowCache();
    const rows = [
      {
        t: now - 3600_000,
        kind: 'chat',
        model: 'deepseek-v4.1-flash',
        region: 'cn',
        accountKey: 'cn:u-a:',
        status: 200,
        inputTokens: 1000,
        cacheRead: 0,
        outputTokens: 0
      },
      {
        t: now - 60_000,
        kind: 'chat',
        model: 'deepseek-v4.1-flash',
        region: 'cn',
        accountKey: 'cn:u-a:',
        status: 429,
        inputTokens: 0,
        cacheRead: 0,
        outputTokens: 0,
        error: 'WorkBuddy: 您的使用量已超出频率限制，将在 2026-12-27 00:00:00 UTC+8 重置'
      }
    ];
    writeFileSync(path.join(process.env.AICODE_DATA_DIR, 'calls.jsonl'), rows.map((row) => JSON.stringify(row)).join('\n') + '\n', 'utf8');
    const filteredChat = await chat('deepseek-v4.1-flash');
    assert.equal(filteredChat.status, 200);
    assert.equal(chatCalls[chatCalls.length - 1].auth, 'Bearer access-b');

    failAForGlm = true;
    const switched = await chat('glm-5.3', { user: 'fresh-1' });
    assert.equal(switched.status, 200);
    const lastTwo = chatCalls.slice(-2).map((call) => call.auth);
    assert.deepEqual(lastTwo, ['Bearer access-a', 'Bearer access-b']);
    const hidden = logs.list().find((entry) => entry.status === 429 && entry.model === 'glm-5.3');
    assert.ok(hidden);
    assert.equal(hidden.accountKey, 'cn:u-a:');
    assert.equal(hidden.region, 'cn');
    assert.ok(hidden.error.includes('重置'));

    const me = await httpJson(`${base}/v1/me`);
    assert.equal(me.status, 200);
    assert.equal(me.json.accounts.length, 2);
    const quotaInfo = me.json.accounts[0].quota;
    assert.ok(quotaInfo);
    assert.equal(quotaInfo.plan, 'Free plan');
    assert.equal(quotaInfo.windows[0].name, 'Credits');
    assert.equal(quotaInfo.windows[0].display, '100 / 500');

    failConfig = true;
    catalog.resetCatalogCache();
    writeFileSync(configPath, JSON.stringify({ port: 0, lan: false, apiKey: '', freeOnly: true }), 'utf8');
    const unknown = await chat('deepseek-v4.1-flash');
    assert.equal(unknown.status, 503);
    assert.equal(unknown.json.error.code, 'free_only_unknown');
  } finally {
    await gateway.stop();
  }
});

test('accounts：启停、排序（置顶/上移/下移/置底）与删除清理 secrets', async () => {
  resetM5Env('accounts-m6');
  store.attachMemory();
  tokens.resetTokenRuntime();
  lock.reset();
  const now = 1700000000000;
  const save = (uid, name) =>
    accounts.saveAccount(
      {
        name,
        uid,
        nickname: name,
        region: 'cn',
        domain: 'www.codebuddy.cn',
        enterpriseId: '',
        enterpriseName: '',
        kind: 'oauth',
        access: `a-${uid}`,
        refresh: `r-${uid}`,
        expiresAt: now + 3600_000,
        refreshExpiresAt: now + 86400_000,
        tokenType: 'Bearer',
        lastLoginAt: now
      },
      now
    );
  await save('u-a', 'A');
  await save('u-b', 'B');
  await save('u-c', 'C');
  let list = await accounts.listAccounts();
  assert.deepEqual(list.map((item) => item.uid), ['u-a', 'u-b', 'u-c']);
  assert.equal(await accounts.moveAccount({ region: 'cn', uid: 'u-c' }, 'top'), true);
  list = await accounts.listAccounts();
  assert.deepEqual(list.map((item) => item.uid), ['u-c', 'u-a', 'u-b']);
  assert.equal(await accounts.moveAccount({ region: 'cn', uid: 'u-c' }, 'down'), true);
  list = await accounts.listAccounts();
  assert.deepEqual(list.map((item) => item.uid), ['u-a', 'u-c', 'u-b']);
  assert.equal(await accounts.moveAccount({ region: 'cn', uid: 'u-a' }, 'up'), false);
  assert.equal(await accounts.moveAccount({ region: 'cn', uid: 'u-b' }, 'bottom'), false);
  assert.equal(await accounts.moveAccount({ region: 'cn', uid: 'u-b' }, 'top'), true);
  list = await accounts.listAccounts();
  assert.deepEqual(list.map((item) => item.uid), ['u-b', 'u-a', 'u-c']);
  assert.deepEqual(list.map((item) => item.order), [1, 2, 3]);
  const disabled = await accounts.setAccountEnabled({ region: 'cn', uid: 'u-b' }, false);
  assert.equal(disabled.enabled, false);
  assert.equal((await accounts.listAccounts())[0].enabled, false);
  const view = accountView.publicAccountView(list[0]);
  assert.equal(view.id, list[0].credentialRef);
  assert.equal(view.uidSuffix, 'u-b');
  assert.equal(view.hasRefresh, true);
  assert.equal(JSON.stringify(view).includes('a-u-b'), false);
  assert.equal(JSON.stringify(view).includes('r-u-b'), false);
  assert.equal(await accounts.removeAccount({ region: 'cn', uid: 'u-a' }), true);
  list = await accounts.listAccounts();
  assert.deepEqual(list.map((item) => item.uid), ['u-b', 'u-c']);
  assert.equal((await store.keys()).length, 2);
});

test('login：设备码发起、轮询保存账号、取消与超时', async () => {
  resetM5Env('login-m6');
  store.attachMemory();
  tokens.resetTokenRuntime();
  lock.reset();
  login.resetLoginSessions();
  const now = 1700000000000;
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    calls.push({ path: u.pathname, query: u.search, method: init?.method || 'GET' });
    if (u.pathname === '/v2/plugin/auth/state') return jsonResponse({ code: 0, data: { state: 'st-1', authUrl: 'https://example.com/authorize' } });
    if (u.pathname === '/v2/plugin/auth/token') return jsonResponse({ code: 0, data: { accessToken: 'a-login', refreshToken: 'r-login', expiresIn: 3600 } });
    if (u.pathname === '/v2/plugin/login/account') return jsonResponse({ code: 0, data: { uid: 'u-login', nickname: '登录用户', type: 'personal' } });
    return jsonResponse({ code: 0, data: {} });
  };
  const started = await login.startLogin('cn', { fetchImpl, now: () => now, auto: false });
  assert.equal(started.status, 'pending');
  assert.ok(started.authUrl.startsWith('https://example.com/authorize?'));
  assert.ok(started.authUrl.includes('version=5.13.2'));
  assert.equal(calls[0].path, '/v2/plugin/auth/state');
  assert.ok(calls[0].query.includes('platform=workbuddy'));
  const done = await login.pollLoginOnce(started.sessionId, { fetchImpl, now: () => now + 1000 });
  assert.equal(done.status, 'done');
  assert.equal(done.account.name, '登录用户');
  assert.equal(done.account.region, 'cn');
  const list = await accounts.listAccounts();
  assert.equal(list.length, 1);
  assert.equal(list[0].uid, 'u-login');
  assert.equal(list[0].access, 'a-login');
  assert.equal(list[0].refresh, 'r-login');
  assert.equal(login.pollLoginSnapshot(started.sessionId).status, 'done');
  const second = await login.startLogin('global', { fetchImpl, now: () => now, auto: false });
  assert.ok(calls[calls.length - 1].query.includes('platform=workbuddy-ai'));
  const cancelled = login.cancelLogin(second.sessionId);
  assert.equal(cancelled.status, 'cancelled');
  const after = await login.pollLoginOnce(second.sessionId, { fetchImpl, now: () => now + 2000 });
  assert.equal(after.status, 'cancelled');
  const third = await login.startLogin('cn', { fetchImpl, now: () => now, auto: false, timeoutMs: 10_000 });
  const timedOut = await login.pollLoginOnce(third.sessionId, { fetchImpl, now: () => now + 10_001 });
  assert.equal(timedOut.status, 'failed');
  assert.ok(timedOut.error.includes('超时'));
  let rejected = false;
  try {
    await login.startLogin('cn', { fetchImpl: async () => jsonResponse({ code: 11217, msg: 'no' }), now: () => now, auto: false });
  } catch {
    rejected = true;
  }
  assert.equal(rejected, true);
});

test('checkinJobs：批量签到后台任务与系统日志脱敏', async () => {
  resetM5Env('checkin-jobs-m6');
  store.attachMemory();
  checkinJobs.resetCheckinJobs();
  tokens.resetTokenRuntime();
  lock.reset();
  const now = Date.parse('2026-12-22T14:31:00+08:00');
  const fetchImpl = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === '/v2/billing/meter/checkin-activity-status') return jsonResponse({ code: 0, data: { active: true, todayCheckedIn: false } });
    if (u.pathname === '/v2/billing/meter/daily-checkin') return jsonResponse({ code: 0, data: { credit: 30, streak_days: 2 } });
    return jsonResponse({ code: 0, data: {} });
  };
  const items = [
    { id: 'id-1', name: 'A', account: { region: 'cn', uid: 'u-a', domain: '', kind: 'oauth', access: 'a', refresh: 'r', expiresAt: now + 3600_000 } },
    { id: 'id-2', name: 'B', account: { region: 'global', uid: 'u-b', domain: '', kind: 'oauth', access: 'b', refresh: 'r', expiresAt: now + 3600_000 } }
  ];
  const snapshot = checkinJobs.startCheckinJob(items, { fetchImpl, now, waits: [0, 0], concurrency: 2 });
  assert.equal(snapshot.running, true);
  assert.equal(snapshot.total, 2);
  for (let i = 0; i < 50; i++) {
    const current = checkinJobs.checkinJobSnapshot();
    if (current && !current.running) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const final = checkinJobs.checkinJobSnapshot();
  assert.equal(final.running, false);
  assert.equal(final.results.length, 2);
  assert.deepEqual(final.results.map((item) => item.outcome), ['claimed', 'claimed']);
  assert.deepEqual(final.results.map((item) => item.id).sort(), ['id-1', 'id-2']);
  systemLog.reset();
  systemLog.push('info', 'Bearer secret-token-12345678 leaked');
  const entry = systemLog.list()[0];
  assert.equal(entry.message.includes('secret-token-12345678'), false);
});

test('签到状态跨天重置：publicAccounts 只回传当天记录', async () => {
  resetTokenEnv('checkin-day');
  store.attachMemory();
  const now = Date.now();
  const saved = await accounts.saveAccount(
    {
      name: 'Day',
      uid: 'u-day',
      nickname: 'Day',
      region: 'cn',
      domain: 'www.codebuddy.cn',
      enterpriseId: '',
      enterpriseName: '',
      kind: 'oauth',
      access: 'day-access',
      refresh: 'day-refresh',
      expiresAt: 0,
      refreshExpiresAt: 0,
      tokenType: 'Bearer',
      lastLoginAt: now
    },
    now
  );
  const key = tokens.tokenAccountKey(saved);
  const writeCheckin = (record) => {
    const savedState = state.readState();
    savedState.checkin[key] = record;
    state.writeState(savedState);
  };
  writeCheckin({ day: checkin.beijingDay(now - 86400_000), at: now - 86400_000, outcome: 'claimed', credit: 30 });
  let view = (await common.publicAccounts()).find((item) => item.id === saved.credentialRef);
  assert.equal(view.checkin, undefined);
  assert.equal(state.readState().checkinHistory.length, 0);
  assert.equal(state.readState().checkin[key].outcome, 'claimed');
  writeCheckin({ day: checkin.beijingDay(now), at: now, outcome: 'done' });
  view = (await common.publicAccounts()).find((item) => item.id === saved.credentialRef);
  assert.equal(view.checkin.outcome, 'done');
  assert.equal(view.checkin.day, checkin.beijingDay(now));
});

test('checkinItemsFor：批量签到包含已停用账号', async () => {
  resetTokenEnv('checkin-disabled');
  store.attachMemory();
  const now = Date.now();
  const save = (uid, name) =>
    accounts.saveAccount(
      {
        name,
        uid,
        nickname: name,
        region: 'cn',
        domain: 'www.codebuddy.cn',
        enterpriseId: '',
        enterpriseName: '',
        kind: 'oauth',
        access: `${uid}-access`,
        refresh: `${uid}-refresh`,
        expiresAt: 0,
        refreshExpiresAt: 0,
        tokenType: 'Bearer',
        lastLoginAt: now
      },
      now
    );
  const on = await save('u-on', 'On');
  const off = await save('u-off', 'Off');
  await accounts.setAccountEnabled({ region: 'cn', uid: 'u-off' }, false);
  const batch = await common.checkinItemsFor();
  assert.deepEqual(batch.map((item) => item.id).sort(), [on.credentialRef, off.credentialRef].sort());
  const single = await common.checkinItemsFor({ id: off.credentialRef });
  assert.deepEqual(single.map((item) => item.id), [off.credentialRef]);
});

test('checkinJobs：没有可签到账号时不建空任务', () => {
  checkinJobs.resetCheckinJobs();
  const snapshot = checkinJobs.startCheckinJob([], { batch: true });
  assert.equal(snapshot.running, false);
  assert.equal(snapshot.jobId, '');
  assert.equal(snapshot.total, 0);
  assert.equal(checkinJobs.checkinJobSnapshots().length, 0);
});

test('checkinJobs：多账号任务并发独立、按账号去重与批量跳过运行中账号', async () => {
  resetM5Env('checkin-jobs-parallel');
  store.attachMemory();
  checkinJobs.resetCheckinJobs();
  tokens.resetTokenRuntime();
  lock.reset();
  const now = Date.parse('2026-12-22T14:31:00+08:00');
  const fetchImpl = async (url) => {
    const u = new URL(String(url));
    await new Promise((resolve) => setTimeout(resolve, 20));
    if (u.pathname === '/v2/billing/meter/checkin-activity-status') {
      return jsonResponse({ code: 0, data: { active: true, todayCheckedIn: false } });
    }
    if (u.pathname === '/v2/billing/meter/daily-checkin') {
      return jsonResponse({ code: 0, data: { credit: 10, streak_days: 1 } });
    }
    return jsonResponse({ code: 0, data: {} });
  };
  const mk = (id, uid) => ({
    id,
    name: id,
    account: { region: 'cn', uid, domain: '', kind: 'oauth', access: 'a', refresh: 'r', expiresAt: now + 3600_000 }
  });
  const jobA = checkinJobs.startCheckinJob([mk('id-a', 'u-pa')], { fetchImpl, now, waits: [0, 0] });
  const jobB = checkinJobs.startCheckinJob([mk('id-b', 'u-pb')], { fetchImpl, now, waits: [0, 0] });
  assert.equal(jobA.running, true);
  assert.equal(jobB.running, true);
  assert.notEqual(jobA.jobId, jobB.jobId);
  assert.deepEqual(jobA.ids, ['id-a']);
  assert.equal(jobA.batch, false);
  const again = checkinJobs.startCheckinJob([mk('id-a', 'u-pa')], { fetchImpl, now, waits: [0, 0] });
  assert.equal(again.jobId, jobA.jobId);
  const batch = checkinJobs.startCheckinJob([mk('id-a', 'u-pa'), mk('id-c', 'u-pc')], {
    fetchImpl,
    now,
    waits: [0, 0],
    batch: true
  });
  assert.equal(batch.batch, true);
  assert.deepEqual(batch.ids, ['id-c']);
  for (let i = 0; i < 100; i++) {
    const jobs = checkinJobs.checkinJobSnapshots();
    if (jobs.every((job) => !job.running)) break;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  const done = checkinJobs.checkinJobSnapshots();
  assert.equal(done.length, 3);
  assert.equal(done.every((job) => !job.running), true);
  assert.deepEqual(done.map((job) => job.results.length), [1, 1, 1]);
  assert.equal(checkinJobs.checkinJobSnapshot(jobA.jobId).results[0].outcome, 'claimed');
  assert.equal(checkinJobs.checkinJobSnapshot('nope'), null);
});

test('login：自动轮询定时器、页面驱动轮询与持久化会话恢复', async () => {
  resetM5Env('login-timer');
  store.attachMemory();
  tokens.resetTokenRuntime();
  lock.reset();
  login.resetLoginSessions();
  const now = 1700000000000;
  let tokenCalls = 0;
  let ready = false;
  const fetchImpl = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === '/v2/plugin/auth/state') return jsonResponse({ code: 0, data: { state: 'st-auto', authUrl: 'https://example.com/auth' } });
    if (u.pathname === '/v2/plugin/auth/token') {
      tokenCalls += 1;
      if (!ready) return jsonResponse({ code: 11217, msg: 'pending' });
      return jsonResponse({ code: 0, data: { accessToken: 'a-auto', refreshToken: 'r-auto', expiresIn: 3600 } });
    }
    if (u.pathname === '/v2/plugin/login/account') return jsonResponse({ code: 0, data: { uid: 'u-auto', nickname: '自动用户', type: 'personal' } });
    return jsonResponse({ code: 0, data: {} });
  };
  const started = await login.startLogin('cn', { fetchImpl, now: () => now, pollIntervalMs: 15, timeoutMs: 60_000 });
  assert.equal(started.status, 'pending');
  await new Promise((resolve) => setTimeout(resolve, 80));
  assert.ok(tokenCalls >= 2, `后台定时器未持续轮询：${tokenCalls}`);
  ready = true;
  let done = null;
  for (let i = 0; i < 20; i++) {
    done = await login.refreshLogin(started.sessionId, { fetchImpl, now: () => now + 1000, force: true });
    if (done.status === 'done') break;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  assert.equal(done.status, 'done');
  assert.equal(done.account.name, '自动用户');
  assert.equal((await accounts.listAccounts()).length, 1);
  login.resetLoginSessions();
  const saved = state.readState();
  saved.login = { region: 'cn', state: 'st-resume', authUrl: 'https://example.com/auth', startedAt: now, expiresAt: now + 60_000 };
  state.writeState(saved);
  const resumed = login.resumePersistedLogin({ auto: false, now: () => now + 1000 });
  assert.ok(resumed);
  assert.equal(resumed.status, 'pending');
  assert.equal(resumed.authUrl, 'https://example.com/auth');
  const cancelled = login.cancelLogin(resumed.sessionId);
  assert.equal(cancelled.status, 'cancelled');
  assert.equal(state.readState().login, null);
  login.resetLoginSessions();
  const saved2 = state.readState();
  saved2.login = { region: 'cn', state: 'st-expired', authUrl: 'https://example.com/auth', startedAt: now, expiresAt: now + 1000 };
  state.writeState(saved2);
  assert.equal(login.resumePersistedLogin({ auto: false, now: () => now + 2000 }), null);
  assert.equal(state.readState().login, null);
});

test('login：先取 token 后轮询 login/account（12151 保留 token 重试）', async () => {
  resetM5Env('login-two-stage');
  store.attachMemory();
  tokens.resetTokenRuntime();
  lock.reset();
  login.resetLoginSessions();
  const now = 1700000000000;
  let tokenCalls = 0;
  let accountCalls = 0;
  const fetchImpl = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === '/v2/plugin/auth/state') return jsonResponse({ code: 0, data: { state: 'st-two', authUrl: 'https://example.com/auth' } });
    if (u.pathname === '/v2/plugin/auth/token') {
      tokenCalls += 1;
      if (tokenCalls > 1) return jsonResponse({ code: 400, msg: 'state already consumed' }, 400);
      return jsonResponse({ code: 0, data: { accessToken: 'a-two', refreshToken: 'r-two', expiresIn: 3600 } });
    }
    if (u.pathname === '/v2/plugin/login/account') {
      accountCalls += 1;
      if (accountCalls === 1) return jsonResponse({ code: 12151, msg: 'not ready' }, 400);
      return jsonResponse({ code: 0, data: { uid: 'u-two', nickname: '两段用户', type: 'personal' } });
    }
    return jsonResponse({ code: 0, data: {} });
  };
  const started = await login.startLogin('cn', { fetchImpl, now: () => now, auto: false });
  const first = await login.pollLoginOnce(started.sessionId, { fetchImpl, now: () => now + 1000, force: true });
  assert.equal(first.status, 'pending');
  assert.equal(tokenCalls, 1);
  assert.equal(accountCalls, 1);
  const second = await login.pollLoginOnce(started.sessionId, { fetchImpl, now: () => now + 2000, force: true });
  assert.equal(second.status, 'done');
  assert.equal(second.account.name, '两段用户');
  assert.equal(tokenCalls, 1);
  assert.equal(accountCalls, 2);
  assert.equal((await accounts.listAccounts()).length, 1);
});

test('gateway：401 时刷新令牌后重试一次，续期被拒标记失效并换号', async () => {
  const sseOk = () =>
    sseResponse([
      'data: {"id":"c1","object":"chat.completion.chunk","model":"x","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n',
      'data: {"id":"c1","object":"chat.completion.chunk","model":"x","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n'
    ]);

  await resetGatewayEnv('gateway-401-refresh', { apiKey: '' });
  await saveGatewayAccount({ uid: 'u-a', access: 'old-access', refresh: 'old-refresh' });
  const chatCalls = [];
  let refreshCalls = 0;
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    const headers = new Headers(init?.headers);
    if (u.pathname === '/v2/plugin/auth/token/refresh') {
      refreshCalls += 1;
      assert.equal(headers.get('x-refresh-token'), 'old-refresh');
      return jsonResponse({
        code: 0,
        data: { accessToken: 'new-access', refreshToken: 'new-refresh', expiresIn: 3600, refreshExpiresIn: 86400 }
      });
    }
    if (u.pathname === '/v2/chat/completions') {
      const auth = headers.get('authorization');
      chatCalls.push(auth);
      if (auth === 'Bearer old-access') return jsonResponse({ code: 401, msg: 'unauthorized' }, 401);
      return sseOk();
    }
    return jsonResponse({ code: 0, data: {} });
  };
  let started = await gateway.start(0, '127.0.0.1', { fetchImpl, log: () => {} });
  try {
    const res = await httpJson(`http://127.0.0.1:${started.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3', stream: true, messages: [{ role: 'user', content: 'hi' }] })
    });
        assert.equal(res.status, 200);
    assert.ok(res.text.includes('"content":"ok"'));
    assert.equal(refreshCalls, 1);
    assert.deepEqual(chatCalls, ['Bearer old-access', 'Bearer new-access']);
    const saved = (await accounts.listAccounts())[0];
    assert.equal(saved.access, 'new-access');
    assert.equal(saved.refresh, 'new-refresh');
  } finally {
    await gateway.stop();
  }

  await resetGatewayEnv('gateway-401-gone', { apiKey: '' });
  await saveGatewayAccount({ uid: 'u-a', name: 'A', access: 'access-a', refresh: 'refresh-bad' });
  await saveGatewayAccount({ uid: 'u-b', name: 'B', access: 'access-b', refresh: 'refresh-b' });
  const callsB = [];
  let refreshB = 0;
  const fetchB = async (url, init) => {
    const u = new URL(String(url));
    const headers = new Headers(init?.headers);
    if (u.pathname === '/v2/plugin/auth/token/refresh') {
      refreshB += 1;
      return jsonResponse({ code: 12153, msg: 'invalid_grant' }, 400);
    }
    if (u.pathname === '/v2/chat/completions') {
      const auth = headers.get('authorization');
      callsB.push(auth);
      if (auth === 'Bearer access-a') return jsonResponse({ code: 401, msg: 'login revoked' }, 401);
      return sseOk();
    }
    return jsonResponse({ code: 0, data: {} });
  };
  started = await gateway.start(0, '127.0.0.1', { fetchImpl: fetchB, log: () => {} });
  try {
    const res = await httpJson(`http://127.0.0.1:${started.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3', stream: true, messages: [{ role: 'user', content: 'hi' }] })
    });
    assert.equal(res.status, 200);
    assert.equal(refreshB, 1);
    assert.deepEqual(callsB, ['Bearer access-a', 'Bearer access-b']);
    const list = await accounts.listAccounts();
    const a = list.find((item) => item.uid === 'u-a');
    assert.ok(a.invalidAt > 0);
  } finally {
    await gateway.stop();
  }

  await resetGatewayEnv('gateway-401-repeat', { apiKey: '' });
  await saveGatewayAccount({ uid: 'u-c', name: 'C', access: 'access-c', refresh: 'refresh-c' });
  let refreshC = 0;
  const callsC = [];
  const fetchC = async (url, init) => {
    const u = new URL(String(url));
    const headers = new Headers(init?.headers);
    if (u.pathname === '/v2/plugin/auth/token/refresh') {
      refreshC += 1;
      return jsonResponse({
        code: 0,
        data: { accessToken: 'fresh-c', refreshToken: 'fresh-refresh-c', expiresIn: 3600, refreshExpiresIn: 86400 }
      });
    }
    if (u.pathname === '/v2/chat/completions') {
      callsC.push(headers.get('authorization'));
      return jsonResponse({ code: 401, msg: 'unauthorized' }, 401);
    }
    return jsonResponse({ code: 0, data: {} });
  };
  started = await gateway.start(0, '127.0.0.1', { fetchImpl: fetchC, log: () => {} });
  try {
    const res = await httpJson(`http://127.0.0.1:${started.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] })
    });
    assert.equal(res.status, 401);
    assert.equal(res.json.error.type, 'authentication_error');
    assert.equal(refreshC, 1);
    assert.deepEqual(callsC, ['Bearer access-c', 'Bearer fresh-c']);
  } finally {
    await gateway.stop();
  }

  await resetGatewayEnv('gateway-401-messages', { apiKey: '' });
  await saveGatewayAccount({ uid: 'u-m', name: 'M', access: 'access-m', refresh: 'refresh-m' });
  let refreshM = 0;
  const callsM = [];
  const fetchM = async (url, init) => {
    const u = new URL(String(url));
    const headers = new Headers(init?.headers);
    if (u.pathname === '/v2/plugin/auth/token/refresh') {
      refreshM += 1;
      return jsonResponse({
        code: 0,
        data: { accessToken: 'fresh-m', refreshToken: 'fresh-refresh-m', expiresIn: 3600, refreshExpiresIn: 86400 }
      });
    }
    if (u.pathname === '/v1/messages') {
      const auth = headers.get('authorization');
      callsM.push(auth);
      if (auth === 'Bearer access-m') return jsonResponse({ code: 401, msg: 'unauthorized' }, 401);
      return sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_m","usage":{"input_tokens":3,"output_tokens":0}}}\n\n',
        'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\n',
        'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":1}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n'
      ]);
    }
    return jsonResponse({ code: 0, data: {} });
  };
  started = await gateway.start(0, '127.0.0.1', { fetchImpl: fetchM, log: () => {} });
  try {
    const res = await httpJson(`http://127.0.0.1:${started.port}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5.5',
        stream: true,
        max_tokens: 16,
        messages: [{ role: 'user', content: 'hi' }]
      })
    });
    assert.equal(res.status, 200);
    assert.ok(res.text.includes('message_start'));
    assert.equal(refreshM, 1);
    assert.deepEqual(callsM, ['Bearer access-m', 'Bearer fresh-m']);
  } finally {
    await gateway.stop();
  }
});

test('gateway：裸 401（HTML、无 invalid_token）不消耗 refresh token，登录态保留', async () => {
  const sseOk = () =>
    sseResponse([
      'data: {"id":"c1","object":"chat.completion.chunk","model":"x","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n',
      'data: {"id":"c1","object":"chat.completion.chunk","model":"x","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n'
    ]);

  await resetGatewayEnv('gateway-bare-401', { apiKey: '' });
  await saveGatewayAccount({ uid: 'u-a', name: 'A', access: 'old-access', refresh: 'old-refresh' });
  let refreshCalls = 0;
  const chatCalls = [];
  let adoptSaved = false;
  let jsonBare = false;
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    const headers = new Headers(init?.headers);
    if (u.pathname === '/v2/plugin/auth/token/refresh') {
      refreshCalls += 1;
      return jsonResponse({ code: 0, data: {} });
    }
    if (u.pathname === '/v2/chat/completions') {
      const auth = headers.get('authorization');
      chatCalls.push(auth);
      if (jsonBare) {
        return new Response('{"msg":"unauthorized"}', {
          status: 401,
          headers: { 'content-type': 'application/json' }
        });
      }
      if (auth === 'Bearer old-access') {
        // 模拟并发另一请求刚把新 token 落盘
        if (adoptSaved) await saveGatewayAccount({ uid: 'u-a', name: 'A', access: 'newer-access', refresh: 'old-refresh' });
        return new Response('<html><body>401 Authorization Required</body></html>', {
          status: 401,
          headers: { 'content-type': 'text/html' }
        });
      }
      return sseOk();
    }
    return jsonResponse({ code: 0, data: {} });
  };
  const started = await gateway.start(0, '127.0.0.1', { fetchImpl, log: () => {} });
  try {
    const base = `http://127.0.0.1:${started.port}`;
    const chat = () =>
      httpJson(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'glm-5.3', stream: true, messages: [{ role: 'user', content: 'hi' }] })
      });

    // 没有更新的已保存 token：不刷新、不标失效，把 401 原样带回
    const first = await chat();
    assert.equal(first.status, 401);
    assert.ok(first.json.error.message.includes('refresh token'), first.text);
    assert.equal(refreshCalls, 0);
    let saved = (await accounts.listAccounts())[0];
    assert.equal(saved.access, 'old-access');
    assert.equal(saved.invalidAt, 0);

    // 存储里已有更新的 access：不刷新，直接换用它重试一次成功
    adoptSaved = true;
    chatCalls.length = 0;
    const second = await chat();
    assert.equal(second.status, 200);
    assert.equal(refreshCalls, 0);
    assert.deepEqual(chatCalls, ['Bearer old-access', 'Bearer newer-access']);
    saved = (await accounts.listAccounts())[0];
    assert.equal(saved.access, 'newer-access');

    // JSON 401 无 code（0.2.104 扩宽）：同样不刷新、登录态保留
    jsonBare = true;
    adoptSaved = false;
    chatCalls.length = 0;
    const third = await chat();
    assert.equal(third.status, 401);
    assert.ok(third.json.error.message.includes('refresh token'), third.text);
    assert.equal(refreshCalls, 0);
    assert.deepEqual(chatCalls, ['Bearer newer-access']);
  } finally {
    await gateway.stop();
  }
});

test('gateway：客户端中断记 499 并取消上游请求', async () => {
  await resetGatewayEnv('gateway-abort');
  await saveGatewayAccount({ uid: 'u-1', access: 'access-1', refresh: 'refresh-1' });
  let upstreamAborted = false;
  const fetchImpl = async (url, init) => {
    assert.equal(new URL(String(url)).pathname, '/v2/chat/completions');
    const encoder = new TextEncoder();
    let timer = null;
    const stream = new ReadableStream({
      start(controller) {
        controller.enqueue(
          encoder.encode(
            'data: {"id":"c1","object":"chat.completion.chunk","model":"x","choices":[{"index":0,"delta":{"content":"hi"}}]}\n\n'
          )
        );
        timer = setInterval(() => {
          try {
            controller.enqueue(encoder.encode(': keep-alive\n\n'));
          } catch {
            if (timer) clearInterval(timer);
          }
        }, 20);
        const onAbort = () => {
          upstreamAborted = true;
          if (timer) clearInterval(timer);
          try {
            controller.error(new Error('aborted'));
          } catch {
            // 流已关闭
          }
        };
        if (init?.signal?.aborted) onAbort();
        else init?.signal?.addEventListener('abort', onAbort, { once: true });
      },
      cancel() {
        if (timer) clearInterval(timer);
      }
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };
  const started = await gateway.start(0, '127.0.0.1', { fetchImpl, log: () => {} });
  try {
    await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port: started.port,
          path: '/v1/chat/completions',
          method: 'POST',
          headers: { 'content-type': 'application/json' }
        },
        (res) => {
          res.on('data', () => {
            req.destroy();
            resolve();
          });
        }
      );
      req.on('error', (error) => {
        if (error.code !== 'ECONNRESET' && error.code !== 'ERR_STREAM_DESTROYED') reject(error);
      });
      req.end(JSON.stringify({ model: 'glm-5.3', stream: true, messages: [{ role: 'user', content: 'hi' }] }));
    });
    for (let i = 0; i < 100; i += 1) {
      if (logs.list().some((entry) => entry.kind === 'chat' && entry.model === 'glm-5.3')) break;
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    assert.equal(upstreamAborted, true);
    const entry = logs.list().find((item) => item.kind === 'chat' && item.model === 'glm-5.3');
    assert.ok(entry);
    assert.equal(entry.status, 499);
    await logs.flush();
    const fileText = readFileSync(logs.file(), 'utf8');
    assert.ok(fileText.includes('"status":499'));
  } finally {
    await gateway.stop();
  }
});

test('gateway：Claude 转接工具调用流式细节（多工具/thinking/usage）与非流式/error 事件', async () => {
  await resetGatewayEnv('gateway-claude-tools');
  await saveGatewayAccount({ uid: 'u-1', access: 'access-1', refresh: 'refresh-1' });
  const calls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    calls.push({ path: u.pathname, body: JSON.parse(String(init?.body || '{}')) });
    const chunks = [
      'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_tools","type":"message","role":"assistant","model":"claude-sonnet-5.5","content":[],"usage":{"input_tokens":20,"output_tokens":0,"cache_read_input_tokens":5}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"先查"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"tool_use","id":"toolu_1","name":"lookup","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"{\\"q\\":"}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"input_json_delta","partial_json":"\\"x\\"}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_2","name":"ping","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":9}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n'
    ];
    return sseResponse(chunks);
  };
  const started = await gateway.start(0, '127.0.0.1', { fetchImpl, log: () => {} });
  try {
    const res = await httpJson(`http://127.0.0.1:${started.port}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        model: 'claude-sonnet-5.5',
        stream: true,
        max_tokens: 128,
        messages: [{ role: 'user', content: '找一下' }],
        tools: [{ type: 'function', function: { name: 'lookup', parameters: { type: 'object', properties: {} } } }]
      })
    });
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type') || '', /event-stream/);
    assert.equal(calls[0].path, '/v1/messages');
    const frames = res.text
      .split('\n')
      .filter((line) => line.startsWith('data: '))
      .map((line) => line.slice(6));
    assert.equal(frames[frames.length - 1], '[DONE]');
    const chunks = frames.slice(0, -1).map((line) => JSON.parse(line));
    const toolById = new Map();
    let reasoning = '';
    let finishReason = null;
    let usage = null;
    for (const chunk of chunks) {
      if (chunk.usage) usage = chunk.usage;
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      if (choice.finish_reason) finishReason = choice.finish_reason;
      const delta = choice.delta || {};
      if (typeof delta.reasoning_content === 'string') reasoning += delta.reasoning_content;
      for (const tc of delta.tool_calls || []) {
        let slot = toolById.get(tc.index);
        if (!slot) {
          slot = { id: '', name: '', args: '' };
          toolById.set(tc.index, slot);
        }
        if (tc.id) slot.id = tc.id;
        if (tc.function?.name) slot.name += tc.function.name;
        if (tc.function?.arguments) slot.args += tc.function.arguments;
      }
    }
    assert.equal(reasoning, '先查');
    assert.deepEqual([...toolById.keys()], [0, 1]);
    assert.equal(toolById.get(0).id, 'toolu_1');
    assert.equal(toolById.get(0).name, 'lookup');
    assert.equal(toolById.get(0).args, '{"q":"x"}');
    assert.equal(toolById.get(1).id, 'toolu_2');
    assert.equal(toolById.get(1).name, 'ping');
    assert.equal(toolById.get(1).args, '{}');
    assert.equal(finishReason, 'tool_calls');
    assert.equal(usage.prompt_tokens, 20);
    assert.equal(usage.completion_tokens, 9);
    assert.equal(usage.total_tokens, 29);
    assert.equal(usage.prompt_tokens_details.cached_tokens, 5);
    await logs.flush();
    const logEntry = logs.list().find((entry) => entry.model === 'claude-sonnet-5.5' && entry.status === 200);
    assert.ok(logEntry);
    assert.equal(logEntry.inputTokens, 20);
    assert.equal(logEntry.outputTokens, 9);
    assert.equal(logEntry.cacheRead, 5);
  } finally {
    await gateway.stop();
  }

  const completion = chatMessages.anthropicMessageToChatCompletion(
    {
      id: 'msg_9',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-5.5',
      content: [
        { type: 'thinking', thinking: '想一下' },
        { type: 'text', text: '好的' },
        { type: 'tool_use', id: 'toolu_9', name: 'lookup', input: { q: 'x' } }
      ],
      stop_reason: 'tool_use',
      usage: { input_tokens: 11, output_tokens: 6, cache_read_input_tokens: 2 }
    },
    'claude-sonnet-5.5'
  );
  assert.equal(completion.object, 'chat.completion');
  assert.equal(completion.model, 'claude-sonnet-5.5');
  assert.equal(completion.choices[0].message.content, '好的');
  assert.equal(completion.choices[0].message.reasoning_content, '想一下');
  assert.equal(completion.choices[0].finish_reason, 'tool_calls');
  const toolCall = completion.choices[0].message.tool_calls[0];
  assert.equal(toolCall.id, 'toolu_9');
  assert.equal(toolCall.function.name, 'lookup');
  assert.deepEqual(JSON.parse(toolCall.function.arguments), { q: 'x' });
  assert.equal(completion.usage.prompt_tokens, 11);
  assert.equal(completion.usage.completion_tokens, 6);
  assert.equal(completion.usage.prompt_tokens_details.cached_tokens, 2);

  const translator = chatMessages.createMessagesToChatTranslator('claude-sonnet-5.5');
  const firstFrames = translator.feedLine(
    'data: {"type":"message_start","message":{"id":"msg_e","usage":{"input_tokens":1,"output_tokens":0}}}'
  );
  assert.equal(firstFrames.length, 1);
  const errorFrames = translator.feedLine(
    'data: {"type":"error","error":{"type":"overloaded_error","message":"busy"}}'
  );
  assert.equal(translator.finished(), true);
  assert.equal(translator.error().message, 'busy');
  assert.equal(translator.error().code, 'overloaded_error');
  assert.equal(JSON.parse(errorFrames[0]).error.message, 'busy');
  assert.equal(JSON.parse(errorFrames[0]).error.code, 'overloaded_error');
  assert.equal(errorFrames[1], '[DONE]');
});

test('accounts：存储事务边界（secrets 写失败不落元数据、超限拒绝、删除失败保留、损坏不覆盖）', async () => {
  resetTokenEnv('accounts-tx');
  const values = new Map();
  const fail = { set: false, remove: false };
  store.attachHost(async (method, params) => {
    if (method === 'host.secrets.set') {
      if (fail.set) throw new Error('fixture set failed');
      values.set(params.key, params.value);
      return {};
    }
    if (method === 'host.secrets.get') return { value: values.get(params.key) ?? '' };
    if (method === 'host.secrets.delete') {
      if (fail.remove) throw new Error('fixture delete failed');
      values.delete(params.key);
      return {};
    }
    if (method === 'host.secrets.list') return Array.from(values.keys());
    throw new Error(`unexpected method: ${method}`);
  });
  const accountsPath = path.join(process.env.AICODE_DATA_DIR, 'accounts.json');
  const draft = {
    name: 'Tx',
    uid: 'u-tx',
    nickname: 'Tx',
    region: 'cn',
    domain: 'www.codebuddy.cn',
    enterpriseId: '',
    enterpriseName: '',
    kind: 'oauth',
    access: 'tx-access',
    refresh: 'tx-refresh',
    expiresAt: 123,
    refreshExpiresAt: 456,
    tokenType: 'Bearer',
    lastLoginAt: 1000
  };
  try {
    fail.set = true;
    await assert.rejects(accounts.saveAccount(draft), /fixture set failed/);
    assert.equal(existsSync(accountsPath), false);
    assert.equal(values.size, 0);
    fail.set = false;

    const saved = await accounts.saveAccount(draft);
    assert.ok(saved.credentialRef.startsWith('acct_'));
    const fileText = readFileSync(accountsPath, 'utf8');
    assert.equal(fileText.includes('tx-access'), false);
    assert.equal(fileText.includes('tx-refresh'), false);
    assert.equal(statSync(accountsPath).mode & 0o777, 0o600);
    assert.deepEqual([...values.keys()], [saved.credentialRef]);

    fail.set = true;
    await assert.rejects(
      accounts.updateAccountTokens(
        { region: 'cn', uid: 'u-tx', enterpriseId: '', credentialRef: saved.credentialRef },
        { access: 'next-access', refresh: 'next-refresh', expiresAt: 999 }
      ),
      /fixture set failed/
    );
    assert.equal(JSON.parse(readFileSync(accountsPath, 'utf8')).accounts[0].expiresAt, 123);
    fail.set = false;

    await assert.rejects(
      accounts.saveAccount({ ...draft, uid: 'u-big', access: 'x'.repeat(70 * 1024) }),
      (error) => error.code === 'TOO_LARGE'
    );
    assert.equal(JSON.parse(readFileSync(accountsPath, 'utf8')).accounts.length, 1);

    fail.remove = true;
    await assert.rejects(
      accounts.removeAccount({ region: 'cn', uid: 'u-tx', enterpriseId: '', credentialRef: saved.credentialRef }),
      /fixture delete failed/
    );
    assert.equal(JSON.parse(readFileSync(accountsPath, 'utf8')).accounts.length, 1);
    assert.ok(values.has(saved.credentialRef));
    fail.remove = false;
    assert.equal(
      await accounts.removeAccount({ region: 'cn', uid: 'u-tx', enterpriseId: '', credentialRef: saved.credentialRef }),
      true
    );
    assert.equal(JSON.parse(readFileSync(accountsPath, 'utf8')).accounts.length, 0);
    assert.equal(values.has(saved.credentialRef), false);

    const first = await accounts.saveAccount(draft);
    await accounts.setAccountEnabled(
      { region: 'cn', uid: 'u-tx', enterpriseId: '', credentialRef: first.credentialRef },
      false
    );
    const again = await accounts.saveAccount({ ...draft, access: 'tx-access-2' });
    assert.equal(again.credentialRef, first.credentialRef);
    assert.equal(again.enabled, false);
    assert.equal(JSON.parse(readFileSync(accountsPath, 'utf8')).accounts.length, 1);
    assert.deepEqual(
      readdirSync(process.env.AICODE_DATA_DIR).filter((name) => name.endsWith('.tmp')),
      []
    );

    writeFileSync(accountsPath, '{broken', 'utf8');
    await assert.rejects(accounts.saveAccount({ ...draft, uid: 'u-other' }), /格式损坏/);
    await assert.rejects(accounts.listAccounts(), /格式损坏/);
    assert.equal(readFileSync(accountsPath, 'utf8'), '{broken');
  } finally {
    store.attachMemory();
  }
});

test('catalog：无可用账号的区域不返回模型也不拉取目录', async () => {
  resetM5Env('catalog-region-accounts');
  const now = Date.parse('2026-12-26T04:00:00Z');
  const sent = [];
  const fetchImpl = async (url) => {
    sent.push(String(url));
    return jsonResponse({
      code: 0,
      data: {
        agents: [{ name: 'cli', models: ['glm-5.3'] }],
        models: [{ id: 'glm-5.3', name: 'GLM-5.3', maxInputTokens: 1000000, credits: 'x0.34' }]
      }
    });
  };
  const none = await catalog.loadCatalog({ accounts: [], regions: ['cn', 'global'], fetchImpl, now, background: false });
  assert.deepEqual(none.models, []);
  assert.deepEqual(none.sources, {});
  assert.equal(sent.length, 0);

  const unusable = await catalog.loadCatalog({
    accounts: [
      { uid: 'u-off', region: 'cn', kind: 'oauth', access: 'a', refresh: 'r', enabled: false },
      { uid: 'u-bad', region: 'global', kind: 'oauth', access: 'b', refresh: 'r', enabled: true, invalidAt: now }
    ],
    regions: ['cn', 'global'],
    fetchImpl,
    now,
    background: false
  });
  assert.deepEqual(unusable.models, []);
  assert.deepEqual(unusable.sources, {});
  assert.equal(sent.length, 0);

  const cnOnly = await catalog.loadCatalog({
    accounts: [{ uid: 'u-cn', region: 'cn', kind: 'oauth', access: 'a', refresh: 'r', enabled: true }],
    regions: ['cn', 'global'],
    fetchImpl,
    now,
    background: false
  });
  assert.equal(sent.length, 1);
  assert.ok(sent[0].startsWith('https://copilot.tencent.com/v3/config'));
  assert.equal(cnOnly.sources.cn, 'live');
  assert.equal('global' in cnOnly.sources, false);
  assert.ok(cnOnly.models.every((model) => model.region === 'cn'));
  const objects = catalog.catalogModelObjects(cnOnly.models, false);
  assert.ok(objects.some((item) => item.id === 'glm-5.3'));
  assert.equal(objects.some((item) => String(item.id).startsWith('global:')), false);
});

test('gateway：停用模型过滤与拦截，无可用账号区域不返回模型', async () => {
  await resetGatewayEnv('gateway-model-toggle', { apiKey: '', disabledModels: ['glm-5.3', 'claude-opus-5.5'] });
  await saveGatewayAccount({ uid: 'u-1', access: 'access-1', refresh: 'refresh-1' });
  const configHits = [];
  const chatCalls = [];
  const messageCalls = [];
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname === '/v3/config') {
      configHits.push(String(url));
      return jsonResponse({
        code: 0,
        data: {
          agents: [{ name: 'cli', models: ['glm-5.3', 'deepseek-v4.1-flash', 'claude-opus-5.5'] }],
          models: [
            { id: 'glm-5.3', name: 'GLM-5.3', maxInputTokens: 1000000, credits: 'x0.34' },
            { id: 'deepseek-v4.1-flash', name: 'Deepseek-V4.1-Flash', maxInputTokens: 1000000, credits: 'x0.00' },
            { id: 'claude-opus-5.5', name: 'Claude Opus 5.5', maxInputTokens: 200000, credits: 'x1.00' }
          ]
        }
      });
    }
    if (u.pathname === '/v2/chat/completions') {
      chatCalls.push(JSON.parse(String(init?.body || '{}')));
      return sseResponse([
        'data: {"id":"c1","object":"chat.completion.chunk","model":"x","choices":[{"index":0,"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
        'data: [DONE]\n\n'
      ]);
    }
    if (u.pathname === '/v1/messages') {
      messageCalls.push(JSON.parse(String(init?.body || '{}')));
      return sseResponse([
        'event: message_start\ndata: {"type":"message_start","message":{"id":"m1","usage":{"input_tokens":1,"output_tokens":0}}}\n\n',
        'event: message_stop\ndata: {"type":"message_stop"}\n\n'
      ]);
    }
    return jsonResponse({ code: 0, data: {} });
  };
  const started = await gateway.start(0, '127.0.0.1', { fetchImpl, log: () => {} });
  try {
    const base = `http://127.0.0.1:${started.port}`;
    const models = await httpJson(`${base}/v1/models`);
    assert.equal(models.status, 200);
    assert.deepEqual(models.json.data.map((item) => item.id), ['deepseek-v4.1-flash']);
    assert.equal(configHits.length, 1);
    assert.ok(configHits[0].startsWith('https://copilot.tencent.com/v3/config'));

    const disabledChat = await httpJson(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] })
    });
    assert.equal(disabledChat.status, 404);
    assert.equal(disabledChat.json.error.code, 'model_not_found');
    assert.ok(disabledChat.json.error.message.includes('停用'));

    const disabledMessages = await httpJson(`${base}/v1/messages`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'claude-opus-5.5', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] })
    });
    assert.equal(disabledMessages.status, 404);
    assert.equal(disabledMessages.json.type, 'error');
    assert.equal(disabledMessages.json.error.type, 'not_found_error');
    assert.equal(chatCalls.length, 0);
    assert.equal(messageCalls.length, 0);

    const enabledChat = await httpJson(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'deepseek-v4.1-flash', messages: [{ role: 'user', content: 'hi' }] })
    });
    assert.equal(enabledChat.status, 200);
    assert.equal(chatCalls.length, 1);

    const noRegion = await httpJson(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'global:glm-5.3', messages: [{ role: 'user', content: 'hi' }] })
    });
    assert.equal(noRegion.status, 503);
    assert.equal(noRegion.json.error.code, 'region_unavailable');
  } finally {
    await gateway.stop();
  }
});

test('quota：用量缓存为空（10084 cache is empty）显示提示而非报错', async () => {
  resetM5Env('quota-cache-empty');
  const now = Date.parse('2026-12-26T04:00:00Z');
  const account = {
    uid: 'u-empty',
    region: 'global',
    access: 'access-1',
    refresh: 'refresh-1',
    expiresAt: now + 3600_000,
    domain: 'www.workbuddy.ai'
  };
  const fetchEmpty = async (url) => {
    const u = new URL(String(url));
    if (u.pathname.endsWith('/get-user-resource-summary')) {
      return jsonResponse({
        code: 10084,
        msg: 'QuerySummary GetUsageCache failed: 9999:cache is empty, key: measure:usage:u-empty, userID:u-empty'
      });
    }
    return jsonResponse({ code: 0, data: {} });
  };
  const result = await quota.fetchQuota(account, { fetchImpl: fetchEmpty, now });
  assert.equal(result.error, undefined);
  assert.equal(result.signIn, 'kept');
  assert.ok(result.notice.includes('缓存'));
  assert.deepEqual(result.windows, []);

  const failing = await quota.fetchQuota(account, {
    fetchImpl: async () => jsonResponse({ code: 10084, msg: 'QuerySummary other failure' }),
    now
  });
  assert.ok(failing.error);
});

test('instance：/health 探测与同数据目录旧进程接管（不同目录不碰）', async () => {
  const listen = (handler) =>
    new Promise((resolve) => {
      const server = http.createServer(handler);
      server.listen(0, '127.0.0.1', () => resolve(server));
    });
  const portOf = (server) => server.address().port;

  const ours = await listen((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, service: 'workbuddy-gateway', version: '9.9.9' }));
  });
  const other = await listen((_req, res) => {
    res.setHeader('content-type', 'application/json');
    res.end(JSON.stringify({ ok: true, service: 'something-else' }));
  });
  try {
    const health = await instance.probeGatewayHealth(portOf(ours));
    assert.equal(health.version, '9.9.9');
    assert.equal(await instance.probeGatewayHealth(portOf(other)), null);
    assert.equal(await instance.probeGatewayHealth(1), null);
  } finally {
    ours.close();
    other.close();
  }

  const childScript = [
    "const http = require('node:http');",
    "const port = Number(process.argv[1]);",
    "const s = http.createServer((q, r) => { r.setHeader('content-type', 'application/json'); r.end(JSON.stringify({ ok: true, service: 'workbuddy-gateway', version: '9.9.9', port, pid: process.pid })); });",
    "s.listen(port, '127.0.0.1', () => console.log('ready'));"
  ].join(' ');
  const spawnFake = async (dataDir, pluginId) => {
    const probe = await new Promise((resolve) => {
      const s = http.createServer();
      s.listen(0, '127.0.0.1', () => {
        const port = s.address().port;
        s.close(() => resolve(port));
      });
    });
    const child = spawn(process.execPath, ['-e', childScript, String(probe)], {
      env: { ...process.env, AICODE_DATA_DIR: dataDir, AICODE_PLUGIN_ID: pluginId },
      stdio: ['ignore', 'pipe', 'ignore']
    });
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('假实例未就绪')), 5000);
      child.stdout.setEncoding('utf8');
      child.stdout.on('data', (chunk) => {
        if (chunk.includes('ready')) {
          clearTimeout(timer);
          resolve();
        }
      });
      child.once('exit', () => reject(new Error('假实例提前退出')));
    });
    return { child, port: probe };
  };
  const exited = (child) =>
    new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) return resolve(true);
      child.once('exit', () => resolve(true));
      setTimeout(() => resolve(false), 4000);
    });
  const running = (child) => child.exitCode === null && child.signalCode === null;

  const dirA = path.join(tmpDir, 'instance-a');
  const dirB = path.join(tmpDir, 'instance-b');
  mkdirSync(dirA, { recursive: true });
  mkdirSync(dirB, { recursive: true });
  const same = await spawnFake(dirA, 'dev-test.plugin');
  const alien = await spawnFake(dirB, 'dev-test.plugin');
  try {
    const foreign = await instance.takeOverOccupiedPort({ port: alien.port, dataDir: dirA, pluginId: 'dev-test.plugin' });
    assert.equal(foreign.status, 'other-instance');
    assert.equal(running(alien.child), true, '不同数据目录的实例不应被结束');

    const taken = await instance.takeOverOccupiedPort({ port: same.port, dataDir: dirA, pluginId: 'dev-test.plugin' });
    assert.equal(taken.status, 'taken-over');
    assert.deepEqual(taken.pids, [same.child.pid]);
    assert.equal(await exited(same.child), true, '同数据目录旧进程应被结束');

    const none = await instance.takeOverOccupiedPort({ port: alien.port, dataDir: dirA, pluginId: 'another.plugin' });
    assert.equal(none.status, 'other-instance');
  } finally {
    for (const item of [same, alien]) {
      if (item.child.exitCode === null && item.child.signalCode === null) item.child.kill('SIGKILL');
    }
  }
});

test('instance：findSiblingProcesses 不包含自己的祖先进程（proot 包装器同环境变量）', async () => {
  const dir = path.join(tmpDir, 'instance-ancestor');
  mkdirSync(dir, { recursive: true });
  const innerScript = [
    "const { instance } = await import(process.env.HARNESS_BUNDLE);",
    "console.log(JSON.stringify({ self: process.pid, ppid: process.ppid, sibs: instance.findSiblingProcesses(process.env.AICODE_DATA_DIR, process.env.AICODE_PLUGIN_ID) }));"
  ].join(' ');
  const wrapperScript = [
    "const { spawn } = require('node:child_process');",
    "const child = spawn(process.execPath, ['--input-type=module', '-e', process.env.INNER_SCRIPT], { env: process.env, stdio: 'inherit' });",
    "child.on('exit', (code) => process.exit(code ?? 0));"
  ].join(' ');
  const output = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['-e', wrapperScript], {
      env: {
        ...process.env,
        AICODE_PLUGIN_ID: 'dev-test.plugin',
        AICODE_DATA_DIR: dir,
        HARNESS_BUNDLE: pathToFileURL(bundle).href,
        INNER_SCRIPT: innerScript
      },
      stdio: ['ignore', 'pipe', 'pipe']
    });
    let out = '';
    let err = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', (chunk) => (out += chunk));
    child.stderr.on('data', (chunk) => (err += chunk));
    const timer = setTimeout(() => reject(new Error('祖先排除测试超时')), 8000);
    child.on('exit', () => {
      clearTimeout(timer);
      if (!out.trim()) return reject(new Error(`无输出: ${err.slice(0, 300)}`));
      try {
        resolve(JSON.parse(out.trim().split('\n').pop()));
      } catch (error) {
        reject(new Error(`输出解析失败: ${out.slice(0, 200)} ${err.slice(0, 200)}`));
      }
    });
  });
  assert.equal(output.sibs.includes(output.ppid), false, '父进程（同环境变量的包装器）不应被当作可结束的旧进程');
  assert.equal(output.sibs.includes(output.self), false);
});

test('导出：按范围打包凭证（跳过 API Key 与凭据异常账号）', async () => {
  resetTokenEnv('credential-bundle');
  store.attachMemory();
  const base = {
    enterpriseId: '',
    enterpriseName: '',
    domain: 'www.codebuddy.cn',
    tokenType: 'Bearer',
    lastLoginAt: 1000
  };
  await accounts.saveAccount({
    ...base,
    name: 'Cn',
    uid: 'u-cn',
    nickname: 'Cn',
    region: 'cn',
    kind: 'oauth',
    access: 'a-cn',
    refresh: 'r-cn',
    expiresAt: 0,
    refreshExpiresAt: 0
  });
  await accounts.saveAccount({
    ...base,
    name: 'Gl',
    uid: 'u-gl',
    nickname: 'Gl',
    region: 'global',
    domain: 'www.workbuddy.ai',
    kind: 'oauth',
    access: 'a-gl',
    refresh: 'r-gl',
    expiresAt: 0,
    refreshExpiresAt: 0
  });
  await accounts.saveAccount({
    ...base,
    name: 'Key',
    uid: 'u-key',
    nickname: '',
    region: 'cn',
    kind: 'api_key',
    access: 'ck_12345678',
    key: 'ck_12345678',
    refresh: '',
    expiresAt: 0,
    refreshExpiresAt: 0
  });
  const broken = await accounts.saveAccount({
    ...base,
    name: 'Broken',
    uid: 'u-broken',
    nickname: 'Broken',
    region: 'cn',
    kind: 'oauth',
    access: 'a-broken',
    refresh: 'r-broken',
    expiresAt: 0,
    refreshExpiresAt: 0
  });
  await store.set(broken.credentialRef, '');

  const all = await common.credentialBundleForScope('all');
  assert.equal(all.count, 2);
  assert.deepEqual(all.skipped, ['Broken']);
  const parsed = wb.parseImportText(all.text, 1700000000000);
  assert.equal(parsed.length, 2);
  assert.equal(parsed[0].kind, 'signin');
  assert.equal(parsed[0].region, 'cn');
  assert.equal(parsed[0].signIn.access, 'a-cn');
  assert.equal(parsed[1].region, 'global');
  assert.equal(parsed[1].signIn.refresh, 'r-gl');

  const cnOnly = await common.credentialBundleForScope('cn');
  assert.equal(cnOnly.count, 1);
  assert.deepEqual(cnOnly.skipped, ['Broken']);
  const glOnly = await common.credentialBundleForScope('global');
  assert.equal(glOnly.count, 1);
  assert.deepEqual(glOnly.skipped, []);
});

test('导入：区域自动识别（导出数组回灌、混合区域、无区域报错、多块文本）', async () => {
  const now = 1700000000000;
  const calls = [];
  const fetchImpl = async (url, init) => {
    const parsed = new URL(String(url));
    const headers = new Headers(init?.headers);
    calls.push({ url: String(url), host: parsed.host });
    if (parsed.pathname.endsWith('/v2/plugin/auth/token/refresh')) {
      return jsonResponse({
        code: 0,
        data: {
          accessToken: 'a2-' + headers.get('x-refresh-token'),
          refreshToken: 'r2-' + headers.get('x-refresh-token'),
          expiresIn: 3600
        }
      });
    }
    return jsonResponse({ code: 0, data: {} });
  };
  const cnExport = JSON.stringify({
    type: 'oauth',
    region: 'cn',
    uid: 'u-1',
    nickname: 'Ann',
    domain: 'www.codebuddy.cn',
    access: 'a-1',
    refresh: 'r-1',
    expiresAt: now + 3600 * 1000,
    tokenType: 'Bearer'
  });
  const glExport = JSON.stringify({
    type: 'oauth',
    region: 'global',
    uid: 'u-2',
    nickname: 'Gina',
    domain: 'www.workbuddy.ai',
    access: 'a-2',
    refresh: 'r-2',
    expiresAt: now + 3600 * 1000,
    tokenType: 'Bearer'
  });
  const results = await wb.importSignIns('all', [`[${cnExport},\n${glExport}]`], { fetchImpl, now });
  assert.equal(results.length, 2);
  assert.equal(results[0].type, 'success');
  assert.equal(results[0].account.region, 'cn');
  assert.equal(results[1].type, 'success');
  assert.equal(results[1].account.region, 'global');
  assert.ok(calls.some((call) => call.host === 'copilot.tencent.com'));
  assert.ok(calls.some((call) => call.host === 'www.workbuddy.ai'));

  const domainOnly = JSON.stringify({ access: 'a-3', refresh: 'r-3', uid: 'u-3', domain: 'www.workbuddy.ai' });
  const [domainResult] = await wb.importSignIns('all', [domainOnly], { fetchImpl, now });
  assert.equal(domainResult.type, 'success');
  assert.equal(domainResult.account.region, 'global');

  const unknown = JSON.stringify({ access: 'a-4', refresh: 'r-4', uid: 'u-4' });
  const [unknownResult] = await wb.importSignIns('all', [unknown], { fetchImpl, now });
  assert.equal(unknownResult.type, 'failed');
  assert.ok(unknownResult.error.includes('无法判断区域'));

  const parsedBlocks = wb.parseImportText(`${cnExport}\n\n${glExport}`, now);
  assert.equal(parsedBlocks.filter((item) => item.kind === 'signin').length, 2);
  const dashBlocks = wb.parseImportText(`${cnExport}\n---\n${glExport}`, now);
  assert.equal(dashBlocks.filter((item) => item.kind === 'signin').length, 2);
});

test('导入：去重（同批重复只刷新一次、刷新后同身份合并）与新增/更新区分', async () => {
  resetTokenEnv('import-dedupe');
  store.attachMemory();
  const now = 1700000000000;
  let refreshCount = 0;
  const fetchImpl = async (url, init) => {
    const parsed = new URL(String(url));
    const headers = new Headers(init?.headers);
    if (parsed.pathname.endsWith('/v2/plugin/auth/token/refresh')) {
      refreshCount++;
      return jsonResponse({
        code: 0,
        data: {
          accessToken: 'a2-' + headers.get('x-refresh-token'),
          refreshToken: 'r2-' + headers.get('x-refresh-token'),
          expiresIn: 3600
        }
      });
    }
    if (parsed.pathname.endsWith('/v2/plugin/accounts')) {
      return jsonResponse({
        code: 0,
        data: { accounts: [{ uid: 'u-9', nickname: 'Bob', type: 'personal', lastLogin: true }] }
      });
    }
    return jsonResponse({ code: 0, data: {} });
  };
  const exported = JSON.stringify({
    type: 'oauth',
    region: 'cn',
    uid: 'u-1',
    nickname: 'Ann',
    domain: 'www.codebuddy.cn',
    access: 'a-1',
    refresh: 'r-1',
    expiresAt: now + 3600 * 1000,
    tokenType: 'Bearer'
  });

  const first = await common.importCredentialTexts([`${exported}\n\n${exported}`], 'all', { fetchImpl, now });
  assert.equal(first.ok, true);
  assert.equal(first.results.length, 1);
  assert.equal(first.results[0].updated, false);
  assert.equal(first.results[0].name, 'Ann');
  assert.equal(refreshCount, 1);

  const second = await common.importCredentialTexts([exported], 'all', { fetchImpl, now });
  assert.equal(second.results.length, 1);
  assert.equal(second.results[0].updated, true);
  assert.equal(refreshCount, 2);
  const savedList = await accounts.listAccounts();
  assert.equal(savedList.length, 1);
  assert.equal(savedList[0].access, 'a2-r-1');

  const kvA = 'access: a-x\nrefresh: r-x\ndomain: www.codebuddy.cn';
  const kvB = 'access: a-y\nrefresh: r-y\ndomain: www.codebuddy.cn';
  refreshCount = 0;
  const merged = await wb.importSignIns('all', [kvA, kvB], { fetchImpl, now });
  assert.equal(merged.length, 1);
  assert.equal(refreshCount, 2);
  assert.equal(merged[0].type, 'success');
  assert.equal(merged[0].account.uid, 'u-9');
});

test('账号卡片折叠状态：state 持久化、公共视图合并与清理', async () => {
  resetTokenEnv('collapsed-state');
  store.attachMemory();
  const saved = await accounts.saveAccount({
    name: 'Fold',
    uid: 'u-fold',
    nickname: 'Fold',
    region: 'cn',
    domain: 'www.codebuddy.cn',
    enterpriseId: '',
    enterpriseName: '',
    kind: 'oauth',
    access: 'fold-access',
    refresh: 'fold-refresh',
    expiresAt: 0,
    refreshExpiresAt: 0,
    tokenType: 'Bearer',
    lastLoginAt: 1000
  });
  let view = (await common.publicAccounts()).find((item) => item.id === saved.credentialRef);
  assert.equal(view.collapsed, undefined);

  state.setCollapsed(saved.credentialRef, true);
  view = (await common.publicAccounts()).find((item) => item.id === saved.credentialRef);
  assert.equal(view.collapsed, true);
  const onDisk = JSON.parse(readFileSync(path.join(process.env.AICODE_DATA_DIR, 'state.json'), 'utf8'));
  assert.equal(onDisk.collapsed[saved.credentialRef], true);

  state.setCollapsed(saved.credentialRef, false);
  view = (await common.publicAccounts()).find((item) => item.id === saved.credentialRef);
  assert.equal(view.collapsed, false);

  state.clearCollapsed(saved.credentialRef);
  view = (await common.publicAccounts()).find((item) => item.id === saved.credentialRef);
  assert.equal(view.collapsed, undefined);

  writeFileSync(
    path.join(process.env.AICODE_DATA_DIR, 'state.json'),
    JSON.stringify({ version: 1, collapsed: { [saved.credentialRef]: 'yes', other: true } }),
    'utf8'
  );
  assert.deepEqual(state.readState().collapsed, { other: true });
});

test('pool：临期优先策略按最早到期排序（未知排后、平局按顺序）', () => {
  const accounts = [
    { uid: 'u-a', region: 'cn', order: 1 },
    { uid: 'u-b', region: 'cn', order: 2 },
    { uid: 'u-c', region: 'cn', order: 3 },
    { uid: 'u-d', region: 'cn', order: 4 }
  ];
  const expiries = { 'u-a': 5000, 'u-b': 3000, 'u-c': null, 'u-d': 3000 };
  const expiryPool = new pool.AccountPool(accounts, {
    strategy: 'expiry',
    maxAccountsPerRequest: 4,
    expiry: (account) => expiries[account.uid] ?? null
  });
  assert.deepEqual(
    expiryPool.candidates({ region: 'cn', model: 'm' }).map((item) => item.uid),
    ['u-b', 'u-d', 'u-a', 'u-c']
  );
});

test('quota：临期到期缓存、企业兑底与剩余归零', async () => {
  resetM5Env('quota-expiry-cache');
  const now = Date.parse('2026-12-26T04:00:00Z');
  let summaryData = {
    code: 0,
    data: {
      IsPaidUser: true,
      SubscriptionPackageCode: 'TCACA_code_002_AkiJS3ZHF5',
      CreditGroups: [
        { Kind: 'plan_base', CycleTotalCapacity: '1000', CycleUsedCapacity: '250' },
        { Kind: 'addon', CycleTotalCapacity: '100', CycleUsedCapacity: '10' }
      ],
      Packages: [
        { PackageCode: 'TCACA_code_002_AkiJS3ZHF5', CycleTotalCapacity: '1000', CycleUsedCapacity: '250' },
        { PackageCode: 'TCACA_code_009_0XmEQc2xOf', CycleTotalCapacity: '100', CycleUsedCapacity: '10' }
      ]
    }
  };
  const paidAccounts = [
    {
      PackageCode: 'TCACA_code_002_AkiJS3ZHF5',
      CycleCapacityRemainPrecise: '750',
      CycleEndTime: '2026-12-31 23:59:59',
      CapacityType: '1',
      Status: 0
    },
    { PackageCode: 'TCACA_code_009_0XmEQc2xOf', CycleCapacityRemainPrecise: '90', DeductionEndTime: now + 2 * 3600_000, Status: 0 },
    { PackageCode: 'TCACA_code_009_0XmEQc2xOf', CycleCapacityRemainPrecise: '0', DeductionEndTime: now + 30 * 60_000, Status: 0 }
  ];
  const freeAccounts = [
    {
      PackageCode: 'TCACA_code_001_PqouKr6QWV',
      CapacityType: '4',
      CycleCapacityRemainPrecise: '500',
      DeductionEndTime: now + 600_000,
      SlicePeriodUsageDetails: [{ SlicePeriodCapacitySizePrecise: '500', SlicePeriodCapacityRemainPrecise: '500' }]
    }
  ];
  const fetchImpl = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === '/billing/meter/get-user-resource-summary') return jsonResponse(summaryData);
    if (u.pathname === '/billing/meter/get-user-resource-paid-packages') {
      return jsonResponse({ code: 0, data: { Accounts: paidAccounts, TotalCount: paidAccounts.length } });
    }
    if (u.pathname === '/billing/meter/get-user-resource-free-packages') {
      return jsonResponse({ code: 0, data: { Accounts: freeAccounts, TotalCount: freeAccounts.length } });
    }
    return jsonResponse({ code: 0, data: {} });
  };
  const account = { region: 'cn', uid: 'u-x', domain: '', kind: 'oauth', access: 'access-x', refresh: 'refresh-x', expiresAt: now + 3600_000 };
  await quota.fetchQuota(account, { fetchImpl, now });
  const key = tokens.tokenAccountKey(account);
  assert.equal(quota.cachedCreditExpiry(key), now + 2 * 3600_000);
  assert.equal(quota.cachedCreditRemaining(key), 840);
  assert.equal(quota.cachedCreditExpiry('missing-key'), null);

  summaryData = {
    code: 0,
    data: {
      ...summaryData.data,
      CreditGroups: [
        { Kind: 'plan_base', CycleTotalCapacity: '1000', CycleUsedCapacity: '1000' },
        { Kind: 'addon', CycleTotalCapacity: '100', CycleUsedCapacity: '100' }
      ]
    }
  };
  await quota.fetchQuota(account, { fetchImpl, now: now + 1000, refresh: true });
  assert.equal(quota.cachedCreditRemaining(key), null);

  const ent = { region: 'cn', uid: 'u-ent', enterpriseId: 'ent-1', domain: '', kind: 'oauth', access: 'access-e', refresh: 'r-e', expiresAt: now + 3600_000 };
  const entFetch = async (url) => {
    const u = new URL(String(url));
    if (u.pathname === '/billing/meter/get-user-resource-summary') return jsonResponse({ code: 0, data: { Packages: [] } });
    if (u.pathname === '/billing/meter/get-enterprise-user-usage') {
      return jsonResponse({
        code: 0,
        data: { limitNum: '500', credit: '100', cycleStartTime: '2026-12-01 00:00:00', cycleResetTime: '2027-01-01 00:00:00' }
      });
    }
    return jsonResponse({ code: 0, data: {} });
  };
  await quota.fetchQuota(ent, { fetchImpl: entFetch, now });
  assert.equal(quota.cachedCreditRemaining(tokens.tokenAccountKey(ent)), 400);
});

test('quota：按需刷新节流、单飞与取消', async () => {
  resetM5Env('quota-throttle');
  const now = 1700000000000;
  let calls = 0;
  const fetchImpl = async (url) => {
    calls++;
    const u = new URL(String(url));
    if (u.pathname === '/billing/meter/get-user-resource-summary') return jsonResponse({ code: 0, data: { Packages: [] } });
    return jsonResponse({ code: 0, data: {} });
  };
  const account = { region: 'cn', uid: 'u-t', domain: '', kind: 'oauth', access: 'a-t', refresh: 'r-t', expiresAt: now + 3600_000 };
  const deps = { fetchImpl, now: () => now };
  quota.resetQuotaCache();

  quota.refreshQuotaIfStale(account, deps, { now });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(calls >= 1);
  const firstCalls = calls;

  quota.refreshQuotaIfStale(account, deps, { now: now + 60_000 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(calls, firstCalls);

  quota.refreshQuotaIfStale(account, deps, { now: now + 11 * 60_000 });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.ok(calls > firstCalls);

  quota.resetQuotaCache();
  calls = 0;
  let releaseHold;
  const hold = new Promise((resolve) => {
    releaseHold = resolve;
  });
  let holdCalls = 0;
  let seenSignal = null;
  const holdFetch = async (url, init) => {
    holdCalls++;
    seenSignal = init?.signal ?? null;
    await hold;
    const u = new URL(String(url));
    if (u.pathname === '/billing/meter/get-user-resource-summary') return jsonResponse({ code: 0, data: { Packages: [] } });
    return jsonResponse({ code: 0, data: {} });
  };
  const holdDeps = { fetchImpl: holdFetch, now: () => now };
  quota.refreshQuotaIfStale(account, holdDeps, { now });
  quota.refreshQuotaIfStale(account, holdDeps, { now });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(holdCalls, 1);
  assert.ok(seenSignal);
  assert.equal(seenSignal.aborted, false);
  quota.cancelBackgroundRefresh();
  assert.equal(seenSignal.aborted, true);
  releaseHold();
  await new Promise((resolve) => setTimeout(resolve, 20));
});

test('gateway：14018 额度耗尽换号并冷却账号', async () => {
  await resetGatewayEnv('gateway-exhausted');
  await saveGatewayAccount({ uid: 'u-a', name: 'A', access: 'access-a', refresh: 'refresh-a' });
  await saveGatewayAccount({ uid: 'u-b', name: 'B', access: 'access-b', refresh: 'refresh-b' });
  const attempts = [];
  const success = () =>
    sseResponse([
      'data: {"id":"c1","object":"chat.completion.chunk","model":"x","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n',
      'data: {"id":"c1","object":"chat.completion.chunk","model":"x","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n',
      'data: [DONE]\n\n'
    ]);
  const fetchImpl = async (url, init) => {
    const auth = new Headers(init?.headers).get('authorization') || '';
    attempts.push(auth);
    if (auth === 'Bearer access-a') {
      return jsonResponse({ code: 14018, msg: 'Credits exhausted' }, 429);
    }
    return success();
  };
  const started = await gateway.start(0, '127.0.0.1', { fetchImpl, log: () => {} });
  try {
    const base = `http://127.0.0.1:${started.port}`;
    let requestSeq = 0;
    const chat = () =>
      httpJson(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          model: 'glm-5.3',
          user: `req-${++requestSeq}`,
          messages: [{ role: 'user', content: 'hi' }]
        })
      });
    const first = await chat();
    assert.equal(first.status, 200);
    assert.deepEqual(attempts, ['Bearer access-a', 'Bearer access-b']);
    attempts.length = 0;
    const second = await chat();
    assert.equal(second.status, 200);
    assert.deepEqual(attempts, ['Bearer access-b']);
  } finally {
    await gateway.stop();
  }
});

test('gateway：临期优先按缓存的到期时间选号', async () => {
  await resetGatewayEnv('gateway-expiry-order', { strategy: 'expiry' });
  await saveGatewayAccount({ uid: 'u-a', name: 'A', access: 'access-a', refresh: 'refresh-a' });
  await saveGatewayAccount({ uid: 'u-b', name: 'B', access: 'access-b', refresh: 'refresh-b' });
  const now = Date.now();
  const billingFetch = async (url, init) => {
    const auth = new Headers(init?.headers).get('authorization') || '';
    const u = new URL(String(url));
    const end = auth.includes('access-b') ? now + 3600_000 : now + 6 * 3600_000;
    if (u.pathname === '/billing/meter/get-user-resource-summary') {
      return jsonResponse({
        code: 0,
        data: {
          IsPaidUser: true,
          SubscriptionPackageCode: 'TCACA_code_002_AkiJS3ZHF5',
          CreditGroups: [{ Kind: 'plan_base', CycleTotalCapacity: '1000', CycleUsedCapacity: '100' }],
          Packages: [{ PackageCode: 'TCACA_code_002_AkiJS3ZHF5', CycleTotalCapacity: '1000', CycleUsedCapacity: '100' }]
        }
      });
    }
    if (u.pathname === '/billing/meter/get-user-resource-paid-packages') {
      return jsonResponse({
        code: 0,
        data: {
          Accounts: [
            {
              PackageCode: 'TCACA_code_002_AkiJS3ZHF5',
              CycleCapacityRemainPrecise: '900',
              DeductionEndTime: end,
              CapacityType: '1',
              Status: 0
            }
          ],
          TotalCount: 1
        }
      });
    }
    if (u.pathname === '/billing/meter/get-user-resource-free-packages') {
      return jsonResponse({ code: 0, data: { Accounts: [], TotalCount: 0 } });
    }
    return jsonResponse({ code: 0, data: {} });
  };
  for (const account of await accounts.listAccounts()) {
    await quota.fetchQuota(account, { fetchImpl: billingFetch, now });
  }
  assert.ok(quota.cachedCreditExpiry(tokens.tokenAccountKey({ region: 'cn', uid: 'u-b', enterpriseId: '' })) < quota.cachedCreditExpiry(tokens.tokenAccountKey({ region: 'cn', uid: 'u-a', enterpriseId: '' })));
  const attempts = [];
  const fetchImpl = async (url, init) => {
    const auth = new Headers(init?.headers).get('authorization') || '';
    attempts.push(auth);
    return sseResponse([
      'data: {"id":"c1","object":"chat.completion.chunk","model":"x","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n',
      'data: {"id":"c1","object":"chat.completion.chunk","model":"x","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n',
      'data: [DONE]\n\n'
    ]);
  };
  const started = await gateway.start(0, '127.0.0.1', { fetchImpl, log: () => {} });
  try {
    const base = `http://127.0.0.1:${started.port}`;
    const res = await httpJson(`${base}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'glm-5.3', messages: [{ role: 'user', content: 'hi' }] })
    });
    assert.equal(res.status, 200);
    assert.deepEqual(attempts, ['Bearer access-b']);
  } finally {
    await gateway.stop();
  }
});

test('错误码归一：11166 模型下线解析与提示', () => {
  const body = JSON.stringify({
    code: 11166,
    msg: 'model [gemini-4-hydrogen] is offline since 2026-12-03 (replacement: gemini-3.5-flash)'
  });
  const info = wb.classifyWorkbuddyError(400, body);
  assert.equal(info.kind, 'offline');
  assert.deepEqual(info.offline, { id: 'gemini-4-hydrogen', since: '2026-12-03', replacement: 'gemini-3.5-flash' });
  assert.ok(info.message.includes('gemini-3.5-flash'));
  assert.ok(info.message.includes('2026-12-03'));

  const nested = JSON.stringify({ error: { data: { code: 11166, msg: 'model [old-model] is offline since 2026-11-01' } } });
  const nestedInfo = wb.classifyWorkbuddyError(400, nested, undefined, 'req-model');
  assert.equal(nestedInfo.kind, 'offline');
  assert.equal(nestedInfo.offline.id, 'old-model');
  assert.equal(nestedInfo.offline.replacement, '');

  const codeOnly = JSON.stringify({ code: 11166, msg: 'offline' });
  const codeInfo = wb.classifyWorkbuddyError(400, codeOnly, undefined, 'req-model');
  assert.equal(codeInfo.kind, 'offline');
  assert.equal(codeInfo.offline.id, 'req-model');

  const prefixed = JSON.stringify({ error: '11166: quota' });
  const prefixedInfo = wb.classifyWorkbuddyError(400, prefixed, undefined, 'req-model');
  assert.equal(prefixedInfo.kind, 'offline');
  assert.equal(prefixedInfo.offline.id, 'req-model');

  const namingOnly = JSON.stringify({ error: { message: 'model [old-model] is offline' } });
  const namingInfo = wb.classifyWorkbuddyError(400, namingOnly);
  assert.equal(namingInfo.kind, 'offline');
  assert.equal(namingInfo.offline.id, 'old-model');
  assert.equal(namingInfo.offline.since, '');

  assert.equal(wb.classifyWorkbuddyError(400, JSON.stringify({ code: 111660, msg: 'x' })).kind, 'other');
  assert.equal(wb.classifyWorkbuddyError(400, JSON.stringify({ code: 140185, msg: 'slow down' })).kind, 'other');
});

test('catalog：11166 下线模型从目录隐藏，成功后恢复', async () => {
  catalog.resetCatalogCache();
  try {
  const now = Date.parse('2026-12-27T04:00:00Z');
  const fetchImpl = async () =>
    jsonResponse({
      code: 0,
      data: {
        agents: [{ name: 'cli', models: ['glm-5.3', 'gemini-4-hydrogen'] }],
        models: [
          { id: 'glm-5.3', name: 'GLM-5.3', maxInputTokens: 1000000 },
          { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', maxInputTokens: 1000000 }
        ]
      }
    });
  const account = { region: 'global', uid: 'u-off', kind: 'oauth', access: 'a', refresh: 'r', expiresAt: now + 3600_000 };
  const options = { accounts: [account], regions: ['global'], fetchImpl, now };
  const before = await catalog.catalogModels(options);
  assert.ok(before.some((item) => item.id === 'global:gemini-4-hydrogen'));
  assert.ok(Array.isArray(catalog.cachedLiveModels('global', account, now)));

  catalog.markModelOffline('global', 'gemini-4-hydrogen', now);
  const hidden = await catalog.catalogModels(options);
  assert.equal(hidden.some((item) => item.id === 'global:gemini-4-hydrogen'), false);
  assert.ok(hidden.some((item) => item.id === 'global:glm-5.3'));
  assert.equal(catalog.cachedLiveModels('global', account, now).some((item) => item.id === 'gemini-4-hydrogen'), false);

  catalog.clearModelOffline('global', 'gemini-4-hydrogen');
  const restored = await catalog.catalogModels(options);
  assert.ok(restored.some((item) => item.id === 'global:gemini-4-hydrogen'));
  } finally {
    catalog.resetCatalogCache();
  }
});

test('free-window：国际版窗口按实时目录是否仍免费显示', () => {
  const now = Date.parse('2026-12-26T04:00:00Z');
  const accountKey = 'global:u-g:';
  const rows = [
    { t: now - 60_000, kind: 'chat', model: 'global:deepseek-v4.1-flash', region: 'global', accountKey, status: 200, inputTokens: 1000 },
    { t: now - 30_000, kind: 'chat', model: 'global:kimi-k3.2-flash', region: 'global', accountKey, status: 200, inputTokens: 2000 }
  ];
  const both = freeWindow.freeWindowsFor({ region: 'global', accountKey, now, rows });
  assert.deepEqual(both.map((card) => card.models[0]).sort(), ['deepseek-v4.1-flash', 'kimi-k3.2-flash']);

  const deepseekPaid = freeWindow.freeWindowsFor({
    region: 'global',
    accountKey,
    now,
    rows,
    models: [
      { id: 'deepseek-v4.1-flash', free: false },
      { id: 'kimi-k3.2-flash', free: true }
    ]
  });
  assert.deepEqual(deepseekPaid.map((card) => card.models[0]), ['kimi-k3.2-flash']);

  const missing = freeWindow.freeWindowsFor({
    region: 'global',
    accountKey,
    now,
    rows,
    models: [{ id: 'kimi-k3.2-flash', free: true }]
  });
  assert.deepEqual(missing.map((card) => card.models[0]), ['kimi-k3.2-flash']);

  const aliasOnly = freeWindow.freeWindowsFor({
    region: 'global',
    accountKey,
    now,
    rows,
    models: [{ id: 'deepseek-v4.1-flash-sg', free: true }]
  });
  assert.deepEqual(aliasOnly.map((card) => card.models[0]), ['deepseek-v4.1-flash']);

  const emptyList = freeWindow.freeWindowsFor({ region: 'global', accountKey, now, rows, models: [] });
  assert.deepEqual(emptyList.map((card) => card.models[0]).sort(), ['deepseek-v4.1-flash', 'kimi-k3.2-flash']);
});

test('free-window：国际版窗口结束后最近一天内仍显示 0 卡（无重置时间）', () => {
  const now = Date.parse('2026-12-30T04:00:00Z');
  const key = 'global:me:';
  const row = (hours, accountKey, model, region = 'global') => ({
    t: now - hours * 3600_000,
    kind: 'chat',
    model,
    region,
    accountKey,
    status: 200,
    inputTokens: 9000
  });
  const rows = [
    row(25, key, 'global:deepseek-v4.1-flash'),
    row(20, key, 'global:deepseek-v4.1-flash-sg'),
    row(6, key, 'global:kimi-k3.2-flash'),
    row(6, 'global:kimi-only:', 'global:kimi-k3.2-flash'),
    row(30, 'global:gone:', 'global:deepseek-v4.1-flash'),
    row(6, 'cn:cn-user:', 'deepseek-v4.1-flash', 'cn')
  ];
  const cards = freeWindow.freeWindowsFor({ region: 'global', accountKey: key, now, rows });
  assert.deepEqual(cards.map((card) => card.models[0]), ['deepseek-v4.1-flash', 'kimi-k3.2-flash']);
  for (const card of cards) {
    assert.equal(card.used, 0);
    assert.equal(card.amount, 0);
    assert.equal(card.aside, true);
    assert.equal(card.resetsAt, undefined);
    assert.ok(card.display.startsWith('0 / '), card.display);
  }
  assert.deepEqual(cards.map((card) => card.span), [86400, 18000]);
  const kimiOnly = freeWindow.freeWindowsFor({ region: 'global', accountKey: 'global:kimi-only:', now, rows });
  assert.deepEqual(kimiOnly.map((card) => card.models[0]), ['kimi-k3.2-flash']);
  assert.equal(freeWindow.freeWindowsFor({ region: 'global', accountKey: 'global:gone:', now, rows }).length, 0);
  assert.equal(freeWindow.freeWindowsFor({ region: 'global', accountKey: 'global:never:', now, rows }).length, 0);
  assert.equal(freeWindow.freeWindowsFor({ region: 'cn', accountKey: 'cn:cn-user:', now, rows, cnFlashEstimate: false }).length, 0);
});

test('free-window：国际版估算开关（aiFlashEstimate）让免费窗口参与选号', () => {
  const now = Date.parse('2026-12-30T04:00:00Z');
  const key = 'global:u-g:';
  const row = (hoursAgo, tokens) => ({
    t: now - hoursAgo * 3600_000,
    kind: 'chat',
    model: 'global:deepseek-v4.1-flash',
    region: 'global',
    accountKey: key,
    status: 200,
    inputTokens: tokens
  });
  const full = [row(1, 50_000_000)];
  const part = [row(1, 10_000_000)];

  // 默认关：卡片仅展示（aside），不参与选号
  const off = freeWindow.freeWindowsFor({ region: 'global', accountKey: key, now, rows: full });
  assert.equal(off.length, 1);
  assert.equal(off[0].aside, true);
  assert.equal(off[0].used, 100);
  assert.equal(freeWindow.refusedUntil(full, key, 'global', 'global:deepseek-v4.1-flash', now), null);
  assert.equal(freeWindow.isRefusedFor(full, key, 'global', 'global:deepseek-v4.1-flash', now), false);

  // 开启：卡片不再 aside，改为参与选号
  const on = freeWindow.freeWindowsFor({ region: 'global', accountKey: key, now, rows: full, aiFlashEstimate: true });
  assert.equal(on.length, 1);
  assert.equal(on[0].aside, undefined);
  assert.equal(on[0].used, 100);

  // 开启且窗口用尽：按选号拒绝态过滤，返回窗口结束时间
  const until = freeWindow.refusedUntil(full, key, 'global', 'global:deepseek-v4.1-flash', now, false, true);
  assert.ok(typeof until === 'number' && until > now);
  assert.equal(until, now - 3600_000 + 24 * 3600_000);
  assert.equal(freeWindow.isRefusedFor(full, key, 'global', 'global:deepseek-v4.1-flash', now, false, true), true);

  // 开启但只用 20%：不算拒绝
  assert.equal(freeWindow.refusedUntil(part, key, 'global', 'global:deepseek-v4.1-flash', now, false, true), null);
  assert.equal(freeWindow.isRefusedFor(part, key, 'global', 'global:deepseek-v4.1-flash', now, false, true), false);
  // 不认的别名不受影响
  assert.equal(freeWindow.refusedUntil(full, key, 'global', 'global:gpt-5.5', now, false, true), null);
});

test('gateway：11166 返回下线提示并从 /v1/models 隐藏，成功后恢复', async () => {
  await resetGatewayEnv('gateway-offline-model');
  await saveGatewayAccount({ uid: 'u-a', name: 'A', access: 'access-a', refresh: 'refresh-a' });
  const config = {
    code: 0,
    data: {
      agents: [{ name: 'cli', models: ['glm-5.3', 'gemini-4-hydrogen'] }],
      models: [
        { id: 'glm-5.3', name: 'GLM-5.3', maxInputTokens: 1000000 },
        { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', maxInputTokens: 1000000 }
      ]
    }
  };
  let offline = true;
  const fetchImpl = async (url, init) => {
    const u = new URL(String(url));
    if (u.pathname === '/v3/config') return jsonResponse(config);
    if (u.pathname === '/v2/chat/completions') {
      if (offline) {
        return jsonResponse(
          { code: 11166, msg: 'model [gemini-4-hydrogen] is offline since 2026-12-03 (replacement: gemini-3.5-flash)' },
          400
        );
      }
      return sseResponse([
        'data: {"id":"c1","object":"chat.completion.chunk","model":"x","choices":[{"index":0,"delta":{"content":"ok"}}]}\n\n',
        'data: {"id":"c1","object":"chat.completion.chunk","model":"x","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":1,"completion_tokens":1}}\n\n',
        'data: [DONE]\n\n'
      ]);
    }
    return jsonResponse({ code: 0, data: {} });
  };
  const started = await gateway.start(0, '127.0.0.1', { fetchImpl, log: () => {} });
  try {
    const base = `http://127.0.0.1:${started.port}`;
    const listed = await httpJson(`${base}/v1/models`);
    assert.ok(listed.json.data.some((item) => item.id === 'gemini-4-hydrogen'));

    const chat = () =>
      httpJson(`${base}/v1/chat/completions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ model: 'gemini-4-hydrogen', messages: [{ role: 'user', content: 'hi' }] })
      });
    const failed = await chat();
    assert.equal(failed.status, 400);
    assert.ok(failed.json.error.message.includes('gemini-3.5-flash'));
    assert.ok(failed.json.error.message.includes('下线'));

    const afterOffline = await httpJson(`${base}/v1/models`);
    assert.equal(afterOffline.json.data.some((item) => item.id === 'gemini-4-hydrogen'), false);
    assert.ok(afterOffline.json.data.some((item) => item.id === 'glm-5.3'));

    offline = false;
    const ok = await chat();
    assert.equal(ok.status, 200);
    const restored = await httpJson(`${base}/v1/models`);
    assert.ok(restored.json.data.some((item) => item.id === 'gemini-4-hydrogen'));
  } finally {
    await gateway.stop();
  }
});

let passed = 0;
let failed = 0;
try {
  for (const item of tests) {
    try {
      await item.fn();
      passed++;
      console.log(`ok ${item.name}`);
    } catch (error) {
      failed++;
      console.error(`FAIL ${item.name}`);
      console.error(error instanceof Error ? error.stack || error.message : error);
    }
  }
  console.log(`harness: ${passed} passed, ${failed} failed`);
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}
if (failed > 0) process.exit(1);
