import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { NOTES_REF, publishNote, readNote, readVerified, writeNote, writeNotes } from '../ci/notes';
import { branchRetention, branchTips, pruneNotes, pruneRemote } from '../ci/prune';
import { generateKeyPair, keyId, readSigningKey, signBundle, verifyBundle, writeKeyFile, type SignedBundle } from '../ci/sign';
import { CI_BUNDLE_FORMAT, type CiBundle } from '../shared/ciBundle';

const tmp = (p: string) => fs.mkdtempSync(path.join(os.tmpdir(), p));
const git = (cwd: string, ...a: string[]) =>
  execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main', ...a], { cwd, encoding: 'utf8' }).trim();

function keyPair() {
  const { privatePem, publicKey } = generateKeyPair();
  return { key: crypto.createPrivateKey(privatePem), publicKey };
}

function bundle(sha: string, extra: Partial<CiBundle> = {}): CiBundle {
  return {
    format: CI_BUNDLE_FORMAT,
    prThis: '9.9.9',
    logic: { release: '0.1.12', distiller: '1.9.0', commitLogicSchema: 'commit-logic/2', modules: { loader: 'x' } },
    target: { kind: 'commit', sha, parent: '0'.repeat(40) },
    settings: { languages: ['java'], exclude: [], callers: { scope: 'repository', exclude: [], maxFiles: null }, keep: { days: 90, pullRequests: 'until-closed' } },
    files: [{ path: 'A.java', status: 'modified', logicStatus: 'ready' }],
    ...extra,
  };
}

test('CI signing: a bundle verifies against a trusted key, and nothing else does', () => {
  const ci = keyPair();
  const other = keyPair();
  const signed = signBundle(bundle('a'.repeat(40)), ci.key);
  assert.match(ci.publicKey, /^ed25519:[A-Za-z0-9+/]{43}=$/);
  assert.deepEqual(signed.signatures.map((s) => s.key), [keyId(ci.publicKey)]);

  const ok = verifyBundle(signed, [ci.publicKey]);
  assert.ok(ok.ok && ok.bundle.files[0].path === 'A.java');
  assert.ok(verifyBundle(signed, [other.publicKey, ci.publicKey]).ok, 'a list of keys: rotation keeps old bundles usable');
  assert.deepEqual(verifyBundle(signed, [other.publicKey]), { ok: false, reason: 'not signed by a trusted key' });

  const tampered: SignedBundle = { ...signed, payload: signed.payload.replace('A.java', 'B.java') };
  assert.deepEqual(verifyBundle(tampered, [ci.publicKey]), { ok: false, reason: 'not signed by a trusted key' });
  // Another key claiming the trusted key's id doesn't pass either.
  const forged = { ...signBundle(bundle('a'.repeat(40)), other.key), signatures: [{ key: keyId(ci.publicKey), sig: signBundle(bundle('a'.repeat(40)), other.key).signatures[0].sig }] };
  assert.equal(verifyBundle(forged, [ci.publicKey]).ok, false);

  assert.deepEqual(verifyBundle(signed, ['ed25519:short', 'rsa:abc']), { ok: false, reason: 'no valid trusted public key' });
  assert.deepEqual(verifyBundle({ hello: 1 }, [ci.publicKey]), { ok: false, reason: 'not a signed bundle' });
  const notABundle = signBundle({ format: 'other' } as unknown as CiBundle, ci.key);
  assert.deepEqual(verifyBundle(notABundle, [ci.publicKey]), { ok: false, reason: `signed, but not a ${CI_BUNDLE_FORMAT} bundle` });
});

test('CI signing: keygen writes a private key only its owner can read, and never overwrites one', () => {
  const file = path.join(tmp('pr-this-ci-key-'), 'ci.pem');
  const pub = writeKeyFile(file);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  const read = readSigningKey(file);
  assert.equal(read.publicKey, pub);
  assert.equal(read.warning, undefined);
  assert.throws(() => writeKeyFile(file), /EEXIST/);
  if (process.platform !== 'win32') {
    fs.chmodSync(file, 0o644);
    assert.match(readSigningKey(file).warning ?? '', /can be read by other users/);
  }
});

