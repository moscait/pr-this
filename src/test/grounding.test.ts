import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFactIndex, checkReference, measureChange, parseCell } from '../shared/grounding';
import type { DiffFile, FileDetail, FileLogic, Overview } from '../shared/types';

const file = (path: string, logic?: FileLogic, extra: Partial<DiffFile> = {}): DiffFile => ({
  path,
  status: 'modified',
  additions: 3,
  deletions: 1,
  binary: false,
  hunks: [],
  logic,
  ...extra,
});

const book: FileLogic = {
  language: 'xlsx',
  distiller: '1.8.0',
  outsideRules: [],
  rules: [
    {
      name: 'Invoice.LineTotal',
      change: 'modified',
      afterCells: 'Invoice!D2:D3',
    },
    { name: 'Invoice.NetTotal', change: 'modified', afterCells: 'Invoice!B8' },
    { name: 'Invoice.Subtotal', change: 'added', afterCells: 'Invoice!B6' },
  ],
  fields: [
    {
      name: 'Rates.VipDiscountRate',
      change: 'modified',
      beforeDeclaration: 'VipDiscountRate = 0.05',
      afterDeclaration: 'VipDiscountRate = 0.07',
    },
  ],
};
const java: FileLogic = {
  language: 'java',
  distiller: '1.8.0',
  outsideRules: [],
  fields: [],
  rules: [
    {
      name: 'Fees.lateFee',
      change: 'modified',
      after: { start: 3, end: 5 },
      callers: {
        side: 'after',
        searched: 2,
        mentioned: 2,
        callers: [{ name: 'Invoice.close', path: 'src/p/Invoice.java', line: 6 }],
      },
    },
  ],
};
const ix = buildFactIndex({
  files: [file('pricing.xlsx', book, { binary: true }), file('src/p/Fees.java', java), file('src/p/util/Dates.java')],
});
const status = (s: string) => checkReference(s, ix).status;

test('grounding: files, rules, fields, callers and cells of the change are confirmed', () => {
  for (const s of [
    'pricing.xlsx',
    'src/p/Fees.java',
    './src/p/Fees.java',
    'Fees.java',
    'Fees.lateFee',
    'lateFee()',
    'Fees.lateFee(days)',
    'Invoice.close',
    'NetTotal',
    'VipDiscountRate',
    'Rates.VipDiscountRate',
    'Invoice!B8',
    'B8',
    'D2:D3',
    'D3',
    'Invoice!D2',
    'Invoice',
  ]) {
    assert.equal(status(s), 'confirmed', s);
  }
  assert.match(checkReference('NetTotal', ix).fact!, /Formula Invoice\.NetTotal \(modified\) in pricing\.xlsx, Invoice!B8, from LogicDistillery \(Excel\)/);
  assert.match(checkReference('VipDiscountRate', ix).fact!, /Constant Rates\.VipDiscountRate \(modified\) in pricing\.xlsx: VipDiscountRate = 0\.07/);
  assert.match(checkReference('Fees.lateFee', ix).fact!, /Rule Fees\.lateFee \(modified\) in src\/p\/Fees\.java, lines 3–5/);
  assert.match(checkReference('src/p/Fees.java', ix).fact!, /File in this change \(modified, \+3 −1\)/);
});

test('grounding: only clear near misses are contradicted; everything else is unchecked', () => {
  // A file the change has in another folder; a name the change has under another known qualifier.
  assert.deepEqual(checkReference('src/q/Fees.java', ix), {
    status: 'contradicted',
    fact: 'Not a file in this change. The change has src/p/Fees.java.',
  });
  assert.equal(status('Rates.NetTotal'), 'contradicted');
  assert.match(checkReference('Rates.NetTotal', ix).fact!, /The change has Invoice\.NetTotal/);
  // Not contradictions: an unknown qualifier, `this.`, other code, values, cells no formula covers, unknown files.
  for (const s of ['this.lateFee', 'Billing.lateFee', 'Math.round', '0.05', 'B9', 'Invoice!C9', 'README.md', 'src/other/Thing.java', 'ROUND', 'x > 5', '']) {
    assert.equal(status(s), 'unchecked', s);
  }
});

test('grounding: cell references parse with sheets, quotes and absolute markers', () => {
  assert.deepEqual(parseCell("'My Sheet'!$D$2:$D$201"), {
    sheet: 'My Sheet',
    range: { c1: 4, r1: 2, c2: 4, r2: 201 },
  });
  assert.deepEqual(parseCell('AA10'), {
    sheet: undefined,
    range: { c1: 27, r1: 10, c2: 27, r2: 10 },
  });
  assert.equal(parseCell('B'), undefined);
  assert.equal(parseCell('Invoice.NetTotal'), undefined);
});

