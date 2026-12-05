import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { decodeTextBuffer, decodeUtf16Buffer, diffLinesToHunks } from '../core/utf16';
import { commitSession, fileAtCommit, workingSession } from '../core/git';
import { renderFileDiff } from '../core/diff';

/** Encode text as SSMS "Unicode" (UTF-16 LE with BOM and CRLF line endings). */
function encodeUtf16Le(text: string): Buffer {
  const bom = Buffer.from([0xff, 0xfe]);
  return Buffer.concat([bom, Buffer.from(text, 'utf16le')]);
}

/** Encode text as UTF-16 BE with BOM. */
function encodeUtf16Be(text: string): Buffer {
  const bom = Buffer.from([0xfe, 0xff]);
  const body = Buffer.from(text, 'utf16le');
  body.swap16();
  return Buffer.concat([bom, body]);
}

let tmp: string;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-utf16-'));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

function repo(name: string) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...args],
      { cwd: dir, encoding: 'utf8' },
    );
  const write = (f: string, content: string | Buffer) => {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), content);
  };
  git('init', '-q');
  return { dir, git, write };
}

test('decodeUtf16Buffer decodes UTF-16 LE/BE with BOM, normalizes CRLF, and rejects binary/UTF-32', () => {
  const sql = 'USE [AppDb]\r\nGO\r\nCREATE PROCEDURE [dbo].[GetOrders] AS SELECT 1;\r\n';
  const le = decodeUtf16Buffer(encodeUtf16Le(sql));
  assert.deepEqual(le, {
    encoding: 'utf-16le',
    text: 'USE [AppDb]\nGO\nCREATE PROCEDURE [dbo].[GetOrders] AS SELECT 1;\n',
  });

  const be = decodeUtf16Buffer(encodeUtf16Be(sql));
  assert.deepEqual(be, {
    encoding: 'utf-16be',
    text: 'USE [AppDb]\nGO\nCREATE PROCEDURE [dbo].[GetOrders] AS SELECT 1;\n',
  });

  // Rejects UTF-32 LE BOM (FF FE 00 00) and plain UTF-8 / binary data.
  assert.equal(decodeUtf16Buffer(Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x41, 0x00, 0x00, 0x00])), undefined);
  assert.equal(decodeUtf16Buffer(Buffer.from('SELECT 1;\n', 'utf8')), undefined);
  assert.equal(decodeUtf16Buffer(Buffer.from([0xff, 0xfe, 0x41])), undefined); // odd byte length
  assert.equal(decodeTextBuffer(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01])), undefined); // binary NUL
});

test('diffLinesToHunks produces unified hunks with 3 lines of context and accurate line numbers', () => {
  const before = [
    'USE [AppDb]',
    'GO',
    'CREATE TABLE [dbo].[Orders] (',
    '  [Id] INT PRIMARY KEY,',
    '  [Total] DECIMAL(10,2),',
    '  [CreatedAt] DATETIME2',
    ');',
    'GO',
    'SELECT 1;',
    'SELECT 2;',
    'SELECT 3;',
    'SELECT 4;',
    'SELECT 5;',
    'SELECT 6;',
    'SELECT 7;',
    'SELECT 8;',
    'SELECT 9;',
  ].join('\n') + '\n';

  const after = [
    'USE [AppDb]',
    'GO',
    'CREATE TABLE [dbo].[Orders] (',
    '  [Id] INT PRIMARY KEY,',
    '  [Total] DECIMAL(18,4),',
    '  [Currency] CHAR(3) NOT NULL,',
    '  [CreatedAt] DATETIME2',
    ');',
    'GO',
    'SELECT 1;',
    'SELECT 2;',
    'SELECT 3;',
    'SELECT 4;',
    'SELECT 5;',
    'SELECT 6;',
    'SELECT 7;',
    'SELECT 8;',
    'SELECT 900;',
  ].join('\n') + '\n';

  const { hunks, additions, deletions } = diffLinesToHunks(before, after);
  assert.equal(additions, 3);
  assert.equal(deletions, 2);
  assert.equal(hunks.length, 2);
  assert.equal(hunks[0].header, '@@ -2,7 +2,8 @@');
  assert.equal(hunks[1].header, '@@ -14,4 +15,4 @@');
  assert.ok(hunks[0].lines.some((l) => l.kind === 'del' && l.oldLine === 5 && l.text.includes('DECIMAL(10,2)')));
  assert.ok(hunks[0].lines.some((l) => l.kind === 'add' && l.newLine === 5 && l.text.includes('DECIMAL(18,4)')));
  assert.ok(hunks[0].lines.some((l) => l.kind === 'add' && l.newLine === 6 && l.text.includes('[Currency]')));
  assert.ok(hunks[1].lines.some((l) => l.kind === 'add' && l.newLine === 18 && l.text === 'SELECT 900;'));
});

