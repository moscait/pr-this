import { execFile } from 'child_process';
import * as fs from 'fs/promises';
import * as path from 'path';
import type { ChangeSession, CommitInfo, DiffFile } from '../shared/types';
import { globToRegExp, isSecretPath, markExcluded, parseDiff, redactFileSecrets, redactSecrets } from './diff';
import { buildImageSide, isImagePath, MAX_PREVIEW_IMAGE_BYTES } from './image';
import { isWorkbook, logicLanguageOf } from '../shared/logic';
import { decodeTextBuffer, decodeUtf16Buffer, diffLinesToHunks, MAX_UTF16_BYTES, MAX_UTF16_FILES } from './utf16';

export const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
/** Sentinel ref indicating the git index (staged content) when reading blobs. */
const INDEX_REF = ':0';
/** Maximum number of image files to inspect metadata for in a session. */
export const MAX_IMAGE_FILES = 100;
/** Untracked files read for a working-tree session; the rest are named in a notice. */
export const MAX_UNTRACKED = 200;
/** Untracked files larger than this are listed but not read. */
export const MAX_UNTRACKED_BYTES = 512 * 1024;
/** Git processes run at once to diff untracked files. */
const UNTRACKED_CONCURRENCY = 8;

/** Map with at most `limit` promises in flight, keeping the order of `items`. */
async function mapLimit<T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

const DEFAULT_GIT_FLAGS = ['-c', 'core.quotepath=false', '-c', 'color.ui=false', '-c', 'core.fsmonitor=false'];

interface RunGitOptions<T extends 'utf8' | 'buffer'> {
  encoding: T;
  okCodes?: number[];
  maxBuffer?: number;
}

function runGit(cwd: string, args: string[], options: RunGitOptions<'buffer'>): Promise<Buffer>;
function runGit(cwd: string, args: string[], options: RunGitOptions<'utf8'>): Promise<string>;
function runGit(
  cwd: string,
  args: string[],
  options: { encoding: 'utf8' | 'buffer'; okCodes?: number[]; maxBuffer?: number },
): Promise<string | Buffer> {
  const { encoding, okCodes = [], maxBuffer = 256 * 1024 * 1024 } = options;
  return new Promise((resolve, reject) => {
    execFile(
      'git',
      [...DEFAULT_GIT_FLAGS, ...args],
      { cwd, encoding, maxBuffer, env: { ...process.env, GIT_PAGER: 'cat', GIT_OPTIONAL_LOCKS: '0' } },
      (err, stdout, stderr) => {
        if (err) {
          const code = (err as NodeJS.ErrnoException & { code?: number | string }).code;
          if (typeof code === 'number' && okCodes.includes(code)) return resolve(stdout);
          if (code === 'ENOENT') return reject(new Error('git executable not found on PATH.'));
          const errStr = Buffer.isBuffer(stderr) ? stderr.toString('utf8') : (stderr || err.message);
          return reject(new Error(errStr.trim()));
        }
        resolve(stdout);
      },
    );
  });
}

export function git(cwd: string, args: string[], okCodes: number[] = []): Promise<string> {
  return runGit(cwd, args, { encoding: 'utf8', okCodes });
}

export function gitBuffer(cwd: string, args: string[]): Promise<Buffer> {
  return runGit(cwd, args, { encoding: 'buffer', maxBuffer: MAX_PREVIEW_IMAGE_BYTES + 1024 * 1024 });
}

export interface ImageRefResult {
  buf?: Buffer;
  bytes?: number;
  unavailable?: 'too-large' | 'unreadable' | 'symlink';
}

export async function readImageRef(
  root: string,
  ref: string | undefined,
  relPath: string,
): Promise<ImageRefResult | undefined> {
  if (ref === EMPTY_TREE) return undefined;
  try {
    if (ref) {
      try {
        const sizeStr = (await git(root, ['cat-file', '-s', `${ref}:${relPath}`])).trim();
        const size = parseInt(sizeStr, 10);
        if (Number.isFinite(size) && size > MAX_PREVIEW_IMAGE_BYTES) {
          return { bytes: size, unavailable: 'too-large' };
        }
      } catch {
        /* cat-file may fail on non-blob refs; fall through to gitBuffer */
      }
      try {
        const buf = await gitBuffer(root, ['show', `${ref}:${relPath}`]);
        return { buf, bytes: buf.length };
      } catch {
        return { unavailable: 'unreadable' };
      }
    }
    const full = path.join(root, relPath);
    const stat = await fs.lstat(full);
    if (stat.isSymbolicLink()) return { unavailable: 'symlink' };
    if (!stat.isFile()) return { unavailable: 'unreadable' };
    if (stat.size > MAX_PREVIEW_IMAGE_BYTES) {
      return { bytes: stat.size, unavailable: 'too-large' };
    }
    const buf = await fs.readFile(full);
    return { buf, bytes: buf.length };
  } catch {
    return { unavailable: 'unreadable' };
  }
}

