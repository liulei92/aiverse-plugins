import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'dumate-storage-'));
const summary = [];
let caseIndex = 0;

function setup(name, hostState, existingDir, memoryBackend = true) {
  const dir = existingDir || path.join(root, `${++caseIndex}-${name}`);
  fs.mkdirSync(dir, { recursive: true });
  process.env.AICODE_DATA_DIR = dir;
  for (const id of ['./accounts.js', './store.js', './config.js']) {
    const resolved = require.resolve(path.join('../lib', id));
    delete require.cache[resolved];
  }
  const store = require('../lib/store.js');
  const accounts = require('../lib/accounts.js');
  if (hostState) {
    store.attach(async (method, params) => {
      if (hostState.fail && hostState.fail(method, params)) throw new Error(`fixture failure: ${method}`);
      if (method.endsWith('.set')) {
        hostState.values.set(params.key, params.value);
        return {};
      }
      if (method.endsWith('.get')) return { value: hostState.values.get(params.key) || '' };
      if (method.endsWith('.delete')) {
        hostState.values.delete(params.key);
        return {};
      }
      if (method.endsWith('.list')) return Array.from(hostState.values.keys());
      throw new Error(`unexpected method: ${method}`);
    });
  } else if (memoryBackend) {
    store.attachMemory();
  }
  return { dir, store, accounts };
}

function cookies(value = 'fixture-cookie') {
  return [{ name: 'bce-sessionid', value, domain: '.baidu.com' }];
}

async function add(accounts, uid, value) {
  return accounts.update((list) => list.push(accounts.makeAccount({ uid, name: `user-${uid}`, cookies: cookies(value) })));
}

