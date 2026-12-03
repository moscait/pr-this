import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WorkerDistiller, type LogicDistiller } from '../logic/client';
import { LogicModuleStore, logicLanguageOf } from '../logic/modules';
import { distillPath, RuleIrCache, RuleIrSource } from '../logic/ruleIr';
import { MetricsError, toFileMetrics } from '../metrics/session';
import type { FileMetrics } from '../shared/types';

// Metrics come from LogicDistillery's real modules, downloaded once per machine into the temp folder the logic tests
// share, through the same checksum checks the extension uses. The worker is built by `node esbuild.mjs --tests`.
const moduleDir = path.join(os.tmpdir(), 'pr-this-test-logic-modules');
const workerPath = path.join(process.cwd(), 'dist-test-worker', 'logicWorker.js');
const distiller = new WorkerDistiller(workerPath, new LogicModuleStore(moduleDir));
after(() => distiller.dispose());

async function measure(filePath: string, source: string): Promise<FileMetrics> {
  const lang = logicLanguageOf(filePath);
  if (!lang) throw new MetricsError('Metrics are not available for this file type.');
  return toFileMetrics(await distiller.distill(lang, distillPath(filePath), source));
}

const fns = (m: FileMetrics) => m.functions.map((f) => [f.name, f.complexity, f.nesting, f.params]);

test('metrics cover every LogicDistillery language; .mts and .cts are read as TypeScript; declaration files are skipped', () => {
  assert.equal(logicLanguageOf('a/B.java'), 'java');
  assert.equal(logicLanguageOf('x.MJS'), 'javascript');
  assert.equal(logicLanguageOf('x.tsx'), 'typescript');
  assert.equal(logicLanguageOf('x.mts'), 'typescript');
  assert.equal(logicLanguageOf('x.cts'), 'typescript');
  assert.equal(logicLanguageOf('Program.cs'), 'csharp');
  assert.equal(logicLanguageOf('a.py'), 'python');
  assert.equal(logicLanguageOf('proc.sql'), 'tsql');
  for (const d of ['types.d.ts', 'types.d.mts', 'types.d.cts']) assert.equal(logicLanguageOf(d), undefined);
  assert.equal(logicLanguageOf('README.md'), undefined);
  assert.equal(distillPath('src/a.mts'), 'src/a.ts');
  assert.equal(distillPath('src/a.CTS'), 'src/a.ts');
  assert.equal(distillPath('src/a.tsx'), 'src/a.tsx');
});

test('JavaScript: complexity, nesting, params and names', async () => {
  const m = await measure(
    'a.js',
    `// header comment
function f(a, b) {
  if (a && b || c) {
    while (x) {}
  } else if (b) {
    return a ? 1 : 2;
  }
  const g = (x) => x ?? 1;
  switch (a) { case 1: break; case 2: break; default: }
  try {} catch (e) {}
  for (const k of ks) {}
  return 0;
}
class C {
  m(p, q = 1, ...r) { /* c */ return p; }
}
const h = function () {};
module.exports = { f };
`,
  );
  assert.deepEqual(fns(m), [
    ['f', 11, 2, 2],
    ['g', 2, 0, 1],
    ['C.m', 1, 0, 3],
    ['h', 1, 0, 0],
  ]);
  assert.equal(m.functions[0].line, 2);
  assert.equal(m.functions[0].lines, 12);
  assert.equal(m.complexity, 15);
  assert.equal(m.syntaxErrors, false);
});

test('TypeScript and TSX: classes, abstract members and arrow functions', async () => {
  const ts = await measure(
    'a.ts',
    `interface I { m(a: number): void; }
export abstract class S<T> {
  abstract go(): void;
  run(a: number, b?: string): number {
    for (let i = 0; i < a; i++) { if (b) { return i; } }
    return 0;
  }
}
export const k = async <T,>(x: T): Promise<T> => x;
`,
  );
  assert.deepEqual(fns(ts), [
    ['S.run', 3, 2, 2],
    ['k', 1, 0, 1],
  ]);
  const tsx = await measure('C.tsx', 'export const C = (p: P) => <div>{p.a ? 1 : 2}</div>;\n');
  assert.deepEqual(fns(tsx), [['C', 2, 0, 1]]);
});

