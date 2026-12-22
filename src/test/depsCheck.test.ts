import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { applyResults, matchesPrivatePattern, planCheck, type CheckSettings } from '../deps/check';
import { cvss3BaseScore, OsvClient, OsvError, readVuln, scoreRating } from '../deps/osv';
import { ECOSYSTEMS, type DepChange } from '../shared/deps';

const pub = { kind: 'public' } as const;
const DEFAULTS: CheckSettings = { publicPackages: 'send', privatePackages: 'skip', privatePatterns: [], ecosystems: ECOSYSTEMS };

const change = (name: string, to: string, over: Partial<DepChange> = {}): DepChange => ({ ecosystem: 'npm', name, kind: 'updated', from: ['0.0.1'], to, source: pub, file: 'package-lock.json', ...over });

const CHANGES: DepChange[] = [
  change('lodash', '4.17.20'),
  change('@acme/billing', '2.0.0', { source: { kind: 'private', why: 'resolved from npm.acme.dev' } }),
  change('@acme/ui', '1.0.0'), // public by source, private by pattern
  change('requests', '2.31.0', { ecosystem: 'PyPI' }),
  change('gone', '', { kind: 'removed', to: undefined }),
];

/** Records every request; answers querybatch with no advisories unless told otherwise. */
function fakeFetch(answer: (url: string, body: unknown) => unknown = (url, body) => (url.endsWith('/querybatch') ? { results: (body as { queries: unknown[] }).queries.map(() => ({})) } : undefined)) {
  const calls: { url: string; body?: unknown }[] = [];
  const f = (async (url: string | URL, init?: RequestInit) => {
    const body = init?.body ? JSON.parse(String(init.body)) : undefined;
    calls.push({ url: String(url), body });
    const res = answer(String(url), body);
    if (res === undefined) return new Response('not found', { status: 404 });
    if (res instanceof Response) return res;
    return new Response(JSON.stringify(res), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;
  return { f, calls };
}

test('matchesPrivatePattern: globs over the whole name, case ignored', () => {
  assert.ok(matchesPrivatePattern('@acme/ui', ['@acme/*']));
  assert.ok(matchesPrivatePattern('com.Acme.Billing', ['com.acme.*']));
  assert.ok(matchesPrivatePattern('github.com/acme/x/y', ['github.com/acme/*']));
  assert.ok(!matchesPrivatePattern('acme-public', ['@acme/*']));
  assert.ok(!matchesPrivatePattern('x', ['', '  ']));
  assert.ok(!matchesPrivatePattern('a.b', ['a?b']), '? is literal, not a wildcard');
});

test('planCheck: by default only public packages are sent; private ones and pattern matches stay here', () => {
  const plan = planCheck(CHANGES, { ...DEFAULTS, privatePatterns: ['@acme/*'] });
  assert.deepEqual(plan.send, [
    { ecosystem: 'npm', name: 'lodash', version: '4.17.20' },
    { ecosystem: 'PyPI', name: 'requests', version: '2.31.0' },
  ]);
  assert.deepEqual(plan.statuses, ['checked', 'private', 'private', 'checked', 'removed']);
  assert.deepEqual(plan.preview.keep.map((k) => [k.name, k.why]), [
    ['@acme/billing', 'resolved from npm.acme.dev'],
    ['@acme/ui', 'matches prThis.vulnerabilityCheck.privatePatterns'],
  ]);
});

test('planCheck: sending private packages never sends a privatePatterns match', () => {
  const plan = planCheck(CHANGES, { ...DEFAULTS, privatePackages: 'send', privatePatterns: ['@acme/ui'] });
  assert.deepEqual(plan.send.map((q) => q.name), ['lodash', '@acme/billing', 'requests']);
  assert.equal(plan.statuses[2], 'private');
});

test('planCheck: ecosystems turned off, and public packages skipped', () => {
  const plan = planCheck(CHANGES, { ...DEFAULTS, ecosystems: ['PyPI'] });
  assert.deepEqual(plan.send.map((q) => q.name), ['requests']);
  assert.equal(plan.statuses[0], 'ecosystemOff');
  const skip = planCheck(CHANGES, { ...DEFAULTS, publicPackages: 'skip' });
  assert.deepEqual(skip.send, [], 'nothing public is sent, and private ones still stay here');
  assert.deepEqual(skip.statuses, ['skipped', 'private', 'skipped', 'skipped', 'removed']);
});

test('planCheck: the same package and version is sent once', () => {
  const plan = planCheck([change('a', '1.0.0'), change('a', '1.0.0', { file: 'other/package-lock.json' })], DEFAULTS);
  assert.equal(plan.send.length, 1);
});

test('the request body holds only ecosystem, name and version, and goes only to api.osv.dev', async () => {
  const { f, calls } = fakeFetch();
  const plan = planCheck(CHANGES, { ...DEFAULTS, privatePatterns: ['@acme/*'] });
  await new OsvClient({ fetch: f }).check(plan.send);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, 'https://api.osv.dev/v1/querybatch');
  assert.deepEqual(calls[0].body, {
    queries: [
      { package: { ecosystem: 'npm', name: 'lodash' }, version: '4.17.20' },
      { package: { ecosystem: 'PyPI', name: 'requests' }, version: '2.31.0' },
    ],
  });
  const sent = JSON.stringify(calls);
  for (const secret of ['@acme', 'billing', 'package-lock.json', 'npm.acme.dev']) assert.ok(!sent.includes(secret), `${secret} must not be sent`);
});

test('OsvClient: advisories with severity and fixed versions, cached for a day, refetched after', async () => {
  let now = 1_000_000;
  const { f, calls } = fakeFetch((url, body) => {
    if (url.endsWith('/querybatch')) {
      const qs = (body as { queries: { package: { name: string } }[] }).queries;
      return { results: qs.map((q) => (q.package.name === 'lodash' ? { vulns: [{ id: 'GHSA-35jh-r3h4-6jhm', modified: 'x' }, { id: 'not a valid id!' }] } : {})) };
    }
    if (url.endsWith('/v1/vulns/GHSA-35jh-r3h4-6jhm')) {
      return {
        id: 'GHSA-35jh-r3h4-6jhm',
        summary: 'Command Injection in lodash',
        aliases: ['CVE-2021-23337'],
        database_specific: { severity: 'HIGH' },
        affected: [{ package: { ecosystem: 'npm', name: 'lodash' }, ranges: [{ type: 'SEMVER', events: [{ introduced: '0' }, { fixed: '4.17.21' }] }] }],
      };
    }
    return undefined;
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-osv-'));
  try {
    const client = new OsvClient({ fetch: f, now: () => now, cacheFile: path.join(dir, 'osv.json') });
    const qs = [
      { ecosystem: 'npm' as const, name: 'lodash', version: '4.17.20' },
      { ecosystem: 'npm' as const, name: 'left-pad', version: '1.3.0' },
    ];
    const r = await client.check(qs);
    assert.deepEqual(r.get('npm\u0000lodash\u00004.17.20'), [
      { id: 'GHSA-35jh-r3h4-6jhm', aliases: ['CVE-2021-23337'], severity: 'high', summary: 'Command Injection in lodash', fixed: ['4.17.21'] },
    ]);
    assert.deepEqual(r.get('npm\u0000left-pad\u00001.3.0'), []);
    assert.equal(calls.length, 2, 'one batch, one advisory');

    // A new client reads the cache file: nothing is requested again within a day.
    const again = new OsvClient({ fetch: f, now: () => now + 60_000, cacheFile: path.join(dir, 'osv.json') });
    assert.equal((await again.check(qs)).get('npm\u0000lodash\u00004.17.20')?.[0].severity, 'high');
    assert.equal(calls.length, 2);

    now += 25 * 60 * 60 * 1000;
    await client.check(qs);
    assert.equal(calls.length, 4, 'after a day both are asked again');

    await client.clear();
    assert.ok(!fs.existsSync(path.join(dir, 'osv.json')), 'turning the check off forgets the results');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('OsvClient: offline, an error status, a malformed or oversized answer are errors, not empty results', async () => {
  const q = [{ ecosystem: 'npm' as const, name: 'a', version: '1.0.0' }];
  const offline = (async () => {
    throw new TypeError('fetch failed');
  }) as unknown as typeof fetch;
  await assert.rejects(new OsvClient({ fetch: offline }).check(q), (e: Error) => e instanceof OsvError && /Couldn't reach OSV.dev/.test(e.message));
  await assert.rejects(new OsvClient({ fetch: fakeFetch(() => new Response('', { status: 503 })).f }).check(q), /answered 503/);
  await assert.rejects(new OsvClient({ fetch: fakeFetch(() => ({ results: [] })).f }).check(q), /unexpected answer/);
  await assert.rejects(new OsvClient({ fetch: fakeFetch(() => new Response('x'.repeat(9 * 1024 * 1024), { status: 200 })).f }).check(q), /more than expected/);
});

test('OsvClient: an advisory whose details fail is still listed, by id', async () => {
  const { f } = fakeFetch((url) => (url.endsWith('/querybatch') ? { results: [{ vulns: [{ id: 'GHSA-aaaa-bbbb-cccc' }] }] } : new Response('', { status: 500 })));
  const r = await new OsvClient({ fetch: f }).check([{ ecosystem: 'npm', name: 'a', version: '1.0.0' }]);
  assert.deepEqual(r.get('npm\u0000a\u00001.0.0'), [{ id: 'GHSA-aaaa-bbbb-cccc', aliases: [], severity: 'unknown', summary: '', fixed: [] }]);
});

test('readVuln: CVSS 3 when there is no rating word, PyPI names compared normalized, text cleaned', () => {
  const v = readVuln({
    id: 'PYSEC-2023-1',
    details: 'First line\u202e with a bidi override\nsecond line',
    aliases: ['CVE-2023-1', '<script>'],
    severity: [{ type: 'CVSS_V3', score: 'CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H' }],
    affected: [{ package: { ecosystem: 'PyPI', name: 'Django_Rest' }, ranges: [{ events: [{ fixed: '1.2.3' }, { fixed: 'bad version!' }] }] }],
  });
  assert.equal(v.severity, 'critical');
  assert.equal(v.summary, 'First line with a bidi override');
  assert.deepEqual(v.aliases, ['CVE-2023-1']);
  assert.deepEqual(v.fixed, { 'PyPI\u0000django-rest': ['1.2.3'] });
});

test('cvss3BaseScore matches the specification', () => {
  assert.equal(cvss3BaseScore('CVSS:3.1/AV:N/AC:L/PR:N/UI:N/S:U/C:H/I:H/A:H'), 9.8);
  assert.equal(cvss3BaseScore('CVSS:3.1/AV:N/AC:L/PR:N/UI:R/S:C/C:L/I:L/A:N'), 6.1);
  assert.equal(cvss3BaseScore('CVSS:3.0/AV:L/AC:L/PR:L/UI:N/S:U/C:H/I:N/A:N'), 5.5);
  assert.equal(cvss3BaseScore('CVSS:3.1/AV:N/AC:H/PR:N/UI:N/S:U/C:N/I:N/A:N'), 0);
  assert.equal(cvss3BaseScore('CVSS:3.1/AV:N'), undefined);
  assert.equal(scoreRating(7.5), 'high');
});

test('applyResults: advisories only on changes that were sent', () => {
  const plan = planCheck(CHANGES, DEFAULTS);
  const results = new Map([['npm\u0000lodash\u00004.17.20', [{ id: 'GHSA-1', aliases: [], severity: 'high' as const, summary: '', fixed: [] }]]]);
  const out = applyResults(CHANGES, plan, results);
  assert.equal(out[0].advisories?.length, 1);
  assert.equal(out[1].advisories, undefined);
  assert.deepEqual(out[3].advisories, [], 'checked with no advisory');
});
