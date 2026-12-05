// Links Excel workbook formulas to the application code that reads or writes their cells, and vice versa
// (docs/design/spreadsheets.md, step 2). Uses LogicDistillery's `SheetRef` statements and `callers`/`calls` queries.

import { globToRegExp, isSecretPath } from '../core/diff';
import { git } from '../core/git';
import { BlobTooLargeError, blobsAt, readBlob, workingSide } from '../core/sides';
import { isCalculation, isWorkbook, logicLanguageOf } from '../shared/logic';
import type { CellFormulaLink, ChangedRule, ChangeSession, DiffFile, LogicLanguage, RuleCaller } from '../shared/types';
import type { LdCallEdge, LdCallersOf } from './protocol';
import type { RuleIrSource } from './ruleIr';

/** Languages whose spreadsheet libraries LogicDistillery extracts `SheetRef` statements from. */
export const SPREADSHEET_CODE_LANGUAGES: readonly LogicLanguage[] = ['python', 'java', 'csharp', 'typescript', 'javascript'];

const CODE_PATTERNS: Record<string, string[]> = {
  python: ['*.py'],
  java: ['*.java'],
  csharp: ['*.cs'],
  typescript: ['*.ts', '*.tsx', '*.mts', '*.cts'],
  javascript: ['*.js', '*.mjs', '*.cjs', '*.jsx'],
};

const MAX_CODE_BYTES = 1024 * 1024;
const MAX_WORKBOOK_BYTES = 20 * 1024 * 1024;
/** Cap on repository workbooks inspected when a code rule reads a workbook passed as a parameter (no filename). */
const MAX_UNNAMED_WORKBOOKS = 10;

export interface RawSheetRef {
  ruleName: string;
  line: number;
  access: 'read' | 'write';
  sheet?: string;
  target?: string;
  workbook?: string;
}

export interface WorkbookFormulaInfo {
  cell?: string;
  summary?: string;
}

const baseName = (p: string) => {
  const norm = p.replace(/\\/g, '/');
  return norm.slice(norm.lastIndexOf('/') + 1);
};

function walkStatements(node: unknown, visit: (obj: Record<string, unknown>) => void): void {
  if (!node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) walkStatements(item, visit);
    return;
  }
  const obj = node as Record<string, unknown>;
  visit(obj);
  for (const v of Object.values(obj)) {
    if (v && typeof v === 'object') walkStatements(v, visit);
  }
}

/** Extracts every `sheet_ref` statement from a code file's RuleIR JSON, tagged with its enclosing rule's qualified name. */
export function extractSheetRefs(ir: string): RawSheetRef[] {
  const out: RawSheetRef[] = [];
  try {
    const doc = JSON.parse(ir) as {
      rules?: {
        container?: string;
        name?: string;
        line_span?: { start_line?: number };
        statements?: unknown;
      }[];
    };
    for (const r of doc.rules ?? []) {
      if (typeof r.name !== 'string') continue;
      const ruleName = r.container ? `${r.container}.${r.name}` : r.name;
      const fallbackLine = typeof r.line_span?.start_line === 'number' ? r.line_span.start_line : 1;
      walkStatements(r.statements, (obj) => {
        if (obj.kind !== 'sheet_ref') return;
        out.push({
          ruleName,
          line: typeof obj.line === 'number' ? obj.line : fallbackLine,
          access: obj.access === 'write' ? 'write' : 'read',
          ...(typeof obj.sheet === 'string' && obj.sheet ? { sheet: obj.sheet } : {}),
          ...(typeof obj.target === 'string' && obj.target ? { target: obj.target } : {}),
          ...(typeof obj.workbook === 'string' && obj.workbook ? { workbook: obj.workbook } : {}),
        });
      });
    }
  } catch {
    return [];
  }
  return out;
}

