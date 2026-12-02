import { spawnSync } from 'node:child_process';
import { copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const manifest = require.resolve('vite/package.json');
const { bin } = JSON.parse(readFileSync(manifest, 'utf8'));
const vite = resolve(dirname(manifest), bin.vite);
const cwd = fileURLToPath(new URL('../', import.meta.url));
const outDir = resolve(cwd, 'dist-pages');

const result = spawnSync(process.execPath, [vite, 'build', '--base', './', '--outDir', 'dist-pages'], {
  cwd,
  env: { ...process.env, VITE_STATIC_DEMO: '1' },
  stdio: 'inherit',
});
if (result.error) throw result.error;
if (result.status === 0) {
  copyFileSync(resolve(outDir, 'index.html'), resolve(outDir, '404.html'));
  writeFileSync(resolve(outDir, '.nojekyll'), '');
}
process.exitCode = result.status ?? 1;
