import * as vscode from 'vscode';
import type { LogicLanguage } from './shared/types';
import { WorkerDistiller } from './logic/client';
import { LOGIC_LANGUAGES, LogicModuleStore } from './logic/modules';
import { RuleIrCache, SessionLogic } from './logic/session';

/** Languages the user turned LogicDistillery on for (`prThis.logic.languages`); empty by default. */
export function enabledLogicLanguages(): Set<LogicLanguage> {
  const v = vscode.workspace.getConfiguration('prThis').get<unknown>('logic.languages', []);
  return new Set(Array.isArray(v) ? LOGIC_LANGUAGES.filter((l) => v.includes(l)) : []);
}

/** Modules and results live in the extension's global storage, shared by every workspace. The worker starts on first use. */
export function createSessionLogic(ctx: vscode.ExtensionContext): { logic: SessionLogic; dispose: () => void } {
  const distiller = new WorkerDistiller(
    vscode.Uri.joinPath(ctx.extensionUri, 'dist', 'logicWorker.js').fsPath,
    new LogicModuleStore(vscode.Uri.joinPath(ctx.globalStorageUri, 'logic-distillery').fsPath),
  );
  return {
    logic: new SessionLogic(distiller, new RuleIrCache(vscode.Uri.joinPath(ctx.globalStorageUri, 'logic').fsPath)),
    dispose: () => distiller.dispose(),
  };
}
