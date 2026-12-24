// Maven's pom.xml and Gradle's lock files. Neither says which repository a package came from, so whether it is public
// depends on the repositories set up: in the POM itself here, and in the files context.ts reads.

import type { PackageSource } from '../shared/deps';
import type { LockedPackage, ParsedDeps, SourceContext } from './parse';
import { priv, PUBLIC } from './source';
import { child, childText, descendants, parseXml, type XmlNode } from './xml';

const PUBLIC_REPOS = [
  /^https?:\/\/repo1?\.maven\.(apache\.)?org\/maven2\/?$/i,
  /^https?:\/\/maven-central[\w-]*\.storage(-download)?\.googleapis\.com\/maven2\/?$/i,
  /^https?:\/\/(maven\.google\.com|dl\.google\.com\/(dl\/)?android\/maven2)\/?$/i,
  /^https?:\/\/plugins\.gradle\.org\/m2\/?$/i,
];

export const isPublicMavenRepo = (url: string) => PUBLIC_REPOS.some((r) => r.test(url.trim()));

const COORDINATE = /^[\w.-]+$/;

/** Whether a POM or settings.xml downloads from a repository other than the public ones. */
export function mavenOtherRepository(root: XmlNode): boolean {
  for (const { node, within } of descendants(root)) {
    // Not `distributionManagement`, which is where the project is published to.
    const downloads = (node.name === 'repository' && within.at(-1) === 'repositories') || (node.name === 'pluginRepository' && within.at(-1) === 'pluginRepositories');
    if (!downloads && node.name !== 'mirror') continue;
    const url = childText(node, 'url') ?? '';
    // Maven's own settings.xml blocks plain-http repositories with a mirror at 0.0.0.0.
    if (!isPublicMavenRepo(url) && !/^http:\/\/0\.0\.0\.0\/?$/.test(url)) return true;
  }
  return false;
}

/** `1.2.3` and `[1.2.3]` are exact; ranges, LATEST and RELEASE aren't. */
function mavenExact(spec: string): string | undefined {
  const v = /^\[([^,[\]()]+)\]$/.exec(spec)?.[1].trim() ?? spec;
  return /^[0-9A-Za-z][\w.+-]*$/.test(v) && !/^(LATEST|RELEASE)$/i.test(v) ? v : undefined;
}

export function parseMavenPom(text: string, ctx: SourceContext): ParsedDeps {
  const project = parseXml(text);
  if (project?.name !== 'project') return { packages: [], unpinned: [] };
  const parent = child(project, 'parent');
  const props = new Map<string, string>();
  for (const p of child(project, 'properties')?.children ?? []) if (p.text.length <= 200) props.set(p.name, p.text.trim());
  for (const key of ['groupId', 'version'] as const) {
    const inherited = childText(parent, key);
    if (inherited) props.set(`project.parent.${key}`, inherited).set(`parent.${key}`, inherited);
    const own = childText(project, key) ?? inherited;
    if (own) props.set(`project.${key}`, own).set(`pom.${key}`, own);
  }
  /** Fills in `${…}` from this file; what it doesn't define stays as written. */
  const fill = (s: string | undefined): string | undefined => {
    let out = s;
    for (let i = 0; out?.includes('${') && i < 8 && out.length < 1000; i++) out = out.replace(/\$\{([^{}]+)\}/g, (all, k: string) => props.get(k.trim()) ?? all);
    return out;
  };

  const ownGroup = fill(childText(project, 'groupId') ?? childText(parent, 'groupId'));
  // `com.acme.web` and `com.acme.core` are most likely the same organization's: its own modules, not published ones.
  const ownPrefix = ownGroup?.split('.').slice(0, 2).join('.');
  const otherRepo = ctx.mavenOtherRepo || mavenOtherRepository(project);
  const sourceOf = (group: string, version: string, scope?: string): PackageSource => {
    if (scope === 'system') return priv('a file on this computer');
    if (otherRepo) return priv('Maven is set up with another repository');
    if (ownPrefix && (group === ownPrefix || group.startsWith(`${ownPrefix}.`))) return priv("in this project's own group");
    if (/-SNAPSHOT$/i.test(version)) return priv('an unreleased snapshot');
    return PUBLIC;
  };

  const found = new Map<string, LockedPackage>();
  const versionless = new Set<string>();
  const unpinned = new Map<string, string>();
  for (const { node, within } of descendants(project)) {
    const holder = within.at(-1);
    const isDep = node.name === 'dependency' && holder === 'dependencies';
    const isPlugin = node.name === 'plugin' && holder === 'plugins' && !within.includes('reporting');
    const isExtension = node.name === 'extension' && holder === 'extensions';
    if (!isDep && !isPlugin && !isExtension && node !== parent) continue;
    const group = fill(childText(node, 'groupId')) ?? (isPlugin ? 'org.apache.maven.plugins' : undefined);
    const artifact = fill(childText(node, 'artifactId'));
    if (!group || !artifact || !COORDINATE.test(group) || !COORDINATE.test(artifact)) continue;
    const name = `${group}:${artifact}`;
    const written = childText(node, 'version');
    if (!written) {
      // Plugins get their versions from Maven itself, so only dependencies are worth listing.
      if (isDep) versionless.add(name);
      continue;
    }
    // Versioned with the project: one of its own modules.
    if (/^\$\{(project|pom)\.(parent\.)?version\}$/.test(written) && group === ownGroup) continue;
    const spec = fill(written)!;
    const version = mavenExact(spec);
    if (!version) {
      unpinned.set(name, spec);
      continue;
    }
    const key = `${name}@${version}`;
    const direct = !within.includes('dependencyManagement') && !within.includes('pluginManagement');
    const prev = found.get(key);
    if (prev) prev.direct ||= direct;
    else found.set(key, { name, version, direct, source: sourceOf(group, version, childText(node, 'scope')) });
  }
  const names = new Set<string>();
  for (const p of found.values()) {
    names.add(p.name);
    if (versionless.has(p.name)) p.direct = true; // its version is in this file's dependencyManagement
  }
  for (const name of versionless) {
    if (!names.has(name) && !unpinned.has(name)) unpinned.set(name, '(version set by a parent or BOM)');
  }
  return { packages: [...found.values()], unpinned: [...unpinned].map(([name, spec]) => ({ name, spec })) };
}

/** `gradle.lockfile`: `group:name:version=configurations`; older per-configuration files leave out the `=`. */
export function parseGradleLock(text: string, ctx: SourceContext): ParsedDeps {
  const packages: LockedPackage[] = [];
  for (const line of text.split(/\r?\n/)) {
    const m = /^([\w.-]+):([\w.-]+):([\w.+-]+)(?:=.*)?$/.exec(line.trim());
    if (!m) continue;
    const source = ctx.gradleOther ? priv(ctx.gradleOther) : /-SNAPSHOT$/i.test(m[3]) ? priv('an unreleased snapshot') : PUBLIC;
    packages.push({ name: `${m[1]}:${m[2]}`, version: m[3], source });
  }
  return { packages, unpinned: [] };
}
