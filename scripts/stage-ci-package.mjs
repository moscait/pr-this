#!/usr/bin/env node
// Stages the publishable `pr-this-ci` npm package (zero runtime dependencies) into `dist-ci/` (or `--out DIR`).
// Shares version, license, author, and repository metadata with the root extension `package.json`.
// See docs/design/ci-precompute.md, "Installation" and "Releases".

import * as fs from 'fs';
import * as path from 'path';

const rootDir = path.resolve(import.meta.dirname, '..');
const outIdx = process.argv.indexOf('--out');
const outDir = outIdx >= 0 && process.argv[outIdx + 1] ? path.resolve(process.argv[outIdx + 1]) : path.join(rootDir, 'dist-ci');

const rootPkg = JSON.parse(fs.readFileSync(path.join(rootDir, 'package.json'), 'utf8'));

for (const req of ['dist/cli.js', 'dist/logicWorker.js']) {
  const full = path.join(rootDir, req);
  if (!fs.existsSync(full)) {
    throw new Error(`Missing ${req}; run \`npm run build:ext\` first.`);
  }
}

fs.rmSync(outDir, { recursive: true, force: true });
fs.mkdirSync(outDir, { recursive: true });

fs.copyFileSync(path.join(rootDir, 'dist', 'cli.js'), path.join(outDir, 'cli.js'));
fs.chmodSync(path.join(outDir, 'cli.js'), 0o755);
fs.copyFileSync(path.join(rootDir, 'dist', 'logicWorker.js'), path.join(outDir, 'logicWorker.js'));
fs.copyFileSync(path.join(rootDir, 'LICENSE'), path.join(outDir, 'LICENSE'));
fs.copyFileSync(path.join(rootDir, 'ci', 'README.md'), path.join(outDir, 'README.md'));

const ciPkg = {
  name: 'pr-this-ci',
  version: rootPkg.version,
  description: 'Headless CI runner for PR This: precomputes signed LogicDistillery logic changes, callers, and code metrics as git notes.',
  license: rootPkg.license,
  author: rootPkg.author,
  homepage: rootPkg.homepage,
  repository: rootPkg.repository,
  bugs: rootPkg.bugs,
  keywords: ['pr-this', 'code-review', 'git-notes', 'logic-distillery', 'ci', 'forgejo', 'gitea', 'github-actions'],
  engines: {
    node: '>=22',
  },
  bin: {
    'pr-this-ci': 'cli.js',
  },
  files: ['cli.js', 'logicWorker.js', 'README.md', 'LICENSE'],
};

fs.writeFileSync(path.join(outDir, 'package.json'), JSON.stringify(ciPkg, null, 2) + '\n');
console.log(`Staged pr-this-ci@${ciPkg.version} in ${outDir}`);
