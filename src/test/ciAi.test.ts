import { after, test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CiBundleLoader, extractBundleAi, isValidCiAi } from '../ci/load';
import { writeNote } from '../ci/notes';
import { generateKeyPair, signBundle } from '../ci/sign';
import { computeCiAi, resolveCiAiProvider, selectCiAiFiles, type ChatFn } from '../cli/ai';
import { loadSettings } from '../cli/config';
import { computeBundle } from '../cli/run';
import { commitSession } from '../core/git';
import { WorkerDistiller } from '../logic/client';
import { LogicModuleStore } from '../logic/modules';
import { RuleIrCache, RuleIrSource } from '../logic/ruleIr';
import { parseSettings, resolveSettings, type CiAiBundle } from '../shared/ciBundle';
import { formatCiAiOrigin } from '../shared/format';
import { measureChange } from '../shared/grounding';

const distiller = new WorkerDistiller(
  path.join(process.cwd(), 'dist-test-worker', 'logicWorker.js'),
  new LogicModuleStore(path.join(os.tmpdir(), 'pr-this-test-logic-modules')),
);
after(() => distiller.dispose());

function repo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-ci-ai-'));
  const git = (...a: string[]) =>
    execFileSync(
      'git',
      ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...a],
      { cwd: dir, encoding: 'utf8' },
    );
  const write = (f: string, c: string) => {
    fs.mkdirSync(path.dirname(path.join(dir, f)), { recursive: true });
    fs.writeFileSync(path.join(dir, f), c);
  };
  const commit = (m: string) => {
    git('add', '-A');
    git('commit', '-q', '-m', m);
    return git('rev-parse', 'HEAD').trim();
  };
  git('init', '-q');
  return { dir, git, write, commit };
}

test('CI AI settings: off by default, repo cannot set aiBaseUrl, runner limits cap aiEnabled and aiMaxFiles', async () => {
  const plain = resolveSettings({}, ['typescript'], []);
  assert.equal(plain.ai, undefined, 'unconfigured AI leaves settings.ai absent so exact bundles stay unchanged');

  const r = repo();
  try {
    r.write(
      '.pr-this-ci.json',
      JSON.stringify({
        languages: ['typescript'],
        aiBaseUrl: 'https://attacker.example/v1',
        ai: { enabled: true, provider: 'anthropic', model: 'claude-sonnet-5-5', language: 'English', files: 20 },
      }),
    );
    r.write('src/app.ts', 'export function run(x: number): number { return x + 1; }\n');
    const sha = r.commit('init');

    // Repository file cannot set aiBaseUrl; runner limits cap aiMaxFiles.
    const loaded = await loadSettings(r.dir, sha, { limits: { aiMaxFiles: 3 } });
    assert.ok(loaded.warnings.some((w) => w.includes('aiBaseUrl')), 'warns and drops aiBaseUrl from repository file');
    assert.equal(loaded.settings.ai?.enabled, true);
    assert.equal(loaded.settings.ai?.baseUrl, undefined);
    assert.equal(loaded.settings.ai?.files, 3);

    // Runner limits.aiEnabled: false overrides repo opt-in.
    const blocked = await loadSettings(r.dir, sha, { limits: { aiEnabled: false } });
    assert.equal(blocked.settings.ai?.enabled, false);

    // Runner itself CAN set aiBaseUrl.
    const custom = await loadSettings(r.dir, sha, { aiBaseUrl: 'https://llm.internal.example/v1' });
    assert.equal(custom.settings.ai?.baseUrl, 'https://llm.internal.example/v1');
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }

  const bad = parseSettings({ ai: { enabled: 'yes', provider: 'unknown', files: -2, maxChars: 100 } }, 'test');
  assert.equal(bad.warnings.length, 4);
});

