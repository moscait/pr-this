// Who calls the rules a change touches (LogicDistillery phase 4, docs/design/callers.md). Candidate files are the ones
// that mention a rule's name, found with `git grep` in the side's own tree; each is distilled through the shared RuleIR
// cache and LogicDistillery's `callers` query resolves the calls.

import { globToRegExp, isSecretPath } from '../core/diff';
import { git } from '../core/git';
import { BlobTooLargeError, blobsAt, readBlob, workingSide } from '../core/sides';
import type { ChangedRule, ChangeSession, DiffFile, LogicLanguage, RuleCaller } from '../shared/types';

export { callName } from '../shared/logic';
import { callName, fileLanguage, isSqlScript, logicLanguageOf, SQL_DIALECTS } from '../shared/logic';
import { blobDialect } from './dialect';
import type { LdCallEdge, LdCallersOf } from './protocol';
import type { RuleIrSource } from './ruleIr';
import { findSheetLinks, hasSheetLinkWork } from './sheetLinks';

/** Languages whose calls LogicDistillery resolves across files today. */
export const CALLER_LANGUAGES: ReadonlySet<LogicLanguage> = new Set(['java', 'csharp', 'python', 'javascript', 'typescript', 'tsql', 'postgresql', 'mysql']);

/** Languages whose code can call a rule in each language: SQL procedures/triggers can be called from SQL and application code. */
const FAMILY: Partial<Record<LogicLanguage, LogicLanguage[]>> = {
  java: ['java'],
  python: ['python'],
  javascript: ['javascript'],
  typescript: ['typescript'],
  csharp: ['csharp', 'tsql', 'postgresql', 'mysql'],
  tsql: ['tsql', 'csharp', 'java', 'python', 'typescript'],
  postgresql: ['postgresql', 'csharp', 'java', 'python', 'typescript'],
  mysql: ['mysql', 'csharp', 'java', 'python', 'typescript'],
};

const PATTERNS: Partial<Record<LogicLanguage, string[]>> = {
  java: ['*.java'],
  python: ['*.py'],
  javascript: ['*.js', '*.mjs', '*.cjs', '*.jsx'],
  typescript: ['*.ts', '*.tsx', '*.mts', '*.cts'],
  csharp: ['*.cs'],
  tsql: ['*.sql'],
  postgresql: ['*.sql', '*.pgsql', '*.psql'],
  mysql: ['*.sql'],
};

/** The turned-on languages whose code can call a rule in `language`. */
const familyOf = (language: LogicLanguage, enabled: ReadonlySet<LogicLanguage>) => (FAMILY[language] ?? [language]).filter((l) => enabled.has(l));

/** Most candidate files distilled for one side of a change. */
export const MAX_CANDIDATE_FILES = 200;
/** Most files added for one side of a change because they declare a supertype of a type already in the search. */
export const MAX_SUPERTYPE_FILES = 100;
/** How many levels of supertypes are followed. */
const SUPERTYPE_ROUNDS = 4;

/** Keywords that declare a type, per language whose RuleIR records supertypes. */
const DECLARES: Partial<Record<LogicLanguage, string>> = {
  java: 'class|interface|enum|record',
  csharp: 'class|interface|struct|record',
  python: 'class',
  javascript: 'class',
};
const IDENTIFIER = /^[A-Za-z_][A-Za-z0-9_]*$/;
const MAX_FILE_BYTES = 1024 * 1024;
/**
 * Files in `languages` that contain `word` as a whole word: in the tree of `rev`, or the working tree (tracked and
 * untracked) when `rev` is undefined. The word is a fixed string after `-e`, so it can't become an option or pattern.
 */
export async function filesMentioning(
  root: string,
  rev: string | undefined,
  word: string,
  languages: readonly LogicLanguage[],
  ignoreCase = false,
): Promise<string[]> {
  const patterns = [...new Set(languages.flatMap((l) => PATTERNS[l] ?? []))];
  if (!patterns.length) return [];
  const args = ['grep', '-l', '-I', '-w', '-F', '-z', ...(ignoreCase ? ['-i'] : []), '-e', word, ...(rev ? [rev] : ['--untracked']), '--', ...patterns];
  const out = await git(root, args, [1]); // 1: no match
  const prefix = rev ? `${rev}:` : '';
  return out
    .split('\0')
    .filter(Boolean)
    .map((p) => (prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p));
}

