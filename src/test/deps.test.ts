import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  depFileKind,
  goPathMatches,
  parseCargoLock,
  parseGoMod,
  parseNpmLock,
  parseNugetLock,
  parseNugetProject,
  parsePoetryLock,
  parseRequirements,
  parseUvLock,
  tomlPackages,
  type SourceContext,
} from '../deps/parse';
import { diffPackages, isMajorChange, mergeChanges, newUnpinned } from '../deps/diff';
import { riskFloor, type DepChange } from '../shared/deps';

const CTX: SourceContext = { pipOtherIndex: false, goPrivate: [], nugetOtherSource: false, npmRegistries: { defaultPublic: true, privateScopes: [] }, mavenOtherRepo: false };

test('depFileKind: the files PR This reads, by name', () => {
  assert.equal(depFileKind('package-lock.json'), 'npm-lock');
  assert.equal(depFileKind('web/npm-shrinkwrap.json'), 'npm-lock');
  assert.equal(depFileKind('package.json'), undefined);
  assert.equal(depFileKind('poetry.lock'), 'poetry-lock');
  assert.equal(depFileKind('svc/uv.lock'), 'uv-lock');
  assert.equal(depFileKind('requirements.txt'), 'requirements');
  assert.equal(depFileKind('requirements-dev.txt'), 'requirements');
  assert.equal(depFileKind('requirements/prod.txt'), 'requirements');
  assert.equal(depFileKind('notes.txt'), undefined);
  assert.equal(depFileKind('go.mod'), 'go-mod');
  assert.equal(depFileKind('go.sum'), undefined);
  assert.equal(depFileKind('Cargo.lock'), 'cargo-lock');
  assert.equal(depFileKind('src/App/packages.lock.json'), 'nuget-lock');
  assert.equal(depFileKind('src/App/App.csproj'), 'nuget-project');
  assert.equal(depFileKind('Directory.Packages.props'), 'nuget-project');
  assert.equal(depFileKind('web/yarn.lock'), 'yarn-lock');
  assert.equal(depFileKind('pnpm-lock.yaml'), 'pnpm-lock');
  assert.equal(depFileKind('svc/pom.xml'), 'maven-pom');
  assert.equal(depFileKind('app/gradle.lockfile'), 'gradle-lock');
  assert.equal(depFileKind('buildscript-gradle.lockfile'), 'gradle-lock');
  assert.equal(depFileKind('gradle/dependency-locks/compileClasspath.lockfile'), 'gradle-lock');
  assert.equal(depFileKind('other.lockfile'), undefined);
});

test('npm lockfile v3: versions, direct dependencies, nesting, aliases, and where each came from', () => {
  const lock = JSON.stringify({
    name: 'app',
    lockfileVersion: 3,
    packages: {
      '': { name: 'app', dependencies: { lodash: '^4.17.0', 'my-alias': 'npm:real@^1' }, devDependencies: { '@acme/tools': '^2' } },
      'node_modules/lodash': { version: '4.17.20', resolved: 'https://registry.npmjs.org/lodash/-/lodash-4.17.20.tgz' },
      'node_modules/foo': { version: '1.0.0', resolved: 'https://registry.npmjs.org/foo/-/foo-1.0.0.tgz' },
      'node_modules/foo/node_modules/lodash': { version: '3.10.1', resolved: 'https://registry.npmjs.org/lodash/-/lodash-3.10.1.tgz' },
      'node_modules/my-alias': { name: 'real', version: '1.2.0', resolved: 'https://registry.npmjs.org/real/-/real-1.2.0.tgz' },
      'node_modules/@acme/tools': { version: '2.1.0', resolved: 'https://npm.acme.dev/@acme/tools/-/tools-2.1.0.tgz', dev: true },
      'node_modules/local': { version: '0.0.1', resolved: 'file:../local' },
      'node_modules/ws-pkg': { resolved: 'packages/ws-pkg', link: true },
      'packages/ws-pkg': { name: 'ws-pkg', version: '1.0.0' },
    },
  });
  const { packages } = parseNpmLock(lock);
  const by = (n: string, v: string) => packages.find((p) => p.name === n && p.version === v);
  assert.deepEqual(by('lodash', '4.17.20'), { name: 'lodash', version: '4.17.20', direct: true, source: { kind: 'public' } });
  assert.equal(by('lodash', '3.10.1')?.direct, false, 'nested copies are not direct');
  assert.equal(by('foo', '1.0.0')?.direct, false);
  assert.equal(by('real', '1.2.0')?.source.kind, 'public', 'an alias is checked under its real name');
  assert.deepEqual(by('@acme/tools', '2.1.0')?.source, { kind: 'private', why: 'resolved from npm.acme.dev' });
  assert.deepEqual(by('local', '0.0.1')?.source, { kind: 'private', why: 'resolved from a local path' });
  assert.ok(!packages.some((p) => p.name === 'ws-pkg'), 'workspaces and links are not dependencies');
});

