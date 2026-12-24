import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { commitSession, workingSession } from '../core/git';
import { dependencyReport } from '../deps/session';
import { withoutXmlComments } from '../deps/parse';
import { goPrivatePatterns, nugetOtherSource, nugetSourceValues, pipOtherIndex, type ContextEnv } from '../deps/context';
import type { SourceContext } from '../deps/parse';

const CTX: SourceContext = { pipOtherIndex: false, goPrivate: [], nugetOtherSource: false, npmRegistries: { defaultPublic: true, privateScopes: [] }, mavenOtherRepo: false };
const context = async () => CTX;

let dir: string;
const run = (...args: string[]) => execFileSync('git', args, { cwd: dir, encoding: 'utf8' }).trim();
const write = (rel: string, text: string) => {
  fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
  fs.writeFileSync(path.join(dir, rel), text);
};
const commit = (msg: string) => {
  run('add', '-A');
  run('commit', '-q', '-m', msg);
  return run('rev-parse', 'HEAD');
};

const npmLock = (deps: Record<string, string>, direct: string[]) =>
  JSON.stringify({
    lockfileVersion: 3,
    packages: {
      '': { dependencies: Object.fromEntries(direct.map((d) => [d, '*'])) },
      ...Object.fromEntries(Object.entries(deps).map(([n, v]) => [`node_modules/${n}`, { version: v, resolved: `https://registry.npmjs.org/${n}/-/${n}-${v}.tgz` }])),
    },
  });

let c2: string;

before(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-deps-'));
  run('init', '-q');
  run('config', 'user.email', 't@example.com');
  run('config', 'user.name', 'T');
  run('config', 'commit.gpgsign', 'false');
  write('package-lock.json', npmLock({ lodash: '4.17.20', debug: '4.3.4' }, ['lodash']));
  write('svc/go.mod', 'module example.com/svc\n\ngo 1.22\n\nrequire github.com/pkg/errors v0.9.0\n');
  write('README.md', 'x\n');
  commit('one');
  write('package-lock.json', npmLock({ lodash: '4.17.21', debug: '4.3.4', ms: '2.1.3' }, ['lodash']));
  write('svc/go.mod', 'module example.com/svc\n\ngo 1.22\n\nrequire github.com/pkg/errors v0.9.1\n');
  write('requirements.txt', 'flask>=2\nDjango==4.2.7\n');
  c2 = commit('two');
  write('package-lock.json', npmLock({ lodash: '4.17.21', debug: '4.3.5', ms: '2.1.3' }, ['lodash']));
  commit('three');
});
after(() => fs.rmSync(dir, { recursive: true, force: true }));

test('dependencyReport: a commit, from its lock files and manifests, with whether HEAD still has each version', async () => {
  const s = await commitSession(dir, c2, []);
  const r = await dependencyReport(s, { context });
  assert.deepEqual(r.files.map((f) => [f.path, f.ecosystem]).sort(), [
    ['package-lock.json', 'npm'],
    ['requirements.txt', 'PyPI'],
    ['svc/go.mod', 'Go'],
  ]);
  const by = (n: string) => r.changes.find((c) => c.name === n)!;
  assert.deepEqual([by('lodash').kind, by('lodash').from, by('lodash').to, by('lodash').direct], ['updated', ['4.17.20'], '4.17.21', true]);
  assert.equal(by('ms').kind, 'added');
  assert.equal(by('github.com/pkg/errors').to, '0.9.1');
  assert.equal(by('django').to, '4.2.7');
  assert.ok(!r.changes.some((c) => c.name === 'debug'), 'unchanged in this commit');
  assert.deepEqual(r.unpinned, [{ name: 'flask', spec: '>=2', ecosystem: 'PyPI', file: 'requirements.txt' }]);
  // HEAD (commit three) still has lodash 4.17.21 and ms, and the go.mod is unchanged since.
  assert.equal(by('lodash').inHead, true);
  assert.equal(by('ms').inHead, true);
  assert.equal(by('github.com/pkg/errors').inHead, true);
});

test('dependencyReport: HEAD itself has no "still in HEAD" mark; uncommitted changes are read from disk', async () => {
  const head = await commitSession(dir, run('rev-parse', 'HEAD'), []);
  const r = await dependencyReport(head, { context });
  assert.deepEqual(r.changes.map((c) => [c.name, c.to, c.inHead]), [['debug', '4.3.5', undefined]]);

  write('package-lock.json', npmLock({ lodash: '4.17.21', debug: '4.3.5', ms: '2.1.3', chalk: '5.3.0' }, ['lodash', 'chalk']));
  try {
    const w = await dependencyReport(await workingSession(dir, []), { context });
    assert.deepEqual(w.changes.map((c) => [c.name, c.kind, c.direct]), [['chalk', 'added', true]]);
  } finally {
    run('checkout', '--', 'package-lock.json');
  }
});

