// The Changes view, the commit filter picker and the scan settings, run against a stand-in for `vscode`.
import { config, ui, type MarkdownString, type TreeItem } from './vscodeStub';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { configureProvider, migrateScanSettings, settings } from '../ai/config';
import { ChangesView, describeFilter, type LogicSource, type RiskSource } from '../changesView';
import type { CommitFilter } from '../core/git';
import { editCommitFilter } from '../filterPicker';
import { historyScope, LogicHistoryView } from '../logicHistoryView';
import type { HistoryEntry, RuleHistory } from '../logic/ruleHistory';
import type { CommitLogic } from '../logic/history';
import { COMMIT_LOGIC_SCHEMA } from '../logic/modules';
import type { LogicScanProgress, LogicScanState } from '../logic/historyScan';
import type { RiskRecord } from '../risk/index';
import type { CommitInfo } from '../shared/types';

beforeEach(() => {
  config.reset();
  ui.reset();
});

/** A repository with three commits, `one` oldest; returns their shas by subject. */
function repo(): { dir: string; sha: Record<string, string> } {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-ui-'));
  const git = (...a: string[]) =>
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...a], { cwd: dir, encoding: 'utf8' });
  git('init', '-q');
  const sha: Record<string, string> = {};
  for (const m of ['one', 'two', 'three']) {
    fs.writeFileSync(path.join(dir, `${m}.py`), `def ${m}():\n    return 1\n`);
    git('add', '-A');
    git('commit', '-q', '-m', m);
    sha[m] = git('rev-parse', 'HEAD').trim();
  }
  return { dir, sha };
}

const logicOf = (over: Partial<CommitLogic> = {}): CommitLogic => ({
  schema: COMMIT_LOGIC_SCHEMA,
  distiller_version: '1.7.0',
  files: [],
  moved: [],
  cosmetic: false,
  complete: true,
  undescribed: 0,
  ...over,
});

const changed = (name: string, change: 'added' | 'modified' = 'modified') =>
  logicOf({ files: [{ path: 'a.py', language: 'python', rules: [{ rule_key: `function ${name}()`, qualified_name: name, change }], fields: [], outside_rules: 0 }] });

function logicSource(summaries: Record<string, CommitLogic>, states: Record<string, LogicScanState> = {}, progress?: Partial<LogicScanProgress>) {
  const windows: (string[] | undefined)[] = [];
  const source: LogicSource = {
    get: (_root, sha) => summaries[sha],
    state: (sha) => states[sha],
    progress: () => ({ total: 3, done: Object.keys(summaries).length, queued: 0, failed: 0, scanning: false, ...progress }),
    window: (_root, commits) => windows.push(commits?.map((c) => c.sha)),
  };
  return { source, windows };
}

function riskSource(levels: Record<string, RiskRecord['level']>) {
  const windows: (string[] | undefined)[] = [];
  const badges: (number | undefined)[] = [];
  const source: RiskSource = {
    get: (_root, sha) => (levels[sha] ? { level: levels[sha], reasons: [], model: 'm', at: 0 } : undefined),
    model: () => 'm',
    state: () => undefined,
    progress: () => ({ total: 3, rated: Object.keys(levels).length, queued: 0, waiting: 0, failed: 0, skipped: 0, paused: false, scanning: false }),
    window: (_root, commits: CommitInfo[] | undefined) => windows.push(commits?.map((c) => c.sha)),
    summary: (n) => badges.push(n),
  };
  return { source, windows, badges };
}

type Child = Awaited<ReturnType<ChangesView['getChildren']>>[number];

/** The top level as `label [description]`, with each group's commits under it, by subject. */
async function render(view: ChangesView): Promise<{ lines: string[]; items: Map<string, TreeItem>; top: Child[] }> {
  const top = await view.getChildren();
  const lines: string[] = [];
  const items = new Map<string, TreeItem>();
  for (const n of top) {
    const t = view.getTreeItem(n) as unknown as TreeItem;
    lines.push(t.description ? `${t.label} [${t.description}]` : t.label);
    items.set(t.label, t);
    if (n.kind === 'riskGroup') {
      for (const c of await view.getChildren(n)) {
        const ct = view.getTreeItem(c) as unknown as TreeItem;
        lines.push(`  ${ct.label}`);
        items.set(ct.label, ct);
      }
    }
  }
  return { lines, items, top };
}

