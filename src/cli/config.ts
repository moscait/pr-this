// The runner's settings, from three layers (docs/design/ci-precompute.md, "Configuration"): defaults, the repository's
// `.pr-this-ci.json` read from its default branch, then the runner's own config, which wins and can set limits.

import * as fs from 'fs';
import { git } from '../core/git';
import { CI_SETTINGS_FILE, parseSettings, resolveSettings, type ResolvedSettings, type RunnerConfig } from '../shared/ciBundle';
import { isSqlScript, logicLanguageOf, SQL_DIALECTS } from '../shared/logic';
import type { LogicLanguage } from '../shared/types';

/** The extension's `prThis.excludeFromAI` default: generated and lock files are never read. */
export const DEFAULT_EXCLUDE: readonly string[] = [
  '**/package-lock.json',
  '**/yarn.lock',
  '**/pnpm-lock.yaml',
  '**/Cargo.lock',
  '**/go.sum',
  '**/poetry.lock',
  '**/*.min.js',
  '**/*.min.css',
  '**/*.map',
  '**/*.snap',
];

const tryGit = (root: string, args: string[]) => git(root, args).then(
  (out) => out.trim(),
  () => undefined,
);

/** The branch the repository's settings come from: the runner's choice, else `origin/HEAD`, `main`, `master` (or `HEAD` in a bare mirror). */
export async function defaultBranch(root: string, configured?: string): Promise<string | undefined> {
  const bareHead =
    !configured && (await tryGit(root, ['rev-parse', '--is-bare-repository'])) === 'true'
      ? await tryGit(root, ['symbolic-ref', '--short', 'HEAD'])
      : undefined;
  const candidates = configured
    ? [configured, `origin/${configured}`]
    : [
        await tryGit(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD']),
        'origin/main',
        'main',
        'origin/master',
        'master',
        bareHead,
      ];
  for (const c of candidates) {
    if (c && (await tryGit(root, ['rev-parse', '--verify', '--quiet', `${c}^{commit}`]))) return c;
  }
  return undefined;
}

/** The LogicDistillery languages of the files in `rev`'s tree. `.sql` files could be any dialect, so they bring all three. */
export async function containedLanguages(root: string, rev: string): Promise<LogicLanguage[]> {
  const out = await git(root, ['ls-tree', '-r', '-z', '--name-only', rev]);
  const found = new Set<LogicLanguage>();
  for (const p of out.split('\0')) {
    if (!p) continue;
    if (isSqlScript(p)) SQL_DIALECTS.forEach((d) => found.add(d));
    else {
      const l = logicLanguageOf(p);
      if (l) found.add(l);
    }
  }
  return [...found];
}

/** Reads the runner's own config file; a file that can't be read or parsed is an error, since its owner wrote it. */
export function readRunnerConfig(file: string): { settings: RunnerConfig; warnings: string[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (e) {
    throw new Error(`Couldn't read the runner config ${file}: ${(e as Error).message}`, { cause: e });
  }
  return parseSettings(raw, file);
}

export interface LoadedSettings {
  settings: ResolvedSettings;
  /** Where the repository's settings were read from, if anywhere. */
  repositoryFile?: string;
  warnings: string[];
}

/**
 * The settings for a run on `rev`. The repository's file is read from its default branch, never from `rev`, so a pull
 * request can't change its own analysis. It can't set `limits` or `defaultBranch`, which belong to the runner.
 */
export async function loadSettings(root: string, rev: string, runner: RunnerConfig = {}): Promise<LoadedSettings> {
  const warnings: string[] = [];
  const branch = await defaultBranch(root, runner.defaultBranch);
  let repository: RunnerConfig | undefined;
  let repositoryFile: string | undefined;
  if (branch) {
    const text = await tryGit(root, ['show', `${branch}:${CI_SETTINGS_FILE}`]);
    if (text !== undefined) {
      repositoryFile = `${branch}:${CI_SETTINGS_FILE}`;
      let raw: unknown;
      try {
        raw = JSON.parse(text);
      } catch {
        warnings.push(`${repositoryFile}: ignored, not valid JSON`);
      }
      if (raw !== undefined) {
        const parsed = parseSettings(raw, repositoryFile);
        warnings.push(...parsed.warnings);
        repository = parsed.settings;
        for (const k of ['limits', 'defaultBranch', 'signingKey', 'aiBaseUrl'] as const) {
          if (repository[k] !== undefined) {
            warnings.push(`${repositoryFile}: ignored ${k}, which only the runner's own config can set`);
            delete repository[k];
          }
        }
      }
    }
  } else {
    warnings.push(`No default branch found, so ${CI_SETTINGS_FILE} isn't read; set defaultBranch in the runner's config`);
  }
  const contained = await containedLanguages(root, rev);
  return { settings: resolveSettings({ repository, runner }, contained, DEFAULT_EXCLUDE), repositoryFile, warnings };
}
