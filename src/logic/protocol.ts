// Messages between the extension host and the LogicDistillery worker thread.

import type { LogicLanguage } from '../shared/types';

/** A changed line range as LogicDistillery's `changed_rules` query takes and returns it. */
export interface LdHunk {
  old_start: number;
  old_lines: number;
  new_start: number;
  new_lines: number;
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
  }[];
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
  resolution: { status: string; via?: string; target?: LdRuleRef; targets?: LdRuleRef[] };
}

export type WorkerRequest =
  /** Compile a language's module. `loader` is the verified source of `distiller.mjs`, `wasm` the verified module. */
  | { id: number; op: 'load'; language: LogicLanguage; loader: string; wasm: Uint8Array }
  /** Distill one file's text; answers with its RuleIR as JSON text. */
  | { id: number; op: 'distill'; language: LogicLanguage; filePath: string; source: string }
  /** Compare two RuleIR documents (JSON text; absent for a side the file did not exist on). */
  | { id: number; op: 'changedRules'; language: LogicLanguage; before?: string; after?: string; hunks: LdHunk[] }
  /** Calls that resolve to the rule `name`, across `documents` (RuleIR as JSON text, each with the path it is at now). */
  | { id: number; op: 'callers'; language: LogicLanguage; documents: { path: string; ir: string }[]; name: string };

export type WorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

/** What a `load` answers with. */
export interface LoadResult {
  abiVersion: number;
  distillerVersion: string;
}
