// Dependency changes and known vulnerabilities (docs/design/dependency-vulnerabilities.md). Shared by the extension
// host and the webview, so nothing here may import Node or VS Code.

/** OSV.dev's ecosystem names, exactly as its API spells them. */
export type Ecosystem = 'npm' | 'PyPI' | 'Go' | 'crates.io' | 'NuGet' | 'Maven';

export const ECOSYSTEMS: readonly Ecosystem[] = ['npm', 'PyPI', 'Go', 'crates.io', 'NuGet', 'Maven'];

export const isEcosystem = (v: unknown): v is Ecosystem => typeof v === 'string' && (ECOSYSTEMS as readonly string[]).includes(v);

export const ECOSYSTEM_LABELS: Record<Ecosystem, string> = { npm: 'npm', PyPI: 'PyPI', Go: 'Go', 'crates.io': 'Cargo', NuGet: 'NuGet', Maven: 'Maven' };

/**
 * Where a package comes from, as far as its lock file shows. Only `public` packages are sent to OSV.dev by default:
 * anything that isn't proven to come from the public registry counts as private.
 */
export type PackageSource =
  | { kind: 'public' }
  /** `why` is shown to the user, e.g. "resolved from https://npm.acme.dev/". */
  | { kind: 'private'; why: string };

export type ChangeKind = 'added' | 'updated' | 'removed';

/** What happened to the vulnerability check for one package. */
export type CheckStatus =
  /** Sent to OSV.dev (or found in the cache) and answered. */
  | 'checked'
  /** May be private, and `prThis.vulnerabilityCheck.privatePackages` keeps those on this computer. */
  | 'private'
  /** Its ecosystem is not in `prThis.vulnerabilityCheck.ecosystems`. */
  | 'ecosystemOff'
  /** Public, but `prThis.vulnerabilityCheck.publicPackages` is `skip`. */
  | 'skipped'
  /** Removed by the change: nothing to check. */
  | 'removed';

export type Severity = 'critical' | 'high' | 'medium' | 'low' | 'unknown';

export const SEVERITIES: readonly Severity[] = ['critical', 'high', 'medium', 'low', 'unknown'];

export interface Advisory {
  /** OSV id, e.g. GHSA-xxxx-xxxx-xxxx; checked against VULN_ID before it is shown or linked. */
  id: string;
  /** CVE ids and other aliases. */
  aliases: string[];
  severity: Severity;
  /** One line, plain text; never rendered as markup. */
  summary: string;
  /** Versions that fix it for this package, as OSV lists them. */
  fixed: string[];
}

/** OSV ids: GHSA-…, CVE-…, PYSEC-…, GO-…, RUSTSEC-…, and so on. */
export const VULN_ID = /^[A-Z][A-Z0-9]*-[A-Za-z0-9._:-]{2,60}$/;

export interface DepChange {
  ecosystem: Ecosystem;
  name: string;
  kind: ChangeKind;
  /** Versions before (updated, removed). */
  from?: string[];
  /** The version the change brings in (added, updated). */
  to?: string;
  /** Listed in the manifest itself rather than pulled in by another package; undefined when the lock file doesn't say. */
  direct?: boolean;
  /** The major version changed (updated only, when both sides are semver-like). */
  major?: boolean;
  source: PackageSource;
  /** The lock or manifest file it was read from. */
  file: string;
  /** Set once the vulnerability check has run. */
  check?: CheckStatus;
  /** Known advisories for `to`; present when `check` is `checked`. */
  advisories?: Advisory[];
  /** For a change that isn't the working tree: whether HEAD still has `to`, read from HEAD's copy of `file`. */
  inHead?: boolean;
}

/** A package whose version the change sets as a range, so no exact version can be checked. */
export interface UnpinnedDep {
  ecosystem: Ecosystem;
  name: string;
  spec: string;
  file: string;
}

export interface DependencyReport {
  /** Dependency files the change touches that PR This read. */
  files: { path: string; ecosystem: Ecosystem; note?: string }[];
  changes: DepChange[];
  unpinned: UnpinnedDep[];
}

/** The state of the vulnerability check for the open change, from the host. */
export type VulnCheck =
  /** `offer`: show the banner that asks to turn it on. */
  | { status: 'off'; reason: 'setting' | 'repository'; offer: boolean }
  | { status: 'pending' }
  | { status: 'done'; checkedAt: number; sent: number }
  | { status: 'error'; message: string };

/** What the vulnerability check would send for this change, so the banner can show it before anything is sent. */
export interface VulnPreview {
  send: { ecosystem: Ecosystem; name: string; version: string }[];
  keep: { ecosystem: Ecosystem; name: string; version: string; why: string }[];
}

const RANK: Record<Severity, number> = { critical: 4, high: 3, medium: 2, low: 1, unknown: 0 };

export function worstSeverity(advisories: readonly Pick<Advisory, 'severity'>[]): Severity | undefined {
  let worst: Severity | undefined;
  for (const a of advisories) if (!worst || RANK[a.severity] > RANK[worst]) worst = a.severity;
  return worst;
}

/**
 * The lowest risk a change can be rated, given the advisories in what it brings in: critical or high → high,
 * medium → medium. Undefined when nothing raises it.
 */
export function riskFloor(changes: readonly DepChange[]): { level: 'medium' | 'high'; reasons: string[] } | undefined {
  let level: 'medium' | 'high' | undefined;
  const reasons: string[] = [];
  for (const c of changes) {
    if (!c.advisories?.length || !c.to) continue;
    const worst = worstSeverity(c.advisories)!;
    const floor = worst === 'critical' || worst === 'high' ? 'high' : worst === 'medium' ? 'medium' : undefined;
    if (!floor) continue;
    if (floor === 'high') level = 'high';
    else level ??= 'medium';
    const ids = c.advisories.slice(0, 3).map((a) => a.id).join(', ');
    reasons.push(`Brings in ${c.name} ${c.to}, known vulnerable (${worst}: ${ids}${c.advisories.length > 3 ? ', …' : ''}).`);
  }
  return level ? { level, reasons: reasons.slice(0, 6) } : undefined;
}

export const depKey = (ecosystem: Ecosystem, name: string, version: string) => `${ecosystem}\u0000${name}\u0000${version}`;
