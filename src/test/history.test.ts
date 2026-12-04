import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { BackgroundQueue } from '../ai/prewarm';
import { hasCommitFilter, hasLogicFilter, hasScanFilter } from '../core/git';
import { WorkerDistiller } from '../logic/client';
import { buildCommitLogic, logicChanges, skippedPath, LogicIndex, logicMatches, logicScope, ruleMatcher, type CommitLogic } from '../logic/history';
import { LogicScanner } from '../logic/historyScan';
import { COMMIT_LOGIC_SCHEMA, LogicModuleStore } from '../logic/modules';
import { RuleIrCache, RuleIrSource } from '../logic/ruleIr';
import type { LogicLanguage } from '../shared/types';

// The real modules, downloaded once per machine into the folder the other logic tests share.
const distiller = new WorkerDistiller(path.join(process.cwd(), 'dist-test-worker', 'logicWorker.js'), new LogicModuleStore(path.join(os.tmpdir(), 'pr-this-test-logic-modules')));
after(() => distiller.dispose());

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-history-'));
  const git = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...a], { cwd: dir, encoding: 'utf8' });
  const write = (f: string, c: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  };
  const commit = (m: string) => {
    git('add', '-A');
    git('commit', '-q', '--allow-empty', '-m', m);
    return git('rev-parse', 'HEAD').trim();
  };
  git('init', '-q');
  return { dir, git, write, commit };
}

