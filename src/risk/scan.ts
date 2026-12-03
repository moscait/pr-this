import type { BackgroundQueue } from '../ai/prewarm';
import type { ChangeSession, CommitInfo, Overview } from '../shared/types';
import { COSMETIC_REASON, LOGIC_SIGNATURE, modelSignature, type RiskIndex } from './index';

/** Why a commit in the scan window has no rating yet. */
export type ScanState =
  | { kind: 'queued' }
  /** Needs a new AI request the user hasn't agreed to (a cloud provider without `backgroundPrewarm: always`). */
  | { kind: 'waiting' }
  /** No files to explain, e.g. an empty or merge-only commit. */
  | { kind: 'skipped' }
  | { kind: 'failed'; message: string };

export interface ScanProgress {
  /** Commits in the window. */
  total: number;
  /** Commits with a rating, from any model. */
  rated: number;
  queued: number;
  waiting: number;
  failed: number;
  skipped: number;
  paused: boolean;
  /** Jobs are queued and the scan isn't paused. */
  scanning: boolean;
}

interface ScanContext {
  cfg: { id: string; baseUrl?: string; model?: string };
  maxChars: number;
  language: string;
}

export interface RiskScanDeps<C extends ScanContext = ScanContext> {
  queue: Pick<BackgroundQueue, 'enqueue' | 'cancelPrefix'>;
  index: Pick<RiskIndex, 'get' | 'record'>;
  /** The provider to rate with, or undefined when none is usable. */
  context: () => Promise<C | undefined>;
  /** Whether background work may spend new AI requests with this provider without asking. */
  allowed: (ctx: C) => boolean;
  session: (root: string, sha: string) => Promise<ChangeSession>;
  analyzer: {
    hasOverview(s: ChangeSession, cfg: C['cfg'], o: { maxChars: number; language: string }): Promise<boolean>;
    overview(s: ChangeSession, cfg: C['cfg'], o: { maxChars: number; language: string; signal?: AbortSignal }): Promise<{ overview: Overview }>;
  };
  /**
   * Whether every change in the commit is cosmetic (layout or comments only), worked out locally without an AI model.
   * Such a commit is rated low without a request.
   */
  cosmetic?: (s: ChangeSession, signal: AbortSignal) => Promise<boolean>;
  /** Called whenever progress or a rating changes. */
  onChange: () => void;
}

const PREFIX = 'risk:';

/**
 * Rates the commits in the risk filter's window in the background, one overview at a time on the shared queue, so
 * interactive work always goes first. Commits with a rating from any model are skipped; ratings go into the index.
 */
export class RiskScanner<C extends ScanContext = ScanContext> {
  private root?: string;
  /** The window in scan order (newest or oldest first). */
  private window: string[] = [];
  private states = new Map<string, ScanState>();
  private approvals = new Set<string>();
  private paused = false;
  private attempt = 0;
  private idleWaiters: (() => void)[] = [];

  constructor(private readonly deps: RiskScanDeps<C>) {}

  /** Scan the window `commits`, given in scan order. Calling again with the same window only queues what is new. */
  sync(root: string, commits: Pick<CommitInfo, 'sha'>[]): void {
    const shas = commits.map((c) => c.sha);
    if (root !== this.root || shas.join() !== this.window.join()) {
      this.cancelJobs();
      this.root = root;
      this.window = shas;
      for (const sha of [...this.states.keys()]) if (!shas.includes(sha)) this.states.delete(sha);
    }
    if (!this.paused) this.queueMissing();
    this.changed();
  }

  /** Stop scanning and forget the window, e.g. when the risk filter is cleared. */
  stop(): void {
    this.cancelJobs();
    this.root = undefined;
    this.window = [];
    this.states.clear();
    this.paused = false;
    this.changed();
  }

  pause(): void {
    if (this.paused) return;
    this.paused = true;
    this.cancelJobs();
    this.changed();
  }

  /** Resume a paused scan and retry commits that failed or were waiting for approval. */
  resume(): void {
    this.paused = false;
    for (const [sha, st] of this.states) if (st.kind === 'failed' || st.kind === 'waiting') this.states.delete(sha);
    this.queueMissing();
    this.changed();
  }

