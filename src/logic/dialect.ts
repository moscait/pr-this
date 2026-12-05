// Which SQL dialect each `.sql` file is read in (docs/design/sql-dialects.md). LogicDistillery decides a script's dialect
// from its words (`sqlDialect` in the pinned loader); files changed together follow the rule agreed with LogicDistillery
// for commit history, so PR This's commit summaries match its CLI's.

import { sessionSides, type Side } from '../core/sides';
import { decodeTextBuffer } from '../core/utf16';
import { isSqlScript, SQL_DIALECTS } from '../shared/logic';
import type { ChangeSession, DiffFile, LogicLanguage } from '../shared/types';
import type { LogicDistiller } from './client';

/** Dialects decided per blob, so a script is read once however often it is looked at. */
const decidedBlobs = new Map<string, LogicLanguage | null>();
const MAX_REMEMBERED = 10_000;
/** Scripts larger than this aren't distilled, so their dialect doesn't matter. */
const MAX_SCRIPT_BYTES = 1024 * 1024;

/** A blob's dialect, or null when its text shows none more than the others (or isn't text). */
export async function blobDialect(distiller: LogicDistiller, side: Side, signal?: AbortSignal): Promise<LogicLanguage | null> {
  if (!('sha' in side)) return null;
  const known = decidedBlobs.get(side.sha);
  if (known !== undefined) return known;
  // A side that can't be read (too large, gone) decides nothing; a failing loader stops the caller.
  const text = await side.read().then((b) => decodeTextBuffer(b)?.text, () => undefined);
  const dialect = text === undefined ? null : await distiller.sqlDialect(text, signal);
  if (decidedBlobs.size >= MAX_REMEMBERED) decidedBlobs.delete(decidedBlobs.keys().next().value as string);
  decidedBlobs.set(side.sha, dialect);
  return dialect;
}

/**
 * Sets `logicLanguage` on each `.sql` file of `files`, changed together (a commit, a branch comparison, uncommitted
 * changes), by LogicDistillery's rule:
 * 1. Each side's dialect is decided from that side's blob.
 * 2. A file's dialect is its after side's, else its before side's, and both sides are read in it.
 * 3. A file neither side decides takes the dialect most of the other files got by rule 2; on a tie, or with none
 *    decided, T-SQL.
 * If the dialects can't be told (the loader can't be downloaded), files keep reading as T-SQL, as before v0.1.11.
 */
export async function settleSqlDialects(
  distiller: LogicDistiller,
  files: DiffFile[],
  sides: Map<DiffFile, { before: Side; after: Side }>,
  signal?: AbortSignal,
): Promise<void> {
  const scripts = files.filter((f) => isSqlScript(f.path) && sides.has(f));
  if (!scripts.length) return;
  const decided = new Map<DiffFile, LogicLanguage>();
  try {
    for (const f of scripts) {
      const { before, after } = sides.get(f)!;
      const d = (await blobDialect(distiller, after, signal)) ?? (await blobDialect(distiller, before, signal));
      if (d) decided.set(f, d);
    }
  } catch {
    return;
  }
  const counts = SQL_DIALECTS.map((d) => [...decided.values()].filter((x) => x === d).length);
  const best = Math.max(...counts);
  const majority = best > 0 && counts.filter((n) => n === best).length === 1 ? SQL_DIALECTS[counts.indexOf(best)] : 'tsql';
  for (const f of scripts) f.logicLanguage = decided.get(f) ?? majority;
}

/** Settles the `.sql` files of a change whose sides aren't read yet. */
export async function settleSessionDialects(
  distiller: LogicDistiller,
  session: Pick<ChangeSession, 'repoRoot' | 'leftRef' | 'rightRef'>,
  files: DiffFile[],
  signal?: AbortSignal,
): Promise<void> {
  const scripts = files.filter((f) => isSqlScript(f.path));
  if (!scripts.length) return;
  const sides = await sessionSides(session, scripts, MAX_SCRIPT_BYTES).catch(() => undefined);
  if (sides) await settleSqlDialects(distiller, scripts, sides, signal);
}
