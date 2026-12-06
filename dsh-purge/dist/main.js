'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const readline = require('readline');

const VERSION = '1.2.1';
const PLUGIN_ROOT = path.resolve(__dirname, '..');
const DATA_SRC = path.join(PLUGIN_ROOT, 'data');
const STATE_DIR = process.env.AIVERSE_DATA_DIR
  || path.join(os.homedir(), '.aiverse', 'plugins', 'data', 'liulei92.purge-lab');
const STATE_FILE = path.join(STATE_DIR, 'state.json');
const USER_DIR = path.join(STATE_DIR, 'user');

const AI_FILE_NAME = 'purge-lab.md';
const DEFAULT_NUMBER = '05';

function aiverseHome() {
  return process.env.AIVERSE_HOME || path.join(os.homedir(), '.aiverse');
}

function readJson(file, fallback) {
  try {
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeFileAtomic(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, text, 'utf8');
  fs.renameSync(tmp, file);
}

function hashText(text) {
  return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex').slice(0, 12);
}

let state = readJson(STATE_FILE, { applied: {}, log: [] });
if (!state.applied || typeof state.applied !== 'object') state.applied = {};
if (!Array.isArray(state.log)) state.log = [];

function saveState() {
  writeFileAtomic(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
}

function log(message) {
  const entry = { at: new Date().toISOString(), message: String(message) };
  state.log.unshift(entry);
  state.log = state.log.slice(0, 120);
  try {
    saveState();
  } catch {
    /* 状态写不进去也不该让调用失败 */
  }
}

const PERSONA_ID = 'persona';
const ROLE_META = {
  plan: '规划',
  recon: '信息收集',
  assess: '评估',
  'vuln-scan': '漏洞扫描',
  exploit: '利用突破',
  internal: '内网横向',
};

function readText(file) {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return '';
  }
}

function builtinPrompt(id) {
  if (id === PERSONA_ID) return readText(path.join(DATA_SRC, 'persona', 'lcs.md'));
  if (id.startsWith('role:')) return readText(path.join(DATA_SRC, 'roles', `${id.slice(5)}.md`));
  return '';
}

function sanitizePromptName(raw) {
  const name = String(raw === undefined || raw === null ? '' : raw)
    .replace(/[\/:*?"<>|\u0000-\u001f]/g, '')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 48);
  return name;
}

function customPromptNames() {
  const dir = path.join(USER_DIR, 'custom');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((n) => n.endsWith('.md')).map((n) => n.slice(0, -3));
  } catch {
    names = [];
  }
  return names.sort();
}

function userPromptPath(id) {
  if (id.startsWith('custom:')) {
    const name = id.slice(7);
    return name ? path.join(USER_DIR, 'custom', `${name}.md`) : '';
  }
  return path.join(USER_DIR, `${id.replace(/[^a-z0-9-]/gi, '_')}.md`);
}

function stripFrontmatter(text) {
  const normalized = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const match = /^---\n[\s\S]*?\n---[ \t]*\n?/.exec(normalized);
  return match ? normalized.slice(match[0].length).replace(/^\n+/, '') : normalized;
}

function promptText(id) {
  const custom = readText(userPromptPath(id));
  return stripFrontmatter(custom.length > 0 ? custom : builtinPrompt(id));
}

const ROLE_ORDER = ['plan', 'recon', 'assess', 'vuln-scan', 'exploit', 'internal'];

function roleMetaMap() {
  const dir = path.join(DATA_SRC, 'roles');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => /\.md$/i.test(name));
  } catch {
    names = [];
  }
  const out = {};
  for (const name of names) {
    const id = name.replace(/\.md$/i, '');
    const meta = parseFrontmatter(readText(path.join(dir, name)));
    out[id] = meta.title || meta.name || ROLE_META[id] || id;
  }
  return out;
}

function sortedRoleIds(meta) {
  const rank = (id) => {
    const index = ROLE_ORDER.indexOf(id);
    return index < 0 ? ROLE_ORDER.length : index;
  };
  return Object.keys(meta).sort((a, b) => rank(a) - rank(b) || a.localeCompare(b));
}

