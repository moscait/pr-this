import * as vscode from 'vscode';
import type { LogicLanguage } from './shared/types';
import { WorkerDistiller } from './logic/client';
import { LOGIC_LANGUAGES, LogicModuleStore } from './logic/modules';
import { RuleIrCache, RuleIrSource } from './logic/ruleIr';
import { SessionLogic } from './logic/session';
import { SessionMetrics } from './metrics/session';

/** Languages the user turned LogicDistillery on for (`prThis.logic.languages`); empty by default. */
export function enabledLogicLanguages(): Set<LogicLanguage> {
  const v = vscode.workspace.getConfiguration('prThis').get<unknown>('logic.languages', []);
  return new Set(Array.isArray(v) ? LOGIC_LANGUAGES.filter((l) => v.includes(l)) : []);
}

/**
 * Logic facts and code metrics both come from LogicDistillery: one worker, one set of modules and one RuleIR cache,
 * in the extension's global storage and shared by every workspace. The worker starts on first use.
 */
export function createLogicDistillery(ctx: vscode.ExtensionContext): { logic: SessionLogic; metrics: SessionMetrics; dispose: () => void } {
  const distiller = new WorkerDistiller(
    vscode.Uri.joinPath(ctx.extensionUri, 'dist', 'logicWorker.js').fsPath,
    new LogicModuleStore(vscode.Uri.joinPath(ctx.globalStorageUri, 'logic-distillery').fsPath),
  );
  const source = new RuleIrSource(distiller, new RuleIrCache(vscode.Uri.joinPath(ctx.globalStorageUri, 'logic').fsPath));
  return {
    logic: new SessionLogic(source),
    metrics: new SessionMetrics(source),
    dispose: () => distiller.dispose(),
  };
}
