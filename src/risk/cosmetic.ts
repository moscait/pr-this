import { logicApplies, type SessionLogic } from '../logic/session';
import { isCosmetic, isDataOnly } from '../shared/logic';
import type { ChangeSession, LogicLanguage } from '../shared/types';

/**
 * True when LogicDistillery finds that every change in the session is cosmetic (layout or comments only, or only a
 * workbook's data or formatting). Any file
 * it can't describe (another language, a language left off, an excluded or secrets file) means the answer is no, so
 * the commit goes to the model as usual. Distills only when every file could pass.
 */
export async function cosmeticOnly(logic: Pick<SessionLogic, 'distill'>, s: ChangeSession, enabled: ReadonlySet<LogicLanguage>, signal?: AbortSignal): Promise<boolean> {
  if (!s.files.length || !s.files.every((f) => logicApplies(f, enabled))) return false;
  await logic.distill(s, { enabled, onChange: () => undefined, signal });
  // A workbook whose formulas, validations and constants are unchanged counts too, even when its data changed.
  return s.files.every((f) => f.logicStatus === 'ready' && !!f.logic && (isCosmetic(f.logic) || isDataOnly(f.logic)));
}
