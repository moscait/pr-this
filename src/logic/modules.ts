// LogicDistillery modules, downloaded on first use and verified against checksums pinned here.
// LogicDistillery is free to use but may not be redistributed, so PR This never ships these files: each user's copy
// comes straight from the official release. The release's own manifest is not trusted; only these pins are.

import * as path from 'path';
import { PinnedStore, type PinnedFile } from '../core/pinned';
import type { LogicLanguage } from '../shared/types';

/** The release the pins below come from. */
export const LOGIC_RELEASE = '0.1.15';
/** What the release's modules report as `default_distiller_version`; results are cached per distiller version. */
export const DISTILLER_VERSION = '1.10.0';
/**
 * The commit logic summary schema the pinned release answers `commit_changes` with. Stored summaries of any other
 * schema are rebuilt: a schema can change while the distiller version stays the same.
 */
export const COMMIT_LOGIC_SCHEMA = 'commit-logic/2';
/** The module ABI the loader and modules speak. */
export const LOGIC_ABI = 2;

export type LogicFileId = LogicLanguage | 'loader';

const release = (file: string) => `https://github.com/moscait/logic-distillery-releases/releases/download/v${LOGIC_RELEASE}/${file}`;
const pin = (file: string, sha256: string, bytes: number): PinnedFile => ({ file, url: release(file), sha256, bytes });

/**
 * To move to a new release: change `LOGIC_RELEASE`, then each file's SHA-256 and size together (`SHA256SUMS` in the
 * release lists the checksums; check them with `shasum -a 256 <file>` after downloading), and `DISTILLER_VERSION`.
 */
export const LOGIC_FILES: Record<LogicFileId, PinnedFile> = {
  loader: pin('distiller.mjs', '2d46a78d8df0f5ad692d61142f3530ec5d072be7c75838cb2a354546ccf5b6c8', 10417),
  java: pin('logic-distillery-java.wasm', 'cfb74fd7b834a0e36590ff0d9673979e685e34f4fc2360f259af490a60b0e083', 1958020),
  python: pin('logic-distillery-python.wasm', '78165ef27ff3f86cc73529ab99cea62d49c7c3cc4a0140dcb4d367742c0cf7c7', 1970138),
  javascript: pin('logic-distillery-javascript.wasm', '60b4a2d5c75d5c38d8dd6b7cc281f764038a316091134d41375a5e61dbbdebde', 1951912),
  typescript: pin('logic-distillery-typescript.wasm', '7354903636258da63f4e43a417c4df85995343887b5997bf24ffb8c8067af092', 4385120),
  csharp: pin('logic-distillery-csharp.wasm', '14ecb69027238eb291ff010ebdbca63d15882aa34ffc0ac873fe05a4b7cd4275', 8825679),
  xlsx: pin('logic-distillery-xlsx.wasm', '0be2554ef2f8c4e6ca54e308b1fcf86216e7e724d93213a8bcb3a0652fc75a6e', 1730190),
  postgresql: pin('logic-distillery-postgresql.wasm', 'a0b8a297514d95c3b62b81f2acf9582f70b382ad3faa0b325520cd78bf581d89', 16628969),
  mysql: pin('logic-distillery-mysql.wasm', '1d3d3c35d2dc76e266e23ac7f21710cc3ad815a01b055e1365535f40410d0b3d', 1539992),
  tsql: pin('logic-distillery-tsql.wasm', '0b2b8e1f536283f61924709cbd4237c6472c8ddd774ef0bea8fca5dd68e97897', 11839274),
};

export const LOGIC_LANGUAGES: readonly LogicLanguage[] = ['java', 'python', 'javascript', 'typescript', 'csharp', 'tsql', 'postgresql', 'mysql', 'xlsx'];

/** The LogicDistillery languages named in any of `values` (setting values, so anything may be there), in a fixed order. */
export function pickLanguages(...values: unknown[]): LogicLanguage[] {
  const named = new Set(values.flatMap((v) => (Array.isArray(v) ? v : [])));
  return LOGIC_LANGUAGES.filter((l) => named.has(l));
}

export { LOGIC_LANGUAGE_LABELS, logicLanguageOf } from '../shared/logic';

export class LogicError extends Error {}

/** A language's module couldn't be downloaded, verified or loaded: every file in that language fails the same way. */
export class LogicModuleError extends LogicError {}

/** Downloaded modules, kept per release so moving to a new release never mixes files. */
export class LogicModuleStore extends PinnedStore<LogicFileId> {
  constructor(dir: string, fetchImpl: typeof fetch = fetch) {
    super(path.join(dir, `v${LOGIC_RELEASE}`), LOGIC_FILES, 'LogicDistillery module', (message) => new LogicModuleError(message), fetchImpl);
  }
}
