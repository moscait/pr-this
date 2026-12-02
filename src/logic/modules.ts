// LogicDistillery modules, downloaded on first use and verified against checksums pinned here.
// LogicDistillery is free to use but may not be redistributed, so PR This never ships these files: each user's copy
// comes straight from the official release. The release's own manifest is not trusted; only these pins are.

import * as path from 'path';
import { PinnedStore, type PinnedFile } from '../core/pinned';
import type { LogicLanguage } from '../shared/types';

/** The release the pins below come from. */
export const LOGIC_RELEASE = '0.1.1';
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
  java: pin('logic-distillery-java.wasm', 'dea4a9e3fc94a6fafc8d35e8f510241a7f1ff096500f91a81e6598c3775e26ee', 1361803),
  python: pin('logic-distillery-python.wasm', 'ac689e6a0f34abc27a364299278da4dd8cc24d460e3865f4eb72672be8272727', 1387935),
  typescript: pin('logic-distillery-typescript.wasm', '98cd9b52ee9db2f31576729f7f2c77f0f67218367020802b9da03d28d9f0f08a', 3787706),
  csharp: pin('logic-distillery-csharp.wasm', 'b3e75369396e334db6da3bf3e2d225b7403b300b7491ac789af348446409dcf7', 8262581),
  tsql: pin('logic-distillery-tsql.wasm', 'bb16a1c7d77c0206fdb07b4ea0faa870d585b72d7ee913c8b1edf030894a87c6', 11315187),
};

export const LOGIC_LANGUAGES: readonly LogicLanguage[] = ['java', 'python', 'typescript', 'csharp', 'tsql'];

export const LOGIC_LANGUAGE_LABELS: Record<LogicLanguage, string> = {
  java: 'Java',
  python: 'Python',
  typescript: 'TypeScript',
  csharp: 'C#',
  tsql: 'T-SQL',
};

const EXTENSIONS: Record<string, LogicLanguage> = {
  '.java': 'java',
  '.py': 'python',
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.cs': 'csharp',
  '.sql': 'tsql',
};

/** The LogicDistillery language for a file path, if any module reads it. */
export function logicLanguageOf(p: string): LogicLanguage | undefined {
  if (p.endsWith('.d.ts')) return undefined;
  return EXTENSIONS[path.extname(p).toLowerCase()];
}

export class LogicError extends Error {}

/** A language's module couldn't be downloaded, verified or loaded: every file in that language fails the same way. */
export class LogicModuleError extends LogicError {}

/** Downloaded modules, kept per release so moving to a new release never mixes files. */
export class LogicModuleStore extends PinnedStore<LogicFileId> {
  constructor(dir: string, fetchImpl: typeof fetch = fetch) {
    super(path.join(dir, `v${LOGIC_RELEASE}`), LOGIC_FILES, 'LogicDistillery module', (message) => new LogicModuleError(message), fetchImpl);
  }
}