  /** Let the scan spend AI requests with this provider and model until restart, and retry commits that were waiting. */
  approve(cfg: C['cfg']): void {
    this.approvals.add(modelSignature(cfg));
    for (const [sha, st] of this.states) if (st.kind === 'waiting') this.states.delete(sha);
    if (!this.paused) this.queueMissing();
    this.changed();
  }

  approved(cfg: C['cfg']): boolean {
    return this.approvals.has(modelSignature(cfg));
  }

  /** Forget failures and waits (e.g. after the provider or model changed) and scan the window again. */
  reset(): void {
    if (!this.root) return;
    this.cancelJobs();
    this.states.clear();
    if (!this.paused) this.queueMissing();
    this.changed();
  }

  state(sha: string): ScanState | undefined {
    return this.states.get(sha);
  }

  get active(): boolean {
    return !!this.root;
  }

  progress(): ScanProgress {
    const p: ScanProgress = { total: this.window.length, rated: 0, queued: 0, waiting: 0, failed: 0, skipped: 0, paused: this.paused, scanning: false };
    for (const sha of this.window) {
      if (this.root && this.deps.index.get(this.root, sha)) p.rated++;
      else {
        const st = this.states.get(sha);
        if (st) p[st.kind]++;
      }
    }
    p.scanning = !this.paused && p.queued > 0;
    return p;
  }

  /** Resolves once nothing is queued (or the scan is paused or stopped). */
  idle(): Promise<void> {
    if (!this.progress().scanning) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private queueMissing(): void {
    const root = this.root;
    if (!root) return;
    for (const sha of this.window) {
      if (this.deps.index.get(root, sha) || this.states.has(sha)) continue;
      this.states.set(sha, { kind: 'queued' });
      // Each attempt gets its own id: the queue ignores a job whose id matches the one still finishing, which would
      // lose a retry queued right after a failure. `states` already keeps a commit from being queued twice.
      this.deps.queue.enqueue({ id: `${PREFIX}${root}:${sha}:${++this.attempt}`, key: `overview:${root}::${JSON.stringify({ kind: 'commit', sha })}`, run: (signal) => this.rate(root, sha, signal) });
    }
  }

  private async rate(root: string, sha: string, signal: AbortSignal): Promise<void> {
    const set = (st?: ScanState) => {
      if (this.root !== root || this.states.get(sha)?.kind !== 'queued') return; // the window moved on
      if (st) this.states.set(sha, st);
      else this.states.delete(sha);
      this.changed();
    };
    const aborted = () => {
      if (signal.aborted) throw signal.reason ?? new Error('aborted');
    };
    try {
      const ctx = await this.deps.context();
      aborted();
      const session = await this.deps.session(root, sha);
      aborted();
      if (!session.files.length) return set({ kind: 'skipped' });
      const o = ctx && { maxChars: ctx.maxChars, language: ctx.language };
      // An overview already made is the rating the Change Lens shows, so it wins; otherwise a cosmetic-only commit is
      // rated without asking the model (and without the cost gate, since it costs nothing).
      const cached = !!ctx && !!o && (await this.deps.analyzer.hasOverview(session, ctx.cfg, o));
      if (!cached && (await this.deps.cosmetic?.(session, signal))) {
        aborted();
        this.deps.index.record(root, sha, { level: 'low', reasons: [COSMETIC_REASON] }, LOGIC_SIGNATURE);
        return set(undefined);
      }
      aborted();
      if (!ctx || !o) return set({ kind: 'waiting' });
      if (!cached && !this.deps.allowed(ctx) && !this.approved(ctx.cfg)) return set({ kind: 'waiting' });
      const { overview } = await this.deps.analyzer.overview(session, ctx.cfg, { ...o, signal });
      this.deps.index.record(root, sha, overview.risk, modelSignature(ctx.cfg));
      set(undefined);
    } catch (e) {
      // Preempted by interactive work: the queue runs the job again later, so it stays queued.
      if (signal.aborted) throw e;
      set({ kind: 'failed', message: (e as Error)?.message?.split('\n')[0] || 'unknown error' });
    }
  }

  private cancelJobs(): void {
    this.deps.queue.cancelPrefix(PREFIX);
    for (const [sha, st] of this.states) if (st.kind === 'queued') this.states.delete(sha);
  }

  private changed(): void {
    if (!this.progress().scanning && this.idleWaiters.length) {
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const w of waiters) w();
    }
    this.deps.onChange();
  }
}