/**
 * Files in `languages` that declare a type named `name`, in the tree of `rev` or the working tree. `name` must be a
 * plain identifier, so it can be put in the pattern as is.
 */
export async function filesDeclaring(root: string, rev: string | undefined, name: string, languages: readonly LogicLanguage[]): Promise<string[]> {
  const withKeywords = languages.filter((l) => DECLARES[l]);
  const keywords = [...new Set(withKeywords.flatMap((l) => DECLARES[l]!.split('|')))].join('|');
  const patterns = withKeywords.flatMap((l) => PATTERNS[l] ?? []);
  if (!IDENTIFIER.test(name) || !keywords || !patterns.length) return [];
  const re = `(^|[^A-Za-z0-9_$])(${keywords})[[:space:]]+${name}([^A-Za-z0-9_$]|$)`;
  const args = ['grep', '-l', '-I', '-E', '-z', '-e', re, ...(rev ? [rev] : ['--untracked']), '--', ...patterns];
  const out = await git(root, args, [1]); // 1: no match
  const prefix = rev ? `${rev}:` : '';
  return out
    .split('\0')
    .filter(Boolean)
    .map((p) => (prefix && p.startsWith(prefix) ? p.slice(prefix.length) : p));
}

/** The types a RuleIR document declares and the supertypes they name, by simple name. */
export function typeNames(ir: string): { declared: string[]; supertypes: string[] } {
  const simple = (n: string) => n.replace(/<.*$/, '').split(/[.:]/).filter(Boolean).pop() ?? '';
  try {
    const types = (JSON.parse(ir) as { types?: { types?: { name?: unknown; supertypes?: unknown }[] } }).types?.types ?? [];
    return {
      declared: types.map((t) => (typeof t.name === 'string' ? simple(t.name) : '')).filter(Boolean),
      supertypes: types.flatMap((t) => (Array.isArray(t.supertypes) ? t.supertypes : [])).filter((s): s is string => typeof s === 'string').map(simple).filter(Boolean),
    };
  } catch {
    return { declared: [], supertypes: [] };
  }
}

export interface CallersOptions {
  enabled: ReadonlySet<LogicLanguage>;
  /** `prThis.excludeFromAI` globs: matching files are never searched. Files that may hold secrets never are either. */
  exclude: readonly string[];
  /** Called when a file's rules gain their callers. */
  onChange: (f: DiffFile) => void;
  signal?: AbortSignal;
  maxFiles?: number;
}

interface Job {
  file: DiffFile;
  rule: ChangedRule;
  language: LogicLanguage;
  word: string;
  /** Set when `word` differs from `callName(rule.name)` (e.g. a SQL trigger's target table name). */
  target?: string;
  side: 'before' | 'after';
}

/** For a SQL trigger rule (`trigger name(row of schema.table)`), the table name whose writes fire it. */
export function triggerTableName(rule: Pick<ChangedRule, 'name' | 'key'>): string | undefined {
  if (!rule.key?.startsWith('trigger ')) return undefined;
  const m = /\brows?\s+of\s+([A-Za-z_][A-Za-z0-9_.]*)/.exec(rule.key);
  if (m) return callName(m[1]);
  const parts = rule.name.split('.');
  return parts.length >= 2 ? callName(parts[parts.length - 2]) : undefined;
}

/** The changed rules of `files` whose callers can be found, with the side to look on. */
function jobsFor(files: DiffFile[], enabled: ReadonlySet<LogicLanguage>): Job[] {
  const jobs: Job[] = [];
  for (const file of files) {
    if (file.logicSource === 'ci') continue;
    const l = file.logicStatus === 'ready' ? file.logic : undefined;
    if (!l || !CALLER_LANGUAGES.has(l.language) || !enabled.has(l.language)) continue;
    for (const rule of l.rules) {
      if (rule.change === 'reformatted') continue;
      const table = SQL_DIALECTS.includes(l.language) ? triggerTableName(rule) : undefined;
      const word = table ?? callName(rule.name);
      if (word) jobs.push({ file, rule, language: l.language, word, ...(table ? { target: table } : {}), side: rule.change === 'removed' ? 'before' : 'after' });
    }
  }
  return jobs;
}

