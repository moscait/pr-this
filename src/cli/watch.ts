// pr-this-ci watch: scheduled / polling runner for a self-hosted box with no CI, or for read-only pull mirrors.
// Clones/fetches each configured repository (bare mirrors, no checkout), computes signed commit bundles for new
// commits, pushes notes to the configured results repository, and optionally prunes expired bundles.
// See docs/design/ci-precompute.md, "Without CI: a scheduled runner".

import * as fs from 'fs';
import * as path from 'path';
import { safeRemote } from '../ci/load';
import { fetchNotes, NOTES_REF, publishNotes, runGit } from '../ci/notes';
import { branchRetention, branchTips, pruneRemote } from '../ci/prune';
import { readSigningKey, signBundle } from '../ci/sign';
import type { RuleIrSource } from '../logic/session';
import { parseSettings, type RunnerConfig } from '../shared/ciBundle';
import { backfill, commitsToBackfill } from './backfill';
import { defaultBranch, loadSettings, readRunnerConfig } from './config';

const DEFAULT_LIMIT = 200;
const REPO_NAME_RE = /^[A-Za-z0-9._-]+$/;
const NOTES_REF_RE = /^refs\/notes\/[\w./-]+$/;

export interface WatchRepo {
  /** Directory name under `workDir` (bare mirror `<workDir>/<name>.git`), or label for an existing `path`. */
  name: string;
  /** Source git URL or path to mirror. Mutually exclusive with `path`. */
  url?: string;
  /** Existing local repository directory to fetch and watch instead of cloning a bare mirror. */
  path?: string;
  /** Remote name or separate results repository URL where `refs/notes/pr-this` lives (default: `url` or `origin`). */
  results?: string;
  /** Branches to watch; absent means the repository's default branch. */
  branches?: string[];
  /** Path to a per-repository runner config JSON file. */
  config?: string;
  /** Inline runner config fields (combined with `config` file; inline wins if both are set). */
  runner: RunnerConfig;
  /** Per-repo private key file (mode 0600); overrides top-level `signingKey`. */
  signingKey?: string;
  /** Max commits per branch per pass (default: top-level `limit` or 200). */
  limit?: number;
  /** Optional git `--since` filter (e.g. `"90 days ago"`). */
  since?: string;
  /** Whether to prune expired notes on `results` after each pass (default: top-level `prune` or true). */
  prune?: boolean;
  /** Notes ref override (default: top-level `notesRef` or `refs/notes/pr-this`). */
  notesRef?: string;
}

export interface WatchConfig {
  /** Directory where bare mirrors are kept (`<workDir>/<name>.git`). */
  workDir?: string;
  /** Polling interval in ms when looping; undefined means run once unless `--interval` is given. */
  intervalMs?: number;
  /** Default private key file (mode 0600) for repos that don't specify one. */
  signingKey?: string;
  /** Default notes ref (default: `refs/notes/pr-this`). */
  notesRef: string;
  /** Default commit limit per branch per pass. */
  limit: number;
  /** Default `--since` date filter. */
  since?: string;
  /** Whether to prune expired notes by default after each pass. */
  prune: boolean;
  repos: WatchRepo[];
}

export interface WatchRepoResult {
  name: string;
  computed: number;
  skipped: number;
  failed: number;
  pruned: number;
  error?: string;
}

export interface WatchPassResult {
  repos: WatchRepoResult[];
  ok: boolean;
}

/** Parses a duration such as `"30s"`, `"10m"`, `"2h"`, `"1d"`, or a positive number of seconds into milliseconds. */
export function parseDurationMs(raw: unknown): number | undefined {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) && raw > 0 ? Math.round(raw * 1000) : undefined;
  }
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim();
  const m = /^(\d+(?:\.\d+)?)\s*(ms|s|m|h|d)?$/i.exec(s);
  if (!m) return undefined;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return undefined;
  const unit = (m[2] ?? 's').toLowerCase();
  const mult = unit === 'ms' ? 1 : unit === 's' ? 1000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
  return Math.round(n * mult);
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isStr = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;
const resolveRel = (baseDir: string, p: string) => (path.isAbsolute(p) ? p : path.resolve(baseDir, p));

