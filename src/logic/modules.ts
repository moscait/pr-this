// LogicDistillery modules, downloaded on first use and verified against checksums pinned here.
// LogicDistillery is free to use but may not be redistributed, so PR This never ships these files: each user's copy
// comes straight from the official release. The release's own manifest is not trusted; only these pins are.

import * as path from 'path';
import { PinnedStore, type PinnedFile } from '../core/pinned';
import type { LogicLanguage } from '../shared/types';

/** The release the pins below come from. */
export const LOGIC_RELEASE = '0.1.9';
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
  loader: pin('distiller.mjs', '97408c163b51d7d6ba705cdd4fefa9b67703b0196fa0e09888cbcccc947a7675', 6842),
  java: pin('logic-distillery-java.wasm', 'bdbf3d290926abd4ac73fa4e39d60a482288b515f0d2d71654682e2fb92cb2a4', 1753614),
  python: pin('logic-distillery-python.wasm', '7790f83aae30fc9e2a736e0ea4dae9c5e8a32ca844b41c610133016848e4f6b7', 1774609),
  javascript: pin('logic-distillery-javascript.wasm', 'fb4e2c94258ff16422f496b2aa5a88d2e7f8c8c3193216f0297d206952f298e8', 1740191),
  typescript: pin('logic-distillery-typescript.wasm', 'cef9b444def211a07539a464c938175445320e4999c3d1b7820d433e70ff8c0e', 4173383),
  csharp: pin('logic-distillery-csharp.wasm', 'ae560ed078e1138ba2365e23d410bc8f7e05870a1f827abdda7caca6c60a2c19', 8653315),
  xlsx: pin('logic-distillery-xlsx.wasm', '7d9c43ac4a17daaa6f917efc44edf4188c9dd690ebf690c6928aac4cab50833a', 1569094),
  tsql: pin('logic-distillery-tsql.wasm', '3cdacc734171489f0bb6f21d1c3a85d833608739601a13b94754f76e6ec70a70', 11673731),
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
