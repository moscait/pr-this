// LogicDistillery modules, downloaded on first use and verified against checksums pinned here.
// LogicDistillery is free to use but may not be redistributed, so PR This never ships these files: each user's copy
// comes straight from the official release. The release's own manifest is not trusted; only these pins are.

import * as path from 'path';
import { PinnedStore, type PinnedFile } from '../core/pinned';
import type { LogicLanguage } from '../shared/types';

/** The release the pins below come from. */
export const LOGIC_RELEASE = '0.1.4';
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
  java: pin('logic-distillery-java.wasm', 'df58bbcd5c83ba6f331746980646c3df51e2bedb05c45b5c4e19afcd1a99c66b', 1412334),
  python: pin('logic-distillery-python.wasm', '6c100e7d939d6423ce4cb5c98de0628a69eab0269c7961169ab5a89f3fafc80c', 1438607),
  javascript: pin('logic-distillery-javascript.wasm', 'a7dedfcd7ece2101dc502e71f3b42d5b6d64616f68472727baeb1e0681e07ee6', 1406296),
  typescript: pin('logic-distillery-typescript.wasm', 'b1e7d1aad19a0a7e51cc35185d69c61ba57df69d769663cfd5ec43dbbb7ce1a5', 3839474),
  csharp: pin('logic-distillery-csharp.wasm', '65ca8dac8da951439cc7ad4eecc1f08e2003f318be1590e49fdf006412a1c872', 8310987),
  tsql: pin('logic-distillery-tsql.wasm', '942affe34f6bd977a0851c41bcddf33a885d1c6f832bafb506202c053185d072', 11364845),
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