const tip = (t?: TreeItem) => (typeof t?.tooltip === 'string' ? t.tooltip : ((t?.tooltip as MarkdownString | undefined)?.value ?? ''));

test('Changes view: hide cosmetic-only commits groups commits as their logic is read', async () => {
  const { dir, sha } = repo();
  const logic = logicSource({ [sha.three]: logicOf({ cosmetic: true }), [sha.two]: changed('total') }, { [sha.one]: { kind: 'queued' } }, { queued: 1, scanning: true });
  const view = new ChangesView(async () => dir, undefined, undefined, undefined, undefined, logic.source);
  view.setFilter({ hideCosmetic: true });
  const { lines, items } = await render(view);

  assert.deepEqual(
    lines.map((l) => l.replace(/ \[T · .*\]$/, '')),
    ['Compare branches…', 'MATCHING COMMITS', 'no cosmetic-only [reading logic 2/3]', 'two', 'Not scanned yet [1]', '  one', 'Cosmetic only [1]', '  three'],
  );
  assert.deepEqual(logic.windows, [[sha.three, sha.two, sha.one]], 'the window is the listed commits, newest first');
  assert.match(items.get('two')!.description!, / · 1 logic change$/);
  assert.match(tip(items.get('two')), /\*\*Logic changes\*\*\n- total \\\(modified\\\)/);
  assert.match(items.get('three')!.description!, / · cosmetic$/);
  assert.match(items.get('one')!.description!, / · queued$/);
  assert.match(tip(items.get('no cosmetic-only')), /^Logic is read by LogicDistillery, locally for the newest 50 commits/);
  assert.equal(items.get('no cosmetic-only')!.contextValue, 'commitFilter', 'no pause button: the logic scan is free');
});

