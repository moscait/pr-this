import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WorkerDistiller } from '../logic/client';
import { buildCommitLogic, buildCommitSummary } from '../logic/history';
import { ruleHistory } from '../logic/ruleHistory';
import { LogicModuleStore } from '../logic/modules';
import type { LdCommitLogic } from '../logic/protocol';
import { RuleIrCache, RuleIrSource } from '../logic/ruleIr';
import type { LogicLanguage } from '../shared/types';

// The shared test repository (scripts/commit-logic-fixture.sh), summarized with the real modules. Set
// PR_THIS_SUMMARIES_OUT to a file to write every summary there, for comparing with LogicDistillery's CLI.
const distiller = new WorkerDistiller(path.join(process.cwd(), 'dist-test-worker', 'logicWorker.js'), new LogicModuleStore(path.join(os.tmpdir(), 'pr-this-test-logic-modules')));
after(() => distiller.dispose());

test('shared test repository: every commit summarized as the contract says', async () => {
  const dir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-fixture-')), 'repo');
  execFileSync('sh', [path.join(process.cwd(), 'scripts', 'commit-logic-fixture.sh'), dir]);
  const log = execFileSync('git', ['log', '--first-parent', '--reverse', '--format=%H %s'], { cwd: dir, encoding: 'utf8' }).trim().split('\n');
  const src = new RuleIrSource(distiller, new RuleIrCache(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-fixture-cache-'))));
  const enabled = new Set<LogicLanguage>(['java', 'python', 'tsql', 'postgresql', 'mysql']);
  const bySubject = new Map<string, LdCommitLogic>();
  const out: Record<string, LdCommitLogic> = {};
  for (const line of log) {
    const sha = line.slice(0, 40);
    const s = await buildCommitSummary(src, dir, sha, { enabled, exclude: [] });
    bySubject.set(line.slice(41).split(':')[0], s);
    out[sha] = s;
  }
  if (process.env.PR_THIS_SUMMARIES_OUT) fs.writeFileSync(process.env.PR_THIS_SUMMARIES_OUT, JSON.stringify(out, null, 2) + '\n');
  /** What changed in logic, as `key:change`, plus moves; `cosmetic`/`complete` and the undescribed paths. */
  const brief = (subject: string) => {
    const x = bySubject.get(subject)!;
    assert.ok(x, subject);
    return {
      changes: x.files.flatMap((f) => [
        ...f.rules.filter((r) => r.change !== 'reformatted').map((r) => `${r.rule_key}:${r.change}${r.previous_rule_key ? ` (was ${r.previous_rule_key})` : ''}`),
        ...(f.fields ?? []).filter((r) => r.change !== 'reformatted').map((r) => `${r.qualified_name}:${r.change}`),
      ]),
      moved: x.moved.map((m) => `${m.rule_key} ${m.from} -> ${m.to} ${m.change}`),
      cosmetic: x.cosmetic,
      complete: x.complete,
      undescribed: x.undescribed,
    };
  };
  const none = { moved: [], cosmetic: false, complete: true, undescribed: [] };
  assert.deepEqual(brief('root'), {
    ...none,
    changes: ['method Fees.fee(int):added', 'method Fees.lateFee(int):added', 'Fees.GRACE_DAYS:added', 'function round_money(_):added', 'function tax(_):added', 'function total(_, _):added'],
    complete: false,
    undescribed: ['README.md'],
  });
  assert.deepEqual(brief('modified rule'), { ...none, changes: ['method Fees.lateFee(int):modified'] });
  assert.deepEqual(brief('reformat only'), { ...none, changes: [], cosmetic: true });
  assert.deepEqual(brief('move unchanged'), { ...none, changes: [], moved: ['function round_money(_) src/billing.py -> src/money.py unchanged'], cosmetic: true });
  assert.deepEqual(brief('move modified'), { ...none, changes: [], moved: ['function tax(_) src/billing.py -> src/money.py modified'] });
  assert.deepEqual(brief('overload inserted above'), { ...none, changes: ['method Fees.lateFee(int, boolean):added'] }, 'the existing overload is untouched');
  assert.deepEqual(brief('field initializer changed'), { ...none, changes: ['Fees.GRACE_DAYS:modified'] });
  assert.deepEqual(brief('parameter type changed'), { ...none, changes: ['method Fees.fee(long):modified (was method Fees.fee(int))'] });
  assert.deepEqual(brief('undescribed file'), { ...none, changes: ['function tax(_):modified'], complete: false, undescribed: ['README.md'] });
  assert.deepEqual(brief('rename'), { ...none, changes: [], cosmetic: true });
  assert.equal(bySubject.get('rename')!.files[0].old_path, 'src/money.py');
  assert.deepEqual(brief('main'), { ...none, changes: ['function count(_):added'] });
  assert.deepEqual(brief('merge'), { ...none, changes: ['function round_money(_):modified'] }, 'compared with the first parent');

  // SQL dialects: each file's from the commit's own blobs, by the rule agreed with LogicDistillery.
  const languages = (subject: string) => bySubject.get(subject)!.files.map((f) => `${f.path} ${f.language}`);
  assert.deepEqual(languages('sql decided'), ['db/001_init.sql postgresql', 'db/orders.sql postgresql', 'db/orders_copy.sql postgresql', 'db/shop.sql mysql']);
  assert.deepEqual(languages('sql changed dialect'), ['db/orders.sql mysql'], 'the after side decides');
  assert.deepEqual(languages('sql undecided'), ['db/002.sql tsql'], 'nothing decided: T-SQL');

  // Rule history over the same repository.
  const summary = (root: string, sha: string) => buildCommitLogic(src, root, sha, { enabled, exclude: [] });
  const history = async (path: string, key: string, name: string) =>
    (await ruleHistory(dir, { rev: 'HEAD', path, key, name }, { summary })).entries.map((e) => `${e.commit.subject.split(':')[0]}: ${e.change}`);
  assert.deepEqual(await history('src/Fees.java', 'method Fees.fee(long)', 'Fees.fee'), ['parameter type changed: modified', 'root: added']);
  assert.deepEqual(await history('src/Fees.java', 'method Fees.lateFee(int)', 'Fees.lateFee'), ['modified rule: modified', 'root: added'], 'an overload inserted above is not a change');
  assert.deepEqual(
    await history('src/currency.py', 'function tax(_)', 'tax'),
    ['undescribed file: modified', 'move modified: moved and modified', 'root: added'],
    'through a rename and a move',
  );
  assert.deepEqual(
    await history('src/currency.py', 'function round_money(_)', 'round_money'),
    ['on a branch: modified', 'move unchanged: moved', 'root: added'],
    'the branch commit, not the merge',
  );
});
