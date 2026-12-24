import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { commitFilterArgs, commitSession, gitBuffer, hasCommitFilter, isHashPart, listCommits, MAX_UNTRACKED, MAX_UNTRACKED_BYTES, rangeSession, splitFilePatterns, splitHashParts, workingSession, workingTreeMatchesRef } from '../core/git';
import { fileTable, overviewMessages } from '../ai/prompts';
import type { ChangeSession, DiffFile } from '../shared/types';

let tmp: string;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-git-'));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

/** A fresh repository with a fixed identity, so tests do not depend on the machine's git config. */
function repo(name: string): { dir: string; git: (...args: string[]) => string; write: (f: string, content: string | Buffer) => void } {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
    });
  const write = (f: string, content: string | Buffer) => {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), content);
  };
  git('init', '-q');
  return { dir, git, write };
}

const byPath = (s: ChangeSession) => new Map(s.files.map((f) => [f.path, f]));

test('commitSession: rename, binary, non-ASCII and spaced paths, missing final newline, secrets', async () => {
  const { dir, git, write } = repo('commit');
  write('old name.txt', 'a\nb\nc\n');
  write('café.md', 'x\n');
  write('k.txt', 'keep\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
  git('mv', 'old name.txt', 'new name.txt');
  write('bin.dat', Buffer.from([0, 1, 2, 3]));
  write('café.md', 'x\ny\n');
  write('k.txt', 'no-eol');
  write('.env', 'SECRET=1\n');
  write('.env.example', 'SECRET=\n');
  git('add', '-A');
  git('commit', '-qm', 'second', '-m', 'body line');

  const s = await commitSession(dir, 'HEAD', []);
  assert.equal(s.title, 'second');
  assert.equal(s.commits[0].body, 'body line');
  const f = byPath(s);
  assert.deepEqual(
    [...f.keys()].sort(),
    ['.env', '.env.example', 'bin.dat', 'café.md', 'k.txt', 'new name.txt'],
  );
  assert.equal(f.get('new name.txt')!.status, 'renamed');
  assert.equal(f.get('new name.txt')!.oldPath, 'old name.txt');
  assert.ok(f.get('bin.dat')!.binary && f.get('bin.dat')!.excluded);
  assert.equal(f.get('café.md')!.additions, 1);
  const k = f.get('k.txt')!;
  assert.deepEqual([k.additions, k.deletions], [1, 1]);
  assert.ok(k.hunks[0].lines.some((l) => l.kind === 'meta'), 'keeps the "No newline at end of file" marker');
  assert.ok(f.get('.env')!.excluded);
  assert.ok(!f.get('.env.example')!.excluded);

  // The first commit diffs against the empty tree.
  const first = await commitSession(dir, 'HEAD~1', []);
  assert.ok(first.files.every((x) => x.status === 'added'));

  // Refs starting with '-' must be rejected rather than passed as git options.
  await assert.rejects(commitSession(dir, '--output=/tmp/x', []), /Unknown commit/);
});

test('rangeSession diffs from the merge base and lists only the branch commits', async () => {
  const { dir, git, write } = repo('range');
  write('a.txt', '1\n');
  git('add', '-A');
  git('commit', '-qm', 'base');
  const mergeBase = git('rev-parse', 'HEAD').trim();
  git('checkout', '-qb', 'feature');
  write('feature.txt', 'f\n');
  git('add', '-A');
  git('commit', '-qm', 'feature 1');
  write('feature.txt', 'f\ng\n');
  git('commit', '-qam', 'feature 2');
  git('checkout', '-q', 'main');
  write('main-only.txt', 'm\n');
  git('add', '-A');
  git('commit', '-qm', 'main moves on');

  const s = await rangeSession(dir, 'main', 'feature', []);
  assert.equal(s.leftRef, mergeBase);
  assert.deepEqual(s.commits.map((c) => c.subject), ['feature 2', 'feature 1']);
  assert.deepEqual(s.files.map((f) => f.path), ['feature.txt'], "main's own changes are not part of the comparison");
  await assert.rejects(rangeSession(dir, 'main', 'no-such-branch', []), /Unknown ref/);
});

test('workingSession: staged, unstaged and untracked files; ignored files and large files', async () => {
  const { dir, git, write } = repo('working');
  write('.gitignore', 'ignored.log\n');
  write('staged.txt', 'a\n');
  write('unstaged.txt', 'a\n');
  git('add', '-A');
  git('commit', '-qm', 'init');
  write('staged.txt', 'a\nb\n');
  git('add', 'staged.txt');
  write('unstaged.txt', 'a\nc\n');
  write('new.txt', 'n\n');
  write('ignored.log', 'x\n');
  write('big.csv', 'x'.repeat(MAX_UNTRACKED_BYTES + 1));

  const s = await workingSession(dir, []);
  const f = byPath(s);
  assert.deepEqual([...f.keys()].sort(), ['big.csv', 'new.txt', 'staged.txt', 'unstaged.txt']);
  assert.equal(f.get('new.txt')!.status, 'added');
  const big = f.get('big.csv')!;
  assert.ok(big.excluded && big.hunks.length === 0);
  assert.match(big.excludedReason ?? '', /too large/);
  assert.deepEqual(s.notices, []);
});

test('workingSession caps untracked files and says so', async () => {
  const { dir, write } = repo('many');
  for (let i = 0; i < MAX_UNTRACKED + 5; i++) write(`u/f${String(i).padStart(3, '0')}.txt`, `${i}\n`);
  const s = await workingSession(dir, []); // no commits yet: diffs against the empty tree
  assert.equal(s.files.length, MAX_UNTRACKED);
  assert.equal(s.notices?.length, 1);
  assert.match(s.notices![0], new RegExp(`Only ${MAX_UNTRACKED} of ${MAX_UNTRACKED + 5} untracked files`));
});

test('gitBuffer returns raw binary Buffer from git show blob', async () => {
  const { dir, git, write } = repo('git-buffer');
  const payload = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0xff]);
  write('test.png', payload);
  git('add', 'test.png');
  git('commit', '-qm', 'add png');
  const buf = await gitBuffer(dir, ['show', 'HEAD:test.png']);
  assert.ok(Buffer.isBuffer(buf));
  assert.deepEqual(buf, payload);
});

