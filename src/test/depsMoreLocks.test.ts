// yarn.lock, pnpm-lock.yaml, pom.xml and Gradle lock files (step 3): what each reader finds, and that a package counts
// as public only when its file or this computer's settings show it. The shapes follow real files.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseDepFile, type DepFileKind, type SourceContext } from '../deps/parse';
import { gradleOther, mavenOtherRepo, npmRegistries, nugetOtherSource, type ContextEnv } from '../deps/context';
import { matchesPrivatePattern } from '../deps/check';
import { parseYaml, parseYamlDocuments } from '../deps/yaml';
import { parseXml } from '../deps/xml';

const CTX: SourceContext = { pipOtherIndex: false, goPrivate: [], nugetOtherSource: false, npmRegistries: { defaultPublic: true, privateScopes: ['@acme'] }, mavenOtherRepo: false };
/** `name@version`, with `*` for direct and the reason for a package that may be private. */
const read = (kind: DepFileKind, text: string, ctx: Partial<SourceContext> = {}) =>
  parseDepFile(kind, text, { ...CTX, ...ctx }).packages.map((p) => `${p.name}@${p.version}${p.direct ? '*' : ''}${p.source.kind === 'private' ? ` (${p.source.why})` : ''}`);

test('yarn.lock from Yarn 1: the address of each package says whether it is public', () => {
  const lock = `# yarn lockfile v1


"@babel/core@^7.0.0", "@babel/core@^7.1.0":
  version "7.1.2"
  resolved "https://registry.yarnpkg.com/@babel/core/-/core-7.1.2.tgz#abc"
  integrity sha512-x
  dependencies:
    lodash "^4"
    version "^1.0.0"

lodash@^4:
  version "4.17.21"
  resolved "https://registry.npmjs.org/lodash/-/lodash-4.17.21.tgz#abc"

"mine@npm:real@^1":
  version "1.2.0"
  resolved "https://registry.yarnpkg.com/real/-/real-1.2.0.tgz"

"@acme/ui@^2":
  version "2.0.0"
  resolved "https://user:secret@npm.acme.dev/@acme/ui/-/ui-2.0.0.tgz"

"tool@git+https://github.com/x/tool.git":
  version "0.1.0"
  resolved "git+https://github.com/x/tool.git#abc"

"local@file:./local":
  version "0.0.0"
`;
  const expected = [
    '@babel/core@7.1.2',
    'lodash@4.17.21',
    'real@1.2.0',
    '@acme/ui@2.0.0 (resolved from npm.acme.dev)',
    'tool@0.1.0 (resolved from git)',
    'local@0.0.0 (the lock file gives no registry address for it)',
  ];
  assert.deepEqual(read('yarn-lock', lock), expected);
  assert.deepEqual(read('yarn-lock', lock.replace(/\n/g, '\r\n')), expected, 'with Windows line endings');
});

