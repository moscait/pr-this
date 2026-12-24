// Reads exact package versions from lock files and manifests (docs/design/dependency-vulnerabilities.md, step 1).
// Each reader handles only the shape of its own file and ignores anything it doesn't recognize, so a file it can't
// read gives no packages rather than an error. Nothing here touches the network or the file system.

import type { Ecosystem, PackageSource, UnpinnedDep } from '../shared/deps';
import { parseGradleLock, parseMavenPom } from './jvm';
import { parsePnpmLock, parseYarnLock } from './npmLocks';
import { describeOrigin, npmSource, priv, PUBLIC, type NpmRegistries } from './source';

/** Larger file versions are not read (lock files of very large monorepos); the file is listed with a note. */
export const MAX_DEP_FILE_BYTES = 20 * 1024 * 1024;

export interface LockedPackage {
  name: string;
  version: string;
  /** Listed in the manifest itself; undefined when the file doesn't say. */
  direct?: boolean;
  source: PackageSource;
}

export interface ParsedDeps {
  packages: LockedPackage[];
  unpinned: Omit<UnpinnedDep, 'file' | 'ecosystem'>[];
  /** Why some of the file wasn't read, for a format this reader doesn't know. */
  note?: string;
}

/** What a lock file alone can't show about where packages come from: read from the environment and config files. */
export interface SourceContext {
  /** pip is set up with another index (PIP_INDEX_URL, PIP_EXTRA_INDEX_URL or a pip configuration file). */
  pipOtherIndex: boolean;
  /** GOPRIVATE, GONOPROXY and GONOSUMDB patterns; undefined when they couldn't be read. */
  goPrivate?: string[];
  /** A NuGet.Config (the repository's or the user's) lists a package source other than nuget.org. */
  nugetOtherSource: boolean;
  /** The registries Yarn 2+ and pnpm use, which their lock files leave out; undefined when they couldn't be read. */
  npmRegistries?: NpmRegistries;
  /** Maven's settings, or a POM above the one in the change, name a repository other than the public ones. */
  mavenOtherRepo: boolean;
  /** Why Gradle packages may be private; undefined when its build files name only public repositories. */
  gradleOther?: string;
}

/** The dependency file kinds PR This reads, by file name. */
export type DepFileKind = 'npm-lock' | 'yarn-lock' | 'pnpm-lock' | 'maven-pom' | 'gradle-lock' | 'poetry-lock' | 'uv-lock' | 'requirements' | 'go-mod' | 'cargo-lock' | 'nuget-lock' | 'nuget-project';

export const DEP_FILE_ECOSYSTEM: Record<DepFileKind, Ecosystem> = {
  'npm-lock': 'npm',
  'yarn-lock': 'npm',
  'pnpm-lock': 'npm',
  'maven-pom': 'Maven',
  'gradle-lock': 'Maven',
  'poetry-lock': 'PyPI',
  'uv-lock': 'PyPI',
  requirements: 'PyPI',
  'go-mod': 'Go',
  'cargo-lock': 'crates.io',
  'nuget-lock': 'NuGet',
  'nuget-project': 'NuGet',
};

/** Which reader handles `path`, or undefined when it isn't a dependency file PR This reads. */
export function depFileKind(path: string): DepFileKind | undefined {
  const parts = path.split('/');
  const base = parts[parts.length - 1];
  const lower = base.toLowerCase();
  if (lower === 'package-lock.json' || lower === 'npm-shrinkwrap.json') return 'npm-lock';
  if (lower === 'yarn.lock') return 'yarn-lock';
  if (lower === 'pnpm-lock.yaml') return 'pnpm-lock';
  if (base === 'pom.xml') return 'maven-pom';
  if (lower.endsWith('gradle.lockfile') || (lower.endsWith('.lockfile') && parts[parts.length - 2] === 'dependency-locks')) return 'gradle-lock';
  if (lower === 'poetry.lock') return 'poetry-lock';
  if (lower === 'uv.lock') return 'uv-lock';
  if (/^requirements.*\.txt$/.test(lower) || (lower.endsWith('.txt') && parts[parts.length - 2]?.toLowerCase() === 'requirements')) return 'requirements';
  if (base === 'go.mod') return 'go-mod';
  if (base === 'Cargo.lock') return 'cargo-lock';
  if (lower === 'packages.lock.json') return 'nuget-lock';
  if (lower.endsWith('.csproj') || lower.endsWith('.fsproj') || lower.endsWith('.vbproj') || lower === 'directory.packages.props') return 'nuget-project';
  return undefined;
}

