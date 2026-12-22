// The vulnerability check's consent and settings, against a stand-in for `vscode`: nothing is sent unless the user
// turned it on in user settings, and private packages only after they confirmed it on this computer.
import { config, fireConfigChange, ui } from './vscodeStub';
import { beforeEach, test } from 'node:test';
import assert from 'node:assert/strict';
import { DependencyCheck } from '../deps/service';
import { parseWebviewMessage } from '../shared/protocol';
import { withRiskFloor } from '../risk/index';
import type { OsvQuery, OsvResults } from '../deps/osv';
import { depKey, type DepChange, type DependencyReport } from '../shared/deps';

const pub = { kind: 'public' } as const;
const REPORT: DependencyReport = {
  files: [{ path: 'package-lock.json', ecosystem: 'npm' }],
  changes: [
    { ecosystem: 'npm', name: 'lodash', kind: 'updated', from: ['4.17.20'], to: '4.17.21', direct: true, source: pub, file: 'package-lock.json' },
    { ecosystem: 'npm', name: 'minimist', kind: 'added', to: '1.2.5', source: pub, file: 'package-lock.json' },
    { ecosystem: 'npm', name: '@acme/billing', kind: 'added', to: '2.0.0', source: { kind: 'private', why: 'resolved from npm.acme.dev' }, file: 'package-lock.json' },
  ] satisfies DepChange[],
  unpinned: [],
};

class FakeOsv {
  sent: OsvQuery[][] = [];
  cleared = 0;
  async check(qs: readonly OsvQuery[]): Promise<OsvResults> {
    this.sent.push([...qs]);
    return new Map(qs.map((q) => [depKey(q.ecosystem, q.name, q.version), q.name === 'minimist' ? [{ id: 'GHSA-xvch-5gv4-984h', aliases: ['CVE-2021-44906'], severity: 'critical', summary: 'Prototype Pollution', fixed: ['1.2.6'] }] : []]));
  }
  async clear(): Promise<void> {
    this.cleared++;
  }
}

function setup() {
  const state = new Map<string, unknown>();
  const ctx = {
    globalState: { get: (k: string) => state.get(k), update: async (k: string, v: unknown) => void (v === undefined ? state.delete(k) : state.set(k, v)), keys: () => [...state.keys()], setKeysForSync: () => undefined },
    globalStorageUri: { fsPath: '/tmp/pr-this-test' },
  } as unknown as ConstructorParameters<typeof DependencyCheck>[0];
  const osv = new FakeOsv();
  const svc = new DependencyCheck(ctx, osv);
  return { svc, osv, state };
}

beforeEach(() => {
  config.reset();
  ui.reset();
});

test('off by default: nothing is sent, and the Change Lens may offer it', async () => {
  const { svc, osv } = setup();
  try {
    const r = await svc.check('/r', REPORT);
    assert.deepEqual(r.check, { status: 'off', reason: 'setting', offer: true });
    assert.equal(osv.sent.length, 0);
    assert.deepEqual(r.preview.send.map((q) => q.name), ['lodash', 'minimist'], 'the preview shows what would be sent, without sending it');
    assert.deepEqual(r.preview.keep.map((q) => q.name), ['@acme/billing']);
  } finally {
    svc.dispose();
  }
});

test('a workspace setting can never turn it on', async () => {
  const { svc, osv } = setup();
  try {
    config.workspace['vulnerabilityCheck'] = 'on';
    config.workspace['vulnerabilityCheck.privatePackages'] = 'send';
    assert.equal(svc.enabled, false);
    await svc.check('/r', REPORT);
    assert.equal(osv.sent.length, 0);
  } finally {
    svc.dispose();
  }
});

test("\"Don't ask again\" stops the offer and still sends nothing", async () => {
  const { svc, osv } = setup();
  try {
    await svc.dismiss();
    assert.deepEqual((await svc.check('/r', REPORT)).check, { status: 'off', reason: 'setting', offer: false });
    assert.equal(osv.sent.length, 0);
  } finally {
    svc.dispose();
  }
});

