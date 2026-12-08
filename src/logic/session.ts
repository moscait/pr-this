// Finds the business rules a session's changes touch. Both sides of each file are distilled to RuleIR once per content
// (cached by git blob hash, like metrics), then LogicDistillery compares them against the diff's hunks.

import { isSecretPath } from '../core/diff';
import { BlobTooLargeError, sessionSides, type Side } from '../core/sides';
import type { ChangeSession, ChangedField, ChangedRule, DiffFile, FileLogic, LogicLanguage } from '../shared/types';
import { formatBytes } from '../shared/format';
import { fileLanguage, isSqlScript, isWorkbook, moduleFailureNote, SQL_DIALECTS } from '../shared/logic';
import { LOGIC_FILES, LOGIC_LANGUAGE_LABELS, LogicModuleError, logicLanguageOf } from './modules';
import type { LdCells, LdChangedRules, LdSpan } from './protocol';
import { NotTextError, type RuleIrSource } from './ruleIr';
import { findCallers, hasCallerWork, needsCallerPass } from './callers';
import { settleSessionDialects } from './dialect';

export { RuleIrCache, RuleIrSource } from './ruleIr';

/** Files larger than this are not distilled. */
export const MAX_DISTILL_BYTES = 1024 * 1024;
/** Workbooks are mostly data, which LogicDistillery skips but still has to unzip; each side may be this large. */
export const MAX_WORKBOOK_BYTES = 20 * 1024 * 1024;

/** The largest version of `path` that is distilled. */
export function distillLimit(path: string): number {
  return isWorkbook(path) ? MAX_WORKBOOK_BYTES : MAX_DISTILL_BYTES;
}

const tooLarge = (path: string) => `The file is too large to describe (over ${isWorkbook(path) ? '20' : '1'} MB).`;

/** Excluded from the AI only because git calls it binary: a workbook that LogicDistillery reads all the same. */
export function binaryWorkbook(f: Pick<DiffFile, 'path' | 'binary' | 'excluded' | 'excludedReason'>): boolean {
  return isWorkbook(f.path) && !!f.binary && (!f.excluded || f.excludedReason === 'binary file');
}

/**
 * True when LogicDistillery could describe the file: text in a language it reads (or a workbook), and a file that may
 * be sent to the AI.
 */
export function logicEligible(f: DiffFile): boolean {
  const book = binaryWorkbook(f);
  return (
    !!logicLanguageOf(f.path) &&
    (!f.binary || !!f.encoding || book) &&
    (!f.excluded || book) &&
    !isSecretPath(f.path) &&
    !(f.oldPath && isSecretPath(f.oldPath))
  );
}

/**
 * Why LogicDistillery skips a file it would otherwise read, for a file whose language is turned on, so the Change Lens
 * can say so instead of showing nothing. Undefined for an eligible file or one in a language LogicDistillery never reads.
 */
export function logicSkipReason(f: DiffFile, enabled: ReadonlySet<LogicLanguage>): string | undefined {
  if (logicEligible(f)) return undefined;
  if (/\.d\.[cm]?ts$/i.test(f.path)) {
    return enabled.has('typescript') ? 'A declaration file (.d.ts) holds no code, so LogicDistillery has nothing to describe.' : undefined;
  }
  const lang = logicLanguageOf(f.path);
  if (!lang || !(enabled.has(lang) || (isSqlScript(f.path) && SQL_DIALECTS.some((d) => enabled.has(d))))) return undefined;
  if (isSecretPath(f.path) || (f.oldPath && isSecretPath(f.oldPath))) return 'It looks like a secrets file, so PR This never reads it.';
  if (f.binary && !f.encoding && !binaryWorkbook(f)) return 'Git treats it as binary, so there is no text to describe.';
  if (f.excluded) {
    return `It is excluded from analysis${f.excludedReason ? ` (${f.excludedReason})` : ''}, so LogicDistillery doesn't read it. See prThis.excludeFromAI.`;
  }
  return undefined;
}

/** True when logic facts apply: an eligible file in a language the user turned on. */
export function logicApplies(f: DiffFile, enabled: ReadonlySet<LogicLanguage>): boolean {
  return logicEligible(f) && enabled.has(fileLanguage(f)!);
}

/** A file that may apply once its dialect is decided: a `.sql` file, with some SQL dialect turned on. */
function mayApply(f: DiffFile, enabled: ReadonlySet<LogicLanguage>): boolean {
  return logicApplies(f, enabled) || (logicEligible(f) && isSqlScript(f.path) && SQL_DIALECTS.some((d) => enabled.has(d)));
}

/** One rule's pseudocode, without the newline LogicDistillery ends every line with. */
export function rulePseudocode(s: string | null | undefined): string | undefined {
  return s?.trimEnd() || undefined;
}