async function populateImages(
  root: string,
  leftRef: string,
  rightRef: string | undefined,
  files: DiffFile[],
): Promise<string | undefined> {
  const candidates = files.filter(
    (f) =>
      !f.excluded &&
      !isSecretPath(f.path) &&
      !(f.oldPath && isSecretPath(f.oldPath)) &&
      (isImagePath(f.path) || (f.oldPath ? isImagePath(f.oldPath) : false)),
  );
  if (!candidates.length) return undefined;
  const imgFiles = candidates.slice(0, MAX_IMAGE_FILES);
  await mapLimit(imgFiles, 4, async (f) => {
    const oldP = f.oldPath ?? f.path;
    const [beforeRes, afterRes] = await Promise.all([
      f.status === 'added' ? Promise.resolve(undefined) : readImageRef(root, leftRef, oldP),
      f.status === 'deleted' ? Promise.resolve(undefined) : readImageRef(root, rightRef, f.path),
    ]);
    const before = beforeRes ? buildImageSide(beforeRes.buf, oldP, false, beforeRes.bytes, beforeRes.unavailable) : undefined;
    const after = afterRes ? buildImageSide(afterRes.buf, f.path, false, afterRes.bytes, afterRes.unavailable) : undefined;
    if (before || after) f.image = { before, after };
  });
  if (candidates.length > MAX_IMAGE_FILES) {
    return `Only ${MAX_IMAGE_FILES} of ${candidates.length} image files were analyzed. The remaining images were skipped.`;
  }
  return undefined;
}

async function readBlobRef(
  root: string,
  ref: string | undefined,
  relPath: string,
  maxBytes: number,
): Promise<Buffer | undefined> {
  if (ref === EMPTY_TREE) return undefined;
  try {
    if (ref) {
      const spec = ref === INDEX_REF ? `:0:${relPath}` : `${ref}:${relPath}`;
      const sizeStr = (await git(root, ['cat-file', '-s', spec])).trim();
      const size = parseInt(sizeStr, 10);
      if (!Number.isFinite(size) || size > maxBytes) return undefined;
      return await gitBuffer(root, ['show', spec]);
    }
    const full = path.join(root, relPath);
    const stat = await fs.lstat(full);
    if (stat.isSymbolicLink() || !stat.isFile() || stat.size > maxBytes) return undefined;
    return await fs.readFile(full);
  } catch {
    return undefined;
  }
}

/**
 * Git marks UTF-16 text files (such as SSMS "Unicode" `.sql` scripts, which are UTF-16 LE with BOM)
 * as binary because of NUL bytes. Inspect non-image, non-excluded binary files and synthesize real
 * unified diff hunks in memory when UTF-16 text is detected, or UTF-8 text in a LogicDistillery language that
 * .gitattributes marks binary.
 */
async function populateUtf16Diffs(
  root: string,
  leftRef: string,
  rightRef: string | undefined,
  files: DiffFile[],
  exclude: string[],
  sendSecretFiles: boolean,
): Promise<void> {
  const excludeRes = exclude.map(globToRegExp);
  const candidates = files
    .filter((f) => {
      if (!f.binary || f.excluded) return false;
      const paths = f.oldPath ? [f.path, f.oldPath] : [f.path];
      if (paths.some(isImagePath)) return false;
      if (!sendSecretFiles && paths.some(isSecretPath)) return false;
      if (paths.some((p) => excludeRes.some((r) => r.test(p)))) return false;
      return true;
    })
    .slice(0, MAX_UTF16_FILES);
  if (!candidates.length) return;

  await mapLimit(candidates, 4, async (f) => {
    const oldP = f.oldPath ?? f.path;
    const needBefore = f.status !== 'added' && leftRef !== EMPTY_TREE;
    const needAfter = f.status !== 'deleted';
    const [beforeBuf, afterBuf] = await Promise.all([
      needBefore ? readBlobRef(root, leftRef, oldP, MAX_UTF16_BYTES) : Promise.resolve(undefined),
      needAfter ? readBlobRef(root, rightRef, f.path, MAX_UTF16_BYTES) : Promise.resolve(undefined),
    ]);
    if ((needBefore && !beforeBuf) || (needAfter && !afterBuf)) return;

    const before = beforeBuf ? decodeTextBuffer(beforeBuf) : undefined;
    const after = afterBuf ? decodeTextBuffer(afterBuf) : undefined;
    if ((beforeBuf && !before) || (afterBuf && !after)) return;

    const enc =
      after && after.encoding !== 'utf-8'
        ? after.encoding
        : before && before.encoding !== 'utf-8'
          ? before.encoding
          : undefined;
    // UTF-8 text that .gitattributes forces binary (`-diff`, `binary`): shown and read as text when it is in a
    // language LogicDistillery reads, so it gets its diff, logic and metrics. Other forced-binary text stays binary.
    if (!enc && !(logicLanguageOf(f.path) && !isWorkbook(f.path))) return;

    const { hunks, additions, deletions } = diffLinesToHunks(before?.text, after?.text);
    f.binary = false;
    f.hunks = hunks;
    f.additions = additions;
    f.deletions = deletions;
    if (enc) f.encoding = enc;
  });
}

export async function findRepoRoot(dir: string): Promise<string | undefined> {
  try {
    return (await git(dir, ['rev-parse', '--show-toplevel'])).trim() || undefined;
  } catch {
    return undefined;
  }
}

