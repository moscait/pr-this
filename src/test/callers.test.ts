import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { logicFacts } from '../ai/prompts';
import { commitSession, workingSession } from '../core/git';
import { callName, filesDeclaring, filesMentioning, reaches, toCallers, triggerTableName, typeNames } from '../logic/callers';
import { WorkerDistiller } from '../logic/client';
import { LogicModuleStore } from '../logic/modules';
import { RuleIrCache, RuleIrSource } from '../logic/ruleIr';
import { SessionLogic } from '../logic/session';
import { relocate } from '../logic/worker';
import type { ChangeSession, ChangedRule, DiffFile, FileLogic, LogicLanguage } from '../shared/types';

// The real modules, downloaded once per machine into the folder the logic and metrics tests share.
const distiller = new WorkerDistiller(path.join(process.cwd(), 'dist-test-worker', 'logicWorker.js'), new LogicModuleStore(path.join(os.tmpdir(), 'pr-this-test-logic-modules')));
after(() => distiller.dispose());

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-callers-'));
  const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...a], { cwd: dir, encoding: 'utf8' });
  const write = (f: string, c: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  };
  const remove = (f: string) => fs.rmSync(path.join(dir, f));
  const commit = (m: string) => {
    git('add', '-A');
    git('commit', '-q', '-m', m);
    return git('rev-parse', 'HEAD').trim();
  };
  git('init', '-q');
  return { dir, git, write, remove, commit };
}

async function withCallers(session: ChangeSession, enabled: LogicLanguage[], exclude: string[] = [], cacheDir?: string) {
  const dir = cacheDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-callers-cache-'));
  const logic = new SessionLogic(new RuleIrSource(distiller, new RuleIrCache(dir)));
  await logic.distill(session, { enabled: new Set(enabled), callers: { exclude }, onChange: () => undefined });
  const rule = (file: string, name: string) => session.files.find((f) => f.path === file)?.logic?.rules.find((r) => r.name === name);
  return { rule };
}

const callersOf = (r?: ChangedRule) => r?.callers?.callers.map((c) => `${c.name}@${c.path}:${c.line}${c.via ? ` via ${c.via}` : ''}`);

const FEES = `package p;
public class Fees implements IFees {
  public int lateFee(int days) {
    return days > 5 ? 10 : 0;
  }
  public int waive(int days) {
    return 0;
  }
}
`;
const IFEES = 'package p;\npublic interface IFees {\n  int lateFee(int days);\n}\n';
const INVOICE = `package p;
public class Invoice {
  private IFees fees;
  private Fees direct;
  int close(int days) {
    int a = fees.lateFee(days);
    int b = direct.lateFee(days);
    return a + b;
  }
  int remind(int days) {
    int w = direct.waive(days);
    return w;
  }
}
`;

test('callName: the word a call must contain', () => {
  assert.equal(callName('Billing.lateFee'), 'lateFee');
  assert.equal(callName('A.Total.get'), 'Total');
  assert.equal(callName('[dbo].[Settle]'), 'Settle');
  assert.equal(callName('dbo.Settle'), 'Settle');
  assert.equal(callName('A.go'), undefined, 'too short to search usefully');
  assert.equal(callName('A.Q.get'), undefined);
});

test('toCallers: one entry per caller and line, through an interface noted, without the rule calling itself', () => {
  const ref = (n: string, p: string, l: number) => ({ qualified_name: n, file_path: p, start_line: l });
  const out = toCallers(
    [
      { caller: ref('Invoice.close', 'src/Invoice.java', 5), line: 6, call: 'fees.lateFee', resolution: { status: 'candidates', via: 'IFees' } },
      { caller: ref('Invoice.close', 'src/Invoice.java', 5), line: 6, call: 'fees.lateFee', resolution: { status: 'candidates', via: 'IFees' } },
      { caller: ref('Fees.lateFee', 'src/Fees.java', 3), line: 4, call: 'lateFee', resolution: { status: 'resolved' } },
      { caller: ref('A.b', 'src/A.java', 9), call: 'x.lateFee', resolution: { status: 'resolved' } },
    ],
    'Fees.lateFee',
    'src/Fees.java',
  );
  assert.deepEqual(out, [
    { name: 'A.b', path: 'src/A.java', line: 9 },
    { name: 'Invoice.close', path: 'src/Invoice.java', line: 6, via: 'IFees' },
  ]);
});

