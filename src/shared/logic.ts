// Logic facts helpers shared by the extension host and the webview (no Node APIs here).

import type { ChangedRule, DiffFile, DiffHunk, FileLogic, LogicLanguage } from './types';

export const LOGIC_LANGUAGE_LABELS: Record<LogicLanguage, string> = {
  java: 'Java',
  python: 'Python',
  javascript: 'JavaScript',
  typescript: 'TypeScript',
  csharp: 'C#',
  tsql: 'T-SQL',
  postgresql: 'PostgreSQL',
  mysql: 'MySQL',
  xlsx: 'Excel',
};

const EXTENSIONS: Record<string, LogicLanguage> = {
  java: 'java',
  py: 'python',
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  jsx: 'javascript',
  ts: 'typescript',
  mts: 'typescript',
  cts: 'typescript',
  tsx: 'typescript',
  cs: 'csharp',
  // A `.sql` file's dialect comes from its text (`DiffFile.logicLanguage`); T-SQL until it is decided.
  sql: 'tsql',
  pgsql: 'postgresql',
  psql: 'postgresql',
  xlsx: 'xlsx',
  xlsm: 'xlsx',
};

/** The LogicDistillery language for a file path, if any module reads it. */
export function logicLanguageOf(p: string): LogicLanguage | undefined {
  const name = p.slice(p.lastIndexOf('/') + 1).toLowerCase();
  if (/\.d\.[cm]?ts$/.test(name)) return undefined; // declaration files hold no code
  const dot = name.lastIndexOf('.');
  return dot > 0 ? EXTENSIONS[name.slice(dot + 1)] : undefined;
}

/** The SQL dialects, each with its own module. */
export const SQL_DIALECTS: readonly LogicLanguage[] = ['tsql', 'postgresql', 'mysql'];

/** A `.sql` file, whose dialect is decided from its text. */
export function isSqlScript(p: string): boolean {
  return /\.sql$/i.test(p);
}

