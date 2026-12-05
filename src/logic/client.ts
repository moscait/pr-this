// Runs LogicDistillery in a worker thread: starts it on first use, loads each language's module once, times requests
// out, and starts a fresh worker after a crash or a timeout (WebAssembly can't be interrupted, only terminated).

import { Worker } from 'worker_threads';
import type { LogicLanguage } from '../shared/types';
import { COMMIT_LOGIC_SCHEMA, DISTILLER_VERSION, LOGIC_ABI, LogicError, LogicModuleError, type LogicModuleStore } from './modules';
import type { DistillSource, SqlDialectAnswer, LdCallEdge, LdCallersOf, LdChangedRules, LdCommitFile, LdCommitLogic, LdHunk, LoadResult, WorkerRequest, WorkerResponse } from './protocol';

/** What the session pass needs from LogicDistillery; tests swap in a fake. */
export interface LogicDistiller {
  /** Version results are cached under: a new version distills everything again. */
  readonly distillerVersion: string;
  /** True when the language's module is already downloaded, so the first use won't wait on the network. */
  isDownloaded(language: LogicLanguage): Promise<boolean>;
  /** The SQL dialect whose module reads a `.sql` file's text, decided as LogicDistillery decides; `null` when undecided. */
  sqlDialect(text: string, signal?: AbortSignal): Promise<SqlDialectAnswer>;
  /** RuleIR of a file's text (or a workbook's bytes), as JSON text. */
  distill(language: LogicLanguage, filePath: string, source: DistillSource, signal?: AbortSignal): Promise<string>;
  changedRules(language: LogicLanguage, before: string | undefined, after: string | undefined, hunks: LdHunk[], signal?: AbortSignal): Promise<LdChangedRules>;
  /** Calls that resolve to the rule `name` across `documents`. */
  callers(language: LogicLanguage, documents: { path: string; ir: string }[], names: string[], signal?: AbortSignal): Promise<LdCallersOf[]>;
  /** Calls made by the rule `name` (optionally scoped to `filePath`) across `documents`. */
  calls(language: LogicLanguage, documents: { path: string; ir: string }[], name: string, filePath?: string, signal?: AbortSignal): Promise<LdCallEdge[]>;
  /** A commit's logic summary, answered by `language`'s module (any module reads every language's RuleIR). */
  commitChanges(language: LogicLanguage, files: LdCommitFile[], undescribed: string[], signal?: AbortSignal): Promise<LdCommitLogic>;
  dispose(): void;
}

type Pending = { resolve: (v: unknown) => void; reject: (e: Error) => void; cleanup: () => void };

type RequestBody = WorkerRequest extends infer R ? (R extends WorkerRequest ? Omit<R, 'id'> : never) : never;

export interface WorkerDistillerOptions {
  /** Longest a distill or query may take before the worker is restarted. */
  timeoutMs?: number;
  /** Longest compiling a module may take (the T-SQL module is 11 MB). */
  loadTimeoutMs?: number;
}

export class WorkerDistiller implements LogicDistiller {
  readonly distillerVersion = DISTILLER_VERSION;
  private worker?: Worker;
  private nextId = 1;
  private pending = new Map<number, Pending>();
  private loaded = new Map<LogicLanguage, Promise<void>>();
  private readonly timeoutMs: number;
  private readonly loadTimeoutMs: number;

  constructor(
    private readonly workerPath: string,
    private readonly modules: LogicModuleStore,
    opts: WorkerDistillerOptions = {},
  ) {
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.loadTimeoutMs = opts.loadTimeoutMs ?? 120_000;
  }

  isDownloaded(language: LogicLanguage): Promise<boolean> {
    return Promise.all([this.modules.cached('loader'), this.modules.cached(language)]).then(([a, b]) => a && b);
  }

  async distill(language: LogicLanguage, filePath: string, source: DistillSource, signal?: AbortSignal): Promise<string> {
    await this.ensureModule(language);
    return (await this.request({ op: 'distill', language, filePath, source }, this.timeoutMs, signal)) as string;
  }

  async changedRules(
    language: LogicLanguage,
    before: string | undefined,
    after: string | undefined,
    hunks: LdHunk[],
    signal?: AbortSignal,
  ): Promise<LdChangedRules> {
    await this.ensureModule(language);
    return (await this.request({ op: 'changedRules', language, before, after, hunks }, this.timeoutMs, signal)) as LdChangedRules;
  }

