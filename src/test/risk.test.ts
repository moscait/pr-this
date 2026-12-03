import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { commitFilterArgs, hasCommitFilter, hasRiskFilter, listCommits } from '../core/git';
import { BackgroundQueue } from '../ai/prewarm';
import { COSMETIC_REASON, isStaleRating, LOGIC_SIGNATURE, modelLabel, modelSignature, RiskIndex, riskMatches, riskSide, type RiskLevel } from '../risk/index';
import { RiskScanner, type RiskScanDeps } from '../risk/scan';
import type { ChangeSession, Overview } from '../shared/types';

let tmp: string;
before(() => {
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-risk-'));
});
after(() => fs.rmSync(tmp, { recursive: true, force: true }));

const risk = (level: RiskLevel, reasons: string[] = []): Overview['risk'] => ({ level, reasons });

test('riskMatches and riskSide apply inclusive bounds', () => {
  assert.equal(riskMatches('high', 'medium'), true);
  assert.equal(riskMatches('medium', 'medium'), true);
  assert.equal(riskMatches('low', 'medium'), false);
  assert.equal(riskMatches('high', undefined, 'medium'), false);
  assert.equal(riskMatches('medium', 'medium', 'medium'), true);
  assert.equal(riskMatches('low'), true);
  assert.equal(riskSide('low', 'medium'), 'below');
  assert.equal(riskSide('high', undefined), 'above');
});

test('modelSignature tells models apart and modelLabel names them', () => {
  const a = modelSignature({ id: 'ollama', baseUrl: '', model: 'qwen' });
  assert.notEqual(a, modelSignature({ id: 'ollama', baseUrl: '', model: 'llama' }));
  assert.notEqual(a, modelSignature({ id: 'ollama', baseUrl: 'http://other', model: 'qwen' }));
  assert.equal(modelLabel(a), 'ollama · qwen');
});

test('RiskIndex records, persists, reloads, evicts the oldest and clears', async () => {
  const file = path.join(tmp, 'idx', 'index.json');
  const idx = new RiskIndex(file, 3, 10);
  await idx.load();
  idx.record('/r', 'a', risk('high', ['touches auth']), 'm1', 1);
  idx.record('/r', 'b', risk('low'), 'm1', 2);
  idx.record('/other', 'a', risk('medium'), 'm2', 3);
  idx.record('/r', 'x', { level: 'severe' } as unknown as Overview['risk'], 'm1'); // ignored
  assert.equal(idx.size, 3);
  assert.deepEqual(idx.get('/r', 'a'), { level: 'high', reasons: ['touches auth'], model: 'm1', at: 1 });
  assert.equal(idx.get('/other', 'a')?.level, 'medium');

  await idx.flush();
  const again = new RiskIndex(file, 3, 10);
  await again.load();
  assert.equal(again.get('/r', 'a')?.level, 'high');
  assert.equal(again.size, 3);

  again.record('/r', 'c', risk('medium'), 'm1', 4); // over the cap: the oldest-rated record goes
  assert.equal(again.size, 3);
  assert.equal(again.get('/r', 'a'), undefined);
  assert.equal(again.get('/r', 'c')?.level, 'medium');

  await again.clear();
  assert.equal(again.size, 0);
  assert.equal(fs.existsSync(file), false);
});

test('RiskIndex starts empty from a damaged file', async () => {
  const file = path.join(tmp, 'bad.json');
  fs.writeFileSync(file, '{not json');
  const idx = new RiskIndex(file);
  await idx.load();
  assert.equal(idx.size, 0);
});

test('risk bounds count as a filter but never reach git', () => {
  assert.equal(hasRiskFilter({ minRisk: 'medium' }), true);
  assert.equal(hasRiskFilter({ message: 'x' }), false);
  assert.equal(hasCommitFilter({ maxRisk: 'low' }), true);
  assert.deepEqual(commitFilterArgs({ minRisk: 'high', maxRisk: 'high' }), []);
});

function repo(name: string) {
  const dir = path.join(tmp, name);
  fs.mkdirSync(dir);
  const git = (...args: string[]) =>
    execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.com', '-c', 'init.defaultBranch=main', '-c', 'commit.gpgsign=false', ...args], {
      cwd: dir,
      encoding: 'utf8',
    });
  git('init', '-q');
  return { dir, git };
}