test('dependencyReport: a change with no dependency files reads nothing', async () => {
  write('README.md', 'y\n');
  const sha = commit('docs');
  let asked = false;
  const r = await dependencyReport(await commitSession(dir, sha, []), {
    context: async () => {
      asked = true;
      return CTX;
    },
  });
  assert.deepEqual(r, { files: [], changes: [], unpinned: [] });
  assert.equal(asked, false, 'no configuration is read either');
});

const fakeEnv = (files: Record<string, string>, env: NodeJS.ProcessEnv = {}, platform: NodeJS.Platform = 'linux'): ContextEnv => ({
  env,
  home: '/home/u',
  platform,
  readFile: async (f) => {
    if (f in files) return files[f];
    throw Object.assign(new Error('missing'), { code: 'ENOENT' });
  },
});

test('dependencyReport: yarn, pnpm, Maven and Gradle files, and which settings each needs', async () => {
  const pom = (v: string) => `<project><groupId>com.acme</groupId><artifactId>a</artifactId><dependencies><dependency><groupId>org.slf4j</groupId><artifactId>slf4j-api</artifactId><version>${v}</version></dependency></dependencies></project>`;
  const yarn = (v: string) => `__metadata:\n  version: 8\n\n"ms@npm:^2":\n  version: ${v}\n  resolution: "ms@npm:${v}"\n`;
  const pnpm = (v: string) => `lockfileVersion: '9.0'\npackages:\n  debug@${v}:\n    resolution: {integrity: sha512-x}\n`;
  const all = (v: string) => {
    write('web/yarn.lock', yarn(v));
    write('site/pnpm-lock.yaml', pnpm(v));
    write('svc/pom.xml', pom(v));
    write('app/gradle.lockfile', `com.google.guava:guava:${v}=compileClasspath\n`);
  };
  all('1.0.0');
  commit('more locks');
  all('2.0.0');
  const sha = commit('more locks updated');
  let needs: Parameters<NonNullable<Parameters<typeof dependencyReport>[1]>['context'] & object>[0] | undefined;
  const r = await dependencyReport(await commitSession(dir, sha, []), { context: async (n) => ((needs = n), CTX) });
  assert.deepEqual(r.changes.map((c) => `${c.ecosystem} ${c.name} ${c.from} ${c.to} ${c.major} ${c.source.kind}`).sort(), [
    'Maven com.google.guava:guava 1.0.0 2.0.0 true public',
    'Maven org.slf4j:slf4j-api 1.0.0 2.0.0 true public',
    'npm debug 1.0.0 2.0.0 true public',
    'npm ms 1.0.0 2.0.0 true public',
  ]);
  assert.deepEqual([needs!.npmDirs.sort(), needs!.mavenDirs, needs!.gradleDirs, needs!.pip, needs!.nugetDirs], [['site', 'web'], ['svc'], ['app'], false, []]);
});