test('relocate points every path in a cached RuleIR document at the file it is read from', () => {
  const doc = { file_path: 'old/A.java', rules: [{ location: { file_path: 'old/A.java' }, name: 'old/A.java is mentioned' }] };
  assert.deepEqual(relocate(doc, 'new/A.java'), { file_path: 'new/A.java', rules: [{ location: { file_path: 'new/A.java' }, name: 'old/A.java is mentioned' }] });
  assert.equal(relocate(doc, 'old/A.java'), doc);
});

test('filesMentioning: whole words in a commit tree or the working tree (untracked too), by language', async () => {
  const r = repo();
  try {
    r.write('a/One.java', 'class One { void lateFee() {} }\n');
    r.write('a/Two.java', 'class Two { void lateFees() {} }\n');
    r.write('Three.cs', 'class Three { void lateFee() {} }\n');
    const sha = r.commit('one');
    r.write('Four.java', 'class Four { void x() { lateFee(); } }\n');
    assert.deepEqual(await filesMentioning(r.dir, sha, 'lateFee', ['java']), ['a/One.java']);
    assert.deepEqual((await filesMentioning(r.dir, undefined, 'lateFee', ['java'])).sort(), ['Four.java', 'a/One.java']);
    assert.deepEqual(await filesMentioning(r.dir, sha, 'lateFee', ['csharp']), ['Three.cs']);
    assert.deepEqual(await filesMentioning(r.dir, sha, 'nothing', ['java']), []);
    assert.deepEqual(await filesMentioning(r.dir, sha, '--version', ['java']), [], 'a word is never an option');
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('callers (Java): after a change, through an interface and directly; before it for a removed rule; exclusions respected', async () => {
  const r = repo();
  try {
    r.write('src/p/Fees.java', FEES);
    r.write('src/p/IFees.java', IFEES);
    r.write('src/p/Invoice.java', INVOICE);
    r.write('src/p/Notes.java', 'package p;\n// lateFee is described in the wiki.\nclass Notes {}\n');
    r.write('gen/p/Generated.java', 'package p;\nclass Generated { Fees f; int g() { return f.lateFee(1); } }\n');
    r.commit('one');
    r.write('src/p/Fees.java', FEES.replace('days > 5', 'days > 3').replace(/ {2}public int waive[\s\S]*?\n {2}}\n/, ''));
    r.write('src/p/Invoice.java', INVOICE.replace(/ {2}int remind[\s\S]*?\n {2}}\n/, ''));
    const sha = r.commit('two');

    const session = await commitSession(r.dir, sha, []);
    const { rule } = await withCallers(session, ['java'], ['gen/**']);
    const late = rule('src/p/Fees.java', 'Fees.lateFee');
    assert.equal(late?.change, 'modified');
    assert.equal(late?.callers?.side, 'after');
    assert.deepEqual(callersOf(late), ['Invoice.close@src/p/Invoice.java:6 via IFees', 'Invoice.close@src/p/Invoice.java:7']);
    // Fees, IFees, Invoice and Notes mention the name; Generated is excluded from AI, so never searched.
    assert.equal(late?.callers?.mentioned, 4);
    assert.equal(late?.callers?.searched, 4);

    const waive = rule('src/p/Fees.java', 'Fees.waive');
    assert.equal(waive?.change, 'removed');
    assert.equal(waive?.callers?.side, 'before');
    assert.deepEqual(callersOf(waive), ['Invoice.remind@src/p/Invoice.java:11']);

    // The prompt facts carry them, with where LogicDistillery looked.
    const fees = session.files.find((f) => f.path === 'src/p/Fees.java')!;
    const facts = logicFacts(fees, 10_000)!;
    assert.match(facts, /- modified {2}Fees\.lateFee[^\n]*\n {2}called by: Invoice\.close \(src\/p\/Invoice\.java:6, via IFees\), Invoice\.close \(src\/p\/Invoice\.java:7\); in 4 files that mention its name/);
    assert.match(facts, /- removed {2}Fees\.waive[^\n]*\n {2}called by \(before this change\): Invoice\.remind \(src\/p\/Invoice\.java:11\)/);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('callers: one query per change for all its rules; calls of unknown target are listed as possible callers', async () => {
  const r = repo();
  try {
    r.write('src/p/Fees.java', FEES);
    r.write('src/p/IFees.java', IFEES);
    r.write('src/p/Invoice.java', INVOICE);
    r.write('src/p/Misc.java', 'package p;\nclass Misc {\n  int odd(Object o) {\n    return helper().lateFee(2);\n  }\n}\n');
    r.commit('one');
    r.write('src/p/Fees.java', FEES.replace('days > 5', 'days > 3').replace('return 0;', 'return days;'));
    const sha = r.commit('two');

    const session = await commitSession(r.dir, sha, []);
    let queries = 0;
    const counting = new Proxy(distiller, {
      get(t, k) {
        const v = Reflect.get(t, k, t) as unknown;
        if (k === 'callers') return (...a: Parameters<WorkerDistiller['callers']>) => (queries++, t.callers(...a));
        return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    const logic = new SessionLogic(new RuleIrSource(counting, new RuleIrCache(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-callers-cache-')))));
    await logic.distill(session, { enabled: new Set(['java']), callers: { exclude: [] }, onChange: () => undefined });
    const rules = session.files.find((f) => f.path === 'src/p/Fees.java')!.logic!.rules;
    const late = rules.find((x) => x.name === 'Fees.lateFee')!;
    const waive = rules.find((x) => x.name === 'Fees.waive')!;
    assert.equal(queries, 1, 'both rules in one callers query');
    assert.deepEqual(callersOf(late), ['Invoice.close@src/p/Invoice.java:6 via IFees', 'Invoice.close@src/p/Invoice.java:7']);
    assert.deepEqual(callersOf(waive), ['Invoice.remind@src/p/Invoice.java:11']);
    // Counts stay each rule's own: Misc mentions lateFee, not waive.
    assert.equal(late.callers?.searched, 4);
    assert.equal(waive.callers?.searched, 2);

    assert.deepEqual(late.callers?.unresolved?.map((c) => `${c.name}@${c.path}:${c.line}`), ['Misc.odd@src/p/Misc.java:3']);
    assert.match(late.callers?.unresolved?.[0].reason ?? '', /helper/);
    assert.equal(waive.callers?.unresolved, undefined);
    const facts = logicFacts(session.files.find((f) => f.path === 'src/p/Fees.java')!, 10_000)!;
    assert.match(facts, /\n {2}may also be called by \(receiver type unknown\): Misc\.odd \(src\/p\/Misc\.java:3\)/);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('callers: uncommitted changes search the working tree, including new files; the file limit is reported', async () => {
  const r = repo();
  try {
    r.write('src/p/Fees.java', FEES);
    r.write('src/p/IFees.java', IFEES);
    r.write('src/p/Invoice.java', INVOICE);
    r.commit('one');
    r.write('src/p/Fees.java', FEES.replace('days > 5', 'days > 1'));
    r.write('src/p/Late.java', 'package p;\nclass Late { Fees f; int now() { return f.lateFee(9); } }\n');
    const session = await workingSession(r.dir, []);
    const { rule } = await withCallers(session, ['java']);
    assert.ok(callersOf(rule('src/p/Fees.java', 'Fees.lateFee'))?.includes('Late.now@src/p/Late.java:2'));

    const logic = new SessionLogic(new RuleIrSource(distiller, new RuleIrCache(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-callers-cache-')))));
    const again = await workingSession(r.dir, []);
    await logic.distill(again, { enabled: new Set(['java']), onChange: () => undefined });
    const { findCallers } = await import('../logic/callers');
    await findCallers(again, (logic as unknown as { source: RuleIrSource }).source, { enabled: new Set(['java']), exclude: [], onChange: () => undefined, maxFiles: 2 });
    const c = again.files.find((f) => f.path === 'src/p/Fees.java')!.logic!.rules.find((x) => x.name === 'Fees.lateFee')!.callers!;
    assert.equal(c.mentioned, 4);
    assert.equal(c.searched, 2);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('callers (T-SQL): a procedure is called by another procedure and by C# that runs it', async () => {
  const r = repo();
  try {
    r.write('db/Settle.sql', 'CREATE PROCEDURE dbo.Settle @Id INT\nAS\nBEGIN\n  UPDATE dbo.Orders SET State = 1 WHERE Id = @Id;\nEND\nGO\nCREATE PROCEDURE dbo.Nightly\nAS\nBEGIN\n  EXEC dbo.Settle @Id = 1;\nEND\n');
    r.write('src/Repo.cs', 'using System.Data.SqlClient;\nnamespace App;\npublic class Repo {\n  private readonly SqlConnection conn;\n  public void Settle(int id) {\n    using var cmd = new SqlCommand("dbo.Settle", conn);\n    cmd.CommandType = System.Data.CommandType.StoredProcedure;\n    cmd.ExecuteNonQuery();\n  }\n}\n');
    r.commit('one');
    r.write('db/Settle.sql', fs.readFileSync(path.join(r.dir, 'db/Settle.sql'), 'utf8').replace('State = 1', 'State = 2'));
    const sha = r.commit('two');
    const session = await commitSession(r.dir, sha, []);
    const { rule } = await withCallers(session, ['tsql', 'csharp']);
    assert.deepEqual(callersOf(rule('db/Settle.sql', 'dbo.Settle')), ['dbo.Nightly@db/Settle.sql:10', 'Repo.Settle@src/Repo.cs:6']);

    // With C# turned off, only T-SQL files are searched.
    const { rule: sqlOnly } = await withCallers(await commitSession(r.dir, sha, []), ['tsql']);
    assert.deepEqual(callersOf(sqlOnly('db/Settle.sql', 'dbo.Settle')), ['dbo.Nightly@db/Settle.sql:10']);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('callers are not looked for without the option or for reformatted rules', async () => {
  const r = repo();
  try {
    r.write('src/p/Fees.java', FEES);
    r.write('src/p/Invoice.java', INVOICE);
    r.commit('one');
    // Modify lateFee logic, only reformat waive (add a comment).
    r.write('src/p/Fees.java', FEES.replace('days > 5', 'days > 4').replace('return days <= 1;', '/* ok */ return days <= 1;'));
    const sha = r.commit('two');
    const plain = await commitSession(r.dir, sha, []);
    const logic = new SessionLogic(new RuleIrSource(distiller, new RuleIrCache(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-callers-cache-')))));
    await logic.distill(plain, { enabled: new Set(['java']), onChange: () => undefined });
    assert.equal(plain.files.find((f) => f.path === 'src/p/Fees.java')!.logic!.rules.find((x) => x.name === 'Fees.lateFee')!.callers, undefined);

    const session = await commitSession(r.dir, sha, []);
    const { rule } = await withCallers(session, ['java']);
    assert.ok(rule('src/p/Fees.java', 'Fees.lateFee')?.callers);
    assert.equal(rule('src/p/Fees.java', 'Fees.waive')?.callers, undefined, 'reformatted rule gets no callers lookup');
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('prompt facts: "none found" names where LogicDistillery looked, and long lists are cut to a count', () => {
  const file = (callers: ChangedRule['callers']): DiffFile =>
    ({
      path: 'src/Fees.java', status: 'modified', additions: 1, deletions: 1, binary: false, hunks: [], logicStatus: 'ready',
      logic: { language: 'java', distiller: '1.5.0', fields: [], outsideRules: [], rules: [{ name: 'Fees.lateFee', change: 'modified', after: { start: 3, end: 5 }, callers }] } as FileLogic,
    }) as DiffFile;
  assert.match(logicFacts(file({ side: 'after', callers: [], searched: 3, mentioned: 3 }), 10_000)!, /called by: none found in 3 files that mention its name/);
  const many = Array.from({ length: 14 }, (_, i) => ({ name: `C${i}.go`, path: `src/C${i}.java`, line: i + 1 }));
  const facts = logicFacts(file({ side: 'after', callers: many, searched: 200, mentioned: 640 }), 10_000)!;
  assert.match(facts, /C9\.go \(src\/C9\.java:10\), and 4 more; searched 200 of 640 files that mention its name/);
  assert.doesNotMatch(facts, /C10\.go/);
});

test('callers (Java): a call inherited through a class whose file never names the rule is found', async () => {
  const r = repo();
  try {
    r.write('p/Base.java', 'package p;\npublic class Base {\n  public int fee(int x) {\n    return x * 2;\n  }\n}\n');
    r.write('p/Mid.java', 'package p;\npublic class Mid extends Base {\n  public int extra() {\n    return 1;\n  }\n}\n');
    r.write('p/Foo.java', 'package p;\npublic class Foo extends Mid {\n  int total(int x) {\n    return fee(x) + extra();\n  }\n}\n');
    r.commit('init');
    r.write('p/Base.java', 'package p;\npublic class Base {\n  public int fee(int x) {\n    return x * 3;\n  }\n}\n');
    const sha = r.commit('raise fee');
    const session = await commitSession(r.dir, sha, []);
    const { rule } = await withCallers(session, ['java']);
    const fee = rule('p/Base.java', 'Base.fee');
    assert.deepEqual(callersOf(fee), ['Foo.total@p/Foo.java:3'], JSON.stringify(fee?.callers));
    // Mid.java doesn't mention `fee`; it was searched because it declares Foo's supertype.
    assert.equal(fee?.callers?.mentioned, 2);
    assert.equal(fee?.callers?.related, 1);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('typeNames and filesDeclaring: supertypes by simple name; only declarations match; names must be identifiers', async () => {
  const ir = JSON.stringify({ types: { types: [{ name: 'Outer.Foo', supertypes: ['com.acme.Mid', 'IThing<T>', 'Sys::IBase'] }, { name: 'Bar' }] } });
  assert.deepEqual(typeNames(ir), { declared: ['Foo', 'Bar'], supertypes: ['Mid', 'IThing', 'IBase'] });
  assert.deepEqual(typeNames('not json'), { declared: [], supertypes: [] });

  const r = repo();
  try {
    r.write('a/Mid.java', 'package a;\npublic abstract class Mid extends Base {}\n');
    r.write('a/Uses.java', 'package a;\nclass Uses { Mid m; }\n');
    r.write('b/IMid.cs', 'namespace B { public interface Mid {} }\n');
    r.write('b/Other.cs', 'namespace B { class MidPoint {} }\n');
    const sha = r.commit('c');
    assert.deepEqual((await filesDeclaring(r.dir, sha, 'Mid', ['java', 'csharp'])).sort(), ['a/Mid.java', 'b/IMid.cs']);
    assert.deepEqual(await filesDeclaring(r.dir, sha, 'Mid', ['tsql']), []);
    assert.deepEqual(await filesDeclaring(r.dir, sha, 'Mid|Uses', ['java']), []);
    assert.deepEqual(await filesDeclaring(r.dir, sha, '-e', ['java']), []);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test("callers: a rule gets only the calls that resolve to it, not those of another rule with the same name", async () => {
  const r = repo();
  try {
    r.write('src/p/Fees.java', 'package p;\npublic class Fees {\n  public int lateFee(int days) {\n    return days > 5 ? 10 : 0;\n  }\n}\n');
    r.write('src/p/Penalty.java', 'package p;\npublic class Penalty {\n  public int lateFee(int days) {\n    return days * 2;\n  }\n}\n');
    r.write('src/p/Invoice.java', 'package p;\npublic class Invoice {\n  private Fees fees;\n  private Penalty penalty;\n  int close(int d) {\n    return fees.lateFee(d);\n  }\n  int punish(int d) {\n    return penalty.lateFee(d);\n  }\n}\n');
    r.commit('one');
    r.write('src/p/Fees.java', 'package p;\npublic class Fees {\n  public int lateFee(int days) {\n    return days > 3 ? 10 : 0;\n  }\n}\n');
    const sha = r.commit('two');
    const { rule } = await withCallers(await commitSession(r.dir, sha, []), ['java']);
    assert.deepEqual(callersOf(rule('src/p/Fees.java', 'Fees.lateFee')), ['Invoice.close@src/p/Invoice.java:5']);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('callers (TypeScript): methods through declared types, functions through imports, each to its own module', async () => {
  const r = repo();
  try {
    r.write('src/fees.ts', 'export class Fees {\n  lateFee(days: number): number {\n    return days > 5 ? 10 : 0;\n  }\n}\nexport function run(): number {\n  return 1;\n}\n');
    r.write('src/other.ts', 'export function run(): number {\n  return 2;\n}\nexport function useOther(): number {\n  return run();\n}\n');
    r.write(
      'src/invoice.ts',
      "import { Fees, run } from './fees';\nexport class Invoice {\n  private fees: Fees = new Fees();\n  close(days: number): number {\n    return this.fees.lateFee(days) + run();\n  }\n}\nexport function settle(f: Fees, d: number): number {\n  return f.lateFee(d);\n}\nexport function other(x: { lateFee(n: number): number }): number {\n  return x.lateFee(1);\n}\nexport function local(): number {\n  const run = () => 3;\n  return run();\n}\nexport function param(run: () => number): number {\n  return run();\n}\n",
    );
    r.commit('one');
    r.write('src/fees.ts', 'export class Fees {\n  lateFee(days: number): number {\n    return days > 3 ? 10 : 0;\n  }\n}\nexport function run(): number {\n  return 4;\n}\n');
    const sha = r.commit('two');
    const { rule } = await withCallers(await commitSession(r.dir, sha, []), ['typescript']);
    const late = rule('src/fees.ts', 'Fees.lateFee');
    assert.deepEqual(callersOf(late), ['Invoice.close@src/invoice.ts:4', 'settle@src/invoice.ts:8'], 'a structural type is not Fees');
    const run = rule('src/fees.ts', 'run');
    assert.deepEqual(callersOf(run), ['Invoice.close@src/invoice.ts:4'], "not other.ts's own run, nor a local closure or a parameter of that name");
    assert.equal(run?.callers?.unresolved, undefined, 'a function outside a class has no possible callers');
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('callers (TypeScript): a function imported through a path alias is a possible caller; a local closure is not', async () => {
  const r = repo();
  try {
    r.write('tsconfig.json', '{ "compilerOptions": { "baseUrl": ".", "paths": { "@/*": ["src/*"] } } }\n');
    r.write('src/util/helper.ts', 'export function helper(): number {\n  return 1;\n}\n');
    r.write('src/app.ts', "import { helper } from '@/util/helper';\nexport function start(): number {\n  return helper();\n}\n");
    r.write('src/other.ts', 'export function loop(): number {\n  const helper = () => 2;\n  return helper();\n}\n');
    r.commit('one');
    r.write('src/util/helper.ts', 'export function helper(): number {\n  return 2;\n}\n');
    const sha = r.commit('two');
    const { rule } = await withCallers(await commitSession(r.dir, sha, []), ['typescript']);
    const helper = rule('src/util/helper.ts', 'helper');
    assert.deepEqual(callersOf(helper), []);
    assert.deepEqual(
      helper?.callers?.unresolved?.map((c) => c.name),
      ['start'],
      'through the alias; not the local closure in other.ts',
    );
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('triggerTableName and table-status reaches/toCallers handle T-SQL, PostgreSQL, and MySQL triggers', () => {
  assert.equal(triggerTableName({ name: 'dbo.trg_orders_audit', key: 'trigger dbo.trg_orders_audit(rows of dbo.Orders, rows of dbo.Orders)' }), 'Orders');
  assert.equal(triggerTableName({ name: 'public.orders.trg_pg', key: 'trigger public.orders.trg_pg(row of public.orders)' }), 'orders');
  assert.equal(triggerTableName({ name: 'orders.trg_my', key: 'trigger orders.trg_my(row of orders)' }), 'orders');
  assert.equal(triggerTableName({ name: 'dbo.ApplyDiscount', key: 'procedure dbo.ApplyDiscount' }), undefined);

  const edge = {
    caller: { qualified_name: 'OrderRepo.save', file_path: 'OrderRepo.java', start_line: 6 },
    line: 6,
    call: 'INSERT ENTITY Order',
    resolution: {
      status: 'table',
      access: 'insert',
      table: 'orders',
      file_path: 'db/orders.sql',
      triggers: [{ qualified_name: 'dbo.trg_orders_audit', file_path: 'db/orders.sql', start_line: 4 }],
    },
  };
  assert.equal(reaches(edge, 'db/orders.sql'), true);
  assert.equal(reaches(edge, 'db/other.sql'), false);
  assert.deepEqual(toCallers([edge], 'dbo.trg_orders_audit', 'db/orders.sql'), [
    { name: 'OrderRepo.save', path: 'OrderRepo.java', line: 6, via: 'INSERT orders' },
  ]);
});

test('callers (SQL from application code): Java, Python, and TypeScript reach SQL procedures and table triggers', async () => {
  const r = repo();
  try {
    r.write(
      'db/orders.sql',
      `CREATE TABLE dbo.Orders (Id INT PRIMARY KEY, Total DECIMAL(10,2));
GO
CREATE PROCEDURE dbo.ApplyDiscount @Id INT AS
BEGIN
  UPDATE dbo.Orders SET Total = Total * 0.9 WHERE Id = @Id;
END;
GO
CREATE TRIGGER dbo.trg_orders_audit ON dbo.Orders AFTER INSERT, UPDATE AS
BEGIN
  DECLARE @x INT = 1;
END;
`,
    );
    r.write(
      'src/OrderDao.java',
      `import java.sql.*;
import jakarta.persistence.*;
@Entity @Table(name = "orders")
class Order { public int id; }
public class OrderDao {
    public void discount(Connection c, int id) throws SQLException {
        c.prepareCall("{call ApplyDiscount(?)}").execute();
    }
    public void save(EntityManager em, Order o) {
        em.persist(o);
    }
}
`,
    );
    r.write(
      'src/order_dao.py',
      `def run(cur, order_id: int):
    cur.callproc("ApplyDiscount", [order_id])
    cur.execute("UPDATE orders SET Total = 0 WHERE Id = %s", (order_id,))
`,
    );
    r.write(
      'src/orderDao.ts',
      `export async function run(db: any, id: number) {
    await db.query("EXEC ApplyDiscount @Id = $1", [id]);
    await db.query("INSERT INTO orders (Total) VALUES ($1)", [id]);
}
`,
    );
    r.commit('one');
    r.write(
      'db/orders.sql',
      `CREATE TABLE dbo.Orders (Id INT PRIMARY KEY, Total DECIMAL(10,2));
GO
CREATE PROCEDURE dbo.ApplyDiscount @Id INT AS
BEGIN
  UPDATE dbo.Orders SET Total = Total * 0.85 WHERE Id = @Id;
END;
GO
CREATE TRIGGER dbo.trg_orders_audit ON dbo.Orders AFTER INSERT, UPDATE AS
BEGIN
  DECLARE @x INT = 2;
END;
`,
    );
    const sha = r.commit('two');
    const s = await commitSession(r.dir, sha, []);
    const { rule } = await withCallers(s, ['tsql', 'java', 'python', 'typescript']);
    const proc = rule('db/orders.sql', 'dbo.ApplyDiscount');
    assert.deepEqual(
      [...(callersOf(proc) ?? [])].sort(),
      ['OrderDao.discount@src/OrderDao.java:7', 'run@src/orderDao.ts:2', 'run@src/order_dao.py:2'],
      'Java, Python, and TypeScript all resolve as callers of the stored procedure',
    );
    const trg = rule('db/orders.sql', 'dbo.trg_orders_audit');
    assert.equal(trg?.callers?.target, 'Orders');
    assert.deepEqual(
      [...(callersOf(trg) ?? [])].sort(),
      [
        'OrderDao.save@src/OrderDao.java:10 via INSERT orders',
        'dbo.ApplyDiscount@db/orders.sql:5 via UPDATE dbo.Orders',
        'run@src/orderDao.ts:3 via INSERT orders',
        'run@src/order_dao.py:3 via UPDATE orders',
      ],
      'SQL, Java JPA ORM, Python, and TypeScript writes resolve to the table trigger (case-insensitive table match)',
    );
    const facts = logicFacts(s.files.find((f) => f.path === 'db/orders.sql')!, 6000)!;
    assert.match(facts, /OrderDao\.save \(src\/OrderDao\.java:10, via INSERT orders\)/);
    assert.match(facts, /files that mention Orders/);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('callers (Python): methods through type hints, constructors, and inherited classes; imported functions scoped to module', async () => {
  const r = repo();
  try {
    r.write(
      'pkg/pricing.py',
      `class BasePricer:
    def compute(self, x: int) -> int:
        return x * 2

def helper(x: int) -> int:
    return x + 1
`,
    );
    // Declares a subclass without mentioning `compute`, exercising Python supertype following (`DECLARES.python`).
    r.write(
      'pkg/vip.py',
      `from pkg.pricing import BasePricer

class VipPricer(BasePricer):
    def tier(self) -> str:
        return "vip"
`,
    );
    r.write(
      'pkg/other.py',
      `def helper(x: int) -> int:
    return x * 10

def use_own() -> int:
    return helper(2)
`,
    );
    r.write(
      'pkg/app.py',
      `from pkg.pricing import BasePricer, helper
import pkg.pricing as pr
from pkg.vip import VipPricer

def run_typed(p: BasePricer, x: int) -> int:
    return p.compute(x)

class SuperVip(VipPricer):
    def run_inherited(self, x: int) -> int:
        return self.compute(x)

def run_ctor(x: int) -> int:
    p = pr.BasePricer()
    return p.compute(x)

def run_untyped(p, x):
    return p.compute(x)

def run_imported(x: int) -> int:
    return helper(x) + pr.helper(x)

def run_untyped_method(obj):
    return obj.helper(1)
`,
    );
    r.commit('one');
    r.write(
      'pkg/pricing.py',
      `class BasePricer:
    def compute(self, x: int) -> int:
        return x * 3

def helper(x: int) -> int:
    return x + 2
`,
    );
    const sha = r.commit('two');
    const { rule } = await withCallers(await commitSession(r.dir, sha, []), ['python']);

    const compute = rule('pkg/pricing.py', 'BasePricer.compute');
    assert.deepEqual(
      [...(callersOf(compute) ?? [])].sort(),
      ['SuperVip.run_inherited@pkg/app.py:9', 'run_ctor@pkg/app.py:12', 'run_typed@pkg/app.py:5'],
      'typed parameters, inherited subclasses, and constructors resolve',
    );
    assert.equal(compute?.callers?.related, 1, 'pkg/vip.py added via supertype following');
    assert.deepEqual(
      compute?.callers?.unresolved?.map((c) => c.name),
      ['run_untyped'],
      'untyped receiver listed under May also be called by',
    );

    const helper = rule('pkg/pricing.py', 'helper');
    assert.deepEqual(callersOf(helper), ['run_imported@pkg/app.py:19'], "imports and module aliases resolve; not other.py's own helper");
    assert.equal(helper?.callers?.unresolved, undefined, 'method call on untyped object is not a possible caller of a top-level function');
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('callers (JavaScript): ESM, CommonJS, constructors, and inherited classes; shadowed names excluded', async () => {
  const r = repo();
  try {
    r.write(
      'lib/calc.js',
      `export class Calc {
  compute(a, b) {
    return a + b;
  }
}
export function mul(a, b) {
  return a * b;
}
`,
    );
    // Declares a subclass without mentioning `compute`, exercising JS supertype following (`DECLARES.javascript`).
    r.write(
      'lib/mid.js',
      `import { Calc } from './calc.js';
export class MidCalc extends Calc {
  extra() {
    return 1;
  }
}
`,
    );
    r.write(
      'lib/other.js',
      `export function mul(a, b) {
  return a + b;
}
export function own() {
  return mul(1, 2);
}
`,
    );
    r.write(
      'src/app.js',
      `import { Calc, mul } from '../lib/calc.js';
import * as calc from '../lib/calc.js';
import { MidCalc } from '../lib/mid.js';
const cjs = require('../lib/calc');

export function runNew() {
  const c = new Calc();
  return c.compute(1, 2) + mul(2, 3) + calc.mul(3, 4);
}
export function runUntyped(c) {
  return c.compute(1, 2);
}
export function runCjs() {
  return cjs.mul(5, 6);
}
export function runShadow(mul) {
  return mul(1, 2);
}
export class SubCalc extends MidCalc {
  total(a, b) {
    return this.compute(a, b) + this.extra();
  }
}
`,
    );
    r.commit('one');
    r.write(
      'lib/calc.js',
      `export class Calc {
  compute(a, b) {
    return a + b + 1;
  }
}
export function mul(a, b) {
  return a * b * 2;
}
`,
    );
    const sha = r.commit('two');
    const { rule } = await withCallers(await commitSession(r.dir, sha, []), ['javascript']);

    const compute = rule('lib/calc.js', 'Calc.compute');
    assert.deepEqual(
      [...(callersOf(compute) ?? [])].sort(),
      ['SubCalc.total@src/app.js:20', 'runNew@src/app.js:6'],
      'new Calc() and inherited SubCalc.total resolve across files',
    );
    assert.equal(compute?.callers?.related, 1, 'lib/mid.js added via supertype following');
    assert.deepEqual(
      compute?.callers?.unresolved?.map((c) => c.name),
      ['runUntyped'],
      'untyped receiver listed under May also be called by',
    );

    const mul = rule('lib/calc.js', 'mul');
    assert.deepEqual(
      [...(callersOf(mul) ?? [])].sort(),
      ['runCjs@src/app.js:13', 'runNew@src/app.js:6'],
      "ESM named, namespace, and CommonJS require calls resolve; not other.js's own mul or shadowed parameter",
    );
    assert.equal(mul?.callers?.unresolved, undefined);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});