test('npm lockfile v1 is read too; an unreadable lock gives nothing', () => {
  const lock = JSON.stringify({
    lockfileVersion: 1,
    dependencies: {
      a: { version: '1.0.0', resolved: 'https://registry.npmjs.org/a/-/a-1.0.0.tgz', dependencies: { b: { version: '2.0.0', resolved: 'https://registry.npmjs.org/b/-/b-2.0.0.tgz' } } },
      g: { version: 'github:x/y#abc' },
    },
  });
  const { packages } = parseNpmLock(lock);
  assert.deepEqual(packages.map((p) => `${p.name}@${p.version}`), ['a@1.0.0', 'b@2.0.0']);
  assert.deepEqual(parseNpmLock('{ not json').packages, []);
});

test('tomlPackages: string values, inline tables, sub-tables; arrays and other tables are skipped', () => {
  const t = tomlPackages(`
# comment
[[package]]
name = "serde"   # trailing comment
version = "1.0.200"
source = "registry+https://github.com/rust-lang/crates.io-index"
dependencies = [
 "serde_derive",
]

[[package]]
name = 'x'
version = "0.1.0"
source = { registry = "https://pypi.org/simple" }
wheels = [
  { url = "https://files/x.whl", hash = "sha256:1" },
]

[package.source]
type = "legacy"
url = "https://pkgs.acme.dev/simple"

[metadata]
name = "not a package"
`);
  assert.equal(t.length, 2);
  assert.equal(t[0].name, 'serde');
  assert.equal(t[0].version, '1.0.200');
  assert.equal(t[0].dependencies, undefined);
  assert.deepEqual(t[1].source, { registry: 'https://pypi.org/simple', type: 'legacy', url: 'https://pkgs.acme.dev/simple' });
});

test('Cargo.lock: crates.io is public, git and other registries are private, workspace crates are skipped', () => {
  const { packages } = parseCargoLock(`
version = 4

[[package]]
name = "app"
version = "0.1.0"

[[package]]
name = "serde"
version = "1.0.200"
source = "registry+https://github.com/rust-lang/crates.io-index"

[[package]]
name = "fast"
version = "0.3.0"
source = "sparse+https://index.crates.io/"

[[package]]
name = "inhouse"
version = "1.0.0"
source = "git+https://git.acme.dev/inhouse?rev=abc#abc"

[[package]]
name = "mirror"
version = "2.0.0"
source = "sparse+https://cargo.acme.dev/index/"
`);
  assert.deepEqual(
    packages.map((p) => [p.name, p.source.kind === 'public' ? 'public' : p.source.why]),
    [
      ['serde', 'public'],
      ['fast', 'public'],
      ['inhouse', 'from git'],
      ['mirror', 'from cargo.acme.dev'],
    ],
  );
});

