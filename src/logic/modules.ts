// LogicDistillery modules, downloaded on first use and verified against checksums pinned here.
// LogicDistillery is free to use but may not be redistributed, so PR This never ships these files: each user's copy
// comes straight from the official release. The release's own manifest is not trusted; only these pins are.

import * as path from 'path';
import { PinnedStore, type PinnedFile } from '../core/pinned';
import type { LogicLanguage } from '../shared/types';

/** The release the pins below come from. */
export const LOGIC_RELEASE = '0.1.2';
/** What the release's modules report as `default_distiller_version`; results are cached per distiller version. */
export const DISTILLER_VERSION = '1.4.0';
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
  java: pin('logic-distillery-java.wasm', '6b804f081dbe7e1538e9b5a61543d51005a6c2a1eb74d26d605f636aa543c0a2', 1361803),
  python: pin('logic-distillery-python.wasm', '2f34fe95adea27f551da8f7b1771c9cc44d22200f430a0267246282b68e73874', 1387935),
  javascript: pin('logic-distillery-javascript.wasm', 'b18d5c9d02f7469819779d7ccf364a2b037ddcd1f03b50cc9b14e54808941917', 1355620),
  typescript: pin('logic-distillery-typescript.wasm', 'a32607b208d9b9e0ea7694cde763a9d684570a63f0785f74d172c72b4ec4499f', 3788788),
  csharp: pin('logic-distillery-csharp.wasm', 'c45f5a34a126c865dc2ed5302e827ccf19551dbc712abafb9e75bfc357e491d5', 8262581),
  tsql: pin('logic-distillery-tsql.wasm', 'b1be71e6bf214d6aac3ff91f7ca85b417c8243fc0474743fd73ca00eadb9e513', 11315203),
};

export const LOGIC_LANGUAGES: readonly LogicLanguage[] = ['java', 'python', 'javascript', 'typescript', 'csharp', 'tsql'];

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
