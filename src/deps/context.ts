// What a lock file alone doesn't show about where packages come from: pip's index, Go's GOPRIVATE, NuGet's package
// sources, npm registries, and Maven and Gradle repositories, read from the environment and configuration files on this computer (never from the network).
// When in doubt the answer makes packages private, so they are not sent.

import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import { isPublicMavenRepo, mavenOtherRepository } from './jvm';
import { withoutXmlComments, type SourceContext } from './parse';
import { isPublicNpmRegistry, type NpmRegistries } from './source';
import { parseXml } from './xml';
import { parseYaml, yamlMap, yamlString } from './yaml';

export interface ContextEnv {
  env: NodeJS.ProcessEnv;
  home: string;
  platform: NodeJS.Platform;
  readFile: (file: string) => Promise<string>;
}

const defaultEnv = (): ContextEnv => ({ env: process.env, home: os.homedir(), platform: process.platform, readFile: (f) => fs.readFile(f, 'utf8') });

const isMissing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT' || (e as NodeJS.ErrnoException)?.code === 'ENOTDIR';

/** The text of `file`, undefined when it doesn't exist; any other failure is thrown. */
async function optional(read: ContextEnv['readFile'], file: string): Promise<string | undefined> {
  try {
    return await read(file);
  } catch (e) {
    if (isMissing(e)) return undefined;
    throw e;
  }
}

/** Whether `file` (or a folder of that name) exists; anything but a clear "no" counts as yes. */
async function exists(read: ContextEnv['readFile'], file: string): Promise<boolean> {
  try {
    await read(file);
    return true;
  } catch (e) {
    return !isMissing(e);
  }
}

/** Each of `dirs` (relative to the repository) and every folder above it, up to `top` or the root of the disk. */
function foldersUp(repoRoot: string, dirs: readonly string[], top?: string): string[] {
  const out = new Set<string>();
  for (const d of ['.', ...dirs]) {
    for (let cur = path.resolve(repoRoot, d); ; cur = path.dirname(cur)) {
      out.add(cur);
      if (cur === top || cur === path.dirname(cur)) break;
    }
  }
  return [...out];
}

const PYPI = /^https?:\/\/pypi\.(org|python\.org)\/simple\/?$/;

/** Whether pip is set up with an index other than PyPI, or with extra sources. Unreadable configuration counts as yes. */
export async function pipOtherIndex(c: ContextEnv): Promise<boolean> {
  const fromEnv = [c.env.PIP_INDEX_URL, c.env.PIP_EXTRA_INDEX_URL, c.env.PIP_FIND_LINKS].filter((v): v is string => !!v?.trim());
  if (fromEnv.some((v) => v.split(/\s+/).some((u) => u && !PYPI.test(u)))) return true;
  const files =
    c.platform === 'win32'
      ? [path.join(c.env.APPDATA ?? path.join(c.home, 'AppData', 'Roaming'), 'pip', 'pip.ini'), path.join(c.home, 'pip', 'pip.ini'), path.join(c.env.ProgramData ?? 'C:\\ProgramData', 'pip', 'pip.ini')]
      : [
          path.join(c.env.XDG_CONFIG_HOME ?? path.join(c.home, '.config'), 'pip', 'pip.conf'),
          path.join(c.home, '.pip', 'pip.conf'),
          ...(c.platform === 'darwin' ? [path.join(c.home, 'Library', 'Application Support', 'pip', 'pip.conf')] : []),
          '/etc/pip.conf',
          '/etc/xdg/pip/pip.conf',
        ];
  if (c.env.PIP_CONFIG_FILE) files.push(c.env.PIP_CONFIG_FILE);
  for (const f of files) {
    let text: string | undefined;
    try {
      text = await optional(c.readFile, f);
    } catch {
      return true;
    }
    if (!text) continue;
    for (const m of text.matchAll(/^\s*(index-url|extra-index-url|find-links)\s*[=:]\s*(.+)$/gim)) {
      if (m[2].split(/\s+/).some((u) => u && !PYPI.test(u))) return true;
    }
  }
  return false;
}

