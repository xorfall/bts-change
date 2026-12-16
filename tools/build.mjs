/**
 * Builds the app into dist/:
 *   dist/main/main.cjs        main process (esbuild, Node target, electron external)
 *   dist/main/compare-docx.ps1 the Word compare script, beside the main bundle
 *   dist/preload/preload.cjs  preload (sandboxed: one self-contained CommonJS file)
 *   dist/renderer/            the window (Vite)
 *
 * `--watch`: rebuilds main/preload on change, serves the window from Vite's dev server and
 * restarts Electron when the main bundle changes.
 */
import { build, context } from 'esbuild';
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, existsSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const watch = process.argv.includes('--watch');

const common = { bundle: true, platform: 'node', target: 'node22', format: 'cjs', sourcemap: true, external: ['electron'], logLevel: 'info' };
const targets = [
  { ...common, entryPoints: [path.join(root, 'src/main/main.ts')], outfile: path.join(root, 'dist/main/main.cjs') },
  { ...common, entryPoints: [path.join(root, 'src/preload/preload.ts')], outfile: path.join(root, 'dist/preload/preload.cjs') },
];

const copyScript = () => {
  const source = path.join(root, 'src/core/infrastructure/docx/compare-docx.ps1');
  mkdirSync(path.join(root, 'dist/main'), { recursive: true });
  if (existsSync(source)) copyFileSync(source, path.join(root, 'dist/main/compare-docx.ps1'));
};

const run = (command, args, env = {}) => spawn(command, args, { cwd: root, stdio: 'inherit', shell: process.platform === 'win32', env: { ...process.env, ...env } });

if (!watch) {
  await Promise.all(targets.map((t) => build(t)));
  copyScript();
  const { build: viteBuild } = await import('vite');
  await viteBuild({ configFile: path.join(root, 'vite.config.ts') });
} else {
  copyScript();
  const { createServer } = await import('vite');
  const server = await createServer({ configFile: path.join(root, 'vite.config.ts') });
  await server.listen();
  const url = server.resolvedUrls.local[0];
  let electron = null;
  const restart = () => {
    if (electron) electron.kill();
    electron = run(process.platform === 'win32' ? 'npx.cmd' : 'npx', ['electron', '.'], { BTS_CHANGE_DEV_SERVER: url });
  };
  for (const t of targets) {
    const ctx = await context({ ...t, plugins: [{ name: 'restart', setup: (b) => b.onEnd((r) => { if (!r.errors.length && t.outfile.endsWith('main.cjs')) restart(); }) }] });
    await ctx.watch();
  }
}
