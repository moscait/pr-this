import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { backfill, commitsToBackfill } from '../cli/backfill';
import { DEFAULT_EXCLUDE, loadSettings } from '../cli/config';
import { readVerified, writeNotes } from '../ci/notes';
import { generateKeyPair, signBundle } from '../ci/sign';
import * as crypto from 'crypto';
import { computeBundle } from '../cli/run';
import { commitSession } from '../core/git';
import { WorkerDistiller } from '../logic/client';
import { DISTILLER_VERSION, LOGIC_FILES, LogicModuleStore } from '../logic/modules';
import { RuleIrCache, RuleIrSource } from '../logic/ruleIr';
import { SessionLogic } from '../logic/session';
import { SessionMetrics } from '../metrics/session';
import { CI_BUNDLE_FORMAT, fileResult, parseSettings, resolveSettings } from '../shared/ciBundle';

// The real modules, downloaded once per machine into the folder the other logic tests share.
const distiller = new WorkerDistiller(path.join(process.cwd(), 'dist-test-worker', 'logicWorker.js'), new LogicModuleStore(path.join(os.tmpdir(), 'pr-this-test-logic-modules')));
after(() => distiller.dispose());
const source = () => new RuleIrSource(distiller, new RuleIrCache(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-ci-cache-'))));

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-ci-'));
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...a], { cwd: dir, encoding: 'utf8' });
  const write = (f: string, c: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  };
  const commit = (m: string) => {
    git('add', '-A');
    git('commit', '-q', '-m', m);
    return git('rev-parse', 'HEAD').trim();
  };
  git('init', '-q');
  return { dir, git, write, commit };
}

const FEES = (limit: number) => `package p;
public class Fees {
  public int lateFee(int days) {
    return days > ${limit} ? 10 : 0;
  }
}
`;
const INVOICE = 'package p;\npublic class Invoice {\n  private Fees fees;\n  int close(int days) {\n    return fees.lateFee(days);\n  }\n}\n';

test('CI settings: the runner wins, its limits cap every layer, and exclusions add up', () => {
  const repository = parseSettings({ languages: ['java', 'xlsx'], exclude: ['gen/**'], callers: { maxFiles: 5000 }, keep: { days: 400 } }, 'repo').settings;
  const runner = parseSettings({ exclude: ['vendor/**'], callers: { exclude: ['test/**'] }, limits: { keepDays: 180, callersMaxFiles: 1000, languages: ['java', 'python'] } }, 'runner').settings;
  const s = resolveSettings({ repository, runner }, ['java', 'python', 'typescript'], DEFAULT_EXCLUDE);
  assert.deepEqual(s.languages, ['java'], "the repository's list, within the runner's allowed languages");
  assert.deepEqual(s.exclude.slice(-2), ['gen/**', 'vendor/**']);
  assert.ok(s.exclude.includes('**/package-lock.json'), 'the default exclusions always apply');
  assert.deepEqual(s.callers, { scope: 'repository', exclude: ['test/**'], maxFiles: 1000 });
  assert.equal(s.keep.days, 180);

  const defaults = resolveSettings({}, ['typescript', 'java'], DEFAULT_EXCLUDE);
  assert.deepEqual(defaults.languages, ['java', 'typescript'], 'the languages the repository contains');
  assert.deepEqual(defaults.callers, { scope: 'repository', exclude: [], maxFiles: null }, 'CI searches the whole repository');
  assert.deepEqual(defaults.keep, { days: 90, pullRequests: 'until-closed' });
  assert.equal(resolveSettings({ runner: { callers: { scope: 'local' } } }, [], []).callers.maxFiles, 200, "local: the extension's own search");

  const bad = parseSettings({ languages: ['cobol'], callers: { maxFiles: -1, scope: 'everywhere' }, keep: 3 }, 'repo');
  assert.deepEqual(bad.settings, { callers: {} });
  assert.equal(bad.warnings.length, 4);
  assert.deepEqual(parseSettings([1], 'x').warnings, ['x: ignored, not a JSON object']);
});