const span = (s: LdSpan | null | undefined) => (s ? { start: s.start_line, end: s.end_line } : undefined);
const cells = (c: LdCells | null | undefined) => (c ? `${c.sheet}!${c.range}` : undefined);

export function toFileLogic(language: LogicLanguage, distiller: string, r: LdChangedRules): FileLogic {
  const rules: ChangedRule[] = (r.rules ?? []).map((x) => ({
    name: x.qualified_name,
    ...(x.rule_key ? { key: x.rule_key } : {}),
    change: x.change,
    before: span(x.before_lines),
    after: span(x.after_lines),
    beforePseudocode: rulePseudocode(x.before_pseudocode),
    afterPseudocode: rulePseudocode(x.after_pseudocode),
    ...(x.before_cells ? { beforeCells: cells(x.before_cells) } : {}),
    ...(x.after_cells ? { afterCells: cells(x.after_cells) } : {}),
  }));
  const outsideRules = (r.outside_rules ?? []).map((h) => ({
    oldStart: h.old_start,
    oldLines: h.old_lines,
    newStart: h.new_start,
    newLines: h.new_lines,
  }));
  const fields: ChangedField[] = (r.fields ?? []).map((x) => ({
    name: x.qualified_name,
    change: x.change,
    before: span(x.before_lines),
    after: span(x.after_lines),
    beforeDeclaration: x.before_declaration?.trim() || undefined,
    afterDeclaration: x.after_declaration?.trim() || undefined,
  }));
  return { language, distiller, rules, fields, outsideRules, ...(r.data_changed !== undefined ? { dataChanged: r.data_changed } : {}) };
}

export interface DistillOptions {
  enabled: ReadonlySet<LogicLanguage>;
  /**
   * Also find who calls each changed rule (Java, C# and T-SQL), searching files outside the change. Only for the Change
   * Lens: never for background work. `exclude` is `prThis.excludeFromAI`.
   */
  callers?: {
    exclude: readonly string[];
    /** Most files searched per rule; the Change Lens uses `MAX_CANDIDATE_FILES`, CI may search the whole repository. */
    maxFiles?: number;
  };
  /** Called whenever a file's `logic`, `logicStatus` or `logicNote` changes. */
  onChange: (f: DiffFile) => void;
  signal?: AbortSignal;
}

/** Longest an explanation waits for a file's logic facts before going ahead without them. */
export const SETTLE_TIMEOUT_MS = 15_000;

export class SessionLogic {
  /** Files the current pass hasn't finished, so an explanation can wait for their facts. */
  private waiting = new Map<DiffFile, Waiter>();

  constructor(private readonly source: RuleIrSource) {}

  private get distiller() {
    return this.source.distiller;
  }

  /** Whether a language's module is already on this computer. */
  isDownloaded(language: LogicLanguage): Promise<boolean> {
    return this.distiller.isDownloaded(language);
  }

  /** Describe the rules each applicable file's change touches, updating the files in place. */
  async distill(session: ChangeSession, opts: DistillOptions): Promise<void> {
    const candidates = session.files.filter((f) => f.logicSource !== 'ci' && mayApply(f, opts.enabled));
    // Registered before the first await, so an explanation requested right after this call still waits.
    const mine = new Map<DiffFile, Waiter>();
    for (const f of candidates) {
      let resolve!: () => void;
      const done = new Promise<void>((r) => (resolve = r));
      mine.set(f, { done, resolve });
      this.waiting.set(f, mine.get(f)!); // an older pass's waiter was resolved when that pass was cancelled
    }
    const release = (f: DiffFile) => {
      const w = mine.get(f);
      w?.resolve();
      if (w && this.waiting.get(f) === w) this.waiting.delete(f);
    };
    let files: DiffFile[];
    try {
      // A `.sql` file's dialect decides whether it applies. Decided whenever LogicDistillery is in use at all, so a
      // file in a dialect that's off names it in the suggestion banner.
      if (opts.enabled.size) await settleSessionDialects(this.distiller, session, session.files.filter((f) => f.logicSource !== 'ci' && logicEligible(f)), opts.signal);
      files = session.files.filter((f) => f.logicSource !== 'ci' && logicApplies(f, opts.enabled));
      for (const f of candidates) if (!files.includes(f)) release(f);
      // With callers, a Java, C# or SQL file is settled only once its callers are found, so an explanation that waits
      // for facts gets them too (still bounded by `settled`'s timeout).
      const later = opts.callers ? new Set(files.filter((f) => needsCallerPass(f, opts.enabled))) : new Set<DiffFile>();
      await this.distillFiles(session, files, opts, (f) => !later.has(f) && release(f));
      if (opts.callers && !opts.signal?.aborted && hasCallerWork(files, opts.enabled)) {
        await findCallers(session, this.source, { enabled: opts.enabled, exclude: opts.callers.exclude, maxFiles: opts.callers.maxFiles, onChange: opts.onChange, signal: opts.signal }).catch(() => undefined);
      }
    } finally {
      for (const f of candidates) release(f);
    }
  }

