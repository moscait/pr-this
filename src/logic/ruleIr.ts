// RuleIR of one version of a file, shared by logic facts and code metrics: each content is distilled once per distiller
// version, cached by its git blob hash, and handed to every pass that asks for it.

import * as fs from 'fs/promises';
import * as path from 'path';
import { decodeTextBuffer } from '../core/utf16';
import type { LogicLanguage } from '../shared/types';
import type { LogicDistiller } from './client';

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

/** The file's content isn't text, so it can't be distilled. */
export class NotTextError extends Error {}

/**
 * The path LogicDistillery is told. Its TypeScript module picks a grammar by extension and refuses `.mts` and `.cts`,
 * which use the same grammar as `.ts`.
 */
export function distillPath(filePath: string): string {
  return filePath.replace(/\.[cm]ts$/i, '.ts');
}

/** Rejects when `signal` aborts, without cancelling `p`: another pass may still be waiting for it. */
function abortable<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) return Promise.reject(new Error('Cancelled.'));
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(new Error('Cancelled.'));
    signal.addEventListener('abort', onAbort, { once: true });
    p.then(resolve, reject).finally(() => signal.removeEventListener('abort', onAbort));
  });
}

export class RuleIrSource {
  private inflight = new Map<string, Promise<string>>();

  constructor(
    readonly distiller: LogicDistiller,
    private readonly cache: RuleIrCache,
  ) {}

  get version(): string {
    return this.distiller.distillerVersion;
  }

  /**
   * RuleIR (JSON text) of one version of a file, from the cache, or distilled once even when logic facts and metrics ask
   * for it at the same time. `read` is called only on a cache miss.
   */
  async get(language: LogicLanguage, sha: string, filePath: string, read: () => Promise<Buffer>, signal?: AbortSignal): Promise<string> {
    const version = this.version;
    const hit = await this.cache.get(version, language, sha);
    if (hit !== undefined) return hit;
    const key = `${version}:${language}:${sha}`;
    let p = this.inflight.get(key);
    if (!p) {
      p = (async () => {
        const text = decodeTextBuffer(await read());
        if (!text) throw new NotTextError("The file isn't readable text.");
        const out = await this.distiller.distill(language, distillPath(filePath), text.text);
        await this.cache.set(version, language, sha, out);
        return out;
      })().finally(() => this.inflight.delete(key));
      this.inflight.set(key, p);
    }
    return abortable(p, signal);
  }
}
