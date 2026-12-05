// LogicDistillery modules, downloaded on first use and verified against checksums pinned here.
// LogicDistillery is free to use but may not be redistributed, so PR This never ships these files: each user's copy
// comes straight from the official release. The release's own manifest is not trusted; only these pins are.

import * as path from 'path';
import { PinnedStore, type PinnedFile } from '../core/pinned';
import type { LogicLanguage } from '../shared/types';

/** The release the pins below come from. */
export const LOGIC_RELEASE = '0.1.13';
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
  loader: pin('distiller.mjs', '378c9066091abf426569f74abb35cace8f1c53bab7dd5f3faa5a00a6f8a52bdd', 10377),
  java: pin('logic-distillery-java.wasm', 'aeb3bbd82c06394949441319c08ec249d71cbed34d9851168dd5798631fe7044', 1955637),
  python: pin('logic-distillery-python.wasm', 'beb1fb68fef5c2e08bb178ea771d809b27fe8e55a68374768da6449a336e44bc', 1967723),
  javascript: pin('logic-distillery-javascript.wasm', 'e053664bc5111988724e7645dc7d32d20a733d1d0776c135342c9291b4e9af28', 1949529),
  typescript: pin('logic-distillery-typescript.wasm', 'e2c1e2f018efb900b2524eede90d0b582690a000e2ed23df97345cfe4c69f352', 4382721),
  csharp: pin('logic-distillery-csharp.wasm', '36a694939a8d89d9f503be56f40b35de18aed22d70510e4368684f4998c6e1bd', 8823280),
  xlsx: pin('logic-distillery-xlsx.wasm', '093bedfd3049f1331ebb99d2b20d392d7c80fcb832c51bea128f7dea1505b436', 1727370),
  postgresql: pin('logic-distillery-postgresql.wasm', 'af1cae4ac5da3ca1fc28f8e8994aaa4218da14a0cd588e768c9cc0c1a3c0c501', 16626517),
  mysql: pin('logic-distillery-mysql.wasm', 'b18e4d014438691758c32006e1f8a29156c213616958104f2d7aac3cdee2fe92', 1537593),
  tsql: pin('logic-distillery-tsql.wasm', '28022b5c7a8d987faf07bc2e128ebedfde877cf1090fc7e407332ce319469568', 11836875),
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
