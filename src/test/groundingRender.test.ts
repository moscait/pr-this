import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Markdown } from '../../webview-ui/src/components/Markdown';
import { FactsProvider } from '../../webview-ui/src/grounding';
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
      logic: { language: 'xlsx', distiller: '1.8.0', outsideRules: [], fields: [], rules: [{ name: 'Invoice.NetTotal', change: 'modified', afterCells: 'Invoice!B8' }] },
    },
  ];
  const html = renderToStaticMarkup(
    createElement(FactsProvider, { files }, createElement(Markdown, { text: '- `NetTotal` (at `B8`) in `pricing.xlsx`\n- `Rates.NetTotal`? `ROUND`' })),
  );
  assert.match(html, /<code class="ref ref-ok" title="Confirmed: Formula Invoice\.NetTotal \(modified\) in pricing\.xlsx, Invoice!B8, from LogicDistillery \(Excel\)">NetTotal<\/code>/);
  assert.match(html, /<code class="ref ref-ok"[^>]*>B8<\/code>/);
  assert.match(html, /<code class="ref ref-ok" title="Confirmed: File in this change \(modified\)">pricing\.xlsx<\/code>/);
  assert.equal((html.match(/ref-bad/g) ?? []).length, 0, 'Rates is not a known qualifier here, so no contradiction');
  assert.match(html, /<code>Rates\.NetTotal<\/code>/);
  assert.match(html, /<code>ROUND<\/code>/);
});
