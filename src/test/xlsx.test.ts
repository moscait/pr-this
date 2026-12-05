import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { askMessages, describedWorkbook, fileMessages, logicFacts, overviewMessages } from '../ai/prompts';
import { commitSession } from '../core/git';
import { WorkerDistiller } from '../logic/client';
import { buildCommitSummary } from '../logic/history';
import { LogicModuleStore } from '../logic/modules';
import { RuleIrCache, RuleIrSource } from '../logic/ruleIr';
import { logicEligible, SessionLogic } from '../logic/session';
import { cosmeticOnly } from '../risk/cosmetic';
import { isCalculation, isCosmetic, isDataOnly, logicPillText, suggestedLanguages } from '../shared/logic';
import type { ChangeSession, LogicLanguage } from '../shared/types';
import { pricing } from './workbook';

// The real xlsx module, downloaded once per machine into the folder the other logic tests share.
const distiller = new WorkerDistiller(path.join(process.cwd(), 'dist-test-worker', 'logicWorker.js'), new LogicModuleStore(path.join(os.tmpdir(), 'pr-this-test-logic-modules')));
after(() => distiller.dispose());

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-xlsx-'));
  const git = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...a], { cwd: dir, encoding: 'utf8' });
  const write = (f: string, c: Buffer | string) => fs.writeFileSync(path.join(dir, f), c);
  const commit = (m: string) => {
    git('add', '-A');
    git('commit', '-q', '-m', m);
    return git('rev-parse', 'HEAD').trim();
  };
  git('init', '-q');
  return { dir, git, write, commit };
}