/** Whether a file participates in the callers / workbook cell-link pass for `enabled` languages. */
export function needsCallerPass(f: DiffFile, enabled: ReadonlySet<LogicLanguage>): boolean {
  if (f.logicSource === 'ci') return false;
  const lang = f.logic?.language ?? fileLanguage(f);
  if (!lang || !enabled.has(lang)) return false;
  return CALLER_LANGUAGES.has(lang) || hasSheetLinkWork(f, enabled, lang);
}

/** Whether `files` have rules whose callers or workbook cell links this pass would look for. */
export function hasCallerWork(files: DiffFile[], enabled: ReadonlySet<LogicLanguage>): boolean {
  return files.some((f) => f.logic && needsCallerPass(f, enabled));
}

/**
 * Finds the callers of each added, modified and removed rule in the session's files whose logic facts are ready, and
 * sets `rule.callers`. Also links Excel workbook formulas with code rules that read or write their cells. Failures
 * leave a rule without callers rather than stopping the pass.
 */
export async function findCallers(session: ChangeSession, source: RuleIrSource, opts: CallersOptions): Promise<void> {
  const max = opts.maxFiles ?? MAX_CANDIDATE_FILES;
  const jobs = jobsFor(session.files, opts.enabled);
  if (!jobs.length) {
    await findSheetLinks(session, source, { ...opts, maxFiles: max });
    return;
  }
  const root = session.repoRoot;
  const excluded = opts.exclude.map(globToRegExp);
  const allowed = (p: string) => !isSecretPath(p) && !excluded.some((r) => r.test(p));
  // A searched script that shows no dialect is read in the one most of the change's scripts were read in.
  const sqlCounts = SQL_DIALECTS.map((d) => session.files.filter((f) => isSqlScript(f.path) && f.logicLanguage === d).length);
  const sqlDefault = SQL_DIALECTS[sqlCounts.indexOf(Math.max(...sqlCounts))];
  const done = new Set<DiffFile>();

  for (const side of ['after', 'before'] as const) {
    const sideJobs = jobs.filter((j) => j.side === side);
    if (!sideJobs.length) continue;
    const rev = side === 'before' ? session.leftRef : session.rightRef;

    // Files that mention each word, searched once per word and language family.
    const mentions = new Map<Job, string[]>();
    const searches = new Map<string, Promise<string[]>>();
    for (const j of sideJobs) {
      const languages = familyOf(j.language, opts.enabled);
      const ignoreCase = SQL_DIALECTS.includes(j.language);
      const key = `${ignoreCase ? j.word.toLowerCase() : j.word}\0${ignoreCase ? 'i' : 's'}\0${languages.join()}`;
      if (!searches.has(key)) searches.set(key, filesMentioning(root, rev, j.word, languages, ignoreCase).catch(() => []));
      mentions.set(j, (await searches.get(key)!).filter(allowed));
      if (opts.signal?.aborted) return;
    }

    // Past the limit, keep the files that mention the most of the changed rules.
    const counts = new Map<string, number>();
    for (const paths of mentions.values()) for (const p of paths) counts.set(p, (counts.get(p) ?? 0) + 1);
    const kept = [...counts.keys()].sort((a, b) => counts.get(b)! - counts.get(a)! || a.localeCompare(b)).slice(0, max);

    const docs = await loadDocs(root, rev, kept, source, { ...opts, sqlDefault });
    if (opts.signal?.aborted) return;

    // A call through an inherited method resolves only when the files declaring the caller's supertypes are in the
    // set too, and those often don't mention the rule's name. Follow them, a few levels deep, within a budget.
    const names = new Map<string, ReturnType<typeof typeNames>>();
    const namesOf = (p: string) => {
      if (!names.has(p)) names.set(p, typeNames(docs.get(p)!));
      return names.get(p)!;
    };
    const declaring = new Map<string, Promise<string[]>>();
    const tried = new Set<string>(kept);
    let budget = MAX_SUPERTYPE_FILES;
    const withSupertypes = async (j: Job, start: string[]): Promise<string[]> => {
      const languages = (FAMILY[j.language] ?? [j.language]).filter((l) => opts.enabled.has(l) && DECLARES[l]);
      const set = new Set(start);
      if (!languages.length) return [...set];
      const looked = new Set<string>();
      for (let round = 0; round < SUPERTYPE_ROUNDS; round++) {
        const declared = new Set([...set].flatMap((p) => namesOf(p).declared));
        const wanted = [...new Set([...set].flatMap((p) => namesOf(p).supertypes))].filter((n) => !declared.has(n) && !looked.has(n));
        if (!wanted.length) break;
        const found: string[] = [];
        for (const n of wanted) {
          looked.add(n);
          const key = `${n}\0${languages.join()}`;
          if (!declaring.has(key)) declaring.set(key, filesDeclaring(root, rev, n, languages).catch(() => []));
          for (const p of await declaring.get(key)!) if (allowed(p) && !set.has(p)) found.push(p);
        }
        const load = [...new Set(found)].filter((p) => !tried.has(p)).slice(0, budget);
        budget -= load.length;
        for (const p of load) tried.add(p);
        for (const [p, ir] of await loadDocs(root, rev, load, source, { ...opts, sqlDefault })) docs.set(p, ir);
        if (opts.signal?.aborted) return [...set];
        const added = found.filter((p) => docs.has(p) && !set.has(p));
        if (!added.length) break;
        for (const p of added) set.add(p);
      }
      return [...set];
    };

    const searchedOf = new Map<Job, { searched: string[]; paths: string[] }>();
    for (const j of sideJobs) {
      const searched = mentions.get(j)!.filter((p) => docs.has(p));
      searchedOf.set(j, { searched, paths: await withSupertypes(j, searched) });
      if (opts.signal?.aborted) return;
    }

    // One query per language family builds the call graph once for all its rules, over every file any of them needs.
    const groups = new Map<string, Job[]>();
    for (const j of sideJobs) {
      const key = familyOf(j.language, opts.enabled).join();
      groups.set(key, [...(groups.get(key) ?? []), j]);
    }
    for (const group of groups.values()) {
      const union = [...new Set(group.flatMap((j) => searchedOf.get(j)!.paths))];
      let answers: Map<string, LdCallersOf> | undefined;
      if (union.length) {
        try {
          const names = [...new Set(group.map((j) => j.rule.name))];
          const documents = union.map((p) => ({ path: p, ir: docs.get(p)! }));
          answers = new Map((await source.distiller.callers(group[0].language, documents, names, opts.signal)).map((a) => [a.name, a]));
        } catch {
          if (opts.signal?.aborted) return;
          continue; // these rules stay without callers
        }
      }
      for (const j of group) {
        const { searched, paths } = searchedOf.get(j)!;
        const answer = answers?.get(j.rule.name);
        if (paths.length && !answer) continue;
        // Each rule reports only calls in the files its own search covered, so its counts say where it looked.
        const own = new Set(paths);
        const inOwn = (e: LdCallEdge) => own.has(e.caller.file_path);
        const rulePath = side === 'before' ? (j.file.oldPath ?? j.file.path) : j.file.path;
        const callers = answer ? toCallers(answer.callers.filter((e) => inOwn(e) && reaches(e, rulePath)), j.rule.name, rulePath) : [];
        const possible = (e: LdCallEdge) => inOwn(e) && (!bindsByImport(j) || viaPathAlias(e));
        const unresolved = answer ? toCallers(answer.unresolved.filter(possible), j.rule.name, rulePath) : [];
        const related = paths.length - searched.length;
        j.rule.callers = {
          side,
          callers,
          ...(unresolved.length ? { unresolved } : {}),
          searched: searched.length,
          mentioned: mentions.get(j)!.length,
          ...(related ? { related } : {}),
          ...(j.target ? { target: j.target } : {}),
        };
        done.add(j.file);
      }
    }
  }
  for (const f of done) opts.onChange(f);
  if (!opts.signal?.aborted) {
    await findSheetLinks(session, source, { ...opts, maxFiles: max });
  }
}

