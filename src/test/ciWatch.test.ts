import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CiBundleLoader } from '../ci/load';
import { NOTES_REF } from '../ci/notes';
import { writeKeyFile } from '../ci/sign';
import { parseDurationMs, parseWatchConfig, watchLoop, watchOnce } from '../cli/watch';
import { commitSession } from '../core/git';
import { WorkerDistiller } from '../logic/client';
import { LogicModuleStore } from '../logic/modules';
import { RuleIrCache, RuleIrSource } from '../logic/ruleIr';

const distiller = new WorkerDistiller(path.join(process.cwd(), 'dist-test-worker', 'logicWorker.js'), new LogicModuleStore(path.join(os.tmpdir(), 'pr-this-test-logic-modules')));
after(() => distiller.dispose());
const source = () => new RuleIrSource(distiller, new RuleIrCache(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-watch-cache-'))));

const FEES = (limit: number) => `package p;
public class Fees {
  public int lateFee(int days) {
    return days > ${limit} ? 10 : 0;
  }
}
`;
const INVOICE = 'package p;\npublic class Invoice {\n  private Fees fees;\n  int close(int days) {\n    return fees.lateFee(days);\n  }\n}\n';

function gitIn(dir: string, ...args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...args], {
    cwd: dir,
    encoding: 'utf8',
  });
}

test('CI watch config: parses durations, resolves relative paths, and rejects unsafe inputs', () => {
  assert.equal(parseDurationMs('30s'), 30_000);
  assert.equal(parseDurationMs('10m'), 600_000);
  assert.equal(parseDurationMs('2h'), 7_200_000);
  assert.equal(parseDurationMs('1d'), 86_400_000);
  assert.equal(parseDurationMs(45), 45_000);
  assert.equal(parseDurationMs('0s'), undefined);
  assert.equal(parseDurationMs('-5m'), undefined);
  assert.equal(parseDurationMs('soon'), undefined);

  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-wcfg-'));
  const cfgPath = path.join(dir, 'watch.json');
  const { config } = parseWatchConfig(
    {
      workDir: './mirrors',
      interval: '5m',
      signingKey: './signing.pem',
      repos: [{ name: 'app-1', url: 'https://example.com/a.git', results: 'https://example.com/notes.git', languages: ['java'] }],
    },
    cfgPath,
  );
  assert.equal(config.workDir, path.join(dir, 'mirrors'));
  assert.equal(config.signingKey, path.join(dir, 'signing.pem'));
  assert.equal(config.intervalMs, 300_000);
  assert.deepEqual(config.repos[0].runner.languages, ['java']);

  assert.throws(() => parseWatchConfig({ repos: [] }, cfgPath), /non-empty array/);
  assert.throws(() => parseWatchConfig({ repos: [{ name: '../escape', url: 'https://example.com/a.git' }] }, cfgPath), /name must match/);
  assert.throws(() => parseWatchConfig({ repos: [{ name: 'bad', url: '--upload-pack=evil' }] }, cfgPath), /invalid url/);
  assert.throws(() => parseWatchConfig({ repos: [{ name: 'bad', url: 'https://example.com/a.git', results: '-x' }] }, cfgPath), /invalid results/);
  assert.throws(() => parseWatchConfig({ notesRef: 'refs/heads/main', repos: [{ name: 'ok', url: 'https://example.com/a.git' }] }, cfgPath), /refs\/notes\//);
});

test('CI watch: mirrors a read-only upstream repo, publishes notes to a separate results repo, and handles new commits incrementally', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-watch-e2e-'));
  const upstream = path.join(tmp, 'upstream.git');
  const resultsRepo = path.join(tmp, 'results.git');
  const dev = path.join(tmp, 'dev');
  const workDir = path.join(tmp, 'mirrors');
  fs.mkdirSync(upstream);
  fs.mkdirSync(resultsRepo);
  fs.mkdirSync(dev);
  gitIn(upstream, 'init', '--bare', '-q');
  gitIn(resultsRepo, 'init', '--bare', '-q');

  // Seed upstream with 2 commits.
  gitIn(dev, 'init', '-q');
  fs.mkdirSync(path.join(dev, 'src', 'p'), { recursive: true });
  fs.writeFileSync(path.join(dev, 'src', 'p', 'Fees.java'), FEES(5));
  fs.writeFileSync(path.join(dev, 'src', 'p', 'Invoice.java'), INVOICE);
  gitIn(dev, 'add', '-A');
  gitIn(dev, 'commit', '-q', '-m', 'initial');
  fs.writeFileSync(path.join(dev, 'src', 'p', 'Fees.java'), FEES(7));
  gitIn(dev, 'add', '-A');
  gitIn(dev, 'commit', '-q', '-m', 'bump grace period to 7');
  const sha2 = gitIn(dev, 'rev-parse', 'HEAD').trim();
  gitIn(dev, 'remote', 'add', 'origin', upstream);
  gitIn(dev, 'push', '-q', '-u', 'origin', 'main');

  const keyFile = path.join(tmp, 'signing.pem');
  const publicKey = writeKeyFile(keyFile);
  const { config } = parseWatchConfig(
    {
      workDir,
      signingKey: keyFile,
      prune: true,
      repos: [{ name: 'upstream-mirror', url: upstream, results: resultsRepo, languages: ['java'] }],
    },
    path.join(tmp, 'watch.json'),
  );

  // Pass 1: clones bare mirror, computes 2 commits, pushes notes to resultsRepo; upstream remains untouched.
  const src = source();
  const p1 = await watchOnce({ config, workDir, source: src, prThisVersion: '1.6.0' });
  assert.equal(p1.ok, true);
  assert.equal(p1.repos[0].computed, 2);
  assert.equal(p1.repos[0].skipped, 0);
  // Upstream must not have any notes ref (read-only mirror guarantee).
  assert.equal(gitIn(upstream, 'for-each-ref', NOTES_REF).trim(), '');
  assert.notEqual(gitIn(resultsRepo, 'for-each-ref', NOTES_REF).trim(), '');

  // Reviewer clones from upstream and reads verified CI bundle from resultsRepo via CiBundleLoader.
  const reviewer = path.join(tmp, 'reviewer');
  execFileSync('git', ['clone', '-q', upstream, reviewer]);
  const loader = new CiBundleLoader({ fetchTtlMs: 0 });
  const s2 = await commitSession(reviewer, sha2, []);
  const loaded2 = await loader.load(s2, { publicKeys: [publicKey], results: resultsRepo, fetch: 'auto' });
  assert.ok(loaded2.bundle);
  assert.equal(s2.files[0].logicSource, 'ci');
  assert.equal(s2.files[0].logic?.rules[0].callers?.callers[0].name, 'Invoice.close');

  // Pass 2: no new commits -> skips both cleanly.
  const p2 = await watchOnce({ config, workDir, source: src, prThisVersion: '1.6.0' });
  assert.equal(p2.ok, true);
  assert.equal(p2.repos[0].computed, 0);
  assert.equal(p2.repos[0].skipped, 2);

  // Pass 3: push a 3rd commit upstream -> watch fetches and computes only the new commit.
  fs.writeFileSync(path.join(dev, 'src', 'p', 'Fees.java'), FEES(9));
  gitIn(dev, 'add', '-A');
  gitIn(dev, 'commit', '-q', '-m', 'bump grace period to 9');
  const sha3 = gitIn(dev, 'rev-parse', 'HEAD').trim();
  gitIn(dev, 'push', '-q', 'origin', 'main');

  const p3 = await watchOnce({ config, workDir, source: src, prThisVersion: '1.6.0' });
  assert.equal(p3.ok, true);
  assert.equal(p3.repos[0].computed, 1);
  assert.equal(p3.repos[0].skipped, 2);

  gitIn(reviewer, 'pull', '-q', '--ff-only');
  const s3 = await commitSession(reviewer, sha3, []);
  const loaded3 = await loader.load(s3, { publicKeys: [publicKey], results: resultsRepo, fetch: 'auto' });
  assert.ok(loaded3.bundle);
  assert.equal(s3.files[0].logicSource, 'ci');
});

