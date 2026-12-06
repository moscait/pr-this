// VS Code settings for reading verified PR This CI bundles (docs/design/ci-precompute.md, "In the extension").

import * as vscode from 'vscode';
import { CiBundleLoader, type CiReaderConfig } from './ci/load';

/** Reads `prThis.ci.*` settings for `repoRoot` (folder-scoped so `.vscode/settings.json` works in multi-root workspaces). */
export function ciReaderConfig(repoRoot?: string): CiReaderConfig {
  const c = vscode.workspace.getConfiguration('prThis', repoRoot ? vscode.Uri.file(repoRoot) : undefined);
  const rawKeys = c.get<unknown>('ci.publicKeys', []);
  const publicKeys = Array.isArray(rawKeys) ? rawKeys.filter((k): k is string => typeof k === 'string').map((k) => k.trim()).filter(Boolean) : [];
  const rawResults = c.get<unknown>('ci.results', 'origin');
  const results = typeof rawResults === 'string' && rawResults.trim() ? rawResults.trim() : 'origin';
  const rawFetch = c.get<unknown>('ci.fetch', 'auto');
  const fetch = rawFetch === 'off' ? 'off' : 'auto';
  const rawAi = c.get<unknown>('ci.ai', 'use');
  const ai = rawAi === 'off' ? 'off' : 'use';
  return { publicKeys, results, fetch, ai };
}

/** Shared loader across open Change Lens panels, throttling `git fetch` of `refs/notes/pr-this` per repository. */
export const ciBundles = new CiBundleLoader();
