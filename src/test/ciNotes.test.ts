import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'child_process';
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as zlib from 'zlib';
import { NOTES_REF, publishNote, readNote, readVerified, writeNote } from '../ci/notes';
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
