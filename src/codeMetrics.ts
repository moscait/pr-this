import * as vscode from 'vscode';
import type { MetricsLanguage } from './shared/types';
import { LOGIC_LANGUAGES } from './logic/modules';

/** Languages the user turned code metrics on for (`prThis.metrics.languages`); empty by default. */
export function enabledMetricsLanguages(): Set<MetricsLanguage> {
  const v = vscode.workspace.getConfiguration('prThis').get<unknown>('metrics.languages', []);
  return new Set(Array.isArray(v) ? LOGIC_LANGUAGES.filter((l) => v.includes(l)) : []);
}

/**
 * Before 0.9 metrics used tree-sitter grammars of their own (`grammars/`) and cached results apart (`metrics/`). Both
 * now come from LogicDistillery, so the old folders are only taking space.
 */
export function removeOldMetricsStorage(ctx: vscode.ExtensionContext): void {
  for (const dir of ['grammars', 'metrics']) {
    void vscode.workspace.fs.delete(vscode.Uri.joinPath(ctx.globalStorageUri, dir), { recursive: true, useTrash: false }).then(undefined, () => undefined);
  }
}
