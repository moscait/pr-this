// LogicDistillery modules, downloaded on first use and verified against checksums pinned here.
// LogicDistillery is free to use but may not be redistributed, so PR This never ships these files: each user's copy
// comes straight from the official release. The release's own manifest is not trusted; only these pins are.

import * as path from 'path';
import { PinnedStore, type PinnedFile } from '../core/pinned';
import type { LogicLanguage } from '../shared/types';

/** The release the pins below come from. */
export const LOGIC_RELEASE = '0.1.12';
/** What the release's modules report as `default_distiller_version`; results are cached per distiller version. */
export const DISTILLER_VERSION = '1.9.0';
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
  loader: pin('distiller.mjs', '378c9066091abf426569f74abb35cace8f1c53bab7dd5f3faa5a00a6f8a52bdd', 10377),
  java: pin('logic-distillery-java.wasm', '416c390e329254c7476c5874096674df6438f0cd4c112a0b70e9f1579e1eb036', 1949698),
  python: pin('logic-distillery-python.wasm', '22e79861461c0bf260616ecdf8f0563703b5939b43204bae55cd7b7eb8d03da9', 1961816),
  javascript: pin('logic-distillery-javascript.wasm', '9618797bbf5bfc838802ae4b336b85de34e73c8507a14aa283dabba3c6211710', 1922993),
  typescript: pin('logic-distillery-typescript.wasm', '274332bf91fbc066d44afa25478311c518535bbe84f89c1b0926b04200915af9', 4356185),
  csharp: pin('logic-distillery-csharp.wasm', '0a78dcfe9a773cf9013e475b7d92d9cd029a782b62af6a6601125d62a279882b', 8817357),
  xlsx: pin('logic-distillery-xlsx.wasm', 'e488be96e4b3b751d74964ecb3249a9de07c9dd138e3bd9e4881420c6e40992c', 1721447),
  postgresql: pin('logic-distillery-postgresql.wasm', 'ee91091486c6ef2621d06541afad34bc20a153be512a452778fd342172cc897c', 16620594),
  mysql: pin('logic-distillery-mysql.wasm', '5a01bd92bf29f4613336c7d0068cfb0f0fc4e16353cd53948087181d4576d3e0', 1531670),
  tsql: pin('logic-distillery-tsql.wasm', '24e644ad58d7dae5aae1cf871f2be8c0025c4949e8f17ff390eb06d51bf913e4', 11830952),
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