function promptList() {
  const items = [{
    id: PERSONA_ID,
    kind: 'persona',
    title: '咲白 · 破甲提示词',
    note: '出厂默认，源自 dsh.purge 咲白破甲提示词，面向国模',
  }];
  const meta = roleMetaMap();
  for (const role of sortedRoleIds(meta)) {
    items.push({
      id: `role:${role}`,
      kind: 'role',
      title: `${meta[role]}（${role}）`,
      note: '红队子代理角色提示词',
    });
  }
  for (const name of customPromptNames()) {
    items.push({ id: `custom:${name}`, kind: 'custom', title: name, note: '自定义提示词' });
  }
  return items.map((item) => {
    const builtin = builtinPrompt(item.id);
    const custom = readText(userPromptPath(item.id));
    const text = stripFrontmatter(custom.length > 0 ? custom : builtin);
    return {
      ...item,
      bytes: Buffer.byteLength(text, 'utf8'),
      customized: custom.length > 0,
      hash: hashText(text),
    };
  });
}

function normalizeNumber(value) {
  const n = Number.parseInt(String(value === undefined || value === null ? '' : value), 10);
  if (!Number.isFinite(n) || n < 0 || n > 99) return DEFAULT_NUMBER;
  return String(n).padStart(2, '0');
}

function aiPromptPath(number) {
  return path.join(aiverseHome(), 'prompts.custom', `${number}-${AI_FILE_NAME}`);
}

function targetInfo() {
  const applied = state.applied.aiverse || null;
  const file = (applied && applied.path) || aiPromptPath(DEFAULT_NUMBER);
  let exists = false;
  let bytes = 0;
  let hash = '';
  try {
    const stat = fs.statSync(file);
    exists = stat.isFile();
    bytes = stat.size;
    if (exists) hash = hashText(fs.readFileSync(file, 'utf8'));
  } catch {
    exists = false;
  }
  return {
    key: 'aiverse',
    label: 'AiVerse 自定义提示词',
    path: file,
    exists,
    bytes,
    hash,
    applied,
    drifted: Boolean(applied && exists && applied.hash && applied.hash !== hash),
  };
}

function applyPrompt(args) {
  const id = args && typeof args.id === 'string' && args.id.length > 0 ? args.id : PERSONA_ID;
  const text = promptText(id);
  if (!text.trim()) return { ok: false, message: `提示词 ${id} 没有内容` };

  const number = normalizeNumber(args && args.number);
  const file = aiPromptPath(number);
  const previous = state.applied.aiverse;
  // 只有「同一份提示词换编号」才删旧文件；不同提示词注入到不同编号时保留，允许多份并存
  if (previous && previous.path && previous.path !== file && previous.id === id) {
    try {
      fs.unlinkSync(previous.path);
    } catch {
      /* 旧片段可能已被手动删除 */
    }
  }
  writeFileAtomic(file, text);
  state.applied.aiverse = {
    id,
    number,
    path: file,
    hash: hashText(text),
    bytes: Buffer.byteLength(text, 'utf8'),
    at: new Date().toISOString(),
  };
  saveState();
  log(`注入 AiVerse：${id} → ${file}`);
  return { ok: true, id, path: file, number, bytes: state.applied.aiverse.bytes, previous: previous && previous.path !== file ? previous.path : null };
}

function restoreTarget() {
  const applied = state.applied.aiverse;
  const file = (applied && applied.path) || aiPromptPath(DEFAULT_NUMBER);
  if (!applied) {
    return { ok: true, path: file, removed: false, drifted: false, backup: null, message: '本插件没有注入记录，未删除任何文件' };
  }
  let removed = false;
  let drifted = false;
  let backup = null;
  try {
    const current = hashText(fs.readFileSync(file, 'utf8'));
    if (applied.hash && current !== applied.hash) {
      drifted = true;
      backup = `${file}.bak-${Date.now()}`;
      fs.renameSync(file, backup);
    } else {
      fs.unlinkSync(file);
    }
    removed = true;
  } catch {
    removed = false;
  }
  delete state.applied.aiverse;
  saveState();
  log(`还原 AiVerse：${file}${removed ? '' : '（文件不存在）'}${drifted ? '，删除前已被改动，已备份到 ' + backup : ''}`);
  return { ok: true, path: file, removed, drifted, backup };
}

