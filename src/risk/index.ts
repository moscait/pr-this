import { promises as fs } from 'fs';
import * as path from 'path';
import type { Overview } from '../shared/types';

export type RiskLevel = Overview['risk']['level'];

export const RISK_LEVELS: readonly RiskLevel[] = ['low', 'medium', 'high'];
const RANK: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2 };

export const isRiskLevel = (v: unknown): v is RiskLevel => v === 'low' || v === 'medium' || v === 'high';

export interface RiskRecord {
  level: RiskLevel;
  reasons: string[];
  /** The provider and model that rated it (see `modelSignature`). */
  model: string;
  /** When it was rated (ms since the epoch). */
  at: number;
}

/** Identifies what produced a rating: a rating from any other signature is stale. */
export function modelSignature(cfg: { id: string; baseUrl?: string; model?: string }): string {
  return JSON.stringify([cfg.id, cfg.baseUrl ?? '', cfg.model ?? '']);
}

/**
 * Who rated a commit that LogicDistillery found to be cosmetic only. Deterministic, so it is never stale: a change of
 * AI model doesn't make it out of date.
 */
export const LOGIC_SIGNATURE = JSON.stringify(['logicdistillery', '', '']);

/**
 * A minimum from known vulnerabilities in the package versions a commit brings in (OSV.dev, only with the user's
 * consent). Never stale, like LogicDistillery's: it doesn't come from the AI model.
 */
export const DEPS_SIGNATURE = JSON.stringify(['osv', '', '']);

/**
 * A rating raised to the minimum that known vulnerabilities set, with their reasons first. Applied when ratings are
 * shown or filtered, never stored, so it follows new advisories and the check being turned off.
 */
export function withRiskFloor(r: RiskRecord | undefined, floor?: { level?: 'medium' | 'high'; reasons: string[] }): RiskRecord | undefined {
  if (!floor?.level) return r;
  if (!r) return { level: floor.level, reasons: floor.reasons, model: DEPS_SIGNATURE, at: 0 };
  return { ...r, level: RANK[r.level] >= RANK[floor.level] ? r.level : floor.level, reasons: [...floor.reasons, ...r.reasons] };
}

/** Why a cosmetic-only commit is rated low. */
export const COSMETIC_REASON = "Cosmetic only: every change is to layout or comments, or to a workbook's data or formatting (found by LogicDistillery, without an AI model).";

/** Whether a rating came from a model other than `current` (and so may differ from what it would say now). */
export function isStaleRating(r: Pick<RiskRecord, 'model'>, current: string | undefined): boolean {
  return !!current && r.model !== current && r.model !== LOGIC_SIGNATURE && r.model !== DEPS_SIGNATURE;
}

/** A readable name for a signature, e.g. `ollama · qwen2.5-coder`. */
export function modelLabel(signature: string): string {
  if (signature === LOGIC_SIGNATURE) return 'LogicDistillery';
  if (signature === DEPS_SIGNATURE) return 'known vulnerabilities (OSV.dev)';
  try {
    const [id, , model] = JSON.parse(signature) as string[];
    return model ? `${id} · ${model}` : id;
  } catch {
    return signature;
  }
}

/** Whether `level` passes a risk filter's lower and upper bounds (both inclusive). */
export function riskMatches(level: RiskLevel, min?: RiskLevel, max?: RiskLevel): boolean {
  if (min && RANK[level] < RANK[min]) return false;
  if (max && RANK[level] > RANK[max]) return false;
  return true;
}

/** Which side of the filter a non-matching level falls on. */
export function riskSide(level: RiskLevel, min?: RiskLevel): 'below' | 'above' {
  return min && RANK[level] < RANK[min] ? 'below' : 'above';
}

const FILE_VERSION = 1;

/**
 * Risk ratings by repository and commit, kept apart from the explanation cache so the commit list can be filtered and
 * drawn without reading overview files, and so ratings outlive the cache's pruning. Persisted as one JSON file.
 */
export class RiskIndex {
  private records = new Map<string, RiskRecord>();
  private loaded?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private dirty = false;

  constructor(
    private readonly file: string,
    private readonly maxEntries = 5000,
    private readonly writeDelayMs = 1000,
  ) {}

  private static key(root: string, sha: string): string {
    return `${root}\u0000${sha}`;
  }

  /** Read the file once; later calls share the same promise. A missing or unreadable file starts empty. */
  load(): Promise<void> {
    this.loaded ??= (async () => {
      try {
        const raw = JSON.parse(await fs.readFile(this.file, 'utf8')) as { version?: number; records?: Record<string, RiskRecord> };
        if (raw.version !== FILE_VERSION || !raw.records) return;
        for (const [k, r] of Object.entries(raw.records)) {
          if (r && isRiskLevel(r.level) && typeof r.model === 'string' && typeof r.at === 'number') {
            this.records.set(k, { level: r.level, reasons: Array.isArray(r.reasons) ? r.reasons.filter((x) => typeof x === 'string') : [], model: r.model, at: r.at });
          }
        }
      } catch {
        /* first run, or a damaged file: start empty */
      }
    })();
    return this.loaded;
  }

  get(root: string, sha: string): RiskRecord | undefined {
    return this.records.get(RiskIndex.key(root, sha));
  }

  get size(): number {
    return this.records.size;
  }

  record(root: string, sha: string, risk: Overview['risk'], model: string, at = Date.now()): void {
    if (!isRiskLevel(risk?.level)) return;
    const key = RiskIndex.key(root, sha);
    const prev = this.records.get(key);
    const reasons = Array.isArray(risk.reasons) ? risk.reasons.slice(0, 8) : [];
    if (prev && prev.level === risk.level && prev.model === model && JSON.stringify(prev.reasons) === JSON.stringify(reasons)) return;
    this.records.delete(key); // re-insert so iteration order is oldest-rated first
    this.records.set(key, { level: risk.level, reasons, model, at });
    while (this.records.size > this.maxEntries) {
      const oldest = this.records.keys().next().value as string;
      this.records.delete(oldest);
    }
    this.schedule();
  }

  async clear(): Promise<void> {
    this.records.clear();
    clearTimeout(this.timer);
    this.dirty = false;
    await fs.rm(this.file, { force: true }).catch(() => undefined);
  }

  /** Write pending changes now. */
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
      /* the index is best-effort, like the explanation cache */
    }
  }

  private schedule(): void {
    this.dirty = true;
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), this.writeDelayMs);
    this.timer.unref?.(); // a pending write never keeps the process alive; dispose flushes it
  }
}
