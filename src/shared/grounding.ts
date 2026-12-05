// Checks the references AI text makes (file paths, rule and field names, workbook cells) against the exact facts of a
// change: its files and LogicDistillery's rules. Shared by the extension host and the webview (no Node APIs here).
// See docs/design/determinism-index.md.

import { isCalculation, LOGIC_LANGUAGE_LABELS } from './logic';
import { functionChanges } from './metrics';
import type { ChangeSession, DiffFile, FileDetail, Overview } from './types';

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
        const how = c.access ? `${c.access === 'write' ? 'Writes' : 'Reads'} ${r.name}` : `Caller of ${r.name}`;
        addName(c.name, `${how}, ${c.path}:${c.line}, ${from}`);
      }
      for (const sr of r.sheetRefs ?? []) {
        const how = sr.access === 'write' ? 'written' : 'read';
        const expr = sr.summary ? ` (= ${sr.summary})` : '';
        const srText = `Formula ${sr.formula} in ${sr.workbook}, ${sr.cell}${expr}, ${how} by ${r.name} (${f.path}:${sr.line}), ${from}`;
        addName(sr.formula, srText);
        const cell = parseCell(sr.cell);
        if (cell?.sheet) {
          ix.sheets.add(cell.sheet);
          ix.cells.push({ sheet: cell.sheet, range: cell.range, text: srText });
        }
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

// ---------------------------------------------------------------------------
// Determinism index (shared types + whole-change data-based count)

/** Where a block of content comes from. Everything except `ai` is deterministic. */
export type Source = 'ai' | 'diff' | 'analysis' | 'metrics' | 'logic';

export interface Share {
  /** Characters counted across all sources. */
  total: number;
  /** Characters counted as AI-written: `Σ w · (1 − ½ · g)` over AI blocks. */
  ai: number;
  /** Characters by source; `grounded` is the share of AI blocks that grounding counts as deterministic. */
  bySource: Partial<Record<Source | 'grounded', number>>;
  /** Set while content is still loading: `ai` for AI text, `exact` for metrics, analysis or LogicDistillery. */
  pending?: 'ai' | 'exact';
  /** Code spans in AI text: how many there are, how many the facts confirm, and the ones they contradict. */
  refs: { total: number; confirmed: number; contradicted: { text: string; fact: string }[] };
}

export interface WholeChangeCoverage {
  hasOverview: boolean;
  explainedFiles: number;
  totalFiles: number;
  askAnswers: number;
}

export interface WholeChangeShare extends Share {
  coverage: WholeChangeCoverage;
}

export interface WholeChangeInput {
  session: Pick<ChangeSession, 'files'>;
  overview?: Overview;
  overviewPending?: boolean;
  fileDetails?: Readonly<Record<string, FileDetail | undefined>>;
  filesPending?: boolean;
  askAnswers?: readonly string[];
  askPending?: boolean;
  factIndex?: FactIndex;
}

/** The share of an AI block's references the facts confirm (0 when it makes none). */
export function grounding(confirmed: number, references: number): number {
  return references ? confirmed / references : 0;
}

const chars = (s: string | undefined) => (s ? s.replace(/\s+/g, ' ').trim().length : 0);

/** Extracts inline code spans from markdown, skipping fenced code blocks. */
export function extractCodeSpans(text: string): string[] {
  return [...text.replace(/```[\s\S]*?```/g, '').matchAll(/`([^`]+)`/g)].map((m) => m[1]);
}

/**
 * Computes one determinism index for the whole change from its data (no DOM required):
 * - Exact: added/removed diff lines, static analysis diagnostics, code metrics, and LogicDistillery facts/callers.
 * - AI: overview, every ready file explanation, and every finished Ask answer, each grounded with the ½ cap.
 */
export function measureChange(input: WholeChangeInput): WholeChangeShare {
  const { session, overview, fileDetails = {}, askAnswers = [] } = input;
  const ix = input.factIndex ?? buildFactIndex(session);
  const share: WholeChangeShare = {
    total: 0,
    ai: 0,
    bySource: {},
    refs: { total: 0, confirmed: 0, contradicted: [] },
    coverage: {
      hasOverview: !!overview,
      explainedFiles: Object.values(fileDetails).filter(Boolean).length,
      totalFiles: session.files.filter((f) => !f.excluded || (f.logicStatus === 'ready' && f.logic?.language === 'xlsx')).length,
      askAnswers: askAnswers.filter((a) => chars(a) > 0).length,
    },
  };

  const add = (k: Source | 'grounded', n: number) => {
    if (!n) return;
    share.bySource[k] = (share.bySource[k] ?? 0) + n;
  };
  const addExact = (k: Exclude<Source, 'ai'>, n: number) => {
    if (!n) return;
    share.total += n;
    add(k, n);
  };
  const addAiBlock = (text: string | undefined) => {
    const n = chars(text);
    if (!n || !text) return;
    const spans = extractCodeSpans(text);
    let confirmed = 0;
    for (const span of spans) {
      const check = checkReference(span, ix);
      if (check.status === 'confirmed') confirmed++;
      else if (check.status === 'contradicted' && check.fact) {
        share.refs.contradicted.push({ text: span, fact: check.fact });
      }
    }
    share.refs.total += spans.length;
    share.refs.confirmed += confirmed;
    const g = grounding(confirmed, spans.length);
    const aiChars = n * (1 - g / 2);
    share.total += n;
    share.ai += aiChars;
    add('ai', aiChars);
    if (g) add('grounded', (n * g) / 2);
  };

  let exactPending = false;
  for (const f of session.files) {
    if (f.logicStatus === 'pending' || f.metricsStatus === 'pending' || f.diagnosticsStatus === 'pending') {
      exactPending = true;
    }

    // Diff: changed lines only (add/del), matching the per-view DOM measurement.
    let diffChars = 0;
    for (const h of f.hunks) {
      for (const l of h.lines) {
        if (l.kind === 'add' || l.kind === 'del') diffChars += chars(l.text);
      }
    }
    addExact('diff', diffChars);

    // Static analysis diagnostics on modified lines.
    if (f.diagnosticsStatus === 'ready' && f.diagnostics?.length) {
      let diagChars = 0;
      for (const d of f.diagnostics) {
        diagChars += chars(d.message) + chars(d.source) + (d.code !== undefined ? chars(String(d.code)) : 0);
      }
      addExact('analysis', diagChars);
    }

    // Code metrics.
    if (f.metricsStatus === 'ready' && f.metrics) {
      let metricChars = chars(`Complexity ${f.metrics.before?.complexity ?? 0} ${f.metrics.after?.complexity ?? 0} lines ${f.metrics.after?.code ?? f.metrics.before?.code ?? 0}`);
      for (const fn of functionChanges(f.metrics)) {
        if (fn.kind === 'unchanged') continue;
        metricChars += chars(fn.name) + 12; // complexity/nesting/params/lines numbers
      }
      addExact('metrics', metricChars);
    }

    // LogicDistillery rules, pseudocode, callers, and fields/constants.
    if (f.logicStatus === 'ready' && f.logic) {
      let logicChars = 0;
      for (const r of f.logic.rules) {
        logicChars += chars(r.name) + chars(r.change) + chars(r.beforeCells) + chars(r.afterCells);
        logicChars += chars(r.beforePseudocode) + chars(r.afterPseudocode);
        for (const c of [...(r.callers?.callers ?? []), ...(r.callers?.unresolved ?? [])]) {
          logicChars += chars(c.name) + chars(c.path) + chars(c.via) + chars(c.reason) + chars(c.access);
        }
        for (const sr of r.sheetRefs ?? []) {
          logicChars += chars(sr.workbook) + chars(sr.formula) + chars(sr.cell) + chars(sr.access) + chars(sr.summary);
        }
      }
      for (const fld of f.logic.fields) {
        logicChars += chars(fld.name) + chars(fld.change) + chars(fld.beforeDeclaration) + chars(fld.afterDeclaration);
      }
      addExact('logic', logicChars);
    }
  }

  // AI: Overview
  if (overview) {
    addAiBlock(overview.headline);
    addAiBlock(overview.intent);
    addAiBlock(overview.summary);
    for (const r of overview.risk.reasons) addAiBlock(r);
    for (const k of overview.keyChanges) addAiBlock(k);
    for (const rf of overview.reviewFocus) addAiBlock(`${rf.title} ${rf.detail}`);
    for (const c of overview.components) addAiBlock(`${c.name} ${c.description}`);
    for (const fl of overview.flows) addAiBlock(fl.label);
    for (const fi of overview.files) addAiBlock(fi.summary);
  }

  // AI: File explanations that have been generated
  for (const detail of Object.values(fileDetails)) {
    if (!detail) continue;
    addAiBlock(detail.narrative);
    for (const h of detail.hunks) {
      addAiBlock([h.title, h.explanation, h.concern].filter(Boolean).join(' '));
    }
  }

  // AI: Completed Ask answers
  for (const ans of askAnswers) addAiBlock(ans);

  if (input.overviewPending || input.filesPending || input.askPending) share.pending = 'ai';
  else if (exactPending) share.pending = 'exact';

  return share;
}