/** Validates and resolves a `watch.json` configuration object. Throws on missing/invalid `repos`. */
export function parseWatchConfig(raw: unknown, configFile: string): { config: WatchConfig; warnings: string[] } {
  if (!isObj(raw)) throw new Error(`${configFile}: watch config must be a JSON object`);
  const baseDir = path.dirname(path.resolve(configFile));
  const warnings: string[] = [];

  const workDir = isStr(raw.workDir) ? resolveRel(baseDir, raw.workDir.trim()) : undefined;
  let intervalMs: number | undefined;
  if (raw.interval !== undefined) {
    intervalMs = parseDurationMs(raw.interval);
    if (!intervalMs) throw new Error(`${configFile}: invalid interval "${String(raw.interval)}" (use e.g. "5m", "30s", "1h")`);
  }
  const signingKey = isStr(raw.signingKey) ? resolveRel(baseDir, raw.signingKey.trim()) : undefined;
  const notesRef = isStr(raw.notesRef) ? raw.notesRef.trim() : NOTES_REF;
  if (!NOTES_REF_RE.test(notesRef)) throw new Error(`${configFile}: notesRef must be under refs/notes/`);
  const limit = raw.limit === undefined ? DEFAULT_LIMIT : Number(raw.limit);
  if (!Number.isInteger(limit) || limit < 1) throw new Error(`${configFile}: limit must be a positive integer`);
  const since = isStr(raw.since) ? raw.since.trim() : undefined;
  const prune = raw.prune === undefined ? true : Boolean(raw.prune);

  if (!Array.isArray(raw.repos) || raw.repos.length === 0) {
    throw new Error(`${configFile}: repos must be a non-empty array`);
  }

  const seenNames = new Set<string>();
  const repos: WatchRepo[] = [];
  for (let i = 0; i < raw.repos.length; i++) {
    const entry = raw.repos[i];
    const label = `${configFile}: repos[${i}]`;
    if (!isObj(entry)) throw new Error(`${label} must be an object`);
    const name = isStr(entry.name) ? entry.name.trim() : '';
    if (!name || !REPO_NAME_RE.test(name) || name === '.' || name === '..') {
      throw new Error(`${label}: name must match ${REPO_NAME_RE}`);
    }
    if (seenNames.has(name)) throw new Error(`${label}: duplicate repo name "${name}"`);
    seenNames.add(name);

    const url = isStr(entry.url) ? entry.url.trim() : undefined;
    const localPath = isStr(entry.path) ? resolveRel(baseDir, entry.path.trim()) : undefined;
    if (!url && !localPath) throw new Error(`${label} (${name}): give either url or path`);
    if (url && localPath) throw new Error(`${label} (${name}): give url or path, not both`);
    if (url && !safeRemote(url)) throw new Error(`${label} (${name}): invalid url`);

    const results = isStr(entry.results) ? entry.results.trim() : undefined;
    if (results && !safeRemote(results)) throw new Error(`${label} (${name}): invalid results remote/URL`);

    let branches: string[] | undefined;
    if (entry.branches !== undefined) {
      if (!Array.isArray(entry.branches) || !entry.branches.every((b) => isStr(b) && !b.trim().startsWith('-'))) {
        throw new Error(`${label} (${name}): branches must be an array of branch names`);
      }
      branches = entry.branches.map((b) => b.trim());
    }

    const repoConfigPath = isStr(entry.config) ? resolveRel(baseDir, entry.config.trim()) : undefined;
    let fileRunner: RunnerConfig = {};
    if (repoConfigPath) {
      const parsed = readRunnerConfig(repoConfigPath);
      fileRunner = parsed.settings;
      warnings.push(...parsed.warnings);
    }
    // Allow inline RunnerConfig settings (languages, exclude, callers, keep, limits, defaultBranch) right on the entry.
    const inlineObj: Record<string, unknown> = {};
    for (const k of ['languages', 'exclude', 'callers', 'keep', 'limits', 'defaultBranch'] as const) {
      if (entry[k] !== undefined) inlineObj[k] = entry[k];
    }
    const inlineParsed = Object.keys(inlineObj).length ? parseSettings(inlineObj, `${label} (${name})`) : { settings: {}, warnings: [] };
    warnings.push(...inlineParsed.warnings);
    const runner: RunnerConfig = { ...fileRunner, ...inlineParsed.settings };

    const repoKey = isStr(entry.signingKey) ? resolveRel(baseDir, entry.signingKey.trim()) : undefined;
    const repoLimit = entry.limit === undefined ? undefined : Number(entry.limit);
    if (repoLimit !== undefined && (!Number.isInteger(repoLimit) || repoLimit < 1)) {
      throw new Error(`${label} (${name}): limit must be a positive integer`);
    }
    const repoSince = isStr(entry.since) ? entry.since.trim() : undefined;
    const repoPrune = entry.prune === undefined ? undefined : Boolean(entry.prune);
    const repoRef = isStr(entry.notesRef) ? entry.notesRef.trim() : undefined;
    if (repoRef && !NOTES_REF_RE.test(repoRef)) throw new Error(`${label} (${name}): notesRef must be under refs/notes/`);

    repos.push({
      name,
      url,
      path: localPath,
      results,
      branches,
      config: repoConfigPath,
      runner,
      signingKey: repoKey,
      limit: repoLimit,
      since: repoSince,
      prune: repoPrune,
      notesRef: repoRef,
    });
  }

  return { config: { workDir, intervalMs, signingKey, notesRef, limit, since, prune, repos }, warnings };
}

