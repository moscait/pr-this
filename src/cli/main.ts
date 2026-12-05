// pr-this-ci: computes PR This's exact results for a commit or a range, for CI or a scheduled runner.
// See docs/design/ci-precompute.md. Signing and storing bundles (git notes) come in step 2.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseArgs } from 'util';
import { findRepoRoot, git } from '../core/git';
import { WorkerDistiller } from '../logic/client';
import { LogicModuleStore } from '../logic/modules';
import { RuleIrCache, RuleIrSource } from '../logic/ruleIr';
import { loadSettings, readRunnerConfig } from './config';
import { computeBundle, type RunTarget } from './run';

declare const PR_THIS_VERSION: string;

const USAGE = `Usage: pr-this-ci <command> [options]

Commands:
  run        Compute the exact results for a commit or a range, as a JSON bundle
  settings   Print the settings a run would use, after combining the layers

Options:
  --repo DIR          The repository (default: the current directory)
  --commit REV        A commit, compared with its first parent
  --range BASE..HEAD  A pull request's range: HEAD against its merge base with BASE
  --config FILE       The runner's own config for this repository; it wins over the repository's .pr-this-ci.json
  --cache DIR         Where LogicDistillery modules and results are cached (default: ~/.cache/pr-this-ci,
                      or PR_THIS_CI_CACHE)
  --out FILE          Write the bundle here instead of to standard output
  --stats             Print time, memory and sizes to standard error when done
  --version           Print the version
`;

function target(values: { commit?: string; range?: string }): RunTarget {
  if (values.commit && values.range) throw new UsageError('Give --commit or --range, not both.');
  if (values.range) {
    const m = /^(.+?)\.\.\.?(.+)$/.exec(values.range);
    if (!m) throw new UsageError('--range takes BASE..HEAD.');
    return { kind: 'range', base: m[1], head: m[2] };
  }
  return { kind: 'commit', rev: values.commit ?? 'HEAD' };
}

class UsageError extends Error {}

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
  if (command !== 'run' && command !== 'settings') throw new UsageError(`Unknown command: ${command}`);

  const root = await findRepoRoot(path.resolve(values.repo ?? '.'));
  if (!root) throw new UsageError(`Not in a git repository: ${values.repo ?? process.cwd()}`);
  const what = target(values);
  for (const rev of what.kind === 'commit' ? [what.rev] : [what.base, what.head]) {
    const known = await git(root, ['rev-parse', '--verify', '--quiet', `${rev}^{commit}`]).then(
      (out) => !!out.trim(),
      () => false,
    );
    if (!known) throw new UsageError(`Unknown commit: ${rev}`);
  }
  const runner = values.config ? readRunnerConfig(values.config) : { settings: {}, warnings: [] };
  const loaded = await loadSettings(root, what.kind === 'commit' ? what.rev : what.head, runner.settings);
  for (const w of [...runner.warnings, ...loaded.warnings]) process.stderr.write(`pr-this-ci: ${w}\n`);

  if (command === 'settings') {
    process.stdout.write(JSON.stringify({ repositoryFile: loaded.repositoryFile ?? null, settings: loaded.settings }, null, 2) + '\n');
    return 0;
  }

  const cache = path.resolve(values.cache ?? process.env.PR_THIS_CI_CACHE ?? path.join(os.homedir(), '.cache', 'pr-this-ci'));
  const distiller = new WorkerDistiller(path.join(__dirname, 'logicWorker.js'), new LogicModuleStore(path.join(cache, 'modules')));
  const started = Date.now();
  try {
    const bundle = await computeBundle({
      root,
      target: what,
      settings: loaded.settings,
      source: new RuleIrSource(distiller, new RuleIrCache(path.join(cache, 'ruleir'))),
      prThisVersion: PR_THIS_VERSION,
    });
    const json = JSON.stringify(bundle) + '\n';
    if (values.out) fs.writeFileSync(values.out, json);
    else process.stdout.write(json);
    const unavailable = bundle.files.filter((f) => f.logicStatus === 'unavailable' || f.metricsStatus === 'unavailable');
    for (const f of unavailable) process.stderr.write(`pr-this-ci: ${f.path}: ${f.logicNote ?? f.metricsNote ?? 'unavailable'}\n`);
    if (values.stats) {
      const stats = {
        ms: Date.now() - started,
        maxRssMB: Math.round(process.resourceUsage().maxRSS / 1024),
        files: bundle.files.length,
        described: bundle.files.filter((f) => f.logicStatus === 'ready').length,
        measured: bundle.files.filter((f) => f.metricsStatus === 'ready').length,
        unavailable: unavailable.length,
        bundleBytes: Buffer.byteLength(json),
      };
      process.stderr.write(`pr-this-ci: stats ${JSON.stringify(stats)}\n`);
    }
    return 0;
  } finally {
    distiller.dispose();
  }
}

main(process.argv.slice(2)).then(
  (code) => (process.exitCode = code),
  (err: Error) => {
    process.stderr.write(`pr-this-ci: ${err.message}\n${err instanceof UsageError ? `\n${USAGE}` : ''}`);
    process.exitCode = err instanceof UsageError ? 2 : 1;
  },
);