test('commitSession and workingSession decode SSMS UTF-16 LE .sql scripts (added, modified, deleted, staged, untracked, encoding change)', async () => {
  const { dir, git, write } = repo('ssms-sql');

  // Commit 1: add a UTF-16 LE .sql file + a real binary file + a UTF-8 .sql file
  const v1 = 'USE [Sales]\r\nGO\r\nCREATE PROCEDURE [dbo].[ListCustomers]\r\nAS\r\nSELECT Id, Name FROM dbo.Customers;\r\nGO\r\n';
  write('sql/ListCustomers.sql', encodeUtf16Le(v1));
  write('sql/Utf8Script.sql', 'SELECT 1;\n');
  write('bin/data.bin', Buffer.from([0x00, 0x01, 0x02, 0x03, 0xff]));
  git('add', '-A');
  git('commit', '-q', '-m', 'Add initial SSMS script');
  const sha1 = git('rev-parse', 'HEAD').trim();

  const s1 = await commitSession(dir, sha1, []);
  const addedSql = s1.files.find((f) => f.path === 'sql/ListCustomers.sql')!;
  assert.equal(addedSql.binary, false);
  assert.equal(addedSql.excluded, undefined);
  assert.equal(addedSql.encoding, 'utf-16le');
  assert.equal(addedSql.additions, 6);
  assert.equal(addedSql.deletions, 0);
  assert.equal(addedSql.hunks.length, 1);
  assert.ok(renderFileDiff(addedSql, 4000).includes('CREATE PROCEDURE [dbo].[ListCustomers]'));

  // Real binary file stays excluded as binary.
  const binFile = s1.files.find((f) => f.path === 'bin/data.bin')!;
  assert.equal(binFile.binary, true);
  assert.equal(binFile.excluded, true);
  assert.equal(binFile.excludedReason, 'binary file');

  // fileAtCommit also decodes UTF-16 LE cleanly.
  assert.equal(
    await fileAtCommit(dir, sha1, 'sql/ListCustomers.sql'),
    'USE [Sales]\nGO\nCREATE PROCEDURE [dbo].[ListCustomers]\nAS\nSELECT Id, Name FROM dbo.Customers;\nGO\n',
  );

  // Commit 2: modify UTF-16 LE .sql file and convert Utf8Script.sql to UTF-16 LE with a change
  const v2 = 'USE [Sales]\r\nGO\r\nCREATE PROCEDURE [dbo].[ListCustomers]\r\nAS\r\nSELECT Id, Name, Email FROM dbo.Customers WHERE Active = 1;\r\nGO\r\n';
  write('sql/ListCustomers.sql', encodeUtf16Le(v2));
  write('sql/Utf8Script.sql', encodeUtf16Le('SELECT 1;\r\nSELECT 2;\r\n'));
  git('add', '-A');
  git('commit', '-q', '-m', 'Add Email column and filter active customers');
  const sha2 = git('rev-parse', 'HEAD').trim();

  const s2 = await commitSession(dir, sha2, []);
  const modSql = s2.files.find((f) => f.path === 'sql/ListCustomers.sql')!;
  assert.equal(modSql.binary, false);
  assert.equal(modSql.encoding, 'utf-16le');
  assert.equal(modSql.additions, 1);
  assert.equal(modSql.deletions, 1);
  assert.ok(modSql.hunks[0].lines.some((l) => l.kind === 'add' && l.text.includes('WHERE Active = 1')));

  const convSql = s2.files.find((f) => f.path === 'sql/Utf8Script.sql')!;
  assert.equal(convSql.binary, false);
  assert.equal(convSql.encoding, 'utf-16le');
  assert.equal(convSql.additions, 1);
  assert.equal(convSql.deletions, 0);

  // Working tree: staged change vs unstaged change + untracked UTF-16 LE .sql file
  const v3Staged = v2.replace('WHERE Active = 1;', 'WHERE Active = 1 ORDER BY Name;');
  write('sql/ListCustomers.sql', encodeUtf16Le(v3Staged));
  git('add', 'sql/ListCustomers.sql');
  const v3Unstaged = v2.replace('WHERE Active = 1;', 'WHERE Active = 1 ORDER BY Id;');
  write('sql/ListCustomers.sql', encodeUtf16Le(v3Unstaged));
  write('sql/NewProc.sql', encodeUtf16Le('CREATE VIEW dbo.ActiveUsers AS SELECT 1 AS X;\r\n'));

  const stagedSession = await workingSession(dir, [], false, { staged: true });
  const stagedSql = stagedSession.files.find((f) => f.path === 'sql/ListCustomers.sql')!;
  assert.equal(stagedSql.binary, false);
  assert.ok(stagedSql.hunks[0].lines.some((l) => l.kind === 'add' && l.text.includes('ORDER BY Name')));
  assert.equal(stagedSession.files.find((f) => f.path === 'sql/NewProc.sql'), undefined);

  const workSession = await workingSession(dir, []);
  const workSql = workSession.files.find((f) => f.path === 'sql/ListCustomers.sql')!;
  assert.equal(workSql.binary, false);
  assert.ok(workSql.hunks[0].lines.some((l) => l.kind === 'add' && l.text.includes('ORDER BY Id')));
  const untrackedSql = workSession.files.find((f) => f.path === 'sql/NewProc.sql')!;
  assert.equal(untrackedSql.binary, false);
  assert.equal(untrackedSql.encoding, 'utf-16le');
  assert.equal(untrackedSql.additions, 1);
  assert.ok(untrackedSql.hunks[0].lines[0].text.includes('CREATE VIEW dbo.ActiveUsers'));

  // Commit 3: delete the UTF-16 LE .sql file
  fs.unlinkSync(path.join(dir, 'sql/ListCustomers.sql'));
  fs.unlinkSync(path.join(dir, 'sql/NewProc.sql'));
  git('add', '-A');
  git('commit', '-q', '-m', 'Remove ListCustomers script');
  const sha3 = git('rev-parse', 'HEAD').trim();

  const s3 = await commitSession(dir, sha3, []);
  const delSql = s3.files.find((f) => f.path === 'sql/ListCustomers.sql')!;
  assert.equal(delSql.status, 'deleted');
  assert.equal(delSql.binary, false);
  assert.equal(delSql.encoding, 'utf-16le');
  assert.equal(delSql.deletions, 6);
  assert.equal(delSql.additions, 0);
});