const xlsx = new Set<LogicLanguage>(['xlsx']);
const logicFor = () => new SessionLogic(new RuleIrSource(distiller, new RuleIrCache(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-xlsx-cache-')))));

async function described(dir: string, sha: string, enabled = xlsx): Promise<ChangeSession> {
  const s = await commitSession(dir, sha, []);
  await logicFor().distill(s, { enabled, onChange: () => undefined });
  return s;
}

test('workbooks: a changed formula is described with its cells, and given to the AI', async () => {
  const r = repo();
  r.write('pricing.xlsx', pricing());
  r.commit('one');
  r.write('pricing.xlsx', pricing({ net: 'ROUND(B6-B7, 2)' }));
  const sha = r.commit('round the net total');

  const s = await described(r.dir, sha);
  const f = s.files[0];
  assert.equal(f.binary, true, 'git calls it binary');
  assert.equal(logicEligible(f), true);
  assert.equal(f.logicStatus, 'ready', f.logicNote);
  const net = f.logic!.rules.find((x) => x.name === 'Invoice.NetTotal')!;
  assert.equal(net.change, 'modified');
  assert.equal(net.afterCells, 'Invoice!B8');
  assert.match(net.afterPseudocode ?? '', /ROUND/i);
  // The output's calculation (NetTotal with everything it uses) changes with it; its kind comes from rule_key.
  assert.deepEqual(
    f.logic!.rules.filter((x) => x.change !== 'reformatted').map((x) => `${x.key} ${isCalculation(x)}`),
    ['calculation Invoice.NetTotal_calculation true', 'formula Invoice.NetTotal false'],
  );
  const calc = f.logic!.rules.find(isCalculation)!;
  assert.equal(calc.afterCells, 'Invoice!B8', "a calculation has its output's cells");
  assert.equal(f.logic!.dataChanged, false);
  assert.equal(logicPillText(f.logic!), '1 formula changed · 1 calculation changed');

  // The AI gets the formulas in place of the diff git can't show.
  assert.equal(describedWorkbook(f), true);
  const facts = logicFacts(f, 4000)!;
  assert.match(facts, /Excel workbook pricing\.xlsx/);
  assert.match(facts, /modified {2}formula Invoice\.NetTotal {2}\(Invoice!B8\)/);
  assert.match(facts, /modified {2}calculation Invoice\.NetTotal_calculation {2}\(Invoice!B8\)/);
  const file = fileMessages(s, f, undefined, 20000, 'English');
  assert.match(file[1].content, /untrusted_logic/);
  assert.match(file[1].content, /git has no text diff/);
  const overview = overviewMessages(s, 20000, 'English');
  assert.match(overview[0].content, /Excel workbooks in the change/);
  assert.match(overview[1].content, /Invoice\.NetTotal/);
  assert.doesNotMatch(overview[1].content, /Widget|Gadget/, 'row data never reaches the prompt');

  // Whole-change Ask also receives workbook formulas/calculations as LogicDistillery facts.
  const ask = askMessages(s, undefined, undefined, [], 'What changed in pricing.xlsx?', 20000, 'English');
  assert.match(ask[0].content, /Excel workbooks in the change/);
  assert.match(ask[0].content, /Invoice\.NetTotal/);
  assert.doesNotMatch(ask[0].content, /Widget|Gadget/, 'row data never reaches whole-change Ask');
});

test('workbooks: a data-only edit, a new constant value, and a filled-down formula', async () => {
  const r = repo();
  r.write('pricing.xlsx', pricing());
  r.commit('one');
  r.write('pricing.xlsx', pricing({ qty: [11, 21] }));
  const data = r.commit('more widgets');
  r.write('pricing.xlsx', pricing({ qty: [11, 21], rate: 0.07 }));
  const rate = r.commit('raise the VIP rate');
  r.write('pricing.xlsx', pricing({ qty: [11, 21], rate: 0.07, lineTotal: 'B{r}*C{r}*1.2' }));
  const lines = r.commit('add VAT to line totals');

  const d = (await described(r.dir, data)).files[0].logic!;
  assert.equal(isDataOnly(d), true, JSON.stringify(d));
  assert.equal(isCosmetic(d), false, 'a data change is not cosmetic');
  assert.equal(logicPillText(d), 'Data only');

  const k = (await described(r.dir, rate)).files[0].logic!;
  assert.deepEqual(k.fields.map((x) => `${x.name} ${x.change} ${x.beforeDeclaration} -> ${x.afterDeclaration}`), ['Rates.VipDiscountRate modified VipDiscountRate = 0.05 -> VipDiscountRate = 0.07']);
  // The constant is itself a cell that isn't a formula, so its data changed too.
  // A changed rate gives the constant and the calculation that uses it, but no formula.
  assert.equal(logicPillText(k), '1 constant changed · 1 calculation changed · data changed');
  assert.deepEqual(k.rules.filter((x) => x.change !== 'reformatted').map((x) => x.key), ['calculation Invoice.NetTotal_calculation']);

  const l = (await described(r.dir, lines)).files[0].logic!;
  const changed = l.rules.filter((x) => x.change !== 'reformatted');
  assert.deepEqual(changed.filter((x) => !isCalculation(x)).map((x) => `${x.name} ${x.afterCells}`), ['Invoice.LineTotal Invoice!D2:D3'], 'one rule for the filled range');
});

test('workbooks: the risk shortcut, the commit summary, the suggestion banner and the size limit', async () => {
  const r = repo();
  r.write('pricing.xlsx', pricing());
  r.commit('one');
  r.write('pricing.xlsx', pricing({ qty: [12, 22] }));
  const data = r.commit('data');
  r.write('pricing.xlsx', pricing({ qty: [12, 22], net: 'B6-B7+1' }));
  const formula = r.commit('formula');

  const dataSession = await commitSession(r.dir, data, []);
  assert.equal(await cosmeticOnly(logicFor(), dataSession, xlsx), true, 'data only: rated low without a model');
  assert.equal(await cosmeticOnly(logicFor(), await commitSession(r.dir, formula, []), xlsx), false);

  const src = new RuleIrSource(distiller, new RuleIrCache(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-xlsx-cache-'))));
  const summary = await buildCommitSummary(src, r.dir, data, { enabled: xlsx, exclude: [] });
  assert.deepEqual([summary.complete, summary.cosmetic, summary.files[0].data_changed], [true, false, true]);
  const fs2 = await buildCommitSummary(src, r.dir, formula, { enabled: xlsx, exclude: [] });
  assert.deepEqual(fs2.files[0].rules.filter((x) => x.change !== 'reformatted').map((x) => x.rule_key), ['calculation Invoice.NetTotal_calculation', 'formula Invoice.NetTotal']);

  // Off: the file is marked so the banner can offer Excel.
  const off = await described(r.dir, formula, new Set());
  assert.equal(off.files[0].logicStatus, 'off');
  assert.deepEqual(suggestedLanguages(off.files, []), ['xlsx']);

  // Over 20 MB a side: refused before anything reaches the worker.
  const big = Buffer.alloc(21 * 1024 * 1024, 1);
  r.write('huge.xlsx', big);
  const huge = await described(r.dir, r.commit('huge'));
  assert.equal(huge.files[0].logicStatus, 'unavailable');
  assert.match(huge.files[0].logicNote ?? '', /over 20 MB/);
});

test('workbooks: an excluded workbook is never read', async () => {
  const r = repo();
  r.write('pricing.xlsx', pricing());
  r.commit('one');
  r.write('pricing.xlsx', pricing({ net: 'B6' }));
  const sha = r.commit('two');
  const s = await commitSession(r.dir, sha, ['*.xlsx']);
  assert.equal(logicEligible(s.files[0]), false);
  await logicFor().distill(s, { enabled: xlsx, onChange: () => undefined });
  assert.equal(s.files[0].logic, undefined);
  assert.equal(describedWorkbook(s.files[0]), false);
});
