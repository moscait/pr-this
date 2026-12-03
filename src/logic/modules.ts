// LogicDistillery modules, downloaded on first use and verified against checksums pinned here.
// LogicDistillery is free to use but may not be redistributed, so PR This never ships these files: each user's copy
// comes straight from the official release. The release's own manifest is not trusted; only these pins are.

import * as path from 'path';
import { PinnedStore, type PinnedFile } from '../core/pinned';
import type { LogicLanguage } from '../shared/types';

/** The release the pins below come from. */
export const LOGIC_RELEASE = '0.1.6';
/** What the release's modules report as `default_distiller_version`; results are cached per distiller version. */
export const DISTILLER_VERSION = '1.7.0';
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
  loader: pin('distiller.mjs', '0aa1b660070e644cd52e2d8309477437e4ef5ea590e91a851fcefe8a28a3c695', 6370),
  java: pin('logic-distillery-java.wasm', '352e0563a626858f66d25e377a407f15ff63921d83010599d849c33c151efaf7', 1690525),
  python: pin('logic-distillery-python.wasm', 'fd95b4cc755d9ba037891e1caac999c48e7a88f80fff8bd2a0efbb9aa67bc7cc', 1711520),
  javascript: pin('logic-distillery-javascript.wasm', 'fa7cfba3ffc089a3d7e7143d3904002e6a457270c126659c541c6b6bdf71f5a7', 1677102),
  typescript: pin('logic-distillery-typescript.wasm', '83818fc23de642d24af471601b1e6b7121232dcfcfa460895b106ec9e9cb65a1', 4110294),
  csharp: pin('logic-distillery-csharp.wasm', '8b8eaafb230d70ccd806fc6070b7b93ca18b8e7cc9a12009ac647d58b99c9b7c', 8590226),
  tsql: pin('logic-distillery-tsql.wasm', '809cf99c13600a9f036ba5a622127635f4b1a683549019e7010d08cf5a8410fa', 11610642),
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
