// Files PR This downloads on first use and runs (parser grammars, LogicDistillery modules), each pinned in source to
// one URL, size and SHA-256. A file is only handed out after it matches its pin, whether downloaded or cached.

import { createHash } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';

export interface PinnedFile {
  /** File name in the release and in the cache. */
  file: string;
  url: string;
  sha256: string;
  bytes: number;
}

/**
 * An error's message with its causes: Node's `fetch` only says "fetch failed" and keeps the reason (a refused
 * connection, DNS, an untrusted proxy certificate) in `cause`.
 */
export function errorChain(e: unknown): string {
  const parts: string[] = [];
  let cur: unknown = e;
  for (let i = 0; cur && i < 4; i++) {
    const x = cur as { message?: unknown; code?: unknown; cause?: unknown };
    const message = typeof x.message === 'string' ? x.message : String(cur);
    const code = typeof x.code === 'string' && !message.includes(x.code) ? ` (${x.code})` : '';
    if (message && !parts.some((p) => p.startsWith(message))) parts.push(message + code);
    cur = x.cause;
  }
  return parts.join(': ') || 'unknown error';
}

export const sha256 = (buf: Uint8Array) => createHash('sha256').update(buf).digest('hex');

/**
 * Downloads pinned files into `dir` once and hands out their bytes. A cached file is checked against its checksum each
 * time it is loaded, so a damaged or replaced file is downloaded again instead of being run.
 */
export class PinnedStore<Id extends string> {
  private inflight = new Map<Id, Promise<Uint8Array>>();

  /**
   * @param noun what the files are, for error messages ("parser", "module").
   * @param makeError wraps each message in the caller's error class.
   */
  constructor(
    private readonly dir: string,
    private readonly sources: Readonly<Record<Id, PinnedFile>>,
    private readonly noun: string,
    private readonly makeError: (message: string) => Error,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {}

  /** Where `id` is kept once downloaded. Only read it after `load(id)` has verified it. */
  pathOf(id: Id): string {
    return path.join(this.dir, this.sources[id].file);
  }

  /** The file's bytes, downloading it if it is not cached yet. */
  load(id: Id): Promise<Uint8Array> {
    let p = this.inflight.get(id);
    if (!p) {
      p = this.loadOnce(id).finally(() => this.inflight.delete(id));
      this.inflight.set(id, p);
    }
    return p;
  }

  /** True when the file is already downloaded (it is not verified here). */
  async cached(id: Id): Promise<boolean> {
    try {
      await fs.access(this.pathOf(id));
      return true;
    } catch {
      return false;
    }
  }

  private async loadOnce(id: Id): Promise<Uint8Array> {
    const src = this.sources[id];
    const file = this.pathOf(id);
    try {
      const buf = new Uint8Array(await fs.readFile(file));
      if (sha256(buf) === src.sha256) return buf;
      await fs.rm(file, { force: true });
    } catch {
      /* not cached yet */
    }
    const buf = await this.download(src);
    await fs.mkdir(this.dir, { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await fs.writeFile(tmp, buf);
    await fs.rename(tmp, file);
    return buf;
  }

  private async download(src: PinnedFile): Promise<Uint8Array> {
    const n = this.noun;
    let res: Response;
    try {
      res = await this.fetchImpl(src.url, { signal: AbortSignal.timeout(60_000) });
    } catch (e) {
      const host = new URL(src.url).host;
      throw this.makeError(`Couldn't download the ${n} from ${host} (${errorChain(e)}). Check your network connection, proxy or firewall.`);
    }
    if (!res.ok) throw this.makeError(`Couldn't download the ${n}: the server returned ${res.status}.`);
    const declared = Number(res.headers.get('content-length'));
    if (declared && declared !== src.bytes) throw this.makeError(`The downloaded ${n} is not the expected size, so it was not used.`);
    const buf = new Uint8Array(await res.arrayBuffer());
    if (buf.length !== src.bytes || sha256(buf) !== src.sha256) {
      throw this.makeError(`The downloaded ${n} doesn't match its pinned checksum, so it was not used.`);
    }
    return buf;
  }
}
