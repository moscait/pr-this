import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { applyBundle } from '../ci/load';
import { backfill } from '../cli/backfill';
import { DEFAULT_EXCLUDE } from '../cli/config';
import { computeBundle, ModuleFailureError, proxyHint } from '../cli/run';
import { errorChain } from '../core/pinned';
import { commitSession } from '../core/git';
import { WorkerDistiller } from '../logic/client';
import { DISTILLER_VERSION, LogicModuleStore } from '../logic/modules';
import { RuleIrCache, RuleIrSource } from '../logic/ruleIr';
import { logicSkipReason } from '../logic/session';
import { resolveSettings, type CiBundle } from '../shared/ciBundle';
import { isModuleFailureNote, moduleFailureNote } from '../shared/logic';
import type { DiffFile } from '../shared/types';
import { ldStatus } from '../../webview-ui/src/components/Logic';

// What Node's fetch throws when DNS fails: "fetch failed", with the reason only in `cause`.
const dnsFailure = () => new TypeError('fetch failed', { cause: Object.assign(new Error('getaddrinfo ENOTFOUND github.com'), { code: 'ENOTFOUND' }) });
let fetchCalls = 0;
const failingFetch = (async () => {
  fetchCalls++;
  throw dnsFailure();
}) as unknown as typeof fetch;

