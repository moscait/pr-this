// The two versions of a changed file, read by content hash so results can be cached per version. Shared by code
// metrics and logic facts, which both look at each changed file before and after.

import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import type { ChangeSession, DiffFile } from '../shared/types';
import { EMPTY_TREE, git, gitBuffer } from './git';

/** The id git gives this content as a blob: the same as `git hash-object`, without starting a process. */
export function gitBlobSha(content: Buffer): string {
  return createHash('sha1').update(`blob ${content.length}\0`).update(content).digest('hex');
}

/** One side of a changed file: its content (read lazily), absent, or too large to read. */
export type Side = { sha: string; read: () => Promise<Buffer> } | { missing: true } | { tooLarge: true };

/** Blob ids of `paths` at `ref`, in one git call; paths missing at that ref are left out. */
export async function blobsAt(root: string, ref: string, paths: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>();
  if (!paths.length || ref === EMPTY_TREE) return out;
  const list = await git(root, ['--literal-pathspecs', 'ls-tree', '-z', ref, '--', ...paths]);
  for (const entry of list.split('\0')) {
    const m = /^\d+ blob ([0-9a-f]{40,64})\t(.*)$/s.exec(entry);
    if (m) out.set(m[2], m[1]);
  }
  return out;
}

/** Reads a blob's exact bytes, refusing one over `maxBytes` before reading it. */
export class BlobTooLargeError extends Error {}

export async function readBlob(root: string, sha: string, maxBytes: number): Promise<Buffer> {
  const size = Number((await git(root, ['cat-file', '-s', sha])).trim());
  if (size > maxBytes) throw new BlobTooLargeError(`blob ${sha} is ${size} bytes`);
  return gitBuffer(root, ['cat-file', 'blob', sha]);
}

/** The working-tree side: the file on disk now. Symlinks are not followed. */
export async function workingSide(root: string, rel: string, maxBytes: number): Promise<Side> {
  const full = path.join(root, rel);
  try {
    const st = await fs.lstat(full);
    if (st.isSymbolicLink() || !st.isFile()) return { missing: true };
    if (st.size > maxBytes) return { tooLarge: true };
    const content = await fs.readFile(full);
    return { sha: gitBlobSha(content), read: async () => content };
  } catch {
    return { missing: true };
  }
}

/** Reads the before and after side of each of `files` in a session: from git, or from disk for uncommitted changes. */
export async function sessionSides(
  session: Pick<ChangeSession, 'repoRoot' | 'leftRef' | 'rightRef'>,
  files: DiffFile[],
  maxBytes: number | ((f: DiffFile) => number),
): Promise<Map<DiffFile, { before: Side; after: Side }>> {
  const limit = (f: DiffFile) => (typeof maxBytes === 'number' ? maxBytes : maxBytes(f));
  const root = session.repoRoot;
  const beforePaths = files.filter((f) => f.status !== 'added').map((f) => f.oldPath ?? f.path);
  const afterPaths = files.filter((f) => f.status !== 'deleted').map((f) => f.path);
  const before = await blobsAt(root, session.leftRef, beforePaths);
  const after = session.rightRef ? await blobsAt(root, session.rightRef, afterPaths) : new Map<string, string>();
  const fromGit = (sha: string, f: DiffFile): Side => ({ sha, read: () => readBlob(root, sha, limit(f)) });

  const out = new Map<DiffFile, { before: Side; after: Side }>();
  for (const f of files) {
    const oldP = f.oldPath ?? f.path;
    const beforeSide: Side = f.status === 'added' || !before.has(oldP) ? { missing: true } : fromGit(before.get(oldP)!, f);
    const afterSide: Side =
      f.status === 'deleted'
        ? { missing: true }
        : session.rightRef
          ? after.has(f.path)
            ? fromGit(after.get(f.path)!, f)
            : { missing: true }
          : await workingSide(root, f.path, limit(f));
    out.set(f, { before: beforeSide, after: afterSide });
  }
  return out;
}