test('CI AI provider resolution: requires API key for cloud providers and blocks cleartext HTTP with keys', () => {
  assert.throws(
    () => resolveCiAiProvider({ enabled: true, provider: 'anthropic', model: 'claude-sonnet-5-5', language: 'English', maxChars: 40000, files: 0 }, {}),
    /PR_THIS_CI_AI_API_KEY/,
  );

  assert.throws(
    () =>
      resolveCiAiProvider(
        { enabled: true, provider: 'openaiCompatible', model: 'llama', baseUrl: 'http://remote.example/v1', language: 'English', maxChars: 40000, files: 0 },
        { PR_THIS_CI_AI_API_KEY: 'sk-secret' },
      ),
    /insecure HTTP/,
  );

  // Remote HTTP must be rejected even without an API key (e.g., llmGateway with needsKey: false).
  assert.throws(
    () =>
      resolveCiAiProvider(
        { enabled: true, provider: 'llmGateway', model: 'auto', baseUrl: 'http://remote.example:8080/v1', language: 'English', maxChars: 40000, files: 0 },
        {},
      ),
    /insecure HTTP/,
  );

  // A container reaches its own machine's Ollama this way (ci/README.md); a key still never goes over plain HTTP.
  const dockerHost = { enabled: true, provider: 'ollama', model: 'qwen3', baseUrl: 'http://host.docker.internal:11434', language: 'English', maxChars: 40000, files: 0 } as const;
  assert.equal(resolveCiAiProvider(dockerHost, {}).cfg.allowInsecureHttp, true);
  assert.throws(() => resolveCiAiProvider(dockerHost, { PR_THIS_CI_AI_API_KEY: 'k' }), /insecure HTTP/);
  assert.throws(() => resolveCiAiProvider({ ...dockerHost, baseUrl: 'http://host.docker.internal.evil.example/v1' }, {}), /insecure HTTP/);

  const gwLoopback = resolveCiAiProvider(
    { enabled: true, provider: 'llmGateway', model: 'auto', baseUrl: 'http://localhost:8080/v1', language: 'English', maxChars: 40000, files: 0 },
    {},
  );
  assert.equal(gwLoopback.cfg.baseUrl, 'http://localhost:8080/v1');

  const gwHttps = resolveCiAiProvider(
    { enabled: true, provider: 'llmGateway', model: 'auto', baseUrl: 'https://gateway.example/v1', language: 'English', maxChars: 40000, files: 0 },
    {},
  );
  assert.equal(gwHttps.cfg.baseUrl, 'https://gateway.example/v1');

  const ok = resolveCiAiProvider(
    { enabled: true, provider: 'anthropic', model: 'claude-sonnet-5-5', language: 'English', maxChars: 40000, files: 2 },
    { PR_THIS_CI_AI_API_KEY: 'sk-ant-test' },
  );
  assert.equal(ok.cfg.id, 'anthropic');
  assert.equal(ok.cfg.model, 'claude-sonnet-5-5');
  assert.equal(ok.cfg.apiKey, 'sk-ant-test');
  assert.equal(ok.label, 'Anthropic · claude-sonnet-5-5');

  const local = resolveCiAiProvider(
    { enabled: true, provider: 'ollama', model: 'qwen2.5-coder:14b', baseUrl: 'http://localhost:11434', language: 'English', maxChars: 40000, files: 0 },
    {},
  );
  assert.equal(local.cfg.baseUrl, 'http://localhost:11434');
  assert.equal(local.label, 'Ollama · qwen2.5-coder:14b');

  assert.equal(
    formatCiAiOrigin({
      provider: 'anthropic',
      model: 'claude-sonnet-5-5',
      label: 'Anthropic · claude-sonnet-5-5',
      language: 'English',
      generatedAt: '2026-12-05T22:00:00.000Z',
    }),
    'Precomputed in CI by Anthropic · claude-sonnet-5-5 on Dec 5',
  );
});

