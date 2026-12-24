// yarn.lock (Yarn 1, and Yarn 2+ "Berry") and pnpm-lock.yaml. Yarn 1 records where each package was downloaded from;
// the other two leave out the configured registry, so whether a package is public also needs the registry settings.

import type { PackageSource } from '../shared/deps';
import type { LockedPackage, ParsedDeps, SourceContext } from './parse';
import { npmConfiguredSource, npmSource, priv, describeOrigin } from './source';
import { parseYaml, parseYamlDocuments, yamlMap, yamlString, type YamlMap } from './yaml';

/** `@scope/name@range` split at the `@` that ends the name. */
function splitAt(descriptor: string): { name: string; rest: string } | undefined {
  const at = descriptor.indexOf('@', 1);
  return at > 0 ? { name: descriptor.slice(0, at), rest: descriptor.slice(at + 1) } : undefined;
}

const NPM_NAME = /^(@[\w.~-]+\/)?[\w.~-]+$/;

export function parseYarnLock(text: string, ctx: SourceContext): ParsedDeps {
  return { packages: (/^"?__metadata"?:/m.test(text) ? yarnBerry(text, ctx) : yarnClassic(text)).filter((p) => NPM_NAME.test(p.name)), unpinned: [] };
}

function yarnClassic(text: string): LockedPackage[] {
  const out: LockedPackage[] = [];
  let entry: { name: string; version?: string; resolved?: string } | undefined;
  const finish = () => {
    if (entry?.version) out.push({ name: entry.name, version: entry.version, source: npmSource(entry.resolved) });
    entry = undefined;
  };
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim() || line.startsWith('#')) continue;
    if (!/^\s/.test(line)) {
      finish();
      const first = splitAt(line.replace(/:\s*$/, '').split(/,\s+/)[0].replace(/^"|"$/g, ''));
      if (!first) continue;
      // An alias, `mine@npm:real@^1`, is the package it stands for.
      const alias = first.rest.startsWith('npm:') ? splitAt(first.rest.slice(4)) : undefined;
      entry = { name: alias?.name ?? first.name };
      continue;
    }
    const m = /^ {2}(version|resolved)\s+"?([^"]*)"?\s*$/.exec(line);
    if (m && entry) entry[m[1] as 'version' | 'resolved'] = m[2];
  }
  finish();
  return out;
}

function yarnBerry(text: string, ctx: SourceContext): LockedPackage[] {
  const entries = [...parseYaml(text)].flatMap(([key, v]) => {
    const e = yamlMap(v);
    const resolution = splitAt(yamlString(e?.get('resolution')) ?? '');
    return e && resolution ? [{ key, e, ...resolution }] : [];
  });
  // What the project's own workspaces ask for, as `name@range`; the range's `npm:` is optional.
  const plain = (d: string) => d.replace(/@npm:/, '@');
  const wanted = new Set<string>();
  for (const { e, rest } of entries) {
    if (!rest.startsWith('workspace:')) continue;
    for (const [name, range] of yamlMap(e.get('dependencies')) ?? []) if (typeof range === 'string') wanted.add(plain(`${name}@${range}`));
  }
  const out: LockedPackage[] = [];
  for (const { key, e, name, rest } of entries) {
    const version = yamlString(e.get('version'));
    // Workspaces are the project itself; a patch or virtual entry repeats a package listed on its own.
    if (!version || /^(workspace|patch|virtual|link|portal):/.test(rest)) continue;
    let source: PackageSource;
    if (rest.startsWith('npm:')) {
      const url = /::(?:.*&)?__archiveUrl=([^&]+)/.exec(rest)?.[1];
      source = url ? npmSource(decoded(url)) : npmConfiguredSource(name, ctx.npmRegistries);
    } else source = priv(`resolved from ${describeOrigin(rest)}`);
    out.push({ name, version, direct: key.split(/,\s*/).some((d) => wanted.has(plain(d))), source });
  }
  return out;
}

function decoded(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** `/name/1.2.3_peers` (lockfile 5), `/name@1.2.3(peers)` (6) and `name@1.2.3` (9). */
const PNPM_KEY = /^\/?(@[^/@]+\/[^/@]+|[^/@]+)[@/](\d[^(_/]*)(?:[(_].*)?$/;

export function parsePnpmLock(text: string, ctx: SourceContext): ParsedDeps {
  // Newer versions write two documents: the tools pnpm itself installs, then the project's packages.
  const packages = parseYamlDocuments(text).flatMap((lock) => pnpmPackages(lock, ctx));
  // Format 13 (opt-in and still changing) is written as JSON with another layout.
  const unknown = /^\s*"?lockfileVersion"?:\s*["']?(\d{2,}[\d.]*)/m.exec(text)?.[1];
  return { packages, unpinned: [], ...(unknown ? { note: `pnpm lockfile format ${unknown} isn't read yet` } : {}) };
}

function pnpmPackages(lock: YamlMap, ctx: SourceContext): LockedPackage[] {
  const importers = yamlMap(lock.get('importers'));
  const direct = new Set<string>();
  for (const importer of importers ? [...importers.values()].map(yamlMap) : [lock]) {
    for (const group of ['dependencies', 'devDependencies', 'optionalDependencies', 'configDependencies', 'packageManagerDependencies']) {
      for (const [name, v] of yamlMap(importer?.get(group)) ?? []) {
        const version = yamlString(v) ?? yamlString(yamlMap(v)?.get('version')) ?? '';
        // An alias names the package it stands for; everything else gives only a version.
        const m = /^\d/.test(version) ? { name, version: version.replace(/[(_].*$/, '') } : pnpmKey(version);
        if (m) direct.add(`${m.name}@${m.version}`);
      }
    }
  }
  const packages: LockedPackage[] = [];
  for (const [key, v] of yamlMap(lock.get('packages')) ?? []) {
    const e = yamlMap(v);
    const resolution = yamlMap(e?.get('resolution'));
    if (yamlString(resolution?.get('type')) === 'directory' || resolution?.has('directory')) continue; // a local project
    const fromKey = pnpmKey(key);
    // `name@work:1.2.3`: a registry named in the settings, so not the default one.
    const named = fromKey ? undefined : /^(?!file:|link:|https?:|git)[\w.-]+:(\d[^(]*)/.exec(splitAt(key)?.rest ?? '');
    const name = fromKey?.name ?? yamlString(e?.get('name')) ?? splitAt(key)?.name;
    const version = fromKey?.version ?? named?.[1] ?? yamlString(e?.get('version'));
    if (!name || !version || !NPM_NAME.test(name)) continue;
    const tarball = yamlString(resolution?.get('tarball'));
    let source: PackageSource;
    if (resolution?.has('repo') || resolution?.has('commit')) source = priv('resolved from git');
    else if (tarball) source = npmSource(tarball);
    // A key that starts with a host, or holds an address, isn't from the default registry.
    else if (!fromKey || !resolution) source = priv('the lock file shows another source for it');
    else source = npmConfiguredSource(name, ctx.npmRegistries);
    packages.push({ name, version, direct: direct.has(`${name}@${version}`), source });
  }
  return packages;
}

function pnpmKey(key: string): { name: string; version: string } | undefined {
  const m = PNPM_KEY.exec(key);
  return m ? { name: m[1], version: m[2] } : undefined;
}