test('the file list in the overview prompt stays within its share of the budget', () => {
  const files: DiffFile[] = Array.from({ length: 5000 }, (_, i) => ({
    path: `packages/module-${i}/src/some/fairly/long/path/file-${i}.ts`,
    status: 'modified',
    additions: 2,
    deletions: 1,
    binary: false,
    hunks: [],
  }));
  const table = fileTable(files, 12000);
  assert.ok(table.length <= 12000, `table is ${table.length} chars`);
  assert.match(table, /… and \d+ more files \(\+\d+ -\d+\)$/);
  assert.equal(fileTable(files.slice(0, 3)), fileTable(files.slice(0, 3), 1e9));

  const session: ChangeSession = {
    id: 'x', repoRoot: '/r', repoName: 'r', scope: { kind: 'working' }, title: '', subtitle: '', commits: [],
    files, additions: 10000, deletions: 5000, leftRef: 'HEAD',
  };
  const [, user] = overviewMessages(session, 60000, 'English');
  assert.ok(user.content.length < 60000 + 2000, `prompt is ${user.content.length} chars`);
});

test('workingTreeMatchesRef finds files unchanged on disk since a commit', async () => {
  const r = repo('fresh');
  r.write('same.ts', 'a\n');
  r.write('edited.ts', 'b\n');
  r.write('gone.ts', 'c\n');
  r.write('glob[1].ts', 'd\n');
  r.write('*.ts', 'e\n');
  r.git('add', '-A');
  r.git('commit', '-q', '-m', 'one');
  const sha = r.git('rev-parse', 'HEAD').trim();
  r.write('edited.ts', 'b changed\n');
  fs.rmSync(path.join(r.dir, 'gone.ts'));
  const paths = ['same.ts', 'edited.ts', 'gone.ts', 'glob[1].ts', '*.ts', 'never-committed.ts'];
  const same = await workingTreeMatchesRef(r.dir, sha, paths);
  assert.deepEqual([...same].sort(), ['*.ts', 'glob[1].ts', 'same.ts'], 'pathspec characters are taken literally');
});

