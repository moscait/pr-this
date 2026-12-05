// LogicDistillery modules, downloaded on first use and verified against checksums pinned here.
// LogicDistillery is free to use but may not be redistributed, so PR This never ships these files: each user's copy
// comes straight from the official release. The release's own manifest is not trusted; only these pins are.

import * as path from 'path';
import { PinnedStore, type PinnedFile } from '../core/pinned';
import type { LogicLanguage } from '../shared/types';

/** The release the pins below come from. */
export const LOGIC_RELEASE = '0.1.11';
/** What the release's modules report as `default_distiller_version`; results are cached per distiller version. */
export const DISTILLER_VERSION = '1.8.0';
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
  java: pin('logic-distillery-java.wasm', '50da8e2b0b3b381bec464913fd0a8d81204ecb7cafea170497f0cb2cd65a11dd', 1922813),
  python: pin('logic-distillery-python.wasm', '5c3f5f2fd11b51893ebcbcd09ba4d444f2458a130e01746d466bf5ac3fccd065', 1934931),
  javascript: pin('logic-distillery-javascript.wasm', '88acbef73ddef701523b8077e1a3441683755584fd8ab38ba381f252abef4993', 1896108),
  typescript: pin('logic-distillery-typescript.wasm', 'aacfab04e98faf740119eb6c264db3a51789a766a49461797d9baa755b81328e', 4329300),
  csharp: pin('logic-distillery-csharp.wasm', '5bbc435ec9d9b35672540bfe79036120ec965c65c6bc569af4c9d1f294e825d3', 8790472),
  xlsx: pin('logic-distillery-xlsx.wasm', '1375857a3e13ce3f1d9040546e565145650c0568c498eba4dafa0b1aebebdbd1', 1676447),
  postgresql: pin('logic-distillery-postgresql.wasm', '01572219db7f92f9f58ba2b2166e927457fa487089c8eb7dd1d494525c74f648', 16575202),
  mysql: pin('logic-distillery-mysql.wasm', '089dff2565cf3331c785173246d1573c4d78702be37ba5129dc27497a73f6122', 1486294),
  tsql: pin('logic-distillery-tsql.wasm', '10f83bbef722e2527e0b8d3061fa81a232c872c80d693ae576de74e106d6b969', 11804083),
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
