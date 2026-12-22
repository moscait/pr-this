// What a lock file alone doesn't show about where packages come from: pip's index, Go's GOPRIVATE and NuGet's
// package sources, read from the environment and configuration files on this computer (never from the network).
// When in doubt the answer makes packages private, so they are not sent.

import { promises as fs } from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { SourceContext } from './parse';

export interface ContextEnv {
  env: NodeJS.ProcessEnv;
  home: string;
  platform: NodeJS.Platform;
  readFile: (file: string) => Promise<string>;
}

const defaultEnv = (): ContextEnv => ({ env: process.env, home: os.homedir(), platform: process.platform, readFile: (f) => fs.readFile(f, 'utf8') });

const isMissing = (e: unknown) => (e as NodeJS.ErrnoException)?.code === 'ENOENT' || (e as NodeJS.ErrnoException)?.code === 'ENOTDIR';

/** The text of `file`, undefined when it doesn't exist; any other failure is thrown. */
async function optional(read: ContextEnv['readFile'], file: string): Promise<string | undefined> {
  try {
    return await read(file);
  } catch (e) {
    if (isMissing(e)) return undefined;
    throw e;
  }
}

const PYPI = /^https?:\/\/pypi\.(org|python\.org)\/simple\/?$/;

/** Whether pip is set up with an index other than PyPI, or with extra sources. Unreadable configuration counts as yes. */
export async function pipOtherIndex(c: ContextEnv): Promise<boolean> {
  const fromEnv = [c.env.PIP_INDEX_URL, c.env.PIP_EXTRA_INDEX_URL, c.env.PIP_FIND_LINKS].filter((v): v is string => !!v?.trim());
  if (fromEnv.some((v) => v.split(/\s+/).some((u) => u && !PYPI.test(u)))) return true;
  const files =
    c.platform === 'win32'
      ? [path.join(c.env.APPDATA ?? path.join(c.home, 'AppData', 'Roaming'), 'pip', 'pip.ini'), path.join(c.home, 'pip', 'pip.ini'), path.join(c.env.ProgramData ?? 'C:\\ProgramData', 'pip', 'pip.ini')]
      : [
          path.join(c.env.XDG_CONFIG_HOME ?? path.join(c.home, '.config'), 'pip', 'pip.conf'),
          path.join(c.home, '.pip', 'pip.conf'),
          ...(c.platform === 'darwin' ? [path.join(c.home, 'Library', 'Application Support', 'pip', 'pip.conf')] : []),
          '/etc/pip.conf',
          '/etc/xdg/pip/pip.conf',
        ];
  if (c.env.PIP_CONFIG_FILE) files.push(c.env.PIP_CONFIG_FILE);
  for (const f of files) {
    let text: string | undefined;
    try {
      text = await optional(c.readFile, f);
    } catch {
      return true;
    }
    if (!text) continue;
    for (const m of text.matchAll(/^\s*(index-url|extra-index-url|find-links)\s*[=:]\s*(.+)$/gim)) {
      if (m[2].split(/\s+/).some((u) => u && !PYPI.test(u))) return true;
    }
  }
  return false;
}

/** GOPRIVATE, GONOPROXY and GONOSUMDB patterns, from the environment or Go's own env file; undefined when unreadable. */
export async function goPrivatePatterns(c: ContextEnv): Promise<string[] | undefined> {
  const keys = ['GOPRIVATE', 'GONOPROXY', 'GONOSUMDB'] as const;
  const fileValues: Record<string, string> = {};
  const envFile =
    c.env.GOENV ??
    (c.platform === 'win32'
      ? path.join(c.env.APPDATA ?? path.join(c.home, 'AppData', 'Roaming'), 'go', 'env')
      : c.platform === 'darwin'
        ? path.join(c.home, 'Library', 'Application Support', 'go', 'env')
        : path.join(c.env.XDG_CONFIG_HOME ?? path.join(c.home, '.config'), 'go', 'env'));
  if (envFile !== 'off') {
    let text: string | undefined;
    try {
      text = await optional(c.readFile, envFile);
    } catch {
      return undefined;
    }
    for (const line of (text ?? '').split(/\r?\n/)) {
      const m = /^\s*([A-Z0-9_]+)\s*=\s*(.*)$/.exec(line);
      if (m) fileValues[m[1]] = m[2].trim();
    }
  }
  const out: string[] = [];
  for (const k of keys) {
    const v = c.env[k] !== undefined ? c.env[k]! : fileValues[k] ?? '';
    out.push(...v.split(',').map((p) => p.trim()).filter(Boolean));
  }
  return [...new Set(out)];
}

