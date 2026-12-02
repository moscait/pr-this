// Tree-sitter grammars for code metrics, downloaded on first use and verified against pinned checksums.
// The extension ships without them so it stays small; nothing is downloaded until the user turns a language on.

import * as path from 'path';
import { PinnedStore, type PinnedFile } from '../core/pinned';
import type { MetricsLanguage } from '../shared/types';

export type GrammarId = 'java' | 'javascript' | 'typescript' | 'tsx' | 'c_sharp';

export interface GrammarSource extends PinnedFile {
  /** Grammar release the file comes from. */
  version: string;
}

const release = (repo: string, version: string, file: string) =>
  `https://github.com/tree-sitter/${repo}/releases/download/v${version}/${file}`;

/**
 * Official release assets of each grammar. The checksums match the `.wasm` files in the same versions of the npm
 * packages (`tree-sitter-java`, …), so both sources agree. To update one, change the version, then the URL's file
 * size and SHA-256 together (`shasum -a 256 <file>`), and bump `METRICS_VERSION` in `./measure.ts`.
 */
export const GRAMMARS: Record<GrammarId, GrammarSource> = {
  java: {
    version: '0.23.5',
    file: 'tree-sitter-java.wasm',
    url: release('tree-sitter-java', '0.23.5', 'tree-sitter-java.wasm'),
    sha256: '4fdeac4ca6ca089f06c6f7e562abcac1733cd465728cc7031ebb73c2019122c4',
    bytes: 414641,
  },
  javascript: {
    version: '0.25.0',
    file: 'tree-sitter-javascript.wasm',
    url: release('tree-sitter-javascript', '0.25.0', 'tree-sitter-javascript.wasm'),
    sha256: '5fb488d0cabb4775a594bab85682de5ad6ce83c0d6ac997a9f82dd084d571240',
    bytes: 411770,
  },
  typescript: {
    version: '0.23.2',
    file: 'tree-sitter-typescript.wasm',
    url: release('tree-sitter-typescript', '0.23.2', 'tree-sitter-typescript.wasm'),
    sha256: '778025db5a8be0e70f8ccc3671e486dfeddd048c25d9e8a70c26de2e1bf6f97d',
    bytes: 1413849,
  },
  tsx: {
    version: '0.23.2',
    file: 'tree-sitter-tsx.wasm',
    url: release('tree-sitter-typescript', '0.23.2', 'tree-sitter-tsx.wasm'),
    sha256: '79e5da75ea62855a0cd67177685f0164eac87d5f630b3cbe1e0a099751ad30f8',
    bytes: 1445638,
  },
  c_sharp: {
    version: '0.23.5',
    file: 'tree-sitter-c_sharp.wasm',
    url: release('tree-sitter-c-sharp', '0.23.5', 'tree-sitter-c_sharp.wasm'),
    sha256: '6f69e1cae44e1c32c1eccc170dc5a9778fb94ff716f71113fe1f8c4299aa2f40',
    bytes: 5350581,
  },
};

export const LANGUAGE_LABELS: Record<MetricsLanguage, string> = {
  java: 'Java',
  javascript: 'JavaScript',
  typescript: 'TypeScript',
  csharp: 'C#',
};

const EXTENSIONS: Record<string, { language: MetricsLanguage; grammar: GrammarId }> = {
  '.java': { language: 'java', grammar: 'java' },
  '.js': { language: 'javascript', grammar: 'javascript' },
  '.mjs': { language: 'javascript', grammar: 'javascript' },
  '.cjs': { language: 'javascript', grammar: 'javascript' },
  '.jsx': { language: 'javascript', grammar: 'javascript' },
  '.ts': { language: 'typescript', grammar: 'typescript' },
  '.mts': { language: 'typescript', grammar: 'typescript' },
  '.cts': { language: 'typescript', grammar: 'typescript' },
  '.tsx': { language: 'typescript', grammar: 'tsx' },
  '.cs': { language: 'csharp', grammar: 'c_sharp' },
};

/** The language and grammar for a path, by extension; undefined when metrics don't cover it. `.d.ts` files hold no code. */
export function languageOf(filePath: string): { language: MetricsLanguage; grammar: GrammarId } | undefined {
  const lower = filePath.toLowerCase();
  if (/\.d\.[cm]?ts$/.test(lower)) return undefined;
  return EXTENSIONS[path.posix.extname(lower)];
}

export class GrammarError extends Error {}

/**
 * Downloads grammars into `dir` once and hands out their bytes. A cached file is checked against its checksum each
 * time it is loaded, so a damaged or replaced file is downloaded again instead of being run.
 */
export class GrammarStore extends PinnedStore<GrammarId> {
  constructor(dir: string, fetchImpl: typeof fetch = fetch) {
    super(dir, GRAMMARS, 'parser', (message) => new GrammarError(message), fetchImpl);
  }
}
