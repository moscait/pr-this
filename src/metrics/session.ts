// Measures both sides of the changed files in a session. The numbers come from LogicDistillery's RuleIR, the same
// document logic facts use, so each version of a file is parsed once per distiller version for both features and cached
// by its git blob hash.

import { isSecretPath } from '../core/diff';
import { BlobTooLargeError, sessionSides, type Side } from '../core/sides';
import { settleSessionDialects } from '../logic/dialect';
import { LOGIC_FILES, LOGIC_LANGUAGE_LABELS, LogicModuleError } from '../logic/modules';
import { NotTextError, type RuleIrSource } from '../logic/ruleIr';
import { formatBytes } from '../shared/format';
import { fileLanguage } from '../shared/logic';
import type { ChangeSession, DiffFile, FileMetrics, FileMetricsResult, FunctionMetrics, MetricsLanguage } from '../shared/types';

export { gitBlobSha } from '../core/sides';

/** Files larger than this are not measured (generated or minified code, data files). */
export const MAX_MEASURE_BYTES = 1024 * 1024;
const TOO_LARGE = 'The file is too large to measure (over 1 MB).';

const MEMORY_LIMIT = 2000;

export class MetricsError extends Error {}

interface LdFunction {
  name?: unknown;
  line_span?: { start_line?: unknown; end_line?: unknown };
  cyclomatic_complexity?: unknown;
  max_nesting_depth?: unknown;
  parameter_count?: unknown;
}

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);

/** PR This's metrics from a RuleIR document's `file_metrics` (LogicDistillery 0.1.3 and later). */
export function toFileMetrics(ruleIr: string): FileMetrics {
  const fm = (JSON.parse(ruleIr) as { file_metrics?: Record<string, unknown> }).file_metrics;
  if (!fm || typeof fm !== 'object' || !Array.isArray(fm.functions)) throw new MetricsError('LogicDistillery returned no metrics for this file.');
  const functions: FunctionMetrics[] = (fm.functions as LdFunction[]).map((f) => {
    const start = num(f.line_span?.start_line);
    const end = num(f.line_span?.end_line);
    return {
      name: typeof f.name === 'string' ? f.name : '(anonymous)',
      line: start,
      lines: Math.max(1, end - start + 1),
      complexity: num(f.cyclomatic_complexity),
      nesting: num(f.max_nesting_depth),
      params: num(f.parameter_count),
    };
  });
  return {
    lines: num(fm.line_count),
    code: num(fm.code_lines),
    comments: num(fm.comment_lines),
    functions,
    complexity: num(fm.total_complexity),
    syntaxErrors: fm.has_syntax_errors === true,
  };
}

/** True when metrics apply to the file: text in a language the user turned on, and not a secrets file. */
export function metricsApply(f: DiffFile, enabled: ReadonlySet<MetricsLanguage>): boolean {
  const lang = fileLanguage(f);
  return !!lang && enabled.has(lang) && (!f.binary || !!f.encoding) && !isSecretPath(f.path) && !(f.oldPath && isSecretPath(f.oldPath));
}

export interface MeasureOptions {
  enabled: ReadonlySet<MetricsLanguage>;
  /** Called whenever a file's `metrics`, `metricsStatus` or `metricsNote` changes. */
  onChange: (f: DiffFile) => void;
  signal?: AbortSignal;
}

export class SessionMetrics {
  /** Converted results, so a file shown again doesn't parse its RuleIR again. */
  private memory = new Map<string, FileMetrics>();

  constructor(private readonly source: RuleIrSource) {}

  /** Measure the before and after sides of each file metrics apply to, updating the files in place. */
  async measure(session: ChangeSession, opts: MeasureOptions): Promise<void> {
    // A `.sql` file's dialect decides whether metrics apply (the Change Lens's logic pass decides the same way).
    if (opts.enabled.size) await settleSessionDialects(this.source.distiller, session, session.files.filter((f) => f.metricsSource !== 'ci'), opts.signal);
    const files = session.files.filter((f) => f.metricsSource !== 'ci' && metricsApply(f, opts.enabled));
    for (const f of session.files) {
      if (files.includes(f) || f.metricsSource === 'ci') continue;
      if (f.metricsStatus) {
        f.metrics = f.metricsStatus = f.metricsNote = f.metricsSource = undefined;
        opts.onChange(f);
      }
    }
    if (!files.length) return;
    for (const f of files) {
      const lang = fileLanguage(f)!;
      f.metricsStatus = 'pending';
      f.metricsNote = (await this.source.distiller.isDownloaded(lang))
        ? undefined
        : `Downloading the ${LOGIC_LANGUAGE_LABELS[lang]} LogicDistillery module (${formatBytes(LOGIC_FILES[lang].bytes)})…`;
      opts.onChange(f);
    }

    let sides: Map<DiffFile, { before: Side; after: Side }>;
    try {
      sides = await sessionSides(session, files, MAX_MEASURE_BYTES);
    } catch (e) {
      for (const f of files) this.fail(f, `Couldn't read the file versions from git: ${(e as Error).message}`, opts);
      return;
    }

    // A module that failed to download or load fails every file in its language the same way: try it once per run.
    const failedLanguages = new Map<MetricsLanguage, string>();
    for (const f of files) {
      if (opts.signal?.aborted) return;
      const lang = fileLanguage(f)!;
      const failed = failedLanguages.get(lang);
      if (failed) {
        this.fail(f, failed, opts);
        continue;
      }
      const { before, after } = sides.get(f)!;
      try {
        const result: FileMetricsResult = { language: lang };
        for (const [key, side, filePath] of [
          ['before', before, f.oldPath ?? f.path],
          ['after', after, f.path],
        ] as const) {
          if ('tooLarge' in side) throw new MetricsError(TOO_LARGE);
          if ('missing' in side) continue;
          result[key] = await this.side(lang, side, filePath, opts.signal);
        }
        if (opts.signal?.aborted) return;
        f.metrics = result;
        f.metricsStatus = 'ready';
        f.metricsNote = undefined;
        f.metricsSource = 'local';
        opts.onChange(f);
      } catch (err) {
        if (opts.signal?.aborted) return;
        if (err instanceof MetricsError || err instanceof NotTextError || err instanceof BlobTooLargeError) {
          this.fail(f, err instanceof BlobTooLargeError ? TOO_LARGE : err.message, opts);
        } else if (err instanceof LogicModuleError) {
          const message = `${LOGIC_LANGUAGE_LABELS[lang]} metrics unavailable: ${err.message}`;
          failedLanguages.set(lang, message);
          this.fail(f, message, opts);
        } else {
          // A file LogicDistillery can't handle (or a crash, after which the worker restarts) affects only this file.
          this.fail(f, `Metrics failed: ${(err as Error).message}`, opts);
        }
      }
    }
  }

  private async side(lang: MetricsLanguage, side: Extract<Side, { sha: string }>, filePath: string, signal?: AbortSignal): Promise<FileMetrics> {
    const key = `${this.source.version}:${lang}:${side.sha}`;
    const hit = this.memory.get(key);
    if (hit) return hit;
    const m = toFileMetrics(await this.source.get(lang, side.sha, filePath, side.read, signal));
    this.memory.set(key, m);
    if (this.memory.size > MEMORY_LIMIT) this.memory.delete(this.memory.keys().next().value as string);
    return m;
  }

  private fail(f: DiffFile, note: string, opts: MeasureOptions): void {
    f.metrics = undefined;
    f.metricsStatus = 'unavailable';
    f.metricsNote = note;
    f.metricsSource = 'local';
    opts.onChange(f);
  }
}