export function parseDepFile(kind: DepFileKind, text: string, ctx: SourceContext): ParsedDeps {
  switch (kind) {
    case 'npm-lock':
      return parseNpmLock(text);
    case 'yarn-lock':
      return parseYarnLock(text, ctx);
    case 'pnpm-lock':
      return parsePnpmLock(text, ctx);
    case 'maven-pom':
      return parseMavenPom(text, ctx);
    case 'gradle-lock':
      return parseGradleLock(text, ctx);
    case 'poetry-lock':
      return parsePoetryLock(text);
    case 'uv-lock':
      return parseUvLock(text);
    case 'requirements':
      return parseRequirements(text, ctx);
    case 'go-mod':
      return parseGoMod(text, ctx);
    case 'cargo-lock':
      return parseCargoLock(text);
    case 'nuget-lock':
      return parseNugetLock(text, ctx);
    case 'nuget-project':
      return parseNugetProject(text, ctx);
  }
}

// --- npm ---------------------------------------------------------------------------------------------------------

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

export function parseNpmLock(text: string): ParsedDeps {
  let lock: unknown;
  try {
    lock = JSON.parse(text);
  } catch {
    return { packages: [], unpinned: [] };
  }
  if (!isRecord(lock)) return { packages: [], unpinned: [] };
  const packages: LockedPackage[] = [];
  if (isRecord(lock.packages)) {
    // lockfileVersion 2 and 3: a flat map from install path to package.
    const root = isRecord(lock.packages['']) ? lock.packages[''] : {};
    const directNames = new Set(
      ['dependencies', 'devDependencies', 'optionalDependencies', 'peerDependencies'].flatMap((k) => (isRecord(root[k]) ? Object.keys(root[k] as object) : [])),
    );
    for (const [key, entry] of Object.entries(lock.packages)) {
      const at = key.lastIndexOf('node_modules/');
      if (at < 0 || !isRecord(entry) || entry.link === true) continue; // the root, workspaces and links aren't packages
      const name = typeof entry.name === 'string' ? entry.name : key.slice(at + 'node_modules/'.length);
      if (!name || typeof entry.version !== 'string' || !entry.version) continue;
      packages.push({ name, version: entry.version, direct: key === `node_modules/${name}` && directNames.has(name), source: npmSource(entry.resolved) });
    }
  } else if (isRecord(lock.dependencies)) {
    // lockfileVersion 1: a nested tree; the top level is what the manifest lists (or hoisted).
    const walk = (deps: Record<string, unknown>, top: boolean) => {
      for (const [name, entry] of Object.entries(deps)) {
        if (!isRecord(entry) || typeof entry.version !== 'string') continue;
        // A version that is itself an address (git, file, a tarball URL) is not a registry version.
        if (!/^[0-9]/.test(entry.version)) continue;
        packages.push({ name, version: entry.version, direct: top ? undefined : false, source: npmSource(entry.resolved) });
        if (isRecord(entry.dependencies)) walk(entry.dependencies, false);
      }
    };
    walk(lock.dependencies, true);
  }
  return { packages, unpinned: [] };
}

// --- a small TOML reader for lock files ----------------------------------------------------------------------------

type TomlValue = string | Record<string, string>;
type TomlTable = Record<string, TomlValue | Record<string, TomlValue>>;

/** Strips a `#` comment that isn't inside a string. */
function stripComment(line: string): string {
  let quote: string | undefined;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '#') return line.slice(0, i);
  }
  return line;
}

function tomlString(raw: string): string | undefined {
  const m = /^"((?:[^"\\]|\\.)*)"$/.exec(raw) ?? /^'([^']*)'$/.exec(raw);
  if (!m) return undefined;
  return raw.startsWith('"') ? m[1].replace(/\\(["\\])/g, '$1') : m[1];
}

/** `{ registry = "https://pypi.org/simple" }` → `{ registry: '…' }`; nested values are skipped. */
function tomlInlineTable(raw: string): Record<string, string> | undefined {
  if (!raw.startsWith('{') || !raw.endsWith('}')) return undefined;
  const out: Record<string, string> = {};
  for (const m of raw.slice(1, -1).matchAll(/([A-Za-z0-9_-]+)\s*=\s*("(?:[^"\\]|\\.)*"|'[^']*')/g)) {
    const v = tomlString(m[2]);
    if (v !== undefined) out[m[1]] = v;
  }
  return out;
}

const bracketBalance = (s: string) => {
  let n = 0;
  let quote: string | undefined;
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quote) {
      if (ch === '\\' && quote === '"') i++;
      else if (ch === quote) quote = undefined;
    } else if (ch === '"' || ch === "'") quote = ch;
    else if (ch === '[' || ch === '{') n++;
    else if (ch === ']' || ch === '}') n--;
  }
  return n;
};

