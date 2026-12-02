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

export class SessionLogic {
  constructor(
    private readonly distiller: LogicDistiller,
    private readonly cache: RuleIrCache,
  ) {}

  /** Describe the rules each applicable file's change touches, updating the files in place. */
  async distill(session: ChangeSession, opts: DistillOptions): Promise<void> {
    const files = session.files.filter((f) => logicApplies(f, opts.enabled));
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
      for (const f of files) this.fail(f, `Couldn't read the file versions from git: ${(e as Error).message}`, opts);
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
        this.fail(f, failed, opts);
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
          this.fail(f, 'Neither version of the file could be read.', opts);
          continue;
        }
        const hunks = f.hunks.map((h) => ({ old_start: h.oldStart, old_lines: h.oldLines, new_start: h.newStart, new_lines: h.newLines }));
        const result = await this.distiller.changedRules(lang, beforeIr, afterIr, hunks, opts.signal);
        if (opts.signal?.aborted) return;
        f.logic = toFileLogic(lang, version, result);
        f.logicStatus = 'ready';
        f.logicNote = undefined;
        opts.onChange(f);
      } catch (err) {
        if (opts.signal?.aborted) return;
        if (err instanceof FileError || err instanceof BlobTooLargeError) {
          this.fail(f, err instanceof BlobTooLargeError ? TOO_LARGE : err.message, opts);
        } else if (err instanceof LogicModuleError) {
          const message = `${LOGIC_LANGUAGE_LABELS[lang]} logic unavailable: ${err.message}`;
          failedLanguages.set(lang, message);
          this.fail(f, message, opts);
        } else {
          // A file LogicDistillery can't handle (or a crash, after which the worker restarts) affects only this file.
          this.fail(f, `Couldn't describe the logic: ${(err as Error).message}`, opts);
        }
      }
    }
  }

  private fail(f: DiffFile, note: string, opts: DistillOptions): void {
    f.logic = undefined;
    f.logicStatus = 'unavailable';
    f.logicNote = note;
    opts.onChange(f);
  }
}

/** A problem with one file only (too large, not text), never a reason to stop other files. */
class FileError extends Error {}
