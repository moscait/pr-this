import * as vscode from 'vscode';

/**
 * Before 1.0 metrics used tree-sitter grammars of their own (`grammars/`) and cached results apart (`metrics/`). Both
 * now come from LogicDistillery, so the old folders are only taking space.
 */
export function removeOldMetricsStorage(ctx: vscode.ExtensionContext): void {
  for (const dir of ['grammars', 'metrics']) {
    void vscode.workspace.fs.delete(vscode.Uri.joinPath(ctx.globalStorageUri, dir), { recursive: true, useTrash: false }).then(undefined, () => undefined);
  }
}
