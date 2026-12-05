// Logic across history (phase 5): one LogicDistillery commit logic summary (`commit-logic/1`) per commit, built locally
// and kept in a small index, so the Changes view can filter commits by the rules they changed or hide cosmetic ones.

import { promises as fs } from 'fs';
import * as path from 'path';
import { commitLogicFiles, type CommitFilter } from '../core/git';
import { sessionSides, type Side } from '../core/sides';
import type { DiffFile, LogicLanguage } from '../shared/types';
import { fileLanguage } from '../shared/logic';
import { settleSessionDialects } from './dialect';
import { COMMIT_LOGIC_SCHEMA, LogicModuleError } from './modules';
import type { LdCommitFile, LdCommitLogic } from './protocol';
import type { RuleIrSource } from './ruleIr';
import { distillLimit, logicApplies, logicEligible } from './session';

/** Commits changing more files than this are summarized as incomplete without distilling (merges, vendoring). */
export const MAX_COMMIT_FILES = 300;

/** Directories LogicDistillery's CLI never describes (its `is_ignored_path`), matched exactly against any folder in a path. */
const SKIPPED_DIRS = new Set(['.git', 'target', 'node_modules', '.venv', 'venv', '__pycache__', 'dist', 'build', '.logic-distillery', '.worktrees']);

/** True for a path LogicDistillery's CLI skips, so PR This leaves it undescribed too and both build the same summary. */
export function skippedPath(p: string): boolean {
  const parts = p.split('/');
  return parts.pop() === 'LOGIC.distilled.md' || parts.some((d) => SKIPPED_DIRS.has(d));
}

/**
 * Gives a commit's `.sql` files their dialect by the rule agreed with LogicDistillery: from the commit's blobs, an
 * undecided one taking the majority of the commit's other describable `.sql` files.
 */
export async function settleCommitDialects(source: RuleIrSource, root: string, listed: Awaited<ReturnType<typeof commitLogicFiles>>, signal?: AbortSignal): Promise<void> {
  if (!listed.files) return;
  const describable = (f: DiffFile) => logicEligible(f) && !listed.special.has(f.path) && !skippedPath(f.path) && !(f.oldPath && skippedPath(f.oldPath));
  await settleSessionDialects(source.distiller, { repoRoot: root, leftRef: listed.parent, rightRef: listed.sha }, listed.files.filter(describable), signal);
}

/** A commit's logic summary as kept in the index: LogicDistillery's, with only the number of undescribed files. */
export type CommitLogic = Omit<LdCommitLogic, 'undescribed'> & { undescribed: number };

export interface CommitLogicOptions {
  enabled: ReadonlySet<LogicLanguage>;
  /** `prThis.excludeFromAI`: matching files are never read. */
  exclude: string[];
  signal?: AbortSignal;
  maxFiles?: number;
}

/**
 * What a summary depends on besides the commit: the languages turned on and the excluded files. A summary built under
 * other settings is ignored, like one from another distiller version.
 */
export function logicScope(enabled: ReadonlySet<LogicLanguage>, exclude: readonly string[]): string {
  return JSON.stringify([[...enabled].sort(), [...exclude].sort()]);
}

function summaryOf(version: string, undescribed: string[], files: LdCommitLogic['files'] = []): LdCommitLogic {
  const complete = undescribed.length === 0;
  return { schema: COMMIT_LOGIC_SCHEMA, distiller_version: version, files, moved: [], cosmetic: complete && !files.length, complete, undescribed: [...undescribed].sort() };
}

const compact = (s: LdCommitLogic): CommitLogic => ({ ...s, undescribed: s.undescribed.length });

/** A problem with one file only: it is left undescribed and the rest of the commit is still summarized. */
class FileSkip extends Error {}

/**
 * Builds a commit's logic summary: its files from `git diff-tree` against the first parent, both sides' RuleIR from the
 * shared cache, then LogicDistillery's `commit_changes`. Files it can't describe (another language, a language left off,
 * excluded, secret, a symlink or submodule, under a directory LogicDistillery skips, too large, not text, failing to parse) are passed as undescribed. Throws when
 * a module can't be loaded, so the commit is tried again later rather than recorded as incomplete.
 */
