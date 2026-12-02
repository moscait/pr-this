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
    qualified_name: string;
    change: 'added' | 'removed' | 'modified' | 'reformatted';
    before_lines?: LdSpan | null;
    after_lines?: LdSpan | null;
    before_pseudocode?: string | null;
    after_pseudocode?: string | null;
  }[];
  outside_rules?: LdHunk[];
}

export type WorkerRequest =
  /** Compile a language's module. `loader` is the verified source of `distiller.mjs`, `wasm` the verified module. */
  | { id: number; op: 'load'; language: LogicLanguage; loader: string; wasm: Uint8Array }
  /** Distill one file's text; answers with its RuleIR as JSON text. */
  | { id: number; op: 'distill'; language: LogicLanguage; filePath: string; source: string }
  /** Compare two RuleIR documents (JSON text; absent for a side the file did not exist on). */
  | { id: number; op: 'changedRules'; language: LogicLanguage; before?: string; after?: string; hunks: LdHunk[] };

export type WorkerResponse =
  | { id: number; ok: true; result: unknown }
  | { id: number; ok: false; error: string };

/** What a `load` answers with. */
export interface LoadResult {
  abiVersion: number;
  distillerVersion: string;
}