/**
 * The `[[package]]` tables of a TOML lock file (Cargo.lock, poetry.lock, uv.lock), with their string values, inline
 * tables, and sub-tables such as poetry's `[package.source]`. Arrays are skipped.
 */
export function tomlPackages(text: string): TomlTable[] {
  const out: TomlTable[] = [];
  let pkg: TomlTable | undefined;
  let sub: string | undefined;
  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = stripComment(lines[i]).trim();
    if (!line) continue;
    const header = /^\[\[?\s*([^\]]+?)\s*\]\]?$/.exec(line);
    if (header && !line.includes('=')) {
      const name = header[1];
      if (line.startsWith('[[') && name === 'package') {
        pkg = {};
        out.push(pkg);
        sub = undefined;
      } else if (pkg && name.startsWith('package.') && !line.startsWith('[[')) {
        sub = name.slice('package.'.length);
      } else {
        // [metadata], [[package.wheels]] and the like: not read.
        if (!name.startsWith('package.')) pkg = undefined;
        sub = '\u0000skip';
      }
      continue;
    }
    const eq = /^([A-Za-z0-9_."-]+)\s*=\s*(.*)$/.exec(line);
    if (!eq) continue;
    let value = eq[2];
    // A value spread over several lines (an array or inline table) is read to its end and skipped.
    let depth = bracketBalance(value);
    while (depth > 0 && i + 1 < lines.length) {
      i++;
      const next = stripComment(lines[i]);
      value += ' ' + next.trim();
      depth += bracketBalance(next);
    }
    if (!pkg || sub === '\u0000skip') continue;
    const key = eq[1].replace(/^"|"$/g, '');
    const parsed: TomlValue | undefined = tomlString(value) ?? tomlInlineTable(value);
    if (parsed === undefined) continue;
    if (sub) {
      const table = (pkg[sub] ??= {}) as Record<string, TomlValue>;
      table[key] = parsed;
    } else pkg[key] = parsed;
  }
  return out;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' ? v : undefined);

// --- Cargo -------------------------------------------------------------------------------------------------------

const CRATES_IO = ['registry+https://github.com/rust-lang/crates.io-index', 'sparse+https://index.crates.io/'];

export function parseCargoLock(text: string): ParsedDeps {
  const packages: LockedPackage[] = [];
  for (const p of tomlPackages(text)) {
    const name = str(p.name);
    const version = str(p.version);
    const source = str(p.source);
    // No source: a crate of this workspace, not a dependency.
    if (!name || !version || !source) continue;
    packages.push({
      name,
      version,
      source: CRATES_IO.includes(source) ? PUBLIC : priv(source.startsWith('git+') ? 'from git' : `from ${describeOrigin(source.replace(/^[a-z]+\+/, ''))}`),
    });
  }
  return { packages, unpinned: [] };
}

// --- Python ------------------------------------------------------------------------------------------------------

/** PEP 503 normalized name, which is how OSV.dev lists PyPI packages. */
export const pypiName = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '-');

const PYPI_INDEX = /^https:\/\/pypi\.org\/simple\/?$/;

export function parsePoetryLock(text: string): ParsedDeps {
  const packages: LockedPackage[] = [];
  for (const p of tomlPackages(text)) {
    const name = str(p.name);
    const version = str(p.version);
    if (!name || !version) continue;
    const src = p.source as Record<string, TomlValue> | undefined;
    const type = str(src?.type);
    const url = str(src?.url);
    if (type === 'directory' || type === 'file') continue; // a local project
    let source: PackageSource = PUBLIC;
    if (type === 'git') source = priv('from git');
    else if (type || url) source = url && PYPI_INDEX.test(url) ? PUBLIC : priv(`from ${url ? describeOrigin(url) : 'another index'}`);
    packages.push({ name: pypiName(name), version, source });
  }
  return { packages, unpinned: [] };
}