export function readWatchConfig(file: string): { config: WatchConfig; warnings: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`Couldn't read watch config ${file}: ${(e as Error).message}`, { cause: e });
  }
  return parseWatchConfig(raw, file);
}

/** Clones a bare mirror on first run, or fetches updated branch heads (`--prune`). Returns the local git dir. */
export async function syncWatchRepo(repo: WatchRepo, workDir: string): Promise<string> {
  if (repo.path) {
    // Existing local repository: fetch origin if configured, otherwise work directly on local branches.
    const hasOrigin = (await runGit(repo.path, ['remote', 'get-url', 'origin'], { okCodes: [2, 128] })).code === 0;
    if (hasOrigin) {
      await runGit(repo.path, ['fetch', '--quiet', '--prune', 'origin']);
    }
    return repo.path;
  }
  const mirrorDir = path.join(workDir, `${repo.name}.git`);
  if (!fs.existsSync(path.join(mirrorDir, 'HEAD'))) {
    fs.mkdirSync(workDir, { recursive: true });
    await runGit(workDir, ['clone', '--bare', '--quiet', '--', repo.url!, mirrorDir]);
  } else {
    await runGit(mirrorDir, ['fetch', '--quiet', '--prune', 'origin', '+refs/heads/*:refs/heads/*']);
  }
  return mirrorDir;
}

export interface WatchRunOptions {
  config: WatchConfig;
  workDir: string;
  source: RuleIrSource;
  prThisVersion: string;
  /** CLI `--sign` override when neither repo nor watch config specifies `signingKey`. */
  signOverride?: string;
  onLog?: (msg: string) => void;
  onWarning?: (msg: string) => void;
}