/** GOPRIVATE, GONOPROXY and GONOSUMDB patterns, from the environment or Go's own env file; undefined when unreadable. */
export async function goPrivatePatterns(c: ContextEnv): Promise<string[] | undefined> {
  const keys = ['GOPRIVATE', 'GONOPROXY', 'GONOSUMDB'] as const;
  const fileValues: Record<string, string> = {};
  const envFile =
    c.env.GOENV ??
    (c.platform === 'win32'
      ? path.join(c.env.APPDATA ?? path.join(c.home, 'AppData', 'Roaming'), 'go', 'env')
      : c.platform === 'darwin'
        ? path.join(c.home, 'Library', 'Application Support', 'go', 'env')
        : path.join(c.env.XDG_CONFIG_HOME ?? path.join(c.home, '.config'), 'go', 'env'));
  if (envFile !== 'off') {
    let text: string | undefined;
    try {
      text = await optional(c.readFile, envFile);
    } catch {
      return undefined;
    }
    for (const line of (text ?? '').split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
      if (m) fileValues[m[1]] = m[2].trim();
    }
  }
  const out: string[] = [];
  for (const k of keys) {
    const v = c.env[k] !== undefined ? c.env[k]! : fileValues[k] ?? '';
    out.push(...v.split(',').map((p) => p.trim()).filter(Boolean));
  }
  return [...new Set(out)];
}

const NUGET_ORG = /^https:\/\/(api|www)\.nuget\.org(\/|$)/i;

/**
 * The `value` of each `<add>` in a NuGet.Config's `<packageSources>`, with comments taken out as an XML parser would.
 * `undefined` for a comment that never ends: the caller then treats the file as listing another source.
 */
export function nugetSourceValues(text: string): string[] | undefined {
  const xml = withoutXmlComments(text);
  if (xml.unclosed) return undefined;
  const out: string[] = [];
  let inSources = false;
  for (const m of xml.text.matchAll(/<(\/?)packageSources\b[^>]*>|<add\b[^>]*>/gi)) {
    if (m[1] !== undefined) inSources = !m[1] && !m[0].endsWith('/>');
    else if (inSources) {
      const v = /\bvalue\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(m[0]);
      if (v) out.push(v[1] ?? v[2]);
    }
  }
  return out;
}

/** Whether any of the NuGet.Config files lists a package source other than nuget.org. Unreadable counts as yes. */
export async function nugetOtherSource(c: ContextEnv, repoRoot: string, projectDirs: string[]): Promise<boolean> {
  // NuGet reads a NuGet.Config in the project's folder and each folder above it, the repository's own parents included.
  const files = foldersUp(repoRoot, projectDirs).flatMap((d) => ['NuGet.Config', 'nuget.config', 'NuGet.config'].map((n) => path.join(d, n)));
  files.push(
    c.platform === 'win32'
      ? path.join(c.env.APPDATA ?? path.join(c.home, 'AppData', 'Roaming'), 'NuGet', 'NuGet.Config')
      : path.join(c.home, '.nuget', 'NuGet', 'NuGet.Config'),
  );
  for (const f of files) {
    let text: string | undefined;
    try {
      text = await optional(c.readFile, f);
    } catch {
      return true;
    }
    if (!text) continue;
    const values = nugetSourceValues(text);
    if (!values || values.some((v) => !NUGET_ORG.test(v))) return true;
  }
  return false;
}

/**
 * The npm registries Yarn 2+ and pnpm would use: `.npmrc`, `.yarnrc.yml` and `pnpm-workspace.yaml` in the lock file's
 * folder and those above it, the user's own settings, and the environment. Every setting found counts, not only the
 * one that would win, so a private registry named anywhere makes packages private. Undefined when one is unreadable.
 */
