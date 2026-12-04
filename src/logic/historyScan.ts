// Builds commit logic summaries for the commits in a logic filter's window, in the background. Local and free, so it
// never asks first; it runs on the shared queue so interactive work goes first.

import type { BackgroundQueue } from '../ai/prewarm';
import type { CommitInfo } from '../shared/types';
import type { CommitLogic } from './history';

export type LogicScanState = { kind: 'queued' } | { kind: 'failed'; message: string };

export interface LogicScanProgress {
  total: number;
  /** Commits with a summary. */
  done: number;
  queued: number;
  failed: number;
  scanning: boolean;
}

export interface LogicScanDeps {
  queue: Pick<BackgroundQueue, 'enqueue' | 'cancelPrefix'>;
  /** The commit's summary under the current distiller and settings, if built. */
  get: (root: string, sha: string) => CommitLogic | undefined;
  /** Builds and records the commit's summary. */
  build: (root: string, sha: string, signal: AbortSignal) => Promise<void>;
  onChange: () => void;
}

const PREFIX = 'logic:';

export class LogicScanner {
  private root?: string;
  private window: string[] = [];
  private states = new Map<string, LogicScanState>();
  private attempt = 0;
  private idleWaiters: (() => void)[] = [];

  constructor(private readonly deps: LogicScanDeps) {}

  /** Summarize the window `commits`, given in scan order. Calling again with the same window only queues what is new. */
  sync(root: string, commits: Pick<CommitInfo, 'sha'>[]): void {
    const shas = commits.map((c) => c.sha);
    if (root !== this.root || shas.join() !== this.window.join()) {
      this.cancelJobs();
      this.root = root;
      this.window = shas;
      for (const sha of [...this.states.keys()]) if (!shas.includes(sha)) this.states.delete(sha);
    }
    this.queueMissing();
    this.changed();
  }

  stop(): void {
    this.cancelJobs();
    this.root = undefined;
    this.window = [];
    this.states.clear();
    this.changed();
  }

  /** Forget failures (e.g. after the settings changed) and summarize the window again. */
  reset(): void {
    if (!this.root) return;
    this.cancelJobs();
    this.states.clear();
    this.queueMissing();
    this.changed();
  }

  state(sha: string): LogicScanState | undefined {
    return this.states.get(sha);
  }

  get active(): boolean {
    return !!this.root;
  }

  progress(): LogicScanProgress {
    const p: LogicScanProgress = { total: this.window.length, done: 0, queued: 0, failed: 0, scanning: false };
    for (const sha of this.window) {
      if (this.root && this.deps.get(this.root, sha)) p.done++;
      else {
        const st = this.states.get(sha);
        if (st) p[st.kind]++;
      }
    }
    p.scanning = p.queued > 0;
    return p;
  }

  idle(): Promise<void> {
    if (!this.progress().scanning) return Promise.resolve();
    return new Promise((resolve) => this.idleWaiters.push(resolve));
  }

  private queueMissing(): void {
    const root = this.root;
    if (!root) return;
    for (const sha of this.window) {
      if (this.deps.get(root, sha) || this.states.has(sha)) continue;
      this.states.set(sha, { kind: 'queued' });
      this.deps.queue.enqueue({ id: `${PREFIX}${root}:${sha}:${++this.attempt}`, key: `${PREFIX}${root}:${sha}`, run: (signal) => this.summarize(root, sha, signal) });
    }
  }

  private async summarize(root: string, sha: string, signal: AbortSignal): Promise<void> {
    const set = (st?: LogicScanState) => {
      if (this.root !== root || this.states.get(sha)?.kind !== 'queued') return; // the window moved on
      if (st) this.states.set(sha, st);
      else this.states.delete(sha);
      this.changed();
    };
    try {
      await this.deps.build(root, sha, signal);
      if (signal.aborted) throw signal.reason ?? new Error('aborted');
      set(undefined);
    } catch (e) {
      if (signal.aborted) throw e; // preempted: the queue runs it again later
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