test('listCommits order: oldest returns the oldest matches, still newest first', async () => {
  const { dir, git } = repo('order');
  for (let i = 1; i <= 6; i++) {
    fs.writeFileSync(path.join(dir, `f${i}.txt`), `${i}\n`);
    if (i % 2 === 0) fs.writeFileSync(path.join(dir, `g${i}.txt`), `${i}\n`);
    git('add', '-A');
    git('commit', '-qm', i % 2 ? `odd ${i}` : `even ${i}`, '--date', `2026-01-0${i}T00:00:00Z`);
  }
  const subjects = async (...a: Parameters<typeof listCommits>) => (await listCommits(...a)).map((c) => c.subject);

  assert.deepEqual(await subjects(dir, 2), ['even 6', 'odd 5']);
  assert.deepEqual(await subjects(dir, 2, undefined, undefined, 'oldest'), ['even 2', 'odd 1']);
  assert.deepEqual(await subjects(dir, 10, undefined, undefined, 'oldest'), ['even 6', 'odd 5', 'even 4', 'odd 3', 'even 2', 'odd 1']);
  // Filtered by git (message), and by the file scan (minimum files), from the oldest end.
  assert.deepEqual(await subjects(dir, 2, undefined, { message: 'even' }, 'oldest'), ['even 4', 'even 2']);
  assert.deepEqual(await subjects(dir, 2, undefined, { minFiles: 2 }, 'oldest'), ['even 4', 'even 2']);
  assert.deepEqual(await subjects(dir, 2, undefined, { minFiles: 2 }), ['even 6', 'even 4']);
});

// ---- scanner ----

type Ctx = { cfg: { id: string; baseUrl?: string; model?: string }; maxChars: number; language: string };

function harness(opts: { levels?: Record<string, RiskLevel>; cached?: string[]; allowed?: boolean; empty?: string[]; fail?: string[]; gate?: Promise<void>; cosmetic?: string[]; noContext?: boolean } = {}) {
  const queue = new BackgroundQueue();
  const index = new RiskIndex(path.join(tmp, `scan-${Math.random()}.json`), 100, 60_000);
  const calls: string[] = [];
  const sessionOf = (s: ChangeSession) => (s.scope as { sha: string }).sha;
  const deps: RiskScanDeps<Ctx> = {
    queue,
    index,
    context: async () => (opts.noContext ? undefined : { cfg: { id: 'cloud', model: 'm' }, maxChars: 1000, language: 'English' }),
    allowed: () => opts.allowed ?? true,
    session: async (_root, sha) =>
      ({ scope: { kind: 'commit', sha }, files: opts.empty?.includes(sha) ? [] : [{ path: 'a.ts' }] }) as unknown as ChangeSession,
    analyzer: {
      hasOverview: async (s) => !!opts.cached?.includes(sessionOf(s)),
      overview: async (s, _cfg, o) => {
        const sha = sessionOf(s);
        calls.push(sha);
        await opts.gate;
        if (o.signal?.aborted) throw new Error('aborted');
        if (opts.fail?.includes(sha)) throw new Error('provider said no\nstack');
        return { overview: { risk: risk(opts.levels?.[sha] ?? 'low') } as Overview };
      },
    },
    cosmetic: opts.cosmetic ? async (s) => opts.cosmetic!.includes(sessionOf(s)) : undefined,
    onChange: () => undefined,
  };
  const scanner = new RiskScanner<Ctx>(deps);
  const commits = (...shas: string[]) => shas.map((sha) => ({ sha }));
  return { queue, index, scanner, calls, commits };
}

test('RiskScanner rates the window in scan order, records risk and skips rated commits', async () => {
  const h = harness({ levels: { c: 'high', b: 'medium' } });
  h.index.record('/r', 'a', risk('low'), 'someone-else', 1); // rated by another model: still counts as rated
  h.scanner.sync('/r', h.commits('c', 'b', 'a'));
  assert.equal(h.scanner.progress().queued, 2);
  await h.scanner.idle();
  assert.deepEqual(h.calls, ['c', 'b']);
  assert.equal(h.index.get('/r', 'c')?.level, 'high');
  assert.equal(h.index.get('/r', 'c')?.model, modelSignature({ id: 'cloud', model: 'm' }));
  assert.deepEqual(h.scanner.progress(), { total: 3, rated: 3, queued: 0, waiting: 0, failed: 0, skipped: 0, paused: false, scanning: false });

  // The same window again queues nothing new.
  h.scanner.sync('/r', h.commits('c', 'b', 'a'));
  await h.scanner.idle();
  assert.deepEqual(h.calls, ['c', 'b']);
  h.queue.dispose();
});