test('listCommits: filters by message and by file name or directory, case-insensitively and literally', async () => {
  const { dir, git, write } = repo('filter');
  const commit = (msg: string, files: string[]) => {
    for (const f of files) write(f, msg + '\n');
    git('add', '-A');
    git('commit', '-q', '-m', msg);
  };
  commit('Initial setup', ['README.md']);
  commit('fix: login redirect', ['src/auth/Login.tsx']);
  commit('feat: add billing', ['src/billing/invoice.ts']);
  commit('fix: invoice rounding (a*b)', ['src/billing/invoice.ts', 'docs/notes.md']);
  commit('docs: mention [beta] flag', ['docs/[beta].md']);

  const subjects = async (filter: Parameters<typeof listCommits>[3]) =>
    (await listCommits(dir, 50, undefined, filter)).map((c) => c.subject);

  assert.equal((await subjects(undefined)).length, 5);
  assert.deepEqual(await subjects({ message: 'FIX' }), ['fix: invoice rounding (a*b)', 'fix: login redirect']);
  assert.deepEqual(await subjects({ path: 'login' }), ['fix: login redirect']);
  assert.deepEqual(await subjects({ path: 'src/billing' }), ['fix: invoice rounding (a*b)', 'feat: add billing']);
  assert.deepEqual(await subjects({ path: '/src/billing/' }), ['fix: invoice rounding (a*b)', 'feat: add billing']);
  assert.deepEqual(await subjects({ message: 'fix', path: 'invoice' }), ['fix: invoice rounding (a*b)']);
  // Message is matched literally; bracketed filenames stay literal while glob wildcards expand.
  assert.deepEqual(await subjects({ message: '(a*b)' }), ['fix: invoice rounding (a*b)']);
  assert.deepEqual(await subjects({ path: '[beta]' }), ['docs: mention [beta] flag']);
  assert.equal((await subjects({ path: '*' })).length, 5);
  assert.deepEqual(await subjects({ message: 'nothing like this' }), []);
  // Whitespace-only fields are ignored.
  assert.equal((await subjects({ message: '  ', path: ' ', excludePath: ' , ' })).length, 5);
});

