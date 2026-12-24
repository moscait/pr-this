// The dependency changes of a change session (step 1): both versions of each dependency file it touches, read the
// way logic changes and code metrics read them, compared package by package. Local only: no network.

import * as path from 'path';
import type { ChangeSession, DiffFile } from '../shared/types';
import type { DepChange, DependencyReport, Ecosystem } from '../shared/deps';
import { BlobTooLargeError, blobsAt, readBlob, sessionSides, type Side } from '../core/sides';
import { git } from '../core/git';
import { decodeTextBuffer } from '../core/utf16';
import { DEP_FILE_ECOSYSTEM, depFileKind, MAX_DEP_FILE_BYTES, parseDepFile, type DepFileKind, type ParsedDeps, type SourceContext } from './parse';
import { diffPackages, mergeChanges, newUnpinned } from './diff';
import { sourceContext } from './context';

/** Lock files before project files, so a package listed in both is reported from its lock file. */
const KIND_ORDER: Record<DepFileKind, number> = {
  'npm-lock': 0,
  'yarn-lock': 0,
  'pnpm-lock': 0,
  'poetry-lock': 0,
  'uv-lock': 0,
  'cargo-lock': 0,
  'nuget-lock': 0,
  'gradle-lock': 0,
  'go-mod': 1,
  requirements: 1,
  'maven-pom': 1,
  'nuget-project': 2,
};

export function dependencyFiles(files: readonly DiffFile[]): { file: DiffFile; kind: DepFileKind }[] {
  return files
    .map((file) => ({ file, kind: depFileKind(file.path) ?? (file.oldPath ? depFileKind(file.oldPath) : undefined) }))
    .filter((x): x is { file: DiffFile; kind: DepFileKind } => !!x.kind)
    .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.file.path.localeCompare(b.file.path));
}

class TooLarge extends Error {}

async function readText(side: Side): Promise<string | undefined> {
  if ('missing' in side) return undefined;
  if ('tooLarge' in side) throw new TooLarge();
  try {
    return decodeTextBuffer(await side.read())?.text ?? ''; // binary content: no packages
  } catch (e) {
    if (e instanceof BlobTooLargeError) throw new TooLarge();
    throw e;
  }
}

export interface ReportOptions {
  /** Defaults to reading this computer's package manager configuration. */
  context?: (needs: Parameters<typeof sourceContext>[1]) => Promise<SourceContext>;
}

export async function dependencyReport(session: ChangeSession, opts: ReportOptions = {}): Promise<DependencyReport> {
  const deps = dependencyFiles(session.files);
  const report: DependencyReport = { files: [], changes: [], unpinned: [] };
  if (!deps.length) return report;
  const ecosystems = new Set(deps.map((d) => DEP_FILE_ECOSYSTEM[d.kind]));
  const dirsOf = (...kinds: DepFileKind[]) => deps.filter((d) => kinds.includes(d.kind)).map((d) => path.dirname(d.file.path));
  const needs = {
    pip: deps.some((d) => d.kind === 'requirements'),
    go: ecosystems.has('Go'),
    nuget: ecosystems.has('NuGet'),
    nugetDirs: dirsOf('nuget-lock', 'nuget-project'),
    npmDirs: dirsOf('yarn-lock', 'pnpm-lock'),
    mavenDirs: dirsOf('maven-pom'),
    gradleDirs: dirsOf('gradle-lock'),
  };
  const ctx = await (opts.context ?? ((n) => sourceContext(session.repoRoot, n)))(needs);
  const sides = await sessionSides(session, deps.map((d) => d.file), MAX_DEP_FILE_BYTES);
  const lists: DepChange[][] = [];
  const parsedAfter = new Map<string, { kind: DepFileKind; parsed?: ParsedDeps }>();
  for (const { file, kind } of deps) {
    const ecosystem = DEP_FILE_ECOSYSTEM[kind];
    const s = sides.get(file)!;
    let before: ParsedDeps | undefined;
    let after: ParsedDeps | undefined;
    try {
      const [b, a] = await Promise.all([readText(s.before), readText(s.after)]);
      before = b === undefined ? undefined : parseDepFile(kind, b, ctx);
      after = a === undefined ? undefined : parseDepFile(kind, a, ctx);
    } catch (e) {
      report.files.push({ path: file.path, ecosystem, note: e instanceof TooLarge ? 'too large to read' : "couldn't be read" });
      continue;
    }
    const changes = diffPackages(file.path, ecosystem, before, after);
    const nothing = !changes.length && (before || after) && !before?.packages.length && !after?.packages.length;
    const note = after?.note ?? before?.note ?? (nothing ? 'no exact versions in it' : undefined);
    report.files.push({ path: file.path, ecosystem, ...(note ? { note } : {}) });
    lists.push(changes);
    report.unpinned.push(...newUnpinned(file.path, ecosystem, before, after));
    parsedAfter.set(file.path, { kind });
  }
  report.changes = mergeChanges(lists);
  await markInHead(session, report, parsedAfter, ctx);
  return report;
}

/**
 * For a commit or range that isn't HEAD itself: whether HEAD still has each version the change brought in, read from
 * HEAD's copy of the same file. Unknown (left unset) when HEAD can't be read.
 */
async function markInHead(session: ChangeSession, report: DependencyReport, files: Map<string, { kind: DepFileKind }>, ctx: SourceContext): Promise<void> {
  if (!session.rightRef || !report.changes.some((c) => c.to)) return;
  let head: string;
  try {
    head = (await git(session.repoRoot, ['rev-parse', '--verify', '--quiet', 'HEAD'])).trim();
  } catch {
    return;
  }
  const right = session.rightRef.length === 40 ? session.rightRef : (await git(session.repoRoot, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${session.rightRef}^{commit}`]).catch(() => '')).trim();
  if (!head || head === right) return;
  const paths = [...files.keys()];
  const blobs = await blobsAt(session.repoRoot, head, paths).catch(() => new Map<string, string>());
  const inHead = new Map<string, Set<string>>();
  for (const p of paths) {
    const sha = blobs.get(p);
    const set = new Set<string>();
    if (sha) {
      try {
        const text = decodeTextBuffer(await readBlob(session.repoRoot, sha, MAX_DEP_FILE_BYTES))?.text ?? '';
        for (const pkg of parseDepFile(files.get(p)!.kind, text, ctx).packages) set.add(`${pkg.name}\u0000${pkg.version}`);
      } catch {
        continue; // unknown for this file
      }
    }
    inHead.set(p, set);
  }
  for (const c of report.changes) {
    const set = inHead.get(c.file);
    if (c.to && set) c.inHead = set.has(`${c.name}\u0000${c.to}`);
  }
}

export const ecosystemsIn = (r: DependencyReport): Ecosystem[] => [...new Set(r.changes.map((c) => c.ecosystem))];
