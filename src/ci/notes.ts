// PR This CI bundles stored as git notes (refs/notes/pr-this): one note per commit, holding the signed bundles filed
// under it (the commit's own, and those of pull-request ranges it heads). See docs/design/ci-precompute.md.

import { spawn } from 'child_process';
import * as zlib from 'zlib';
import type { CiBundle } from '../shared/ciBundle';
import { verifyBundle, type SignedBundle } from './sign';

export const NOTES_REF = 'refs/notes/pr-this';
export const NOTE_FORMAT = 'pr-this-ci-note/1';

/** A note's content, gzip-compressed in the note's blob. */
export interface CiNote {
  format: typeof NOTE_FORMAT;
  bundles: SignedBundle[];
}

/** A note larger than this (compressed) is not read. */
const MAX_NOTE_BYTES = 64 * 1024 * 1024;

/** Committer used for notes commits when the machine has no git identity (CI runners often don't). */
const RUNNER_IDENTITY = { name: 'pr-this-ci', email: 'pr-this-ci@localhost' };

class GitError extends Error {}

function run(cwd: string, args: string[], opts: { input?: Buffer; okCodes?: number[]; env?: NodeJS.ProcessEnv } = {}): Promise<{ code: number; stdout: Buffer }> {
  return new Promise((resolve, reject) => {
    const child = spawn('git', ['-c', 'core.quotepath=false', ...args], { cwd, env: { ...process.env, GIT_PAGER: 'cat', GIT_TERMINAL_PROMPT: '0', ...opts.env } });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let size = 0;
    child.stdout.on('data', (d: Buffer) => {
      size += d.length;
      if (size > MAX_NOTE_BYTES) child.kill();
      else out.push(d);
    });
    child.stderr.on('data', (d: Buffer) => err.push(d));
    child.on('error', (e) => reject(new GitError(e.message)));
    child.on('close', (code) => {
      if (size > MAX_NOTE_BYTES) return reject(new GitError('git output too large'));
      if (code === 0 || opts.okCodes?.includes(code ?? -1)) return resolve({ code: code ?? 0, stdout: Buffer.concat(out) });
      reject(new GitError(Buffer.concat(err).toString('utf8').trim() || `git ${args[0]} failed`));
    });
    child.stdin.end(opts.input);
  });
}

/** The commit a bundle is filed under: the commit itself, or a range's head. */
export function noteCommit(b: CiBundle): string {
  return b.target.kind === 'commit' ? b.target.sha : b.target.head;
}

/** Bundles that answer the same question (same target, same LogicDistillery version) replace each other. */
function identity(b: CiBundle): string {
  const t = b.target.kind === 'commit' ? `commit ${b.target.sha}` : `range ${b.target.mergeBase}..${b.target.head}`;
  return `${t} ${b.logic?.distiller}`;
}

function parsePayload(s: SignedBundle): CiBundle | undefined {
  try {
    const b = JSON.parse(s.payload) as CiBundle;
    return b?.target ? b : undefined;
  } catch {
    return undefined;
  }
}

/** The signed bundles in a commit's note, unverified; none when there is no note or it isn't one of ours. */
export async function readNote(root: string, commit: string, ref = NOTES_REF): Promise<SignedBundle[]> {
  const listed = await run(root, ['notes', `--ref=${ref}`, 'list', commit], { okCodes: [1] });
  const blob = listed.stdout.toString('utf8').trim();
  if (listed.code !== 0 || !/^[0-9a-f]{40,64}$/.test(blob)) return [];
  const raw = (await run(root, ['cat-file', 'blob', blob])).stdout;
  let note: CiNote;
  try {
    const text = raw[0] === 0x1f && raw[1] === 0x8b ? zlib.gunzipSync(raw, { maxOutputLength: MAX_NOTE_BYTES * 8 }).toString('utf8') : raw.toString('utf8');
    note = JSON.parse(text) as CiNote;
  } catch {
    return [];
  }
  if (note?.format !== NOTE_FORMAT || !Array.isArray(note.bundles)) return [];
  return note.bundles.filter((b) => b && typeof b === 'object');
}

/** The bundles in a commit's note that verify against the trusted keys, and why the others were rejected. */
export async function readVerified(root: string, commit: string, trusted: readonly string[], ref = NOTES_REF): Promise<{ bundles: CiBundle[]; rejected: string[] }> {
  const bundles: CiBundle[] = [];
  const rejected: string[] = [];
  for (const s of await readNote(root, commit, ref)) {
    const v = verifyBundle(s, trusted);
    if (v.ok) bundles.push(v.bundle);
    else rejected.push(v.reason);
  }
  return { bundles, rejected };
}

async function identityEnv(root: string): Promise<NodeJS.ProcessEnv> {
  const email = await run(root, ['config', 'user.email'], { okCodes: [1] });
  if (email.stdout.toString('utf8').trim()) return {};
  const { name, email: mail } = RUNNER_IDENTITY;
  return { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: mail, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: mail };
}

/**
 * Files a signed bundle in its commit's note, in the local notes ref, replacing a bundle for the same target and
 * LogicDistillery version and keeping the others. The blob is stored as is (`-C`), so git never rewrites it.
 */
export async function writeNote(root: string, signed: SignedBundle, ref = NOTES_REF): Promise<string> {
  const bundle = parsePayload(signed);
  if (!bundle) throw new Error('Not a signed bundle');
  const commit = noteCommit(bundle);
  const kept = (await readNote(root, commit, ref)).filter((s) => {
    const b = parsePayload(s);
    return b && identity(b) !== identity(bundle);
  });
  const note: CiNote = { format: NOTE_FORMAT, bundles: [...kept, signed] };
  const data = zlib.gzipSync(Buffer.from(JSON.stringify(note), 'utf8'), { level: 9 });
  const blob = (await run(root, ['hash-object', '-w', '--stdin'], { input: data })).stdout.toString('utf8').trim();
  await run(root, ['notes', `--ref=${ref}`, 'add', '-f', '-C', blob, commit], { env: await identityEnv(root) });
  return commit;
}

const REJECTED = /\[rejected\]|non-fast-forward|fetch first|stale info|failed to update ref|cannot lock ref/i;

/**
 * Files a signed bundle and pushes the notes ref to `remote`. The local notes ref is first reset to the remote's, so
 * the push is a fast-forward; if another runner pushed in between, it fetches and files the bundle again.
 */
export async function publishNote(root: string, signed: SignedBundle, remote: string, ref = NOTES_REF, attempts = 8): Promise<string> {
  for (let i = 1; ; i++) {
    // Fails when the remote has no notes yet (or can't be reached, which the push below then reports).
    await run(root, ['fetch', '--quiet', remote, `+${ref}:${ref}`], { okCodes: [1, 128] });
    const commit = await writeNote(root, signed, ref);
    try {
      await run(root, ['push', '--quiet', remote, `${ref}:${ref}`]);
      return commit;
    } catch (e) {
      if (i >= attempts || !REJECTED.test((e as Error).message)) throw e;
      // Runners that collided would collide again: wait a random, growing while before the next try.
      await new Promise((r) => setTimeout(r, Math.random() * 200 * i));
    }
  }
}
