// LogicDistillery modules, downloaded on first use and verified against checksums pinned here.
// LogicDistillery is free to use but may not be redistributed, so PR This never ships these files: each user's copy
// comes straight from the official release. The release's own manifest is not trusted; only these pins are.

import * as path from 'path';
import { PinnedStore, type PinnedFile } from '../core/pinned';
import type { LogicLanguage } from '../shared/types';

/** The release the pins below come from. */
export const LOGIC_RELEASE = '0.1.3';
/** What the release's modules report as `default_distiller_version`; results are cached per distiller version. */
export const DISTILLER_VERSION = '1.5.0';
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
  loader: pin('distiller.mjs', '2003235603c543794322c28ede71ba9380bdcae86505003212e13dc07741ce46', 5417),
  java: pin('logic-distillery-java.wasm', 'e326d0c60dc1ce4f0898bfa1f12fcd213855c8c1dffd921dafc46e3e53cdb6a3', 1412334),
  python: pin('logic-distillery-python.wasm', '5fe5eb559a866476a439a3aa0c491ed769c296d7876f551e626b68f747d6aa3e', 1438607),
  javascript: pin('logic-distillery-javascript.wasm', 'f62e4602a1f662841379bbce08a51cca7ce827e3d1ead03aa01044828162f1ee', 1406296),
  typescript: pin('logic-distillery-typescript.wasm', '39f6651764b0016cb0eb7b3cfdfb609f20ce2f0bd88a8652a751bfbd97826008', 3839458),
  csharp: pin('logic-distillery-csharp.wasm', '8c9c7d429dbeb6390221c0d5555e0c1fa56bc46db9ac52241bdeed3cc72cb1e2', 8310987),
  tsql: pin('logic-distillery-tsql.wasm', '0259e3eb20bcd7c493d0ae9b88c7d72074be265711c9268fc17dafff93374b42', 11364829),
};

export const LOGIC_LANGUAGES: readonly LogicLanguage[] = ['java', 'python', 'javascript', 'typescript', 'csharp', 'tsql'];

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
