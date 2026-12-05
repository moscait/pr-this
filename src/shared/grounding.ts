// Checks the references AI text makes (file paths, rule and field names, workbook cells) against the exact facts of a
// change: its files and LogicDistillery's rules. Shared by the extension host and the webview (no Node APIs here).
// See docs/design/determinism-index.md.

import { isCalculation, LOGIC_LANGUAGE_LABELS } from './logic';
import type { ChangeSession, DiffFile } from './types';

export type RefStatus = 'confirmed' | 'contradicted' | 'unchecked';

export interface RefCheck {
  status: RefStatus;
  /** For a confirmed reference, the fact it matches; for a contradicted one, what the facts show instead. */
  fact?: string;
}

interface NamedFact {
  name: string;
  text: string;
}

interface CellFact {
  sheet: string;
  range: Range;
  text: string;
}

interface Range {
  c1: number;
  r1: number;
  c2: number;
  r2: number;
}

export interface FactIndex {
  paths: Map<string, string>;
  /** File names (no folder) to the paths in the change that have them. */
  basenames: Map<string, string[]>;
  /** Qualified names of rules, fields, constants and callers, lowercased only where the language is case-insensitive. */
  names: Map<string, NamedFact>;
  /** Last segment of each qualified name to the facts that end with it. */
  lastSegments: Map<string, NamedFact[]>;
  cells: CellFact[];
  sheets: Set<string>;
  /** Everything before the last segment of each qualified name (`Invoice` in `Invoice.NetTotal`). */
  qualifiers: Set<string>;
}

const baseName = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const lastSegment = (n: string) => n.split(/[.:]/).filter(Boolean).pop() ?? n;
const qualifierOf = (n: string) => n.slice(0, Math.max(0, n.length - lastSegment(n).length)).replace(/[.:]+$/, '');

function describeFile(f: DiffFile): string {
  const how = f.status === 'renamed' && f.oldPath ? `renamed from ${f.oldPath}` : f.status;
  return `File in this change (${how}${f.binary ? '' : `, +${f.additions} −${f.deletions}`})`;
}

/** The facts of a change that AI text can be checked against. */
export function buildFactIndex(session: Pick<ChangeSession, 'files'>): FactIndex {
  const ix: FactIndex = {
    paths: new Map(),
    basenames: new Map(),
    names: new Map(),
    lastSegments: new Map(),
    cells: [],
    sheets: new Set(),
    qualifiers: new Set(),
  };
  const addName = (name: string, text: string) => {
    if (ix.names.has(name)) return;
    const fact = { name, text };
    ix.names.set(name, fact);
    const seg = lastSegment(name);
    ix.lastSegments.set(seg, [...(ix.lastSegments.get(seg) ?? []), fact]);
    if (qualifierOf(name)) ix.qualifiers.add(qualifierOf(name));
  };
  for (const f of session.files) {
    ix.paths.set(f.path, describeFile(f));
    ix.basenames.set(baseName(f.path), [...(ix.basenames.get(baseName(f.path)) ?? []), f.path]);
    if (f.oldPath && f.oldPath !== f.path) ix.paths.set(f.oldPath, `File in this change, renamed to ${f.path}`);
    const l = f.logic;
    if (!l) continue;
    const from = `from LogicDistillery (${LOGIC_LANGUAGE_LABELS[l.language]})`;
    const book = l.language === 'xlsx';
    for (const r of l.rules) {
      const cells = r.afterCells ?? r.beforeCells;
      const where = cells ?? (r.after ? `lines ${r.after.start}–${r.after.end}` : r.before ? `lines ${r.before.start}–${r.before.end} before` : '');
      const text = `${book ? (isCalculation(r) ? 'Calculation' : 'Formula') : 'Rule'} ${r.name} (${r.change}) in ${f.path}${where ? `, ${where}` : ''}, ${from}`;
      addName(r.name, text);
      for (const c of [r.beforeCells, r.afterCells]) {
        const cell = c ? parseCell(c) : undefined;
        if (cell?.sheet) {
          ix.sheets.add(cell.sheet);
          ix.cells.push({ sheet: cell.sheet, range: cell.range, text });
        }
      }
      for (const c of [...(r.callers?.callers ?? []), ...(r.callers?.unresolved ?? [])]) {
        addName(c.name, `Caller of ${r.name}, ${c.path}:${c.line}, ${from}`);
      }
    }
    for (const x of l.fields) {
      const decl = x.afterDeclaration ?? x.beforeDeclaration;
      addName(x.name, `${book ? 'Constant' : 'Field'} ${x.name} (${x.change}) in ${f.path}${decl ? `: ${decl}` : ''}, ${from}`);
    }
  }
  return ix;
}