/**
 * The repository whose top folder is `dir`, or undefined when `dir` is not absolute, is not in a
 * repository, or is a folder inside one. Symlinks are resolved, so the result is the real path.
 */
export async function exactRepoRoot(dir: string): Promise<string | undefined> {
  if (typeof dir !== 'string' || !path.isAbsolute(dir)) return undefined;
  try {
    const real = await fs.realpath(dir);
    const top = await findRepoRoot(real);
    return top && (await fs.realpath(top)) === real ? real : undefined;
  } catch {
    return undefined;
  }
}

/** The content of `relPath` in commit `sha` (a full SHA), as text (decodes UTF-16 BOM when present). */
export async function fileAtCommit(root: string, sha: string, relPath: string): Promise<string> {
  if (!/^[0-9a-f]{40}$/i.test(sha)) throw new Error(`Not a commit SHA: ${sha}`);
  const buf = await runGit(root, ['cat-file', 'blob', `${sha}:${relPath}`], { encoding: 'buffer' });
  return decodeUtf16Buffer(buf)?.text ?? buf.toString('utf8');
}

const LOG_FORMAT = '--format=%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%b%x1e';

function parseLog(out: string): CommitInfo[] {
  return out
    .split('\x1e')
    .map((r) => r.replace(/^\n/, ''))
    .filter((r) => r.trim())
    .map((r) => {
      const [sha, shortSha, author, email, date, subject, body] = r.split('\x1f');
      return { sha, shortSha, author, email, date, subject, body: (body ?? '').trim() };
    });
}

/** Narrows a commit listing. Set fields must all match. */
export interface CommitFilter {
  /** Full branch refs (`refs/heads/main`, `refs/remotes/origin/main`): commits any of them contains, instead of HEAD's. */
  branches?: string[];
  /** Full branch refs whose commits are left out, as in `git log HEAD ^main`. */
  excludeBranches?: string[];
  /**
   * Comma-separated commit hashes or parts of them (at least 4 hex digits each, case-insensitive), such as `26f6cff`;
   * a commit whose full hash contains any of them matches. Searched across the whole history, not only recent commits.
   */
  hash?: string;
  /** Plain, case-insensitive substring the commit message (subject or body) contains. */
  message?: string;
  /** Plain, case-insensitive substring the commit author name or email contains. */
  author?: string;
  /** Comma-separated, case-insensitive substrings; a commit whose author name or email contains any is left out. */
  excludeAuthor?: string;
  /** Only commits on or after this date (e.g. `2026-01-01`, `7 days ago`, `yesterday`). */
  since?: string;
  /** Only commits on or before this date (e.g. `2026-01-31`, `yesterday`). */
  until?: string;
  /** Comma-separated file patterns to include (globs like `*.ts, src/ai/**` or path substrings like `README`). */
  path?: string;
  /** Comma-separated file patterns to exclude (globs like `*.md, docs/**` or path substrings). */
  excludePath?: string;
  /** Minimum number of files changed in a commit (inclusive). */
  minFiles?: number;
  /** Maximum number of files changed in a commit (inclusive). */
  maxFiles?: number;
  /** Minimum total lines changed (additions + deletions) in a commit (inclusive). */
  minLines?: number;
  /** Maximum total lines changed (additions + deletions) in a commit (inclusive). */
  maxLines?: number;
  /** Lowest AI risk rating to show (inclusive). Applied by the Changes view after git, never by git. */
  minRisk?: 'low' | 'medium' | 'high';
  /** Highest AI risk rating to show (inclusive). Applied by the Changes view after git, never by git. */
  maxRisk?: 'low' | 'medium' | 'high';
  /**
   * A rule whose logic the commit changed, by qualified name: a glob (`*Fee*`) or a case-insensitive substring
   * (`Fees.lateFee`). Applied by the Changes view from LogicDistillery's commit summaries, never by git.
   */
  rule?: string;
  /** Leave out commits LogicDistillery found to be cosmetic only. Applied by the Changes view, never by git. */
  hideCosmetic?: boolean;
}

/** True when the filter needs LogicDistillery's commit summaries. */
export function hasLogicFilter(filter?: CommitFilter): boolean {
  return !!(filter?.rule?.trim() || filter?.hideCosmetic);
}

/** True when the filter is applied after git, from summaries or ratings made in the background. */
export function hasScanFilter(filter?: CommitFilter): boolean {
  return hasRiskFilter(filter) || hasLogicFilter(filter);
}

/** True when the filter bounds the AI risk rating. */
export function hasRiskFilter(filter?: CommitFilter): boolean {
  return !!(filter?.minRisk || filter?.maxRisk);
}