export function parseUvLock(text: string): ParsedDeps {
  const packages: LockedPackage[] = [];
  for (const p of tomlPackages(text)) {
    const name = str(p.name);
    const version = str(p.version);
    const src = p.source;
    if (!name || !version || !src || typeof src !== 'object') continue;
    const s = src as Record<string, string>;
    if (s.editable !== undefined || s.virtual !== undefined || s.path !== undefined || s.directory !== undefined) continue; // the project itself
    let source: PackageSource;
    if (typeof s.registry === 'string') source = PYPI_INDEX.test(s.registry) ? PUBLIC : priv(`from ${describeOrigin(s.registry)}`);
    else if (s.git !== undefined) source = priv('from git');
    else source = priv(`from ${typeof s.url === 'string' ? describeOrigin(s.url) : 'another source'}`);
    packages.push({ name: pypiName(name), version, source });
  }
  return { packages, unpinned: [] };
}

export function parseRequirements(text: string, ctx: SourceContext): ParsedDeps {
  const lines = text.replace(/\\\r?\n/g, ' ').split(/\r?\n/);
  let otherIndex = ctx.pipOtherIndex;
  const found: { name: string; version?: string; spec: string }[] = [];
  for (const raw of lines) {
    const line = raw.replace(/(^|\s)#.*$/, '').trim();
    if (!line) continue;
    if (line.startsWith('-')) {
      if (/^(-i|--index-url|--extra-index-url|-f|--find-links)\b/.test(line)) otherIndex = true;
      continue; // -r, -c, -e and other options
    }
    if (line.includes('://') || /^[./~]/.test(line) || / @ /.test(line)) continue; // an address or a path, not a version
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)\s*(\[[^\]]*\])?\s*([^;]*?)\s*(;.*)?$/.exec(line.replace(/\s--hash=\S+/g, ''));
    if (!m) continue;
    const spec = m[3].trim();
    const pin = /^===?\s*([A-Za-z0-9][A-Za-z0-9.+!_-]*)$/.exec(spec);
    found.push({ name: pypiName(m[1]), version: pin?.[1], spec });
  }
  const source = otherIndex ? priv('pip is set up with another package index') : PUBLIC;
  return {
    packages: found.filter((f) => f.version).map((f) => ({ name: f.name, version: f.version!, direct: true, source })),
    unpinned: found.filter((f) => !f.version && f.spec).map((f) => ({ name: f.name, spec: f.spec })),
  };
}

// --- Go ----------------------------------------------------------------------------------------------------------

/** Go's GOPRIVATE matching: a pattern matches a module whose path, or a leading run of its elements, it globs. */
export function goPathMatches(pattern: string, modulePath: string): boolean {
  const pat = pattern.trim();
  if (!pat) return false;
  const re = new RegExp(`^${pat.replace(/[.+^${}()|\\]/g, '\\$&').replace(/\*/g, '[^/]*').replace(/\?/g, '[^/]')}$`);
  const parts = modulePath.split('/');
  for (let n = 1; n <= parts.length; n++) if (re.test(parts.slice(0, n).join('/'))) return true;
  return false;
}

