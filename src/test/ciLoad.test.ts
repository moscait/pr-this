import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { applyBundle, CiBundleLoader, clearCiResults, isValidFileLogic, isValidFileMetrics, safeRemote } from '../ci/load';
import { publishNote, writeNote } from '../ci/notes';
import { generateKeyPair, signBundle } from '../ci/sign';
import { DEFAULT_EXCLUDE } from '../cli/config';
import { computeBundle } from '../cli/run';
import { commitSession, rangeSession, workingSession } from '../core/git';
import { WorkerDistiller } from '../logic/client';
import { DISTILLER_VERSION, LogicModuleStore } from '../logic/modules';
import { RuleIrCache, RuleIrSource } from '../logic/ruleIr';
import { SessionLogic } from '../logic/session';
import { SessionMetrics } from '../metrics/session';
import { resolveSettings, type CiBundle } from '../shared/ciBundle';
import { ldStatus } from '../../webview-ui/src/components/Logic';

const distiller = new WorkerDistiller(path.join(process.cwd(), 'dist-test-worker', 'logicWorker.js'), new LogicModuleStore(path.join(os.tmpdir(), 'pr-this-test-logic-modules')));
after(() => distiller.dispose());
const source = () => new RuleIrSource(distiller, new RuleIrCache(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-ciload-cache-'))));

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-ciload-'));
  const git = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...a], { cwd: dir, encoding: 'utf8' });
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
const HELPER_PY = (n: number) => `def calc(x):\n    return x + ${n}\n`;

test('CI loader: verified commit bundle supplies logic, callers and metrics even when reviewer languages are off', async () => {
  const r = repo();
  r.write('src/p/Fees.java', FEES(5));
  r.write('src/p/Invoice.java', INVOICE);
  r.commit('one');
  r.write('src/p/Fees.java', FEES(7));
  const sha = r.commit('raise grace period');

  const keys = generateKeyPair();
  const settings = resolveSettings({ repository: { languages: ['java'] } }, ['java'], DEFAULT_EXCLUDE);
  const bundle = await computeBundle({ root: r.dir, target: { kind: 'commit', rev: sha }, settings, source: source(), prThisVersion: '1.6.0' });
  await writeNote(r.dir, signBundle(bundle, crypto.createPrivateKey(keys.privatePem)));

  const session = await commitSession(r.dir, sha, []);
  const loader = new CiBundleLoader();
  const res = await loader.load(session, { publicKeys: [keys.publicKey], results: 'origin', fetch: 'off' });
  assert.ok(res.bundle);
  assert.equal(res.appliedLogic.length, 1);
  assert.equal(res.appliedMetrics.length, 1);
  assert.equal(session.ci?.callerScope, 'repository');

  const f = session.files[0];
  assert.equal(f.logicStatus, 'ready');
  assert.equal(f.logicSource, 'ci');
  assert.equal(f.metricsStatus, 'ready');
  assert.equal(f.metricsSource, 'ci');
  assert.equal(f.logic?.rules[0].callers?.callers[0].name, 'Invoice.close');

  // Local passes with all languages off must keep CI results intact without wiping them.
  const src = source();
  await new SessionLogic(src).distill(session, { enabled: new Set(), onChange: () => undefined });
  await new SessionMetrics(src).measure(session, { enabled: new Set(), onChange: () => undefined });
  assert.equal(f.logicStatus, 'ready');
  assert.equal(f.logicSource, 'ci');
  assert.equal(f.metricsStatus, 'ready');
  assert.equal(f.metricsSource, 'ci');

  // Header status tooltip notes CI origin.
  const status = ldStatus(session.files, [], session.scope.kind);
  assert.equal(status.state, 'on');
  assert.match(status.text, /Computed in CI for this commit/);
});

