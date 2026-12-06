// 模拟宿主，走完整 NDJSON JSON-RPC 往返，验证角色扫描、注入剥头、备份还原与技能目录包。
// 运行：node test/harness.mjs
// 全程使用临时 AIVERSE_HOME / AIVERSE_DATA_DIR，不碰真实注入与技能目录。
import { spawn } from 'node:child_process';
import { strict as assert } from 'node:assert';
import {
  cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync,
  symlinkSync, writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const SOURCE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TEMP = mkdtempSync(path.join(tmpdir(), 'dshpurge-test-'));
const ROOT = path.join(TEMP, 'plugin');
const HOME = path.join(TEMP, 'home');
const DATA = path.join(TEMP, 'data');
const PROMPTS = path.join(HOME, 'prompts.custom');
const SKILLS = path.join(HOME, 'skills');
const DATA_SKILLS = path.join(ROOT, 'data', 'skills');
const DATA_ROLES = path.join(ROOT, 'data', 'roles');

const cases = [];
let proc;

try {
  cpSync(SOURCE_ROOT, ROOT, { recursive: true });
  mkdirSync(HOME, { recursive: true });
  mkdirSync(DATA, { recursive: true });

  const manifest = JSON.parse(readFileSync(path.join(ROOT, 'plugin.json'), 'utf8'));
  const singleFile = 'neutral source 技能.md';
  const singleId = 'neutral-preview-single';
  const directoryName = 'neutral-preview-package';
  const directoryId = 'neutral-preview-directory';
  const literalId = 'neutral-yaml-literal';
  const foldedId = 'neutral-yaml-folded';
  const singleText = `---\nname: ${singleId}\ntitle: Neutral single\ndisplay_name_zh: Neutral display title\ndescription: Neutral single description\nrole: Neutral reader\n---\n# Neutral single\n\nSample text: 示例。\n`;
  const directoryText = `---\nname: ${directoryId}\ntitle: Neutral directory\ndescription: Neutral directory description\nrole: Neutral reader\n---\n# Neutral directory\n\nSample package text.\n`;
  const attachmentText = 'Neutral attachment: 示例。\n';
  const specialFile = 'references/space & quote\'s # 示例.md';
  const specialText = 'Neutral special filename sample.\n';
  const fixtureFiles = {
    [singleFile]: singleText,
    [`${directoryName}/SKILL.md`]: directoryText,
    [`${directoryName}/references/note.md`]: attachmentText,
    [`${directoryName}/${specialFile}`]: specialText,
    [`${directoryName}/references/empty.txt`]: '',
    [`${directoryName}/references/ignored.bak`]: 'Neutral backup sample.\n',
    [`${directoryName}/references/ignored.bak-123`]: 'Neutral backup sample.\n',
    [`${directoryName}/references/ignored.tmp-123`]: 'Neutral temporary sample.\n',
    [`${literalId}.md`]: `---\nname: ${literalId}\ntitle: Neutral literal\ndescription: |\n    First line\n      Nested line\n    Last line\nmetadata:\n  name: ignored-literal-name\n  title: Ignored literal title\n  role: Ignored literal role\nrole: Literal reader\n---\nNeutral literal body.\n`,
    [`${foldedId}.md`]: `---\nname: ${foldedId}\ntitle: Neutral folded\ndescription: >\n    First line\n      Nested line\n    Last line\nmetadata:\n  name: ignored-folded-name\n  title: Ignored folded title\n  description: Ignored folded description\n  role: Ignored folded role\n---\nNeutral folded body.\n`,
  };
  for (const [file, text] of Object.entries(fixtureFiles)) {
    const target = path.join(DATA_SKILLS, file);
    assert.ok(!existsSync(target), `中性夹具与随包文件冲突：${file}`);
    mkdirSync(path.dirname(target), { recursive: true });
    writeFileSync(target, text, 'utf8');
  }
  const outsideFile = path.join(ROOT, 'neutral-outside.md');
  writeFileSync(outsideFile, 'Neutral outside sentinel.\n', 'utf8');
  symlinkSync(outsideFile, path.join(DATA_SKILLS, directoryName, 'references', 'outside-link.md'));

  proc = spawn(process.execPath, [path.join(ROOT, 'dist', 'main.js')], {
    env: { ...process.env, AIVERSE_HOME: HOME, AIVERSE_DATA_DIR: DATA },
    stdio: ['pipe', 'pipe', 'inherit'],
  });

  let buffer = '';
  const waiters = [];
  proc.stdout.on('data', (chunk) => {
    buffer += chunk.toString('utf8');
    let idx;
    while ((idx = buffer.indexOf('\n')) >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      const msg = JSON.parse(line);
      for (let i = 0; i < waiters.length; i++) {
        if (waiters[i].id === msg.id) {
          waiters.splice(i, 1)[0].resolve(msg);
          break;
        }
      }
    }
  });

  let seq = 0;
  function rpc(method, params) {
    const id = ++seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = waiters.findIndex((waiter) => waiter.id === id);
        if (index >= 0) waiters.splice(index, 1);
        reject(new Error(`超时：${method}`));
      }, 30000);
      waiters.push({ id, resolve: (msg) => { clearTimeout(timer); resolve(msg); } });
      proc.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  }

  function call(method, handler, args) {
    return rpc(method, { handler, args: args || {} });
  }

  function ok(msg) {
    if (msg.error) throw new Error(`${msg.error.code}: ${msg.error.message}`);
    return msg.result;
  }

  const promptFile = (number) => path.join(PROMPTS, `${number}-purge-lab.md`);
  async function t(name, fn) {
    try {
      await fn();
      cases.push({ name, pass: true });
      console.log('ok   ', name);
    } catch (error) {
      cases.push({ name, pass: false, error });
      console.log('FAIL ', name, '→', error.message);
    }
  }

  const roleFiles = readdirSync(DATA_ROLES).filter((n) => /\.md$/i.test(n));
  const skillTop = readdirSync(DATA_SKILLS).filter((n) => /\.md$/i.test(n));
  const skillDirs = readdirSync(DATA_SKILLS, { withFileTypes: true }).filter((e) => e.isDirectory()).length;

  await t('status 版本与清单一致', async () => {
    const r = ok(await call('ui.invoke', 'ui.status'));
    assert.equal(r.version, manifest.version);
    assert.equal(r.roleDir, DATA_ROLES);
    assert.equal(r.roleFiles.length, roleFiles.length);
  });

  await t('提示词列表覆盖全部角色文件', async () => {
    const r = ok(await call('ui.invoke', 'ui.status'));
    const roles = r.prompts.filter((p) => p.kind === 'role');
    assert.equal(roles.length, roleFiles.length, `列表 ${roles.length} 份，目录 ${roleFiles.length} 份`);
    for (const file of roleFiles) {
      const id = `role:${file.replace(/\.md$/i, '')}`;
      assert.ok(roles.some((p) => p.id === id), `${file} 未进列表`);
    }
  });

  await t('技能清单覆盖单文件与目录包', async () => {
    const r = ok(await call('ui.invoke', 'ui.status'));
    assert.equal(r.skills.total, skillTop.length + skillDirs);
  });

  await t('status 只暴露一个注入目标', async () => {
    const r = ok(await call('ui.invoke', 'ui.status'));
    assert.equal(r.targets.length, 1);
    assert.equal(r.targets[0].key, 'aiverse');
    assert.ok(!('dshHome' in r), 'status 仍在返回 dshHome');
  });

  await t('技能描述都能解析成完整文本', async () => {
    const r = ok(await call('ui.invoke', 'ui.status'));
    assert.ok(r.skills.available.length > 0, '技能列表为空');
    const broken = r.skills.available.filter((s) => !s.description.trim() || /^[|>][+-]?$/.test(s.description.trim()));
    assert.equal(broken.length, 0, `描述未解析：${broken.map((s) => s.id).join(', ')}`);
  });

  const directoryFiles = [
    { path: 'SKILL.md', bytes: Buffer.byteLength(directoryText, 'utf8') },
    { path: 'references/empty.txt', bytes: 0 },
    { path: 'references/note.md', bytes: Buffer.byteLength(attachmentText, 'utf8') },
    { path: specialFile, bytes: Buffer.byteLength(specialText, 'utf8') },
  ];
  const directoryBytes = directoryFiles.reduce((sum, file) => sum + file.bytes, 0);
  function assertRead(result, { id, title, dir, file, text, files, totalBytes }) {
    assert.equal(result.ok, true, result.message);
    assert.equal(result.id, id);
    assert.equal(result.title, title);
    assert.equal(result.dir, dir);
    assert.equal(result.file, file);
    assert.equal(result.text, text);
    assert.equal(result.bytes, Buffer.byteLength(text, 'utf8'));
    assert.equal(result.totalBytes, totalBytes);
    assert.equal(result.meta.name, id);
    assert.deepEqual([...result.files].sort((a, b) => a.path.localeCompare(b.path)),
      [...files].sort((a, b) => a.path.localeCompare(b.path)));
  }
  const singleExpected = {
    id: singleId,
    title: 'Neutral display title',
    dir: null,
    file: singleFile,
    text: singleText,
    files: [{ path: singleFile, bytes: Buffer.byteLength(singleText, 'utf8') }],
    totalBytes: Buffer.byteLength(singleText, 'utf8'),
  };
  const directoryExpected = {
    id: directoryId,
    title: 'Neutral directory',
    dir: path.join(DATA_SKILLS, directoryName),
    file: 'SKILL.md',
    text: directoryText,
    files: directoryFiles,
    totalBytes: directoryBytes,
  };

  await t('技能清单带标题、类型、文件数与总字节数', async () => {
    const status = ok(await call('ui.invoke', 'ui.status'));
    const listed = ok(await call('plugin.invoke', 'tools.skills', { op: 'list' }));
    assert.deepEqual(listed.available, status.skills.available);
    for (const [expected, kind] of [[singleExpected, 'file'], [directoryExpected, 'dir']]) {
      const item = listed.available.find((skill) => skill.id === expected.id);
      assert.ok(item, `未发现中性技能 ${expected.id}`);
      assert.equal(item.title, expected.title);
      assert.equal(item.kind, kind);
      assert.equal(item.fileCount, expected.files.length);
      assert.equal(item.totalBytes, expected.totalBytes);
      assert.equal(item.bytes, Buffer.byteLength(expected.text, 'utf8'));
    }
  });

  await t('tools.skills read 返回中性单文件原文与统一字段', async () => {
    const result = ok(await call('tool.invoke', 'tools.skills', { op: 'read', id: singleId }));
    assertRead(result, singleExpected);
    assert.equal(result.meta.title, 'Neutral single');
    assert.equal(result.meta.display_name_zh, 'Neutral display title');
    assert.equal(result.meta.description, 'Neutral single description');
    assert.equal(result.meta.role, 'Neutral reader');
    assert.ok(!existsSync(SKILLS), '只读操作创建了安装目录');
  });

  await t('单文件按钮可用返回的源文件名再次读取', async () => {
    const initial = ok(await call('ui.invoke', 'ui.skill.read', { id: singleId }));
    assertRead(initial, singleExpected);
    const byButton = ok(await call('plugin.invoke', 'tools.skills', {
      op: 'read', id: singleId, file: initial.files[0].path,
    }));
    const byAlias = ok(await rpc('ui.skill.read', { id: singleId, file: 'SKILL.md' }));
    assert.deepEqual(byButton, initial);
    assert.deepEqual(byAlias, initial);
  });

  await t('目录技能默认读取 SKILL.md 并返回完整清单与元数据', async () => {
    const result = ok(await rpc('tools.skills', { op: 'read', id: directoryId }));
    assertRead(result, directoryExpected);
    assert.equal(result.files[0].path, 'SKILL.md');
    assert.equal(result.meta.title, 'Neutral directory');
    assert.equal(result.meta.description, 'Neutral directory description');
    assert.equal(result.meta.role, 'Neutral reader');
    assert.ok(!existsSync(SKILLS), '只读操作创建了安装目录');
  });

  await t('目录附件、特殊文件名与空文件读取保持包级元数据', async () => {
    const initial = ok(await call('ui.invoke', 'ui.skill.read', { id: directoryId }));
    for (const [file, text] of [
      ['references/note.md', attachmentText],
      [specialFile, specialText],
      ['references/empty.txt', ''],
    ]) {
      const result = ok(await call('plugin.invoke', 'ui.skill.read', { id: directoryId, file }));
      assertRead(result, { ...directoryExpected, file, text });
      for (const key of ['title', 'dir', 'meta', 'files', 'totalBytes']) {
        assert.deepEqual(result[key], initial[key], `${file} 丢失 ${key}`);
      }
    }
  });

  await t('YAML literal 保留相对缩进并忽略缩进伪字段', async () => {
    const result = ok(await rpc('ui.skill.read', { id: literalId }));
    assert.equal(result.ok, true, result.message);
    assert.equal(result.meta.name, literalId);
    assert.equal(result.title, 'Neutral literal');
    assert.equal(result.meta.description, 'First line\n  Nested line\nLast line');
    assert.equal(result.meta.role, 'Literal reader');
    const listed = ok(await call('tool.invoke', 'tools.skills', { op: 'list' }));
    const item = listed.available.find((skill) => skill.id === literalId);
    assert.equal(item.title, result.title);
    assert.equal(item.description, result.meta.description);
    assert.equal(item.role, result.meta.role);
  });

  await t('YAML folded 合并描述且缩进伪字段不覆盖顶层元数据', async () => {
    const result = ok(await rpc('tools.skills', { op: 'read', id: foldedId }));
    assert.equal(result.ok, true, result.message);
    assert.equal(result.meta.name, foldedId);
    assert.equal(result.title, 'Neutral folded');
    assert.equal(result.meta.description, 'First line Nested line Last line');
    assert.ok(!Object.hasOwn(result.meta, 'role'), '缩进 role 被识别为顶层字段');
    const listed = ok(await call('tool.invoke', 'tools.skills', { op: 'list' }));
    const item = listed.available.find((skill) => skill.id === foldedId);
    assert.equal(item.title, result.title);
    assert.equal(item.description, result.meta.description);
    assert.equal(item.role, '');
  });

  await t('无效技能 id 与缺失文件读取失败', async () => {
    for (const args of [
      {},
      { id: 'neutral-does-not-exist' },
      { id: '../neutral-does-not-exist' },
      { id: singleId, file: 'missing.md' },
      { id: directoryId, file: 'references/missing.md' },
      { id: directoryId, file: 'references' },
    ]) {
      const result = ok(await call('tool.invoke', 'tools.skills', { op: 'read', ...args }));
      assert.equal(result.ok, false, `意外读到 ${JSON.stringify(args)}`);
      assert.ok(!Object.hasOwn(result, 'text'), '失败响应泄露正文');
    }
  });

  await t('目录穿越、绝对路径、符号链接和隐藏备份不可读取', async () => {
    for (const file of [
      '../SKILL.md',
      '../../../neutral-outside.md',
      'references/../../SKILL.md',
      'references/../SKILL.md',
      '..\\SKILL.md',
      'references\\..\\SKILL.md',
      outsideFile,
      path.join(DATA_SKILLS, directoryName, 'SKILL.md'),
      'references/outside-link.md',
      'references/ignored.bak',
      'references/ignored.bak-123',
      'references/ignored.tmp-123',
    ]) {
      const result = ok(await rpc('ui.skill.read', { id: directoryId, file }));
      assert.equal(result.ok, false, `意外读到 ${file}`);
      assert.ok(!Object.hasOwn(result, 'text'), `失败响应泄露正文：${file}`);
    }
    for (const file of ['../SKILL.md', '..\\SKILL.md', outsideFile]) {
      const result = ok(await rpc('tools.skills', { op: 'read', id: singleId, file }));
      assert.equal(result.ok, false, `单文件技能意外读到 ${file}`);
    }
  });

  await t('注入角色时剥离 frontmatter', async () => {
    const r = ok(await call('tool.invoke', 'tools.apply', { id: 'role:破甲', number: '15' }));
    assert.ok(existsSync(promptFile('15')), '文件未写入');
    const text = readFileSync(promptFile('15'), 'utf8');
    assert.ok(!text.startsWith('---'), '开头仍是 YAML 头');
    assert.ok(!text.includes('\\r\\n'), '正文残留字面 \\r\\n');
    assert.equal(Buffer.byteLength(text, 'utf8'), r.bytes);
  });

  await t('不同提示词注入不同编号时并存', async () => {
    ok(await call('ui.invoke', 'ui.apply', { id: 'persona', number: '05' }));
    assert.ok(existsSync(promptFile('05')));
    assert.ok(existsSync(promptFile('15')), '15 号被误删');
  });

  await t('同一提示词换编号时删除旧文件', async () => {
    ok(await call('ui.invoke', 'ui.apply', { id: 'persona', number: '35' }));
    assert.ok(existsSync(promptFile('35')));
    assert.ok(!existsSync(promptFile('05')), '05 号未删除');
  });

  await t('新建提示词拒绝与内置重名', async () => {
    const r = ok(await call('ui.invoke', 'ui.prompt.create', { name: '破甲' }));
    assert.equal(r.ok, false);
  });

  await t('新建与删除自定义提示词', async () => {
    const created = ok(await call('ui.invoke', 'ui.prompt.create', { name: '测试稿' }));
    assert.ok(created.ok, created.message);
    const file = path.join(DATA, 'user', 'custom', '测试稿.md');
    assert.ok(existsSync(file), '正文未落盘');
    const removed = ok(await call('ui.invoke', 'ui.prompt.delete', { id: created.id }));
    assert.ok(removed.removed);
    assert.ok(!existsSync(file), '正文未删除');
  });

  await t(`安装目录型技能包（${directoryName}）`, async () => {
    const r = ok(await call('tool.invoke', 'tools.skills', { op: 'install', id: directoryId }));
    assert.ok(r.ok, r.message);
    assert.ok(existsSync(path.join(SKILLS, r.id, 'SKILL.md')));
    assert.ok(existsSync(path.join(SKILLS, r.id, 'references')), 'references 未拷入');
  });

  await t('全部安装跳过已装', async () => {
    const before = ok(await call('ui.invoke', 'ui.status'));
    const r = ok(await call('tool.invoke', 'tools.skills', { op: 'installAll' }));
    assert.equal(r.installedNow, before.skills.total - before.skills.installedCount);
    assert.equal(r.installedCount, r.total);
  });

  await t('全部卸载只卸随包技能', async () => {
    const foreign = path.join(SKILLS, 'not-bundled');
    mkdirSync(foreign, { recursive: true });
    writeFileSync(path.join(foreign, 'SKILL.md'), '非随包技能', 'utf8');
    const r = ok(await call('tool.invoke', 'tools.skills', { op: 'removeAll' }));
    assert.equal(r.installedCount, 0);
    const leftover = readdirSync(SKILLS).filter((n) => n !== 'not-bundled');
    assert.equal(leftover.length, 0, `残留：${leftover.join(', ')}`);
    assert.ok(existsSync(path.join(foreign, 'SKILL.md')), '非随包技能被误删');
    rmSync(foreign, { recursive: true, force: true });
  });

  await t('还原时把被改动过的文件备份而不是直接删', async () => {
    ok(await call('ui.invoke', 'ui.apply', { id: 'role:wb-破甲', number: '20' }));
    writeFileSync(promptFile('20'), `${readFileSync(promptFile('20'), 'utf8')}\n手动改动`, 'utf8');
    const r = ok(await call('ui.invoke', 'ui.restore', { target: 'aiverse' }));
    assert.equal(r.drifted, true);
    assert.ok(r.backup && existsSync(r.backup), '备份文件不存在');
    assert.ok(!existsSync(promptFile('20')), '原文件未移走');
  });

  await t('无注入记录时不删任何文件', async () => {
    writeFileSync(promptFile('90'), '手工放的片段', 'utf8');
    const r = ok(await call('ui.invoke', 'ui.restore', { target: 'aiverse' }));
    assert.ok(!r.removed);
    assert.ok(r.message && r.message.length > 0);
    assert.ok(existsSync(promptFile('90')), '文件被误删');
    assert.ok(statSync(promptFile('90')).size > 0);
  });

  await t('清空日志会写空并返回清除条数', async () => {
    const before = ok(await call('ui.invoke', 'ui.logs'));
    assert.ok(before.log.length > 0, '前置条件：应已有日志');
    const cleared = ok(await call('ui.invoke', 'ui.logs.clear'));
    assert.equal(cleared.ok, true);
    assert.equal(cleared.removed, before.log.length);
    const after = ok(await call('ui.invoke', 'ui.logs'));
    assert.equal(after.log.length, 0);
    const status = ok(await call('ui.invoke', 'ui.status'));
    assert.equal(status.log.length, 0, 'status 里的日志未同步清空');
  });
} finally {
  try {
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      await new Promise((resolve) => {
        const timer = setTimeout(() => proc.kill('SIGKILL'), 2000);
        proc.once('exit', () => { clearTimeout(timer); resolve(); });
        proc.once('error', () => { clearTimeout(timer); resolve(); });
        proc.stdin.end();
      });
    }
  } finally {
    rmSync(TEMP, { recursive: true, force: true });
  }
}

const failed = cases.filter((c) => !c.pass);
console.log(`\n${cases.length - failed.length}/${cases.length} 通过`);
if (failed.length) {
  for (const c of failed) console.log('  FAIL', c.name, '→', c.error.message);
  process.exit(1);
}