test('yarn.lock from Yarn 2+: direct dependencies, and registries from the settings', () => {
  const lock = `__metadata:
  version: 8
  cacheKey: 10c0

"lodash@npm:^4.17.20, lodash@npm:^4.17.21":
  version: 4.17.21
  resolution: "lodash@npm:4.17.21"
  checksum: 10c0/x
  languageName: node
  linkType: hard

"@acme/ui@npm:^2":
  version: 2.0.0
  resolution: "@acme/ui@npm:2.0.0"

"mirror@npm:^1":
  version: 1.0.0
  resolution: "mirror@npm:1.0.0::__archiveUrl=https%3A%2F%2Fnpm.acme.dev%2Fmirror-1.0.0.tgz"

"typescript@npm:^5":
  version: 5.0.0
  resolution: "typescript@npm:5.0.0"

"typescript@patch:typescript@npm%3A^5#optional!builtin<compat/typescript>":
  version: 5.0.0
  resolution: "typescript@patch:typescript@npm%3A5.0.0#optional!builtin<compat/typescript>::version=5.0.0&hash=1"

"tool@https://github.com/x/tool.git#commit=abc":
  version: 0.1.0
  resolution: "tool@https://github.com/x/tool.git#commit=abc"

"@jsr/std__path@npm:^1":
  version: 1.0.0
  resolution: "@jsr/std__path@npm:1.0.0"

"app@workspace:.":
  version: 0.0.0-use.local
  resolution: "app@workspace:."
  dependencies:
    lodash: "npm:^4.17.21"
    typescript: ^5
  languageName: unknown
  linkType: soft
`;
  assert.deepEqual(read('yarn-lock', lock), [
    'lodash@4.17.21*',
    '@acme/ui@2.0.0 (@acme is set to another registry)',
    'mirror@1.0.0 (resolved from npm.acme.dev)',
    'typescript@5.0.0*',
    'tool@0.1.0 (resolved from git)',
    '@jsr/std__path@1.0.0 (from npm.jsr.io)',
  ]);
  assert.match(read('yarn-lock', lock, { npmRegistries: { defaultPublic: false, privateScopes: [] } })[0], /another npm registry is set up/);
  assert.match(read('yarn-lock', lock, { npmRegistries: undefined })[0], /couldn't be read/);
  // Keys over 1,024 characters are written another way.
  const long = Array.from({ length: 80 }, (_, i) => `lodash@npm:^4.17.${i}`).join(', ');
  assert.deepEqual(read('yarn-lock', `__metadata:\n  version: 8\n\n? "${long}"\n:\n  version: 4.17.21\n  resolution: "lodash@npm:4.17.21"\n\n"ms@npm:^2":\n  version: 2.1.3\n  resolution: "ms@npm:2.1.3"\n`), ['lodash@4.17.21', 'ms@2.1.3']);
});

test('pnpm-lock.yaml: lockfile versions 5, 6 and 9, peers, aliases, and other sources', () => {
  const v5 = `lockfileVersion: 5.4
specifiers:
  react: ^18
dependencies:
  react: 18.2.0
packages:
  /@babel/core/7.21.0:
    resolution: {integrity: sha512-x}
  /react-dom/18.2.0_react@18.2.0:
    resolution: {integrity: sha512-x}
  /react/18.2.0:
    resolution: {integrity: sha512-x}
  npm.acme.dev/billing/1.0.0:
    resolution: {integrity: sha512-x, registry: https://npm.acme.dev/, tarball: https://npm.acme.dev/billing.tgz}
    name: billing
    version: 1.0.0
`;
  assert.deepEqual(read('pnpm-lock', v5), ['@babel/core@7.21.0', 'react-dom@18.2.0', 'react@18.2.0*', 'billing@1.0.0 (resolved from npm.acme.dev)']);
  const v6 = `lockfileVersion: '6.0'
dependencies:
  react-dom:
    specifier: ^18
    version: 18.2.0(react@18.2.0)
packages:
  /react-dom@18.2.0(react@18.2.0):
    resolution: {integrity: sha512-x}
    peerDependencies:
      react: ^18.2.0
    dependencies:
      loose-envify: 1.4.0
    dev: false
  /@acme/ui@2.0.0:
    resolution: {integrity: sha512-x}
`;
  assert.deepEqual(read('pnpm-lock', v6), ['react-dom@18.2.0*', '@acme/ui@2.0.0 (@acme is set to another registry)']);
  // Two documents: pnpm's own tools, then the project.
  const v9 = `---
lockfileVersion: '9.0'
importers:
  .:
    packageManagerDependencies:
      pnpm:
        specifier: 12.0.0
        version: 12.0.0
packages:
  pnpm@12.0.0:
    resolution: {integrity: sha512-x}
---
lockfileVersion: '9.0'
importers:
  .:
    dependencies:
      mine:
        specifier: npm:real@^1
        version: real@1.2.0
  packages/a:
    devDependencies:
      '@types/node':
        specifier: ^22
        version: 22.1.0
      b:
        specifier: workspace:*
        version: link:../b
packages:
  '@types/node@22.1.0':
    resolution: {integrity: sha512-x}
    engines: {node: '>=18'}
    deprecated: |-
      Not a package:
        really@1.0.0: {}
  real@1.2.0:
    resolution: {integrity: sha512-x}
  jquery@work:3.7.1:
    resolution: {integrity: sha512-x}
  tool@https://codeload.github.com/x/tool/tar.gz/abc:
    resolution: {tarball: https://codeload.github.com/x/tool/tar.gz/abc}
    version: 0.1.0
  local@file:../local:
    resolution: {directory: ../local, type: directory}
snapshots:
  '@types/node@22.1.0': {}
  real@1.2.0(x@1.0.0):
    dependencies:
      x: 1.0.0
`;
  assert.deepEqual(read('pnpm-lock', v9), [
    'pnpm@12.0.0*',
    '@types/node@22.1.0*',
    'real@1.2.0*',
    'jquery@3.7.1 (the lock file shows another source for it)',
    'tool@0.1.0 (resolved from codeload.github.com)',
  ]);
  assert.equal(parseDepFile('pnpm-lock', v9, CTX).note, undefined);
  assert.match(parseDepFile('pnpm-lock', '---\nlockfileVersion: \'9.0\'\n---\n{\n\t"lockfileVersion": "13.0",\n}\n', CTX).note!, /format 13\.0 isn't read yet/);
});

test('pom.xml: properties, managed versions, plugins, and what a parent or BOM decides', () => {
  const pom = `<?xml version="1.0"?>
<!DOCTYPE project>
<project xmlns="http://maven.apache.org/POM/4.0.0">
  <parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>3.2.0</version></parent>
  <groupId>com.acme.shop</groupId><artifactId>web</artifactId><version>1.0-SNAPSHOT</version>
  <properties><jackson.version>2.15.2</jackson.version><alias>\${jackson.version}</alias><loop>\${loop}</loop></properties>
  <!-- <dependency><groupId>old</groupId><artifactId>gone</artifactId><version>1</version></dependency> -->
  <dependencyManagement><dependencies>
    <dependency><groupId>com.fasterxml.jackson.core</groupId><artifactId>jackson-databind</artifactId><version>\${alias}</version></dependency>
    <dependency><groupId>org.junit</groupId><artifactId>junit-bom</artifactId><version>5.10.0</version><type>pom</type><scope>import</scope></dependency>
  </dependencies></dependencyManagement>
  <dependencies>
    <dependency><groupId>com.fasterxml.jackson.core</groupId><artifactId>jackson-databind</artifactId>
      <exclusions><exclusion><groupId>commons-logging</groupId><artifactId>commons-logging</artifactId></exclusion></exclusions></dependency>
    <dependency><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-web</artifactId></dependency>
    <dependency><groupId>com.google.guava</groupId><artifactId>guava</artifactId><version>[31.1-jre]</version></dependency>
    <dependency><groupId>org.ranged</groupId><artifactId>lib</artifactId><version>[1.0,2.0)</version></dependency>
    <dependency><groupId>org.unknown</groupId><artifactId>lib</artifactId><version>\${elsewhere}</version></dependency>
    <dependency><groupId>org.looped</groupId><artifactId>lib</artifactId><version>\${loop}</version></dependency>
    <dependency><groupId>com.acme.shop</groupId><artifactId>core</artifactId><version>\${project.version}</version></dependency>
    <dependency><groupId>com.acme.billing</groupId><artifactId>client</artifactId><version>4.0</version></dependency>
    <dependency><groupId>org.next</groupId><artifactId>lib</artifactId><version>2.0-SNAPSHOT</version></dependency>
    <dependency><groupId>vendor</groupId><artifactId>jar</artifactId><version>1</version><scope>system</scope></dependency>
  </dependencies>
  <build><plugins><plugin><artifactId>maven-compiler-plugin</artifactId><version>3.11.0</version></plugin><plugin><artifactId>maven-jar-plugin</artifactId></plugin></plugins></build>
  <distributionManagement><repository><id>r</id><url>https://nexus.acme.dev/releases</url></repository></distributionManagement>
</project>`;
  assert.deepEqual(read('maven-pom', pom).sort(), [
    'com.acme.billing:client@4.0* (in this project\'s own group)',
    'com.fasterxml.jackson.core:jackson-databind@2.15.2*',
    'com.google.guava:guava@31.1-jre*',
    'org.apache.maven.plugins:maven-compiler-plugin@3.11.0*',
    'org.junit:junit-bom@5.10.0',
    'org.next:lib@2.0-SNAPSHOT* (an unreleased snapshot)',
    'org.springframework.boot:spring-boot-starter-parent@3.2.0*',
    'vendor:jar@1* (a file on this computer)',
  ]);
  assert.deepEqual(parseDepFile('maven-pom', pom, CTX).unpinned.map((u) => `${u.name} ${u.spec}`).sort(), [
    'org.looped:lib ${loop}',
    'org.ranged:lib [1.0,2.0)',
    'org.springframework.boot:spring-boot-starter-web (version set by a parent or BOM)',
    'org.unknown:lib ${elsewhere}',
  ]);

  // A repository in the POM, or in the settings, makes everything private.
  const repo = (url: string) => pom.replace('<dependencyManagement>', `<repositories><repository><url>${url}</url></repository></repositories><dependencyManagement>`);
  const priv = (lines: string[]) => lines.filter((l) => l.includes('(')).length;
  assert.equal(priv(read('maven-pom', repo('https://nexus.acme.dev/all'))), 8);
  assert.equal(priv(read('maven-pom', repo('https://repo.maven.apache.org/maven2'))), 3);
  assert.equal(priv(read('maven-pom', pom, { mavenOtherRepo: true })), 8);
  // A module that takes its group from its parent still has a group of its own.
  const child = '<project><parent><groupId>com.acme</groupId><artifactId>p</artifactId><version>1</version></parent><artifactId>m</artifactId><dependencies><dependency><groupId>com.acme</groupId><artifactId>core</artifactId><version>1.0</version></dependency></dependencies></project>';
  assert.equal(priv(read('maven-pom', child)), 2);
  assert.deepEqual(read('maven-pom', pom.replace('</build>', '')), [], 'a broken file gives nothing');
});

test('Gradle lock files, one for all configurations or one each', () => {
  const lock = '# This is a Gradle generated file for dependency locking.\ncom.google.guava:guava:31.1-jre=compileClasspath,runtimeClasspath\norg.slf4j:slf4j-api:2.0.9\nempty=annotationProcessor\n';
  assert.deepEqual(read('gradle-lock', lock), ['com.google.guava:guava@31.1-jre', 'org.slf4j:slf4j-api@2.0.9']);
  assert.deepEqual(read('gradle-lock', lock, { gradleOther: 'why' })[0], 'com.google.guava:guava@31.1-jre (why)');
});

test('private patterns cover a Maven package by its group', () => {
  for (const p of ['com.acme.*', 'com.acme', 'com.acme:*', 'com.acme:lib', '*:lib']) assert.ok(matchesPrivatePattern('com.acme:lib', [p]), p);
  assert.ok(matchesPrivatePattern('com.acme.web:lib', ['com.acme.*']));
  for (const p of ['com.acm', 'com.acme.web', 'lib']) assert.ok(!matchesPrivatePattern('com.acme:lib', [p]), p);
});

const env = (files: Record<string, string>, vars: Record<string, string> = {}): ContextEnv => ({
  env: vars,
  home: '/home/u',
  platform: 'linux',
  readFile: async (f) => files[f] ?? Promise.reject(Object.assign(new Error('missing'), { code: 'ENOENT' })),
});
const denied: ContextEnv = { ...env({}), readFile: async () => Promise.reject(Object.assign(new Error('denied'), { code: 'EACCES' })) };

test('npmRegistries: any other registry set up anywhere counts; unreadable is unknown', async () => {
  const at = (files: Record<string, string>, vars?: Record<string, string>) => npmRegistries(env(files, vars), '/w/r', ['web']);
  const none = { defaultPublic: true, privateScopes: [] };
  const other = { defaultPublic: false, privateScopes: [] };
  const acme = { defaultPublic: true, privateScopes: ['@acme'] };
  assert.deepEqual(await at({}), none);
  assert.deepEqual(await at({ '/w/r/.npmrc': 'registry=https://registry.npmjs.org/\n; registry=https://npm.acme.dev/\n//npm.acme.dev/:_authToken=x\n' }), none);
  for (const f of ['/w/r/web/.npmrc', '/w/r/.npmrc', '/w/.npmrc', '/home/u/.npmrc', '/home/u/.config/pnpm/rc']) assert.deepEqual(await at({ [f]: 'registry = "https://npm.acme.dev/"\n' }), other, f);
  assert.deepEqual(await at({ '/w/r/.npmrc': 'registry=${REGISTRY}\n' }), other, "a value that isn't known here");
  assert.deepEqual(await at({ '/w/r/.npmrc': '@Acme:registry=https://npm.acme.dev/\n' }), acme);
  assert.deepEqual(await at({}, { npm_config_registry: 'https://npm.acme.dev' }), other);
  assert.deepEqual(await at({}, { YARN_NPM_REGISTRY_SERVER: 'https://npm.acme.dev' }), other);
  assert.deepEqual(await at({ '/x/rc': 'registry=https://npm.acme.dev\n' }, { NPM_CONFIG_USERCONFIG: '/x/rc' }), other);

  assert.deepEqual(await at({ '/w/r/.yarnrc.yml': 'nodeLinker: node-modules\nnpmScopes:\n  acme:\n    npmRegistryServer: "https://npm.acme.dev"\n' }), acme);
  assert.deepEqual(await at({ '/w/r/.yarnrc.yml': 'npmRegistryServer: "https://npm.acme.dev"\n' }), other);
  assert.deepEqual(await at({ '/w/r/.yarnrc.yml': 'npmScopes: {acme: {npmRegistryServer: "https://npm.acme.dev"}}\n' }), other, "written in a way that isn't followed");
  assert.deepEqual(await at({ '/w/r/pnpm-workspace.yaml': "packages:\n  - 'a/*'\nregistries:\n  default: https://registry.npmjs.org/\n  '@acme': https://npm.acme.dev/\n" }), acme);
  assert.deepEqual(await at({ '/w/r/pnpm-workspace.yaml': 'registries:\n  default: https://npm.acme.dev/\n' }), other);
  assert.equal(await npmRegistries(denied, '/w/r', []), undefined);
});

test('mavenOtherRepo: settings, mirrors, POMs above, and options that name another settings file', async () => {
  const at = (files: Record<string, string>, vars?: Record<string, string>) => mavenOtherRepo(env(files, vars), '/r', ['svc/a']);
  const mirror = (url: string) => `<settings><mirrors><mirror><id>m</id><mirrorOf>*</mirrorOf><url>${url}</url></mirror></mirrors></settings>`;
  const profile = '<settings><profiles><profile><id>x</id><repositories><repository><url>https://nexus.acme.dev</url></repository></repositories></profile></profiles></settings>';
  assert.equal(await at({}), false);
  assert.equal(await at({ '/home/u/.m2/settings.xml': '<settings><servers><server><id>x</id></server></servers></settings>' }), false);
  assert.equal(await at({ '/home/u/.m2/settings.xml': mirror('https://nexus.acme.dev') }), true);
  assert.equal(await at({ '/home/u/.m2/settings.xml': profile }), true);
  assert.equal(await at({ '/home/u/.m2/settings.xml': '<settings><mirrors>' }), true, 'broken settings');
  assert.equal(await at({ '/mvn/conf/settings.xml': mirror('http://0.0.0.0/') }, { MAVEN_HOME: '/mvn' }), false, "Maven's own blocker");
  assert.equal(await at({ '/r/svc/pom.xml': '<project><repositories><repository><url>https://nexus.acme.dev</url></repository></repositories></project>' }), true);
  assert.equal(await at({ '/r/.mvn/maven.config': '-T4\n--settings\nci.xml\n' }), true);
  assert.equal(await at({ '/r/.mvn/maven.config': '-T4\n-DskipTests\n' }), false);
  assert.equal(await mavenOtherRepo(denied, '/r', []), true);
});

test('gradleOther: public only when the build files plainly name public repositories', async () => {
  const at = (files: Record<string, string>) => gradleOther(env(files), '/r', ['app']);
  const repos = (body: string) => ({ '/r/settings.gradle.kts': `dependencyResolutionManagement { repositories { ${body} } }` });
  for (const ok of ['mavenCentral()', 'google()\n mavenCentral()', 'maven { url = uri("https://repo1.maven.org/maven2/") }', 'maven("https://plugins.gradle.org/m2/")', "mavenCentral() // not https://nexus.acme.dev, see maven { url 'x' }"]) assert.equal(await at(repos(ok)), undefined, ok);
  for (const bad of [
    '',
    '// mavenCentral()',
    'mavenLocal()\n mavenCentral()',
    'mavenCentral()\n maven { url "https://nexus.acme.dev" }',
    'mavenCentral()\n maven { url = internal }\n maven { url "https://repo1.maven.org/maven2" }',
    'maven { name = "x"; url = uri("https://nexus.acme.dev") }',
    'mavenCentral { url = uri("https://nexus.acme.dev") }',
    'mavenCentral()\n apply from: "repos.gradle"',
  ])
    assert.ok(await at(repos(bad)), bad);
  assert.ok(await at({}), 'nothing declared');
  assert.ok(await at({ ...repos('mavenCentral()'), '/home/u/.gradle/init.gradle': '' }));
  assert.ok(await at({ ...repos('mavenCentral()'), '/r/buildSrc': '' }));
  assert.ok(await at({ ...repos('mavenCentral()'), '/r/app/build.gradle': 'repositories { maven { url "https://nexus.acme.dev" } }' }));
  assert.ok(await gradleOther(denied, '/r', []));
});

test('nugetOtherSource also reads a NuGet.Config above the repository, as NuGet does', async () => {
  const cfg = '<configuration><packageSources><add key="a" value="https://feed.acme.dev/" /></packageSources></configuration>';
  assert.equal(await nugetOtherSource(env({ '/w/nuget.config': cfg }), '/w/r', ['src']), true);
});

test('the YAML and XML readers stay fast and safe on hostile input', () => {
  assert.equal(parseYaml('__proto__:\n  polluted: yes\n').size, 1);
  assert.equal(({} as { polluted?: string }).polluted, undefined);
  assert.equal(parseYamlDocuments('a: 1\n---\nb: 2\n').length, 2);
  assert.equal(parseXml('<a>'.repeat(5000)), undefined, 'too deep');
  assert.equal(parseXml('<a><b></a></b>'), undefined);
  assert.equal(parseXml('<a><!-- open</a>'), undefined);
  assert.equal(parseXml('<a x=">"><![CDATA[<b>]]>&amp;</a>')?.text, '<b>&');
  const started = performance.now();
  const n = 200_000;
  for (const s of ['a: {'.repeat(n / 4), 'a:'.repeat(n / 2), '"'.repeat(n), "'".repeat(n), ' '.repeat(n) + 'x', 'a @npm:'.repeat(n / 7), Array.from({ length: 2000 }, (_, i) => `${' '.repeat(i % 100)}k:`).join('\n')]) {
    parseYaml(s);
    for (const kind of ['yarn-lock', 'pnpm-lock', 'gradle-lock', 'maven-pom'] as const) parseDepFile(kind, `__metadata:\n${s}`, CTX);
  }
  for (const s of ['<', '<a ', '<!--', '<a x="', '<a><b/>', '&amp', '<a></a>']) parseXml(s.repeat(n / s.length));
  parseDepFile('maven-pom', `<project><properties><a>${'${b}'.repeat(200)}</a><b>${'${a}'.repeat(200)}</b></properties><dependencies><dependency><groupId>g</groupId><artifactId>a</artifactId><version>\${a}</version></dependency></dependencies></project>`, CTX);
  const ms = performance.now() - started;
  assert.ok(ms < 5000, `took ${ms.toFixed(0)} ms`);
});