test('CI loader: range bundle matches rangeSession and not commitSession; key rotation and rejections work', async () => {
  const r = repo();
  r.write('src/p/Fees.java', FEES(5));
  r.commit('base');
  r.git('checkout', '-q', '-b', 'feature');
  r.write('src/p/Fees.java', FEES(8));
  r.commit('c1');
  r.write('src/p/Fees.java', FEES(10));
  const head = r.commit('c2');

  const oldKey = generateKeyPair();
  const newKey = generateKeyPair();
  const wrongKey = generateKeyPair();
  const settings = resolveSettings({ repository: { languages: ['java'] } }, ['java'], DEFAULT_EXCLUDE);
  const rangeBundle = await computeBundle({ root: r.dir, target: { kind: 'range', base: 'main', head: 'feature' }, settings, source: source(), prThisVersion: '1.6.0' });
  await writeNote(r.dir, signBundle(rangeBundle, crypto.createPrivateKey(oldKey.privatePem)));

  const loader = new CiBundleLoader();

  // Untrusted key rejects the bundle.
  const sWrong = await rangeSession(r.dir, 'main', 'feature', []);
  const wrongRes = await loader.load(sWrong, { publicKeys: [wrongKey.publicKey], results: 'origin', fetch: 'off' });
  assert.equal(wrongRes.bundle, undefined);
  assert.equal(wrongRes.rejected.length, 1);
  assert.equal(sWrong.files[0].logicStatus, undefined);

  // Wrong distiller version is ignored.
  const sOldVer = await rangeSession(r.dir, 'main', 'feature', []);
  const oldVerRes = await new CiBundleLoader({ distillerVersion: '0.0.1' }).load(sOldVer, { publicKeys: [oldKey.publicKey], results: 'origin', fetch: 'off' });
  assert.equal(oldVerRes.bundle, undefined);
  assert.equal(sOldVer.files[0].logicStatus, undefined);

  // Key rotation: trusting [newKey, oldKey] accepts a bundle signed by oldKey.
  const sRange = await rangeSession(r.dir, 'main', 'feature', []);
  const okRes = await loader.load(sRange, { publicKeys: [newKey.publicKey, oldKey.publicKey], results: 'origin', fetch: 'off' });
  assert.ok(okRes.bundle);
  assert.equal(sRange.files[0].logicSource, 'ci');
  assert.match(ldStatus(sRange.files, [], sRange.scope.kind).text, /Computed in CI for this range/);

  // A commitSession on head does not match a range bundle.
  const sCommit = await commitSession(r.dir, head, []);
  const commitRes = await loader.load(sCommit, { publicKeys: [oldKey.publicKey], results: 'origin', fetch: 'off' });
  assert.equal(commitRes.bundle, undefined);
  assert.equal(sCommit.files[0].logicSource, undefined);

  // Working tree never loads CI bundles.
  r.write('src/p/Fees.java', FEES(11));
  const sWork = await workingSession(r.dir, []);
  const workRes = await loader.load(sWork, { publicKeys: [oldKey.publicKey], results: 'origin', fetch: 'off' });
  assert.equal(workRes.bundle, undefined);
});

test('CI loader: separate results repository URL, fetch throttling, and flag-injection guard', async () => {
  const resultsRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-results-'));
  execFileSync('git', ['init', '--bare', '-q', resultsRepo]);

  const r = repo();
  r.write('src/p/Fees.java', FEES(5));
  r.commit('one');
  r.write('src/p/Fees.java', FEES(9));
  const sha = r.commit('two');

  const keys = generateKeyPair();
  const settings = resolveSettings({ repository: { languages: ['java'] } }, ['java'], DEFAULT_EXCLUDE);
  const bundle = await computeBundle({ root: r.dir, target: { kind: 'commit', rev: sha }, settings, source: source(), prThisVersion: '1.6.0' });
  await publishNote(r.dir, signBundle(bundle, crypto.createPrivateKey(keys.privatePem)), resultsRepo);

  // Reviewer clone has no notes locally yet, and points `prThis.ci.results` at the separate resultsRepo URL.
  const cloneDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-clone-'));
  execFileSync('git', ['clone', '-q', r.dir, cloneDir]);

  let clock = 1_000_000;
  let fetches = 0;
  const loader = new CiBundleLoader({
    fetchTtlMs: 60_000,
    now: () => clock,
    fetchImpl: async (root, remote, ref) => {
      fetches++;
      const { fetchNotes } = await import('../ci/notes');
      return fetchNotes(root, remote, ref);
    },
  });

  const s1 = await commitSession(cloneDir, sha, []);
  const r1 = await loader.load(s1, { publicKeys: [keys.publicKey], results: resultsRepo, fetch: 'auto' });
  assert.equal(r1.fetched, true);
  assert.equal(fetches, 1);
  assert.equal(s1.files[0].logicSource, 'ci');

  // Within TTL, opening again reuses local notes without fetching.
  clock += 10_000;
  const s2 = await commitSession(cloneDir, sha, []);
  const r2 = await loader.load(s2, { publicKeys: [keys.publicKey], results: resultsRepo, fetch: 'auto' });
  assert.equal(r2.fetched, false);
  assert.equal(fetches, 1);
  assert.equal(s2.files[0].logicSource, 'ci');

  // Past TTL, fetches again.
  clock += 60_000;
  const s3 = await commitSession(cloneDir, sha, []);
  await loader.load(s3, { publicKeys: [keys.publicKey], results: resultsRepo, fetch: 'auto' });
  assert.equal(fetches, 2);

  // Flag-like remotes are rejected.
  assert.equal(safeRemote('--upload-pack=evil'), undefined);
  assert.equal(safeRemote('-u'), undefined);
  assert.equal(safeRemote('origin'), 'origin');
});

