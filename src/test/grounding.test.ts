import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildFactIndex, checkReference, parseCell } from '../shared/grounding';
import type { DiffFile, FileLogic } from '../shared/types';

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