const source = () => new RuleIrSource(distiller, new RuleIrCache(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-history-cache-'))));
const on = (...l: LogicLanguage[]) => new Set<LogicLanguage>(l);

const BILLING = `def late_fee(days):
    return 10 if days > 5 else 0


def round_money(x):
    return round(x, 2)


def total(a, b):
    return a + b
`;

test('commit logic: a changed rule, a reformat, a move, and the root commit', async () => {
  const r = repo();
  const src = source();
  r.write('billing.py', BILLING);
  const root = r.commit('one');

  r.write('billing.py', BILLING.replace('return a + b', 'return a + b + late_fee(a)'));
  const changed = r.commit('logic');

  r.write('billing.py', BILLING.replace('return a + b', 'return a + b + late_fee(a)').replace('return round(x, 2)', 'return round(x,  2)  # cents'));
  const reformat = r.commit('reformat');

  const now = fs.readFileSync(path.join(r.dir, 'billing.py'), 'utf8');
  r.write('billing.py', now.replace('def round_money(x):\n    return round(x,  2)  # cents\n\n\n', ''));
  r.write('money.py', 'def round_money(x):\n    return round(x,  2)  # cents\n');
  const moved = r.commit('move');

  const opts = { enabled: on('python'), exclude: [] };
  const first = await buildCommitLogic(src, r.dir, root, opts);
  assert.equal(first.schema, COMMIT_LOGIC_SCHEMA);
  assert.equal(first.complete, true);
  assert.deepEqual(first.files[0].rules.map((x) => `${x.qualified_name}:${x.change}`).sort(), ['late_fee:added', 'round_money:added', 'total:added']);

  const logic = await buildCommitLogic(src, r.dir, changed, opts);
  assert.equal(logic.cosmetic, false);
  assert.deepEqual(logicChanges(logic), [{ name: 'total', change: 'modified' }]);
  assert.equal(logic.distiller_version, distiller.distillerVersion);

  const cosmetic = await buildCommitLogic(src, r.dir, reformat, opts);
  assert.equal(cosmetic.cosmetic, true, JSON.stringify(cosmetic));
  assert.deepEqual(logicChanges(cosmetic), []);

  const move = await buildCommitLogic(src, r.dir, moved, opts);
  assert.deepEqual(
    move.moved.map((m) => `${m.qualified_name} ${m.from}->${m.to} ${m.change}`),
    ['round_money billing.py->money.py unchanged'],
  );
  assert.deepEqual(logicChanges(move), [], 'a pure move is not a logic change');
});

test('commit logic: a parameter-type change keeps the rule key it had (commit-logic/2)', async () => {
  const r = repo();
  r.write('Fees.java', 'class Fees {\n  int fee(int days) {\n    return days * 2;\n  }\n}\n');
  r.commit('one');
  r.write('Fees.java', 'class Fees {\n  long fee(long days) {\n    return days * 2;\n  }\n}\n');
  const sha = r.commit('two');
  const s = await buildCommitLogic(source(), r.dir, sha, { enabled: on('java'), exclude: [] });
  const [rule] = s.files[0].rules;
  assert.equal(rule.change, 'modified', JSON.stringify(s));
  assert.notEqual(rule.previous_rule_key, undefined);
  assert.notEqual(rule.previous_rule_key, rule.rule_key);
  assert.match(rule.previous_rule_key!, /int/);
  assert.match(rule.rule_key, /long/);
});

test('commit logic: files it cannot describe make the summary incomplete', async () => {
  const r = repo();
  const src = source();
  r.write('a.py', 'def f(x):\n    return x\n');
  r.write('B.java', 'class B { int g() { return 1; } }\n');
  r.write('secret/c.py', 'def h(x):\n    return x\n');
  r.write('README.md', 'hi\n');
  r.commit('one');
  r.write('a.py', 'def f(x):\n    return x + 1\n');
  r.write('B.java', 'class B { int g() { return 2; } }\n');
  r.write('secret/c.py', 'def h(x):\n    return x + 2\n');
  r.write('README.md', 'hello\n');
  fs.symlinkSync('a.py', path.join(r.dir, 'link.py'));
  const sha = r.commit('two');

  const s = await buildCommitLogic(src, r.dir, sha, { enabled: on('python'), exclude: ['secret/**'] });
  assert.equal(s.complete, false);
  assert.equal(s.cosmetic, false);
  // B.java (language off), secret/c.py (excluded), README.md (no language), link.py (a symlink).
  assert.equal(s.undescribed, 4);
  assert.deepEqual(s.files.map((f) => f.path), ['a.py']);

  const capped = await buildCommitLogic(src, r.dir, sha, { enabled: on('python', 'java'), exclude: [], maxFiles: 3 });
  assert.deepEqual([capped.complete, capped.files.length, capped.undescribed], [false, 0, 5], 'over the cap: nothing distilled');
});

test('commit logic: a merge is compared with its first parent', async () => {
  const r = repo();
  const src = source();
  r.write('a.py', 'def f(x):\n    return x\n');
  r.commit('one');
  r.git('checkout', '-q', '-b', 'side');
  r.write('b.py', 'def g(x):\n    return x * 2\n');
  r.commit('side');
  r.git('checkout', '-q', 'main');
  r.write('a.py', 'def f(x):\n    return x\n\n\ndef k():\n    return 3\n');
  r.commit('main');
  r.git('-c', 'user.name=T', '-c', 'user.email=t@example.com', 'merge', '-q', '--no-ff', '-m', 'merge', 'side');
  const merge = r.git('rev-parse', 'HEAD').trim();
  const s = await buildCommitLogic(src, r.dir, merge, { enabled: on('python'), exclude: [] });
  assert.deepEqual(logicChanges(s), [{ name: 'g', change: 'added' }]);
});

const summary = (over: Partial<CommitLogic> = {}): CommitLogic => ({
  schema: COMMIT_LOGIC_SCHEMA,
  distiller_version: '1.7.0',
  files: [
    {
      path: 'src/Fees.java',
      language: 'java',
      rules: [
        { rule_key: 'method Fees.lateFee(int)', qualified_name: 'Fees.lateFee', change: 'modified' },
        { rule_key: 'method Fees.format(int)', qualified_name: 'Fees.format', change: 'reformatted' },
      ],
      fields: [{ qualified_name: 'Fees.GRACE_DAYS', change: 'modified' }],
      outside_rules: 0,
    },
  ],
  moved: [{ rule_key: 'method Money.round(double)', qualified_name: 'Money.round', from: 'a', to: 'b', change: 'modified' }],
  cosmetic: false,
  complete: true,
  undescribed: 0,
  ...over,
});

test('commit logic: directories LogicDistillery skips are undescribed', async () => {
  assert.equal(skippedPath('src/build.py'), false, 'a file name is not a directory');
  assert.equal(skippedPath('src/build/x.py'), true);
  assert.equal(skippedPath('node_modules/a/b.js'), true);
  assert.equal(skippedPath('src/Build/x.py'), false, 'case-sensitive');
  assert.equal(skippedPath('docs/LOGIC.distilled.md'), true);

  const r = repo();
  r.write('src/a.py', 'def f(x):\n    return x\n');
  r.write('dist/b.py', 'def g(x):\n    return x\n');
  const sha = r.commit('one');
  const s = await buildCommitLogic(source(), r.dir, sha, { enabled: on('python'), exclude: [] });
  assert.deepEqual([s.files.map((f) => f.path), s.undescribed, s.complete], [['src/a.py'], 1, false]);
});

test('logic filter: rule patterns', () => {
  assert.equal(ruleMatcher('*Fee*')('Fees.lateFee'), true);
  assert.equal(ruleMatcher('fees.latefee')('Fees.lateFee'), true, 'substring, case-insensitive');
  assert.equal(ruleMatcher('Fees.late?ee')('Fees.lateFee'), true);
  assert.equal(ruleMatcher('Fee')('Fees.lateFee'), true);
  assert.equal(ruleMatcher('Fees.l*')('Billing.Fees.lateFee'), false, 'a glob matches the whole name');
  assert.equal(ruleMatcher('a.b(c)')('a.b(c)'), true, 'regex characters are literal');

  const s = summary();
  assert.equal(logicMatches(s, { rule: 'lateFee' }), true);
  assert.equal(logicMatches(s, { rule: 'format' }), false, 'a reformat is not a logic change');
  assert.equal(logicMatches(s, { rule: 'GRACE' }), true, 'changed fields count');
  assert.equal(logicMatches(s, { rule: 'Money.round' }), true, 'a move with a changed body counts');
  assert.equal(logicMatches(summary({ moved: [{ ...s.moved[0], change: 'unchanged' }] }), { rule: 'Money.round' }), false, 'a pure move does not');
});

test('logic filter: hide cosmetic-only commits, never an incomplete one', () => {
  assert.equal(logicMatches(summary({ cosmetic: true }), { hideCosmetic: true }), false);
  assert.equal(logicMatches(summary(), { hideCosmetic: true }), true);
  assert.equal(logicMatches(summary({ cosmetic: true, complete: false }), { hideCosmetic: true }), true);
  assert.equal(hasLogicFilter({ hideCosmetic: true }), true);
  assert.equal(hasLogicFilter({ rule: '  ' }), false);
  assert.equal(hasScanFilter({ rule: 'x' }), true);
  assert.equal(hasCommitFilter({ rule: 'x' }), true);
});

test('logic index: kept per distiller version and settings, persisted', async () => {
  const file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-logic-index-')), 'index.json');
  const scope = logicScope(on('python', 'java'), ['b', 'a']);
  assert.equal(scope, logicScope(on('java', 'python'), ['a', 'b']), 'order does not matter');
  const index = new LogicIndex(file, 3, 1);
  await index.load();
  index.record('/r', 'a', '1.7.0', scope, summary());
  assert.ok(index.get('/r', 'a', '1.7.0', scope));
  assert.equal(index.get('/r', 'a', '1.8.0', scope), undefined, 'another distiller version');
  assert.equal(index.get('/r', 'a', '1.7.0', logicScope(on('python'), [])), undefined, 'other settings');
  index.record('/r', 'old', '1.7.0', scope, summary({ schema: 'commit-logic/0' }));
  assert.equal(index.get('/r', 'old', '1.7.0', scope), undefined, 'another schema, same distiller version');
  index.record('/r', 'b', '1.7.0', scope, summary());
  index.record('/r', 'c', '1.7.0', scope, summary());
  assert.equal(index.get('/r', 'a', '1.7.0', scope), undefined, 'the oldest is dropped');
  await index.flush();
  const again = new LogicIndex(file);
  await again.load();
  assert.equal(again.size, 2);
  assert.deepEqual(again.get('/r', 'c', '1.7.0', scope), summary());
  await again.clear();
  assert.equal(fs.existsSync(file), false);
});

test('logic scanner: summarizes the window once, records failures, and resets', async () => {
  const queue = new BackgroundQueue();
  const built = new Map<string, CommitLogic>();
  const calls: string[] = [];
  let fail = true;
  const scanner = new LogicScanner({
    queue,
    get: (_root, sha) => built.get(sha),
    build: async (_root, sha) => {
      calls.push(sha);
      if (sha === 'bad' && fail) throw new Error('module unavailable\nmore');
      built.set(sha, summary());
    },
    onChange: () => undefined,
  });
  built.set('known', summary());
  scanner.sync('/r', [{ sha: 'a' }, { sha: 'known' }, { sha: 'bad' }]);
  assert.equal(scanner.progress().scanning, true);
  await scanner.idle();
  assert.deepEqual(calls, ['a', 'bad']);
  assert.deepEqual(scanner.progress(), { total: 3, done: 2, queued: 0, failed: 1, scanning: false });
  assert.deepEqual(scanner.state('bad'), { kind: 'failed', message: 'module unavailable' });

  scanner.sync('/r', [{ sha: 'a' }, { sha: 'known' }, { sha: 'bad' }]);
  await scanner.idle();
  assert.deepEqual(calls, ['a', 'bad'], 'the same window queues nothing new');

  fail = false;
  scanner.reset();
  await scanner.idle();
  assert.deepEqual(calls, ['a', 'bad', 'bad']);
  assert.equal(scanner.progress().done, 3);
  scanner.stop();
  assert.equal(scanner.active, false);
  queue.dispose();
});