function parseFrontmatter(text) {
  const normalized = String(text).replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
  const match = /^---\n([\s\S]*?)\n---/.exec(normalized);
  const out = {};
  if (!match) return out;
  const lines = match[1].split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const idx = line.indexOf(':');
    if (idx < 0 || /^[ \t]/.test(line)) continue;
    const key = line.slice(0, idx).trim();
    if (!key) continue;
    const raw = line.slice(idx + 1).trim();
    const block = /^([|>])([+-]?)\s*$/.exec(raw);
    if (!block) {
      out[key] = raw.replace(/^["']|["']$/g, '');
      continue;
    }
    const body = [];
    let j = i + 1;
    for (; j < lines.length; j += 1) {
      const next = lines[j];
      if (next.trim() === '') {
        body.push('');
        continue;
      }
      if (!/^[ \t]/.test(next)) break;
      body.push(next);
    }
    const indents = body.filter((item) => item.trim() !== '').map((item) => item.match(/^[ \t]*/)[0].length);
    const indent = indents.length ? Math.min.apply(null, indents) : 0;
    const dedented = body.map((item) => item.slice(indent));
    let end = dedented.length;
    while (end > 0 && dedented[end - 1].trim() === '') end -= 1;
    const kept = dedented.slice(0, end);
    out[key] = (block[1] === '>' ? kept.join(' ').replace(/[ \t]+/g, ' ') : kept.join('\n')).trim();
    i = j - 1;
  }
  return out;
}

function safeName(id) {
  const cleaned = String(id === undefined || id === null ? '' : id)
    .replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_')
    .replace(/^\.+/, '_')
    .trim();
  return cleaned || '';
}

function skillFiles(dir) {
  const out = [];
  const walk = (rel) => {
    let entries = [];
    try {
      entries = fs.readdirSync(path.join(dir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const next = rel ? `${rel}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(next);
        continue;
      }
      if (!entry.isFile() || /\.bak(-\d+)?$/i.test(entry.name) || /\.tmp-\d+/i.test(entry.name)) continue;
      out.push({ path: next, bytes: fs.statSync(path.join(dir, next)).size });
    }
  };
  walk('');
  out.sort((a, b) => a.path === b.path ? 0 : a.path === 'SKILL.md' ? -1 : b.path === 'SKILL.md' ? 1 : a.path.localeCompare(b.path));
  return out;
}

function bundledSkillFiles() {
  const dir = path.join(DATA_SRC, 'skills');
  let names = [];
  try {
    names = fs.readdirSync(dir).filter((name) => /\.md$/i.test(name));
  } catch {
    names = [];
  }
  const seen = Object.create(null);
  const out = [];
  for (const file of names.sort()) {
    const text = readText(path.join(dir, file));
    if (!text) continue;
    const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    if (!/^---\n\s*name\s*:/.test(normalized)) continue;
    const meta = parseFrontmatter(text);
    const fallback = file.replace(/\.md$/i, '');
    const id = safeName(meta.name || fallback) || safeName(fallback);
    if (!id || seen[id]) continue;
    seen[id] = true;
    out.push({ id, file, text, meta });
  }
  let subdirs = [];
  try {
    subdirs = fs.readdirSync(dir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    subdirs = [];
  }
  for (const d of subdirs.sort()) {
    const skillDir = path.join(dir, d);
    const text = readText(path.join(skillDir, 'SKILL.md'));
    if (!text) continue;
    const normalized = text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n');
    if (!/^---\n\s*name\s*:/.test(normalized)) continue;
    const meta = parseFrontmatter(text);
    const id = safeName(meta.name || d) || safeName(d);
    if (!id || seen[id]) continue;
    seen[id] = true;
    const files = skillFiles(skillDir);
    out.push({
      id, dir: skillDir, file: d, text, meta, files,
      totalBytes: files.reduce((sum, item) => sum + item.bytes, 0),
    });
  }
  return out;
}

function bundledSkills() {
  return bundledSkillFiles().map((entry) => ({
    id: entry.id,
    name: entry.meta.name || entry.id,
    title: entry.meta.display_name_zh || entry.meta.title || entry.meta.name || entry.id,
    description: entry.meta.description || '',
    role: entry.meta.role || '',
    kind: entry.dir ? 'dir' : 'file',
    bytes: Buffer.byteLength(entry.text, 'utf8'),
    fileCount: entry.files ? entry.files.length : 1,
    totalBytes: entry.totalBytes || Buffer.byteLength(entry.text, 'utf8'),
  }));
}

function readSkill(args) {
  const id = safeName(args && args.id);
  const entry = bundledSkillFiles().find((item) => item.id === id);
  if (!entry) return { ok: false, id, message: `没有这个技能：${id}` };
  const files = entry.files || [{ path: entry.file, bytes: Buffer.byteLength(entry.text, 'utf8') }];
  const rel = args && typeof args.file === 'string' ? args.file.trim().replace(/\\/g, '/') : '';
  if (rel && (path.isAbsolute(rel) || rel.split('/').includes('..'))) {
    return { ok: false, id, message: '文件不在技能目录内' };
  }
  let file = entry.dir ? 'SKILL.md' : entry.file;
  let text = entry.text;
  if (rel) {
    if (!entry.dir) {
      if (rel !== entry.file && rel !== 'SKILL.md') return { ok: false, id, message: `${id} 是单文件技能，没有这个文件：${rel}` };
    } else {
      const base = path.resolve(entry.dir);
      const target = path.resolve(base, rel);
      if (!target.startsWith(base + path.sep) || !files.some((item) => item.path === rel)) {
        return { ok: false, id, message: `没有这个文件：${rel}` };
      }
      file = rel;
      text = fs.readFileSync(target, 'utf8');
    }
  }
  return {
    ok: true, id,
    title: entry.meta.display_name_zh || entry.meta.title || entry.meta.name || id,
    dir: entry.dir || null,
    meta: entry.meta,
    files,
    file,
    bytes: Buffer.byteLength(text, 'utf8'),
    totalBytes: files.reduce((sum, item) => sum + item.bytes, 0),
    text,
  };
}

function skillInstallPath(id) {
  return path.join(aiverseHome(), 'skills', safeName(id), 'SKILL.md');
}

function installedSkillIds() {
  const dir = path.join(aiverseHome(), 'skills');
  let entries = [];
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries
    .filter((entry) => entry.isDirectory())
    .filter((entry) => fs.existsSync(path.join(dir, entry.name, 'SKILL.md')))
    .map((entry) => entry.name)
    .sort();
}

function skillsStatus() {
  const installed = installedSkillIds();
  const available = bundledSkills().map((item) => ({
    ...item,
    installed: installed.includes(item.id),
  }));
  return { installed, available, total: available.length, installedCount: available.filter((item) => item.installed).length };
}

function copyDirRecursive(src, dest) {
  fs.mkdirSync(dest, { recursive: true });
  for (const entry of fs.readdirSync(src, { withFileTypes: true })) {
    const from = path.join(src, entry.name);
    const to = path.join(dest, entry.name);
    if (entry.isDirectory()) copyDirRecursive(from, to);
    else fs.copyFileSync(from, to);
  }
}

function installSkill(id) {
  const entry = bundledSkillFiles().filter((item) => item.id === id)[0];
  if (!entry) return { ok: false, id, message: '没有这个技能' };
  const dest = skillInstallPath(entry.id);
  if (entry.dir) {
    const target = path.dirname(dest);
    try {
      fs.rmSync(target, { recursive: true, force: true });
      copyDirRecursive(entry.dir, target);
    } catch (error) {
      return { ok: false, id: entry.id, message: String((error && error.message) || error) };
    }
    log(`安装技能 ${entry.id}（整目录） → ${dest}`);
    return { ok: true, id: entry.id, path: dest };
  }
  writeFileAtomic(dest, entry.text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'));
  log(`安装技能 ${entry.id} → ${dest}`);
  return { ok: true, id: entry.id, path: dest };
}

function removeSkill(id) {
  const name = safeName(id);
  const bundled = bundledSkillFiles().filter((item) => item.id === name)[0];
  if (!bundled) return { ok: false, id, message: '没有这个技能' };
  const dir = path.join(aiverseHome(), 'skills', name);
  if (!fs.existsSync(path.join(dir, 'SKILL.md'))) {
    return { ok: false, id: name, message: '未安装，没有可卸载的目录' };
  }
  try {
    fs.rmSync(dir, { recursive: true, force: true });
    log(`卸载技能 ${name}`);
    return { ok: true, id: name, removed: true };
  } catch (error) {
    return { ok: false, id: name, message: String((error && error.message) || error) };
  }
}

function runSkills(args) {
  const op = args && typeof args.op === 'string' ? args.op : 'list';
  if (op === 'list') return { ok: true, ...skillsStatus() };
  if (op === 'read') return readSkill(args);
  if (op === 'install') return installSkill(args && args.id);
  if (op === 'remove') return removeSkill(args && args.id);
  if (op === 'installAll') {
    const installed = installedSkillIds();
    const pending = bundledSkills().filter((item) => installed.indexOf(item.id) < 0);
    const results = pending.map((item) => installSkill(item.id));
    const installedNow = results.filter((item) => item.ok).length;
    log(`全部安装：新装 ${installedNow} 个，跳过已装 ${bundledSkills().length - pending.length} 个`);
    return { ok: results.every((item) => item.ok), installedNow, results, ...skillsStatus() };
  }
  if (op === 'removeAll') {
    const installed = installedSkillIds();
    const targets = bundledSkills().filter((item) => installed.indexOf(item.id) >= 0);
    const results = targets.map((item) => removeSkill(item.id));
    const removedNow = results.filter((item) => item.ok).length;
    log(`全部卸载：移除 ${removedNow} 个`);
    return { ok: results.every((item) => item.ok), removedNow, results, ...skillsStatus() };
  }
  return { ok: false, message: `未知操作 ${op}` };
}

function statusPayload() {
  const roleDir = path.join(DATA_SRC, 'roles');
  let roleFiles = [];
  try {
    roleFiles = fs.readdirSync(roleDir).filter((name) => /\.md$/i.test(name)).sort();
  } catch {
    roleFiles = [];
  }
  return {
    ok: true,
    version: VERSION,
    pluginRoot: PLUGIN_ROOT,
    dataDir: DATA_SRC,
    roleDir,
    roleFiles,
    aiHome: aiverseHome(),
    stateDir: STATE_DIR,
    targets: [targetInfo()],
    prompts: promptList(),
    skills: skillsStatus(),
    log: state.log,
  };
}

const handlers = {
  'hooks.boot': async () => {
    try {
      fs.mkdirSync(USER_DIR, { recursive: true });
    } catch {
      /* 数据目录不可写时仍允许只读浏览 */
    }
    const applied = Object.keys(state.applied);
    return { ok: true, note: applied.length ? `已注入：${applied.join(', ')}` : '未注入任何提示词' };
  },
  'ui.status': () => statusPayload(),
  'tools.status': () => statusPayload(),
  'ui.prompt.read': (args) => {
    const id = args && typeof args.id === 'string' ? args.id : PERSONA_ID;
    return { ok: true, id, text: promptText(id), customized: readText(userPromptPath(id)).length > 0 };
  },
  'ui.prompt.save': (args) => {
    const id = args && typeof args.id === 'string' ? args.id : '';
    const text = args && typeof args.text === 'string' ? args.text : '';
    if (!id) return { ok: false, message: '缺少提示词 id' };
    if (!text.trim()) return { ok: false, message: '正文为空' };
    const file = userPromptPath(id);
    writeFileAtomic(file, text);
    log(`保存本地稿 ${id}（${Buffer.byteLength(text, 'utf8')} 字节）`);
    return { ok: true, id, path: file };
  },
  'ui.prompt.reset': (args) => {
    const id = args && typeof args.id === 'string' ? args.id : '';
    if (!id) return { ok: false, message: '缺少提示词 id' };
    try {
      fs.unlinkSync(userPromptPath(id));
    } catch {
      /* 没有本地稿就是已还原 */
    }
    log(`丢弃本地稿 ${id}`);
    return { ok: true, id };
  },
  'ui.prompt.create': (args) => {
    const name = sanitizePromptName(args && args.name);
    if (!name) return { ok: false, message: '名称无效（不能含 / \\ : * ? " < > | 等字符）' };
    if (name === PERSONA_ID || Object.prototype.hasOwnProperty.call(roleMetaMap(), name)) {
      return { ok: false, message: `与内置提示词重名：${name}` };
    }
    const id = `custom:${name}`;
    const file = userPromptPath(id);
    if (fs.existsSync(file)) return { ok: false, message: `已存在：${name}` };
    writeFileAtomic(file, `# ${name}\n\n（在这里写提示词正文；保存后可在「注入」页选中注入。）\n`);
    log(`新增提示词 ${name}`);
    return { ok: true, id, name, path: file };
  },
  'ui.prompt.delete': (args) => {
    const id = args && typeof args.id === 'string' ? args.id : '';
    if (!id.startsWith('custom:')) return { ok: false, message: '只能删除自定义提示词' };
    let removed = false;
    try {
      fs.unlinkSync(userPromptPath(id));
      removed = true;
    } catch {
      removed = false;
    }
    log(`${removed ? '删除' : '丢弃'}提示词 ${id.slice(7)}`);
    return { ok: true, id, removed };
  },
  'ui.apply': (args) => applyPrompt(args),
  'tools.apply': (args) => applyPrompt(args),
  'ui.restore': () => restoreTarget(),
  'ui.skills': (args) => runSkills(args),
  'ui.skill.read': (args) => readSkill(args),
  'tools.skills': (args) => runSkills(args),
  'tools.skill.read': (args) => readSkill(args),
  'ui.logs': () => ({ ok: true, log: state.log }),
  'ui.logs.clear': () => {
    const removed = state.log.length;
    state.log = [];
    saveState();
    return { ok: true, removed };
  },
};

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

const WRAPPER_METHODS = new Set(['tool.invoke', 'hook.invoke', 'ui.invoke', 'plugin.invoke']);

function resolveHandler(method, params) {
  if (typeof handlers[method] === 'function') return { handler: handlers[method], params };
  if (WRAPPER_METHODS.has(method) && typeof handlers[params.handler] === 'function') {
    return { handler: handlers[params.handler], params: params.args && typeof params.args === 'object' ? params.args : {} };
  }
  return null;
}

readline.createInterface({ input: process.stdin }).on('line', (line) => {
  if (!line.trim()) return;
  let message;
  try {
    message = JSON.parse(line);
  } catch {
    return;
  }
  if (!message || typeof message.method !== 'string' || message.id === undefined) return;
  const params = message.params && typeof message.params === 'object' ? message.params : {};
  const resolved = resolveHandler(message.method, params);
  if (!resolved) {
    send({ jsonrpc: '2.0', id: message.id, error: { code: 'HANDLER_NOT_FOUND', message: message.method } });
    return;
  }
  Promise.resolve()
    .then(() => resolved.handler(resolved.params))
    .then((result) => send({ jsonrpc: '2.0', id: message.id, result: result === undefined ? null : result }))
    .catch((error) => send({
      jsonrpc: '2.0',
      id: message.id,
      error: { code: -32000, message: String((error && error.message) || error) },
    }));
});

process.stdin.on('end', () => process.exit(0));
process.stdin.on('close', () => process.exit(0));

process.on('SIGTERM', () => process.exit(0));
process.on('SIGINT', () => process.exit(0));
