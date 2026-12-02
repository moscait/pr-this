import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { commitSession, workingSession } from '../core/git';
import { WorkerDistiller, type LogicDistiller } from '../logic/client';
import { LOGIC_FILES, LogicModuleError, LogicModuleStore, logicLanguageOf } from '../logic/modules';
import type { LdChangedRules, LdHunk } from '../logic/protocol';
import { RuleIrCache, SessionLogic, rulePseudocode, toFileLogic } from '../logic/session';
import type { ChangeSession, DiffFile, LogicLanguage } from '../shared/types';

// Real modules are downloaded once per machine into a temp folder shared by test runs, through the same checksum checks
// the extension uses. The worker is built next to the tests by `node esbuild.mjs --tests`.
const moduleDir = path.join(os.tmpdir(), 'pr-this-test-logic-modules');
const workerPath = path.join(process.cwd(), 'dist-test-worker', 'logicWorker.js');

function repo(): { dir: string; git: (...args: string[]) => string; write: (f: string, content: string | Buffer) => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-logic-'));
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

/** Records what it was asked; a file's "RuleIR" is its path and text, and every file has one modified rule `main`. */
class FakeDistiller implements LogicDistiller {
  readonly distillerVersion = '9.9.9';
  distilled: { language: LogicLanguage; filePath: string; source: string }[] = [];
  compared: { before?: string; after?: string; hunks: LdHunk[] }[] = [];
  failLanguage?: LogicLanguage;
  failFile?: string;

  async isDownloaded(): Promise<boolean> {
    return true;
  }
  async distill(language: LogicLanguage, filePath: string, source: string): Promise<string> {
    if (language === this.failLanguage) throw new LogicModuleError('the server returned 404.');
    if (filePath === this.failFile) throw new Error('parse failed');
    this.distilled.push({ language, filePath, source });
    return JSON.stringify({ filePath, source });
  }
  async changedRules(_l: LogicLanguage, before: string | undefined, after: string | undefined, hunks: LdHunk[]): Promise<LdChangedRules> {
    this.compared.push({ before, after, hunks });
    const change = !before ? 'added' : !after ? 'removed' : 'modified';
    return {
      rules: [
        {
          qualified_name: 'main',
          change,
          before_lines: before ? { start_line: 1, end_line: 2 } : null,
          after_lines: after ? { start_line: 1, end_line: 3 } : null,
          before_pseudocode: before ? 'RETURN 1\n' : null,
          after_pseudocode: after ? 'RETURN 2\n' : null,
        },
      ],
      outside_rules: [{ old_start: 9, old_lines: 0, new_start: 10, new_lines: 1 }],
    };
  }
  dispose(): void {}
}

async function distilled(session: ChangeSession, enabled: LogicLanguage[], logic: SessionLogic) {
  const changes: string[] = [];
  await logic.distill(session, { enabled: new Set(enabled), onChange: (f) => changes.push(`${f.path}:${f.logicStatus}`) });
  return { byPath: new Map(session.files.map((f) => [f.path, f] as [string, DiffFile])), changes };
}

test('logicLanguageOf maps the extensions LogicDistillery reads', () => {
  assert.equal(logicLanguageOf('a/B.java'), 'java');
  assert.equal(logicLanguageOf('x.PY'), 'python');
  assert.equal(logicLanguageOf('x.tsx'), 'typescript');
  assert.equal(logicLanguageOf('types.d.ts'), undefined);
  assert.equal(logicLanguageOf('Program.cs'), 'csharp');
  assert.equal(logicLanguageOf('proc.sql'), 'tsql');
  assert.equal(logicLanguageOf('a.js'), 'javascript');
  assert.equal(logicLanguageOf('lib/x.CJS'), 'javascript');
  assert.equal(logicLanguageOf('App.jsx'), 'javascript');
  assert.equal(logicLanguageOf('a.json'), undefined);
});

test('rulePseudocode drops the trailing newline and treats empty as absent', () => {
  assert.equal(rulePseudocode('FUNCTION f\n  RETURN x\n'), 'FUNCTION f\n  RETURN x');
  assert.equal(rulePseudocode(''), undefined);
  assert.equal(rulePseudocode(undefined), undefined);
});

test('toFileLogic maps LogicDistillery field names', () => {
  const r = toFileLogic('java', '1.4.0', {
    rules: [{ qualified_name: 'P.tax', change: 'reformatted', before_lines: { start_line: 2, end_line: 4 }, after_lines: { start_line: 2, end_line: 5 } }],
    outside_rules: [{ old_start: 1, old_lines: 1, new_start: 1, new_lines: 2 }],
  });
  assert.deepEqual(r, {
    language: 'java',
    distiller: '1.4.0',
    rules: [{ name: 'P.tax', change: 'reformatted', before: { start: 2, end: 4 }, after: { start: 2, end: 5 }, beforePseudocode: undefined, afterPseudocode: undefined }],
    outsideRules: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 2 }],
  });
});