/** The language a file is read in: its decided dialect for a `.sql` file, otherwise by extension. */
export function fileLanguage(f: Pick<DiffFile, 'path' | 'logicLanguage'>): LogicLanguage | undefined {
  return f.logicLanguage ?? logicLanguageOf(f.path);
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** True for an Excel workbook, which git treats as binary but LogicDistillery reads. */
export function isWorkbook(p: string): boolean {
  return logicLanguageOf(p) === 'xlsx';
}

/** Workbooks: no formula, validation or constant changed in logic. */
function noWorkbookLogic(l: FileLogic): boolean {
  return [...l.rules, ...l.fields].every((r) => r.change === 'reformatted');
}

/**
 * True when every rule and field the change touches was only reformatted, and nothing else changed. For a workbook:
 * no formula, validation or constant changed and no data changed (formatting only).
 */
export function isCosmetic(l: FileLogic): boolean {
  if (l.language === 'xlsx') return noWorkbookLogic(l) && !l.dataChanged;
  const touched = [...l.rules, ...l.fields];
  return touched.length > 0 && touched.every((r) => r.change === 'reformatted') && l.outsideRules.length === 0;
}

/** A workbook change that only edits data: the formulas, validations and constants are the same. */
export function isDataOnly(l: FileLogic): boolean {
  return l.language === 'xlsx' && noWorkbookLogic(l) && !!l.dataChanged;
}

/**
 * A rule's kind: the first word of LogicDistillery's `rule_key` ("calculation Invoice.NetTotal_calculation"), which is
 * part of its contract. Names are never parsed for it: a `_calculation` suffix only keeps names unique.
 */
export function ruleKind(r: Pick<ChangedRule, 'key'>): string | undefined {
  const i = r.key?.indexOf(' ') ?? -1;
  return i > 0 ? r.key!.slice(0, i) : undefined;
}

/**
 * A workbook calculation: one output formula (a formula no other formula uses) read together with every formula,
 * validation and constant it uses. It changes when any of them does.
 */
export const isCalculation = (r: Pick<ChangedRule, 'key'>) => ruleKind(r) === 'calculation';

/** Short text for a file's logic pill, e.g. "2 rules changed · 1 reformatted" or "Cosmetic". */
export function logicPillText(l: FileLogic): string {
  if (l.language === 'xlsx') {
    if (isDataOnly(l)) return 'Data only';
    if (isCosmetic(l)) return 'Formatting only';
  }
  if (isCosmetic(l)) return 'Cosmetic';
  const book = l.language === 'xlsx';
  const live = l.rules.filter((r) => r.change !== 'reformatted');
  const calculations = book ? live.filter(isCalculation).length : 0;
  const changed = live.length - calculations;
  const fields = l.fields.filter((r) => r.change !== 'reformatted').length;
  const reformatted = l.rules.length + l.fields.length - live.length - fields;
  const parts = [
    changed ? `${plural(changed, book ? 'formula' : 'rule')} changed` : '',
    fields ? `${plural(fields, book ? 'constant' : 'field')} changed` : '',
    calculations ? `${plural(calculations, 'calculation')} changed` : '',
    book && l.dataChanged ? 'data changed' : '',
    reformatted ? `${reformatted} reformatted` : '',
  ].filter(Boolean);
  if (parts.length) return parts.join(' · ');
  return l.outsideRules.length ? 'Outside rules only' : 'No rules changed';
}

const overlaps = (start: number, count: number, from: number, to: number) => count > 0 && start <= to && start + count - 1 >= from;

/** The first hunk that touches a rule, on either side of the change. */
export function hunkForRule(file: Pick<DiffFile, 'hunks'>, r: ChangedRule): DiffHunk | undefined {
  return file.hunks.find(
    (h) =>
      (r.after && overlaps(h.newStart, h.newLines, r.after.start, r.after.end)) ||
      (r.before && overlaps(h.oldStart, h.oldLines, r.before.start, r.before.end)),
  );
}

const ACCESSORS = new Set(['get', 'set', 'init', 'add', 'remove']);

/**
 * The word a call to the rule `qualified` must contain: its last name part (`Billing.lateFee` → `lateFee`), or the
 * property's name for a C# accessor (`A.Total.get` → `Total`). Undefined when that word is too short or too odd to
 * search for usefully.
 */
export function callName(qualified: string): string | undefined {
  const parts = qualified.split('.').map((p) => p.replace(/^\[|\]$/g, '')).filter(Boolean);
  let n = parts.at(-1);
  if (n && ACCESSORS.has(n) && parts.length > 1) n = parts.at(-2);
  return n && n.length >= 3 && /^[\p{L}\p{N}_$@#]+$/u.test(n) ? n : undefined;
}

/** Whether `v` names a LogicDistillery language. */
export function isLogicLanguage(v: unknown): v is LogicLanguage {
  return typeof v === 'string' && Object.prototype.hasOwnProperty.call(LOGIC_LANGUAGE_LABELS, v);
}

/**
 * Languages worth suggesting for a change: those of its files that LogicDistillery could describe but that are turned
 * off (status `off`), minus the ones the user asked not to be suggested. In the order of `LOGIC_LANGUAGE_LABELS`.
 */
export function suggestedLanguages(files: Pick<DiffFile, 'path' | 'logicStatus' | 'logicLanguage'>[], dismissed: readonly LogicLanguage[]): LogicLanguage[] {
  const found = new Set(files.filter((f) => f.logicStatus === 'off').map((f) => fileLanguage(f)));
  return (Object.keys(LOGIC_LANGUAGE_LABELS) as LogicLanguage[]).filter((l) => found.has(l) && !dismissed.includes(l));
}

/**
 * The note a file gets when its language's LogicDistillery module couldn't be downloaded, verified or loaded: a problem
 * with the machine (network, proxy, cache), not with the file.
 */
export function moduleFailureNote(language: LogicLanguage, what: 'logic' | 'metrics', message: string): string {
  return `${LOGIC_LANGUAGE_LABELS[language]} ${what} unavailable: ${message}`;
}

const MODULE_FAILURE = new RegExp(
  `^(?:${Object.values(LOGIC_LANGUAGE_LABELS)
    .map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('|')}) (?:logic|metrics) unavailable: `,
);

/** Whether a note says a module failed (see `moduleFailureNote`), which a reviewer's own machine may not share. */
export function isModuleFailureNote(note: string | undefined): boolean {
  return !!note && MODULE_FAILURE.test(note);
}