  async callers(language: LogicLanguage, documents: { path: string; ir: string }[], names: string[], signal?: AbortSignal): Promise<LdCallersOf[]> {
    await this.ensureModule(language);
    return (await this.request({ op: 'callers', language, documents, names }, this.timeoutMs, signal)) as LdCallersOf[];
  }

  async calls(language: LogicLanguage, documents: { path: string; ir: string }[], name: string, filePath?: string, signal?: AbortSignal): Promise<LdCallEdge[]> {
    await this.ensureModule(language);
    return (await this.request({ op: 'calls', language, documents, name, ...(filePath ? { filePath } : {}) }, this.timeoutMs, signal)) as LdCallEdge[];
  }

  async commitChanges(language: LogicLanguage, files: LdCommitFile[], undescribed: string[], signal?: AbortSignal): Promise<LdCommitLogic> {
    await this.ensureModule(language);
    const summary = (await this.request({ op: 'commitChanges', language, files, undescribed }, this.timeoutMs, signal)) as LdCommitLogic | undefined;
    if (summary?.schema !== COMMIT_LOGIC_SCHEMA) throw new LogicError(`LogicDistillery returned no ${COMMIT_LOGIC_SCHEMA} summary.`);
    return summary;
  }

  async sqlDialect(text: string, signal?: AbortSignal): Promise<SqlDialectAnswer> {
    const loader = Buffer.from(await this.modules.load('loader')).toString('utf8');
    return (await this.request({ op: 'sqlDialect', loader, text }, this.timeoutMs, signal)) as SqlDialectAnswer;
  }

  dispose(): void {
    this.stop(new LogicError('LogicDistillery was stopped.'));
  }

  private ensureModule(language: LogicLanguage): Promise<void> {
    let p = this.loaded.get(language);
    if (!p) {
      p = (async () => {
        const [loader, wasm] = await Promise.all([this.modules.load('loader'), this.modules.load(language)]);
        const info = (await this.request(
          { op: 'load', language, loader: Buffer.from(loader).toString('utf8'), wasm },
          this.loadTimeoutMs,
        ).catch((e: Error) => {
          throw new LogicModuleError(`The ${language} module couldn't be loaded: ${e.message}`);
        })) as LoadResult;
        if (info.abiVersion !== LOGIC_ABI || info.distillerVersion !== DISTILLER_VERSION) {
          throw new LogicModuleError(
            `The ${language} module is not the expected version (ABI ${info.abiVersion}, distiller ${info.distillerVersion}).`,
          );
        }
      })();
      this.loaded.set(language, p);
      // A failed load is tried again next time (the network may be back), unless the worker was replaced meanwhile.
      p.catch(() => this.loaded.get(language) === p && this.loaded.delete(language));
    }
    return p;
  }

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const w = new Worker(this.workerPath);
    w.unref();
    w.on('message', (msg: WorkerResponse) => {
      const p = this.pending.get(msg.id);
      if (!p) return; // aborted, or timed out on an earlier worker
      this.pending.delete(msg.id);
      p.cleanup();
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new LogicError(msg.error));
    });
    w.on('error', (e) => this.worker === w && this.stop(new LogicError(`LogicDistillery crashed: ${e.message}`)));
    w.on('exit', (code) => this.worker === w && this.stop(new LogicError(`LogicDistillery stopped unexpectedly (exit code ${code}).`)));
    this.worker = w;
    return w;
  }

  /** Ends the current worker and fails everything waiting on it; the next request starts a new one. */
  private stop(reason: Error): void {
    const w = this.worker;
    this.worker = undefined;
    this.loaded.clear();
    const waiting = [...this.pending.values()];
    this.pending.clear();
    for (const p of waiting) {
      p.cleanup();
      p.reject(reason);
    }
    void w?.terminate();
  }

  private request(body: RequestBody, timeoutMs: number, signal?: AbortSignal): Promise<unknown> {
    if (signal?.aborted) return Promise.reject(new LogicError('Cancelled.'));
    const w = this.ensureWorker();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const onAbort = () => {
        // The worker finishes the request anyway; its answer is dropped.
        if (!this.pending.delete(id)) return;
        clearTimeout(timer);
        reject(new LogicError('Cancelled.'));
      };
      const timer = setTimeout(() => {
        if (this.pending.has(id)) this.stop(new LogicError(`LogicDistillery took longer than ${Math.round(timeoutMs / 1000)} s, so it was stopped.`));
      }, timeoutMs);
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.pending.set(id, { resolve, reject, cleanup });
      w.postMessage({ ...body, id } as WorkerRequest);
    });
  }
}