test('poetry.lock and uv.lock: names normalized, PyPI public, other sources private, the project itself skipped', () => {
  const poetry = parsePoetryLock(`
[[package]]
name = "Django_Rest.Framework"
version = "3.15.1"
description = "x"

[package.dependencies]
django = ">=4.2"

[[package]]
name = "acme-utils"
version = "0.4.0"

[package.source]
type = "legacy"
url = "https://pkgs.acme.dev/simple"
reference = "acme"

[[package]]
name = "localpkg"
version = "0.1.0"

[package.source]
type = "directory"
url = "../localpkg"
`);
  assert.deepEqual(
    poetry.packages.map((p) => [p.name, p.version, p.source.kind]),
    [
      ['django-rest-framework', '3.15.1', 'public'],
      ['acme-utils', '0.4.0', 'private'],
    ],
  );
  const uv = parseUvLock(`
version = 1

[[package]]
name = "myapp"
version = "0.1.0"
source = { editable = "." }

[[package]]
name = "requests"
version = "2.31.0"
source = { registry = "https://pypi.org/simple" }

[[package]]
name = "corp"
version = "1.0.0"
source = { registry = "https://pypi.acme.dev/simple" }

[[package]]
name = "gitdep"
version = "0.2.0"
source = { git = "https://github.com/x/gitdep?rev=1#1" }
`);
  assert.deepEqual(
    uv.packages.map((p) => [p.name, p.source.kind === 'public' ? 'public' : p.source.why]),
    [
      ['requests', 'public'],
      ['corp', 'from pypi.acme.dev'],
      ['gitdep', 'from git'],
    ],
  );
});

test('requirements.txt: == pins are versions, ranges are unpinned, options and addresses are skipped', () => {
  const r = parseRequirements(
    [
      '# deps',
      'Django==4.2.7  # web',
      'requests[socks] == 2.31.0 ; python_version >= "3.8" \\',
      '    --hash=sha256:abc',
      'flask>=2.0',
      'numpy',
      '-r other.txt',
      '-e ./local',
      'pkg @ https://example.com/pkg.whl',
      'git+https://github.com/x/y.git',
    ].join('\n'),
    CTX,
  );
  assert.deepEqual(r.packages.map((p) => `${p.name}@${p.version}`), ['django@4.2.7', 'requests@2.31.0']);
  assert.ok(r.packages.every((p) => p.direct && p.source.kind === 'public'));
  assert.deepEqual(r.unpinned, [{ name: 'flask', spec: '>=2.0' }]);
  const withIndex = parseRequirements('--extra-index-url https://pkgs.acme.dev/simple\nacme==1.0\n', CTX);
  assert.equal(withIndex.packages[0].source.kind, 'private', 'another index in the file makes every package private');
  assert.equal(parseRequirements('x==1\n', { ...CTX, pipOtherIndex: true }).packages[0].source.kind, 'private', 'and so does pip configuration');
});

test('go.mod: require lines and blocks, indirect, replace, GOPRIVATE; versions without the v', () => {
  const mod = `module example.com/app

go 1.22

require github.com/pkg/errors v0.9.1

require (
	golang.org/x/net v0.20.0 // indirect
	github.com/acme/internal v1.2.0
	gopkg.in/yaml.v3 v3.0.1
)

replace gopkg.in/yaml.v3 => ../yaml
`;
  const { packages } = parseGoMod(mod, { ...CTX, goPrivate: ['github.com/acme'] });
  assert.deepEqual(
    packages.map((p) => [p.name, p.version, p.direct, p.source.kind === 'public' ? 'public' : p.source.why]),
    [
      ['github.com/pkg/errors', '0.9.1', true, 'public'],
      ['golang.org/x/net', '0.20.0', false, 'public'],
      ['github.com/acme/internal', '1.2.0', true, 'matches GOPRIVATE, GONOPROXY or GONOSUMDB'],
      ['gopkg.in/yaml.v3', '3.0.1', true, 'replaced in go.mod'],
    ],
  );
  const unknown = parseGoMod(mod, { ...CTX, goPrivate: undefined });
  assert.ok(unknown.packages.every((p) => p.source.kind === 'private'), "with GOPRIVATE unknown, nothing counts as public");
});

