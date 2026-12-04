import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WorkerDistiller } from '../logic/client';
import { buildCommitLogic } from '../logic/history';
import { LogicModuleStore } from '../logic/modules';
import { RuleIrCache, RuleIrSource } from '../logic/ruleIr';
import { entryPseudocode, ruleAt, ruleHistory } from '../logic/ruleHistory';
import type { LogicLanguage } from '../shared/types';

const distiller = new WorkerDistiller(path.join(process.cwd(), 'dist-test-worker', 'logicWorker.js'), new LogicModuleStore(path.join(os.tmpdir(), 'pr-this-test-logic-modules')));
after(() => distiller.dispose());

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-rule-history-'));
  const git = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...a], { cwd: dir, encoding: 'utf8' });
  const write = (f: string, c: string) => fs.writeFileSync(path.join(dir, f), c);
  const commit = (m: string) => {
    git('add', '-A');
    git('commit', '-q', '-m', m);
    return git('rev-parse', 'HEAD').trim();
  };
  git('init', '-q');
  return { dir, git, write, commit };
}

const enabled = new Set<LogicLanguage>(['java', 'python']);
const setup = () => {
  const src = new RuleIrSource(distiller, new RuleIrCache(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-rule-history-cache-'))));
  const built: string[] = [];
  const summary = (root: string, sha: string) => {
    built.push(sha);
    return buildCommitLogic(src, root, sha, { enabled, exclude: [] });
  };
  return { src, summary, built };
};

const java = (fee: string, other = 'return 1;') => `class Fees {\n  ${fee}\n  int other() {\n    ${other}\n  }\n}\n`;

test('rule history: changes, a parameter-type change and the first commit, skipping reformats and other rules', async () => {
  const r = repo();
  const { src, summary } = setup();
  r.write('Fees.java', java('int fee(int d) { return d * 2; }'));
  r.commit('add fee');
  r.write('Fees.java', java('int fee(int d) { return d * 3; }'));
  r.commit('triple fee');
  r.write('Fees.java', java('int fee(int d) { return d * 3; }', 'return 2;'));
  r.commit('change other');
  r.write('Fees.java', java('long fee(long d) { return d * 3; }', 'return 2;'));
  r.commit('widen fee');
  r.write('Fees.java', java('long fee(long d) {  return d * 3;  }', 'return 2;'));
  r.commit('reformat');

  const ir = await src.get('java', 'x'.repeat(40), 'Fees.java', async () => fs.readFileSync(path.join(r.dir, 'Fees.java')));
  const at = await ruleAt(src, 'java', ir, 2);
  assert.ok(at, 'the cursor is in fee');
  assert.equal(at.name, 'Fees.fee');
  assert.equal(await ruleAt(src, 'java', ir, 1).then((x) => x?.name), undefined, 'the class line is in no rule');

  const h = await ruleHistory(r.dir, { rev: 'HEAD', path: 'Fees.java', ...at }, { summary });
  assert.deepEqual(h.entries.map((e) => `${e.commit.subject}: ${e.change}`), ['widen fee: modified', 'triple fee: modified', 'add fee: added']);
  assert.ok(h.entries[0].previousKey && h.entries[0].previousKey !== h.entries[0].key, 'the parameter change carries the old key');
  assert.deepEqual([h.complete, h.limited, h.looked, h.partial], [true, false, 5, 0]);

  const limited = await ruleHistory(r.dir, { rev: 'HEAD', path: 'Fees.java', ...at }, { summary, max: 2 });
  assert.deepEqual([limited.entries.length, limited.complete, limited.limited, limited.looked], [1, false, true, 2]);
  assert.equal(limited.oldest?.subject, 'widen fee');

  const p = await entryPseudocode(src, r.dir, h.entries[1], { enabled, exclude: [] });
  assert.match(p.before ?? '', /2/);
  assert.match(p.after ?? '', /3/);
});

test('rule history: follows a rule moved between files, and a renamed file', async () => {
  const r = repo();
  const { src, summary } = setup();
  r.write('billing.py', 'def total(a):\n    return a\n\n\ndef round_money(x):\n    return round(x, 2)\n');
  r.commit('add');
  r.write('billing.py', 'def total(a):\n    return a\n\n\ndef round_money(x):\n    return round(x, 3)\n');
  r.commit('more precision');
  r.write('billing.py', 'def total(a):\n    return a\n');
  r.write('money.py', 'def round_money(x):\n    return round(x, 3)\n');
  r.commit('move');
  r.git('mv', 'money.py', 'currency.py');
  r.commit('rename');
  r.write('currency.py', 'def round_money(x):\n    return round(x, 4)\n');
  r.commit('even more');

  const ir = await src.get('python', 'y'.repeat(40), 'currency.py', async () => fs.readFileSync(path.join(r.dir, 'currency.py')));
  const at = (await ruleAt(src, 'python', ir, 2))!;
  const h = await ruleHistory(r.dir, { rev: 'HEAD', path: 'currency.py', ...at }, { summary });
  assert.deepEqual(
    h.entries.map((e) => `${e.commit.subject}: ${e.change}${e.from ? ` ${e.from}->${e.path}` : ''}`),
    ['even more: modified', 'move: moved billing.py->money.py', 'more precision: modified', 'add: added'],
  );
  assert.equal(h.complete, true);

  const moved = await entryPseudocode(src, r.dir, h.entries[1], { enabled, exclude: [] });
  assert.ok(moved.before && moved.after, JSON.stringify(moved));
});
