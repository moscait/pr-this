// Messages between the extension host and the LogicDistillery worker thread.

import type { LogicLanguage } from '../shared/types';

/** A changed line range as LogicDistillery's `changed_rules` query takes and returns it. */
export interface LdHunk {
  old_start: number;
  old_lines: number;
  new_start: number;
  new_lines: number;
}

/** Where a workbook rule lives. */
export interface LdCells {
  sheet: string;
  range: string;
}

export interface LdSpan {
  start_line: number;
  end_line: number;
}

/** LogicDistillery's `changed_rules` result (ABI 2). */
export interface LdChangedRules {
  file_path?: string;
  rules: {
    /** Stable identity (kind, qualified name, parameter types), from v0.1.6. */
    rule_key?: string;
    qualified_name: string;
    change: 'added' | 'removed' | 'modified' | 'reformatted';
    before_lines?: LdSpan | null;
    after_lines?: LdSpan | null;
    before_pseudocode?: string | null;
    after_pseudocode?: string | null;
    /** Workbooks: the cells the rule covers on each side. */
    before_cells?: LdCells | null;
    after_cells?: LdCells | null;
  }[];
  /** Workbooks: whether any cell that isn't a formula changed. */
  data_changed?: boolean;
  /** Changed field declarations (Java and C#), from v0.1.6. */
  fields?: {
    qualified_name: string;
    change: 'added' | 'removed' | 'modified' | 'reformatted';
    before_lines?: LdSpan | null;
    after_lines?: LdSpan | null;
    before_declaration?: string | null;
    after_declaration?: string | null;
  }[];
  outside_rules?: LdHunk[];
}

/** A rule as LogicDistillery's call graph refers to it. */
export interface LdRuleRef {
  qualified_name: string;
  file_path: string;
  start_line: number;
}

/** One call in LogicDistillery's `callers` result (ABI 2). */
export interface LdCallEdge {
  caller: LdRuleRef;
  line?: number;
  call: string;
  /** `reason`: why an unresolved call's target is unknown. */
  resolution: {
    status: string;
    via?: string;
    reason?: string;
    target?: LdRuleRef;
    targets?: LdRuleRef[];
    /** For `status === 'table'` (writes reaching a table trigger): table name, SQL verb, schema file, and fired triggers. */
    table?: string;
    access?: string;
    file_path?: string;
    triggers?: LdRuleRef[];
  };
}

/** A `.sql` file's dialect, as LogicDistillery decides it; `null` when its text shows none more than the others. */
export type SqlDialectAnswer = 'tsql' | 'postgresql' | 'mysql' | null;

/** One rule's entry in the `callers` query's `names` form (v0.1.10), in request order. */
export interface LdCallersOf {
  name: string;
  /** Calls that resolve to the rule. */
  callers: LdCallEdge[];
  /** Calls with the rule's method name whose target couldn't be determined: they may reach it. */
  unresolved: LdCallEdge[];
}

type LdChange = 'added' | 'removed' | 'modified' | 'reformatted';

/** LogicDistillery's commit logic summary (its docs/COMMIT_LOGIC.md): `commit-logic/1` from v0.1.7, `/2` from v0.1.9. */
export interface LdCommitLogic {
  /** `COMMIT_LOGIC_SCHEMA` for the pinned release. */
  schema: string;
  distiller_version: string;
  files: {
    path: string;
    old_path?: string | null;
    language: string;
    /** `previous_rule_key` (commit-logic/2): the rule's key before the commit, when it changed (a parameter-type change). */
    rules: { rule_key: string; previous_rule_key?: string; qualified_name: string; change: LdChange }[];
    fields?: { qualified_name: string; change: LdChange }[];
    outside_rules: number;
    data_changed?: boolean;
  }[];
  moved: { rule_key: string; qualified_name: string; from: string; to: string; change: 'unchanged' | 'modified' }[];
  cosmetic: boolean;
  complete: boolean;
  undescribed: string[];
}

/** One file of a `commit_changes` request: RuleIR as JSON text, absent for a side the file didn't exist on. */
export interface LdCommitFile {
  path: string;
  old_path?: string;
  language: LogicLanguage;
  before?: string;
  after?: string;
  /** Left out for a workbook, whose diff is binary: every rule is compared. */
  hunks?: LdHunk[];
}

/** A file's text, or a binary file's bytes as base64 (workbooks). */
export type DistillSource = string | { base64: string };

export type WorkerRequest =
  /** Compile a language's module. `loader` is the verified source of `distiller.mjs`, `wasm` the verified module. */
  | { id: number; op: 'load'; language: LogicLanguage; loader: string; wasm: Uint8Array }
  /** Distill one file's text; answers with its RuleIR as JSON text. */
  /** Which SQL dialect's module reads a `.sql` file's text: `sqlDialect` from the verified loader (v0.1.11). */
  | { id: number; op: 'sqlDialect'; loader: string; text: string }
  | { id: number; op: 'distill'; language: LogicLanguage; filePath: string; source: DistillSource }
  /** Compare two RuleIR documents (JSON text; absent for a side the file did not exist on). */
  | { id: number; op: 'changedRules'; language: LogicLanguage; before?: string; after?: string; hunks: LdHunk[] }
  /** Calls that resolve to the rule `name`, across `documents` (RuleIR as JSON text, each with the path it is at now). */
  | { id: number; op: 'callers'; language: LogicLanguage; documents: { path: string; ir: string }[]; names: string[] }
  /** Calls made by the rule `name` (optionally scoped to `filePath`, v0.1.14), across `documents`. */
  | { id: number; op: 'calls'; language: LogicLanguage; documents: { path: string; ir: string }[]; name: string; filePath?: string }
  /** A commit's logic summary from every changed file at once; answers with the summary only. Any loaded module can. */
  | { id: number; op: 'commitChanges'; language: LogicLanguage; files: LdCommitFile[]; undescribed: string[] };

export type WorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

/** What a `load` answers with. */
export interface LoadResult {
  abiVersion: number;
  distillerVersion: string;
}
