// Logic facts helpers shared by the extension host and the webview (no Node APIs here).

import type { ChangedRule, DiffFile, DiffHunk, FileLogic, LogicLanguage } from './types';

export const LOGIC_LANGUAGE_LABELS: Record<LogicLanguage, string> = {
  java: 'Java',
  python: 'Python',
  javascript: 'JavaScript',
  typescript: 'TypeScript',
  csharp: 'C#',
  tsql: 'T-SQL',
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
  sql: 'tsql',
};

/** The LogicDistillery language for a file path, if any module reads it. */
export function logicLanguageOf(p: string): LogicLanguage | undefined {
  const name = p.slice(p.lastIndexOf('/') + 1).toLowerCase();
  if (/\.d\.[cm]?ts$/.test(name)) return undefined; // declaration files hold no code
  const dot = name.lastIndexOf('.');
  return dot > 0 ? EXTENSIONS[name.slice(dot + 1)] : undefined;
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** True when every rule and field the change touches was only reformatted, and nothing else changed. */
export function isCosmetic(l: FileLogic): boolean {
  const touched = [...l.rules, ...l.fields];
  return touched.length > 0 && touched.every((r) => r.change === 'reformatted') && l.outsideRules.length === 0;
}

/** Short text for a file's logic pill, e.g. "2 rules changed · 1 reformatted" or "Cosmetic". */
export function logicPillText(l: FileLogic): string {
  if (isCosmetic(l)) return 'Cosmetic';
  const changed = l.rules.filter((r) => r.change !== 'reformatted').length;
  const fields = l.fields.filter((r) => r.change !== 'reformatted').length;
  const reformatted = l.rules.length + l.fields.length - changed - fields;
  const parts = [
    changed ? `${plural(changed, 'rule')} changed` : '',
    fields ? `${plural(fields, 'field')} changed` : '',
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
export function suggestedLanguages(files: Pick<DiffFile, 'path' | 'logicStatus'>[], dismissed: readonly LogicLanguage[]): LogicLanguage[] {
  const found = new Set(files.filter((f) => f.logicStatus === 'off').map((f) => logicLanguageOf(f.path)));
  return (Object.keys(LOGIC_LANGUAGE_LABELS) as LogicLanguage[]).filter((l) => found.has(l) && !dismissed.includes(l));
}