test('goPathMatches follows Go: globs over leading path elements', () => {
  assert.ok(goPathMatches('github.com/acme', 'github.com/acme/x/y'));
  assert.ok(goPathMatches('*.corp.example.com', 'git.corp.example.com/team/repo'));
  assert.ok(goPathMatches('github.com/a?me', 'github.com/acme/x'));
  assert.ok(!goPathMatches('github.com/acme', 'github.com/acmecorp/x'));
  assert.ok(!goPathMatches('github.com/*/private', 'github.com/acme/public'));
});

test('NuGet: packages.lock.json and project files; exact versions only; another source makes them private', () => {
  const lock = parseNugetLock(
    '\uFEFF' +
      JSON.stringify({
        version: 1,
        dependencies: {
          'net8.0': {
            'Newtonsoft.Json': { type: 'Direct', requested: '[13.0.1, )', resolved: '13.0.1' },
            'System.Memory': { type: 'Transitive', resolved: '4.5.5' },
            'App.Core': { type: 'Project' },
          },
          'net6.0': { 'Newtonsoft.Json': { type: 'Direct', resolved: '13.0.1' } },
        },
      }),
    CTX,
  );
  assert.deepEqual(lock.packages.map((p) => `${p.name}@${p.version}:${p.direct}`), ['Newtonsoft.Json@13.0.1:true', 'System.Memory@4.5.5:false']);
  const proj = parseNugetProject(
    `<Project Sdk="Microsoft.NET.Sdk">
  <ItemGroup>
    <PackageReference Include="Serilog" Version="3.1.1" />
    <PackageReference Version="[2.0.0]" Include="Exact" />
    <PackageReference Include="Ranged" Version="[1.0,2.0)" />
    <PackageReference Include="Floating" Version="1.*" />
    <PackageReference Include="Central" />
    <PackageReference Include="Nested"><Version>5.0.0</Version></PackageReference>
    <!-- <PackageReference Include="Commented" Version="1.0.0" /> -->
  </ItemGroup>
</Project>`,
    { ...CTX, nugetOtherSource: true },
  );
  assert.deepEqual(proj.packages.map((p) => `${p.name}@${p.version}`), ['Serilog@3.1.1', 'Exact@2.0.0', 'Nested@5.0.0']);
  assert.ok(proj.packages.every((p) => p.source.kind === 'private'));
  assert.deepEqual(proj.unpinned.map((u) => u.name), ['Ranged', 'Floating']);
  const props = parseNugetProject('<Project><ItemGroup><PackageVersion Include="Polly" Version="8.2.0" /></ItemGroup></Project>', CTX);
  assert.deepEqual(props.packages.map((p) => `${p.name}@${p.version}:${p.direct}`), ['Polly@8.2.0:false']);
});

test('diffPackages: added, updated (with major), removed, and a second version next to an existing one', () => {
  const pub = { kind: 'public' } as const;
  const before = {
    packages: [
      { name: 'a', version: '1.0.0', direct: true, source: pub },
      { name: 'b', version: '2.3.0', direct: true, source: pub },
      { name: 'c', version: '0.4.1', source: pub },
      { name: 'gone', version: '1.0.0', direct: false, source: pub },
      { name: 'same', version: '1.0.0', source: pub },
    ],
    unpinned: [],
  };
  const after = {
    packages: [
      { name: 'a', version: '1.0.0', direct: true, source: pub },
      { name: 'a', version: '1.1.0', direct: false, source: pub },
      { name: 'b', version: '3.0.0', direct: true, source: pub },
      { name: 'c', version: '0.5.0', source: pub },
      { name: 'new', version: '0.1.0', direct: true, source: pub },
      { name: 'same', version: '1.0.0', source: pub },
    ],
    unpinned: [],
  };
  const d = diffPackages('package-lock.json', 'npm', before, after);
  const by = (n: string) => d.filter((c) => c.name === n);
  assert.deepEqual(by('a').map((c) => [c.kind, c.to]), [['added', '1.1.0']]);
  assert.deepEqual(by('b').map((c) => [c.kind, c.from, c.to, c.major]), [['updated', ['2.3.0'], '3.0.0', true]]);
  assert.equal(by('c')[0].major, true, 'a 0.x minor bump counts as major');
  assert.deepEqual(by('gone').map((c) => [c.kind, c.from, c.to]), [['removed', ['1.0.0'], undefined]]);
  assert.deepEqual(by('new').map((c) => c.kind), ['added']);
  assert.equal(by('same').length, 0);
  assert.deepEqual(diffPackages('f', 'npm', undefined, { packages: [{ name: 'x', version: '1', source: pub }], unpinned: [] }).map((c) => c.kind), ['added'], 'a new lock file adds everything');
});

