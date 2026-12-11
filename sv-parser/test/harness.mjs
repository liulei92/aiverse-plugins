/**
 * 进程协议测试：模拟宿主跑 dist/main.js，验证 handler 分发、参数校验与宿主调用降级。
 * 跑法：node test/harness.mjs
 */
import { spawn } from 'node:child_process';
import readline from 'node:readline';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PLUGIN_ID = 'liulei92.sv-parser';

class PluginProcess {
  constructor(host) {
    this.host = host;
    this.pending = new Map();
    this.seq = 0;
  }

  async start() {
    this.child = spawn(process.execPath, [path.join(ROOT, 'dist', 'main.js')], {
      cwd: ROOT,
      env: {
        ...process.env,
        AICODE_PLUGIN_ID: PLUGIN_ID,
        AICODE_PLUGIN_VERSION: '1.0.0',
        AICODE_DATA_DIR: '/tmp/svp-test-data',
        AICODE_WORKSPACE: path.posix.join(process.env.HOME || '/root', 'workspace')
      },
      stdio: ['pipe', 'pipe', 'pipe']
    });
    this.child.stderr.on('data', (chunk) => process.stderr.write(`[plugin] ${chunk}`));
    readline.createInterface({ input: this.child.stdout }).on('line', (line) => this.onLine(line));
    await new Promise((resolve) => setTimeout(resolve, 150));
    return this;
  }

  onLine(line) {
    const text = String(line).trim();
    if (!text) return;
    let message;
    try {
      message = JSON.parse(text);
    } catch {
      throw new Error(`插件输出了非 JSON 行: ${text}`);
    }
    if (typeof message.method === 'string') {
      void this.onHostCall(message);
      return;
    }
    const entry = this.pending.get(message.id);
    if (!entry) return;
    this.pending.delete(message.id);
    if (message.error) {
      const error = new Error(message.error.message);
      error.code = message.error.code;
      entry.reject(error);
    } else {
      entry.resolve(message.result);
    }
  }

  async onHostCall(message) {
    const impl = this.host[message.method];
    let response;
    try {
      const result = impl ? await impl(message.params || {}) : {};
      response = { jsonrpc: '2.0', id: message.id, result: result === undefined ? null : result };
    } catch (error) {
      response = {
        jsonrpc: '2.0',
        id: message.id,
        error: { code: error.code || 'HOST_ERROR', message: String(error.message || error) }
      };
    }
    this.child.stdin.write(`${JSON.stringify(response)}\n`);
  }

  invoke(handler, args = {}) {
    return this.invokeVia('tool.invoke', handler, args);
  }

  invokeVia(method, handler, args = {}) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.child.stdin.write(`${JSON.stringify({
        jsonrpc: '2.0',
        id,
        method,
        params: { handler, args }
      })}\n`);
    });
  }

  sendRaw(text) {
    this.child.stdin.write(`${text}\n`);
  }

  stop() {
    this.pending.clear();
    this.child.stdin.end();
    this.child.kill();
  }
}

const notFound = () => {
  const error = new Error('not found: data://config.json');
  error.code = 'NOT_FOUND';
  return error;
};

const workingHost = {
  'host.fs.read': () => notFound(),
  'host.fs.stat': () => ({ exists: true, isDir: true, size: 0 }),
  'host.fs.write': () => ({ ok: true }),
  'host.secrets.list': () => ({ keys: ['sv.credential.bilibili'] }),
  'host.secrets.set': () => ({ ok: true }),
  'host.secrets.delete': () => ({ ok: true })
};

const results = [];
async function test(name, fn) {
  try {
    await fn();
    results.push({ ok: true, name });
  } catch (error) {
    results.push({ ok: false, name, error });
  }
}

const rejectWith = async (promise, code) => {
  let caught = null;
  try {
    await promise;
  } catch (error) {
    caught = error;
  }
  assert.ok(caught, `期望抛出 ${code}，实际成功返回`);
  assert.equal(caught.code, code, `期望错误码 ${code}，实际 ${caught.code}：${caught.message}`);
};