const NUGET_ORG = /^https:\/\/(api|www)\.nuget\.org(\/|$)/i;

/**
 * The `value` of each `<add>` in a NuGet.Config's `<packageSources>`, read in one pass from left to right as an XML
 * parser would, so a comment hides exactly what it hides there (stripping comments with a regex first can join pieces
 * into new ones). `undefined` for a comment that never ends: the caller then treats the file as listing another source.
 */
export function nugetSourceValues(text: string): string[] | undefined {
  const out: string[] = [];
  let inSources = false;
  const tag = /<!--|<(\/?)packageSources\b[^>]*>|<add\b[^>]*>/gi;
  for (let m = tag.exec(text); m; m = tag.exec(text)) {
    const t = m[0];
    if (t === '<!--') {
      const end = text.indexOf('-->', tag.lastIndex);
      if (end < 0) return undefined;
      tag.lastIndex = end + 3;
    } else if (m[1] !== undefined) {
      inSources = !m[1] && !t.endsWith('/>');
    } else if (inSources) {
      const v = /\bvalue\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(t);
      if (v) out.push(v[1] ?? v[2]);
    }
  }
  return out;
}

/** Whether any of the NuGet.Config files lists a package source other than nuget.org. Unreadable counts as yes. */
export async function nugetOtherSource(c: ContextEnv, repoRoot: string, projectDirs: string[]): Promise<boolean> {
  const dirs = new Set<string>([repoRoot]);
  // NuGet reads a NuGet.Config in the project's folder and each folder above it.
  for (const d of projectDirs) {
    for (let cur = path.join(repoRoot, d); cur.startsWith(repoRoot); cur = path.dirname(cur)) {
      dirs.add(cur);
      if (cur === repoRoot) break;
    }
  }
  const files = [...dirs].flatMap((d) => ['NuGet.Config', 'nuget.config', 'NuGet.config'].map((n) => path.join(d, n)));
  files.push(
    c.platform === 'win32'
      ? path.join(c.env.APPDATA ?? path.join(c.home, 'AppData', 'Roaming'), 'NuGet', 'NuGet.Config')
      : path.join(c.home, '.nuget', 'NuGet', 'NuGet.Config'),
  );
  for (const f of files) {
    let text: string | undefined;
    try {
      text = await optional(c.readFile, f);
    } catch {
      return true;
    }
    if (!text) continue;
    const values = nugetSourceValues(text);
    if (!values || values.some((v) => !NUGET_ORG.test(v))) return true;
  }
  return false;
}

/** Everything `parseDepFile` needs, for the dependency files in a change. Only what those files' ecosystems use is read. */
export async function sourceContext(
  repoRoot: string,
  needs: { pip: boolean; go: boolean; nuget: boolean; nugetDirs: string[] },
  c: ContextEnv = defaultEnv(),
): Promise<SourceContext> {
  const [pip, go, nuget] = await Promise.all([
    needs.pip ? pipOtherIndex(c) : Promise.resolve(true),
    needs.go ? goPrivatePatterns(c) : Promise.resolve(undefined),
    needs.nuget ? nugetOtherSource(c, repoRoot, needs.nugetDirs) : Promise.resolve(true),
  ]);
  return { pipOtherIndex: pip, goPrivate: go, nugetOtherSource: nuget };
}