test('turned on: only public packages are sent; results come back with a risk minimum for the commit', async () => {
  const { svc, osv } = setup();
  try {
    await svc.dismiss();
    await svc.enable('/r');
    assert.equal(config.global['vulnerabilityCheck'], 'on', 'written to user settings');
    assert.equal(svc.dismissed, false, 'turning it on clears "don\'t ask again"');
    const r = await svc.check('/r', REPORT, undefined, 'abc');
    assert.deepEqual(osv.sent, [
      [
        { ecosystem: 'npm', name: 'lodash', version: '4.17.21' },
        { ecosystem: 'npm', name: 'minimist', version: '1.2.5' },
      ],
    ]);
    assert.equal(r.check.status, 'done');
    assert.deepEqual(r.changes.map((c) => c.check), ['checked', 'checked', 'private']);
    assert.equal(svc.floor('/r', 'abc')?.level, 'high');
    const rated = withRiskFloor({ level: 'low', reasons: ['Small change'], model: 'm', at: 1 }, svc.floor('/r', 'abc'));
    assert.equal(rated?.level, 'high');
    assert.match(rated!.reasons[0], /minimist 1\.2\.5, known vulnerable \(critical/);
  } finally {
    svc.dispose();
  }
});

test('"Not for this repository" sends nothing for that repository only', async () => {
  const { svc, osv } = setup();
  try {
    config.global['vulnerabilityCheck'] = 'on';
    await svc.setRepoOff('/r', true);
    assert.deepEqual((await svc.check('/r', REPORT)).check, { status: 'off', reason: 'repository', offer: false });
    assert.equal(osv.sent.length, 0);
    await svc.check('/other', REPORT);
    assert.equal(osv.sent.length, 1);
    await svc.setRepoOff('/r', false);
    await svc.check('/r', REPORT);
    assert.equal(osv.sent.length, 2);
  } finally {
    svc.dispose();
  }
});

test('turning it off stops lookups and forgets results and risk minimums', async () => {
  const { svc, osv } = setup();
  try {
    config.global['vulnerabilityCheck'] = 'on';
    await svc.check('/r', REPORT, undefined, 'abc');
    assert.ok(svc.floor('/r', 'abc'));
    await svc.turnOff();
    assert.equal(config.global['vulnerabilityCheck'], 'off');
    assert.equal(osv.cleared, 1);
    assert.equal(svc.floor('/r', 'abc'), undefined);
    await svc.check('/r', REPORT);
    assert.equal(osv.sent.length, 1, 'no lookup after turning off');
  } finally {
    svc.dispose();
  }
});

test('private packages are sent only after the user confirms, and declining puts the setting back', async () => {
  const { svc, osv } = setup();
  try {
    config.global['vulnerabilityCheck'] = 'on';
    config.global['vulnerabilityCheck.privatePackages'] = 'send';
    assert.equal(svc.settings().privatePackages, 'skip', 'not confirmed yet');
    await svc.check('/r', REPORT);
    assert.ok(!osv.sent[0].some((q) => q.name === '@acme/billing'));

    ui.answers.push(() => undefined); // the confirmation is dismissed
    await fireConfigChange('prThis.vulnerabilityCheck.privatePackages');
    assert.equal(ui.shown[0].kind, 'warning');
    assert.equal(ui.shown[0].args[1]?.modal, true);
    assert.equal(config.global['vulnerabilityCheck.privatePackages'], 'skip');

    config.global['vulnerabilityCheck.privatePackages'] = 'send';
    ui.answers.push((_msg: string, _opts: unknown, send: string) => send);
    await fireConfigChange('prThis.vulnerabilityCheck.privatePackages');
    assert.equal(svc.settings().privatePackages, 'send');
    await svc.check('/r', REPORT);
    assert.ok(osv.sent[1].some((q) => q.name === '@acme/billing'));

    // Switching back to skip forgets the confirmation: sending again asks again.
    config.global['vulnerabilityCheck.privatePackages'] = 'skip';
    await fireConfigChange('prThis.vulnerabilityCheck.privatePackages');
    config.global['vulnerabilityCheck.privatePackages'] = 'send';
    assert.equal(svc.settings().privatePackages, 'skip');
  } finally {
    svc.dispose();
  }
});

test('privatePatterns and ecosystems come from user settings only', async () => {
  const { svc, osv } = setup();
  try {
    config.global['vulnerabilityCheck'] = 'on';
    config.global['vulnerabilityCheck.privatePatterns'] = ['lodash'];
    config.workspace['vulnerabilityCheck.privatePatterns'] = [];
    await svc.check('/r', REPORT);
    assert.deepEqual(osv.sent[0].map((q) => q.name), ['minimist']);
    config.global['vulnerabilityCheck.ecosystems'] = ['PyPI'];
    await svc.check('/r', REPORT);
    assert.equal(osv.sent.length, 1, 'npm turned off: nothing left to send, so no request');
  } finally {
    svc.dispose();
  }
});

test('the webview can only ask for the known actions, and only open advisory ids', () => {
  for (const type of ['deps:enable', 'deps:dismiss', 'deps:turnOff', 'deps:repoOff', 'deps:retry', 'deps:manage']) assert.deepEqual(parseWebviewMessage({ type, extra: 1 }), { type });
  assert.deepEqual(parseWebviewMessage({ type: 'deps:advisory', id: 'GHSA-xvch-5gv4-984h' }), { type: 'deps:advisory', id: 'GHSA-xvch-5gv4-984h' });
  for (const id of ['javascript:alert(1)', '../../etc', 'https://evil.example', '', 42]) assert.equal(parseWebviewMessage({ type: 'deps:advisory', id }), undefined, String(id));
});