export async function npmRegistries(c: ContextEnv, repoRoot: string, lockDirs: string[]): Promise<NpmRegistries | undefined> {
  const scopes = new Set<string>();
  let defaultPublic = true;
  const setting = (scope: string | undefined, url: string) => {
    if (isPublicNpmRegistry(url)) return;
    if (scope) scopes.add(`@${scope.replace(/^@/, '').toLowerCase()}`);
    else defaultPublic = false;
  };
  let userConfig: string | undefined;
  for (const [k, v] of Object.entries(c.env)) {
    if (!v?.trim()) continue;
    if (/^((npm|pnpm)_config_registry|YARN_NPM_REGISTRY_SERVER)$/i.test(k)) setting(undefined, v);
    const scoped = /^p?npm_config_(@[^:]+):registry$/i.exec(k);
    if (scoped) setting(scoped[1], v);
    if (/^npm_config_(user|global)config$/i.test(k)) userConfig = v;
  }
  const folders = [...new Set([...foldersUp(repoRoot, lockDirs), c.home])];
  const config = c.env.XDG_CONFIG_HOME ?? path.join(c.home, '.config');
  const npmrc = [
    ...folders.map((d) => path.join(d, '.npmrc')),
    ...(userConfig ? [userConfig] : []),
    path.join(config, 'pnpm', 'rc'),
    ...(c.platform === 'darwin' ? [path.join(c.home, 'Library', 'Preferences', 'pnpm', 'rc')] : []),
    ...(c.platform === 'win32' ? [path.join(c.env.LOCALAPPDATA ?? path.join(c.home, 'AppData', 'Local'), 'pnpm', 'config', 'rc')] : []),
  ];
  try {
    for (const f of npmrc) {
      for (const line of ((await optional(c.readFile, f)) ?? '').split(/\r?\n/)) {
        const m = /^\s*(?:(@[^:\s]+):)?registry\s*=\s*(.*?)\s*$/i.exec(line);
        if (m) setting(m[1], m[2].replace(/^["']|["']$/g, ''));
      }
    }
    for (const f of folders.map((d) => path.join(d, c.env.YARN_RC_FILENAME ?? '.yarnrc.yml'))) {
      const text = await optional(c.readFile, f);
      if (!text) continue;
      const yaml = parseYaml(text);
      const found = [[undefined, yamlString(yaml.get('npmRegistryServer'))] as const, ...[...(yamlMap(yaml.get('npmScopes')) ?? [])].map(([scope, v]) => [scope, yamlString(yamlMap(v)?.get('npmRegistryServer'))] as const)].filter((x) => x[1] !== undefined);
      for (const [scope, url] of found) setting(scope, url!);
      // Written in a way this reader doesn't follow: in doubt, private.
      if (found.length !== (text.replace(/^\s*#.*$/gm, '').match(/npmRegistryServer/g) ?? []).length) defaultPublic = false;
    }
    for (const f of folders.map((d) => path.join(d, 'pnpm-workspace.yaml'))) {
      const text = await optional(c.readFile, f);
      if (!text) continue;
      const yaml = parseYaml(text);
      const registry = yamlString(yaml.get('registry'));
      if (registry) setting(undefined, registry);
      const registries = yaml.get('registries');
      for (const [scope, url] of yamlMap(registries) ?? []) setting(scope === 'default' ? undefined : scope, yamlString(url) ?? '');
      if (registries !== undefined && !yamlMap(registries)?.size) defaultPublic = false;
    }
  } catch {
    return undefined;
  }
  return { defaultPublic, privateScopes: [...scopes] };
}

/**
 * Whether Maven downloads from a repository other than the public ones: the user's or Maven's own settings.xml (every
 * profile and mirror counts, active or not), the project's `.mvn` folder, and the POMs in and above the change's.
 */
export async function mavenOtherRepo(c: ContextEnv, repoRoot: string, pomDirs: string[]): Promise<boolean> {
  const folders = foldersUp(repoRoot, pomDirs, path.resolve(repoRoot));
  const mavenHome = c.env.MAVEN_HOME ?? c.env.M2_HOME;
  const files = [
    path.join(c.home, '.m2', 'settings.xml'),
    ...(mavenHome ? [path.join(mavenHome, 'conf', 'settings.xml')] : []),
    ...folders.flatMap((d) => [path.join(d, 'pom.xml'), path.join(d, '.mvn', 'settings.xml')]),
  ];
  try {
    for (const f of files) {
      const text = await optional(c.readFile, f);
      if (!text?.trim()) continue;
      const root = parseXml(text.replace(/^\uFEFF/, ''));
      if (!root || mavenOtherRepository(root)) return true;
    }
    // Command-line options kept in a file can name another settings file.
    const options = [c.env.MAVEN_ARGS, ...(await Promise.all(folders.map((d) => optional(c.readFile, path.join(d, '.mvn', 'maven.config')))))];
    return options.some((o) => /(^|\s)(-s|-gs|--settings|--global-settings)/m.test(o ?? ''));
  } catch {
    return true;
  }
}

/**
 * Why a Gradle build may use a repository other than the public ones, or undefined when its build files name only
 * public ones. Build files are programs, so only plain declarations are followed; anything else counts as private.
 */
export async function gradleOther(c: ContextEnv, repoRoot: string, lockDirs: string[]): Promise<string | undefined> {
  const other = 'Gradle is set up with another repository';
  const unclear = "Gradle's repositories can't be told from its build files";
  const folders = foldersUp(repoRoot, lockDirs, path.resolve(repoRoot));
  const gradleHome = c.env.GRADLE_USER_HOME ?? path.join(c.home, '.gradle');
  for (const f of ['init.gradle', 'init.gradle.kts', 'init.d']) if (await exists(c.readFile, path.join(gradleHome, f))) return 'a Gradle init script may add repositories';
  for (const d of folders) for (const f of ['buildSrc', 'build-logic']) if (await exists(c.readFile, path.join(d, f))) return unclear;
  let declared = false;
  try {
    for (const f of folders.flatMap((d) => ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'].map((n) => path.join(d, n)))) {
      // Without comments, so a commented-out `mavenCentral()` doesn't count as one.
      const code = (await optional(c.readFile, f))?.replace(/\/\*[\s\S]*?\*\/|(^|\s)\/\/.*$/gm, ' ');
      if (!code) continue;
      if (/\b(mavenLocal|flatDir|ivy|jcenter|exclusiveContent|setUrl|artifactUrls)\b|\b(mavenCentral|google|gradlePluginPortal)\s*(\(\s*\))?\s*\{/.test(code)) return other;
      if (/\b(includeBuild|apply\s*\(?\s*from)\b/.test(code)) return unclear;
      // Each `maven { url … }` or `maven("…")`: its first address has to be a public repository.
      for (const m of code.matchAll(/\bmaven\s*[({]/g)) {
        const url = /^[^})]*?["']([^"']*)["']/.exec(code.slice(m.index, m.index + 400))?.[1];
        if (!url || !isPublicMavenRepo(url)) return other;
      }
      declared ||= /\b(mavenCentral|google|gradlePluginPortal)\s*\(|\bmaven\s*[({]/.test(code);
    }
  } catch {
    return unclear;
  }
  return declared ? undefined : unclear;
}

/** Everything `parseDepFile` needs, for the dependency files in a change. Only what those files' ecosystems use is read. */
export async function sourceContext(
  repoRoot: string,
  needs: { pip: boolean; go: boolean; nuget: boolean; nugetDirs: string[]; npmDirs: string[]; mavenDirs: string[]; gradleDirs: string[] },
  c: ContextEnv = defaultEnv(),
): Promise<SourceContext> {
  const [pip, go, nuget, npm, maven, gradle] = await Promise.all([
    needs.pip ? pipOtherIndex(c) : Promise.resolve(true),
    needs.go ? goPrivatePatterns(c) : Promise.resolve(undefined),
    needs.nuget ? nugetOtherSource(c, repoRoot, needs.nugetDirs) : Promise.resolve(true),
    needs.npmDirs.length ? npmRegistries(c, repoRoot, needs.npmDirs) : Promise.resolve(undefined),
    needs.mavenDirs.length ? mavenOtherRepo(c, repoRoot, needs.mavenDirs) : Promise.resolve(true),
    needs.gradleDirs.length ? gradleOther(c, repoRoot, needs.gradleDirs) : Promise.resolve('not read'),
  ]);
  return { pipOtherIndex: pip, goPrivate: go, nugetOtherSource: nuget, npmRegistries: npm, mavenOtherRepo: maven, gradleOther: gradle };
}
