// Finds the business rules a session's changes touch. Both sides of each file are distilled to RuleIR once per content
// (cached by git blob hash, like metrics), then LogicDistillery compares them against the diff's hunks.

import * as fs from 'fs/promises';
import * as path from 'path';
import { isSecretPath } from '../core/diff';
import { BlobTooLargeError, sessionSides, type Side } from '../core/sides';
import { decodeTextBuffer } from '../core/utf16';
import type { ChangeSession, ChangedRule, DiffFile, FileLogic, LogicLanguage } from '../shared/types';
import type { LogicDistiller } from './client';
import { formatBytes } from '../shared/format';
import { LOGIC_FILES, LOGIC_LANGUAGE_LABELS, LogicModuleError, logicLanguageOf } from './modules';
import type { LdChangedRules, LdSpan } from './protocol';

/** Files larger than this are not distilled. */
export const MAX_DISTILL_BYTES = 1024 * 1024;
const TOO_LARGE = 'The file is too large to describe (over 1 MB).';

const MEMORY_LIMIT = 200;

/** RuleIR on disk, one JSON file per (distiller version, language, blob). Never invalidated: content is immutable. */
export class RuleIrCache {
  private memory = new Map<string, string>();

  constructor(private readonly dir: string) {}

  private file(version: string, language: LogicLanguage, sha: string): string {
    return path.join(this.dir, `d${version}`, language, sha.slice(0, 2), `${sha}.json`);
  }

  async get(version: string, language: LogicLanguage, sha: string): Promise<string | undefined> {
    const key = `${version}:${language}:${sha}`;
    const hit = this.memory.get(key);
    if (hit !== undefined) return hit;
    try {
      const ir = await fs.readFile(this.file(version, language, sha), 'utf8');
      JSON.parse(ir); // a torn or damaged file is distilled again
      this.remember(key, ir);
      return ir;
    } catch {
      return undefined;
    }
  }

  async set(version: string, language: LogicLanguage, sha: string, ir: string): Promise<void> {
    this.remember(`${version}:${language}:${sha}`, ir);
    const file = this.file(version, language, sha);
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, ir);
      await fs.rename(tmp, file);
    } catch {
      /* the cache is an optimisation */
    }
  }

  private remember(key: string, ir: string): void {
    this.memory.delete(key);
    this.memory.set(key, ir);
    if (this.memory.size > MEMORY_LIMIT) this.memory.delete(this.memory.keys().next().value as string);
  }
}

/** True when LogicDistillery could describe the file: text in a language it reads, and a file that may be sent to the AI. */
export function logicEligible(f: DiffFile): boolean {
  return (
    !!logicLanguageOf(f.path) &&
    (!f.binary || !!f.encoding) &&
    !f.excluded &&
    !isSecretPath(f.path) &&
    !(f.oldPath && isSecretPath(f.oldPath))
  );
}

/** True when logic facts apply: an eligible file in a language the user turned on. */
export function logicApplies(f: DiffFile, enabled: ReadonlySet<LogicLanguage>): boolean {
  return logicEligible(f) && enabled.has(logicLanguageOf(f.path)!);
}

/** One rule's pseudocode, without the newline LogicDistillery ends every line with. */
export function rulePseudocode(s: string | null | undefined): string | undefined {
  return s?.trimEnd() || undefined;
}

const span = (s: LdSpan | null | undefined) => (s ? { start: s.start_line, end: s.end_line } : undefined);

export function toFileLogic(language: LogicLanguage, distiller: string, r: LdChangedRules): FileLogic {
  const rules: ChangedRule[] = (r.rules ?? []).map((x) => ({
    name: x.qualified_name,
    change: x.change,
    before: span(x.before_lines),
    after: span(x.after_lines),
    beforePseudocode: rulePseudocode(x.before_pseudocode),
    afterPseudocode: rulePseudocode(x.after_pseudocode),
  }));
  const outsideRules = (r.outside_rules ?? []).map((h) => ({
    oldStart: h.old_start,
    oldLines: h.old_lines,
    newStart: h.new_start,
    newLines: h.new_lines,
  }));
  return { language, distiller, rules, outsideRules };
}