test('Java: methods and constructors; lambdas count toward their method; abstract methods are skipped', async () => {
  const m = await measure(
    'A.java',
    `package a;
/** Doc */
public class A {
  private int v;
  public A() { this.v = 0; }
  int f(int a, int b) {
    if (a > 0 && b > 0) {
      for (int i = 0; i < a; i++) { b++; }
    } else if (b < 0) {
      return a > 1 ? 1 : 2;
    }
    switch (a) { case 1: break; case 2: break; default: break; }
    try { g(); } catch (RuntimeException e) { }
    Runnable r = () -> { if (v > 0) {} };
    return b;
  }
  abstract static class B { abstract void x(); void y() {} }
  interface I { void z(); }
}
`,
  );
  assert.deepEqual(fns(m), [
    ['A.A', 1, 0, 0],
    ['A.f', 10, 2, 2],
    ['A.B.y', 1, 0, 0],
  ]);
  assert.equal(m.comments, 1);
});

test('C#: accessors, switch sections and expressions, local functions; auto-properties are skipped', async () => {
  const m = await measure(
    'A.cs',
    `namespace N;
// comment
public class A {
  public int P { get; set; }
  public int Q { get { return x > 0 ? 1 : 0; } }
  public A(int x) { }
  int F(int a, string b) {
    if (a > 0 && b != null) {
      foreach (var c in b) { }
    }
    var y = b ?? "";
    switch (a) { case 1: case 2: break; default: break; }
    var z = a switch { 1 => "one", 2 => "two", _ => "many" };
    int Local(int q) => q;
    return a;
  }
}
`,
  );
  assert.deepEqual(fns(m), [
    ['A.Q.get', 2, 0, 0],
    ['A.A', 1, 0, 1],
    ['A.F', 9, 2, 2],
    ['A.Local', 1, 0, 1],
  ]);
});

test('line counts: blank, comment-only, mixed and non-ASCII lines', async () => {
  const m = await measure('a.js', '// a\nconst a = 1; /* b */\n\n/* multi\n   line */\nconst é = "ü"; // c\n');
  assert.equal(m.lines, 6);
  assert.equal(m.comments, 5);
  assert.equal(m.code, 2);
});

test('syntax errors are flagged, not thrown; .mts is measured as TypeScript', async () => {
  const m = await measure('a.js', 'function f( {\n');
  assert.equal(m.syntaxErrors, true);
  const mts = await measure('a.mts', 'export function f(a: number): number { return a > 0 ? a : -a; }\n');
  assert.deepEqual(fns(mts), [['f', 2, 0, 1]]);
});

test('Python: elif, loops, except, boolean operators and comprehensions; lambdas count toward their def', async () => {
  const m = await measure(
    'calc.py',
    `"""Module docstring."""
class Calc:
    def total(self, items, *, rate=0.1):
        t = 0
        for i in items:
            if i > 0 and i < 100:
                t += i
            elif i < 0:
                t -= 1
        try:
            f = lambda x: x if x else 0
        except ValueError:
            pass
        return [x for x in items if x]
`,
  );
  assert.deepEqual(fns(m), [['Calc.total', 9, 2, 3]]);
  assert.equal(m.syntaxErrors, false);
});

test('T-SQL: IF, WHILE, CASE WHEN and CATCH count; AND in a WHERE clause does not', async () => {
  const m = await measure(
    'proc.sql',
    `CREATE PROCEDURE dbo.Settle @Id INT, @Force BIT
AS
BEGIN
  IF @Id > 0 AND @Force = 1
    UPDATE Orders SET State = CASE WHEN Paid = 1 THEN 'done' ELSE 'open' END WHERE Id = @Id AND State <> 'x';
  WHILE @Id < 10
    SET @Id = @Id + 1;
  BEGIN TRY
    SELECT 1;
  END TRY
  BEGIN CATCH
    SELECT 0;
  END CATCH
END
`,
  );
  assert.equal(m.functions.length, 1);
  assert.deepEqual([m.functions[0].complexity, m.functions[0].params], [6, 2]);
});

