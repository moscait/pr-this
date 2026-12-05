// Retention for PR This CI notes: drops the bundles a project no longer keeps and rewrites the notes ref as one commit,
// so its history doesn't grow without end. See docs/design/ci-precompute.md, "Retention and reruns".

import type { CiBundle, ResolvedSettings } from '../shared/ciBundle';
import { backoff, fetchNotes, identityEnv, NOTES_REF, parseNoteBlob, parsePayload, REJECTED, runGit, writeNoteBlob, type NoteEntry } from './notes';

const DAY = 24 * 60 * 60 * 1000;

export interface Retention {
  keep: ResolvedSettings['keep'];
  now: Date;
  /** Commits kept however old: the newest of the branches in `keep.perBranch`. */
  pinned: ReadonlySet<string>;
  /** Commits on branches other than the default branch: a range bundle whose head is one of them is still open. */
  open: ReadonlySet<string>;
}

/**
 * Whether a bundle is kept. Its age runs from the later of its commit's date and when it was filed, so a backfill of
 * old history lasts `keep.days` from the backfill. A bundle of unknown age is kept.
 */
export function retained(b: CiBundle, filed: number | undefined, committed: number | undefined, r: Retention): boolean {
  const times = [filed, committed].filter((t): t is number => t !== undefined && Number.isFinite(t));
  if (!times.length || Math.max(...times) >= r.now.getTime() - r.keep.days * DAY) return true;
  if (b.target.kind === 'commit') return r.pinned.has(b.target.sha);
  return r.keep.pullRequests === 'until-closed' && r.open.has(b.target.head);
}

export interface PruneResult {
  notes: number;
  kept: number;
  dropped: number;
  /** The notes ref's new commit, when anything was dropped (and not a dry run). */
  rewritten?: string;
}

/** Commit dates (ms) of the commits present locally. */
async function commitDates(root: string, shas: string[]): Promise<Map<string, number>> {
  const dates = new Map<string, number>();
  if (!shas.length) return dates;
  const check = await runGit(root, ['cat-file', '--batch-check'], { input: Buffer.from(shas.join('\n') + '\n') });
  const present = check.stdout.toString('utf8').split('\n').filter((l) => / commit /.test(l)).map((l) => l.split(' ')[0]);
  if (!present.length) return dates;
  const out = await runGit(root, ['log', '--no-walk=unsorted', '--stdin', '--format=%H %ct'], { input: Buffer.from(present.join('\n') + '\n') });
  for (const line of out.stdout.toString('utf8').split('\n')) {
    const [sha, t] = line.split(' ');
    if (sha && t) dates.set(sha, Number(t) * 1000);
  }
  return dates;
}

/**
 * Drops what retention no longer keeps from the local notes ref, and rewrites it as a single commit with no history (also
 * when nothing is dropped, so the history each filed note adds doesn't pile up).
 */
export async function pruneNotes(root: string, r: Retention, opts: { ref?: string; dryRun?: boolean } = {}): Promise<PruneResult> {
  const ref = opts.ref ?? NOTES_REF;
  const old = (await runGit(root, ['rev-parse', '--verify', '--quiet', ref], { okCodes: [1] })).stdout.toString('utf8').trim();
  if (!old) return { notes: 0, kept: 0, dropped: 0 };
  const listed = (await runGit(root, ['notes', `--ref=${ref}`, 'list'])).stdout.toString('utf8');
  const notes = listed
    .split('\n')
    .map((l) => l.trim().split(' '))
    .filter((p) => p.length === 2);
  const dates = await commitDates(
    root,
    notes.map(([, commit]) => commit),
  );

  const tree: string[] = [];
  let kept = 0;
  let dropped = 0;
  for (const [blob, commit] of notes) {
    const entries = parseNoteBlob((await runGit(root, ['cat-file', 'blob', blob])).stdout);
    const keep: NoteEntry[] = entries.filter((e) => {
      const b = parsePayload(e);
      return !!b && retained(b, e.filed ? Date.parse(e.filed) : undefined, dates.get(commit), r);
    });
    kept += keep.length;
    dropped += entries.length - keep.length;
    if (!keep.length) continue;
    const id = keep.length === entries.length ? blob : opts.dryRun ? blob : await writeNoteBlob(root, keep);
    tree.push(`100644 blob ${id}\t${commit}`);
  }
  const result: PruneResult = { notes: tree.length, kept, dropped };
  const history = (await runGit(root, ['rev-parse', '--verify', '--quiet', `${ref}^`], { okCodes: [1] })).code === 0;
  if ((!dropped && tree.length === notes.length && !history) || opts.dryRun) return result;

  const treeId = (await runGit(root, ['mktree'], { input: Buffer.from(tree.map((l) => l + '\n').join('')) })).stdout.toString('utf8').trim();
  const env = await identityEnv(root);
  const commit = (await runGit(root, ['commit-tree', treeId, '-m', 'pr-this-ci: prune'], { env })).stdout.toString('utf8').trim();
  await runGit(root, ['update-ref', ref, commit, old]);
  return { ...result, rewritten: commit };
}