test('CI loader: partial CI languages fall back to local computation for remaining files, and clearCiResults resets cleanly', async () => {
  const r = repo();
  r.write('src/p/Fees.java', FEES(5));
  r.write('scripts/helper.py', HELPER_PY(1));
  r.commit('one');
  r.write('src/p/Fees.java', FEES(6));
  r.write('scripts/helper.py', HELPER_PY(2));
  const sha = r.commit('both');

  const keys = generateKeyPair();
  // CI only ran Java; Python is not in CI's languages.
  const settings = resolveSettings({ repository: { languages: ['java'] } }, ['java'], DEFAULT_EXCLUDE);
  const bundle = await computeBundle({ root: r.dir, target: { kind: 'commit', rev: sha }, settings, source: source(), prThisVersion: '1.6.0' });
  await writeNote(r.dir, signBundle(bundle, crypto.createPrivateKey(keys.privatePem)));

  const session = await commitSession(r.dir, sha, []);
  await new CiBundleLoader().load(session, { publicKeys: [keys.publicKey], results: 'origin', fetch: 'off' });

  const javaFile = session.files.find((f) => f.path.endsWith('.java'))!;
  const pyFile = session.files.find((f) => f.path.endsWith('.py'))!;
  assert.equal(javaFile.logicSource, 'ci');
  assert.equal(pyFile.logicSource, undefined);

  // Reviewer has both Java and Python enabled: Python computes locally, Java keeps CI results untouched.
  const src = source();
  const both = new Set(['java', 'python'] as const);
  await new SessionLogic(src).distill(session, { enabled: both, onChange: () => undefined });
  await new SessionMetrics(src).measure(session, { enabled: both, onChange: () => undefined });

  assert.equal(javaFile.logicSource, 'ci');
  assert.equal(javaFile.metricsSource, 'ci');
  assert.equal(pyFile.logicStatus, 'ready');
  assert.equal(pyFile.logicSource, 'local');
  assert.equal(pyFile.metricsStatus, 'ready');
  assert.equal(pyFile.metricsSource, 'local');

  // Clearing CI results only clears CI-sourced files, leaving local files intact.
  const cleared = clearCiResults(session);
  assert.deepEqual(cleared.clearedLogic.map((f) => f.path), [javaFile.path]);
  assert.equal(javaFile.logicStatus, undefined);
  assert.equal(pyFile.logicSource, 'local');
});

test('CI loader: malformed logic or metrics payloads inside a signed bundle are rejected', async () => {
  const r = repo();
  r.write('src/p/Fees.java', FEES(5));
  r.commit('one');
  r.write('src/p/Fees.java', FEES(6));
  const sha = r.commit('two');

  const session = await commitSession(r.dir, sha, []);
  const badBundle = {
    format: 'pr-this-ci/1',
    prThis: '1.6.0',
    logic: { release: '0.1.13', distiller: DISTILLER_VERSION, commitLogicSchema: 'commit-logic/2', modules: {} },
    target: { kind: 'commit', sha, parent: session.leftRef },
    settings: resolveSettings({}, ['java'], DEFAULT_EXCLUDE),
    files: [
      {
        path: 'src/p/Fees.java',
        status: 'modified',
        logicStatus: 'ready',
        logic: { language: 'not-a-lang', distiller: DISTILLER_VERSION, rules: 'oops', fields: [], outsideRules: [] },
        metricsStatus: 'ready',
        metrics: { language: 'java', after: { lines: 'bad' } },
      },
    ],
  } as unknown as CiBundle;

  assert.equal(isValidFileLogic(badBundle.files[0].logic), false);
  assert.equal(isValidFileMetrics(badBundle.files[0].metrics), false);
  const res = applyBundle(session, badBundle);
  assert.equal(res.appliedLogic.length, 0);
  assert.equal(res.appliedMetrics.length, 0);
  assert.equal(session.files[0].logicStatus, undefined);
  assert.equal(session.files[0].metricsStatus, undefined);
});