/** RuleIR of `paths` at `rev` (or in the working tree), from the shared cache; unreadable or too large files are skipped. */
async function loadDocs(
  root: string,
  rev: string | undefined,
  paths: string[],
  source: RuleIrSource,
  opts: CallersOptions & { sqlDefault: LogicLanguage },
): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  const shas = rev ? await blobsAt(root, rev, paths).catch(() => new Map<string, string>()) : undefined;
  for (const p of paths) {
    if (opts.signal?.aborted) break;
    const byName = logicLanguageOf(p);
    if (!byName || (!opts.enabled.has(byName) && !(isSqlScript(p) && SQL_DIALECTS.some((d) => opts.enabled.has(d))))) continue;
    try {
      let sha: string | undefined;
      let read: () => Promise<Buffer>;
      if (shas) {
        sha = shas.get(p);
        const blob = sha;
        read = () => readBlob(root, blob!, MAX_FILE_BYTES);
      } else {
        const side = await workingSide(root, p, MAX_FILE_BYTES);
        if (!('sha' in side)) continue;
        sha = side.sha;
        read = side.read;
      }
      if (!sha) continue;
      // A script's dialect from its own text; one that shows none is read in the change's dialect.
      const lang = isSqlScript(p) ? ((await blobDialect(source.distiller, { sha, read }, opts.signal)) ?? opts.sqlDefault) : byName;
      if (!opts.enabled.has(lang)) continue;
      out.set(p, await source.get(lang, sha, p, read, opts.signal));
    } catch (e) {
      if (opts.signal?.aborted) break;
      if (!(e instanceof BlobTooLargeError)) continue; // one file that can't be read or distilled doesn't stop the rest
    }
  }
  return out;
}