export function parseGoMod(text: string, ctx: SourceContext): ParsedDeps {
  const requires: { path: string; version: string; direct: boolean }[] = [];
  const replaced = new Set<string>();
  let block: string | undefined;
  for (const raw of text.split(/\r?\n/)) {
    const indirect = /\/\/\s*indirect\b/.test(raw);
    const line = raw.replace(/\/\/.*$/, '').trim();
    if (!line) continue;
    if (block) {
      if (line === ')') {
        block = undefined;
        continue;
      }
    } else {
      const open = /^(require|replace|exclude|retract|tool|ignore|godebug)\s*\($/.exec(line);
      if (open) {
        block = open[1];
        continue;
      }
    }
    const directive = block ?? /^(\w+)\s/.exec(line)?.[1];
    const body = block ? line : line.replace(/^\w+\s+/, '');
    if (directive === 'require') {
      const m = /^(\S+)\s+(v\S+)$/.exec(body);
      if (m) requires.push({ path: m[1].replace(/^"|"$/g, ''), version: m[2], direct: !indirect });
    } else if (directive === 'replace') {
      const m = /^(\S+)(?:\s+v\S+)?\s+=>/.exec(body);
      if (m) replaced.add(m[1].replace(/^"|"$/g, ''));
    }
  }
  const packages = requires.map((r): LockedPackage => {
    let source: PackageSource = PUBLIC;
    if (replaced.has(r.path)) source = priv('replaced in go.mod');
    else if (!ctx.goPrivate) source = priv("GOPRIVATE couldn't be read, so it may be private");
    else if (ctx.goPrivate.some((p) => goPathMatches(p, r.path))) source = priv('matches GOPRIVATE, GONOPROXY or GONOSUMDB');
    // OSV.dev lists Go versions without the leading v.
    return { name: r.path, version: r.version.replace(/^v/, ''), direct: r.direct, source };
  });
  return { packages, unpinned: [] };
}

// --- NuGet -------------------------------------------------------------------------------------------------------

const nugetSource = (ctx: SourceContext): PackageSource => (ctx.nugetOtherSource ? priv('NuGet.Config lists a package source other than nuget.org') : PUBLIC);

export function parseNugetLock(text: string, ctx: SourceContext): ParsedDeps {
  let lock: unknown;
  try {
    lock = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return { packages: [], unpinned: [] };
  }
  if (!isRecord(lock) || !isRecord(lock.dependencies)) return { packages: [], unpinned: [] };
  const byKey = new Map<string, LockedPackage>();
  const source = nugetSource(ctx);
  for (const framework of Object.values(lock.dependencies)) {
    if (!isRecord(framework)) continue;
    for (const [name, entry] of Object.entries(framework)) {
      if (!isRecord(entry) || entry.type === 'Project' || typeof entry.resolved !== 'string') continue;
      const key = `${name.toLowerCase()}@${entry.resolved}`;
      const direct = entry.type === 'Direct';
      const prev = byKey.get(key);
      if (prev) prev.direct ||= direct;
      else byKey.set(key, { name, version: entry.resolved, direct, source });
    }
  }
  return { packages: [...byKey.values()], unpinned: [] };
}

const xmlAttr = (attrs: string, name: string) => new RegExp(`\\b${name}\\s*=\\s*"([^"]*)"`, 'i').exec(attrs)?.[1] ?? new RegExp(`\\b${name}\\s*=\\s*'([^']*)'`, 'i').exec(attrs)?.[1];

/** `1.2.3` and `[1.2.3]` are exact; anything with a comma, parenthesis, star or property is a range. */
function nugetExact(spec: string): string | undefined {
  const m = /^\s*\[?\s*([0-9][0-9A-Za-z.+-]*)\s*\]?\s*$/.exec(spec);
  if (!m || (spec.includes('[') !== spec.includes(']'))) return undefined;
  return m[1];
}

/**
 * XML text with its comments taken out, scanned once from left to right as an XML parser would: each comment ends at
 * its first `-->`, and nothing outside one is removed (a regex replace can join leftovers into new comments or tags).
 * `unclosed` when a comment never ends; the rest of the text is then dropped.
 */
export function withoutXmlComments(text: string): { text: string; unclosed: boolean } {
  let out = '';
  let at = 0;
  for (let start = text.indexOf('<!--'); start >= 0; start = text.indexOf('<!--', at)) {
    out += text.slice(at, start);
    const end = text.indexOf('-->', start + 4);
    if (end < 0) return { text: out, unclosed: true };
    at = end + 3;
  }
  return { text: out + text.slice(at), unclosed: false };
}

export function parseNugetProject(text: string, ctx: SourceContext): ParsedDeps {
  const packages: LockedPackage[] = [];
  const unpinned: ParsedDeps['unpinned'] = [];
  const source = nugetSource(ctx);
  const add = (name: string | undefined, spec: string | undefined, direct: boolean) => {
    if (!name || spec === undefined) return; // central package management: the version is in Directory.Packages.props
    const version = nugetExact(spec);
    if (version) packages.push({ name, version, direct, source });
    else unpinned.push({ name, spec });
  };
  const body = withoutXmlComments(text).text; // an unclosed comment hides the rest, as XML would
  for (const m of body.matchAll(/<(PackageReference|PackageVersion)\b([^>]*?)(\/>|>([\s\S]*?)<\/\1\s*>)/g)) {
    const attrs = m[2];
    const name = xmlAttr(attrs, 'Include');
    const version = xmlAttr(attrs, 'Version') ?? /<Version>\s*([^<]*?)\s*<\/Version>/i.exec(m[4] ?? '')?.[1];
    add(name, version, m[1] === 'PackageReference');
  }
  return { packages, unpinned };
}
