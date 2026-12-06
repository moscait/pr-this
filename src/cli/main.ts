// pr-this-ci: computes PR This's exact results for a commit or a range, signs them, and files them as git notes, for
// CI or a scheduled runner. See docs/design/ci-precompute.md.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseArgs } from 'util';
import { fetchNotes, NOTES_REF, publishNote, publishNotes, readVerified, writeNote, writeNotes } from '../ci/notes';
import { branchRetention, branchTips, pruneNotes, pruneRemote } from '../ci/prune';
import { readSigningKey, signBundle, writeKeyFile } from '../ci/sign';
import { findRepoRoot, git } from '../core/git';
import { WorkerDistiller } from '../logic/client';
import { LogicModuleStore } from '../logic/modules';
import { RuleIrCache, RuleIrSource } from '../logic/ruleIr';
import { CI_AI_PROVIDERS, type CiAiProviderId, type CiBundle, type RunnerConfig } from '../shared/ciBundle';
import { backfill, commitsToBackfill } from './backfill';
import { defaultBranch, loadSettings, readRunnerConfig } from './config';
import { computeBundle, type RunTarget } from './run';
import { parseDurationMs, readWatchConfig, watchLoop, type WatchConfig } from './watch';

declare const PR_THIS_VERSION: string;

const USAGE = `Usage: pr-this-ci <command> [options]

Commands:
  run        Compute the exact results for a commit or a range
  verify     Check the bundles filed for a commit or a range against trusted public keys
  settings   Print the settings a run would use, after combining the layers
  backfill   Compute and file bundles for older commits, skipping those that already have one
  prune      Drop the bundles retention no longer keeps, and rewrite the notes ref without its history
  watch      Fetch configured repositories (or mirrors), bundle new commits, and push notes on a schedule
  keygen     Make a signing key pair

Target (run, verify, settings):
  --repo DIR          The repository (default: the current directory)
  --commit REV        A commit, compared with its first parent (default: HEAD)
  --range BASE..HEAD  A pull request's range: HEAD against its merge base with BASE
  --notes-ref REF     Use another notes ref than ${NOTES_REF}

run:
  --config FILE       The runner's own config for this repository; it wins over the repository's .pr-this-ci.json
  --cache DIR         Where LogicDistillery modules and results are cached (default: ~/.cache/pr-this-ci,
                      or PR_THIS_CI_CACHE)
  --sign FILE         Sign the bundle with this private key (also: signingKey in the config, or the PEM text in
                      PR_THIS_CI_SIGNING_KEY)
  --note              File the signed bundle as a git note on the commit, or on the range's head
  --push REMOTE       Also push the notes to REMOTE, retrying if another runner pushed first (implies --note)
  --out FILE          Write the bundle (signed, when signing) here instead of to standard output
  --stats             Print time, memory and sizes to standard error when done
  --ai                Opt in to computing an AI overview (and optional file explanations) in CI; API key comes only
                      from PR_THIS_CI_AI_API_KEY
  --ai-provider ID    AI provider (ollama, lmstudio, openaiCompatible, llmGateway, openai, anthropic, gemini;
                      also PR_THIS_CI_AI_PROVIDER)
  --ai-model NAME     AI model name (also PR_THIS_CI_AI_MODEL)
  --ai-base-url URL   Runner-only AI provider base URL (also PR_THIS_CI_AI_BASE_URL)
  --ai-language LANG  Language for AI explanations (default: English; also PR_THIS_CI_AI_LANGUAGE)
  --ai-files N        Precompute up to N per-file explanations in addition to the overview (default: 0)

backfill (also takes run's --config, --cache, --sign, --push):
  --range BASE..HEAD  The commits in this range
  --branch BRANCH     The commits of this branch (default: the default branch)
  --since DATE        Only commits since this date (for example 2026-06-01, or "3 months ago")
  --limit N           At most N commits, newest first (default: 200)
  --force             Recompute commits that already have a bundle for this LogicDistillery version

prune (also takes --config):
  --push REMOTE       Prune REMOTE's notes, judging open pull requests by REMOTE's branches
  --dry-run           Only report what would be dropped

verify:
  --key KEY           A trusted public key (ed25519:…); repeat for several. Also: PR_THIS_CI_PUBLIC_KEYS, comma-separated
  --fetch REMOTE      Fetch the notes from REMOTE first

watch (scheduled / mirror mode, no CI needed):
  --watch-config FILE Watch config JSON listing repos, results remotes, signing keys, and schedule (also:
                      PR_THIS_CI_WATCH_CONFIG). Without it, watches --repo DIR and pushes to --push REMOTE
  --interval DUR      Poll on this interval (e.g. 5m, 30s, 1h); overrides watch config's interval
  --once              Run one pass and exit (for cron or a systemd timer), ignoring watch config's interval
  --no-prune          Skip retention pruning during watch passes

keygen:
  --out FILE          Where to write the private key (created readable only by you; never overwritten)

  --version           Print the version
`;