/**
 * A top-level TypeScript, JavaScript, or Python function outside a class is reached only through its module or an
 * import/require, which LogicDistillery resolves (namespace imports and re-exports included). A call it can't resolve
 * is to a local function or parameter of that name, or a method on an untyped object (`obj.helper()`), so it is never
 * a possible caller, unless it was imported through a TypeScript/JavaScript path alias (`@/util/helper`).
 */
const bindsByImport = (j: Job) =>
  (j.language === 'typescript' || j.language === 'javascript' || j.language === 'python') && !j.rule.name.includes('.');
const viaPathAlias = (e: LdCallEdge) => /is a path alias/.test(e.resolution.reason ?? '');

/**
 * Whether a resolved call reaches the rule in `rulePath`. A query by name returns the calls of every rule with that name
 * (its last segment) in any file, so two modules' own `run` functions would share their callers; each call's resolved
 * target names its file. A call with no target file is kept.
 */
export function reaches(e: LdCallEdge, rulePath: string): boolean {
  if (e.resolution.status === 'table') {
    const files = [
      ...(e.resolution.file_path ? [e.resolution.file_path] : []),
      ...(e.resolution.triggers ?? []).map((t) => t.file_path).filter((p): p is string => !!p),
    ];
    return !files.length || files.includes(rulePath);
  }
  const targets = e.resolution.target ? [e.resolution.target] : (e.resolution.targets ?? []);
  const files = targets.map((t) => t.file_path).filter((p): p is string => !!p);
  return !files.length || files.includes(rulePath);
}

/** One entry per calling rule and line, leaving out the rule calling itself. Also used for the unresolved calls. */
export function toCallers(edges: LdCallEdge[], ruleName: string, rulePath: string): RuleCaller[] {
  const out: RuleCaller[] = [];
  const seen = new Set<string>();
  for (const e of edges) {
    if (e.caller.qualified_name === ruleName && e.caller.file_path === rulePath) continue;
    const line = e.line ?? e.caller.start_line;
    const via =
      e.resolution.status === 'candidates' && e.resolution.via
        ? e.resolution.via
        : e.resolution.status === 'table' && e.resolution.table
          ? e.resolution.access
            ? `${e.resolution.access.toUpperCase()} ${e.resolution.table}`
            : e.resolution.table
          : undefined;
    const key = `${e.caller.file_path}\0${e.caller.qualified_name}\0${line}\0${via ?? ''}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      name: e.caller.qualified_name,
      path: e.caller.file_path,
      line,
      ...(via ? { via } : {}),
      ...(e.resolution.status === 'unresolved' && e.resolution.reason ? { reason: e.resolution.reason } : {}),
    });
  }
  return out.sort((a, b) => a.path.localeCompare(b.path) || a.line - b.line);
}