test('whole-change determinism index: counts changed diff lines, exact facts, overview, file details and Ask answers', () => {
  const f: DiffFile = {
    path: 'src/p/Fees.java',
    status: 'modified',
    additions: 1,
    deletions: 1,
    binary: false,
    hunks: [
      {
        index: 1,
        header: '@@ -1,3 +1,3 @@',
        oldStart: 1,
        oldLines: 3,
        newStart: 1,
        newLines: 3,
        lines: [
          { kind: 'ctx', text: 'context line that must not inflate diff exact chars' },
          { kind: 'del', text: 'return days > 5 ? 10 : 0;' },
          { kind: 'add', text: 'return days > 7 ? 10 : 0;' },
        ],
      },
    ],
    diagnosticsStatus: 'ready',
    diagnostics: [{ line: 2, message: 'Magic number 7', severity: 'warning', source: 'checkstyle' }],
    metricsStatus: 'ready',
    metrics: {
      language: 'java',
      before: { lines: 10, code: 8, comments: 0, complexity: 2, syntaxErrors: false, functions: [{ name: 'Fees.lateFee', line: 1, lines: 5, complexity: 2, nesting: 1, params: 1 }] },
      after: { lines: 10, code: 8, comments: 0, complexity: 3, syntaxErrors: false, functions: [{ name: 'Fees.lateFee', line: 1, lines: 5, complexity: 3, nesting: 1, params: 1 }] },
    },
    logicStatus: 'ready',
    logic: {
      language: 'java',
      distiller: '1.10.0',
      rules: [
        {
          name: 'Fees.lateFee',
          change: 'modified',
          beforePseudocode: 'if days > 5 return 10',
          afterPseudocode: 'if days > 7 return 10',
        },
      ],
      fields: [],
      outsideRules: [],
    },
  };

  const overview: Overview = {
    headline: 'Raise grace period in `Fees.lateFee`',
    intent: 'Allow 7 days before late fees apply.',
    summary: 'Updated `src/p/Fees.java` (`Fees.lateFee`) and kept callers intact.',
    changeType: 'feature',
    risk: { level: 'low', reasons: ['Threshold change in `Fees.lateFee`'] },
    keyChanges: ['Changed threshold from 5 to 7 in `Fees.lateFee`'],
    reviewFocus: [{ title: 'Check threshold', detail: 'Verify `src/q/Fees.java` vs `src/p/Fees.java`', severity: 'info' }],
    components: [{ id: 'fees', name: 'Fees', kind: 'service', status: 'modified', description: 'Late fee rules', files: ['src/p/Fees.java'] }],
    flows: [],
    files: [{ path: 'src/p/Fees.java', summary: 'Updates `Fees.lateFee` threshold' }],
  };

  const detail: FileDetail = {
    path: 'src/p/Fees.java',
    narrative: 'Changes `Fees.lateFee` grace period to 7 days.',
    hunks: [{ index: 1, title: 'Threshold update', explanation: 'Uses 7 instead of 5 in `Fees.lateFee`.', severity: 'info' }],
  };

  const s = measureChange({
    session: { files: [f] },
    overview,
    fileDetails: { 'src/p/Fees.java': detail },
    askAnswers: ['`Fees.lateFee` now checks `days > 7`.'],
  });

  // Diff excludes context line: only del (25) + add (25) = 50 chars.
  assert.equal(s.bySource.diff, 50);
  assert.ok((s.bySource.analysis ?? 0) > 0);
  assert.ok((s.bySource.metrics ?? 0) > 0);
  assert.ok((s.bySource.logic ?? 0) > 0);
  assert.ok((s.bySource.grounded ?? 0) > 0);
  assert.ok((s.bySource.ai ?? 0) > 0);
  assert.ok(s.refs.confirmed >= 8);
  assert.equal(s.refs.contradicted.length, 1);
  assert.equal(s.refs.contradicted[0].text, 'src/q/Fees.java');
  assert.deepEqual(s.coverage, { hasOverview: true, explainedFiles: 1, totalFiles: 1, askAnswers: 1 });
  assert.equal(s.pending, undefined);

  // Pending precedence: AI pending wins over exact pending.
  const exactWait = measureChange({ session: { files: [{ ...f, logicStatus: 'pending' }] }, overview });
  assert.equal(exactWait.pending, 'exact');
  const aiWait = measureChange({ session: { files: [{ ...f, logicStatus: 'pending' }] }, overviewPending: true });
  assert.equal(aiWait.pending, 'ai');
});