/** Extracts formula cell locations and deterministic lifted summaries from a workbook's RuleIR JSON. */
export function extractWorkbookFormulas(ir: string): Map<string, WorkbookFormulaInfo> {
  const map = new Map<string, WorkbookFormulaInfo>();
  try {
    const doc = JSON.parse(ir) as {
      rules?: {
        container?: string;
        name?: string;
        cells?: { sheet?: string; range?: string };
      }[];
      types?: {
        formulas?: {
          rule?: string;
          sheet?: string;
          cell_ref?: string;
          summary?: string;
          raw_formula?: string;
        }[];
      };
    };
    for (const r of doc.rules ?? []) {
      if (typeof r.name !== 'string') continue;
      const name = r.container ? `${r.container}.${r.name}` : r.name;
      const cell = r.cells?.sheet && r.cells?.range ? `${r.cells.sheet}!${r.cells.range}` : undefined;
      if (cell) map.set(name, { cell });
    }
    for (const f of doc.types?.formulas ?? []) {
      if (typeof f.rule !== 'string') continue;
      const prev = map.get(f.rule);
      const cell = f.sheet && f.cell_ref ? `${f.sheet}!${f.cell_ref}` : prev?.cell;
      const summary = (typeof f.summary === 'string' && f.summary.trim()) || (typeof f.raw_formula === 'string' && f.raw_formula.trim()) || prev?.summary;
      map.set(f.rule, { ...(cell ? { cell } : {}), ...(summary ? { summary } : {}) });
    }
  } catch {
    return map;
  }
  return map;
}

/**
 * Code files in `languages` containing the fixed string `text` (no whole-word restriction so workbook filenames with
 * spaces, hyphens, or parentheses match). `text` is passed after `-e`, so it can never be parsed as a git flag.
 */
async function filesMentioningText(root: string, rev: string | undefined, text: string, languages: readonly LogicLanguage[]): Promise<string[]> {
  const patterns = [...new Set(languages.flatMap((l) => CODE_PATTERNS[l] ?? []))];
  if (!patterns.length || !text) return [];
  const args = ['grep', '-l', '-I', '-F', '-z', '-e', text, ...(rev ? [rev] : ['--untracked']), '--', ...patterns];
  const out = await git(root, args, [1]); // 1: no match
  const prefix = rev ? `${rev}:` : '';
  return out
    .split('\0')
    .filter(Boolean)
    .map((p) => (prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p));
}

/** Lists `.xlsx` / `.xlsm` workbooks in `rev`'s tree (or the working tree when `rev` is undefined). */
async function listWorkbooks(root: string, rev: string | undefined): Promise<string[]> {
  const args = rev ? ['ls-tree', '-r', '--name-only', '-z', rev] : ['ls-files', '-z', '--cached', '--others', '--exclude-standard'];
  const out = await git(root, args, [1]).catch(() => '');
  return out.split('\0').filter((p) => p && isWorkbook(p));
}

/** Matches workbooks in the repo against a code file's `sheet_ref.workbook` string (or falls back when unnamed). */
export function matchWorkbookPaths(repoWorkbooks: readonly string[], requested: readonly (string | undefined)[]): string[] {
  const matched = new Set<string>();
  let anyUnnamed = false;
  for (const raw of requested) {
    if (!raw) {
      anyUnnamed = true;
      continue;
    }
    const norm = raw.replace(/\\/g, '/');
    const base = baseName(norm);
    const exactSuffix = norm.includes('/') ? repoWorkbooks.filter((p) => p === norm || p.endsWith(`/${norm}`)) : [];
    const hits =
      exactSuffix.length > 0
        ? exactSuffix
        : repoWorkbooks.filter((p) => baseName(p) === base || baseName(p).toLowerCase() === base.toLowerCase());
    for (const h of hits) matched.add(h);
  }
  if (anyUnnamed) {
    for (const p of repoWorkbooks.slice(0, MAX_UNNAMED_WORKBOOKS)) matched.add(p);
  }
  return [...matched];
}