test('toFileMetrics: a RuleIR without file metrics (an older distiller) is refused', () => {
  assert.throws(() => toFileMetrics(JSON.stringify({ rules: [] })), MetricsError);
  const m = toFileMetrics(
    JSON.stringify({
      file_metrics: {
        line_count: 3,
        code_lines: 2,
        comment_lines: 1,
        total_complexity: 2,
        has_syntax_errors: false,
        functions: [{ name: 'f', line_span: { start_line: 2, end_line: 3 }, cyclomatic_complexity: 2, max_nesting_depth: 1, parameter_count: 0 }],
      },
    }),
  );
  assert.deepEqual(m, { lines: 3, code: 2, comments: 1, complexity: 2, syntaxErrors: false, functions: [{ name: 'f', line: 2, lines: 2, complexity: 2, nesting: 1, params: 0 }] });
});

// ---------------------------------------------------------------------------
// Measuring sessions

import { execFileSync } from 'child_process';
import { commitSession, workingSession } from '../core/git';
import { gitBlobSha, SessionMetrics } from '../metrics/session';
import { functionChanges, metricsTotals } from '../shared/metrics';
import type { ChangeSession, DiffFile, MetricsLanguage } from '../shared/types';

function repo(): { dir: string; git: (...args: string[]) => string; write: (f: string, content: string) => void } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-metrics-'));
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
    });
  const write = (f: string, content: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), content);
  };
  git('init', '-q');
  return { dir, git, write };
}

async function measured(session: ChangeSession, enabled: MetricsLanguage[], metrics: SessionMetrics) {
  const changes: string[] = [];
  await metrics.measure(session, { enabled: new Set(enabled), onChange: (f) => changes.push(`${f.path}:${f.metricsStatus}`) });
  return { byPath: new Map(session.files.map((f) => [f.path, f] as [string, DiffFile])), changes };
}