test('CI notes: bundles filed on a commit replace their own target and version, and keep the others', async () => {
  const dir = tmp('pr-this-ci-notes-');
  git(dir, 'init', '-q');
  fs.writeFileSync(path.join(dir, 'a'), '1');
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', 'one');
  const sha = git(dir, 'rev-parse', 'HEAD');
  const ci = keyPair();

  assert.deepEqual(await readNote(dir, sha), [], 'no note yet');
  await writeNote(dir, signBundle(bundle(sha), ci.key));
  await writeNote(dir, signBundle(bundle(sha, { prThis: '9.9.10' }), ci.key)); // same target and distiller: replaces
  await writeNote(dir, signBundle(bundle(sha, { logic: { release: '0.1.13', distiller: '1.10.0', commitLogicSchema: 'commit-logic/2', modules: {} } }), ci.key));
  const range = bundle(sha, { target: { kind: 'range', base: 'b'.repeat(40), head: sha, mergeBase: 'b'.repeat(40) } });
  await writeNote(dir, signBundle(range, ci.key));

  const { bundles, rejected } = await readVerified(dir, sha, [ci.publicKey]);
  assert.deepEqual(rejected, []);
  assert.deepEqual(
    bundles.map((b) => `${b.target.kind} ${b.logic.distiller} ${b.prThis}`),
    ['commit 1.9.0 9.9.10', 'commit 1.10.0 9.9.9', 'range 1.9.0 9.9.9'],
  );
  // Stored gzip-compressed, as is (never cleaned up by git).
  const blob = git(dir, 'notes', `--ref=${NOTES_REF}`, 'list', sha);
  const raw = execFileSync('git', ['cat-file', 'blob', blob], { cwd: dir });
  assert.equal(JSON.parse(zlib.gunzipSync(raw).toString('utf8')).format, 'pr-this-ci-note/1');

  // A key nobody trusts: every bundle rejected.
  assert.deepEqual((await readVerified(dir, sha, [keyPair().publicKey])).bundles, []);
  // A note that isn't ours is ignored, not an error.
  git(dir, 'notes', `--ref=${NOTES_REF}`, 'add', '-f', '-m', 'hello', sha);
  assert.deepEqual(await readNote(dir, sha), []);
});

test('CI notes: runners publishing at the same time all land, retrying when another pushed first', async () => {
  const remote = tmp('pr-this-ci-remote-');
  git(remote, 'init', '-q', '--bare');
  const seed = tmp('pr-this-ci-seed-');
  git(seed, 'init', '-q');
  const shas: string[] = [];
  for (const n of [1, 2, 3, 4]) {
    fs.writeFileSync(path.join(seed, 'a'), String(n));
    git(seed, 'add', '-A');
    git(seed, 'commit', '-q', '-m', `c${n}`);
    shas.push(git(seed, 'rev-parse', 'HEAD'));
  }
  git(seed, 'push', '-q', remote, 'main');
  const clones = [0, 1, 2, 3].map(() => {
    const d = tmp('pr-this-ci-clone-');
    execFileSync('git', ['clone', '-q', remote, d]);
    return d;
  });
  const ci = keyPair();
  await Promise.all(clones.map((d, i) => publishNote(d, signBundle(bundle(shas[i]), ci.key), 'origin')));

  const check = tmp('pr-this-ci-check-');
  execFileSync('git', ['clone', '-q', remote, check]);
  git(check, 'fetch', '-q', 'origin', `${NOTES_REF}:${NOTES_REF}`);
  for (const sha of shas) {
    const { bundles } = await readVerified(check, sha, [ci.publicKey]);
    assert.deepEqual(
      bundles.map((b) => (b.target.kind === 'commit' ? b.target.sha : '')),
      [sha],
    );
  }
});

const DAY = 24 * 60 * 60 * 1000;

/** A repository whose main has three old commits and a new one, and an open feature branch off the second. */
function retentionRepo() {
  const dir = tmp('pr-this-ci-prune-');
  const at = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString();
  const commit = (n: string, daysAgo: number) => {
    fs.writeFileSync(path.join(dir, 'a'), n);
    git(dir, 'add', '-A');
    execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.com', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', n], {
      cwd: dir,
      env: { ...process.env, GIT_AUTHOR_DATE: at(daysAgo), GIT_COMMITTER_DATE: at(daysAgo) },
    });
    return git(dir, 'rev-parse', 'HEAD');
  };
  git(dir, 'init', '-q');
  const m0 = commit('m0', 300);
  const m1 = commit('m1', 250);
  git(dir, 'checkout', '-q', '-b', 'feature');
  const f1 = commit('f1', 240);
  git(dir, 'checkout', '-q', 'main');
  const m2 = commit('m2', 200);
  const m3 = commit('m3', 1);
  return { dir, m0, m1, m2, m3, f1 };
}

const keep = (pullRequests: 'until-closed' | 'days') => ({ days: 90, perBranch: { branches: ['main'], count: 2 }, pullRequests });
const range = (base: string, head: string) => bundle(head, { target: { kind: 'range', base, head, mergeBase: base } });

async function fileRetentionNotes(dir: string, c: ReturnType<typeof retentionRepo>, key: crypto.KeyObject) {
  const old = new Date(Date.now() - 200 * DAY);
  const sign = (b: CiBundle) => signBundle(b, key);
  await writeNotes(dir, [sign(bundle(c.m1)), sign(bundle(c.m2)), sign(bundle(c.m3)), sign(bundle(c.f1)), sign(range(c.m0, c.f1)), sign(range(c.m0, c.m1))], NOTES_REF, old);
  await writeNotes(dir, [sign(bundle(c.m0))]); // backfilled today
}