async function loadRuleIrs(
  root: string,
  rev: string | undefined,
  paths: string[],
  source: RuleIrSource,
  enabled: ReadonlySet<LogicLanguage>,
  signal?: AbortSignal,
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!paths.length) return out;
  const shas = rev ? await blobsAt(root, rev, paths).catch(() => new Map<string, string>()) : undefined;
  for (const p of paths) {
    if (signal?.aborted) break;
    const lang = logicLanguageOf(p);
    if (!lang || !enabled.has(lang)) continue;
    const limit = lang === 'xlsx' ? MAX_WORKBOOK_BYTES : MAX_CODE_BYTES;
    try {
      let sha: string | undefined;
      let read: () => Promise<Buffer>;
      if (shas) {
        sha = shas.get(p);
        const blob = sha;
        read = () => readBlob(root, blob!, limit);
      } else {
        const side = await workingSide(root, p, limit);
        if (!('sha' in side)) continue;
        sha = side.sha;
        read = side.read;
      }
      if (!sha) continue;
      out.set(p, await source.get(lang, sha, p, read, signal));
    } catch (e) {
      if (signal?.aborted) break;
      if (!(e instanceof BlobTooLargeError)) continue;
    }
  }
  return out;
}

function reachesTarget(e: LdCallEdge, targetPath: string): boolean {
  const targets = e.resolution.target ? [e.resolution.target] : (e.resolution.targets ?? []);
  const files = targets.map((t) => t.file_path).filter((p): p is string => !!p);
  return !files.length || files.includes(targetPath);
}

/** Extracts `Sheet!Cell` from an edge's `call` string like `pricing.xlsx!Invoice!B8`. */
function cellFromCall(call: string): string | undefined {
  const idx = call.indexOf('!');
  if (idx < 0) return undefined;
  const rest = call.slice(idx + 1);
  return rest.includes('!') ? rest : undefined;
}

function findAccess(refs: readonly RawSheetRef[], ruleName: string, line: number, cell?: string): 'read' | 'write' | undefined {
  const byRule = refs.filter((r) => r.ruleName === ruleName && r.line === line);
  if (byRule.length === 1) return byRule[0].access;
  if (byRule.length > 1 && cell) {
    const exact = byRule.find((r) => r.sheet && r.target && `${r.sheet}!${r.target}` === cell);
    if (exact) return exact.access;
  }
  if (byRule.length > 0) return byRule[0].access;
  const byLine = refs.find((r) => r.line === line);
  return byLine?.access;
}

export interface SheetLinksOptions {
  enabled: ReadonlySet<LogicLanguage>;
  exclude: readonly string[];
  onChange: (f: DiffFile) => void;
  signal?: AbortSignal;
  maxFiles: number;
}

/** Whether `f` participates in Excel step 2 linking given `enabled` languages. */
export function hasSheetLinkWork(f: DiffFile, enabled: ReadonlySet<LogicLanguage>, lang: LogicLanguage): boolean {
  if (f.logicSource === 'ci' || !enabled.has(lang)) return false;
  if (lang === 'xlsx') return SPREADSHEET_CODE_LANGUAGES.some((l) => enabled.has(l));
  return enabled.has('xlsx') && SPREADSHEET_CODE_LANGUAGES.includes(lang);
}

/**
 * Bidirectional Excel step 2 pass:
 * 1. Workbook formulas -> code rules that read or write their cells (stored on `rule.callers` with `access` & `target`).
 * 2. Code rules that read or write cells -> workbook formulas behind those cells (stored on `rule.sheetRefs`).
 */