try {
  {
    const host = { values: new Map(), fail: null };
    const { dir, accounts } = setup('migration', host);
    const legacy = [
      { uid: 'legacy-1', name: 'one', cookies: cookies('fixture-one'), enabled: true },
      { uid: 'legacy-2', name: 'two', cookies: cookies('fixture-two'), enabled: false },
    ];
    fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify(legacy));
    assert.deepEqual(await accounts.warm(), { count: 2, storageError: '', storageBackend: 'host' });
    const migrated = JSON.parse(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8'));
    assert.equal(migrated.version, 2);
    assert.equal(JSON.stringify(migrated).includes('fixture-one'), false);
    assert.equal(accounts.listAll()[0].cookies[0].value, 'fixture-one');
    const restarted = setup('migration-restart', host, dir).accounts;
    assert.equal((await restarted.warm()).count, 2);
    assert.equal(restarted.listAll()[1].cookies[0].value, 'fixture-two');
    summary.push('迁移成功、元数据无明文 cookies、重复启动恢复正常');
  }

  {
    const host = { values: new Map(), fail: null };
    const { dir, accounts } = setup('legacy-over-capacity', host);
    const legacy = Array.from({ length: 101 }, (_, index) => ({
      uid: `legacy-${index}`,
      cookies: cookies(`legacy-cookie-${index}`),
    }));
    fs.writeFileSync(path.join(dir, 'accounts.json'), JSON.stringify(legacy));
    assert.equal((await accounts.warm()).count, 101);
    await accounts.update((list) => list.splice(0, 1));
    assert.equal(accounts.listAll().length, 100);
    await assert.rejects(add(accounts, 'new-after-migration', 'new-cookie'), (error) => error.code === 'TOO_MANY');
    summary.push('超限旧池可迁移并删除至100，新增账号仍被拒绝');
  }

  {
    const host = { values: new Map(), fail: (method) => method.endsWith('.set') };
    const { dir, accounts } = setup('migration-failure', host);
    const original = JSON.stringify([{ uid: 'keep-me', cookies: cookies('legacy-secret') }]);
    fs.writeFileSync(path.join(dir, 'accounts.json'), original);
    const warmed = await accounts.warm();
    assert.match(warmed.storageError, /fixture failure/);
    assert.equal(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8'), original);
    assert.equal(accounts.listAll().length, 0);
    summary.push('迁移 secrets 写失败时原文件保留且错误可见');
  }

  {
    const { store, accounts } = setup('no-backend', null, null, false);
    await assert.rejects(store.get('key'), (error) => error.code === 'STORAGE_UNAVAILABLE');
    const warmed = await accounts.warm();
    assert.match(warmed.storageError, /尚未连接/);
    summary.push('无存储通道明确失败');
  }

  {
    const { dir, accounts } = setup('corrupt');
    fs.writeFileSync(path.join(dir, 'accounts.json'), '{broken');
    const result = await accounts.warm();
    assert.match(result.storageError, /格式损坏/);
    await assert.rejects(accounts.update((list) => list.push(accounts.makeAccount({ uid: 'replacement', cookies: cookies() }))));
    assert.equal(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8'), '{broken');
    summary.push('损坏文件读取失败且拒绝用空池覆盖');
  }

  {
    const { accounts } = setup('capacity');
    await accounts.warm();
    await accounts.update((list) => {
      for (let i = 0; i < 100; i += 1) list.push(accounts.makeAccount({ uid: `u${i}`, cookies: cookies(`c${i}`) }));
    });
    await accounts.update((list) => { list.find((item) => item.uid === 'u0').name = 'updated-at-limit'; });
    assert.equal(accounts.listAll().length, 100);
    await assert.rejects(add(accounts, 'u100', 'c100'), (error) => error.code === 'TOO_MANY');
    assert.equal(accounts.listAll().length, 100);
    summary.push('100 个可更新，101 个新增被拒绝');
  }

  {
    const { accounts } = setup('oversized');
    await accounts.warm();
    await assert.rejects(add(accounts, 'single-large', '中'.repeat(22000)), /64 KiB/);
    assert.equal(accounts.listAll().length, 0);
    summary.push('单账号 UTF-8 凭据超 64 KiB 时报告字节限制且不提交');
  }

  {
    const { accounts } = setup('concurrent');
    await accounts.warm();
    await Promise.all(Array.from({ length: 20 }, (_, i) => accounts.update((list) => {
      list.push(accounts.makeAccount({ uid: `parallel-${i}`, cookies: cookies(String(i)) }));
    })));
    assert.equal(accounts.listAll().length, 20);
    summary.push('并发事务串行提交无丢失更新');
  }

  {
    const host = { values: new Map(), fail: null };
    const { accounts } = setup('write-failure-cache', host);
    await accounts.warm();
    await add(accounts, 'stable', 'old-cookie');
    const baseline = accounts.listAll();
    host.fail = (method) => method.endsWith('.set');
    await assert.rejects(accounts.update((list) => { list[0].cookies = cookies('new-cookie'); list[0].name = 'not-committed'; }));
    assert.deepEqual(accounts.listAll(), baseline);
    host.fail = null;
    summary.push('secrets 写失败时缓存保持事务前快照');
  }

  {
    const { accounts } = setup('snapshot-isolation');
    await accounts.warm();
    await add(accounts, 'nested', 'secret');
    const snapshot = accounts.listAll();
    snapshot[0].cookies[0].value = 'mutated';
    snapshot[0].nested = { deep: { value: 'changed' } };
    assert.equal(accounts.listAll()[0].cookies[0].value, 'secret');
    summary.push('嵌套快照修改不穿透缓存');
  }

  {
    const host = { values: new Map(), fail: null };
    const { accounts } = setup('delete', host);
    await accounts.warm();
    await add(accounts, 'remove-me', 'cookie');
    const refsBefore = host.values.size;
    await accounts.update((list) => list.splice(0, 1));
    assert.equal(accounts.listAll().length, 0);
    assert.equal(host.values.size, refsBefore - 1);
    summary.push('删除提交后清理对应 secrets');
  }

  {
    const host = { values: new Map(), fail: null };
    const { dir, accounts } = setup('metadata-failure', host);
    await accounts.warm();
    await add(accounts, 'credential-stays', 'old-cookie');
    const file = path.join(dir, 'accounts.json');
    const oldMetadata = fs.readFileSync(file, 'utf8');
    fs.unlinkSync(file);
    fs.mkdirSync(file);
    await assert.rejects(accounts.update((list) => { list[0].cookies = cookies('new-cookie'); list[0].name = 'new-name'; }));
    assert.equal(accounts.listAll()[0].cookies[0].value, 'old-cookie');
    fs.rmdirSync(file);
    fs.writeFileSync(file, oldMetadata);
    const restarted = setup('metadata-failure-restart', host, dir).accounts;
    assert.equal((await restarted.warm()).count, 1);
    assert.equal(restarted.listAll()[0].cookies[0].value, 'old-cookie');
    summary.push('元数据提交失败后缓存未提交，重启仍使用旧凭据');
  }

  {
    const host = { values: new Map(), fail: null };
    const { accounts } = setup('verify-failure', host);
    await accounts.warm();
    await add(accounts, 'stable-verify', 'original');
    const baseline = accounts.listAll();
    const existingKeys = [...host.values.keys()];
    host.fail = (method) => method.endsWith('.get');
    await assert.rejects(accounts.update((list) => { list[0].cookies = cookies('replacement'); }));
    assert.deepEqual(accounts.listAll(), baseline);
    assert.deepEqual([...host.values.keys()], existingKeys);
    summary.push('secrets读回核验失败清理新key且保留旧凭据');
  }

  {
    const { dir, accounts } = setup('malformed-entries');
    const raw = JSON.stringify([{ uid: 'valid', cookies: cookies() }, { cookies: cookies('unidentified') }]);
    fs.writeFileSync(path.join(dir, 'accounts.json'), raw);
    assert.match((await accounts.warm()).storageError, /标识缺失或重复/);
    assert.equal(fs.readFileSync(path.join(dir, 'accounts.json'), 'utf8'), raw);
    summary.push('无标识或重复账号不被静默过滤，损坏旧池保留');
  }

  {
    const { dir, accounts } = setup('parse-redaction');
    const secret = 'fixture-private-cookie-value';
    fs.writeFileSync(path.join(dir, 'accounts.json'), `${secret} broken json`);
    const result = await accounts.warm();
    assert.match(result.storageError, /格式损坏/);
    assert(!result.storageError.includes(secret));
    summary.push('JSON解析失败文案不带原文凭据片段');
  }

  console.log(`PASS ${summary.length} suites`);
  for (const line of summary) console.log(`- ${line}`);
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