class UsageError extends Error {}

function target(values: { commit?: string; range?: string }): RunTarget {
  if (values.commit && values.range) throw new UsageError('Give --commit or --range, not both.');
  if (values.range) {
    const m = /^(.+?)\.\.\.?(.+)$/.exec(values.range);
    if (!m) throw new UsageError('--range takes BASE..HEAD.');
    return { kind: 'range', base: m[1], head: m[2] };
  }
  return { kind: 'commit', rev: values.commit ?? 'HEAD' };
}

const resolve = (root: string, rev: string) =>
  git(root, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]).then(
    (out) => out.trim() || undefined,
    () => undefined,
  );

/** The commit a target's note is on (the commit, or the range's head), and a range's merge base. */
async function resolveTarget(root: string, what: RunTarget): Promise<{ commit: string; mergeBase?: string }> {
  const revs = what.kind === 'commit' ? [what.rev] : [what.base, what.head];
  const shas = await Promise.all(revs.map((r) => resolve(root, r)));
  const unknown = revs.find((_, i) => !shas[i]);
  if (unknown) throw new UsageError(`Unknown commit: ${unknown}`);
  if (what.kind === 'commit') return { commit: shas[0]! };
  const mergeBase = (await git(root, ['merge-base', shas[0]!, shas[1]!]).catch(() => '')).trim() || shas[0]!;
  return { commit: shas[1]!, mergeBase };
}