test('Changes view: a logic filter combines with the risk filter; any miss puts a commit outside', async () => {
  const { dir, sha } = repo();
  const logic = logicSource({
    [sha.two]: changed('total'),
    [sha.one]: logicOf({ ...changed('other'), complete: false, undescribed: 2 }),
  });
  const risk = riskSource({ [sha.two]: 'high', [sha.one]: 'medium', [sha.three]: 'low' });
  const view = new ChangesView(async () => dir, undefined, undefined, undefined, risk.source, logic.source);
  view.setFilter({ rule: 'TOT*', minRisk: 'medium' });
  const { lines, items } = await render(view);

  // three: risk too low, logic not read yet (a miss wins); one: no matching rule.
  assert.deepEqual(
    lines.map((l) => l.replace(/ \[T · .*\]$/, '')),
    ['Compare branches…', 'MATCHING COMMITS', 'risk: ≥medium · rule: "TOT*" [rated 3/3 · logic 2/3]', 'two', 'Outside the filter [2]', '  three', '  one'],
  );
  assert.deepEqual(risk.badges, [1]);
  assert.deepEqual(risk.windows, [[sha.three, sha.two, sha.one]]);
  assert.match(tip(items.get('one')), /2 files couldn't be described/);
  assert.match(items.get('two')!.description!, / · high risk · 1 logic change$/);
});

test('Changes view: only a risk miss is labelled by its side', async () => {
  const { dir, sha } = repo();
  const logic = logicSource({ [sha.one]: changed('a'), [sha.two]: changed('a'), [sha.three]: changed('a') });
  const risk = riskSource({ [sha.one]: 'low', [sha.two]: 'low', [sha.three]: 'high' });
  const view = new ChangesView(async () => dir, undefined, undefined, undefined, risk.source, logic.source);
  view.setFilter({ rule: 'a', minRisk: 'high' });
  const { lines } = await render(view);
  assert.ok(lines.includes('Below the filter [2]'), lines.join('\n'));
});

test('Changes view: without a logic filter nothing is scanned and commits show no logic', async () => {
  const { dir, sha } = repo();
  const logic = logicSource({ [sha.two]: changed('total') });
  const view = new ChangesView(async () => dir, undefined, undefined, undefined, undefined, logic.source);
  view.setFilter({ message: 'two' });
  const { lines, items } = await render(view);
  assert.deepEqual(logic.windows, [undefined]);
  assert.deepEqual(lines.map((l) => l.replace(/ \[T · .*\]$/, '')), ['Compare branches…', 'MATCHING COMMITS', 'message: "two"', 'two']);
  assert.doesNotMatch(items.get('two')!.description ?? '', /logic/);
});

test('Changes view: setFilter cleans the logic fields', () => {
  const view = new ChangesView(async () => undefined);
  view.setFilter({ rule: '   ', hideCosmetic: 'yes' as unknown as boolean });
  assert.deepEqual([view.filter.rule, view.filter.hideCosmetic, view.filtered], [undefined, undefined, false]);
  view.setFilter({ rule: ' Fees.* ', hideCosmetic: true });
  assert.deepEqual([view.filter.rule, view.filter.hideCosmetic, view.filtered], ['Fees.*', true, true]);
  assert.equal(describeFilter({ minRisk: 'high', rule: '*Fee*', hideCosmetic: true }), 'risk: ≥high · rule: "*Fee*" · no cosmetic-only');
});

const BRANCHES = ['refs/heads/feat/x', 'refs/heads/main', 'refs/remotes/origin/main'].map((ref, i) => ({ ref, current: i === 0 }));

/** Opens the picker on `current`, answering with `answers`; returns what was applied and whether logic was checked. */
async function pick(current: CommitFilter, answers: ((...a: never[]) => unknown)[], ready = true) {
  ui.answers = answers as never;
  const applied: CommitFilter[] = [];
  let checked = 0;
  await editCommitFilter({
    current,
    filtered: Object.keys(current).length > 0,
    apply: async (f) => void applied.push(f),
    logicReady: async () => (checked++, ready),
    branches: async () => BRANCHES,
  });
  return { applied, checked };
}

const choose = (label: RegExp) => (items: { label: string }[]) => items.find((i) => label.test(i.label));

test('filter picker: Rule changed asks for a pattern', async () => {
  const { applied, checked } = await pick({ author: 'ann' }, [choose(/Rule changed/), () => '*Fee*']);
  assert.deepEqual(applied, [{ author: 'ann', rule: '*Fee*' }]);
  assert.equal(checked, 1);
  const input = ui.shown.find((s) => s.kind === 'inputBox')!.args[0] as { title: string; prompt: string };
  assert.equal(input.title, 'Rule changed');
  assert.match(input.prompt, /LogicDistillery reads the newest 50 matching commits locally/);
});

test('filter picker: Commit hash contains takes hash parts and rejects anything else', async () => {
  const { applied } = await pick({ author: 'ann' }, [choose(/Commit hash contains/), () => '26f6cff, 4E937FC']);
  assert.deepEqual(applied, [{ author: 'ann', hash: '26f6cff, 4E937FC' }]);
  const input = ui.shown.find((s) => s.kind === 'inputBox')!.args[0] as {
    title: string;
    prompt: string;
    validateInput: (v: string) => string | undefined;
  };
  assert.equal(input.title, 'Commit hash contains');
  assert.match(input.prompt, /whole history/);
  assert.equal(input.validateInput(''), undefined);
  assert.equal(input.validateInput('26f6cff'), undefined);
  assert.equal(input.validateInput('26f6cff, 4e937fc'), undefined);
  assert.match(input.validateInput('26f')!, /Not a commit hash part: 26f/);
  assert.match(input.validateInput('26f6cff, Lens')!, /Not a commit hash part: Lens/);
  assert.equal(describeFilter({ hash: '26f6cff', author: 'ann' }), 'hash: "26f6cff" · author: "ann"');
});

test('filter picker: Author does NOT contain asks for authors to leave out', async () => {
  const { applied } = await pick({ author: 'ann' }, [choose(/Author does NOT contain/), () => 'dependabot, renovate']);
  assert.deepEqual(applied, [{ author: 'ann', excludeAuthor: 'dependabot, renovate' }]);
  const input = ui.shown.find((s) => s.kind === 'inputBox')!.args[0] as { title: string; prompt: string };
  assert.equal(input.title, 'Author does NOT contain');
  assert.match(input.prompt, /Comma-separated/);
  assert.equal(describeFilter({ author: 'ann', excludeAuthor: 'dependabot, renovate' }), 'author: "ann" · not author: "dependabot, renovate"');
});

test('filter picker: branches are picked from a list, to include or to leave out', async () => {
  type B = { ref: string; picked: boolean };
  const refs = () => (ui.shown.at(-1)!.args[0] as B[]).map((b) => b.ref);
  const main = (items: B[]) => items.filter((b) => b.ref === 'refs/heads/main');
  const inc = await pick({ author: 'ann' }, [choose(/ In branches/), main as never]);
  assert.deepEqual(inc.applied, [{ author: 'ann', branches: ['refs/heads/main'] }]);
  assert.equal(ui.shown.at(-1)!.args[1].canPickMany, true);

  // Chosen ones come first and ticked, the other side's aren't offered, and choosing none clears.
  const both = { branches: ['refs/heads/main'], excludeBranches: ['refs/remotes/origin/main'] };
  const none = await pick(both, [choose(/NOT in branches/), () => []]);
  assert.deepEqual(none.applied, [{ branches: ['refs/heads/main'], excludeBranches: undefined }]);
  assert.deepEqual(refs(), ['refs/remotes/origin/main', 'refs/heads/feat/x']);
  assert.deepEqual((ui.shown.at(-1)!.args[0] as B[]).map((b) => b.picked), [true, false]);
  assert.deepEqual((await pick(both, [choose(/ In branches/), () => undefined])).applied, [], 'dismissing changes nothing');

  assert.equal(describeFilter(both), 'branch: main · not in branch: origin/main');
  const view = new ChangesView(async () => undefined);
  view.setFilter({ branches: ['--all', 'refs/tags/v1', 'refs/heads/main'], excludeBranches: [] });
  assert.deepEqual([view.filter.branches, view.filter.excludeBranches], [['refs/heads/main'], undefined]);
});

test('filter picker: a logic filter needs a language turned on', async () => {
  const rule = await pick({}, [choose(/Rule changed/)], false);
  assert.deepEqual(rule.applied, []);
  assert.equal(ui.shown.filter((s) => s.kind === 'inputBox').length, 0, 'no pattern asked for');
  const hide = await pick({}, [choose(/Hide cosmetic-only/)], false);
  assert.deepEqual(hide.applied, []);
});

test('filter picker: Hide cosmetic-only commits toggles', async () => {
  const on = await pick({}, [choose(/Hide cosmetic-only/)]);
  assert.deepEqual(on.applied, [{ hideCosmetic: true }]);

  ui.reset();
  const off = await pick({ hideCosmetic: true }, [choose(/Show cosmetic-only/)]);
  assert.deepEqual(off.applied, [{ hideCosmetic: false }]);
  assert.equal(off.checked, 0, 'turning it off never needs LogicDistillery');
  const items = ui.shown[0].args[0] as { label: string; description: string }[];
  assert.equal(items.find((i) => /cosmetic-only/.test(i.label))!.description, 'hidden now');
  assert.ok(items.some((i) => /Clear filter/.test(i.label)));
});

test('scan settings: riskScan values move to scan, without overwriting', async () => {
  config.global['riskScan.count'] = 120;
  config.workspace['riskScan.order'] = 'oldest';
  config.workspace['scan.order'] = 'newest';
  await migrateScanSettings();
  assert.deepEqual(config.global, { 'scan.count': 120 });
  assert.deepEqual(config.workspace, { 'scan.order': 'newest' }, 'a value already set under the new name wins');
  assert.deepEqual([settings().scanCount, settings().scanOrder], [120, 'newest']);
});

test('scan settings: the old names are still read when they could not be moved', async () => {
  config.global['riskScan.count'] = 7;
  config.workspace['riskScan.order'] = 'oldest';
  config.readOnly = true;
  await migrateScanSettings();
  assert.equal(config.global['riskScan.count'], 7);
  assert.deepEqual([settings().scanCount, settings().scanOrder], [7, 'oldest']);
  config.global['scan.count'] = 9000;
  assert.equal(settings().scanCount, 500, 'the new name wins once set, clamped to 500');
});

const commitInfo = (subject: string, date = '2025-03-10T12:00:00Z'): CommitInfo => ({ sha: `${subject}`.padEnd(40, '0'), shortSha: subject.slice(0, 7), author: 'Ann', email: 'a@example.com', date, subject, body: '' });

test('Logic History view: entries, how far back it looked, and partial commits', () => {
  const view = new LogicHistoryView();
  assert.deepEqual(view.getChildren(), [], 'empty until a history is asked for');

  view.set({ kind: 'loading', name: 'Fees.fee', path: 'src/Fees.java', looked: 4 });
  const [loading] = view.getChildren();
  assert.equal((view.getTreeItem(loading) as unknown as TreeItem).description, "reading src/Fees.java's history… 4");

  const entries: HistoryEntry[] = [
    { commit: commitInfo('widen fee'), change: 'modified', key: 'method Fees.fee(long)', previousKey: 'method Fees.fee(int)', name: 'Fees.fee', path: 'src/Fees.java' },
    { commit: commitInfo('move'), change: 'moved', key: 'method Fees.fee(int)', name: 'Fees.fee', path: 'src/Fees.java', from: 'src/Old.java' },
  ];
  const history: RuleHistory = { name: 'Fees.fee', key: 'method Fees.fee(long)', path: 'src/Fees.java', entries, looked: 100, oldest: commitInfo('first'), complete: false, limited: true, partial: 3 };
  view.set({ kind: 'done', history });
  const items = view.getChildren().map((n) => view.getTreeItem(n) as unknown as TreeItem);
  assert.deepEqual(
    items.map((t) => (t.description ? `${t.label} [${String(t.description).replace(/ · Ann · .*$/, '')}]` : t.label)),
    [
      'Fees.fee [2 logic changes · src/Fees.java]',
      'widen fee [modified]',
      'move [moved]',
      'Looked at the last 100 commits that changed Fees.java, back to Mar 2025; older history not read',
      "3 of them couldn't be fully read",
    ],
  );
  assert.equal(items[1].command?.command, 'prThis.logicHistory.compare');
  assert.equal(items[1].contextValue, 'logicHistoryEntry');
  assert.match(tip(items[1]), /Its signature changed: was method Fees\\\.fee\\\(int\\\)/);
  assert.match(tip(items[2]), /moved: src\/Old\\\.java → src\/Fees\\\.java/);

  assert.equal(historyScope({ ...history, limited: false, complete: true, looked: 1 }), 'Complete: looked at 1 commit that changed Fees.java, back to Mar 2025');
  view.set({ kind: 'done', history: { ...history, entries: [], partial: 0, limited: false } });
  const none = view.getChildren().map((n) => (view.getTreeItem(n) as unknown as TreeItem).label);
  assert.deepEqual(none.slice(1), ['No logic change found in those commits', 'Looked at 100 commits that changed Fees.java, back to Mar 2025'], 'never claims the rule has no history');
});

test('provider setup: a rejected API key is not saved and no model is offered with it', async () => {
  const stored = new Map<string, string>();
  const secrets = { get: async (k: string) => stored.get(k), store: async (k: string, v: string) => void stored.set(k, v), delete: async (k: string) => void stored.delete(k) };
  const realFetch = globalThis.fetch;
  const keys: string[] = [];
  globalThis.fetch = (async (_url: string, init: RequestInit) => {
    const key = (init.headers as Record<string, string>)['x-api-key'];
    keys.push(key);
    if (key !== 'good-key') return new Response(JSON.stringify({ error: { message: 'invalid x-api-key' } }), { status: 401 });
    return new Response(JSON.stringify({ data: [{ id: 'claude-sonnet-5-5' }, { id: 'claude-opus-5-5' }] }));
  }) as typeof fetch;
  try {
    ui.answers = [
      (items: { id: string }[]) => items.find((i) => i.id === 'anthropic'),
      () => 'bad-key',
      () => 'Enter Another Key',
      () => 'good-key',
      (items: { label: string }[]) => items.find((i) => i.label === 'claude-opus-5-5'),
    ] as never;
    assert.equal(await configureProvider(secrets as never), true);
    assert.deepEqual(keys, ['bad-key', 'good-key']);
    assert.deepEqual([...stored.values()], ['good-key'], 'only the working key is saved');
    assert.deepEqual(
      ui.shown.map((s) => s.kind),
      ['quickPick', 'inputBox', 'error', 'inputBox', 'quickPick', 'info'],
      'the model list comes only after a key works',
    );
    assert.match(String(ui.shown[2].args[1].detail), /401.*invalid x-api-key[\s\S]*was not saved/);
    assert.match(String(ui.shown[3].args[0].prompt), /rejected that key \(HTTP 401\)/);
    assert.deepEqual([config.global.provider, config.global.model], ['anthropic', 'claude-opus-5-5']);

    // Cancelling after a rejection changes nothing.
    stored.clear();
    config.reset();
    ui.reset();
    ui.answers = [(items: { id: string }[]) => items.find((i) => i.id === 'anthropic'), () => 'bad-key', () => undefined] as never;
    assert.equal(await configureProvider(secrets as never), false);
    assert.equal(stored.size, 0);
    assert.equal(config.global.provider, undefined);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('provider setup: remote llmGateway warns when no API key is set and persists allowInsecureHttp on HTTP opt-in', async () => {
  const stored = new Map<string, string>();
  const secrets = { get: async (k: string) => stored.get(k), store: async (k: string, v: string) => void stored.set(k, v), delete: async (k: string) => void stored.delete(k) };
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async () => new Response(JSON.stringify({ data: [{ id: 'auto' }] }))) as typeof fetch;
  try {
    // Remote HTTPS without API key: cancelling saves nothing.
    config.reset();
    ui.reset();
    ui.answers = [
      (items: { id: string }[]) => items.find((i) => i.id === 'llmGateway'),
      () => 'Continue',
      () => 'https://gateway.example/v1',
      () => '',
      () => undefined,
    ] as never;
    assert.equal(await configureProvider(secrets as never), false);
    assert.equal(ui.shown.at(-1)?.args[0], 'No API key set for remote OpenZiti LLM Gateway.');
    assert.equal(config.global.provider, undefined);
    assert.equal(config.global.allowInsecureHttp, undefined);

    // Remote HTTPS without API key: confirming proceeds without enabling allowInsecureHttp.
    config.reset();
    ui.reset();
    ui.answers = [
      (items: { id: string }[]) => items.find((i) => i.id === 'llmGateway'),
      () => 'Continue',
      () => 'https://gateway.example/v1',
      () => '',
      () => 'Use Without Key',
      (items: { label: string }[]) => items.find((i) => i.label === 'auto'),
    ] as never;
    assert.equal(await configureProvider(secrets as never), true);
    assert.equal(config.global.provider, 'llmGateway');
    assert.equal(config.global.baseUrl, 'https://gateway.example/v1');
    assert.equal(config.global.allowInsecureHttp, undefined);

    // Remote HTTP without API key: confirming both warnings persists allowInsecureHttp: true.
    config.reset();
    ui.reset();
    ui.answers = [
      (items: { id: string }[]) => items.find((i) => i.id === 'llmGateway'),
      () => 'Continue',
      () => 'http://gateway.example:8080/v1',
      () => '',
      () => 'Use Without Key',
      () => 'Use Anyway',
      (items: { label: string }[]) => items.find((i) => i.label === 'auto'),
    ] as never;
    assert.equal(await configureProvider(secrets as never), true);
    assert.equal(config.global.provider, 'llmGateway');
    assert.equal(config.global.baseUrl, 'http://gateway.example:8080/v1');
    assert.equal(config.global.allowInsecureHttp, true);
  } finally {
    globalThis.fetch = realFetch;
  }
});
