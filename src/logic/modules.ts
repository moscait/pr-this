// LogicDistillery modules, downloaded on first use and verified against checksums pinned here.
// LogicDistillery is free to use but may not be redistributed, so PR This never ships these files: each user's copy
// comes straight from the official release. The release's own manifest is not trusted; only these pins are.

import * as path from 'path';
import { PinnedStore, type PinnedFile } from '../core/pinned';
import type { LogicLanguage } from '../shared/types';

/** The release the pins below come from. */
export const LOGIC_RELEASE = '0.1.10';
/** What the release's modules report as `default_distiller_version`; results are cached per distiller version. */
export const DISTILLER_VERSION = '1.7.0';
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
  loader: pin('distiller.mjs', 'a0a5720f9657f431420ac5578ce42b9ed220f701b6ebe9eade5c1fcfff619242', 6907),
  java: pin('logic-distillery-java.wasm', '5e78f662074666462b205a9a3248910356fed60cbc1cfe2006794e5c3a0a931f', 1772427),
  python: pin('logic-distillery-python.wasm', 'c694e8b2ec2a72685a09ae2340f406a50df408ad4320de4b4478caf50d75edae', 1793422),
  javascript: pin('logic-distillery-javascript.wasm', '500e73793d9dd8309a49336529c1d323f447555abeaab0c8945c2eb6ebbc37a4', 1759020),
  typescript: pin('logic-distillery-typescript.wasm', '10786f8ed7eceb45725749b595c8b2dd9bddca3261e0cace3e254ac7856ccc2f', 4192212),
  csharp: pin('logic-distillery-csharp.wasm', '58f004570c8e675cb7fc2806d05504f9ae7bd41635e6e4cb6f20cc711dd8475b', 8672144),
  xlsx: pin('logic-distillery-xlsx.wasm', 'fdd3de91d725451ed095d927aa664d9ce1d56527d0144c12aca18a640d95d8c3', 1582154),
  tsql: pin('logic-distillery-tsql.wasm', '15cde3ecdef5c9217f3cf006c61b5064fc668ea22d3264f36936879c4476fc5f', 11692560),
};

export const LOGIC_LANGUAGES: readonly LogicLanguage[] = ['java', 'python', 'javascript', 'typescript', 'csharp', 'tsql', 'xlsx'];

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
