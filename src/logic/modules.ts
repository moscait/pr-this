// LogicDistillery modules, downloaded on first use and verified against checksums pinned here.
// LogicDistillery is free to use but may not be redistributed, so PR This never ships these files: each user's copy
// comes straight from the official release. The release's own manifest is not trusted; only these pins are.

import * as path from 'path';
import { PinnedStore, type PinnedFile } from '../core/pinned';
import type { LogicLanguage } from '../shared/types';

/** The release the pins below come from. */
export const LOGIC_RELEASE = '0.1.14';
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
  java: pin('logic-distillery-java.wasm', 'efcd92100aebdff76b2677c71baa21927a9790dca86c850aa1005e72d77f0f8c', 1957684),
  python: pin('logic-distillery-python.wasm', '11ff573f0e4ed9cb73bb18a79f0edb9a853226534feeb18f09cacc856b7754ae', 1969786),
  javascript: pin('logic-distillery-javascript.wasm', 'e196b0f0607f49d50942c728322ca46aa2c08b3b44840011ad5291ee4244dd6b', 1951560),
  typescript: pin('logic-distillery-typescript.wasm', '86be9d5b444fe09a0e39c027cc2a9a7d451a3f56f4a3dc03fae81ce9ac664a0f', 4384784),
  csharp: pin('logic-distillery-csharp.wasm', 'f8c73825037b9ea43c1529a6a851a9e459e9a7ae3226637b0b729820e790cc60', 8825343),
  xlsx: pin('logic-distillery-xlsx.wasm', 'f6a6658d8a16257c8c092a20c2b0cfa742d41bbd10ba773a40e86d8b42af5832', 1729417),
  postgresql: pin('logic-distillery-postgresql.wasm', '59c25be42d7a426438782c75d693b1f3a3529551c1f56cb2c2291620a53107d3', 16628564),
  mysql: pin('logic-distillery-mysql.wasm', 'df2293b13b11d6ad8425d09dfc1f2e1b1ba6b0a89d4f33c6f51322cf24e5ebb7', 1539640),
  tsql: pin('logic-distillery-tsql.wasm', '8126595961e9d87b1af341c3b56d24109256841c1efd747fcb9c1f4df73dd625', 11838938),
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