export async function buildCommitLogic(source: RuleIrSource, root: string, sha: string, opts: CommitLogicOptions): Promise<CommitLogic> {
  return compact(await buildCommitSummary(source, root, sha, opts));
}

/** The commit's summary exactly as LogicDistillery's contract defines it, undescribed paths included. */
export async function buildCommitSummary(source: RuleIrSource, root: string, sha: string, opts: CommitLogicOptions): Promise<LdCommitLogic> {
  const version = source.version;
  const listed = await commitLogicFiles(root, sha, opts.exclude, opts.maxFiles ?? MAX_COMMIT_FILES);
  if (!listed.files) return summaryOf(version, listed.paths);

  const undescribed: string[] = [];
  const candidates: DiffFile[] = [];
  const describable = (f: DiffFile) => !listed.special.has(f.path) && !skippedPath(f.path) && !(f.oldPath && skippedPath(f.oldPath));
  if (opts.enabled.size) await settleCommitDialects(source, root, listed, opts.signal);
  for (const f of listed.files) {
    if (logicApplies(f, opts.enabled) && describable(f)) candidates.push(f);
    else undescribed.push(f.path);
  }
  const sides = candidates.length ? await sessionSides({ repoRoot: root, leftRef: listed.parent, rightRef: listed.sha }, candidates, (f) => distillLimit(f.path)) : new Map();

  const files: LdCommitFile[] = [];
  for (const f of candidates) {
    if (opts.signal?.aborted) throw new Error('Cancelled.');
    const lang = fileLanguage(f)!;
    const { before, after } = sides.get(f)! as { before: Side; after: Side };
    const ir = async (side: Side, filePath: string): Promise<string | undefined> => {
      if ('tooLarge' in side) throw new FileSkip();
      if ('missing' in side) return undefined;
      return source.get(lang, side.sha, filePath, side.read, opts.signal);
    };
    try {
      const beforeIr = await ir(before, f.oldPath ?? f.path);
      const afterIr = await ir(after, f.path);
      if (beforeIr === undefined && afterIr === undefined) throw new FileSkip();
      files.push({
        path: f.path,
        ...(f.oldPath && f.oldPath !== f.path ? { old_path: f.oldPath } : {}),
        language: lang,
        ...(beforeIr !== undefined ? { before: beforeIr } : {}),
        ...(afterIr !== undefined ? { after: afterIr } : {}),
        // A workbook's diff is binary: without hunks, every rule is compared.
        ...(lang === 'xlsx' ? {} : { hunks: f.hunks.map((h) => ({ old_start: h.oldStart, old_lines: h.oldLines, new_start: h.newStart, new_lines: h.newLines })) }),
      });
    } catch (e) {
      if (opts.signal?.aborted || e instanceof LogicModuleError) throw e;
      // Too large, not text (FileSkip, BlobTooLargeError, NotTextError), or LogicDistillery couldn't parse it: like the
      // CLI, the file is left undescribed.
      undescribed.push(f.path);
    }
  }
  if (!files.length) return summaryOf(version, undescribed);
  return source.distiller.commitChanges(files[0].language, files, undescribed, opts.signal);
}

/** Matches a rule's qualified name: a glob (`*` and `?`) against the whole name, otherwise a substring; case-insensitive. */
export function ruleMatcher(pattern: string): (name: string) => boolean {
  const p = pattern.trim();
  if (!p) return () => true;
  if (/[*?]/.test(p)) {
    const re = new RegExp(`^${p.split(/([*?])/).map((x) => (x === '*' ? '.*' : x === '?' ? '.' : x.replace(/[.+^${}()|[\]\\]/g, '\\$&'))).join('')}$`, 'i');
    return (name) => re.test(name);
  }
  const needle = p.toLowerCase();
  return (name) => name.toLowerCase().includes(needle);
}