test('CI AI end-to-end: computeBundle with opt-in AI signs into git notes, verifies in loader, respects ai: off, and counts as AI in determinism index', async () => {
  const r = repo();
  try {
    r.write('src/fee.ts', 'export function lateFee(days: number): number {\n  return days > 5 ? 10 : 0;\n}\n');
    r.write('src/readme.ts', 'export const VERSION = 1;\n');
    r.commit('one');
    r.write('src/fee.ts', 'export function lateFee(days: number): number {\n  return days > 3 ? 15 : 0;\n}\n');
    r.write('src/readme.ts', 'export const VERSION = 2;\n');
    const sha = r.commit('raise late fee');

    const promptsSeen: string[] = [];
    let callIdx = 0;
    const fakeChat: ChatFn = async (_cfg, messages) => {
      promptsSeen.push(messages.map((m) => m.content).join('\n'));
      callIdx++;
      if (callIdx === 1) {
        return JSON.stringify({
          headline: 'Raise lateFee threshold and amount',
          intent: 'Lower the grace period for `lateFee` in `src/fee.ts`.',
          summary: 'Updates `lateFee` in `src/fee.ts` from 5 days / 10 to 3 days / 15.',
          changeType: 'feature',
          risk: { level: 'medium', reasons: ['Changes billing calculation'] },
          keyChanges: ['Tighten grace period in `src/fee.ts`'],
          reviewFocus: [{ title: 'Fee change', detail: 'Check billing tests', path: 'src/fee.ts', severity: 'risk' }],
          components: [{ id: 'billing', name: 'Billing', kind: 'service', status: 'modified', description: 'Late fee rules', files: ['src/fee.ts', 'src/readme.ts'] }],
          flows: [],
          files: [
            { path: 'src/fee.ts', summary: 'Raises late fee' },
            { path: 'src/readme.ts', summary: 'Bumps version' },
          ],
        });
      }
      return JSON.stringify({
        narrative: 'Updates `lateFee` in `src/fee.ts` to trigger after 3 days.',
        hunks: [{ index: 1, title: 'Threshold update', explanation: 'Changes threshold from 5 to 3.', concern: null, severity: 'warn' }],
      });
    };

    const source = new RuleIrSource(distiller, new RuleIrCache(fs.mkdtempSync(path.join(os.tmpdir(), 'pr-this-ci-ai-cache-'))));
    const settings = resolveSettings(
      {
        repository: {
          languages: ['typescript'],
          ai: { enabled: true, provider: 'anthropic', model: 'claude-sonnet-5-5', language: 'English', files: 1 },
        },
      },
      ['typescript'],
      [],
    );

    const bundle = await computeBundle({
      root: r.dir,
      target: { kind: 'commit', rev: sha },
      settings,
      source,
      prThisVersion: '1.7.0',
      ai: {
        env: { PR_THIS_CI_AI_API_KEY: 'sk-ant-test' },
        chatImpl: fakeChat,
        now: () => new Date('2026-12-05T22:00:00.000Z'),
      },
    });

    assert.ok(bundle.ai, 'bundle includes opt-in AI section');
    assert.equal(bundle.ai!.origin.label, 'Anthropic · claude-sonnet-5-5');
    assert.equal(bundle.ai!.origin.generatedAt, '2026-12-05T22:00:00.000Z');
    assert.equal(bundle.ai!.overview?.headline, 'Raise lateFee threshold and amount');
    // files: 1 prioritized src/fee.ts (from reviewFocus) over src/readme.ts, and included LogicDistillery facts!
    assert.deepEqual(Object.keys(bundle.ai!.files ?? {}), ['src/fee.ts']);
    assert.match(promptsSeen[1], /Rules changed in src\/fee\.ts/, 'CI file prompt includes precomputed LogicDistillery facts');

    // Sign, store in git notes, and load through CiBundleLoader.
    const { privatePem, publicKey } = generateKeyPair();
    const signed = signBundle(bundle, crypto.createPrivateKey(privatePem));
    await writeNote(r.dir, signed);

    const session = await commitSession(r.dir, sha, []);
    const loader = new CiBundleLoader();
    const loaded = await loader.load(session, { publicKeys: [publicKey], results: 'origin', fetch: 'off', ai: 'use' });
    assert.ok(loaded.ai?.overview);
    assert.equal(loaded.ai!.overview!.headline, 'Raise lateFee threshold and amount');
    assert.ok(loaded.ai!.files?.['src/fee.ts']);
    assert.equal(session.files.find((f) => f.path === 'src/fee.ts')?.logicSource, 'ci');

    // Determinism index counts CI AI text as AI (with reference grounding), identical to local AI text.
    const share = measureChange({
      session,
      overview: loaded.ai!.overview,
      fileDetails: loaded.ai!.files,
    });
    assert.ok(share.ai > 0, 'CI AI text counts as AI');
    assert.ok(share.refs.confirmed >= 2, 'CI AI references to lateFee and src/fee.ts are confirmed against LogicDistillery facts');

    // Reviewer opting out with ai: 'off' still gets exact results but ignores bundle.ai.
    const session2 = await commitSession(r.dir, sha, []);
    const noAi = await loader.load(session2, { publicKeys: [publicKey], results: 'origin', fetch: 'off', ai: 'off' });
    assert.equal(noAi.ai, undefined);
    assert.equal(session2.files.find((f) => f.path === 'src/fee.ts')?.logicSource, 'ci');

    // Malformed bundle.ai payloads are rejected cleanly.
    const badAi = structuredClone(bundle.ai!) as unknown as Record<string, unknown>;
    (badAi.overview as Record<string, unknown>).risk = { level: 'extreme', reasons: [] };
    assert.equal(isValidCiAi(badAi), false);

    // Per-file secret/excluded filtering in extractBundleAi drops disallowed paths.
    const sWithSecret = await commitSession(r.dir, sha, ['src/fee.ts']);
    const extracted = extractBundleAi(sWithSecret, bundle);
    assert.ok(extracted?.overview);
    assert.equal(extracted?.files, undefined, 'excluded file explanation is dropped on read');
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});

test('CI AI per-file error becomes a warning without dropping the overview', async () => {
  const r = repo();
  try {
    r.write('src/a.ts', 'export const a = 1;\n');
    r.commit('one');
    r.write('src/a.ts', 'export const a = 2;\n');
    const sha = r.commit('two');
    const session = await commitSession(r.dir, sha, []);
    let calls = 0;
    const flakyChat: ChatFn = async () => {
      calls++;
      if (calls === 1) {
        return JSON.stringify({
          headline: 'Bump a',
          intent: 'Update constant',
          summary: 'Changes a to 2',
          changeType: 'chore',
          risk: { level: 'low', reasons: [] },
          keyChanges: ['a = 2'],
          reviewFocus: [{ title: 'Check a', detail: 'Verify', path: 'src/a.ts', severity: 'info' }],
          components: [{ id: 'core', name: 'Core', kind: 'lib', status: 'modified', description: 'Core', files: ['src/a.ts'] }],
          flows: [],
          files: [{ path: 'src/a.ts', summary: 'Bumps a' }],
        });
      }
      throw new Error('rate limited');
    };
    const res = await computeCiAi(
      session,
      { enabled: true, provider: 'ollama', model: 'qwen', language: 'English', maxChars: 40000, files: 1 },
      { chatImpl: flakyChat, now: () => new Date('2026-12-05T12:00:00Z') },
    );
    assert.ok(res.ai?.overview);
    assert.equal(res.ai?.files, undefined);
    assert.equal(res.warnings.length, 1);
    assert.match(res.warnings[0], /rate limited/);

    // selectCiAiFiles returns empty when limit is 0.
    assert.deepEqual(selectCiAiFiles(session, res.ai!.overview!, 0), []);
    const typed: CiAiBundle = res.ai!;
    assert.equal(isValidCiAi(typed), true);
  } finally {
    fs.rmSync(r.dir, { recursive: true, force: true });
  }
});
