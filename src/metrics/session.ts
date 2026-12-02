// Measures both sides of the changed files in a session, caching every result by the content's git blob hash.
// A given file content always gives the same metrics, so a result is computed once per machine and reused by every
// commit, branch comparison and (later) trend that contains that version of the file.

import * as fs from 'fs/promises';
import * as path from 'path';
import { isSecretPath } from '../core/diff';
import { BlobTooLargeError, sessionSides, type Side } from '../core/sides';
import type { ChangeSession, DiffFile, FileMetrics, FileMetricsResult, MetricsLanguage } from '../shared/types';
import { MAX_MEASURE_BYTES, MetricsEngine, MetricsError } from './engine';
import { GRAMMARS, GrammarError, LANGUAGE_LABELS, languageOf, type GrammarId } from './grammars';
import { METRICS_VERSION } from './measure';

export { gitBlobSha } from '../core/sides';

const TOO_LARGE = 'The file is too large to measure (over 1 MB).';

const MEMORY_LIMIT = 2000;

/** Results on disk, one small JSON file per (rules version, grammar version, blob). Never invalidated: content is immutable. */
export class MetricsCache {
  private memory = new Map<string, FileMetrics>();

  constructor(private readonly dir: string) {}

  private file(grammar: GrammarId, sha: string): string {
    return path.join(this.dir, `v${METRICS_VERSION}`, `${grammar}-${GRAMMARS[grammar].version}`, sha.slice(0, 2), `${sha}.json`);
  }

  async get(grammar: GrammarId, sha: string): Promise<FileMetrics | undefined> {
    const key = `${grammar}:${sha}`;
    const hit = this.memory.get(key);
    if (hit) return hit;
    try {
      const m = JSON.parse(await fs.readFile(this.file(grammar, sha), 'utf8')) as FileMetrics;
      if (!Array.isArray(m?.functions) || typeof m.complexity !== 'number') return undefined;
      this.remember(key, m);
      return m;
    } catch {
      return undefined;
    }
  }

  async set(grammar: GrammarId, sha: string, m: FileMetrics): Promise<void> {
    this.remember(`${grammar}:${sha}`, m);
    const file = this.file(grammar, sha);
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const tmp = `${file}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(m));
      await fs.rename(tmp, file);
    } catch {
      /* the cache is an optimisation; measuring again later is fine */
    }
  }

  private remember(key: string, m: FileMetrics): void {
    this.memory.delete(key);
    this.memory.set(key, m);
    if (this.memory.size > MEMORY_LIMIT) this.memory.delete(this.memory.keys().next().value as string);
  }
}

/** True when metrics apply to the file: a text file in a language the user turned on, and not a secrets file. */
export function metricsApply(f: DiffFile, enabled: ReadonlySet<MetricsLanguage>): boolean {
  const lang = languageOf(f.path);
  return !!lang && enabled.has(lang.language) && !f.binary && !isSecretPath(f.path) && !(f.oldPath && isSecretPath(f.oldPath));
}

export interface MeasureOptions {
  enabled: ReadonlySet<MetricsLanguage>;
  /** Called whenever a file's `metrics`, `metricsStatus` or `metricsNote` changes. */
  onChange: (f: DiffFile) => void;
  signal?: AbortSignal;
}

export class SessionMetrics {
  constructor(
    private readonly engine: MetricsEngine,
    private readonly cache: MetricsCache,
  ) {}

  /** Measure the before and after sides of each file metrics apply to, updating the files in place. */
  async measure(session: ChangeSession, opts: MeasureOptions): Promise<void> {
    const files = session.files.filter((f) => metricsApply(f, opts.enabled));
    for (const f of session.files) {
      if (files.includes(f)) continue;
      if (f.metricsStatus) {
        f.metrics = f.metricsStatus = f.metricsNote = undefined;
        opts.onChange(f);
      }
    }
    if (!files.length) return;
    for (const f of files) {
      f.metricsStatus = 'pending';
      f.metricsNote = (await this.engine.grammars.cached(languageOf(f.path)!.grammar)) ? undefined : 'Downloading the parser…';
      opts.onChange(f);
    }

    let sides: Map<DiffFile, { before: Side; after: Side }>;
    try {
      sides = await sessionSides(session, files, MAX_MEASURE_BYTES);
    } catch (e) {
      for (const f of files) this.fail(f, `Couldn't read the file versions from git: ${(e as Error).message}`, opts);
      return;
    }

    // A grammar that failed to download fails every file in its language the same way: try it once per run.
    const failedGrammars = new Map<GrammarId, string>();
    for (const f of files) {
      if (opts.signal?.aborted) return;
      const lang = languageOf(f.path)!;
      const failed = failedGrammars.get(lang.grammar);
      if (failed) {
        this.fail(f, failed, opts);
        continue;
      }
      const { before: beforeSide, after: afterSide } = sides.get(f)!;
      try {
        const result: FileMetricsResult = { language: lang.language };
        for (const [key, side] of [['before', beforeSide], ['after', afterSide]] as const) {
          if ('tooLarge' in side) throw new MetricsError(TOO_LARGE);
          if ('missing' in side) continue;
          let m = await this.cache.get(lang.grammar, side.sha);
          if (!m) {
            m = await this.engine.measure(f.path, (await side.read()).toString('utf8'));
            await this.cache.set(lang.grammar, side.sha, m);
          }
          result[key] = m;
        }
        f.metrics = result;
        f.metricsStatus = 'ready';
        f.metricsNote = undefined;
        opts.onChange(f);
      } catch (err) {
        const e = err instanceof BlobTooLargeError ? new MetricsError(TOO_LARGE) : err;
        const message =
          e instanceof GrammarError
            ? `${LANGUAGE_LABELS[lang.language]} parser unavailable: ${e.message}`
            : e instanceof MetricsError
              ? e.message
              : `Metrics failed: ${(e as Error).message}`;
        if (e instanceof GrammarError || !(e instanceof MetricsError)) failedGrammars.set(lang.grammar, message);
        this.fail(f, message, opts);
      }
    }
  }

  private fail(f: DiffFile, note: string, opts: MeasureOptions): void {
    f.metrics = undefined;
    f.metricsStatus = 'unavailable';
    f.metricsNote = note;
    opts.onChange(f);
  }
}