test('listCommits: filters by include/exclude file patterns and min/max file counts', async () => {
  const { dir, git, write } = repo('filter-patterns');
  const commit = (msg: string, files: string[]) => {
    for (const f of files) write(f, msg + '\n');
    git('add', '-A');
    git('commit', '-q', '-m', msg);
  };
  commit('docs only', ['README.md']);
  commit('single ts', ['src/a.ts']);
  commit('ts and md', ['src/b.ts', 'docs/guide.md']);
  commit('tsx and test', ['src/ui/App.tsx', 'src/ui/App.test.tsx', 'docs/ui.md']);
  commit('big refactor', ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts']);

  const subjects = async (filter: Parameters<typeof listCommits>[3]) =>
    (await listCommits(dir, 50, undefined, filter)).map((c) => c.subject);

  // Include glob patterns (single, comma-separated, and brace expansion).
  assert.deepEqual(await subjects({ path: '*.tsx' }), ['tsx and test']);
  assert.deepEqual(await subjects({ path: '*.tsx, README.md' }), ['tsx and test', 'docs only']);
  assert.deepEqual(await subjects({ path: '*.{ts,tsx}' }), ['big refactor', 'tsx and test', 'ts and md', 'single ts']);
  assert.deepEqual(await subjects({ path: 'src/ui/**' }), ['tsx and test']);

  // Exclude patterns (commits whose only changed files are excluded are dropped).
  assert.deepEqual(await subjects({ excludePath: '*.md' }), ['big refactor', 'tsx and test', 'ts and md', 'single ts']);
  assert.deepEqual(await subjects({ excludePath: '*.md, *.ts' }), ['tsx and test']);
  assert.deepEqual(await subjects({ path: '*.tsx', excludePath: '*.test.tsx' }), ['tsx and test']);
  assert.deepEqual(await subjects({ path: 'docs/**', excludePath: 'docs/guide.md, docs/ui.md' }), []);

  // Min / max files changed.
  assert.deepEqual(await subjects({ minFiles: 3 }), ['big refactor', 'tsx and test']);
  assert.deepEqual(await subjects({ maxFiles: 1 }), ['single ts', 'docs only']);
  assert.deepEqual(await subjects({ minFiles: 2, maxFiles: 3 }), ['tsx and test', 'ts and md']);

  // Combined: file count + include/exclude + message.
  assert.deepEqual(await subjects({ minFiles: 2, excludePath: '*.md' }), ['big refactor', 'tsx and test', 'ts and md']);
  assert.deepEqual(await subjects({ minFiles: 2, maxFiles: 3, path: '*.ts' }), ['ts and md']);
  assert.deepEqual(await subjects({ minFiles: 2, message: 'refactor' }), ['big refactor']);
});

test('listCommits: filters by author, date range, and lines changed', async () => {
  const { dir, git, write } = repo('filter-meta-lines');
  const commit = (msg: string, author: string, date: string, files: Record<string, string>) => {
    for (const [f, content] of Object.entries(files)) write(f, content);
    git('add', '-A');
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', msg, '--author', author, '--date', date],
      { cwd: dir, env: { ...process.env, GIT_COMMITTER_DATE: date } },
    );
  };
  commit('jan small', 'Alice <alice@example.com>', '2026-01-10T12:00:00Z', { 'a.ts': '1\n2\n' }); // 2 lines
  commit('feb medium', 'Bob <bob@example.com>', '2026-02-15T12:00:00Z', { 'b.ts': '1\n2\n3\n4\n5\n' }); // 5 lines
  commit('mar large', 'Alice <alice@example.com>', '2026-03-20T12:00:00Z', {
    'a.ts': '1\n2\n3\n4\n5\n6\n7\n8\n9\n10\n', // +8 lines
    'c.ts': '1\n2\n3\n4\n', // +4 lines => 12 lines total
  });

  const subjects = async (filter: Parameters<typeof listCommits>[3]) =>
    (await listCommits(dir, 50, undefined, filter)).map((c) => c.subject);

  // Author (case-insensitive substring of name or email).
  assert.deepEqual(await subjects({ author: 'alice' }), ['mar large', 'jan small']);
  assert.deepEqual(await subjects({ author: 'BOB@example.com' }), ['feb medium']);

  // Date range (bare YYYY-MM-DD inclusive of start and end day).
  assert.deepEqual(await subjects({ since: '2026-02-01' }), ['mar large', 'feb medium']);
  assert.deepEqual(await subjects({ until: '2026-02-15' }), ['feb medium', 'jan small']);
  assert.deepEqual(await subjects({ since: '2026-02-01', until: '2026-02-28' }), ['feb medium']);

  // Lines changed (additions + deletions).
  assert.deepEqual(await subjects({ minLines: 5 }), ['mar large', 'feb medium']);
  assert.deepEqual(await subjects({ maxLines: 5 }), ['feb medium', 'jan small']);
  assert.deepEqual(await subjects({ minLines: 3, maxLines: 10 }), ['feb medium']);

  // Author does NOT contain: comma-separated, case-insensitive, name or email; combined with other filters.
  assert.deepEqual(await subjects({ excludeAuthor: 'ALICE' }), ['feb medium']);
  assert.deepEqual(await subjects({ excludeAuthor: 'bob@example.com' }), ['mar large', 'jan small']);
  assert.deepEqual(await subjects({ excludeAuthor: 'nobody, bob' }), ['mar large', 'jan small']);
  assert.deepEqual(await subjects({ excludeAuthor: 'alice, bob' }), []);
  assert.deepEqual(await subjects({ excludeAuthor: ' , ' }), ['mar large', 'feb medium', 'jan small']);
  assert.deepEqual(await subjects({ excludeAuthor: 'bob', since: '2026-02-01' }), ['mar large']);
  assert.deepEqual(await subjects({ author: 'example.com', excludeAuthor: 'alice' }), ['feb medium']);
  assert.deepEqual((await listCommits(dir, 50, undefined, { excludeAuthor: 'bob' }, 'oldest')).map((c) => c.subject), ['mar large', 'jan small']);

  // Commit hash contains: full, a prefix (as on the Lens tab) or any part; case-insensitive; combined with the rest.
  const sha = (subject: string) => git('log', '--format=%H', `--grep=^${subject}$`).trim();
  const [jan, feb, mar] = [sha('jan small'), sha('feb medium'), sha('mar large')];
  assert.deepEqual(await subjects({ hash: jan }), ['jan small']);
  assert.deepEqual(await subjects({ hash: jan.slice(0, 7) }), ['jan small']);
  assert.deepEqual(await subjects({ hash: feb.slice(15, 23) }), ['feb medium']);
  assert.deepEqual(await subjects({ hash: mar.slice(0, 7).toUpperCase() }), ['mar large']);
  assert.deepEqual(await subjects({ hash: `${jan.slice(0, 7)}, ${mar.slice(0, 7)}` }), ['mar large', 'jan small']);
  assert.deepEqual(await subjects({ hash: `${feb.slice(0, 7)}`, author: 'alice' }), []);
  assert.deepEqual(await subjects({ hash: `${jan.slice(0, 7)},${feb.slice(0, 7)}`, excludeAuthor: 'bob' }), ['jan small']);
  assert.deepEqual(await subjects({ hash: `${jan.slice(0, 7)},${mar.slice(0, 7)}`, minLines: 5 }), ['mar large']);
  assert.deepEqual(await subjects({ hash: `${jan.slice(0, 7)},${mar.slice(0, 7)}`, path: 'c.ts' }), ['mar large']);
  assert.deepEqual(await subjects({ hash: '0000000' }), []);
  // Too short or not hex: ignored, so no hash filter at all.
  assert.deepEqual(await subjects({ hash: 'abc, xyz1234' }), ['mar large', 'feb medium', 'jan small']);
  const both = { hash: `${jan.slice(0, 7)},${mar.slice(0, 7)}` };
  assert.deepEqual((await listCommits(dir, 1, undefined, both)).map((c) => c.subject), ['mar large']);
  assert.deepEqual((await listCommits(dir, 1, undefined, both, 'oldest')).map((c) => c.subject), ['jan small']);
  assert.deepEqual((await listCommits(dir, 50, undefined, both, 'oldest')).map((c) => c.subject), ['mar large', 'jan small']);
  assert.deepEqual((await listCommits(dir, 50, `${jan}..HEAD`, both)).map((c) => c.subject), ['mar large']);

  // Combined: author + date + lines.
  assert.deepEqual(await subjects({ author: 'alice', minLines: 5 }), ['mar large']);
  assert.deepEqual(await subjects({ author: 'alice', since: '2026-01-01', until: '2026-01-31' }), ['jan small']);
});