test('CI settings: read from the default branch, so a branch cannot change its own analysis or set limits', async () => {
  const r = repo();
  r.write('src/p/Fees.java', FEES(5));
  r.write('.pr-this-ci.json', JSON.stringify({ callers: { maxFiles: 50 }, limits: { keepDays: 1 } }));
  r.commit('one');
  r.git('checkout', '-q', '-b', 'feature');
  r.write('.pr-this-ci.json', JSON.stringify({ callers: { exclude: ['src/**'] } }));
  r.write('app.py', 'def f():\n    return 1\n');
  const sha = r.commit('try to hide callers');

  const loaded = await loadSettings(r.dir, sha);
  assert.equal(loaded.repositoryFile, 'main:.pr-this-ci.json');
  assert.deepEqual(loaded.settings.callers, { scope: 'repository', exclude: [], maxFiles: 50 }, "main's file, not the branch's");
  assert.equal(loaded.settings.keep.days, 90, 'a repository file cannot set limits');
  assert.match(loaded.warnings.join('\n'), /ignored limits, which only the runner's own config can set/);
  assert.deepEqual(loaded.settings.languages, ['java', 'python'], 'the languages in the commit being processed');
});

test('CI runner: a bundle holds the same results the Change Lens computes, with versions and module hashes', async () => {
  const r = repo();
  r.write('src/p/Fees.java', FEES(5));
  r.write('src/p/Invoice.java', INVOICE);
  r.write('README.md', 'hi\n');
  r.commit('one');
  r.write('src/p/Fees.java', FEES(3));
  r.write('README.md', 'hello\n');
  const sha = r.commit('two');

  const settings = (await loadSettings(r.dir, sha)).settings;
  assert.deepEqual(settings.languages, ['java']);
  const bundle = await computeBundle({ root: r.dir, target: { kind: 'commit', rev: 'HEAD' }, settings, source: source(), prThisVersion: '9.9.9' });
  assert.equal(bundle.format, CI_BUNDLE_FORMAT);
  assert.equal(bundle.prThis, '9.9.9');
  assert.equal(bundle.logic.distiller, DISTILLER_VERSION);
  assert.deepEqual(bundle.logic.modules, { loader: LOGIC_FILES.loader.sha256, java: LOGIC_FILES.java.sha256 });
  assert.deepEqual(bundle.target, { kind: 'commit', sha, parent: r.git('rev-parse', `${sha}^`).trim() });
  assert.deepEqual(bundle.settings, settings);

  const fees = bundle.files.find((f) => f.path === 'src/p/Fees.java')!;
  const rule = fees.logic!.rules.find((x) => x.name === 'Fees.lateFee')!;
  assert.equal(rule.change, 'modified');
  assert.deepEqual(rule.callers?.callers.map((c) => `${c.name}@${c.path}`), ['Invoice.close@src/p/Invoice.java']);
  assert.equal(fees.metricsStatus, 'ready');
  assert.equal(bundle.files.find((f) => f.path === 'README.md')!.logic, undefined);

  // The same as the extension's own pipeline on the same commit.
  const s = await commitSession(r.dir, sha, settings.exclude);
  const src = source();
  await new SessionLogic(src).distill(s, { enabled: new Set(settings.languages), callers: { exclude: settings.exclude }, onChange: () => undefined });
  await new SessionMetrics(src).measure(s, { enabled: new Set(settings.languages), onChange: () => undefined });
  assert.deepEqual(bundle.files, s.files.map(fileResult));

  // Deterministic: a second run, with a warm cache, gives the same bytes.
  const again = await computeBundle({ root: r.dir, target: { kind: 'commit', rev: sha }, settings, source: src, prThisVersion: '9.9.9' });
  assert.equal(JSON.stringify(again), JSON.stringify(bundle));

  // A pull request's range: the head against its merge base.
  r.git('checkout', '-q', '-b', 'feature');
  r.write('src/p/Fees.java', FEES(1));
  const head = r.commit('three');
  const range = await computeBundle({ root: r.dir, target: { kind: 'range', base: 'main~1', head: 'feature' }, settings, source: src, prThisVersion: '9.9.9' });
  assert.deepEqual(range.target, { kind: 'range', base: r.git('rev-parse', 'main~1').trim(), head, mergeBase: r.git('rev-parse', 'main~1').trim() });
  assert.deepEqual(
    range.files.map((f) => f.path),
    ['README.md', 'src/p/Fees.java'],
  );
});

test('CI backfill: files a bundle for each older commit, and a rerun skips the ones it already has', async () => {
  const r = repo();
  r.write('src/p/Fees.java', FEES(5));
  r.write('src/p/Invoice.java', INVOICE);
  const c1 = r.commit('one');
  r.write('src/p/Fees.java', FEES(4));
  const c2 = r.commit('two');
  r.write('src/p/Fees.java', FEES(3));
  const c3 = r.commit('three');

  const listed = await commitsToBackfill(r.dir, { branch: 'main', limit: 2 });
  assert.deepEqual(listed, { commits: [c3, c2], more: true });
  assert.deepEqual((await commitsToBackfill(r.dir, { range: `${c1}..main`, limit: 10 })).commits, [c3, c2]);
  await assert.rejects(commitsToBackfill(r.dir, { branch: 'nope', limit: 10 }));

  const { privatePem, publicKey } = generateKeyPair();
  const key = crypto.createPrivateKey(privatePem);
  const filed: number[] = [];
  const run = (commits: string[], force = false) =>
    backfill({
      root: r.dir,
      commits,
      runner: {},
      source: source(),
      prThisVersion: '9.9.9',
      sign: (b) => signBundle(b, key),
      file: async (signed) => {
        filed.push(signed.length);
        await writeNotes(r.dir, signed);
      },
      force,
      batch: 2,
    });

  const first = await run([c3, c2, c1]);
  assert.deepEqual(first, { computed: [c3, c2, c1], skipped: [], failed: [] });
  assert.deepEqual(filed, [2, 1], 'filed in batches');
  const two = (await readVerified(r.dir, c2, [publicKey])).bundles;
  assert.equal(two.length, 1);
  assert.equal(two[0].files.find((f) => f.path === 'src/p/Fees.java')!.logic!.rules.find((x) => x.name === 'Fees.lateFee')!.change, 'modified');

  assert.deepEqual(await run([c3, c2, c1]), { computed: [], skipped: [c3, c2, c1], failed: [] }, 'a rerun skips them');
  assert.deepEqual((await run([c2], true)).computed, [c2], '--force recomputes');
  assert.equal((await readVerified(r.dir, c2, [publicKey])).bundles.length, 1, 'replacing, not adding');
  assert.deepEqual((await run(['0'.repeat(40)])).failed.length, 1, 'a failure is reported, not thrown');
});
