import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { logicFacts } from '../ai/prompts';
import { isValidFileLogic } from '../ci/load';
import { commitSession, workingSession } from '../core/git';
import { WorkerDistiller } from '../logic/client';
import { LogicModuleStore } from '../logic/modules';
import { RuleIrCache, RuleIrSource } from '../logic/ruleIr';
import { SessionLogic } from '../logic/session';
import { extractSheetRefs, extractWorkbookFormulas, matchWorkbookPaths } from '../logic/sheetLinks';
import { buildFactIndex, checkReference, measureChange } from '../shared/grounding';
import { isCalculation } from '../shared/logic';
import type { ChangeSession, LogicLanguage } from '../shared/types';
import { pricing } from './workbook';

const distiller = new WorkerDistiller(
  path.join(process.cwd(), 'dist-test-worker', 'logicWorker.js'),
  new LogicModuleStore(path.join(os.tmpdir(), 'pr-this-test-logic-modules')),
);
after(() => distiller.dispose());

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-sheet-links-'));
  const git = (...a: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...a],
      { cwd: dir, encoding: 'utf8' },
    );
  const write = (f: string, c: Buffer | string) => {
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

const logicFor = () => new SessionLogic(new RuleIrSource(distiller, new RuleIrCache(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-sl-cache-')))));

async function runWithCallers(session: ChangeSession, enabled: LogicLanguage[], exclude: string[] = []): Promise<ChangeSession> {
  await logicFor().distill(session, {
    enabled: new Set(enabled),
    callers: { exclude },
    onChange: () => undefined,
  });
  return session;
}

const PY_EXPORT = `import openpyxl

def export_invoice(rate: float) -> float:
    wb = openpyxl.load_workbook("models/pricing.xlsx")
    ws = wb["Invoice"]
    ws["B8"].value = rate
    total = ws["B8"].value
    return total
`;

const CS_EXPORT = `using ClosedXML.Excel;

public class Exporter {
    public double ReadTotal() {
        var wb = new XLWorkbook("pricing.xlsx");
        var ws = wb.Worksheet("Invoice");
        var v = ws.Cell("B8").Value;
        return (double)v;
    }
}
`;

const TS_EXPORT = `import ExcelJS from 'exceljs';

export async function writeTotal(n: number) {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.readFile('pricing.xlsx');
    const ws = wb.getWorksheet('Invoice');
    ws.getCell('B8').value = n;
}
`;

test('sheetLinks helpers: matchWorkbookPaths resolves exact suffix, basename, and unnamed fallbacks', () => {
  const workbooks = ['models/pricing.xlsx', 'other/rates.xlsx', 'nested/Pricing.xlsx'];
  assert.deepEqual(matchWorkbookPaths(workbooks, ['models/pricing.xlsx']), ['models/pricing.xlsx']);
  assert.deepEqual(matchWorkbookPaths(workbooks, ['pricing.xlsx']), ['models/pricing.xlsx', 'nested/Pricing.xlsx']);
  assert.deepEqual(matchWorkbookPaths(workbooks, [undefined]), workbooks);
  assert.deepEqual(extractSheetRefs('not json'), []);
  assert.equal(extractWorkbookFormulas('not json').size, 0);
});

test('Excel step 2: changed workbook formula lists code rules reading/writing its cells across languages', async () => {
  const r = repo();
  r.write('models/pricing.xlsx', pricing());
  r.write('src/export.py', PY_EXPORT);
  r.write('src/Exporter.cs', CS_EXPORT);
  r.write('src/export.ts', TS_EXPORT);
  r.write('secret/ignore.py', PY_EXPORT);
  r.commit('initial');

  r.write('models/pricing.xlsx', pricing({ net: 'ROUND(B6-B7, 2)' }));
  const sha = r.commit('round net total');

  const s = await runWithCallers(await commitSession(r.dir, sha, []), ['xlsx', 'python', 'csharp', 'typescript'], ['secret/**']);
  const wb = s.files.find((f) => f.path === 'models/pricing.xlsx')!;
  assert.equal(wb.logicStatus, 'ready');

  const net = wb.logic!.rules.find((x) => x.name === 'Invoice.NetTotal')!;
  assert.ok(net.callers, 'formula should have code cell-access callers');
  assert.equal(net.callers!.target, 'pricing.xlsx');
  assert.equal(net.callers!.searched, 3);
  assert.equal(net.callers!.mentioned, 3);

  const entries = net.callers!.callers.map((c) => `${c.path}:${c.line}:${c.name}:${c.access}`).sort();
  assert.deepEqual(entries, [
    'src/Exporter.cs:7:Exporter.ReadTotal:read',
    'src/export.py:6:export_invoice:write',
    'src/export.py:7:export_invoice:read',
    'src/export.ts:7:writeTotal:write',
  ]);

  // Calculation summary does not get a misleading empty callers row.
  const calc = wb.logic!.rules.find(isCalculation)!;
  assert.equal(calc.callers, undefined);

  // Prompt and CI bundle validation preserve the new fields.
  const facts = logicFacts(wb, 4000)!;
  assert.match(facts, /cells read\/written by:.*export_invoice \(src\/export\.py:6, writes\)/);
  assert.match(facts, /in 3 files that mention pricing\.xlsx/);
  assert.equal(isValidFileLogic(wb.logic), true);
});

test('Excel step 2: changed code rule reading/writing a cell links to its workbook formula, prompt, and grounding', async () => {
  const r = repo();
  r.write('models/pricing.xlsx', pricing());
  r.write(
    'src/export.py',
    `import openpyxl

def export_invoice(rate: float) -> float:
    wb = openpyxl.load_workbook("models/pricing.xlsx")
    ws = wb["Invoice"]
    return float(ws["B8"].value)
`,
  );
  r.commit('initial');

  // Modify export.py to both write and read Invoice!B8 (unchanged workbook).
  r.write('src/export.py', PY_EXPORT);
  const sha = r.commit('write and read B8');

  const s = await runWithCallers(await commitSession(r.dir, sha, []), ['xlsx', 'python']);
  const py = s.files.find((f) => f.path === 'src/export.py')!;
  assert.equal(py.logicStatus, 'ready');
  const rule = py.logic!.rules.find((x) => x.name === 'export_invoice')!;
  assert.ok(rule.sheetRefs?.length, 'code rule should link to workbook formulas');
  assert.deepEqual(
    rule.sheetRefs!.map((x) => ({
      workbook: x.workbook,
      formula: x.formula,
      cell: x.cell,
      access: x.access,
      line: x.line,
      summary: x.summary,
    })),
    [
      {
        workbook: 'models/pricing.xlsx',
        formula: 'Invoice.NetTotal',
        cell: 'Invoice!B8',
        access: 'write',
        line: 6,
        summary: 'Subtotal - Discount',
      },
      {
        workbook: 'models/pricing.xlsx',
        formula: 'Invoice.NetTotal',
        cell: 'Invoice!B8',
        access: 'read',
        line: 7,
        summary: 'Subtotal - Discount',
      },
    ],
  );

  // Prompt carries the linked workbook formula and expression.
  const facts = logicFacts(py, 4000)!;
  assert.match(facts, /workbook cells: writes Invoice!B8 -> models\/pricing\.xlsx Invoice\.NetTotal \(= Subtotal - Discount\) \(L6\)/);
  assert.match(facts, /reads Invoice!B8 -> models\/pricing\.xlsx Invoice\.NetTotal \(= Subtotal - Discount\) \(L7\)/);

  // Determinism index grounding confirms AI references to the linked formula and cell.
  const ix = buildFactIndex(s);
  const fCheck = checkReference('Invoice.NetTotal', ix);
  assert.equal(fCheck.status, 'confirmed');
  assert.match(fCheck.fact ?? '', /models\/pricing\.xlsx/);
  const cCheck = checkReference('Invoice!B8', ix);
  assert.equal(cCheck.status, 'confirmed');

  // Whole-change determinism index counts sheetRefs as deterministic logic facts.
  const share = measureChange({ session: s });
  assert.ok((share.bySource.logic ?? 0) > 0);

  // CI bundle validation accepts valid sheetRefs and rejects malformed entries.
  assert.equal(isValidFileLogic(py.logic), true);
  const bad = structuredClone(py.logic!);
  (bad.rules[0].sheetRefs![0] as unknown as Record<string, unknown>).access = 'delete';
  assert.equal(isValidFileLogic(bad), false);
});

test('Excel step 2: working tree links untracked workbooks and respects exclusions', async () => {
  const r = repo();
  r.write('src/export.py', 'def export_invoice(rate: float) -> float:\n    return rate\n');
  r.commit('initial');

  // Edit export.py and add an untracked workbook in the working tree.
  r.write('models/pricing.xlsx', pricing());
  r.write('src/export.py', PY_EXPORT);

  const s = await runWithCallers(await workingSession(r.dir, []), ['xlsx', 'python']);
  const py = s.files.find((f) => f.path === 'src/export.py')!;
  assert.equal(py.logic!.rules[0].sheetRefs?.length, 2);

  // Excluded workbook is never read or linked.
  const sExcluded = await runWithCallers(await workingSession(r.dir, ['models/**']), ['xlsx', 'python'], ['models/**']);
  const pyExcluded = sExcluded.files.find((f) => f.path === 'src/export.py')!;
  assert.equal(pyExcluded.logic!.rules[0].sheetRefs, undefined);
});