test('gitBlobSha matches git hash-object', () => {
  const { dir, git, write } = repo();
  try {
    write('x.txt', 'héllo\n');
    assert.equal(gitBlobSha(fs.readFileSync(path.join(dir, 'x.txt'))), git('hash-object', 'x.txt').trim());
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SessionMetrics: both sides of a commit, renames, additions, deletions, languages left off, and the cache', async () => {
  const { dir, git, write } = repo();
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-metrics-cache-'));
  try {
    write('src/calc.ts', 'export function f(a: number) {\n  return a;\n}\n');
    write('src/old.ts', 'export function g() {\n  return 1;\n}\n');
    write('Gone.java', 'class Gone { void x() {} }\n');
    write('legacy.js', 'function l() {}\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'one');
    write('src/calc.ts', 'export function f(a: number) {\n  if (a > 0 && a < 9) {\n    return a;\n  }\n  return 0;\n}\nexport const h = () => 1;\n');
    git('mv', 'src/old.ts', 'src/renamed.ts');
    git('rm', '-q', 'Gone.java');
    write('New.java', 'class New { int y(int a) { return a > 0 ? 1 : 0; } }\n');
    write('legacy.js', 'function l(a) { return a || 1; }\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'two');

    let parses = 0;
    const counting: LogicDistiller = {
      distillerVersion: distiller.distillerVersion,
      isDownloaded: (l) => distiller.isDownloaded(l),
      distill: (l, p, src) => {
        parses++;
        return distiller.distill(l, p, src);
      },
      changedRules: (...a) => distiller.changedRules(...a),
      callers: (...a) => distiller.callers(...a),
      dispose: () => undefined,
    };
    const metrics = new SessionMetrics(new RuleIrSource(counting, new RuleIrCache(cacheDir)));

    const session = await commitSession(dir, 'HEAD', []);
    const { byPath, changes } = await measured(session, ['typescript', 'java'], metrics);

    const calc = byPath.get('src/calc.ts')!;
    assert.equal(calc.metricsStatus, 'ready');
    assert.equal(calc.metrics?.before?.complexity, 1);
    assert.equal(calc.metrics?.after?.complexity, 4);
    assert.deepEqual(
      functionChanges(calc.metrics!).map((c) => [c.name, c.kind, c.delta]),
      [
        ['f', 'changed', 2],
        ['h', 'added', 1],
      ],
    );
    // A pure rename: the before side is read from the old path, and the content is the same on both sides.
    const renamed = byPath.get('src/renamed.ts')!;
    assert.equal(renamed.oldPath, 'src/old.ts');
    assert.equal(renamed.metricsStatus, 'ready');
    assert.equal(renamed.metrics?.before?.functions[0].name, 'g');
    assert.deepEqual(renamed.metrics?.before, renamed.metrics?.after);
    assert.equal(byPath.get('New.java')!.metrics?.before, undefined);
    assert.equal(byPath.get('New.java')!.metrics?.after?.complexity, 2);
    assert.equal(byPath.get('Gone.java')!.metrics?.after, undefined);
    assert.equal(byPath.get('Gone.java')!.metrics?.before?.functions[0].name, 'Gone.x');
    // JavaScript was not turned on.
    assert.equal(byPath.get('legacy.js')!.metricsStatus, undefined);
    assert.ok(changes.includes('src/calc.ts:pending') && changes.includes('src/calc.ts:ready'));

    const t = metricsTotals(session.files);
    assert.equal(t.complexityAfter - t.complexityBefore, 3 + 2 - 1);

    // Measuring again reuses results: from memory, then from disk with a fresh cache.
    const first = parses;
    assert.ok(first > 0);
    await measured(await commitSession(dir, 'HEAD', []), ['typescript', 'java'], metrics);
    await measured(await commitSession(dir, 'HEAD', []), ['typescript', 'java'], new SessionMetrics(new RuleIrSource(counting, new RuleIrCache(cacheDir))));
    assert.equal(parses, first);

    // Turning a language off clears its files' metrics on the next run.
    const again = await commitSession(dir, 'HEAD', []);
    await measured(again, ['typescript', 'java'], metrics);
    const { byPath: off } = await measured(again, ['typescript'], metrics);
    assert.equal(off.get('New.java')!.metricsStatus, undefined);
    assert.equal(off.get('src/calc.ts')!.metricsStatus, 'ready');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('SessionMetrics: uncommitted changes measure the file on disk against HEAD', async () => {
  const { dir, git, write } = repo();
  const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-metrics-cache-'));
  try {
    write('Svc.cs', 'class Svc { int A(int x) { return x; } }\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'one');
    write('Svc.cs', 'class Svc { int A(int x) { if (x > 0) { return x; } return x ?? 0; } }\n');
    const session = await workingSession(dir, []);
    const { byPath } = await measured(session, ['csharp'], new SessionMetrics(new RuleIrSource(distiller, new RuleIrCache(cacheDir))));
    const f = byPath.get('Svc.cs')!;
    assert.equal(f.metricsStatus, 'ready');
    assert.deepEqual([f.metrics?.before?.complexity, f.metrics?.after?.complexity], [1, 3]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(cacheDir, { recursive: true, force: true });
  }
});

test('SessionMetrics: a module that cannot be downloaded marks its files unavailable once, with a reason', async () => {
  const { dir, git, write } = repo();
  const grammars = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-no-modules-'));
  try {
    write('A.java', 'class A {}\n');
    write('B.java', 'class B {}\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'one');
    let downloads = 0;
    const offline = (async () => {
      downloads++;
      throw new Error('getaddrinfo ENOTFOUND github.com');
    }) as typeof fetch;
    const metrics = new SessionMetrics(new RuleIrSource(new WorkerDistiller(workerPath, new LogicModuleStore(grammars, offline)), new RuleIrCache(grammars)));
    const { byPath } = await measured(await commitSession(dir, 'HEAD', []), ['java'], metrics);
    for (const p of ['A.java', 'B.java']) {
      assert.equal(byPath.get(p)!.metricsStatus, 'unavailable');
      assert.match(byPath.get(p)!.metricsNote ?? '', /Java metrics unavailable: .*network/);
    }
    assert.equal(downloads, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(grammars, { recursive: true, force: true });
  }
});