test('pipOtherIndex: PyPI alone is public; another index from the environment or pip.conf is not', async () => {
  assert.equal(await pipOtherIndex(fakeEnv({})), false);
  assert.equal(await pipOtherIndex(fakeEnv({}, { PIP_INDEX_URL: 'https://pypi.org/simple' })), false);
  assert.equal(await pipOtherIndex(fakeEnv({}, { PIP_EXTRA_INDEX_URL: 'https://pkgs.acme.dev/simple' })), true);
  assert.equal(await pipOtherIndex(fakeEnv({ '/home/u/.config/pip/pip.conf': '[global]\nindex-url = https://pkgs.acme.dev/simple\n' })), true);
  const unreadable: ContextEnv = { ...fakeEnv({}), readFile: async () => Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' })) };
  assert.equal(await pipOtherIndex(unreadable), true, "configuration that can't be read counts as another index");
});

test("goPrivatePatterns: the environment wins over Go's env file; unreadable is unknown", async () => {
  assert.deepEqual(await goPrivatePatterns(fakeEnv({})), []);
  assert.deepEqual(await goPrivatePatterns(fakeEnv({ '/home/u/.config/go/env': 'GOPRIVATE=github.com/acme,*.corp.dev\n' })), ['github.com/acme', '*.corp.dev']);
  assert.deepEqual(await goPrivatePatterns(fakeEnv({ '/home/u/.config/go/env': 'GOPRIVATE=github.com/acme\n' }, { GOPRIVATE: '', GONOSUMDB: 'x.dev' })), ['x.dev']);
  assert.deepEqual(await goPrivatePatterns(fakeEnv({ '/home/u/Library/Application Support/go/env': 'GONOPROXY=a.dev\n' }, {}, 'darwin')), ['a.dev']);
  const unreadable: ContextEnv = { ...fakeEnv({}), readFile: async () => Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' })) };
  assert.equal(await goPrivatePatterns(unreadable), undefined);
});

test('nugetOtherSource: nuget.org alone is public; another source in any NuGet.Config on the way is not', async () => {
  const cfg = (url: string) => `<configuration><packageSources><clear /><add key="a" value="${url}" /></packageSources></configuration>`;
  assert.equal(await nugetOtherSource(fakeEnv({}), '/r', ['src/App']), false);
  assert.equal(await nugetOtherSource(fakeEnv({ '/r/NuGet.Config': cfg('https://api.nuget.org/v3/index.json') }), '/r', []), false);
  assert.equal(await nugetOtherSource(fakeEnv({ '/r/src/nuget.config': cfg('https://pkgs.acme.dev/nuget/v3/index.json') }), '/r', ['src/App']), true);
  assert.equal(await nugetOtherSource(fakeEnv({ '/home/u/.nuget/NuGet/NuGet.Config': cfg('https://feed.acme.dev/') }), '/r', []), true);
  assert.equal(
    await nugetOtherSource(fakeEnv({ '/r/NuGet.Config': `<configuration><packageSources><!-- <add key="x" value="https://acme.dev" /> --></packageSources></configuration>` }), '/r', []),
    false,
    'a commented-out source does not count',
  );
});

test('nugetSourceValues reads comments as XML does, and an unclosed comment counts as another source', async () => {
  const wrap = (inner: string) => `<configuration>${inner}</configuration>`;
  assert.deepEqual(nugetSourceValues(wrap(`<packageSources><add key="a" value='https://a.dev/' /><add key="b" value="https://b.dev/" /></packageSources>`)), ['https://a.dev/', 'https://b.dev/']);
  // After a comment, what is left is read as XML reads it: the stray "--" and "-->" are text, the source is real.
  assert.deepEqual(nugetSourceValues(wrap(`<packageSources><!<!-- x -->-- <add key="p" value="https://private.acme.dev/" /> --></packageSources>`)), ['https://private.acme.dev/']);
  // Everything up to the first --> is one comment, as in XML.
  assert.deepEqual(nugetSourceValues(wrap(`<packageSources><!-- <!-- --> <add key="p" value="https://private.acme.dev/" /> --></packageSources>`)), ['https://private.acme.dev/']);
  assert.deepEqual(nugetSourceValues(wrap(`<!-- <packageSources> --><add key="x" value="https://not-a-source.dev/" />`)), []);
  assert.deepEqual(nugetSourceValues(wrap(`<packageSources /><add key="x" value="https://elsewhere.dev/" />`)), []);
  assert.equal(nugetSourceValues(wrap(`<packageSources><!-- <add key="p" value="https://private.acme.dev/" /></packageSources>`)), undefined);
  assert.equal(await nugetOtherSource(fakeEnv({ '/r/NuGet.Config': wrap('<packageSources><!-- never closed') }), '/r', []), true);
  const many = wrap(`<packageSources>${'<!-- c -->'.repeat(100_000)}<add key="a" value="https://api.nuget.org/v3/index.json" /></packageSources>`);
  assert.deepEqual(nugetSourceValues(many), ['https://api.nuget.org/v3/index.json']);
});

test('withoutXmlComments takes out each comment up to its first -->, once, and reports one left open', () => {
  assert.deepEqual(withoutXmlComments('a<!-- x -->b<!-- y -->c'), { text: 'abc', unclosed: false });
  assert.deepEqual(withoutXmlComments('<!<!-- x -->-- y -->'), { text: '<!-- y -->', unclosed: false }, 'leftovers stay text');
  assert.deepEqual(withoutXmlComments('a<!-- <!-- -->b-->'), { text: 'ab-->', unclosed: false });
  assert.deepEqual(withoutXmlComments('a<!-- open'), { text: 'a', unclosed: true });
  assert.equal(withoutXmlComments('<!---->'.repeat(100_000) + 'z').text, 'z');
});
