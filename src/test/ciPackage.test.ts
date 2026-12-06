import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

const root = process.cwd();

test('CI package: stage-ci-package builds a zero-dependency pr-this-ci package matching root version', () => {
  // Always rebuild so dist/cli.js picks up package.json version bumps and src/cli changes.
  execFileSync(process.execPath, [path.join(root, 'esbuild.mjs'), '--production'], { cwd: root, stdio: 'pipe' });
  const out = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-ci-pkg-'));
  execFileSync(process.execPath, [path.join(root, 'scripts', 'stage-ci-package.mjs'), '--out', out], { cwd: root, stdio: 'pipe' });

  const rootPkg = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')) as { version: string; license: string };
  const ciPkg = JSON.parse(fs.readFileSync(path.join(out, 'package.json'), 'utf8')) as {
    name: string;
    version: string;
    license: string;
    bin: Record<string, string>;
    files: string[];
    dependencies?: Record<string, string>;
  };

  assert.equal(ciPkg.name, 'pr-this-ci');
  assert.equal(ciPkg.version, rootPkg.version);
  assert.equal(ciPkg.license, rootPkg.license);
  assert.equal(ciPkg.bin['pr-this-ci'], 'cli.js');
  assert.equal(ciPkg.dependencies, undefined, 'pr-this-ci must ship with zero runtime dependencies');

  for (const f of ['cli.js', 'logicWorker.js', 'README.md', 'LICENSE']) {
    assert.ok(fs.existsSync(path.join(out, f)), `staged package must include ${f}`);
  }

  // Verify the staged CLI executes standalone from its staged directory.
  const ver = execFileSync(process.execPath, [path.join(out, 'cli.js'), '--version'], { encoding: 'utf8' }).trim();
  assert.equal(ver, rootPkg.version);

  const keyFile = path.join(out, 'test-key.pem');
  const pub = execFileSync(process.execPath, [path.join(out, 'cli.js'), 'keygen', '--out', keyFile], { encoding: 'utf8' }).trim();
  assert.match(pub, /^ed25519:[A-Za-z0-9+/]{43}=$/);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(keyFile).mode & 0o777, 0o600);
  }
});

test('CI workflows, action, Dockerfile, and .vscodeignore obey security and packaging invariants', () => {
  const action = fs.readFileSync(path.join(root, 'ci', 'action.yml'), 'utf8');
  // Everything after `run: |` must read from env vars, never interpolate `${{ inputs.* }}` directly into bash.
  const runBlock = action.slice(action.indexOf('run: |'));
  assert.doesNotMatch(runBlock, /\$\{\{/, 'ci/action.yml shell block must use env vars, not raw ${{ ... }} expressions');
  for (const mode of ['commit)', 'range)', 'backfill)', 'prune)']) {
    assert.ok(runBlock.includes(mode), `ci/action.yml must handle ${mode}`);
  }

  for (const wf of ['forgejo-gitea.yml', 'github.yml']) {
    const text = fs.readFileSync(path.join(root, 'ci', 'workflows', wf), 'utf8');
    assert.match(text, /fetch-depth:\s*0/, `${wf} must checkout full history for merge-base and callers`);
    assert.match(text, /head\.repo\.full_name == github\.repository/, `${wf} must skip fork pull requests so the signing key is never exposed`);
    assert.match(text, /workflow_dispatch:/, `${wf} must expose manual backfill/prune dispatch`);
    assert.match(text, /moscait\/pr-this\/ci@v1/, `${wf} must reference the composite action`);
  }

  const dockerfile = fs.readFileSync(path.join(root, 'ci', 'Dockerfile'), 'utf8');
  assert.match(dockerfile, /USER node/);
  assert.match(dockerfile, /PR_THIS_CI_CACHE/);
  assert.match(dockerfile, /ENTRYPOINT \["pr-this-ci"\]/);
  assert.doesNotMatch(dockerfile, /\.wasm/i, 'Dockerfile must never bundle LogicDistillery modules');

  const vscodeignore = fs.readFileSync(path.join(root, '.vscodeignore'), 'utf8');
  for (const entry of ['ci/**', 'dist-ci/**', 'dist/cli.js']) {
    assert.ok(vscodeignore.includes(entry), `.vscodeignore must exclude ${entry}`);
  }

  const release = fs.readFileSync(path.join(root, '.github', 'workflows', 'release.yml'), 'utf8');
  assert.match(
    release,
    /npm stage publish \.\/release-ci\/pr-this-ci-\*\.tgz\b/,
    'release.yml must stage pr-this-ci with a ./ tarball prefix so npm does not treat it as a GitHub repo shorthand',
  );
});