async function main() {
  await test('清单引用的 schema、页面与 handler 都存在', () => {
    const manifest = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
    const { handlers } = require(path.join(ROOT, 'lib', 'handlers.js'));
    const tools = manifest.contributes.tools;
    assert.equal(tools.length, 4);
    for (const tool of tools) {
      assert.ok(fs.existsSync(path.join(ROOT, tool.inputSchema)), `缺少 schema: ${tool.inputSchema}`);
      assert.ok(handlers[tool.handler], `handler 未注册: ${tool.handler}`);
    }

    const entries = manifest.contributes.uiEntries;
    assert.deepEqual(entries.map((entry) => entry.slot), ['settings.environment']);
    const pages = [manifest.contributes.configPage, ...entries.map((entry) => entry.page)];
    for (const page of pages) {
      assert.ok(fs.existsSync(path.join(ROOT, page)), `缺少页面: ${page}`);
      const html = fs.readFileSync(path.join(ROOT, page), 'utf8');
      assert.ok(!/src="https?:\/\//.test(html), `页面不应引远程脚本: ${page}`);
    }

    for (const skill of manifest.contributes.skills || []) {
      assert.ok(skill.file.endsWith('.md'), `技能文件后缀必须是 .md: ${skill.file}`);
      assert.ok(fs.existsSync(path.join(ROOT, skill.file)), `缺少技能文件: ${skill.file}`);
    }
  });

  await test('svp_status 返回平台、凭据与下载目录', async () => {
    const plugin = await new PluginProcess(workingHost).start();
    try {
      const status = await plugin.invoke('tools.svp_status');
      assert.equal(status.mode, 'local');
      assert.equal(status.plugin.id, PLUGIN_ID);
      assert.equal(status.platforms.length, 5);
      const byId = Object.fromEntries(status.platforms.map((p) => [p.id, p.credential]));
      assert.deepEqual(byId, {
        douyin: 'missing', douyin_home: 'missing', xiaohongshu: 'missing',
        bilibili: 'configured', weibo: 'missing'
      });
      assert.equal(status.download.dir, 'download');
      assert.equal(status.download.exists, true);
      assert.equal(status.jobs.total, 0);
    } finally {
      plugin.stop();
    }
  });

  await test('页面 ui.status 与工具走同一业务函数', async () => {
    const plugin = await new PluginProcess(workingHost).start();
    try {
      const viaTool = await plugin.invoke('tools.svp_status');
      const viaPage = await plugin.invokeVia('ui.invoke', 'ui.status', {});
      assert.deepEqual(viaPage, viaTool);
    } finally {
      plugin.stop();
    }
  });

  await test('宿主 secrets 不可用时 status 仍返回，凭据全为 missing', async () => {
    const brokenHost = {
      ...workingHost,
      'host.secrets.list': () => {
        const error = new Error('plugin inactive');
        error.code = 'PLUGIN_INACTIVE';
        throw error;
      }
    };
    const plugin = await new PluginProcess(brokenHost).start();
    try {
      const status = await plugin.invoke('tools.svp_status');
      assert.deepEqual(status.platforms.map((p) => p.credential), ['missing', 'missing', 'missing', 'missing', 'missing']);
    } finally {
      plugin.stop();
    }
  });

  await test('未知 handler 返回 HANDLER_NOT_FOUND', async () => {
    const plugin = await new PluginProcess(workingHost).start();
    try {
      await rejectWith(plugin.invoke('tools.nope'), 'HANDLER_NOT_FOUND');
    } finally {
      plugin.stop();
    }
  });

  await test('svp_download 缺 resourceId 返回 PARAM_INVALID', async () => {
    const plugin = await new PluginProcess(workingHost).start();
    try {
      await rejectWith(plugin.invoke('tools.svp_download', {}), 'PARAM_INVALID');
      await rejectWith(plugin.invoke('tools.svp_download', { resourceId: '  ' }), 'PARAM_INVALID');
    } finally {
      plugin.stop();
    }
  });

  await test('svp_parse 参数与平台分支（不触网）', async () => {
    const plugin = await new PluginProcess(workingHost).start();
    try {
      await rejectWith(plugin.invoke('tools.svp_parse', { link: 'https://example.com/a' }), 'LINK_UNSUPPORTED');
      await rejectWith(plugin.invoke('tools.svp_parse', { link: '没有链接的一段话' }), 'LINK_UNSUPPORTED');
      // 链接是 B 站却强制抖音：必须在发请求前就拒掉
      await rejectWith(
        plugin.invoke('tools.svp_parse', { link: 'https://www.bilibili.com/video/BV1GJ411x7h7', platform: 'douyin' }),
        'LINK_UNSUPPORTED'
      );
      await rejectWith(plugin.invoke('tools.svp_parse', { link: 'x', platform: 'kuaishou' }), 'PARAM_INVALID');
      await rejectWith(plugin.invoke('tools.svp_parse', { link: 'x', page: 0 }), 'PARAM_INVALID');
    } finally {
      plugin.stop();
    }
  });

  await test('页面通道：ui.jobs / ui.cancel / ui.parse 的分支', async () => {
    const plugin = await new PluginProcess(workingHost).start();
    try {
      const list = await plugin.invokeVia('ui.invoke', 'ui.jobs', {});
      assert.deepEqual(list, { jobs: [] });
      await rejectWith(plugin.invokeVia('ui.invoke', 'ui.cancel', { jobId: 'dl_nope' }), 'JOB_NOT_FOUND');
      await rejectWith(plugin.invokeVia('ui.invoke', 'ui.parse', {}), 'PARAM_INVALID');
    } finally {
      plugin.stop();
    }
  });

  await test('设置与凭据通道的分支', async () => {
    const plugin = await new PluginProcess(workingHost).start();
    try {
      const saved = await plugin.invokeVia('ui.invoke', 'ui.saveSettings', { concurrency: 5, tip: false });
      assert.equal(saved.settings.concurrency, 5);
      assert.equal(saved.settings.tip, false);
      assert.equal(saved.settings.quality, 'highest', '未传的字段保持默认');

      await rejectWith(plugin.invokeVia('ui.invoke', 'ui.saveSettings', { tip: 'yes' }), 'PARAM_INVALID');
      await rejectWith(plugin.invokeVia('ui.invoke', 'ui.saveSettings', { quality: '4k' }), 'PARAM_INVALID');
      await rejectWith(plugin.invokeVia('ui.invoke', 'ui.saveSettings', { concurrency: 9 }), 'PARAM_INVALID');

      const set = await plugin.invokeVia('ui.invoke', 'ui.setCredential', { platform: 'bilibili', value: 'sess' });
      assert.deepEqual(set, { platform: 'bilibili', credential: 'configured' });
      const cleared = await plugin.invokeVia('ui.invoke', 'ui.clearCredential', { platform: 'douyin' });
      assert.deepEqual(cleared, { platform: 'douyin', credential: 'missing' });
      await rejectWith(plugin.invokeVia('ui.invoke', 'ui.setCredential', { platform: 'kuaishou', value: 'x' }), 'PARAM_INVALID');
    } finally {
      plugin.stop();
    }
  });

  await test('抖音登录：整串 Cookie 存进密钥库', async () => {
    const saved = [];
    const loginParams = [];
    const host = {
      ...workingHost,
      'host.webview.login': (params) => { loginParams.push(params); return { cookies: { ttwid: '1', msToken: '2' } }; },
      'host.secrets.set': (params) => { saved.push(params); return { ok: true }; }
    };
    const plugin = await new PluginProcess(host).start();
    try {
      const result = await plugin.invokeVia('ui.invoke', 'ui.loginDouyin', {});
      assert.deepEqual(result, {
        platform: 'douyin_home', credential: 'configured', cookies: 2,
        loginUrl: 'https://live.douyin.com/'
      });
      assert.equal(saved.length, 1);
      assert.equal(saved[0].key, 'sv.credential.douyin_home');
      assert.equal(saved[0].value, 'ttwid=1; msToken=2', '整串 Cookie 原样拼存，只存单个键会失效');
      // 登录页超时必须小于宿主给页面动作的 120s，否则用户登录完了页面那边已经报错。
      assert.equal(loginParams[0].timeoutMs, 100000);
    } finally {
      plugin.stop();
    }
  });

  await test('抖音登录取消与空 Cookie 的分支', async () => {
    const cancelHost = {
      ...workingHost,
      'host.webview.login': () => {
        const error = new Error('用户取消');
        error.code = 'CANCELLED';
        throw error;
      }
    };
    const plugin = await new PluginProcess(cancelHost).start();
    try {
      await rejectWith(plugin.invokeVia('ui.invoke', 'ui.loginDouyin', {}), 'CANCELLED');
    } finally {
      plugin.stop();
    }

    const emptyHost = { ...workingHost, 'host.webview.login': () => ({ cookies: {} }) };
    const plugin2 = await new PluginProcess(emptyHost).start();
    try {
      await rejectWith(plugin2.invokeVia('ui.invoke', 'ui.loginDouyin', {}), 'NEED_CREDENTIAL');
    } finally {
      plugin2.stop();
    }
  });

  await test('登录地址可配置，域名不合法直接拒', async () => {
    const asked = [];
    const host = {
      ...workingHost,
      'host.fs.read': () => ({ content: JSON.stringify({ douyinLoginUrl: 'https://sso.douyin.com/login/' }) }),
      'host.webview.login': (params) => { asked.push(params.loginUrl); return { cookies: { ttwid: '1' } }; },
      'host.secrets.set': () => ({ ok: true })
    };
    const plugin = await new PluginProcess(host).start();
    try {
      const saved = await plugin.invokeVia('ui.invoke', 'ui.saveSettings', { douyinLoginUrl: 'https://www.douyin.com/user/self' });
      assert.equal(saved.settings.douyinLoginUrl, 'https://www.douyin.com/user/self');

      const result = await plugin.invokeVia('ui.invoke', 'ui.loginDouyin', {});
      assert.equal(result.loginUrl, 'https://sso.douyin.com/login/', '登录用设置里已存的值，不是本次刚改的');
      assert.deepEqual(asked, ['https://sso.douyin.com/login/']);

      await rejectWith(plugin.invokeVia('ui.invoke', 'ui.saveSettings', { douyinLoginUrl: 'https://example.com/login' }), 'PARAM_INVALID');
      await rejectWith(plugin.invokeVia('ui.invoke', 'ui.saveSettings', { douyinLoginUrl: 'javascript:alert(1)' }), 'PARAM_INVALID');
      await rejectWith(plugin.invokeVia('ui.invoke', 'ui.saveSettings', { douyinLoginUrl: 'not a url' }), 'PARAM_INVALID');
    } finally {
      plugin.stop();
    }
  });

  await test('非 JSON 行被丢弃且进程存活', async () => {
    const plugin = await new PluginProcess(workingHost).start();
    try {
      plugin.sendRaw('this is not json');
      plugin.sendRaw('{"half":');
      const status = await plugin.invoke('tools.svp_status');
      assert.equal(status.platforms.length, 5);
    } finally {
      plugin.stop();
    }
  });

  for (const result of results) {
    const mark = result.ok ? 'PASS' : 'FAIL';
    process.stdout.write(`${mark}  ${result.name}\n`);
    if (!result.ok) process.stdout.write(`      ${result.error && result.error.message}\n`);
  }

  const failed = results.filter((r) => !r.ok).length;
  process.stdout.write(`\n${results.length - failed}/${results.length} 通过\n`);
  process.exit(failed === 0 ? 0 : 1);
}

main().catch((error) => {
  process.stderr.write(`${error && error.stack ? error.stack : error}\n`);
  process.exit(1);
});