// A distiller whose module cache is empty and whose downloads always fail, as behind a blocking firewall.
const offline = new WorkerDistiller(
  path.join(process.cwd(), 'dist-test-worker', 'logicWorker.js'),
  new LogicModuleStore(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-offline-modules-')), failingFetch),
);
after(() => offline.dispose());
const offlineSource = () => new RuleIrSource(offline, new RuleIrCache(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-offline-cache-'))));

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-modfail-'));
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

const FEES = (limit: number) => `package p;\npublic class Fees {\n  public int lateFee(int days) {\n    return days > ${limit} ? 10 : 0;\n  }\n}\n`;

test('module download: the error names the host and the underlying cause, not just "fetch failed"', () => {
  assert.equal(errorChain(dnsFailure()), 'fetch failed: getaddrinfo ENOTFOUND github.com');
  const tls = new TypeError('fetch failed', { cause: Object.assign(new Error('unable to get local issuer certificate'), { code: 'UNABLE_TO_GET_ISSUER_CERT_LOCALLY' }) });
  assert.equal(errorChain(tls), 'fetch failed: unable to get local issuer certificate (UNABLE_TO_GET_ISSUER_CERT_LOCALLY)');
  assert.equal(errorChain('boom'), 'boom');
});

test('module failure notes are recognised; per-file notes are not', () => {
  assert.ok(isModuleFailureNote(moduleFailureNote('java', 'logic', "Couldn't download the LogicDistillery module")));
  assert.ok(isModuleFailureNote(moduleFailureNote('tsql', 'metrics', 'x')));
  assert.ok(isModuleFailureNote("Java logic unavailable: Couldn't download the LogicDistillery module (fetch failed)."), 'notes filed by older runners');
  assert.equal(isModuleFailureNote('The file is too large to describe (over 1 MB).'), false);
  assert.equal(isModuleFailureNote("Couldn't describe the logic: parse error"), false);
  assert.equal(isModuleFailureNote(undefined), false);
});

test('proxy hint: says what Node needs to use a proxy', () => {
  assert.match(proxyHint({ HTTPS_PROXY: 'http://proxy:3128' }), /NODE_USE_ENV_PROXY=1/);
  assert.equal(proxyHint({ HTTPS_PROXY: 'http://proxy:3128', NODE_USE_ENV_PROXY: '1' }), '');
  assert.match(proxyHint({}), /HTTPS_PROXY.*NODE_EXTRA_CA_CERTS/);
});

test('CI runner: a module that cannot be downloaded fails the run and the backfill, and files nothing', async () => {
  const r = repo();
  r.write('src/p/Fees.java', FEES(5));
  r.commit('one');
  r.write('src/p/Fees.java', FEES(3));
  r.commit('two');
  r.write('src/p/Fees.java', FEES(2));
  const sha = r.commit('three');
  const settings = resolveSettings({}, ['java'], DEFAULT_EXCLUDE);

  await assert.rejects(
    computeBundle({ root: r.dir, target: { kind: 'commit', rev: sha }, settings, source: offlineSource(), prThisVersion: '9.9.9' }),
    (e: Error) => e instanceof ModuleFailureError && /^Java logic unavailable: Couldn't download .* from github\.com \(fetch failed: getaddrinfo ENOTFOUND/.test(e.message) && /no bundle was made/.test(e.message),
  );

  const filed: unknown[] = [];
  fetchCalls = 0;
  const result = await backfill({
    root: r.dir,
    commits: [sha, `${sha}~1`],
    runner: { languages: ['java'] },
    source: offlineSource(),
    prThisVersion: '9.9.9',
    sign: (b) => b as never,
    file: async (b) => void filed.push(...b),
  });
  assert.equal(result.computed.length, 0);
  assert.equal(result.failed.length, 1, 'stops at the first commit instead of failing each the same way');
  assert.equal(filed.length, 0);
  assert.ok(fetchCalls >= 1);
});

test('CI loader: an "unavailable" entry caused by CI\'s module download is left for local fallback', async () => {
  const r = repo();
  r.write('src/p/Fees.java', FEES(5));
  r.write('src/p/Big.java', FEES(1));
  r.commit('one');
  r.write('src/p/Fees.java', FEES(6));
  r.write('src/p/Big.java', FEES(2));
  const sha = r.commit('two');
  const session = await commitSession(r.dir, sha, []);
  const bundle = {
    format: 'pr-this-ci/1',
    prThis: '1.8.2',
    logic: { release: '0.1.14', distiller: DISTILLER_VERSION, commitLogicSchema: 'commit-logic/2', modules: {} },
    target: { kind: 'commit', sha, parent: session.leftRef },
    settings: resolveSettings({}, ['java'], DEFAULT_EXCLUDE),
    files: [
      {
        path: 'src/p/Fees.java',
        status: 'modified',
        logicStatus: 'unavailable',
        logicNote: "Java logic unavailable: Couldn't download the LogicDistillery module (fetch failed). Check your network connection.",
        metricsStatus: 'unavailable',
        metricsNote: "Java metrics unavailable: Couldn't download the LogicDistillery module (fetch failed). Check your network connection.",
      },
      { path: 'src/p/Big.java', status: 'modified', logicStatus: 'unavailable', logicNote: 'The file is too large to describe (over 1 MB).' },
    ],
  } as unknown as CiBundle;

  const res = applyBundle(session, bundle);
  const fees = session.files.find((f) => f.path === 'src/p/Fees.java')!;
  assert.equal(fees.logicSource, undefined);
  assert.equal(fees.logicStatus, undefined);
  assert.equal(fees.metricsSource, undefined);
  assert.deepEqual(
    res.appliedLogic.map((f) => f.path),
    ['src/p/Big.java'],
    'a per-file result from CI still applies',
  );
});

test('Change Lens: a file LogicDistillery skips says why when its language is on', () => {
  const file = (p: Partial<DiffFile>): DiffFile => ({ path: 'src/A.java', status: 'modified', additions: 1, deletions: 0, binary: false, hunks: [], ...p }) as DiffFile;
  const java = new Set(['java'] as const);
  assert.equal(logicSkipReason(file({}), java), undefined, 'eligible');
  assert.match(logicSkipReason(file({ excluded: true, excludedReason: 'generated code' }), java)!, /excluded from analysis \(generated code\).*excludeFromAI/);
  assert.match(logicSkipReason(file({ path: 'deploy/kubeconfig.py' }), new Set(['python'] as const))!, /secrets file/);
  assert.match(logicSkipReason(file({ binary: true }), java)!, /binary/);
  assert.equal(logicSkipReason(file({ excluded: true }), new Set(['python'] as const)), undefined, 'language off: say nothing');
  assert.equal(logicSkipReason(file({ path: 'README.md', excluded: true }), java), undefined, 'not a language LogicDistillery reads');
  assert.match(logicSkipReason(file({ path: 'src/types.d.ts' }), new Set(['typescript'] as const))!, /declaration file/);

  const skipped = file({ excluded: true, logicNote: logicSkipReason(file({ excluded: true }), java) });
  assert.match(ldStatus([skipped], ['java']).text, /skipped every file it could read here\. 1 file in those languages was skipped: It is excluded/);
});
