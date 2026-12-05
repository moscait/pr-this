// Rule history (phase 5): the commits that changed one rule's logic, newest first. Built from commit logic summaries
// (the same index the logic filters use), following the rule by `rule_key` through renames, moves between files and
// parameter-type changes (`previous_rule_key`, commit-logic/2).

import { commitLogicFiles, fileCommits } from '../core/git';
import { sessionSides, type Side } from '../core/sides';
import type { CommitInfo, LogicLanguage } from '../shared/types';
import type { CommitLogic } from './history';
import { MAX_COMMIT_FILES, settleCommitDialects } from './history';
import { fileLanguage } from '../shared/logic';
import type { LdChangedRules } from './protocol';
import type { RuleIrSource } from './ruleIr';
import { distillLimit, logicApplies, rulePseudocode } from './session';

/** At most this many commits of the rule's file are looked at. */
export const MAX_HISTORY_COMMITS = 100;

export type HistoryChange = 'added' | 'removed' | 'modified' | 'moved' | 'moved and modified';

export interface HistoryEntry {
  commit: CommitInfo;
  change: HistoryChange;
  /** The rule's key and name after the commit (before it, for a removal). */
  key: string;
  name: string;
  /** Its key before the commit, when a parameter-type change gave it a new one. */
  previousKey?: string;
  /** The file the rule is in after the commit; for a move, also the file it left. */
  path: string;
  from?: string;
}

export interface RuleHistory {
  name: string;
  key: string;
  /** The file the history started from. */
  path: string;
  entries: HistoryEntry[];
  /** Commits looked at. */
  looked: number;
  /** The oldest commit looked at, to say how far back the history goes. */
  oldest?: CommitInfo;
  /** The commit that added the rule was found, so nothing older can matter. */
  complete: boolean;
  /** The commit limit stopped the search before the rule's first commit. */
  limited: boolean;
  /** Commits whose summary left files undescribed, so a change to the rule there could have been missed. */
  partial: number;
}

export interface RuleHistoryDeps {
  /** A commit's logic summary: from the index, or built and recorded. */
  summary: (root: string, sha: string, signal?: AbortSignal) => Promise<CommitLogic>;
  /** Called after each commit is looked at. */
  onProgress?: (looked: number) => void;
  signal?: AbortSignal;
  max?: number;
}

/**
 * Walks back from `rev` through the commits that changed `path`, keeping those where the rule (by key) was added,
 * removed or modified, or moved. A move continues the walk in the file the rule came from; a parameter-type change
 * continues it under the rule's earlier key.
 */
export async function ruleHistory(root: string, start: { rev: string; path: string; key: string; name: string }, deps: RuleHistoryDeps): Promise<RuleHistory> {
  const max = deps.max ?? MAX_HISTORY_COMMITS;
  const out: RuleHistory = { name: start.name, key: start.key, path: start.path, entries: [], looked: 0, complete: false, limited: false, partial: 0 };
  let key = start.key;
  let path = start.path;
  let rev = start.rev;
  const seen = new Set<string>();
  walk: while (out.looked < max) {
    const wanted = max - out.looked;
    const listed = await fileCommits(root, rev, path, wanted);
    const commits = listed.filter((c) => !seen.has(c.sha));
    if (!commits.length) break;
    for (const c of commits) {
      if (deps.signal?.aborted) throw new Error('Cancelled.');
      seen.add(c.sha);
      out.looked++;
      out.oldest = c;
      const s = await deps.summary(root, c.sha, deps.signal);
      deps.onProgress?.(out.looked);
      if (!s.complete) out.partial++;
      const moved = s.moved.find((m) => m.rule_key === key);
      if (moved) {
        out.entries.push({ commit: c, change: moved.change === 'modified' ? 'moved and modified' : 'moved', key, name: moved.qualified_name, path: moved.to, from: moved.from });
        // Earlier history is in the file it came from.
        path = moved.from;
        rev = `${c.sha}^`;
        continue walk;
      }
      for (const f of s.files) {
        const r = f.rules.find((x) => x.rule_key === key);
        if (!r || r.change === 'reformatted') continue;
        out.entries.push({ commit: c, change: r.change, key, name: r.qualified_name, path: f.path, ...(r.previous_rule_key ? { previousKey: r.previous_rule_key } : {}) });
        if (r.previous_rule_key) key = r.previous_rule_key;
        if (r.change === 'added') {
          out.complete = true;
          break walk;
        }
        break;
      }
    }
    if (out.looked >= max) {
      out.limited = true;
      break;
    }
    // Fewer commits than asked for: the file's history is exhausted.
    if (listed.length < wanted) break;
  }
  return out;
}

/**
 * The rule's pseudocode before and after an entry's commit, recomputed from cached RuleIR (summaries keep no code).
 * For a move, `before` comes from the file it left and `after` from the file it reached.
 */
export async function entryPseudocode(
  source: RuleIrSource,
  root: string,
  entry: HistoryEntry,
  opts: { enabled: ReadonlySet<LogicLanguage>; exclude: string[]; signal?: AbortSignal },
): Promise<{ before?: string; after?: string }> {
  const listed = await commitLogicFiles(root, entry.commit.sha, opts.exclude, MAX_COMMIT_FILES);
  // The same dialects the commit's summary used.
  await settleCommitDialects(source, root, listed, opts.signal);
  const report = async (path: string): Promise<LdChangedRules | undefined> => {
    const f = listed.files?.find((x) => x.path === path);
    const lang = f && fileLanguage(f);
    if (!f || !lang || !logicApplies(f, opts.enabled)) return undefined;
    const sides = await sessionSides({ repoRoot: root, leftRef: listed.parent, rightRef: listed.sha }, [f], distillLimit(f.path));
    const { before, after } = sides.get(f)!;
    const ir = (side: Side, p: string) => ('sha' in side ? source.get(lang, side.sha, p, side.read, opts.signal) : Promise.resolve(undefined));
    const hunks = f.hunks.map((h) => ({ old_start: h.oldStart, old_lines: h.oldLines, new_start: h.newStart, new_lines: h.newLines }));
    return source.distiller.changedRules(lang, await ir(before, f.oldPath ?? f.path), await ir(after, f.path), hunks, opts.signal);
  };
  const find = (r: LdChangedRules | undefined, key: string) => r?.rules.find((x) => x.rule_key === key);
  if (entry.from) {
    const [from, to] = await Promise.all([report(entry.from), report(entry.path)]);
    return { before: rulePseudocode(find(from, entry.key)?.before_pseudocode), after: rulePseudocode(find(to, entry.key)?.after_pseudocode) };
  }
  const r = find(await report(entry.path), entry.key);
  return { before: rulePseudocode(r?.before_pseudocode), after: rulePseudocode(r?.after_pseudocode) };
}

/** The rule whose lines contain `line` (1-based) in a file's RuleIR, innermost first; keys come from LogicDistillery. */
export async function ruleAt(source: RuleIrSource, lang: LogicLanguage, ir: string, line: number): Promise<{ key: string; name: string } | undefined> {
  // Compared with nothing, every rule comes back as added, with its key and lines.
  const all = await source.distiller.changedRules(lang, undefined, ir, []);
  const hits = all.rules.filter((r) => r.rule_key && r.after_lines && r.after_lines.start_line <= line && line <= r.after_lines.end_line);
  hits.sort((a, b) => a.after_lines!.end_line - a.after_lines!.start_line - (b.after_lines!.end_line - b.after_lines!.start_line));
  const r = hits[0];
  return r && { key: r.rule_key!, name: r.qualified_name };
}