async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      repo: { type: 'string' },
      commit: { type: 'string' },
      range: { type: 'string' },
      config: { type: 'string' },
      cache: { type: 'string' },
      out: { type: 'string' },
      stats: { type: 'boolean' },
      sign: { type: 'string' },
      note: { type: 'boolean' },
      push: { type: 'string' },
      'notes-ref': { type: 'string' },
      key: { type: 'string', multiple: true },
      fetch: { type: 'string' },
      branch: { type: 'string' },
      since: { type: 'string' },
      limit: { type: 'string' },
      force: { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      'watch-config': { type: 'string' },
      interval: { type: 'string' },
      once: { type: 'boolean' },
      'no-prune': { type: 'boolean' },
      ai: { type: 'boolean' },
      'ai-provider': { type: 'string' },
      'ai-model': { type: 'string' },
      'ai-base-url': { type: 'string' },
      'ai-language': { type: 'string' },
      'ai-files': { type: 'string' },
      version: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });
  if (values.version) {
    process.stdout.write(`${PR_THIS_VERSION}\n`);
    return 0;
  }
  const command = positionals[0];
  if (values.help || !command) {
    process.stdout.write(USAGE);
    return values.help ? 0 : 2;
  }
  if (!['run', 'settings', 'verify', 'keygen', 'backfill', 'prune', 'watch'].includes(command)) throw new UsageError(`Unknown command: ${command}`);
  const warn = (w: string) => process.stderr.write(`pr-this-ci: ${w}\n`);

  if (command === 'keygen') {
    if (!values.out) throw new UsageError('keygen needs --out FILE.');
    const publicKey = writeKeyFile(values.out);
    process.stdout.write(`${publicKey}\n`);
    warn(`private key written to ${values.out}; keep it secret. Trust the public key above in prThis.ci.publicKeys.`);
    return 0;
  }

  const cacheDir = path.resolve(values.cache ?? process.env.PR_THIS_CI_CACHE ?? path.join(os.homedir(), '.cache', 'pr-this-ci'));
  const withDistiller = async <T>(f: (source: RuleIrSource) => Promise<T>): Promise<T> => {
    const distiller = new WorkerDistiller(path.join(__dirname, 'logicWorker.js'), new LogicModuleStore(path.join(cacheDir, 'modules')));
    try {
      return await f(new RuleIrSource(distiller, new RuleIrCache(path.join(cacheDir, 'ruleir'))));
    } finally {
      distiller.dispose();
    }
  };

  if (command === 'watch') {
    const ref = values['notes-ref'] ?? NOTES_REF;
    if (!/^refs\/notes\/[\w./-]+$/.test(ref)) throw new UsageError('--notes-ref must be a ref under refs/notes/.');
    let intervalMs: number | undefined;
    if (values.interval !== undefined) {
      intervalMs = parseDurationMs(values.interval);
      if (!intervalMs) throw new UsageError(`Invalid --interval "${values.interval}" (use e.g. 5m, 30s, 1h).`);
    }
    const watchConfigFile = values['watch-config'] ?? process.env.PR_THIS_CI_WATCH_CONFIG;
    let watchConfig: WatchConfig;
    if (watchConfigFile) {
      const loaded = readWatchConfig(watchConfigFile);
      for (const w of loaded.warnings) warn(w);
      watchConfig = loaded.config;
    } else {
      const root = await findRepoRoot(path.resolve(values.repo ?? '.'));
      if (!root) throw new UsageError('watch needs --watch-config FILE (or run inside a git repository with --repo).');
      const runner = values.config ? readRunnerConfig(values.config) : { settings: {}, warnings: [] };
      for (const w of runner.warnings) warn(w);
      const limit = values.limit === undefined ? 200 : Number(values.limit);
      if (!Number.isInteger(limit) || limit < 1) throw new UsageError('--limit takes a whole number above 0.');
      const configKey = runner.settings.signingKey && values.config ? path.resolve(path.dirname(values.config), runner.settings.signingKey) : undefined;
      watchConfig = {
        notesRef: ref,
        limit,
        since: values.since,
        prune: !values['no-prune'],
        signingKey: values.sign ?? configKey,
        repos: [
          {
            name: path.basename(root),
            path: root,
            results: values.push ?? 'origin',
            branches: values.branch ? [values.branch] : undefined,
            runner: runner.settings,
          },
        ],
      };
    }
    if (values['no-prune']) {
      watchConfig = { ...watchConfig, prune: false, repos: watchConfig.repos.map((r) => ({ ...r, prune: false })) };
    }
    const workDir = watchConfig.workDir ?? path.join(cacheDir, 'repos');
    const effectiveInterval = values.once ? undefined : (intervalMs ?? watchConfig.intervalMs);
    const ctl = new AbortController();
    const stop = () => {
      warn('stopping watch loop…');
      ctl.abort();
    };
    process.on('SIGINT', stop);
    process.on('SIGTERM', stop);
    try {
      const { last } = await withDistiller((source) =>
        watchLoop({
          config: watchConfig,
          workDir,
          source,
          prThisVersion: PR_THIS_VERSION,
          signOverride: values.sign,
          intervalMs: effectiveInterval,
          once: !!values.once,
          signal: ctl.signal,
          onLog: warn,
          onWarning: warn,
        }),
      );
      return last.ok || ctl.signal.aborted ? 0 : 1;
    } finally {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
    }
  }

  const root = await findRepoRoot(path.resolve(values.repo ?? '.'));
  if (!root) throw new UsageError(`Not in a git repository: ${values.repo ?? process.cwd()}`);
  const ref = values['notes-ref'] ?? NOTES_REF;
  if (!/^refs\/notes\/[\w./-]+$/.test(ref)) throw new UsageError('--notes-ref must be a ref under refs/notes/.');
  for (const [flag, v] of [['--push', values.push], ['--fetch', values.fetch], ['--branch', values.branch], ['--range', values.range], ['--commit', values.commit]] as const) {
    if (v?.startsWith('-')) throw new UsageError(`${flag} takes a name, not ${v}`);
  }
  const runner = values.config ? readRunnerConfig(values.config) : { settings: {}, warnings: [] };
  const applyAiOverrides = (base: RunnerConfig, allowRepoDefault: boolean): RunnerConfig => {
    const out: RunnerConfig = { ...base, ...(base.ai ? { ai: { ...base.ai } } : {}) };
    const hasAiFlags =
      values.ai ||
      values['ai-provider'] !== undefined ||
      values['ai-model'] !== undefined ||
      values['ai-base-url'] !== undefined ||
      values['ai-language'] !== undefined ||
      values['ai-files'] !== undefined;
    if (!hasAiFlags) {
      // Backfill skips AI unless explicitly opted in with --ai so history backfills never spend unexpected AI tokens.
      if (!allowRepoDefault) out.ai = { ...(out.ai ?? {}), enabled: false };
      return out;
    }
    out.ai = { ...(out.ai ?? {}) };
    if (values.ai) out.ai.enabled = true;
    if (values['ai-provider'] !== undefined) {
      if (!CI_AI_PROVIDERS.includes(values['ai-provider'] as CiAiProviderId)) {
        throw new UsageError(`Unknown --ai-provider "${values['ai-provider']}" (expected ${CI_AI_PROVIDERS.join(', ')}).`);
      }
      out.ai.provider = values['ai-provider'] as CiAiProviderId;
    }
    if (values['ai-model'] !== undefined) out.ai.model = values['ai-model'];
    if (values['ai-language'] !== undefined) out.ai.language = values['ai-language'];
    if (values['ai-base-url'] !== undefined) {
      if (!/^https?:\/\/.+/.test(values['ai-base-url'])) throw new UsageError('--ai-base-url must be an http(s) URL.');
      out.aiBaseUrl = values['ai-base-url'];
    }
    if (values['ai-files'] !== undefined) {
      const n = Number(values['ai-files']);
      if (!Number.isInteger(n) || n < 0) throw new UsageError('--ai-files takes a whole number >= 0.');
      out.ai.files = n;
    }
    return out;
  };
  const signingKey = () => {
    const configKey = runner.settings.signingKey && values.config ? path.resolve(path.dirname(values.config), runner.settings.signingKey) : undefined;
    const signing = readSigningKey(values.sign ?? configKey);
    if (signing.warning) warn(signing.warning);
    return signing;
  };

  if (command === 'prune') {
    for (const w of runner.warnings) warn(w);
    const branch = await defaultBranch(root, runner.settings.defaultBranch);
    const loaded = await loadSettings(root, branch ?? 'HEAD', runner.settings);
    for (const w of loaded.warnings) warn(w);
    const keep = loaded.settings.keep;
    const tips = await branchTips(root, values.push);
    const defaultName = branch?.replace(/^origin\//, '');
    const retention = { keep, now: new Date(), ...(await branchRetention(root, tips, defaultName, keep)) };
    const opts = { ref, dryRun: values['dry-run'] };
    const r = values.push ? await pruneRemote(root, retention, values.push, opts) : await pruneNotes(root, retention, opts);
    const where = values.push ? `${values.push}'s ${ref}` : ref;
    warn(`${values['dry-run'] ? 'would keep' : 'kept'} ${r.kept} bundles on ${r.notes} commits and ${values['dry-run'] ? 'drop' : 'dropped'} ${r.dropped} in ${where} (keep.days ${keep.days}, pull requests ${keep.pullRequests})`);
    return 0;
  }

  if (command === 'backfill') {
    if (values.commit) throw new UsageError('backfill takes --range or --branch, not --commit.');
    if (values.range && values.branch) throw new UsageError('Give --range or --branch, not both.');
    if (values.range && !/^[^.]+\.\.[^.]/.test(values.range)) throw new UsageError('--range takes BASE..HEAD.');
    const limit = values.limit === undefined ? 200 : Number(values.limit);
    if (!Number.isInteger(limit) || limit < 1) throw new UsageError('--limit takes a whole number above 0.');
    for (const w of runner.warnings) warn(w);
    // A branch name also finds origin's branch of that name, since a CI clone often has no local one.
    const branch = values.range ? undefined : await defaultBranch(root, values.branch ?? runner.settings.defaultBranch);
    if (!values.range && !branch) throw new UsageError(values.branch ? `Unknown branch: ${values.branch}` : 'No default branch found; give --branch or --range.');
    const { commits, more } = await commitsToBackfill(root, { range: values.range, branch, since: values.since, limit }).catch((e: Error) => {
      throw new UsageError(`Couldn't list the commits: ${e.message}`);
    });
    if (more) warn(`more than ${limit} commits; backfilling the newest ${limit} (raise --limit for more)`);
    const signing = signingKey();
    if (values.push) await fetchNotes(root, values.push, ref);
    const started = Date.now();
    const backfillRunner = applyAiOverrides(runner.settings, false);
    const result = await withDistiller((source) =>
      backfill({
        root,
        commits,
        runner: backfillRunner,
        source,
        prThisVersion: PR_THIS_VERSION,
        sign: (b) => signBundle(b, signing.key),
        file: async (signed) => {
          await (values.push ? publishNotes(root, signed, values.push, ref) : writeNotes(root, signed, ref));
        },
        force: values.force,
        ref,
        onWarning: warn,
      }),
    );
    for (const f of result.failed) warn(`${f.sha}: failed: ${f.error}`);
    warn(
      `backfilled ${result.computed.length} commits, skipped ${result.skipped.length} that already had a bundle, ${result.failed.length} failed, in ${Math.round((Date.now() - started) / 1000)} s${result.computed.length ? `; filed in ${ref}${values.push ? `, pushed to ${values.push}` : ''}` : ''}`,
    );
    return result.failed.length ? 1 : 0;
  }

  const what = target(values);
  const resolved = await resolveTarget(root, what);

  if (command === 'verify') {
    const keys = [...(values.key ?? []), ...(process.env.PR_THIS_CI_PUBLIC_KEYS ?? '').split(',')].map((k) => k.trim()).filter(Boolean);
    if (!keys.length) throw new UsageError('verify needs --key or PR_THIS_CI_PUBLIC_KEYS.');
    if (values.fetch) {
      await git(root, ['fetch', '--quiet', values.fetch, `+${ref}:${ref}`]).catch((e: Error) => {
        throw new Error(/couldn't find remote ref/i.test(e.message) ? `${values.fetch} has no PR This notes (${ref}) yet` : e.message, { cause: e });
      });
    }
    const { bundles, rejected } = await readVerified(root, resolved.commit, keys, ref);
    const matching = bundles.filter((b) => (what.kind === 'commit' ? b.target.kind === 'commit' : b.target.kind === 'range' && b.target.mergeBase === resolved.mergeBase));
    for (const r of rejected) warn(`a bundle was rejected: ${r}`);
    const summary = (b: CiBundle) => ({
      target: b.target,
      prThis: b.prThis,
      distiller: b.logic.distiller,
      languages: b.settings.languages,
      files: b.files.length,
      described: b.files.filter((f) => f.logicStatus === 'ready').length,
      ...(b.ai
        ? {
            ai: {
              label: b.ai.origin.label,
              generatedAt: b.ai.origin.generatedAt,
              overview: !!b.ai.overview,
              files: Object.keys(b.ai.files ?? {}).length,
            },
          }
        : {}),
    });
    process.stdout.write(JSON.stringify(matching.map(summary), null, 2) + '\n');
    if (!matching.length) warn(`no verified bundle for ${resolved.commit}${resolved.mergeBase ? ` (merge base ${resolved.mergeBase})` : ''}`);
    return matching.length ? 0 : 1;
  }

  const effectiveRunner = applyAiOverrides(runner.settings, true);
  const loaded = await loadSettings(root, resolved.commit, effectiveRunner);
  for (const w of [...runner.warnings, ...loaded.warnings]) warn(w);

  if (command === 'settings') {
    process.stdout.write(JSON.stringify({ repositoryFile: loaded.repositoryFile ?? null, settings: loaded.settings }, null, 2) + '\n');
    return 0;
  }

  // run
  const fileNote = !!values.note || !!values.push;
  const signing = fileNote || values.sign || runner.settings.signingKey ? signingKey() : undefined;

  const started = Date.now();
  const bundle = await withDistiller((source) =>
    computeBundle({
      root,
      target: what,
      settings: loaded.settings,
      source,
      prThisVersion: PR_THIS_VERSION,
      ai: { onWarning: warn },
    }),
  );
  const signed = signing ? signBundle(bundle, signing.key) : undefined;
  const json = JSON.stringify(signed ?? bundle) + '\n';
  if (values.out) fs.writeFileSync(values.out, json);
  else if (!fileNote) process.stdout.write(json);

  const unavailable = bundle.files.filter((f) => f.logicStatus === 'unavailable' || f.metricsStatus === 'unavailable');
  for (const f of unavailable) warn(`${f.path}: ${f.logicNote ?? f.metricsNote ?? 'unavailable'}`);
  if (signed && fileNote) {
    const commit = values.push ? await publishNote(root, signed, values.push, ref) : await writeNote(root, signed, ref);
    warn(`filed under ${commit} in ${ref}${values.push ? `, pushed to ${values.push}` : ''} (signed by ${signing!.publicKey})`);
  }
  if (values.stats) {
    const stats = {
      ms: Date.now() - started,
      maxRssMB: Math.round(process.resourceUsage().maxRSS / 1024),
      files: bundle.files.length,
      described: bundle.files.filter((f) => f.logicStatus === 'ready').length,
      measured: bundle.files.filter((f) => f.metricsStatus === 'ready').length,
      unavailable: unavailable.length,
      ...(bundle.ai ? { aiModel: bundle.ai.origin.label, aiFiles: Object.keys(bundle.ai.files ?? {}).length } : {}),
      bundleBytes: Buffer.byteLength(json),
    };
    warn(`stats ${JSON.stringify(stats)}`);
  }
  return 0;
}

main(process.argv.slice(2)).then(
  (code) => (process.exitCode = code),
  (err: Error) => {
    process.stderr.write(`pr-this-ci: ${err.message}\n${err instanceof UsageError ? `\n${USAGE}` : ''}`);
    process.exitCode = err instanceof UsageError ? 2 : 1;
  },
);