export interface DistillOptions {
  enabled: ReadonlySet<LogicLanguage>;
  /** Called whenever a file's `logic`, `logicStatus` or `logicNote` changes. */
  onChange: (f: DiffFile) => void;
  signal?: AbortSignal;
}

/** Longest an explanation waits for a file's logic facts before going ahead without them. */
export const SETTLE_TIMEOUT_MS = 15_000;

export class SessionLogic {
  /** Files the current pass hasn't finished, so an explanation can wait for their facts. */
  private waiting = new Map<DiffFile, Waiter>();

  constructor(
    private readonly distiller: LogicDistiller,
    private readonly cache: RuleIrCache,
  ) {}

  /** Describe the rules each applicable file's change touches, updating the files in place. */
  async distill(session: ChangeSession, opts: DistillOptions): Promise<void> {
    const files = session.files.filter((f) => logicApplies(f, opts.enabled));
    // Registered before the first await, so an explanation requested right after this call still waits.
    const mine = new Map<DiffFile, Waiter>();
    for (const f of files) {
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
    try {
      await this.distillFiles(session, files, opts, release);
    } finally {
      for (const f of files) release(f);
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
      if (files.includes(f)) continue;
      // `off` lets the UI suggest turning the language on; files LogicDistillery can't describe show nothing.
      const status = logicEligible(f) ? 'off' : undefined;
      if (f.logicStatus === status) continue;
      f.logic = f.logicNote = undefined;
      f.logicStatus = status;
      opts.onChange(f);
    }
    if (!files.length) return;
    for (const f of files) {
      f.logicStatus = 'pending';
      const lang = logicLanguageOf(f.path)!;
      f.logicNote = (await this.distiller.isDownloaded(lang))
        ? undefined
        : `Downloading the ${LOGIC_LANGUAGE_LABELS[lang]} LogicDistillery module (${formatBytes(LOGIC_FILES[lang].bytes)})…`;
      opts.onChange(f);
    }

    let sides: Map<DiffFile, { before: Side; after: Side }>;
    try {
      sides = await sessionSides(session, files, MAX_DISTILL_BYTES);
    } catch (e) {
      for (const f of files) this.fail(f, `Couldn't read the file versions from git: ${(e as Error).message}`, failOpts);
      return;
    }

    // A module that failed to download or load fails every file in its language the same way: try it once per run.
    const failedLanguages = new Map<LogicLanguage, string>();
    const version = this.distiller.distillerVersion;
    for (const f of files) {
      if (opts.signal?.aborted) return;
      const lang = logicLanguageOf(f.path)!;
      const failed = failedLanguages.get(lang);
      if (failed) {
        this.fail(f, failed, failOpts);
        continue;
      }
      const { before, after } = sides.get(f)!;
      try {
        const ir = async (side: Side, filePath: string): Promise<string | undefined> => {
          if ('tooLarge' in side) throw new FileError(TOO_LARGE);
          if ('missing' in side) return undefined;
          const hit = await this.cache.get(version, lang, side.sha);
          if (hit !== undefined) return hit;
          const text = decodeTextBuffer(await side.read());
          if (!text) throw new FileError("The file isn't readable text.");
          const out = await this.distiller.distill(lang, filePath, text.text, opts.signal);
          await this.cache.set(version, lang, side.sha, out);
          return out;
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
        opts.onChange(f);
        release(f);
      } catch (err) {
        if (opts.signal?.aborted) return;
        if (err instanceof FileError || err instanceof BlobTooLargeError) {
          this.fail(f, err instanceof BlobTooLargeError ? TOO_LARGE : err.message, failOpts);
        } else if (err instanceof LogicModuleError) {
          const message = `${LOGIC_LANGUAGE_LABELS[lang]} logic unavailable: ${err.message}`;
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
