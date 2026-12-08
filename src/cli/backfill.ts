// pr-this-ci backfill: computes bundles for older commits, for a project turning PR This CI on, after a pin change, or
// to bring back history retention dropped. Commits that already have a bundle for the current LogicDistillery version
// are skipped, so a backfill can be rerun safely. See docs/design/ci-precompute.md, "Retention and reruns".

import { NOTES_REF, parsePayload, readNote } from '../ci/notes';
import type { SignedBundle } from '../ci/sign';
import { git } from '../core/git';
import { DISTILLER_VERSION } from '../logic/modules';
import type { RuleIrSource } from '../logic/session';
import type { CiBundle, RunnerConfig } from '../shared/ciBundle';
import { loadSettings } from './config';
import { computeBundle, ModuleFailureError } from './run';

export interface BackfillOptions {
  root: string;
  /** Newest first, as `commitsToBackfill` lists them. */
  commits: readonly string[];
  runner: RunnerConfig;
  source: RuleIrSource;
  prThisVersion: string;
  sign: (b: CiBundle) => SignedBundle;
  /** Files a batch of signed bundles (writes notes, and pushes them). */
  file: (signed: SignedBundle[]) => Promise<void>;
  /** Recompute commits that already have a bundle for the current version. */
  force?: boolean;
  ref?: string;
  /** Bundles filed at a time, so a long backfill keeps what it has done if it stops. */
  batch?: number;
  onWarning?: (w: string) => void;
  onProgress?: (done: number, total: number, sha: string) => void;
}

export interface BackfillResult {
  computed: string[];
  skipped: string[];
  failed: { sha: string; error: string }[];
}

/** Whether a commit's note already holds its commit bundle for the current LogicDistillery version. */
async function hasCurrent(root: string, sha: string, ref: string): Promise<boolean> {
  return (await readNote(root, sha, ref)).some((e) => {
    const b = parsePayload(e);
    return b?.target.kind === 'commit' && b.target.sha === sha && b.logic?.distiller === DISTILLER_VERSION;
  });
}

export async function backfill(o: BackfillOptions): Promise<BackfillResult> {
  const ref = o.ref ?? NOTES_REF;
  const result: BackfillResult = { computed: [], skipped: [], failed: [] };
  const warned = new Set<string>();
  let pending: SignedBundle[] = [];
  const flush = async () => {
    if (pending.length) await o.file(pending);
    pending = [];
  };
  for (const [i, sha] of o.commits.entries()) {
    o.onProgress?.(i + 1, o.commits.length, sha);
    if (!o.force && (await hasCurrent(o.root, sha, ref))) {
      result.skipped.push(sha);
      continue;
    }
    try {
      const loaded = await loadSettings(o.root, sha, o.runner);
      for (const w of loaded.warnings.filter((x) => !warned.has(x))) {
        warned.add(w);
        o.onWarning?.(w);
      }
      const bundle = await computeBundle({ root: o.root, target: { kind: 'commit', rev: sha }, settings: loaded.settings, source: o.source, prThisVersion: o.prThisVersion });
      pending.push(o.sign(bundle));
      result.computed.push(sha);
    } catch (e) {
      result.failed.push({ sha, error: (e as Error).message });
      // A module that can't be downloaded or loaded fails every commit the same way (each after up to a minute's
      // timeout): stop, keep what was computed, and leave the rest for a rerun.
      if (e instanceof ModuleFailureError) break;
    }
    if (pending.length >= (o.batch ?? 25)) await flush();
  }
  await flush();
  return result;
}

/**
 * The commits a backfill covers, newest first: a range (`BASE..HEAD`), or a branch's history, either limited by
 * `since` (any date git understands). At most `limit`; `more` says whether the list was cut.
 */
export async function commitsToBackfill(root: string, what: { range?: string; branch?: string; since?: string; limit: number }): Promise<{ commits: string[]; more: boolean }> {
  const rev = what.range ?? what.branch;
  if (!rev) throw new Error('A backfill needs a range or a branch.');
  const args = ['rev-list', `--max-count=${what.limit + 1}`];
  if (what.since) args.push(`--since=${what.since}`);
  const out = await git(root, [...args, '--end-of-options', rev, '--']);
  const all = out.split('\n').map((l) => l.trim()).filter(Boolean);
  return { commits: all.slice(0, what.limit), more: all.length > what.limit };
}