/**
 * Prunes `remote`'s notes: fetches them, prunes, and force-pushes the rewritten ref only if nobody pushed in between
 * (`--force-with-lease`); otherwise starts over, so a runner's new bundle is never lost.
 */
export async function pruneRemote(root: string, r: Retention, remote: string, opts: { ref?: string; dryRun?: boolean; attempts?: number } = {}): Promise<PruneResult> {
  const ref = opts.ref ?? NOTES_REF;
  for (let i = 1; ; i++) {
    if (!(await fetchNotes(root, remote, ref))) return { notes: 0, kept: 0, dropped: 0 };
    const fetched = (await runGit(root, ['rev-parse', ref])).stdout.toString('utf8').trim();
    const result = await pruneNotes(root, r, { ref, dryRun: opts.dryRun });
    if (!result.rewritten) return result;
    try {
      await runGit(root, ['push', '--quiet', `--force-with-lease=${ref}:${fetched}`, remote, `+${ref}:${ref}`]);
      return result;
    } catch (e) {
      if (i >= (opts.attempts ?? 8) || !REJECTED.test((e as Error).message)) throw e;
      await backoff(i);
    }
  }
}

/** Branch tips by branch name: `remote`'s branches (fetched into a private namespace), else the local and remote-tracking ones. */
export async function branchTips(root: string, remote?: string): Promise<Map<string, string[]>> {
  const ns = 'refs/pr-this-ci/heads';
  if (remote) await runGit(root, ['fetch', '--quiet', '--prune', '--no-tags', remote, `+refs/heads/*:${ns}/*`]);
  const patterns = remote ? [ns] : ['refs/heads', 'refs/remotes'];
  const out = (await runGit(root, ['for-each-ref', '--format=%(objectname) %(refname)', ...patterns])).stdout.toString('utf8');
  const tips = new Map<string, string[]>();
  for (const line of out.split('\n')) {
    const [sha, name] = line.split(' ');
    if (!sha || !name || name.endsWith('/HEAD')) continue;
    const short = name.startsWith(`${ns}/`) ? name.slice(ns.length + 1) : name.startsWith('refs/heads/') ? name.slice(11) : name.replace(/^refs\/remotes\/[^/]+\//, '');
    tips.set(short, [...(tips.get(short) ?? []), sha]);
  }
  return tips;
}

/** The retention inputs that come from branches: the pinned newest commits, and the commits still open for review. */
export async function branchRetention(root: string, tips: Map<string, string[]>, defaultName: string | undefined, keep: ResolvedSettings['keep']): Promise<{ pinned: Set<string>; open: Set<string> }> {
  const revList = async (args: string[]) => new Set((await runGit(root, ['rev-list', ...args])).stdout.toString('utf8').split('\n').filter(Boolean));
  const pinned = new Set<string>();
  for (const name of keep.perBranch?.branches ?? []) {
    for (const tip of tips.get(name) ?? []) (await revList(['--first-parent', `--max-count=${keep.perBranch!.count}`, tip])).forEach((c) => pinned.add(c));
  }
  const others = [...tips].filter(([name]) => name !== defaultName).flatMap(([, shas]) => shas);
  const base = defaultName ? (tips.get(defaultName) ?? []) : [];
  const open = others.length ? await revList([...new Set(others), ...(base.length ? ['--not', ...base] : [])]) : new Set<string>();
  return { pinned, open };
}