const describe = async (dir: string, shas: Record<string, string>, publicKey: string) => {
  const out: string[] = [];
  for (const [name, sha] of Object.entries(shas)) {
    for (const b of (await readVerified(dir, sha, [publicKey])).bundles) out.push(`${name} ${b.target.kind}`);
  }
  return out;
};

test('CI prune: keeps recent, backfilled, pinned and open bundles, and rewrites the notes ref as one commit', async () => {
  const c = retentionRepo();
  const ci = keyPair();
  await fileRetentionNotes(c.dir, c, ci.key);
  const { m0, m1, m2, m3, f1 } = c;
  const all = { m0, m1, m2, m3, f1 };
  const tips = await branchTips(c.dir);
  assert.deepEqual([...tips.keys()].sort(), ['feature', 'main']);

  const retention = { keep: keep('until-closed'), now: new Date(), ...(await branchRetention(c.dir, tips, 'main', keep('until-closed'))) };
  assert.deepEqual([...retention.pinned].sort(), [m2, m3].sort(), "main's newest two");
  assert.deepEqual([...retention.open], [f1], 'only the feature branch is open');

  const before = git(c.dir, 'rev-parse', NOTES_REF);
  const dry = await pruneNotes(c.dir, retention, { dryRun: true });
  assert.deepEqual(dry, { notes: 4, kept: 4, dropped: 3 });
  assert.equal(git(c.dir, 'rev-parse', NOTES_REF), before, 'a dry run changes nothing');

  const r = await pruneNotes(c.dir, retention);
  assert.equal(r.dropped, 3);
  assert.ok(r.rewritten);
  assert.equal(git(c.dir, 'rev-list', '--count', NOTES_REF), '1', 'no history');
  assert.deepEqual(await describe(c.dir, all, ci.publicKey), [
    'm0 commit', // old commit, backfilled today
    'm2 commit', // pinned by keep.perBranch
    'm3 commit', // recent
    'f1 range', // the open pull request; the old commit bundle on f1 is gone
  ]);

  // Pruning again drops nothing and leaves the ref alone; writing after a prune still works.
  assert.equal((await pruneNotes(c.dir, retention)).rewritten, undefined);
  await writeNote(c.dir, signBundle(bundle(m1), ci.key));
  assert.deepEqual(await describe(c.dir, { m1 }, ci.publicKey), ['m1 commit']);
  // That write added history, which the next prune folds away even though m1's bundle is new.
  const folded = await pruneNotes(c.dir, retention);
  assert.equal(folded.dropped, 0);
  assert.ok(folded.rewritten);
  assert.equal(git(c.dir, 'rev-list', '--count', NOTES_REF), '1');

  // keep.pullRequests "days": the open pull request's old bundle goes too.
  const days = { ...retention, keep: keep('days') };
  await pruneNotes(c.dir, days);
  assert.deepEqual(await describe(c.dir, all, ci.publicKey), ['m0 commit', 'm1 commit', 'm2 commit', 'm3 commit']);
});

test("CI prune: a remote's notes are pruned and force-pushed only over what was fetched", async () => {
  const c = retentionRepo();
  const remote = tmp('pr-this-ci-prune-remote-');
  git(remote, 'init', '-q', '--bare');
  git(c.dir, 'remote', 'add', 'origin', remote);
  git(c.dir, 'push', '-q', 'origin', 'main', 'feature');
  const ci = keyPair();
  await fileRetentionNotes(c.dir, c, ci.key);
  git(c.dir, 'push', '-q', 'origin', NOTES_REF);
  // The prune runs in a fresh clone, as a scheduled job would.
  const job = tmp('pr-this-ci-prune-job-');
  execFileSync('git', ['clone', '-q', remote, job]);
  const tips = await branchTips(job, 'origin');
  assert.deepEqual([...tips.keys()].sort(), ['feature', 'main']);
  const retention = { keep: keep('until-closed'), now: new Date(), ...(await branchRetention(job, tips, 'main', keep('until-closed'))) };
  const r = await pruneRemote(job, retention, 'origin');
  assert.equal(r.dropped, 3);
  assert.equal(git(remote, 'rev-parse', NOTES_REF), r.rewritten);
  assert.equal(git(remote, 'rev-list', '--count', NOTES_REF), '1');
  // A runner that still has the old ref publishes over the pruned one without losing anything.
  await publishNote(c.dir, signBundle(bundle(c.m1), ci.key), 'origin');
  git(job, 'fetch', '-q', 'origin', `+${NOTES_REF}:${NOTES_REF}`);
  assert.deepEqual(await describe(job, { m0: c.m0, m1: c.m1, m2: c.m2, m3: c.m3, f1: c.f1 }, ci.publicKey), ['m0 commit', 'm1 commit', 'm2 commit', 'm3 commit', 'f1 range']);
});
