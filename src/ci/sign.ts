// Signing PR This CI bundles with ed25519 (Node's built-in crypto, no dependencies), and checking them against the
// public keys a project trusts. The signature covers the bundle's exact bytes, so no canonical JSON is needed.
// See docs/design/ci-precompute.md, "Who writes results" and "Keys".

import * as crypto from 'crypto';
import * as fs from 'fs';
import { CI_BUNDLE_FORMAT, type CiBundle } from '../shared/ciBundle';

export const SIGNED_FORMAT = 'pr-this-ci-signed/1';

/** A bundle and its signatures. `payload` is the bundle's JSON, exactly as signed. */
export interface SignedBundle {
  format: typeof SIGNED_FORMAT;
  payload: string;
  signatures: { key: string; sig: string }[];
}

/** The DER prefix of an ed25519 SubjectPublicKeyInfo; the raw 32-byte key follows it. */
const SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

/** `ed25519:<base64 of the raw 32-byte key>`: the form a project puts in `prThis.ci.publicKeys`. */
export function publicKeyString(key: crypto.KeyObject): string {
  const der = key.export({ type: 'spki', format: 'der' });
  return `ed25519:${der.subarray(SPKI_PREFIX.length).toString('base64')}`;
}

function parsePublicKey(s: string): crypto.KeyObject | undefined {
  const m = /^ed25519:([A-Za-z0-9+/]{43}=)$/.exec(s.trim());
  if (!m) return undefined;
  const raw = Buffer.from(m[1], 'base64');
  if (raw.length !== 32) return undefined;
  try {
    return crypto.createPublicKey({ key: Buffer.concat([SPKI_PREFIX, raw]), format: 'der', type: 'spki' });
  } catch {
    return undefined;
  }
}

/** A short id for a public key, so a reader tries the right one: the first 16 hex digits of its SHA-256. */
export function keyId(publicKey: string): string {
  return crypto.createHash('sha256').update(publicKey.trim()).digest('hex').slice(0, 16);
}

/** A new key pair. The private key is PKCS#8 PEM, for a CI secret or a `0600` file. */
export function generateKeyPair(): { privatePem: string; publicKey: string } {
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519');
  return { privatePem: privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(), publicKey: publicKeyString(publicKey) };
}

/** Writes a new private key, readable only by its owner; never overwrites a file. Returns the public key. */
export function writeKeyFile(file: string): string {
  const { privatePem, publicKey } = generateKeyPair();
  fs.writeFileSync(file, privatePem, { mode: 0o600, flag: 'wx' });
  return publicKey;
}

/**
 * Reads a private key from a PEM file, or from the PR_THIS_CI_SIGNING_KEY environment variable's PEM text (a CI
 * secret). Returns a warning when the file can be read by others.
 */
export function readSigningKey(file?: string): { key: crypto.KeyObject; publicKey: string; warning?: string } {
  let pem: string;
  let warning: string | undefined;
  if (file) {
    pem = fs.readFileSync(file, 'utf8');
    if (process.platform !== 'win32' && (fs.statSync(file).mode & 0o077) !== 0) {
      warning = `${file} can be read by other users; make it readable only by the runner's user (chmod 600)`;
    }
  } else if (process.env.PR_THIS_CI_SIGNING_KEY) {
    pem = process.env.PR_THIS_CI_SIGNING_KEY;
  } else {
    throw new Error('No signing key: give --sign FILE, signingKey in the runner config, or PR_THIS_CI_SIGNING_KEY.');
  }
  const key = crypto.createPrivateKey(pem);
  if (key.asymmetricKeyType !== 'ed25519') throw new Error('The signing key must be an ed25519 key (pr-this-ci keygen makes one).');
  return { key, publicKey: publicKeyString(crypto.createPublicKey(key)), warning };
}

/** Signs a bundle's JSON. */
export function signBundle(bundle: CiBundle, key: crypto.KeyObject): SignedBundle {
  const payload = JSON.stringify(bundle);
  const publicKey = publicKeyString(crypto.createPublicKey(key));
  const sig = crypto.sign(null, Buffer.from(payload, 'utf8'), key).toString('base64');
  return { format: SIGNED_FORMAT, payload, signatures: [{ key: keyId(publicKey), sig }] };
}

export type VerifyResult = { ok: true; bundle: CiBundle; key: string } | { ok: false; reason: string };

/**
 * Checks a signed bundle against the trusted public keys, then that its payload is a bundle of the known format. The
 * signed bytes come from CI, but CI read untrusted input; callers still treat the bundle as data.
 */
export function verifyBundle(signed: unknown, trusted: readonly string[]): VerifyResult {
  const s = signed as Partial<SignedBundle> | null;
  if (!s || s.format !== SIGNED_FORMAT || typeof s.payload !== 'string' || !Array.isArray(s.signatures)) return { ok: false, reason: 'not a signed bundle' };
  const keys = trusted.map((k) => ({ text: k.trim(), id: keyId(k), key: parsePublicKey(k) })).filter((k) => k.key);
  if (!keys.length) return { ok: false, reason: 'no valid trusted public key' };
  const data = Buffer.from(s.payload, 'utf8');
  for (const sig of s.signatures) {
    if (!sig || typeof sig.key !== 'string' || typeof sig.sig !== 'string') continue;
    for (const k of keys.filter((x) => x.id === sig.key)) {
      let good: boolean;
      try {
        good = crypto.verify(null, data, k.key!, Buffer.from(sig.sig, 'base64'));
      } catch {
        good = false;
      }
      if (!good) continue;
      let bundle: CiBundle;
      try {
        bundle = JSON.parse(s.payload) as CiBundle;
      } catch {
        return { ok: false, reason: 'signed, but not JSON' };
      }
      if (bundle?.format !== CI_BUNDLE_FORMAT || !Array.isArray(bundle.files) || !bundle.target) return { ok: false, reason: `signed, but not a ${CI_BUNDLE_FORMAT} bundle` };
      return { ok: true, bundle, key: k.text };
    }
  }
  return { ok: false, reason: 'not signed by a trusted key' };
}