export async function findSheetLinks(session: ChangeSession, source: RuleIrSource, opts: SheetLinksOptions): Promise<void> {
  if (!opts.enabled.has('xlsx')) return;
  const codeLanguages = SPREADSHEET_CODE_LANGUAGES.filter((l) => opts.enabled.has(l));
  if (!codeLanguages.length) return;

  const root = session.repoRoot;
  const excluded = opts.exclude.map(globToRegExp);
  const allowed = (p: string) => !isSecretPath(p) && !excluded.some((r) => r.test(p));
  const changed = new Set<DiffFile>();

  // --- Direction 1: Workbook formulas -> code that reads or writes their cells ---
  const wbFiles = session.files.filter((f) => f.logicSource !== 'ci' && f.logicStatus === 'ready' && f.logic?.language === 'xlsx');
  for (const side of ['after', 'before'] as const) {
    const rev = side === 'before' ? session.leftRef : session.rightRef;
    for (const file of wbFiles) {
      if (opts.signal?.aborted) return;
      const rules = file.logic!.rules.filter(
        (r) => r.change !== 'reformatted' && !isCalculation(r) && (r.change === 'removed' ? 'before' : 'after') === side,
      );
      if (!rules.length) continue;
      const rulePath = side === 'before' ? (file.oldPath ?? file.path) : file.path;
      const target = baseName(rulePath);
      const mentions = (await filesMentioningText(root, rev, target, codeLanguages).catch(() => [])).filter(allowed);
      if (opts.signal?.aborted) return;

      const kept = mentions.slice(0, opts.maxFiles);
      let answers: Map<string, LdCallersOf> | undefined;
      const codeDocs = await loadRuleIrs(root, rev, kept, source, opts.enabled, opts.signal);
      if (opts.signal?.aborted) return;

      const searched = kept.filter((p) => codeDocs.has(p));
      if (searched.length) {
        const wbDocs = await loadRuleIrs(root, rev, [rulePath], source, opts.enabled, opts.signal);
        if (opts.signal?.aborted) return;
        const wbIr = wbDocs.get(rulePath);
        if (wbIr) {
          try {
            const documents = [{ path: rulePath, ir: wbIr }, ...searched.map((p) => ({ path: p, ir: codeDocs.get(p)! }))];
            const names = [...new Set(rules.map((r) => r.name))];
            answers = new Map((await source.distiller.callers('xlsx', documents, names, opts.signal)).map((a) => [a.name, a]));
          } catch {
            if (opts.signal?.aborted) return;
            continue;
          }
        }
      }

      const refsByFile = new Map<string, RawSheetRef[]>();
      const refsOf = (p: string) => {
        if (!refsByFile.has(p)) refsByFile.set(p, extractSheetRefs(codeDocs.get(p) ?? ''));
        return refsByFile.get(p)!;
      };
      const ownCode = new Set(searched);

      for (const rule of rules) {
        const answer = answers?.get(rule.name);
        if (searched.length && !answer) continue;
        const callers: RuleCaller[] = [];
        const seen = new Set<string>();
        for (const e of answer?.callers ?? []) {
          if (!ownCode.has(e.caller.file_path) || !reachesTarget(e, rulePath)) continue;
          const line = e.line ?? e.caller.start_line;
          const access = findAccess(refsOf(e.caller.file_path), e.caller.qualified_name, line, cellFromCall(e.call));
          const key = `${e.caller.file_path}\0${e.caller.qualified_name}\0${line}\0${access ?? ''}`;
          if (seen.has(key)) continue;
          seen.add(key);
          callers.push({
            name: e.caller.qualified_name,
            path: e.caller.file_path,
            line,
            ...(access ? { access } : {}),
          });
        }
        rule.callers = {
          side,
          callers,
          searched: searched.length,
          mentioned: mentions.length,
          target,
        };
        changed.add(file);
      }
    }
  }

  // --- Direction 2: Code rules reading/writing cells -> workbook formulas behind them ---
  const codeFiles = session.files.filter(
    (f) => f.logicSource !== 'ci' && f.logicStatus === 'ready' && f.logic && SPREADSHEET_CODE_LANGUAGES.includes(f.logic.language),
  );
  for (const side of ['after', 'before'] as const) {
    const rev = side === 'before' ? session.leftRef : session.rightRef;
    const perFile: { file: DiffFile; rulePath: string; rules: ChangedRule[]; lang: LogicLanguage }[] = [];
    for (const file of codeFiles) {
      const rules = file.logic!.rules.filter((r) => r.change !== 'reformatted' && (r.change === 'removed' ? 'before' : 'after') === side);
      if (!rules.length) continue;
      perFile.push({ file, rulePath: side === 'before' ? (file.oldPath ?? file.path) : file.path, rules, lang: file.logic!.language });
    }
    if (!perFile.length) continue;

    // Code files' RuleIRs are already warm in RuleIrSource from `distillFiles`, so checking for `sheet_ref`s is fast.
    const codeIrs = await loadRuleIrs(root, rev, perFile.map((x) => x.rulePath), source, opts.enabled, opts.signal);
    if (opts.signal?.aborted) return;

    const jobs: { file: DiffFile; rulePath: string; rule: ChangedRule; lang: LogicLanguage; codeIr: string; refs: RawSheetRef[] }[] = [];
    for (const entry of perFile) {
      const codeIr = codeIrs.get(entry.rulePath);
      if (!codeIr) continue;
      const allRefs = extractSheetRefs(codeIr);
      if (!allRefs.length) continue;
      for (const rule of entry.rules) {
        const span = side === 'before' ? rule.before : rule.after;
        const refs = allRefs.filter((r) => r.ruleName === rule.name && (!span || (r.line >= span.start && r.line <= span.end)));
        if (refs.length) jobs.push({ file: entry.file, rulePath: entry.rulePath, rule, lang: entry.lang, codeIr, refs });
      }
    }
    if (!jobs.length) continue;

    const repoWorkbooks = (await listWorkbooks(root, rev)).filter(allowed);
    if (!repoWorkbooks.length || opts.signal?.aborted) continue;

    const neededWorkbooks = new Set<string>();
    const jobWorkbooks = new Map<(typeof jobs)[number], string[]>();
    for (const j of jobs) {
      const matched = matchWorkbookPaths(repoWorkbooks, j.refs.map((r) => r.workbook));
      jobWorkbooks.set(j, matched);
      for (const p of matched) neededWorkbooks.add(p);
    }
    const toLoad = [...neededWorkbooks].slice(0, opts.maxFiles);
    const wbIrs = await loadRuleIrs(root, rev, toLoad, source, opts.enabled, opts.signal);
    if (opts.signal?.aborted) return;

    const formulasByWb = new Map<string, Map<string, WorkbookFormulaInfo>>();
    const formulasOf = (p: string) => {
      if (!formulasByWb.has(p)) formulasByWb.set(p, extractWorkbookFormulas(wbIrs.get(p) ?? ''));
      return formulasByWb.get(p)!;
    };

    for (const j of jobs) {
      if (opts.signal?.aborted) return;
      const matched = (jobWorkbooks.get(j) ?? []).filter((p) => wbIrs.has(p));
      if (!matched.length) continue;
      let edges: LdCallEdge[];
      try {
        const documents = [{ path: j.rulePath, ir: j.codeIr }, ...matched.map((p) => ({ path: p, ir: wbIrs.get(p)! }))];
        edges = await source.distiller.calls(j.lang, documents, j.rule.name, j.rulePath, opts.signal);
      } catch {
        if (opts.signal?.aborted) return;
        continue;
      }

      const links: CellFormulaLink[] = [];
      const seen = new Set<string>();
      for (const e of edges) {
        if (e.resolution.status !== 'resolved' && e.resolution.status !== 'candidates') continue;
        const targets = e.resolution.target ? [e.resolution.target] : (e.resolution.targets ?? []);
        const line = e.line ?? e.caller.start_line;
        for (const t of targets) {
          if (!isWorkbook(t.file_path) || !wbIrs.has(t.file_path)) continue;
          const info = formulasOf(t.file_path).get(t.qualified_name);
          const cell = info?.cell ?? cellFromCall(e.call) ?? '';
          if (!cell) continue;
          const access = findAccess(j.refs, j.rule.name, line, cell) ?? 'read';
          const key = `${t.file_path}\0${t.qualified_name}\0${cell}\0${line}\0${access}`;
          if (seen.has(key)) continue;
          seen.add(key);
          links.push({
            workbook: t.file_path,
            formula: t.qualified_name,
            cell,
            access,
            line,
            ...(info?.summary ? { summary: info.summary } : {}),
          });
        }
      }
      if (links.length) {
        j.rule.sheetRefs = links;
        changed.add(j.file);
      }
    }
  }

  for (const f of changed) opts.onChange(f);
}
