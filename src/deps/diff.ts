import type { DepChange, Ecosystem, UnpinnedDep } from '../shared/deps';
import type { LockedPackage, ParsedDeps } from './parse';

const leadingNumbers = (v: string) => /^v?(\d+)(?:\.(\d+))?/.exec(v);

/** A semver major change, or a minor change below 1.0 (which semver treats as breaking). */
export function isMajorChange(from: string, to: string): boolean {
  const a = leadingNumbers(from);
  const b = leadingNumbers(to);
  if (!a || !b) return false;
  if (a[1] !== b[1]) return true;
  return a[1] === '0' && a[2] !== undefined && b[2] !== undefined && a[2] !== b[2];
}

const KIND_ORDER = { added: 0, updated: 1, removed: 2 } as const;

/**
 * What a change did to one dependency file's packages. A package may be locked at several versions (npm nests them),
 * so versions are compared per name: a version the change brings in is `added` when the name is new, else `updated`
 * from the versions it no longer has.
 */
export function diffPackages(file: string, ecosystem: Ecosystem, before: ParsedDeps | undefined, after: ParsedDeps | undefined): DepChange[] {
  const group = (pkgs: LockedPackage[] | undefined) => {
    const m = new Map<string, Map<string, LockedPackage>>();
    for (const p of pkgs ?? []) {
      const byVersion = m.get(p.name) ?? new Map<string, LockedPackage>();
      const prev = byVersion.get(p.version);
      // The same version at several install paths: direct if any of them is.
      if (!prev || (p.direct && !prev.direct)) byVersion.set(p.version, p);
      m.set(p.name, byVersion);
    }
    return m;
  };
  const b = group(before?.packages);
  const a = group(after?.packages);
  const out: DepChange[] = [];
  for (const name of new Set([...b.keys(), ...a.keys()])) {
    const vb = b.get(name) ?? new Map<string, LockedPackage>();
    const va = a.get(name) ?? new Map<string, LockedPackage>();
    const added = [...va.keys()].filter((v) => !vb.has(v));
    const removed = [...vb.keys()].filter((v) => !va.has(v));
    if (!added.length && !removed.length) continue;
    for (const v of added) {
      const p = va.get(v)!;
      const from = vb.size ? removed : [];
      out.push({
        ecosystem,
        name,
        kind: from.length ? 'updated' : 'added',
        ...(from.length ? { from } : {}),
        to: v,
        ...(p.direct !== undefined ? { direct: p.direct } : {}),
        ...(from.length && from.some((f) => isMajorChange(f, v)) ? { major: true } : {}),
        source: p.source,
        file,
      });
    }
    if (!added.length) {
      const p = vb.get(removed[0])!;
      out.push({ ecosystem, name, kind: 'removed', from: removed, ...(p.direct !== undefined ? { direct: p.direct } : {}), source: p.source, file });
    }
  }
  return out;
}

/** Packages a change sets to a range, from the after side only (a range the change removed doesn't matter). */
export function newUnpinned(file: string, ecosystem: Ecosystem, before: ParsedDeps | undefined, after: ParsedDeps | undefined): UnpinnedDep[] {
  const had = new Set((before?.unpinned ?? []).map((u) => `${u.name}\u0000${u.spec}`));
  return (after?.unpinned ?? []).filter((u) => !had.has(`${u.name}\u0000${u.spec}`)).map((u) => ({ ...u, ecosystem, file }));
}

/**
 * Joins the changes of several files. The same package and version from two files (a project file and its lock file)
 * is listed once, from the file given first. Direct dependencies come first, then added, updated and removed.
 */
export function mergeChanges(lists: DepChange[][]): DepChange[] {
  const seen = new Set<string>();
  const out: DepChange[] = [];
  for (const list of lists) {
    for (const c of list) {
      const key = [c.ecosystem, c.ecosystem === 'NuGet' ? c.name.toLowerCase() : c.name, c.kind, c.to ?? c.from?.join()].join('\u0000');
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(c);
    }
  }
  return out.sort(
    (x, y) =>
      Number(y.direct === true) - Number(x.direct === true) ||
      KIND_ORDER[x.kind] - KIND_ORDER[y.kind] ||
      x.ecosystem.localeCompare(y.ecosystem) ||
      x.name.localeCompare(y.name),
  );
}