/** Rules and fields whose logic the commit changed (a reformat or a pure move is not a logic change), by name. */
export function logicChanges(s: CommitLogic): { name: string; change: string }[] {
  const out: { name: string; change: string }[] = [];
  for (const f of s.files) {
    for (const r of f.rules) if (r.change !== 'reformatted') out.push({ name: r.qualified_name, change: r.change });
    for (const x of f.fields ?? []) if (x.change !== 'reformatted') out.push({ name: x.qualified_name, change: x.change });
  }
  for (const m of s.moved) if (m.change === 'modified') out.push({ name: m.qualified_name, change: 'moved and modified' });
  return out;
}

/**
 * No logic changed, though a workbook's data may have: what the risk scan rates low without a model. Stricter
 * `cosmetic` (no data change either) is what Hide cosmetic-only uses.
 */
export function noLogicChange(s: CommitLogic): boolean {
  return s.complete && logicChanges(s).length === 0 && s.files.every((f) => f.outside_rules === 0);
}

/** Whether a summary passes the filter's logic conditions (`rule` and `hideCosmetic`). */
export function logicMatches(s: CommitLogic, filter: Pick<CommitFilter, 'rule' | 'hideCosmetic'>): boolean {
  if (filter.hideCosmetic && s.cosmetic && s.complete) return false;
  const rule = filter.rule?.trim();
  if (rule) {
    const m = ruleMatcher(rule);
    if (!logicChanges(s).some((c) => m(c.name))) return false;
  }
  return true;
}

export interface LogicRecord {
  distiller: string;
  scope: string;
  summary: CommitLogic;
  /** When it was built (ms since the epoch). */
  at: number;
}

const FILE_VERSION = 1;

/**
 * Commit logic summaries by repository and commit, persisted as one JSON file like the risk index. Summaries hold rule
 * names and change kinds only, no code. Rebuildable: a summary from another distiller version, schema or scope is ignored.
 */
export class LogicIndex {
  private records = new Map<string, LogicRecord>();
  private loaded?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private dirty = false;

  constructor(
    private readonly file: string,
    private readonly maxEntries = 20_000,
    private readonly writeDelayMs = 5000,
  ) {}

  private static key(root: string, sha: string): string {
    return `${root}\u0000${sha}`;
  }

  load(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        const raw = JSON.parse(await fs.readFile(this.file, 'utf8')) as { version?: number; records?: Record<string, LogicRecord> };
        if (raw.version !== FILE_VERSION || !raw.records) return;
        for (const [k, r] of Object.entries(raw.records)) {
          if (r && typeof r.distiller === 'string' && typeof r.scope === 'string' && r.summary?.schema === COMMIT_LOGIC_SCHEMA && Array.isArray(r.summary.files)) {
            this.records.set(k, r);
          }
        }
      } catch {
        /* first run, or a damaged file: start empty */
      }
    })();
    return this.loaded;
  }

  /** The commit's summary, when one was built by this distiller version under these settings. */
  get(root: string, sha: string, distiller: string, scope: string): CommitLogic | undefined {
    const r = this.records.get(LogicIndex.key(root, sha));
    return r && r.distiller === distiller && r.scope === scope && r.summary.schema === COMMIT_LOGIC_SCHEMA ? r.summary : undefined;
  }

  get size(): number {
    return this.records.size;
  }

  record(root: string, sha: string, distiller: string, scope: string, summary: CommitLogic, at = Date.now()): void {
    const key = LogicIndex.key(root, sha);
    this.records.delete(key); // re-insert so iteration order is oldest first
    this.records.set(key, { distiller, scope, summary, at });
    while (this.records.size > this.maxEntries) this.records.delete(this.records.keys().next().value as string);
    this.schedule();
  }

  async clear(): Promise<void> {
    this.records.clear();
    clearTimeout(this.timer);
    this.dirty = false;
    await fs.rm(this.file, { force: true }).catch(() => undefined);
  }

  async flush(): Promise<void> {
    clearTimeout(this.timer);
    if (!this.dirty) return;
    this.dirty = false;
    try {
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      const tmp = `${this.file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify({ version: FILE_VERSION, records: Object.fromEntries(this.records) }));
      await fs.rename(tmp, this.file);
    } catch {
      /* best-effort, like the risk index */
    }
  }

  private schedule(): void {
    this.dirty = true;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), this.writeDelayMs);
    this.timer.unref?.();
  }
}