  /**
   * Waits until the current pass has finished `f` (facts ready or unavailable), at most `timeoutMs`. Returns at once
   * for a file no pass is working on.
   */
  async settled(f: DiffFile, signal?: AbortSignal, timeoutMs = SETTLE_TIMEOUT_MS): Promise<void> {
    const w = this.waiting.get(f);
    if (!w || signal?.aborted) return;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    await Promise.race([
      w.done,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        onAbort = resolve;
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }

  private async distillFiles(session: ChangeSession, files: DiffFile[], opts: DistillOptions, release: (f: DiffFile) => void): Promise<void> {
    const failOpts = { ...opts, release };
    for (const f of session.files) {
      if (files.includes(f) || f.logicSource === 'ci') continue;
      // `off` lets the UI suggest turning the language on. A file in a language that is on but that LogicDistillery
      // skips (excluded, secret, binary, .d.ts) gets no status but a note saying why; other files show nothing.
      const status = logicEligible(f) ? 'off' : undefined;
      const note = status ? undefined : logicSkipReason(f, opts.enabled);
      if (f.logicStatus === status && f.logicNote === note && !f.logic) continue;
      f.logic = f.logicSource = undefined;
      f.logicNote = note;
      f.logicStatus = status;
      opts.onChange(f);
    }
    if (!files.length) return;
    for (const f of files) {
      f.logicStatus = 'pending';
      const lang = fileLanguage(f)!;
      f.logicNote = (await this.distiller.isDownloaded(lang))
        ? undefined
        : `Downloading the ${LOGIC_LANGUAGE_LABELS[lang]} LogicDistillery module (${formatBytes(LOGIC_FILES[lang].bytes)})…`;
      opts.onChange(f);
    }

    let sides: Map<DiffFile, { before: Side; after: Side }>;
    try {
      sides = await sessionSides(session, files, (f) => distillLimit(f.path));
    } catch (e) {
      for (const f of files) this.fail(f, `Couldn't read the file versions from git: ${(e as Error).message}`, failOpts);
      return;
    }

    // A module that failed to download or load fails every file in its language the same way: try it once per run.
    const failedLanguages = new Map<LogicLanguage, string>();
    const version = this.source.version;
    for (const f of files) {
      if (opts.signal?.aborted) return;
      const lang = fileLanguage(f)!;
      const failed = failedLanguages.get(lang);
      if (failed) {
        this.fail(f, failed, failOpts);
        continue;
      }
      const { before, after } = sides.get(f)!;
      try {
        const ir = async (side: Side, filePath: string): Promise<string | undefined> => {
          if ('tooLarge' in side) throw new FileError(tooLarge(f.path));
          if ('missing' in side) return undefined;
          return this.source.get(lang, side.sha, filePath, side.read, opts.signal);
        };
        const beforeIr = await ir(before, f.oldPath ?? f.path);
        const afterIr = await ir(after, f.path);
        if (beforeIr === undefined && afterIr === undefined) {
          this.fail(f, 'Neither version of the file could be read.', failOpts);
          continue;
        }
        const hunks = f.hunks.map((h) => ({ old_start: h.oldStart, old_lines: h.oldLines, new_start: h.newStart, new_lines: h.newLines }));
        const result = await this.distiller.changedRules(lang, beforeIr, afterIr, hunks, opts.signal);
        if (opts.signal?.aborted) return;
        f.logic = toFileLogic(lang, version, result);
        f.logicStatus = 'ready';
        f.logicNote = undefined;
        f.logicSource = 'local';
        opts.onChange(f);
        release(f);
      } catch (err) {
        if (opts.signal?.aborted) return;
        if (err instanceof FileError || err instanceof NotTextError || err instanceof BlobTooLargeError) {
          this.fail(f, err instanceof BlobTooLargeError ? tooLarge(f.path) : err.message, failOpts);
        } else if (err instanceof LogicModuleError) {
          const message = moduleFailureNote(lang, 'logic', err.message);
          failedLanguages.set(lang, message);
          this.fail(f, message, failOpts);
        } else {
          // A file LogicDistillery can't handle (or a crash, after which the worker restarts) affects only this file.
          this.fail(f, `Couldn't describe the logic: ${(err as Error).message}`, failOpts);
        }
      }
    }
  }

  private fail(f: DiffFile, note: string, opts: DistillOptions & { release?: (f: DiffFile) => void }): void {
    f.logic = undefined;
    f.logicStatus = 'unavailable';
    f.logicNote = note;
    f.logicSource = 'local';
    opts.onChange(f);
    opts.release?.(f);
  }
}

interface Waiter {
  done: Promise<void>;
  resolve: () => void;
}

/** A problem with one file only (too large, not text), never a reason to stop other files. */
class FileError extends Error {}