test('UTF-8 text that .gitattributes marks binary is diffed as text when LogicDistillery reads its language', async () => {
  const { dir, git, write } = repo('attr-binary');
  write('.gitattributes', '*.sql -diff\n*.cs binary\n*.txt binary\n');
  write('db/Fees.sql', 'CREATE PROCEDURE dbo.LateFee AS\nSELECT 10;\n');
  write('src/Fees.cs', 'class Fees {\n  int Late(int d) => d > 5 ? 10 : 0;\n}\n');
  write('notes.txt', 'one\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'one');
  write('db/Fees.sql', 'CREATE PROCEDURE dbo.LateFee AS\nSELECT 12;\n');
  write('src/Fees.cs', 'class Fees {\n  int Late(int d) => d > 3 ? 10 : 0;\n}\n');
  write('notes.txt', 'two\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'two');
  const sha = git('rev-parse', 'HEAD').trim();

  const check = (files: { path: string; binary: boolean; encoding?: string; additions: number; deletions: number; hunks: unknown[] }[]) => {
    for (const p of ['db/Fees.sql', 'src/Fees.cs']) {
      const f = files.find((x) => x.path === p)!;
      assert.equal(f.binary, false, p);
      assert.equal(f.encoding, undefined, `${p}: plain UTF-8`);
      assert.deepEqual([f.additions, f.deletions, f.hunks.length], [1, 1, 1], p);
    }
    assert.equal(files.find((x) => x.path === 'notes.txt')!.binary, true, 'not a LogicDistillery language: stays binary');
  };
  const s = await commitSession(dir, sha, []);
  check(s.files);
  assert.ok(renderFileDiff(s.files.find((f) => f.path === 'src/Fees.cs')!, 4000).includes('d > 3'));

  write('src/Fees.cs', 'class Fees {\n  int Late(int d) => d > 1 ? 10 : 0;\n}\n');
  write('db/Fees.sql', 'CREATE PROCEDURE dbo.LateFee AS\nSELECT 15;\n');
  write('notes.txt', 'three\n');
  const w = await workingSession(dir, []);
  check(w.files);
});