test('listCommits: filters by branches to include and to leave out', async () => {
  const { dir, git, write } = repo('branches');
  const commit = (name: string) => {
    write(`${name}.txt`, `${name}\n`);
    git('add', '-A');
    git('commit', '-qm', name);
  };
  commit('base');
  git('branch', '-M', 'main');
  git('switch', '-qc', 'feat/x');
  commit('x1');
  commit('x2');
  git('switch', '-q', 'main');
  commit('m1');
  git('switch', '-qc', 'feat/y', 'main');
  commit('y1');
  git('update-ref', 'refs/remotes/origin/main', 'main');
  const [main, x, y, origin] = ['refs/heads/main', 'refs/heads/feat/x', 'refs/heads/feat/y', 'refs/remotes/origin/main'];
  const subjects = async (filter: Parameters<typeof listCommits>[3], count = 50, order?: 'oldest') =>
    (await listCommits(dir, count, undefined, filter, order)).map((c) => c.subject).sort();

  assert.deepEqual(await subjects({}), ['base', 'm1', 'y1'], 'HEAD by default');
  assert.deepEqual(await subjects({ branches: [x] }), ['base', 'x1', 'x2']);
  assert.deepEqual(await subjects({ branches: [x, y] }), ['base', 'm1', 'x1', 'x2', 'y1']);
  assert.deepEqual(await subjects({ excludeBranches: [main] }), ['y1'], 'what the current branch adds');
  assert.deepEqual(await subjects({ excludeBranches: [origin] }), ['y1']);
  assert.deepEqual(await subjects({ branches: [x, y], excludeBranches: [main] }), ['x1', 'x2', 'y1']);
  assert.deepEqual(await subjects({ branches: [x], excludeBranches: [x] }), []);

  // With the other filters: git's own, those checked here, a hash, and oldest first.
  assert.deepEqual(await subjects({ branches: [x], path: 'x1' }), ['x1']);
  assert.deepEqual(await subjects({ branches: [x], excludeBranches: [main], maxFiles: 1 }), ['x1', 'x2']);
  assert.deepEqual(await subjects({ branches: [x], excludeBranches: [main] }, 1, 'oldest'), ['x1']);
  const x1 = git('rev-parse', 'feat/x~1').trim();
  assert.deepEqual(await subjects({ hash: x1 }), []);
  assert.deepEqual(await subjects({ hash: x1, branches: [x] }), ['x1']);

  // Deleted branches: ignored while another is left, an error when none is; never read as options.
  assert.deepEqual(await subjects({ branches: [x, 'refs/heads/gone'], excludeBranches: [main, 'refs/heads/gone'] }), ['x1', 'x2']);
  await assert.rejects(subjects({ branches: ['refs/heads/gone'] }), /no such branch: gone/);
  assert.deepEqual(await subjects({ branches: ['--all', 'refs/heads/a..b'] }), ['base', 'm1', 'y1']);
  assert.equal(hasCommitFilter({ branches: [], excludeBranches: ['--all'] }), false);
  assert.equal(hasCommitFilter({ excludeBranches: [main] }), true);
});

