import * as esbuild from 'esbuild';
import * as fs from 'fs';

const args = process.argv.slice(2);
const production = args.includes('--production');
const watch = args.includes('--watch');

// LogicDistillery runs in its own worker thread (see src/logic/worker.ts).
const workerOptions = {
  entryPoints: ['src/logic/worker.ts'],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  logLevel: 'warning',
};

if (args.includes('--tests')) {
  await esbuild.build({
    entryPoints: ['src/test/*.test.ts'],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    target: 'node18',
    outdir: 'dist-test',
    external: ['vscode'],
    logLevel: 'warning',
  });
  // Outside dist-test, so `node --test` doesn't run it as a test file.
  await esbuild.build({ ...workerOptions, outfile: 'dist-test-worker/logicWorker.js' });
  process.exit(0);
}

const workerCtx = await esbuild.context({
  ...workerOptions,
  outfile: 'dist/logicWorker.js',
  sourcemap: !production,
  minify: production,
});

// pr-this-ci, the runner for CI and scheduled use (docs/design/ci-precompute.md). It uses dist/logicWorker.js too.
const version = JSON.parse(fs.readFileSync('package.json', 'utf8')).version;
const cliCtx = await esbuild.context({
  entryPoints: ['src/cli/main.ts'],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  outfile: 'dist/cli.js',
  banner: { js: '#!/usr/bin/env node' },
  define: { PR_THIS_VERSION: JSON.stringify(version) },
  sourcemap: !production,
  minify: production,
  logLevel: 'warning',
});

const ctx = await esbuild.context({
  entryPoints: ['src/extension.ts'],
  bundle: true,
  format: 'cjs',
  platform: 'node',
  target: 'node18',
  outfile: 'dist/extension.js',
  external: ['vscode'],
  sourcemap: !production,
  minify: production,
  logLevel: 'info',
});

if (watch) {
  await Promise.all([ctx.watch(), workerCtx.watch(), cliCtx.watch()]);
} else {
  await Promise.all([ctx.rebuild(), workerCtx.rebuild(), cliCtx.rebuild()]);
  await Promise.all([ctx.dispose(), workerCtx.dispose(), cliCtx.dispose()]);
}