test('LogicModuleStore refuses a module that does not match its pin', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-logic-store-'));
  try {
    const bytes = LOGIC_FILES.loader.bytes;
    const fake = (async () => new Response(new Uint8Array(bytes))) as typeof fetch;
    await assert.rejects(new LogicModuleStore(dir, fake).load('loader'), (e: Error) => e instanceof LogicModuleError && /checksum/.test(e.message));
    assert.equal(fs.existsSync(path.join(dir, 'v0.1.2', 'distiller.mjs')), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SessionLogic: both sides of a commit, hunks, renames, files it skips, and the cache', async () => {
  const { dir, git, write } = repo();
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-logic-cache-'));
  try {
    write('Calc.java', 'class Calc {\n  int f() { return 1; }\n}\n');
    write('old.py', 'def g():\n    return 1\n');
    write('Gone.cs', 'class Gone {}\n');
    write('app.ts', 'export const a = 1;\n');
    write('.env.sql', 'select 1\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'one');
    write('Calc.java', 'class Calc {\n  int f() { return 2; }\n  int g() { return 3; }\n}\n');
    git('mv', 'old.py', 'renamed.py');
    write('renamed.py', 'def g():\n    return 2\n');
    git('rm', '-q', 'Gone.cs');
    write('New.java', 'class New {}\n');
    write('app.ts', 'export const a = 2;\n');
    write('.env.sql', 'select 2\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'two');

    const fake = new FakeDistiller();
    const logic = new SessionLogic(fake, new RuleIrCache(cacheDir));
    const session = await commitSession(dir, 'HEAD', []);
    const { byPath, changes } = await distilled(session, ['java', 'python', 'csharp', 'tsql'], logic);

    const calc = byPath.get('Calc.java')!;
    assert.equal(calc.logicStatus, 'ready');
    assert.deepEqual(calc.logic?.rules.map((r) => [r.name, r.change, r.beforePseudocode, r.afterPseudocode]), [['main', 'modified', 'RETURN 1', 'RETURN 2']]);
    assert.equal(calc.logic?.distiller, '9.9.9');
    assert.deepEqual(calc.logic?.outsideRules, [{ oldStart: 9, oldLines: 0, newStart: 10, newLines: 1 }]);
    const calcCompare = fake.compared.find((c) => c.after?.includes('Calc.java'))!;
    assert.deepEqual(
      calcCompare.hunks,
      calc.hunks.map((h) => ({ old_start: h.oldStart, old_lines: h.oldLines, new_start: h.newStart, new_lines: h.newLines })),
    );
    // The before side of a rename is distilled under its old path.
    assert.ok(fake.distilled.some((d) => d.filePath === 'old.py') && fake.distilled.some((d) => d.filePath === 'renamed.py'));
    assert.equal(byPath.get('New.java')!.logic?.rules[0].change, 'added');
    assert.equal(byPath.get('Gone.cs')!.logic?.rules[0].change, 'removed');
    // TypeScript was not turned on (the UI may suggest it), and a secrets file is never distilled.
    assert.equal(byPath.get('app.ts')!.logicStatus, 'off');
    assert.equal(byPath.get('.env.sql')!.logicStatus, undefined);
    assert.ok(!fake.distilled.some((d) => d.filePath === '.env.sql'));
    assert.ok(changes.includes('Calc.java:pending') && changes.includes('Calc.java:ready'));

    // Running again reuses RuleIR: from memory, then from disk with a fresh cache.
    const first = fake.distilled.length;
    await distilled(await commitSession(dir, 'HEAD', []), ['java', 'python', 'csharp'], logic);
    await distilled(await commitSession(dir, 'HEAD', []), ['java', 'python', 'csharp'], new SessionLogic(fake, new RuleIrCache(cacheDir)));
    assert.equal(fake.distilled.length, first);

    // Turning a language off clears its files on the next run.
    const again = await commitSession(dir, 'HEAD', []);
    await distilled(again, ['java', 'python'], logic);
    const { byPath: off } = await distilled(again, ['python'], logic);
    assert.equal(off.get('Calc.java')!.logicStatus, 'off');
    assert.equal(off.get('Calc.java')!.logic, undefined);
    assert.equal(off.get('renamed.py')!.logicStatus, 'ready');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('SessionLogic: uncommitted UTF-16 T-SQL is decoded before distilling', async () => {
  const { dir, git, write } = repo();
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-logic-cache-'));
  const utf16 = (s: string) => Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(s, 'utf16le')]);
  try {
    write('proc.sql', utf16('CREATE PROCEDURE p AS SELECT 1\r\n'));
    git('add', '-A');
    git('commit', '-q', '-m', 'one');
    write('proc.sql', utf16('CREATE PROCEDURE p AS SELECT 2\r\n'));
    const fake = new FakeDistiller();
    const session = await workingSession(dir, []);
    const { byPath } = await distilled(session, ['tsql'], new SessionLogic(fake, new RuleIrCache(cacheDir)));
    assert.equal(byPath.get('proc.sql')!.logicStatus, 'ready');
    assert.deepEqual(
      fake.distilled.map((d) => d.source),
      ['CREATE PROCEDURE p AS SELECT 1\n', 'CREATE PROCEDURE p AS SELECT 2\n'],
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('SessionLogic: a module that cannot be downloaded fails its language once; a bad file fails only itself', async () => {
  const { dir, git, write } = repo();
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-logic-cache-'));
  try {
    write('A.java', 'class A {}\n');
    write('B.java', 'class B {}\n');
    write('a.py', 'x = 1\n');
    write('b.py', 'y = 1\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'one');
    const fake = new FakeDistiller();
    fake.failLanguage = 'java';
    fake.failFile = 'a.py';
    const { byPath } = await distilled(await commitSession(dir, 'HEAD', []), ['java', 'python'], new SessionLogic(fake, new RuleIrCache(cacheDir)));
    for (const p of ['A.java', 'B.java']) {
      assert.equal(byPath.get(p)!.logicStatus, 'unavailable');
      assert.equal(byPath.get(p)!.logicNote, 'Java logic unavailable: the server returned 404.');
    }
    assert.equal(byPath.get('a.py')!.logicStatus, 'unavailable');
    assert.match(byPath.get('a.py')!.logicNote!, /Couldn't describe the logic: parse failed/);
    assert.equal(byPath.get('b.py')!.logicStatus, 'ready');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('WorkerDistiller: the real Java module finds a modified and a reformatted rule', async () => {
  const d = new WorkerDistiller(workerPath, new LogicModuleStore(moduleDir));
  try {
    const before = 'class P {\n  int tax(int x) {\n    return x * 2;\n  }\n  int keep(int y) { return y; }\n}\n';
    const after = 'class P {\n  int tax(int x) {\n    if (x > 10) return x * 3;\n    return x * 2;\n  }\n  int keep(int   y) {   return y; }\n}\n';
    const [a, b] = await Promise.all([d.distill('java', 'P.java', before), d.distill('java', 'P.java', after)]);
    const r = await d.changedRules('java', a, b, [
      { old_start: 3, old_lines: 1, new_start: 3, new_lines: 2 },
      { old_start: 5, old_lines: 1, new_start: 6, new_lines: 1 },
    ]);
    const logic = toFileLogic('java', d.distillerVersion, r);
    const byName = new Map(logic.rules.map((x) => [x.name, x]));
    assert.equal(byName.get('P.tax')?.change, 'modified');
    assert.equal(byName.get('P.keep')?.change, 'reformatted');
    assert.equal(byName.get('P.tax')?.beforePseudocode, 'FUNCTION P.tax\n  INPUTS: x: int\n  RETURNS: int\n  RETURN x * 2');
    assert.match(byName.get('P.tax')!.afterPseudocode!, /^FUNCTION P\.tax\n[\s\S]*IF x > 10 THEN\n\s+RETURN x \* 3\n[\s\S]*RETURN x \* 2$/);
    assert.equal(await d.isDownloaded('java'), true);

    // Cancelling drops the answer without stopping the worker.
    const ctl = new AbortController();
    const cancelled = d.distill('java', 'P.java', before, ctl.signal);
    ctl.abort();
    await assert.rejects(cancelled, /Cancelled/);
    assert.ok(await d.distill('java', 'P.java', after));
  } finally {
    d.dispose();
  }
});

test('WorkerDistiller: a request that takes too long is stopped with a reason', async () => {
  const d = new WorkerDistiller(workerPath, new LogicModuleStore(moduleDir), { timeoutMs: 1 });
  try {
    const big = `class Big {\n${Array.from({ length: 3000 }, (_, i) => `  int m${i}(int x) { if (x > ${i}) return x; return ${i}; }`).join('\n')}\n}\n`;
    await assert.rejects(d.distill('java', 'Big.java', big), /took longer than/);
  } finally {
    d.dispose();
  }
  const ok = new WorkerDistiller(workerPath, new LogicModuleStore(moduleDir));
  try {
    assert.ok(await ok.distill('java', 'P.java', 'class P {}\n'));
  } finally {
    ok.dispose();
  }
});

// ---------------------------------------------------------------------------
// Shared helpers used by the webview

import { hunkForRule, isCosmetic, logicPillText } from '../shared/logic';
import type { ChangedRule, FileLogic } from '../shared/types';

const fl = (rules: Partial<ChangedRule>[], outside = 0): FileLogic => ({
  language: 'java',
  distiller: '1.4.0',
  rules: rules.map((r, i) => ({ name: `r${i}`, change: 'modified', ...r })),
  outsideRules: Array.from({ length: outside }, () => ({ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1 })),
});

test('logicPillText and isCosmetic', () => {
  assert.equal(logicPillText(fl([{}, { change: 'added' }, { change: 'reformatted' }])), '2 rules changed · 1 reformatted');
  assert.equal(logicPillText(fl([{}])), '1 rule changed');
  assert.equal(logicPillText(fl([{ change: 'reformatted' }, { change: 'reformatted' }])), 'Cosmetic');
  assert.equal(isCosmetic(fl([{ change: 'reformatted' }])), true);
  // An import or field change outside every rule is not cosmetic.
  assert.equal(isCosmetic(fl([{ change: 'reformatted' }], 1)), false);
  assert.equal(logicPillText(fl([{ change: 'reformatted' }], 1)), '1 reformatted');
  assert.equal(logicPillText(fl([], 2)), 'Outside rules only');
  assert.equal(logicPillText(fl([])), 'No rules changed');
});

test('hunkForRule finds the hunk on either side, including pure deletions', () => {
  const h = (index: number, oldStart: number, oldLines: number, newStart: number, newLines: number) =>
    ({ index, header: '', oldStart, oldLines, newStart, newLines, lines: [] });
  const file = { hunks: [h(1, 3, 2, 3, 2), h(2, 20, 3, 20, 0), h(3, 40, 0, 37, 4)] };
  assert.equal(hunkForRule(file, { name: 'a', change: 'modified', before: { start: 2, end: 5 }, after: { start: 2, end: 5 } })?.index, 1);
  // Lines only deleted from the rule: the new side has no lines in that hunk.
  assert.equal(hunkForRule(file, { name: 'b', change: 'modified', before: { start: 18, end: 25 }, after: { start: 18, end: 22 } })?.index, 2);
  assert.equal(hunkForRule(file, { name: 'c', change: 'added', after: { start: 37, end: 40 } })?.index, 3);
  assert.equal(hunkForRule(file, { name: 'd', change: 'reformatted', before: { start: 60, end: 61 }, after: { start: 60, end: 61 } }), undefined);
});

test('WorkerDistiller: the real JavaScript module describes a CommonJS export', async () => {
  const d = new WorkerDistiller(workerPath, new LogicModuleStore(moduleDir));
  try {
    const before = 'const RATE = 2;\nexports.lateFee = function lateFee(amount, days) {\n  return amount * RATE;\n};\n';
    const after = 'const RATE = 2;\nexports.lateFee = function lateFee(amount, days = 0) {\n  if (days <= 5) return 0;\n  return amount * RATE;\n};\n';
    const [a, b] = await Promise.all([d.distill('javascript', 'fees.cjs', before), d.distill('javascript', 'fees.cjs', after)]);
    const r = toFileLogic('javascript', d.distillerVersion, await d.changedRules('javascript', a, b, [{ old_start: 2, old_lines: 2, new_start: 2, new_lines: 3 }]));
    const fee = r.rules.find((x) => /lateFee$/.test(x.name));
    assert.equal(fee?.change, 'modified');
    assert.match(fee!.afterPseudocode!, /IF days <= 5 THEN\n\s+RETURN 0/);
    assert.doesNotMatch(fee!.beforePseudocode!, /IF/);
  } finally {
    d.dispose();
  }
});
