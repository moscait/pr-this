// Where a package came from: the pieces every lock-file reader shares. Anything not proven public is private.

import type { PackageSource } from '../shared/deps';

export const PUBLIC: PackageSource = { kind: 'public' };
export const priv = (why: string): PackageSource => ({ kind: 'private', why });

/** The npm registry, and the name Yarn uses for the same one. */
const NPM_REGISTRIES = ['https://registry.npmjs.org/', 'https://registry.yarnpkg.com/'];

/** Whether `url` is the public npm registry itself, as a registry setting names it. */
export const isPublicNpmRegistry = (url: string) => /^https?:\/\/registry\.(npmjs\.org|yarnpkg\.com)\/?$/i.test(url.trim());

export function npmSource(resolved: unknown): PackageSource {
  if (typeof resolved !== 'string' || !resolved) return priv('the lock file gives no registry address for it');
  if (NPM_REGISTRIES.some((r) => resolved.startsWith(r))) return PUBLIC;
  return priv(`resolved from ${describeOrigin(resolved)}`);
}

/** The host (or kind) of an address, never its path or credentials. */
export function describeOrigin(url: string): string {
  if (/^(file|link|portal):/.test(url)) return 'a local path';
  if (/^git(\+|:|@)|^github:|\.git(#|$)/.test(url)) return 'git';
  try {
    return new URL(url).host || 'another source';
  } catch {
    return 'another source';
  }
}

/** The npm registries set up for a project that its lock file doesn't name (Yarn 2+ and pnpm). */
export interface NpmRegistries {
  /** Every setting found for the default registry names the public one (or there is none). */
  defaultPublic: boolean;
  /** Scopes (`@acme`) set to another registry. */
  privateScopes: readonly string[];
}

/** The source of an npm package whose lock file leaves its registry out; `undefined` settings couldn't be read. */
export function npmConfiguredSource(name: string, registries: NpmRegistries | undefined): PackageSource {
  if (!registries) return priv("the registry settings couldn't be read, so it may be private");
  const scope = name.startsWith('@') ? name.slice(0, name.indexOf('/')).toLowerCase() : undefined;
  // Yarn and pnpm get @jsr packages from npm.jsr.io without any setting.
  if (scope === '@jsr') return priv('from npm.jsr.io');
  if (scope && registries.privateScopes.includes(scope)) return priv(`${scope} is set to another registry`);
  return registries.defaultPublic ? PUBLIC : priv('another npm registry is set up');
}
