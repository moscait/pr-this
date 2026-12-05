// pr-this-ci: computes PR This's exact results for a commit or a range, signs them, and files them as git notes, for
// CI or a scheduled runner. See docs/design/ci-precompute.md.

import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseArgs } from 'util';
import { NOTES_REF, publishNote, readVerified, writeNote } from '../ci/notes';
import { readSigningKey, signBundle, writeKeyFile } from '../ci/sign';
import { findRepoRoot, git } from '../core/git';
import { WorkerDistiller } from '../logic/client';
import { LogicModuleStore } from '../logic/modules';
import { RuleIrCache, RuleIrSource } from '../logic/ruleIr';
import type { CiBundle } from '../shared/ciBundle';
import { loadSettings, readRunnerConfig } from './config';
import { computeBundle, type RunTarget } from './run';

declare const PR_THIS_VERSION: string;

const USAGE = `Usage: pr-this-ci <command> [options]

Commands:
  run        Compute the exact results for a commit or a range
  verify     Check the bundles filed for a commit or a range against trusted public keys
  settings   Print the settings a run would use, after combining the layers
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

verify:
  --key KEY           A trusted public key (ed25519:…); repeat for several. Also: PR_THIS_CI_PUBLIC_KEYS, comma-separated
  --fetch REMOTE      Fetch the notes from REMOTE first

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
  if (!['run', 'settings', 'verify', 'keygen'].includes(command)) throw new UsageError(`Unknown command: ${command}`);
  const warn = (w: string) => process.stderr.write(`pr-this-ci: ${w}\n`);

  if (command === 'keygen') {
    if (!values.out) throw new UsageError('keygen needs --out FILE.');
    const publicKey = writeKeyFile(values.out);
    process.stdout.write(`${publicKey}\n`);
    warn(`private key written to ${values.out}; keep it secret. Trust the public key above in prThis.ci.publicKeys.`);
    return 0;
  }

  const root = await findRepoRoot(path.resolve(values.repo ?? '.'));
  if (!root) throw new UsageError(`Not in a git repository: ${values.repo ?? process.cwd()}`);
  const what = target(values);
  const resolved = await resolveTarget(root, what);
  const ref = values['notes-ref'] ?? NOTES_REF;
  if (!/^refs\/notes\/[\w./-]+$/.test(ref)) throw new UsageError('--notes-ref must be a ref under refs/notes/.');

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
    });
    process.stdout.write(JSON.stringify(matching.map(summary), null, 2) + '\n');
    if (!matching.length) warn(`no verified bundle for ${resolved.commit}${resolved.mergeBase ? ` (merge base ${resolved.mergeBase})` : ''}`);
    return matching.length ? 0 : 1;
  }

  const runner = values.config ? readRunnerConfig(values.config) : { settings: {}, warnings: [] };
  const loaded = await loadSettings(root, resolved.commit, runner.settings);
  for (const w of [...runner.warnings, ...loaded.warnings]) warn(w);

  if (command === 'settings') {
    process.stdout.write(JSON.stringify({ repositoryFile: loaded.repositoryFile ?? null, settings: loaded.settings }, null, 2) + '\n');
    return 0;
  }

  // run
  const fileNote = !!values.note || !!values.push;
  const configKey = runner.settings.signingKey && values.config ? path.resolve(path.dirname(values.config), runner.settings.signingKey) : undefined;
  const keyFile = values.sign ?? configKey;
  const signing = fileNote || keyFile ? readSigningKey(keyFile) : undefined;
  if (signing?.warning) warn(signing.warning);

  const cache = path.resolve(values.cache ?? process.env.PR_THIS_CI_CACHE ?? path.join(os.homedir(), '.cache', 'pr-this-ci'));
  const distiller = new WorkerDistiller(path.join(__dirname, 'logicWorker.js'), new LogicModuleStore(path.join(cache, 'modules')));
  const started = Date.now();
  let bundle: CiBundle;
  try {
    bundle = await computeBundle({
      root,
      target: what,
      settings: loaded.settings,
      source: new RuleIrSource(distiller, new RuleIrCache(path.join(cache, 'ruleir'))),
      prThisVersion: PR_THIS_VERSION,
    });
  } finally {
    distiller.dispose();
  }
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
