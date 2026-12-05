import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from '../../webview-ui/src/components/Markdown';
import { coverageNote, ExactPanel, exactLabel, FactsProvider, measure, pendingNote, type WholeChangeShare } from '../../webview-ui/src/grounding';
import type { DiffFile } from '../shared/types';

test('grounding (webview): code spans in AI text are marked confirmed, contradicted or left plain', () => {
  const files: DiffFile[] = [
    {
      path: 'pricing.xlsx',
      status: 'modified',
      additions: 0,
      deletions: 0,
      binary: true,
      hunks: [],
      logic: {
        language: 'xlsx',
        distiller: '1.8.0',
        outsideRules: [],
        fields: [],
        rules: [
          {
            name: 'Invoice.NetTotal',
            change: 'modified',
            afterCells: 'Invoice!B8',
          },
        ],
      },
    },
  ];
  const html = renderToStaticMarkup(
    createElement(FactsProvider, {
      files,
      children: createElement(Markdown, { text: '- `NetTotal` (at `B8`) in `pricing.xlsx`\n- `Rates.NetTotal`? `ROUND`' }),
    }),
  );
  assert.match(
    html,
    /<code class="ref ref-ok" title="Confirmed: Formula Invoice\.NetTotal \(modified\) in pricing\.xlsx, Invoice!B8, from LogicDistillery \(Excel\)">NetTotal<\/code>/,
  );
  assert.match(html, /<code class="ref ref-ok"[^>]*>B8<\/code>/);
  assert.match(html, /<code class="ref ref-ok" title="Confirmed: File in this change \(modified\)">pricing\.xlsx<\/code>/);
  assert.equal((html.match(/ref-bad/g) ?? []).length, 0, 'Rates is not a known qualifier here, so no contradiction');
  assert.match(html, /<code>Rates\.NetTotal<\/code>/);
  assert.match(html, /<code>ROUND<\/code>/);
});

/** Just enough of a DOM element for `measure`. */
class El {
  parentElement: El | null = null;
  children: El[] = [];
  constructor(
    readonly tag: string,
    readonly attrs: Record<string, string> = {},
    readonly text = '',
  ) {}
  add(...kids: El[]): this {
    for (const k of kids) {
      k.parentElement = this;
      this.children.push(k);
    }
    return this;
  }
  get textContent(): string {
    return this.text + this.children.map((c) => c.textContent).join('');
  }
  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }
  private all(): El[] {
    return this.children.flatMap((c) => [c, ...c.all()]);
  }
  private matches(sel: string): boolean {
    if (sel === '[data-src]') return 'data-src' in this.attrs;
    if (sel === '[data-pending]') return 'data-pending' in this.attrs;
    if (sel === 'code') return this.tag === 'code';
    if (sel === 'code.ref-ok' || sel === 'code.ref-bad') return this.tag === 'code' && (this.attrs.class ?? '').split(' ').includes(sel.slice(5));
    throw new Error(`unsupported selector ${sel}`);
  }
  querySelectorAll(sel: string): El[] {
    return this.all().filter((e) => e.matches(sel));
  }
  closest(sel: string): El | null {
    return this.matches(sel) ? this : (this.parentElement?.closest(sel) ?? null);
  }
}

test('determinism index: exact blocks count whole, AI blocks count 1 − ½·g, nested blocks once', () => {
  const root = new El('main').add(
    new El('section', { 'data-src': 'diff' }, 'x'.repeat(600)),
    new El('section', { 'data-src': 'logic' }, 'y'.repeat(100)),
    // 200 AI characters with 4 references, 2 confirmed: g = ½, so 150 count as AI and 50 as grounded.
    new El('div', { 'data-src': 'ai' }).add(
      new El('span', { 'data-src': 'ai' }, 'z'.repeat(180)),
      new El('code', { class: 'ref ref-ok' }, 'aaaaa'),
      new El('code', { class: 'ref ref-ok' }, 'bbbbb'),
      new El('code', {}, 'ccccc'),
      new El('code', { class: 'ref ref-bad', title: 'AI reference not confirmed. The change has Invoice.NetTotal.' }, 'ddddd'),
    ),
    new El('header', {}, 'chrome is not counted'),
  );
  const s = measure(root as unknown as ParentNode);
  assert.deepEqual(s, {
    total: 900,
    ai: 150,
    bySource: { diff: 600, logic: 100, ai: 150, grounded: 50 },
    refs: { total: 4, confirmed: 2, contradicted: [{ text: 'ddddd', fact: 'The change has Invoice.NetTotal.' }] },
  });
  assert.equal(exactLabel(s), '83% deterministic');
  const panel = renderToStaticMarkup(createElement(ExactPanel, { share: s })).replace(/<[^>]+>/g, '|').replace(/\|+/g, '|');
  assert.match(panel, /83% deterministic of what this view shows\|Diff\|67%\|LogicDistillery\|11%\|AI, confirmed by facts\|6%\|AI\|17%\|/);
  assert.match(panel, /2 of 4 code references in AI text confirmed by the change&#x27;s facts\|, 1 contradicted\|\.\|ddddd\| \|The change has Invoice\.NetTotal\./);
  assert.equal(exactLabel(measure(new El('main') as unknown as ParentNode)), undefined);
});

test('determinism index: a view still waiting for content is pending, AI first', () => {
  const view = (...pending: string[]) =>
    measure(new El('main').add(new El('section', { 'data-src': 'diff' }, 'x'.repeat(100)), ...pending.map((p) => new El('div', { 'data-pending': p }))) as unknown as ParentNode);
  assert.equal(view().pending, undefined);
  assert.equal(view('exact').pending, 'exact');
  assert.equal(view('exact', 'ai').pending, 'ai');
  assert.match(pendingNote(view('ai')), /AI text for this view is still on its way/);
  assert.match(pendingNote(view('ai'), true), /AI text for this change is still on its way/);
});

test('determinism index: ExactPanel shows scope tabs and whole-change breakdown', () => {
  const viewShare = {
    total: 100,
    ai: 50,
    bySource: { diff: 50, ai: 50 },
    refs: { total: 0, confirmed: 0, contradicted: [] },
  };
  const wholeShare: WholeChangeShare = {
    total: 1000,
    ai: 200,
    bySource: { diff: 500, logic: 250, grounded: 50, ai: 200 },
    refs: { total: 4, confirmed: 4, contradicted: [] },
    coverage: { hasOverview: true, explainedFiles: 2, totalFiles: 4, askAnswers: 1 },
  };
  const panel = renderToStaticMarkup(createElement(ExactPanel, { share: viewShare, wholeChange: wholeShare, initialScope: 'change' }))
    .replace(/<[^>]+>/g, '|')
    .replace(/\|+/g, '|');
  assert.match(panel, /This view · 50%\|Whole change · 80%/);
  assert.match(panel, /80% deterministic across the whole change/);
  assert.match(panel, /Diff\|50%\|LogicDistillery\|25%\|AI, confirmed by facts\|5%\|AI\|20%/);
  assert.match(panel, /Whole-change count includes: diff &amp; exact facts, overview, 2 of 4 file explanations, 1 Ask answer\./);
  assert.equal(coverageNote({ hasOverview: true, explainedFiles: 0, totalFiles: 3, askAnswers: 0 }), 'Whole-change count includes: diff & exact facts, overview.');
});