test('isMajorChange', () => {
  assert.ok(isMajorChange('1.9.0', '2.0.0'));
  assert.ok(isMajorChange('v1.2.3', 'v2.0.0'));
  assert.ok(!isMajorChange('1.2.3', '1.3.0'));
  assert.ok(isMajorChange('0.2.0', '0.3.0'));
  assert.ok(!isMajorChange('0.2.0', '0.2.5'));
  assert.ok(!isMajorChange('abc', '1.0.0'));
});

test('mergeChanges: one entry per package and version across files, direct first', () => {
  const pub = { kind: 'public' } as const;
  const lock: DepChange[] = [{ ecosystem: 'NuGet', name: 'Serilog', kind: 'updated', from: ['3.0.0'], to: '3.1.1', direct: true, source: pub, file: 'packages.lock.json' }];
  const proj: DepChange[] = [
    { ecosystem: 'NuGet', name: 'serilog', kind: 'updated', from: ['3.0.0'], to: '3.1.1', direct: true, source: pub, file: 'App.csproj' },
    { ecosystem: 'NuGet', name: 'Other', kind: 'added', to: '1.0.0', direct: false, source: pub, file: 'App.csproj' },
  ];
  const merged = mergeChanges([lock, proj]);
  assert.deepEqual(merged.map((c) => `${c.name}:${c.file}`), ['Serilog:packages.lock.json', 'Other:App.csproj']);
});

test('newUnpinned: only ranges the change introduces', () => {
  const u = newUnpinned('requirements.txt', 'PyPI', { packages: [], unpinned: [{ name: 'flask', spec: '>=2.0' }] }, { packages: [], unpinned: [{ name: 'flask', spec: '>=2.0' }, { name: 'click', spec: '~=8.1' }] });
  assert.deepEqual(u, [{ name: 'click', spec: '~=8.1', ecosystem: 'PyPI', file: 'requirements.txt' }]);
});

test('riskFloor: high or critical advisories make a change high risk, medium makes it medium', () => {
  const pub = { kind: 'public' } as const;
  const adv = (id: string, severity: 'critical' | 'high' | 'medium' | 'low') => ({ id, aliases: [], severity, summary: '', fixed: [] });
  const base = { ecosystem: 'npm' as const, kind: 'updated' as const, source: pub, file: 'package-lock.json' };
  assert.equal(riskFloor([{ ...base, name: 'a', to: '1', advisories: [adv('GHSA-1', 'low')] }]), undefined);
  assert.equal(riskFloor([{ ...base, name: 'a', to: '1', advisories: [adv('GHSA-1', 'medium')] }])?.level, 'medium');
  const f = riskFloor([
    { ...base, name: 'a', to: '1', advisories: [adv('GHSA-1', 'medium')] },
    { ...base, name: 'b', to: '2', advisories: [adv('GHSA-2', 'critical')] },
  ]);
  assert.equal(f?.level, 'high');
  assert.match(f!.reasons[1], /Brings in b 2, known vulnerable \(critical: GHSA-2\)/);
});