test('RiskScanner asks before spending requests: cached overviews are free, the rest wait for approval', async () => {
  const h = harness({ allowed: false, cached: ['a'] });
  h.scanner.sync('/r', h.commits('a', 'b'));
  await h.scanner.idle();
  assert.equal(h.index.get('/r', 'a')?.level, 'low');
  assert.deepEqual(h.scanner.state('b'), { kind: 'waiting' });
  assert.deepEqual(h.calls, ['a']);
  assert.equal(h.scanner.progress().waiting, 1);

  h.scanner.approve({ id: 'cloud', model: 'm' });
  assert.equal(h.scanner.approved({ id: 'cloud', model: 'm' }), true);
  await h.scanner.idle();
  assert.equal(h.index.get('/r', 'b')?.level, 'low');
  h.queue.dispose();
});

test('RiskScanner marks empty commits skipped and failures failed, and resume retries failures', async () => {
  const h = harness({ empty: ['e'], fail: ['f'] });
  h.scanner.sync('/r', h.commits('e', 'f'));
  await h.scanner.idle();
  assert.deepEqual(h.scanner.state('e'), { kind: 'skipped' });
  assert.deepEqual(h.scanner.state('f'), { kind: 'failed', message: 'provider said no' });
  const p = h.scanner.progress();
  assert.equal(p.skipped + p.failed, 2);

  h.scanner.resume();
  await h.scanner.idle();
  assert.deepEqual(h.calls, ['f', 'f']);
  assert.deepEqual(h.scanner.state('e'), { kind: 'skipped' }, 'not rateable stays put');
  h.queue.dispose();
});

test('RiskScanner pause stops the scan and resume finishes it', async () => {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const h = harness({ gate });
  h.scanner.sync('/r', h.commits('a', 'b', 'c'));
  await new Promise((r) => setImmediate(r));
  h.scanner.pause();
  open();
  await h.scanner.idle();
  const paused = h.scanner.progress();
  assert.equal(paused.paused, true);
  assert.equal(paused.rated, 0);
  assert.equal(paused.scanning, false);

  h.scanner.resume();
  await h.scanner.idle();
  assert.equal(h.scanner.progress().rated, 3);
  h.queue.dispose();
});

test('RiskScanner drops the old window when the filter changes, and stop forgets it', async () => {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const h = harness({ gate });
  h.scanner.sync('/r', h.commits('a', 'b'));
  await new Promise((r) => setImmediate(r));
  h.scanner.sync('/r', h.commits('x'));
  open();
  await h.scanner.idle();
  assert.equal(h.index.get('/r', 'b'), undefined);
  assert.equal(h.index.get('/r', 'x')?.level, 'low');
  assert.equal(h.scanner.progress().total, 1);

  h.scanner.stop();
  assert.equal(h.scanner.active, false);
  assert.equal(h.scanner.progress().total, 0);
  h.queue.dispose();
});

test('RiskScanner yields to interactive work and resumes after it', async () => {
  let open!: () => void;
  const gate = new Promise<void>((r) => (open = r));
  const h = harness({ gate });
  h.scanner.sync('/r', h.commits('a'));
  await new Promise((r) => setImmediate(r));
  await h.queue.runInteractive(async () => {
    open();
    await new Promise((r) => setImmediate(r));
  });
  await h.scanner.idle();
  assert.equal(h.index.get('/r', 'a')?.level, 'low');
  assert.deepEqual(h.calls, ['a', 'a'], 'preempted once, then run again');
  h.queue.dispose();
});

// ---- cosmetic-only commits ----