/** The usable branch refs in a filter list. Anything else (a tag, an option such as `--all`) is dropped. */
export function branchRefs(refs?: readonly string[]): string[] {
  return [...new Set((refs ?? []).filter((r) => typeof r === 'string' && /^refs\/(heads|remotes)\/[^\s~^:?*[\\]+$/.test(r) && !r.includes('..')))];
}

/** `refs/remotes/origin/main` as `origin/main`. */
export const branchName = (ref: string) => ref.replace(/^refs\/(heads|remotes)\//, '');

/** The revisions `git log` walks for a filter: its branches, or HEAD, without those its excluded branches contain. */
async function filterRevisions(root: string, filter?: CommitFilter): Promise<string[]> {
  const include = branchRefs(filter?.branches);
  const exclude = branchRefs(filter?.excludeBranches);
  if (!include.length && !exclude.length) return ['HEAD'];
  // A branch may have been deleted since it was picked, or the window may show another repository now.
  const existing = new Set((await git(root, ['for-each-ref', '--format=%(refname)', ...include, ...exclude])).split('\n'));
  const found = include.filter((r) => existing.has(r));
  if (include.length && !found.length) throw new Error(`no such branch: ${include.map(branchName).join(', ')}`);
  return [...(include.length ? found : ['HEAD']), ...exclude.filter((r) => existing.has(r)).map((r) => `^${r}`)];
}

/** Split a comma-separated pattern list without splitting inside `{a,b}` brace groups. */
export function splitFilePatterns(raw?: string): string[] {
  if (!raw) return [];
  const out: string[] = [];
  let cur = '';
  let depth = 0;
  for (let i = 0; i < raw.length; i++) {
    const c = raw[i];
    if (c === '{') depth++;
    else if (c === '}' && depth > 0) depth--;
    else if (c === ',' && depth === 0) {
      const cleaned = cur.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
      if (cleaned) out.push(cleaned);
      cur = '';
      continue;
    }
    cur += c;
  }
  const last = cur.trim().replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (last) out.push(last);
  return out;
}

const isGlobPattern = (p: string) => /[*?{]/.test(p);

/** Escape glob metacharacters so plain user text is matched literally inside a `:(glob)` pathspec. */
const escapeGlob = (s: string) => s.replace(/[\\*?[\]]/g, '\\$&');

/** Compile a single cleaned pattern (glob or substring) into a case-insensitive path matcher. */
function compileFilePattern(pattern: string): (filePath: string) => boolean {
  if (!isGlobPattern(pattern)) {
    const needle = pattern.toLowerCase();
    return (filePath) => filePath.toLowerCase().includes(needle);
  }
  const glob = pattern.includes('/') ? pattern : `**/${pattern}`;
  const re = new RegExp(globToRegExp(glob).source, 'i');
  return (filePath) => re.test(filePath);
}

function validFileBound(n?: number): number | undefined {
  return typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
}

const BARE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

function formatDateBound(raw: string | undefined, edge: 'start' | 'end'): string | undefined {
  const t = raw?.trim();
  if (!t) return undefined;
  return BARE_DATE_RE.test(t) ? `${t} ${edge === 'start' ? '00:00:00' : '23:59:59'}` : t;
}

/** Normalize a `--numstat` path, expanding git rename syntax like `src/{a.ts => b.ts}` to the new path. */
function normalizeNumstatPath(raw: string): string {
  const braced = raw.replace(/\{[^{}]* => ([^{}]*)\}/g, '$1').replace(/\/+/g, '/').replace(/^\/+/, '');
  if (braced !== raw) return braced;
  const arrow = raw.indexOf(' => ');
  return arrow >= 0 ? raw.slice(arrow + 4) : raw;
}

function commitMetaFilterArgs(filter?: CommitFilter): string[] {
  const args: string[] = [];
  const message = filter?.message?.trim();
  const author = filter?.author?.trim();
  const since = formatDateBound(filter?.since, 'start');
  const until = formatDateBound(filter?.until, 'end');
  if (message || author) args.push('--regexp-ignore-case', '--fixed-strings');
  if (message) args.push(`--grep=${message}`);
  if (author) args.push(`--author=${author}`);
  if (since) args.push(`--since=${since}`);
  if (until) args.push(`--until=${until}`);
  return args;
}

/** git log arguments for `filter`; the pathspecs, if any, come last after `--`. */
export function commitFilterArgs(filter?: CommitFilter): string[] {
  const args = commitMetaFilterArgs(filter);

  const includes = splitFilePatterns(filter?.path);
  const excludes = splitFilePatterns(filter?.excludePath);
  const specs: string[] = [];
  const pushPattern = (p: string, exclude: boolean) => {
    const magic = exclude ? ':(glob,icase,exclude)' : ':(glob,icase)';
    if (isGlobPattern(p)) {
      const g = p.includes('/') ? p : `**/${p}`;
      specs.push(`${magic}${g}`);
    } else {
      const g = escapeGlob(p);
      // The first pathspec matches a file whose path contains the text; the second, everything under a
      // directory whose path does.
      specs.push(`${magic}**/*${g}*`, `${magic}**/*${g}*/**`);
    }
  };
  for (const p of includes) pushPattern(p, false);
  if (excludes.length) {
    // Git requires at least one positive pathspec before any :(exclude) pathspec.
    if (!includes.length) specs.push('.');
    for (const p of excludes) pushPattern(p, true);
  }
  if (specs.length) args.push('--', ...specs);
  return args;
}

/** The author substrings `excludeAuthor` leaves out, lower-cased. */
export function splitExcludeAuthors(value?: string): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

/** Shortest hash part the hash filter accepts, as for git's own abbreviations: shorter ones match too much. */
export const MIN_HASH_PART = 4;

/** True when `value` is a usable hash part: hex digits, at least `MIN_HASH_PART`, no longer than a SHA-256 hash. */
export function isHashPart(value: string): boolean {
  return new RegExp(`^[0-9a-f]{${MIN_HASH_PART},64}$`, 'i').test(value.trim());
}

/** The hash parts `hash` matches, lower-cased; anything that isn't one is ignored. */
export function splitHashParts(value?: string): string[] {
  return (value ?? '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(isHashPart);
}

/** At most this many commits matching the hash filter are read further, newest first. */
const MAX_HASH_CANDIDATES = 2000;

export function hasCommitFilter(filter?: CommitFilter): boolean {
  if (!filter) return false;
  return !!(
    branchRefs(filter.branches).length ||
    branchRefs(filter.excludeBranches).length ||
    splitHashParts(filter.hash).length ||
    filter.message?.trim() ||
    filter.author?.trim() ||
    splitExcludeAuthors(filter.excludeAuthor).length ||
    filter.since?.trim() ||
    filter.until?.trim() ||
    splitFilePatterns(filter.path).length ||
    splitFilePatterns(filter.excludePath).length ||
    validFileBound(filter.minFiles) !== undefined ||
    validFileBound(filter.maxFiles) !== undefined ||
    validFileBound(filter.minLines) !== undefined ||
    validFileBound(filter.maxLines) !== undefined ||
    hasScanFilter(filter)
  );
}

const LOG_WITH_FILES_FORMAT = '--format=%x1e%H%x1f%h%x1f%an%x1f%ae%x1f%aI%x1f%s%x1f%b%x1f';

/**
 * Commits matching `filter`, newest first. `order: 'oldest'` returns the `count` oldest matches instead of the newest
 * (still listed newest first).
 */
export async function listCommits(
  root: string,
  count: number,
  range?: string,
  filter?: CommitFilter,
  order: 'newest' | 'oldest' = 'newest',
): Promise<CommitInfo[]> {
  try {
    const revs = range ? [range] : await filterRevisions(root, filter);
    const minFiles = validFileBound(filter?.minFiles);
    const maxFiles = validFileBound(filter?.maxFiles);
    const minLines = validFileBound(filter?.minLines);
    const maxLines = validFileBound(filter?.maxLines);
    const includes = splitFilePatterns(filter?.path);
    const excludes = splitFilePatterns(filter?.excludePath);
    const hasBraceGlob = [...includes, ...excludes].some((p) => p.includes('{'));
    // git can't leave out an author (--invert-grep covers only --grep), so excluded authors are matched here.
    const excludeAuthors = splitExcludeAuthors(filter?.excludeAuthor);
    const hashParts = splitHashParts(filter?.hash);
    const needsFileScan =
      minFiles !== undefined ||
      maxFiles !== undefined ||
      minLines !== undefined ||
      maxLines !== undefined ||
      hasBraceGlob ||
      excludeAuthors.length > 0 ||
      hashParts.length > 0;

    if (!needsFileScan) {
      const args = ['log', LOG_FORMAT, `-n${count}`];
      if (order === 'oldest') {
        // Skip all but the last `count` matches. rev-list takes the same filter arguments as log.
        const total = parseInt((await git(root, ['rev-list', '--count', ...revs, ...commitFilterArgs(filter)])).trim(), 10);
        if (Number.isFinite(total) && total > count) args.push(`--skip=${total - count}`);
      }
      args.push(...revs, ...commitFilterArgs(filter));
      return parseLog(await git(root, args));
    }

    let args: string[];
    if (hashParts.length) {
      // A hash can be anywhere in the history, so list every commit's hash (fast: no diffs), keep those containing a
      // part, and read only those. Message, author and date filters are applied by git here; the rest below.
      const all = (await git(root, ['rev-list', ...revs, ...commitMetaFilterArgs(filter)])).split('\n');
      const candidates = all.filter((sha) => sha && hashParts.some((p) => sha.includes(p))).slice(0, MAX_HASH_CANDIDATES);
      if (!candidates.length) return [];
      args = ['log', LOG_WITH_FILES_FORMAT, '--numstat', '--no-walk=sorted', ...(order === 'oldest' ? ['--reverse'] : []), ...candidates];
    } else {
      // Oldest first walks the whole history (git applies -n before --reverse), stopping at `count` matches.
      const scanLimit = Math.max(count * 20, 1000);
      args = ['log', LOG_WITH_FILES_FORMAT, '--numstat', ...(order === 'oldest' ? ['--reverse'] : [`-n${scanLimit}`])];
      args.push(...revs, ...commitMetaFilterArgs(filter));
    }

    const out = await git(root, args);
    const includeMatchers = includes.map(compileFilePattern);
    const excludeMatchers = excludes.map(compileFilePattern);
    const matched: CommitInfo[] = [];

    for (const rawRec of out.split('\x1e')) {
      const rec = rawRec.replace(/^\n+/, '');
      if (!rec.trim()) continue;
      const [sha, shortSha, author, email, date, subject, body, statsBlock] = rec.split('\x1f');
      if (!sha) continue;
      if (excludeAuthors.length) {
        // The same "Name <email>" text git's --author matches.
        const ident = `${author} <${email}>`.toLowerCase();
        if (excludeAuthors.some((x) => ident.includes(x))) continue;
      }
      const files: string[] = [];
      let linesChanged = 0;
      for (const line of (statsBlock ?? '').split('\n')) {
        if (!line.trim()) continue;
        const parts = line.split('\t');
        if (parts.length < 3) continue;
        const added = parts[0] === '-' ? 0 : parseInt(parts[0], 10);
        const deleted = parts[1] === '-' ? 0 : parseInt(parts[1], 10);
        if (Number.isFinite(added)) linesChanged += added;
        if (Number.isFinite(deleted)) linesChanged += deleted;
        files.push(normalizeNumstatPath(parts.slice(2).join('\t')));
      }
      if (minFiles !== undefined && files.length < minFiles) continue;
      if (maxFiles !== undefined && files.length > maxFiles) continue;
      if (minLines !== undefined && linesChanged < minLines) continue;
      if (maxLines !== undefined && linesChanged > maxLines) continue;
      if (includeMatchers.length || excludeMatchers.length) {
        const hasMatch = files.some(
          (fp) =>
            (!includeMatchers.length || includeMatchers.some((m) => m(fp))) &&
            !excludeMatchers.some((m) => m(fp)),
        );
        if (!hasMatch) continue;
      }
      matched.push({ sha, shortSha, author, email, date, subject, body: (body ?? '').trim() });
      if (matched.length >= count) break;
    }
    return order === 'oldest' ? matched.reverse() : matched;
  } catch (e) {
    // A repository with no commits yet has nothing to list. Any other failure (a malformed date in the
    // filter, a broken range, git itself failing) is reported, so it is not mistaken for "no matches".
    if (!range && (await isUnborn(root))) return [];
    throw e;
  }
}

/** True when HEAD names no commit at all (a new repository), as opposed to one git can't read. */
async function isUnborn(root: string): Promise<boolean> {
  try {
    await git(root, ['rev-parse', '--verify', '--quiet', 'HEAD']);
    return false;
  } catch {
    return true;
  }
}

export async function listRefs(root: string): Promise<{ name: string; kind: 'local' | 'remote' | 'tag'; current: boolean }[]> {
  const out = await git(root, [
    'for-each-ref',
    '--sort=-committerdate',
    '--format=%(refname)%1f%(HEAD)',
    'refs/heads',
    'refs/remotes',
    'refs/tags',
  ]);
  return out
    .split('\n')
    .filter(Boolean)
    .map((l) => {
      const [ref, head] = l.split('\x1f');
      const kind = ref.startsWith('refs/heads/') ? 'local' : ref.startsWith('refs/remotes/') ? 'remote' : 'tag';
      const name = ref.replace(/^refs\/(heads|remotes|tags)\//, '');
      return { name, kind: kind as 'local' | 'remote' | 'tag', current: head === '*' };
    })
    .filter((r) => !r.name.endsWith('/HEAD'));
}

export async function defaultBaseBranch(root: string): Promise<string | undefined> {
  try {
    const r = (await git(root, ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'])).trim();
    if (r) return r;
  } catch {
    /* ignore */
  }
  const refs = await listRefs(root).catch(() => []);
  for (const cand of ['main', 'master', 'develop', 'origin/main', 'origin/master']) {
    if (refs.some((r) => r.name === cand)) return cand;
  }
  return undefined;
}

export async function countWorkingChanges(root: string): Promise<number> {
  try {
    const out = await git(root, ['status', '--porcelain', '-unormal']);
    return out.split('\n').filter(Boolean).length;
  } catch {
    return 0;
  }
}

async function resolve(root: string, ref: string): Promise<string | undefined> {
  if (!ref || ref.startsWith('-')) return undefined;
  try {
    return (await git(root, ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`])).trim() || undefined;
  } catch {
    return undefined;
  }
}

function diffArgs(...refs: string[]): string[] {
  return ['diff', '-M', '--no-ext-diff', '--no-textconv', '--no-color', '-U3', ...refs];
}

async function finish(
  base: Omit<ChangeSession, 'files' | 'additions' | 'deletions' | 'repoName' | 'id'> & { id?: string },
  diffText: string,
  exclude: string[],
  sendSecretFiles: boolean,
  extraFiles: DiffFile[] = [],
  options?: { images?: boolean; staged?: boolean },
): Promise<ChangeSession> {
  const files = [...parseDiff(diffText), ...extraFiles];
  await populateUtf16Diffs(
    base.repoRoot,
    base.leftRef,
    options?.staged ? INDEX_REF : base.rightRef,
    files,
    exclude,
    sendSecretFiles,
  );
  markExcluded(files, exclude, { sendSecretFiles });
  const notices = base.notices ? [...base.notices] : [];
  if (options?.images !== false) {
    const imageNotice = await populateImages(base.repoRoot, base.leftRef, base.rightRef, files);
    if (imageNotice) notices.push(imageNotice);
  }
  if (!sendSecretFiles) {
    // Count potential secrets for the user notice without mutating `files` in place,
    // so the local Lines UI matches the real file while `renderFileDiff` redacts AI prompts.
    let redacted = redactFileSecrets(files, false);
    for (const c of base.commits) {
      const s = redactSecrets(c.subject);
      const b = c.body ? redactSecrets(c.body) : { text: '', count: 0 };
      redacted += s.count + b.count;
    }
    if (redacted > 0) {
      notices.push(`Redacted ${redacted} potential secret value${redacted === 1 ? '' : 's'} from diff lines before sending to the AI.`);
    }
  }
  return {
    ...base,
    ...(notices.length ? { notices } : {}),
    id: base.id ?? `${base.repoRoot}::${JSON.stringify(base.scope)}`,
    repoName: path.basename(base.repoRoot),
    files,
    additions: files.reduce((a, f) => a + f.additions, 0),
    deletions: files.reduce((a, f) => a + f.deletions, 0),
  };
}

/**
 * Whether two sessions with the same id show the same diff. A range session is keyed by ref
 * names, so a branch that moved yields the same id with different commits; the working tree
 * can change at any time.
 */
export function sameChange(a: ChangeSession, b: ChangeSession): boolean {
  return a.scope.kind !== 'working' && a.leftRef === b.leftRef && a.rightRef === b.rightRef && a.context === b.context;
}

/**
 * Paths whose file in the working tree has exactly the content they have at `ref`
 * (after git's clean filters, e.g. line-ending conversion). Missing or non-regular files never match.
 */
export async function workingTreeMatchesRef(root: string, ref: string, paths: string[]): Promise<Set<string>> {
  const matches = new Set<string>();
  const blobs = new Map<string, string>();
  for (let i = 0; i < paths.length; i += 200) {
    const chunk = paths.slice(i, i + 200);
    const out = await git(root, ['--literal-pathspecs', 'ls-tree', '-r', '-z', ref, '--', ...chunk]);
    for (const entry of out.split('\0')) {
      const tab = entry.indexOf('\t');
      if (tab < 0) continue;
      const [, type, sha] = entry.slice(0, tab).split(' ');
      if (type === 'blob') blobs.set(entry.slice(tab + 1), sha);
    }
  }
  const candidates: string[] = [];
  for (const p of blobs.keys()) {
    const stat = await fs.lstat(path.join(root, p)).catch(() => undefined);
    if (stat?.isFile()) candidates.push(p);
  }
  for (let i = 0; i < candidates.length; i += 200) {
    const chunk = candidates.slice(i, i + 200);
    const hashes = (await git(root, ['hash-object', '--', ...chunk])).split('\n').filter(Boolean);
    chunk.forEach((p, j) => {
      if (hashes[j] && hashes[j] === blobs.get(p)) matches.add(p);
    });
  }
  return matches;
}

export async function commitSession(
  root: string,
  ref: string,
  exclude: string[],
  sendSecretFiles = false,
  options?: { images?: boolean },
): Promise<ChangeSession> {
  const sha = await resolve(root, ref);
  if (!sha) throw new Error(`Unknown commit: ${ref}`);
  const [commit] = parseLog(await git(root, ['show', '-s', LOG_FORMAT, sha]));
  const parent = (await resolve(root, `${sha}^`)) ?? EMPTY_TREE;
  const diff = await git(root, diffArgs(parent, sha));
  return finish(
    {
      repoRoot: root,
      scope: { kind: 'commit', sha },
      title: commit.subject,
      subtitle: `${commit.shortSha} · ${commit.author} · ${new Date(commit.date).toLocaleString()}`,
      commits: [commit],
      leftRef: parent,
      rightRef: sha,
    },
    diff,
    exclude,
    sendSecretFiles,
    [],
    options,
  );
}

export async function rangeSession(
  root: string,
  base: string,
  head: string,
  exclude: string[],
  sendSecretFiles = false,
  options?: { images?: boolean },
): Promise<ChangeSession> {
  const headSha = await resolve(root, head);
  const baseSha = await resolve(root, base);
  if (!headSha) throw new Error(`Unknown ref: ${head}`);
  if (!baseSha) throw new Error(`Unknown ref: ${base}`);
  let mergeBase = baseSha;
  try {
    mergeBase = (await git(root, ['merge-base', baseSha, headSha])).trim() || baseSha;
  } catch {
    /* unrelated histories: fall back to a direct diff */
  }
  const [diff, commits] = await Promise.all([
    git(root, diffArgs(mergeBase, headSha)),
    listCommits(root, 500, `${mergeBase}..${headSha}`),
  ]);
  return finish(
    {
      repoRoot: root,
      scope: { kind: 'range', base, head },
      title: `${head} ← compared to ${base}`,
      subtitle: `${commits.length} commit${commits.length === 1 ? '' : 's'} · merge-base ${mergeBase.slice(0, 7)}`,
      commits,
      leftRef: mergeBase,
      rightRef: headSha,
    },
    diff,
    exclude,
    sendSecretFiles,
    [],
    options,
  );
}

/** Whether the index holds changes that differ from HEAD (what `git commit` would record). */
export async function hasStagedChanges(root: string): Promise<boolean> {
  const head = (await resolve(root, 'HEAD')) ?? EMPTY_TREE;
  return (await git(root, ['diff', '--cached', '--name-only', '-z', head])).length > 0;
}

/**
 * Uncommitted changes against HEAD. With `staged`, only what is in the index (what `git commit` would record),
 * leaving out unstaged edits and untracked files.
 */
export async function workingSession(
  root: string,
  exclude: string[],
  sendSecretFiles = false,
  options?: { images?: boolean; staged?: boolean },
): Promise<ChangeSession> {
  const head = (await resolve(root, 'HEAD')) ?? EMPTY_TREE;
  const staged = options?.staged === true;
  let diff = await git(root, staged ? diffArgs('--cached', head) : diffArgs(head));
  const notices: string[] = [];

  const allUntracked = staged ? [] : (await git(root, ['ls-files', '--others', '--exclude-standard', '-z'])).split('\0').filter(Boolean);
  const untracked = allUntracked.slice(0, MAX_UNTRACKED);
  if (allUntracked.length > untracked.length) {
    notices.push(
      `Only ${untracked.length} of ${allUntracked.length} untracked files are included. Add the others to .gitignore, or commit them, to see them.`,
    );
  }
  // Large untracked files (logs, datasets, build output) are listed without being read.
  const tooLarge: DiffFile[] = [];
  const extra = await mapLimit(untracked, UNTRACKED_CONCURRENCY, async (f) => {
    const stat = await fs.lstat(path.join(root, f)).catch(() => undefined);
    if (stat?.isFile() && stat.size > MAX_UNTRACKED_BYTES) {
      tooLarge.push({
        path: f,
        status: 'added',
        additions: 0,
        deletions: 0,
        binary: false,
        hunks: [],
        excluded: true,
        excludedReason: `untracked file too large to read (${Math.round(stat.size / 1024)} KB)`,
      });
      return '';
    }
    return git(root, ['diff', '--no-index', '--no-ext-diff', '--no-textconv', '--no-color', '--', '/dev/null', f], [1]).catch(() => '');
  });
  const extraDiff = extra.filter(Boolean).join('\n');
  if (extraDiff) diff += '\n' + extraDiff;

  return finish(
    {
      repoRoot: root,
      scope: { kind: 'working' },
      title: staged ? 'Staged changes' : 'Uncommitted changes',
      subtitle: `${staged ? 'Index' : 'Working tree'} vs ${head === EMPTY_TREE ? 'empty repository' : head.slice(0, 7)}`,
      commits: [],
      leftRef: head,
      rightRef: undefined,
      notices,
    },
    diff,
    exclude,
    sendSecretFiles,
    tooLarge,
    options,
  );
}

/** The commit-logic/1 contract's diff: plumbing, so the user's diff settings (`diff.algorithm` and the like) never apply. */
function diffTreeArgs(parent: string, sha: string): string[] {
  return ['diff-tree', '-r', '-M', '-p', '-U3', '--no-commit-id', '--no-ext-diff', '--no-textconv', '--no-color', parent, sha];
}

/**
 * A commit's changed files as LogicDistillery's commit logic summary reads them: compared with the first parent (the
 * empty tree for a root commit) by `git diff-tree -r -M`, with three lines of context. Over `maxFiles`, only the paths
 * are listed (`files` is undefined), since such a commit is summarized without distilling. `special` holds the paths
 * that are a symlink or a submodule on either side, which are never distilled.
 */
export async function commitLogicFiles(
  root: string,
  sha: string,
  exclude: string[],
  maxFiles: number,
): Promise<{ parent: string; sha: string; files?: DiffFile[]; paths: string[]; special: Set<string> }> {
  const full = await resolve(root, sha);
  if (!full) throw new Error(`Unknown commit: ${sha}`);
  const parent = (await resolve(root, `${full}^`)) ?? EMPTY_TREE;
  const raw = (await git(root, ['diff-tree', '-r', '-M', '-z', '--no-commit-id', parent, full])).split('\0');
  const paths: string[] = [];
  const special = new Set<string>();
  for (let i = 0; i < raw.length; i++) {
    const m = /^:(\d+) (\d+) \S+ \S+ ([A-Z])\d*$/.exec(raw[i]);
    if (!m) continue;
    const renamed = m[3] === 'R' || m[3] === 'C';
    const p = raw[renamed ? i + 2 : i + 1];
    i += renamed ? 2 : 1;
    if (!p) continue;
    paths.push(p);
    if ([m[1], m[2]].some((mode) => mode === '120000' || mode === '160000')) special.add(p);
  }
  if (paths.length > maxFiles) return { parent, sha: full, paths, special };
  const files = parseDiff(await git(root, diffTreeArgs(parent, full)));
  await populateUtf16Diffs(root, parent, full, files, exclude, false);
  markExcluded(files, exclude);
  return { parent, sha: full, files, paths, special };
}

/**
 * The newest `max` commits before and including `rev` that changed `path`, following renames, newest first. Merge
 * commits are left out: the commit that made a change on a branch is listed instead.
 */
export async function fileCommits(root: string, rev: string, path: string, max: number): Promise<CommitInfo[]> {
  if (max <= 0) return [];
  if (rev !== 'HEAD' && !/^[0-9a-f]{7,64}\^?$/.test(rev)) throw new Error(`Not a commit id: ${rev}`);
  return parseLog(await git(root, ['log', '--follow', '--no-merges', LOG_FORMAT, `-n${max}`, rev, '--', path]));
}
