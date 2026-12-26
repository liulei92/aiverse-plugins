import { build, context } from 'esbuild';
import { readFile } from 'node:fs/promises';
import { existsSync, watch } from 'node:fs';
import path from 'node:path';
import { buildPluginPages } from './build-pages.mjs';

const args = new Set(process.argv.slice(2));
// 默认压缩产物；调试需要可读代码时传 --no-minify。
const minify = !args.has('--no-minify');
const manifest = JSON.parse(await readFile('plugin.json', 'utf8'));
const entry = manifest?.runtime?.entry || 'dist/main.js';
const outfile = path.resolve(entry);

if (!outfile.startsWith(process.cwd() + path.sep)) {
  throw new Error(`runtime.entry 不能指向项目目录外: ${entry}`);
}

const define = { __PLUGIN_VERSION__: JSON.stringify(String(manifest.version ?? '')) };

const options = {
  entryPoints: ['src/index.ts'],
  outfile,
  bundle: true,
  platform: 'node',
  format: 'cjs',
  target: 'node12',
  minify,
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'warning',
  define
};

// 测试核心预构建产物：仓库 CI 没有 node_modules，harness 直接加载这份包。
const harnessOutfile = path.resolve('test/harness-core.mjs');
const harnessOptions = {
  entryPoints: ['test/harness-entry.ts'],
  outfile: harnessOutfile,
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  minify: false,
  sourcemap: false,
  legalComments: 'none',
  logLevel: 'warning',
  define
};

async function buildPages() {
  if (process.env.AICODE_SKIP_PAGE_BUILD === '1') return;
  const pages = await buildPluginPages(process.cwd(), { minify });
  for (const page of pages) {
    const kib = (page.size / 1024).toFixed(1);
    console.log(`构建页面 -> ${path.relative(process.cwd(), page.output)} (${kib} KiB)`);
  }
}

if (args.has('--watch')) {
  const ctx = await context(options);
  await ctx.watch();
  const harnessCtx = await context(harnessOptions);
  await harnessCtx.watch();
  await buildPages();

  const pagesDir = path.join(process.cwd(), 'src/pages');
  let timer;
  const rebuild = () => {
    clearTimeout(timer);
    timer = setTimeout(() => {
      buildPages().catch((error) => console.error(`页面构建失败: ${error.message}`));
    }, 150);
  };
  if (existsSync(pagesDir) && process.env.AICODE_SKIP_PAGE_BUILD !== '1') {
    try {
      watch(pagesDir, { recursive: true }, rebuild);
    } catch {
      watch(pagesDir, rebuild);
    }
  }
  console.log('正在监听 src/ 与 src/pages/，按 Ctrl+C 退出');
} else {
  await build(options);
  // 宿主开发模式构建带 AICODE_SKIP_PAGE_BUILD=1：跳过 test/harness-core.mjs，
  // 否则写入 test/ 会被宿主 dev watcher 捕获（忽略名单不含 test），形成重载死循环。
  if (process.env.AICODE_SKIP_PAGE_BUILD !== '1') await build(harnessOptions);
  await buildPages();
  console.log(`构建完成 -> ${path.relative(process.cwd(), outfile)}`);
}