test('CI watch: isolates per-repo failures and stops loop cleanly on abort', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-watch-loop-'));
  const goodOrigin = path.join(tmp, 'good.git');
  const dev = path.join(tmp, 'dev');
  const workDir = path.join(tmp, 'mirrors');
  fs.mkdirSync(goodOrigin);
  fs.mkdirSync(dev);
  gitIn(goodOrigin, 'init', '--bare', '-q');
  gitIn(dev, 'init', '-q');
  fs.writeFileSync(path.join(dev, 'Fees.java'), FEES(5));
  gitIn(dev, 'add', '-A');
  gitIn(dev, 'commit', '-q', '-m', 'one');
  gitIn(dev, 'remote', 'add', 'origin', goodOrigin);
  gitIn(dev, 'push', '-q', '-u', 'origin', 'main');

  const keyFile = path.join(tmp, 'signing.pem');
  writeKeyFile(keyFile);
  const { config } = parseWatchConfig(
    {
      workDir,
      signingKey: keyFile,
      prune: false,
      repos: [
        { name: 'broken-repo', url: path.join(tmp, 'does-not-exist.git') },
        { name: 'good-repo', url: goodOrigin, languages: ['java'] },
      ],
    },
    path.join(tmp, 'watch.json'),
  );

  const ctl = new AbortController();
  let sleeps = 0;
  const { passes, last } = await watchLoop({
    config,
    workDir,
    source: source(),
    prThisVersion: '1.6.0',
    intervalMs: 60_000,
    signal: ctl.signal,
    sleepImpl: async () => {
      sleeps++;
      if (sleeps >= 1) ctl.abort();
    },
  });

  assert.equal(passes, 1);
  assert.equal(sleeps, 1);
  assert.equal(last.ok, false);
  assert.ok(last.repos[0].error, 'broken repo records an error');
  assert.equal(last.repos[1].error, undefined, 'good repo still succeeds despite earlier broken repo');
  assert.equal(last.repos[1].computed, 1);
});