test('listCommits: a hash is found anywhere in the history, past the newest commits other filters scan', async () => {
  const { dir, git } = repo('filter-hash-deep');
  // 1,500 commits in one go (each continues the branch); the size and author filters read only the newest 1,000 for
  // a 50-commit page.
  const n = 1500;
  let stream = '';
  for (let i = 1; i <= n; i++) {
    stream += `commit refs/heads/main\ncommitter Test <test@example.com> ${1_700_000_000 + i} +0000\ndata ${`c${i}`.length}\nc${i}\n`;
    stream += `M 644 inline f.txt\ndata ${String(i).length}\n${i}\n\n`;
  }
  execFileSync('git', ['fast-import', '--quiet'], { cwd: dir, input: stream });
  git('checkout', '-q', 'main');
  const first = git('rev-list', '--max-parents=0', 'HEAD').trim();
  const found = await listCommits(dir, 50, undefined, { hash: first.slice(0, 8) });
  assert.deepEqual(found.map((c) => c.subject), ['c1']);
  // Combined with a size filter, which on its own would stop at the newest 1,000.
  assert.deepEqual((await listCommits(dir, 50, undefined, { hash: first.slice(0, 8), maxLines: 5 })).map((c) => c.subject), ['c1']);
});

test('commitFilterArgs: user text cannot become a git option', () => {
  assert.deepEqual(commitFilterArgs({}), []);
  assert.deepEqual(splitFilePatterns('*.ts, *.{js,jsx}, /src/ai/'), ['*.ts', '*.{js,jsx}', 'src/ai']);
  assert.equal(hasCommitFilter({ message: ' ', author: ' ', since: ' ', until: ' ', path: '/', excludePath: ' , ' }), false);
  assert.equal(hasCommitFilter({ author: 'alice' }), true);
  assert.equal(hasCommitFilter({ excludeAuthor: ' , ' }), false);
  assert.equal(hasCommitFilter({ hash: '26f6cff' }), true);
  assert.equal(hasCommitFilter({ hash: 'abc, not-hex' }), false);
  assert.deepEqual(splitHashParts(' 26F6CFF , abc, 4e937fc, g123456 '), ['26f6cff', '4e937fc']);
  assert.equal(isHashPart('abcd'), true);
  assert.equal(isHashPart('a'.repeat(64)), true);
  assert.equal(isHashPart('a'.repeat(65)), false);
  assert.equal(isHashPart('--all'), false);
  assert.equal(hasCommitFilter({ excludeAuthor: 'bot' }), true);
  assert.equal(hasCommitFilter({ since: '2026-01-01' }), true);
  assert.equal(hasCommitFilter({ until: '2026-01-31' }), true);
  assert.equal(hasCommitFilter({ minFiles: 2 }), true);
  assert.equal(hasCommitFilter({ maxFiles: 5 }), true);
  assert.equal(hasCommitFilter({ minLines: 10 }), true);
  assert.equal(hasCommitFilter({ maxLines: 100 }), true);
  assert.equal(hasCommitFilter({ excludePath: '*.md' }), true);
  const args = commitFilterArgs({
    message: '--output=/tmp/x',
    author: '--all',
    since: '2026-01-01',
    until: '2026-01-31',
    path: '--all',
    excludePath: '--stat',
  });
  assert.ok(args.includes('--grep=--output=/tmp/x'));
  assert.ok(args.includes('--author=--all'));
  assert.ok(args.includes('--since=2026-01-01 00:00:00'));
  assert.ok(args.includes('--until=2026-01-31 23:59:59'));
  const sep = args.indexOf('--');
  assert.ok(sep > 0 && args.slice(sep + 1).every((a) => a.startsWith(':(glob,icase')));
  // Exclude-only adds '.' before :(exclude) pathspecs so git has a positive base.
  const exOnly = commitFilterArgs({ excludePath: '*.md' });
  const exSep = exOnly.indexOf('--');
  assert.equal(exOnly[exSep + 1], '.');
  assert.equal(exOnly[exSep + 2], ':(glob,icase,exclude)**/*.md');
});

test('listCommits: an empty repository lists nothing, while real git failures are reported', async () => {
  const empty = repo('list-empty');
  assert.deepEqual(await listCommits(empty.dir, 50), []);
  assert.deepEqual(await listCommits(empty.dir, 50, undefined, { minFiles: 1 }), []);

  const { dir, git, write } = repo('list-error');
  write('a.txt', 'a\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  await assert.rejects(listCommits(dir, 50, 'no-such-ref..HEAD'));
  // A corrupt HEAD commit must not read as "no commits yet".
  const sha = git('rev-parse', 'HEAD').trim();
  fs.rmSync(path.join(dir, '.git', 'objects', sha.slice(0, 2), sha.slice(2)), { force: true });
  await assert.rejects(listCommits(dir, 50));
});
