// Decides which packages the vulnerability check may send, from the user's settings. Everything that leaves the
// computer goes through `planCheck`: a package is sent only when the check is on, its ecosystem is checked, and it
// is public (or the user chose to send private packages too); a `privatePatterns` match is never public.

import { depKey, type CheckStatus, type DepChange, type Ecosystem, type VulnPreview } from '../shared/deps';
import type { OsvQuery, OsvResults } from './osv';

export interface CheckSettings {
  publicPackages: 'send' | 'skip';
  /** Already confirmed by the user on this computer when `send`; see `effectiveSettings` in config.ts. */
  privatePackages: 'skip' | 'send';
  privatePatterns: readonly string[];
  ecosystems: readonly Ecosystem[];
}

/**
 * Whether `name` matches one of the user's private name patterns (`*` matches anything; case is ignored). A Maven
 * name (`com.acme:lib`) also matches by its group alone, so `com.acme` and `com.acme.*` both cover it.
 */
export function matchesPrivatePattern(name: string, patterns: readonly string[]): boolean {
  const group = name.includes(':') ? name.slice(0, name.indexOf(':')) : undefined;
  const names = group ? [name, group, `${group}.`] : [name];
  return patterns.some((p) => {
    const pat = p.trim();
    if (!pat) return false;
    const re = new RegExp(`^${pat.replace(/[.+^${}()|[\]\\?]/g, '\\$&').replace(/\*/g, '.*')}$`, 'i');
    return names.some((n) => re.test(n));
  });
}

export interface CheckPlan {
  /** What would be sent to OSV.dev, deduplicated. */
  send: OsvQuery[];
  /** The status of each change, by index in the list given. */
  statuses: CheckStatus[];
  preview: VulnPreview;
}

export function planCheck(changes: readonly DepChange[], s: CheckSettings): CheckPlan {
  const send = new Map<string, OsvQuery>();
  const keep = new Map<string, VulnPreview['keep'][number]>();
  const statuses = changes.map((c): CheckStatus => {
    if (c.kind === 'removed' || !c.to) return 'removed';
    if (!s.ecosystems.includes(c.ecosystem)) return 'ecosystemOff';
    const patternPrivate = matchesPrivatePattern(c.name, s.privatePatterns);
    const isPrivate = patternPrivate || c.source.kind === 'private';
    const q = { ecosystem: c.ecosystem, name: c.name, version: c.to };
    if (isPrivate && (patternPrivate || s.privatePackages !== 'send')) {
      // A name the user listed as private is never sent, whatever privatePackages says.
      const why = c.source.kind === 'private' ? c.source.why : 'matches prThis.vulnerabilityCheck.privatePatterns';
      keep.set(depKey(c.ecosystem, c.name, c.to), { ...q, why });
      return 'private';
    }
    if (!isPrivate && s.publicPackages !== 'send') return 'skipped';
    send.set(depKey(c.ecosystem, c.name, c.to), q);
    return 'checked';
  });
  return { send: [...send.values()], statuses, preview: { send: [...send.values()], keep: [...keep.values()] } };
}

/** The changes with each one's check status and, for those sent, their advisories. */
export function applyResults(changes: readonly DepChange[], plan: Pick<CheckPlan, 'statuses'>, results: OsvResults): DepChange[] {
  return changes.map((c, i) => {
    const check = plan.statuses[i];
    if (check !== 'checked' || !c.to) return { ...c, check, advisories: undefined };
    return { ...c, check, advisories: results.get(depKey(c.ecosystem, c.name, c.to)) ?? [] };
  });
}
