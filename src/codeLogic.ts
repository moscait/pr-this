import * as vscode from 'vscode';
import type { LogicLanguage, LogicSuggest } from './shared/types';
import { WorkerDistiller } from './logic/client';
import { LOGIC_FILES, LOGIC_LANGUAGES, LogicModuleStore, pickLanguages } from './logic/modules';
import { RuleIrCache, RuleIrSource } from './logic/ruleIr';
import { SessionLogic } from './logic/session';
import { SessionMetrics } from './metrics/session';

/** One setting turns LogicDistillery on per language, for both logic changes and code metrics. */
export const LANGUAGES_SETTING = 'prThis.logicDistillery.languages';
/** The two settings it replaced in 1.0. */
const OLD_SETTINGS = ['logic.languages', 'metrics.languages'] as const;

const newKey = LANGUAGES_SETTING.slice('prThis.'.length);

/** Languages the user turned LogicDistillery on for; empty by default. */
export function enabledLanguages(): Set<LogicLanguage> {
  const c = vscode.workspace.getConfiguration('prThis');
  const now = c.inspect<unknown>(newKey)?.globalValue;
  if (now !== undefined) return new Set(pickLanguages(now));
  // Not moved yet (or moving failed): what the two old settings turned on.
  return new Set(pickLanguages(...OLD_SETTINGS.map((k) => c.inspect<unknown>(k)?.globalValue)));
}

/** Turns LogicDistillery on for `languages` as well as those already on, in the user settings. */
export async function enableLanguages(languages: readonly LogicLanguage[]): Promise<void> {
  const next = pickLanguages([...enabledLanguages(), ...languages]);
  await vscode.workspace.getConfiguration('prThis').update(newKey, next, vscode.ConfigurationTarget.Global);
}

/** Languages the user asked never to be suggested again; kept per computer (global state that isn't synced). */
const DISMISSED_KEY = 'prThis.logicSuggest.dismissed';

export async function dismissSuggestions(ctx: vscode.ExtensionContext, languages: readonly LogicLanguage[]): Promise<void> {
  await ctx.globalState.update(DISMISSED_KEY, pickLanguages([...dismissedSuggestions(ctx), ...languages]));
}

function dismissedSuggestions(ctx: vscode.ExtensionContext): LogicLanguage[] {
  return pickLanguages(ctx.globalState.get<unknown>(DISMISSED_KEY));
}

/** What the Change Lens's banner may suggest turning on. PR This only runs in trusted workspaces. */
export async function logicSuggest(ctx: vscode.ExtensionContext, isDownloaded: (l: LogicLanguage) => Promise<boolean>): Promise<LogicSuggest> {
  const downloadBytes: LogicSuggest['downloadBytes'] = {};
  await Promise.all(
    LOGIC_LANGUAGES.map(async (l) => {
      if (!(await isDownloaded(l).catch(() => false))) downloadBytes[l] = LOGIC_FILES[l].bytes;
    }),
  );
  return { dismissed: dismissedSuggestions(ctx), downloadBytes };
}

/**
 * Moves `prThis.logic.languages` and `prThis.metrics.languages` into `prThis.logicDistillery.languages` once: every
 * language either one turned on, since both features now come from the same module. Then removes the old ones.
 */
export async function migrateLanguageSettings(): Promise<void> {
  const c = vscode.workspace.getConfiguration('prThis');
  const old = OLD_SETTINGS.map((k) => c.inspect<unknown>(k)?.globalValue);
  if (old.every((v) => v === undefined)) return;
  try {
    if (c.inspect<unknown>(newKey)?.globalValue === undefined) {
      await c.update(newKey, pickLanguages(...old), vscode.ConfigurationTarget.Global);
    }
    for (const k of OLD_SETTINGS) await c.update(k, undefined, vscode.ConfigurationTarget.Global);
  } catch {
    /* settings file not writable: enabledLanguages() keeps reading the old settings */
  }
}

/**
 * Logic facts and code metrics both come from LogicDistillery: one worker, one set of modules and one RuleIR cache,
 * in the extension's global storage and shared by every workspace. The worker starts on first use.
 */
export function createLogicDistillery(ctx: vscode.ExtensionContext): { logic: SessionLogic; metrics: SessionMetrics; source: RuleIrSource; dispose: () => void } {
  const distiller = new WorkerDistiller(
    vscode.Uri.joinPath(ctx.extensionUri, 'dist', 'logicWorker.js').fsPath,
    new LogicModuleStore(vscode.Uri.joinPath(ctx.globalStorageUri, 'logic-distillery').fsPath),
  );
  const source = new RuleIrSource(distiller, new RuleIrCache(vscode.Uri.joinPath(ctx.globalStorageUri, 'logic').fsPath));
  return {
    logic: new SessionLogic(source),
    metrics: new SessionMetrics(source),
    source,
    dispose: () => distiller.dispose(),
  };
}