const colNumber = (letters: string) => [...letters.toUpperCase()].reduce((n, ch) => n * 26 + ch.charCodeAt(0) - 64, 0);

/** `Invoice!B8`, `'My Sheet'!D2:D201`, `B8` or `$D$2:$D$3`; undefined for anything else. */
export function parseCell(s: string): { sheet?: string; range: Range } | undefined {
  const m = /^(?:(?:'([^']+)'|([A-Za-z_][\w .]*))!)?\$?([A-Z]{1,3})\$?(\d{1,7})(?::\$?([A-Z]{1,3})\$?(\d{1,7}))?$/.exec(s.trim());
  if (!m) return undefined;
  const c1 = colNumber(m[3]);
  const r1 = Number(m[4]);
  const c2 = m[5] ? colNumber(m[5]) : c1;
  const r2 = m[6] ? Number(m[6]) : r1;
  return {
    sheet: m[1] ?? m[2],
    range: {
      c1: Math.min(c1, c2),
      r1: Math.min(r1, r2),
      c2: Math.max(c1, c2),
      r2: Math.max(r1, r2),
    },
  };
}

const within = (a: Range, b: Range) => a.c1 >= b.c1 && a.c2 <= b.c2 && a.r1 >= b.r1 && a.r2 <= b.r2;

/** Text that reads as a file path: a folder separator, or a name with an extension. */
const looksLikePath = (s: string) => /^[\w.@~-]+(\/[\w.@~-]+)+$/.test(s) || /^[\w@~-][\w.@~-]*\.[A-Za-z][A-Za-z0-9]{0,7}$/.test(s);

/**
 * Checks one reference (the text of a code span in AI output) against the facts. Confirmed when it names a file, rule,
 * field, constant, caller or workbook cell of the change; contradicted only on a clear near miss (a file the change has
 * in another folder, a name the change has under another qualifier); otherwise unchecked, never guessed.
 */
export function checkReference(raw: string, ix: FactIndex): RefCheck {
  const s = raw.trim().replace(/\(\s*[^()]*\)$/, ''); // `close()`, `close(days)`
  if (!s || s.length > 200) return { status: 'unchecked' };

  const path = s.replace(/^\.\//, '');
  const file = ix.paths.get(path);
  if (file) return { status: 'confirmed', fact: file };

  const exact = ix.names.get(s);
  if (exact) return { status: 'confirmed', fact: exact.text };

  const cell = parseCell(s);
  if (cell) {
    const hits = ix.cells.filter((c) => (!cell.sheet || c.sheet === cell.sheet) && within(cell.range, c.range));
    if (hits.length)
      return {
        status: 'confirmed',
        fact: [...new Set(hits.map((h) => h.text))].join('\n'),
      };
    return { status: 'unchecked' };
  }

  if (looksLikePath(path)) {
    const elsewhere = ix.basenames.get(baseName(path));
    if (elsewhere?.length) {
      if (!path.includes('/') && elsewhere.length === 1) return { status: 'confirmed', fact: ix.paths.get(elsewhere[0]) };
      if (path.includes('/'))
        return {
          status: 'contradicted',
          fact: `Not a file in this change. The change has ${elsewhere.join(', ')}.`,
        };
    }
    if (path.includes('/') || !/^[\w$]+\.[\w$]+$/.test(path)) return { status: 'unchecked' };
  }

  if (ix.sheets.has(s))
    return {
      status: 'confirmed',
      fact: `Sheet ${s} in a workbook in this change`,
    };

  const seg = lastSegment(s);
  const same = ix.lastSegments.get(seg) ?? [];
  if (s === seg) {
    if (same.length) return { status: 'confirmed', fact: same.map((x) => x.text).join('\n') };
    return { status: 'unchecked' };
  }
  // A near miss: a qualifier the facts know (`Rates`), with a name the change has only under another one
  // (`Invoice.NetTotal`). `this.lateFee` or an unknown type is left unchecked.
  if (same.length && ix.qualifiers.has(qualifierOf(s)))
    return {
      status: 'contradicted',
      fact: `Not in this change's facts. The change has ${same.map((x) => x.name).join(', ')}.`,
    };
  return { status: 'unchecked' };
}