/** Runs one full watch pass across every configured repository (sync → fetch notes → backfill → push → prune). */
export async function watchOnce(opts: WatchRunOptions): Promise<WatchPassResult> {
  const results: WatchRepoResult[] = [];
  const log = opts.onLog ?? (() => undefined);
  const warn = opts.onWarning ?? (() => undefined);

  for (const repo of opts.config.repos) {
    const ref = repo.notesRef ?? opts.config.notesRef;
    const limit = repo.limit ?? opts.config.limit;
    const since = repo.since ?? opts.config.since;
    const doPrune = repo.prune ?? opts.config.prune;
    const resultsTarget = repo.results ?? repo.url ?? 'origin';

    try {
      const repoDir = await syncWatchRepo(repo, opts.workDir);
      const keyFile = repo.signingKey ?? opts.config.signingKey ?? opts.signOverride;
      const signing = readSigningKey(keyFile);
      if (signing.warning) warn(`${repo.name}: ${signing.warning}`);

      // Pull existing notes from the results repo so already-bundled commits are skipped.
      await fetchNotes(repoDir, resultsTarget, ref);

      const branches = repo.branches?.length
        ? repo.branches
        : (() => {
            return [] as string[];
          })();
      let branchRefs: string[];
      if (branches.length) {
        branchRefs = branches;
      } else {
        const def = await defaultBranch(repoDir, repo.runner.defaultBranch);
        if (!def) throw new Error('no default branch found; configure branches or defaultBranch');
        branchRefs = [def];
      }

      const seen = new Set<string>();
      const commits: string[] = [];
      for (const b of branchRefs) {
        const resolved = (await defaultBranch(repoDir, b)) ?? b;
        const { commits: list, more } = await commitsToBackfill(repoDir, { branch: resolved, since, limit });
        if (more) warn(`${repo.name} (${b}): more than ${limit} commits; taking the newest ${limit}`);
        for (const sha of list) {
          if (!seen.has(sha)) {
            seen.add(sha);
            commits.push(sha);
          }
        }
      }

      const bf = await backfill({
        root: repoDir,
        commits,
        runner: repo.runner,
        source: opts.source,
        prThisVersion: opts.prThisVersion,
        sign: (b) => signBundle(b, signing.key),
        file: async (signed) => {
          await publishNotes(repoDir, signed, resultsTarget, ref);
        },
        ref,
        onWarning: (w) => warn(`${repo.name}: ${w}`),
      });

      let pruned = 0;
      if (doPrune) {
        const def = await defaultBranch(repoDir, repo.runner.defaultBranch);
        const loaded = await loadSettings(repoDir, def ?? commits[0] ?? 'HEAD', repo.runner);
        const tips = await branchTips(repoDir, repo.url ? undefined : 'origin');
        const defaultName = def?.replace(/^origin\//, '');
        const retention = { keep: loaded.settings.keep, now: new Date(), ...(await branchRetention(repoDir, tips, defaultName, loaded.settings.keep)) };
        const pr = await pruneRemote(repoDir, retention, resultsTarget, { ref });
        pruned = pr.dropped;
      }

      for (const f of bf.failed) warn(`${repo.name}: ${f.sha} failed: ${f.error}`);
      log(
        `${repo.name}: computed ${bf.computed.length}, skipped ${bf.skipped.length}, failed ${bf.failed.length}${doPrune ? `, pruned ${pruned}` : ''}`,
      );
      results.push({
        name: repo.name,
        computed: bf.computed.length,
        skipped: bf.skipped.length,
        failed: bf.failed.length,
        pruned,
      });
    } catch (e) {
      const msg = (e as Error).message;
      warn(`${repo.name}: error: ${msg}`);
      results.push({ name: repo.name, computed: 0, skipped: 0, failed: 1, pruned: 0, error: msg });
    }
  }

  return { repos: results, ok: results.every((r) => !r.error && r.failed === 0) };
}

export function abortableSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export interface WatchLoopOptions extends WatchRunOptions {
  /** Polling interval in ms; if omitted or `once: true`, runs a single pass and returns. */
  intervalMs?: number;
  once?: boolean;
  signal?: AbortSignal;
  /** Optional cap on iterations (useful in tests). */
  maxPasses?: number;
  sleepImpl?: (ms: number, signal?: AbortSignal) => Promise<void>;
}

/** Runs `watchOnce` once (for cron / systemd timer) or in a loop until aborted (for containers). */
export async function watchLoop(opts: WatchLoopOptions): Promise<{ passes: number; last: WatchPassResult }> {
  const sleep = opts.sleepImpl ?? abortableSleep;
  const runOnce = opts.once || !opts.intervalMs;
  let passes = 0;
  for (;;) {
    passes++;
    const last = await watchOnce(opts);
    if (runOnce || opts.signal?.aborted || (opts.maxPasses && passes >= opts.maxPasses)) {
      return { passes, last };
    }
    opts.onLog?.(`sleeping ${Math.round(opts.intervalMs! / 1000)}s before next pass`);
    await sleep(opts.intervalMs!, opts.signal);
    if (opts.signal?.aborted) return { passes, last };
  }
}