test('RiskScanner rates cosmetic-only commits low without the model or the cost gate; an existing overview wins', async () => {
  const h = harness({ allowed: false, cosmetic: ['fmt', 'both'], cached: ['both'], levels: { both: 'high' } });
  h.scanner.sync('/r', h.commits('fmt', 'both', 'real'));
  await h.scanner.idle();
  // Cosmetic and not explained yet: rated by LogicDistillery, no request, even though spending isn't allowed.
  assert.deepEqual(h.index.get('/r', 'fmt'), { level: 'low', reasons: [COSMETIC_REASON], model: LOGIC_SIGNATURE, at: h.index.get('/r', 'fmt')!.at });
  // Already explained: the overview's rating is used, as the Change Lens shows it.
  assert.equal(h.index.get('/r', 'both')?.level, 'high');
  // A real change still waits for approval.
  assert.deepEqual(h.scanner.state('real'), { kind: 'waiting' });
  assert.deepEqual(h.calls, ['both']);
  h.queue.dispose();
});

test('RiskScanner rates a cosmetic-only commit even with no usable provider', async () => {
  const h = harness({ noContext: true, cosmetic: ['fmt'] });
  h.scanner.sync('/r', h.commits('fmt', 'real'));
  await h.scanner.idle();
  assert.equal(h.index.get('/r', 'fmt')?.model, LOGIC_SIGNATURE);
  assert.deepEqual(h.scanner.state('real'), { kind: 'waiting' });
  h.queue.dispose();
});

test('a LogicDistillery rating is never stale and is named plainly', () => {
  assert.equal(isStaleRating({ model: LOGIC_SIGNATURE }, modelSignature({ id: 'ollama', model: 'q' })), false);
  assert.equal(isStaleRating({ model: modelSignature({ id: 'a' }) }, modelSignature({ id: 'b' })), true);
  assert.equal(isStaleRating({ model: modelSignature({ id: 'a' }) }, undefined), false);
  assert.equal(modelLabel(LOGIC_SIGNATURE), 'LogicDistillery');
});

import { commitSession } from '../core/git';
import { WorkerDistiller } from '../logic/client';
import { LogicModuleStore } from '../logic/modules';
import { RuleIrCache, RuleIrSource } from '../logic/ruleIr';
import { SessionLogic } from '../logic/session';
import { cosmeticOnly } from '../risk/cosmetic';

test('cosmeticOnly: the real Java module tells a reformat from a logic change; other files or languages say no', async () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'cosmetic-'));
  const cache = fs.mkdtempSync(path.join(tmp, 'cosmetic-cache-'));
  const distiller = new WorkerDistiller(path.join(process.cwd(), 'dist-test-worker', 'logicWorker.js'), new LogicModuleStore(path.join(os.tmpdir(), 'pr-this-test-logic-modules')));
  try {
    const git = (...a: string[]) => execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', ...a], { cwd: dir, encoding: 'utf8' });
    const write = (f: string, c: string) => fs.writeFileSync(path.join(dir, f), c);
    const commit = (m: string) => {
      git('add', '-A');
      git('commit', '-q', '-m', m);
      return git('rev-parse', 'HEAD').trim();
    };
    git('init', '-q');
    write('Fees.java', 'class Fees {\n  int late(int days) {\n    if (days > 5) { return 10; }\n    return 0;\n  }\n}\n');
    commit('one');
    write('Fees.java', 'class Fees {\n  // Late fee.\n  int late(int days)\n  {\n    if (days > 5)\n    {\n      return 10;\n    }\n    return 0;\n  }\n}\n');
    const fmt = commit('reformat');
    write('Fees.java', 'class Fees {\n  // Late fee.\n  int late(int days)\n  {\n    if (days > 3)\n    {\n      return 10;\n    }\n    return 0;\n  }\n}\n');
    const real = commit('change');
    write('Fees.java', 'class Fees {\n  // Late fee, reformatted again.\n  int late(int days) {\n    if (days > 3) { return 10; }\n    return 0;\n  }\n}\n');
    write('NOTES.md', 'notes\n');
    const mixed = commit('reformat plus notes');

    const logic = new SessionLogic(new RuleIrSource(distiller, new RuleIrCache(cache)));
    const java = new Set(['java'] as const);
    const check = async (sha: string, enabled: ReadonlySet<'java'> = java) => cosmeticOnly(logic, await commitSession(dir, sha, []), enabled);
    assert.equal(await check(fmt), true);
    assert.equal(await check(real), false);
    assert.equal(await check(mixed), false, 'a file LogicDistillery cannot describe');
    assert.equal(await check(fmt, new Set()), false, 'Java turned off');
  } finally {
    distiller.dispose();
    fs.rmSync(dir, { recursive: true, force: true });
    fs.rmSync(cache, { recursive: true, force: true });
  }
});
