import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { build } from 'esbuild';

const source = path.join(os.homedir(), '.aiverse/skills/aiverse-plugin-skill/scripts/plugin_release.ts');
const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'workbuddy-check-'));
const bundle = path.join(tmpDir, 'plugin_release.mjs');

try {
  await build({
    entryPoints: [source],
    bundle: true,
    platform: 'node',
    format: 'esm',
    target: 'node22',
    outfile: bundle,
    logLevel: 'warning'
  });
  const result = spawnSync(process.execPath, [bundle, '.', '--check'], { stdio: 'inherit' });
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(tmpDir, { recursive: true, force: true });
}
