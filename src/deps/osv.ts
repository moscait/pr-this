// The vulnerability lookup on OSV.dev (docs/design/dependency-vulnerabilities.md, step 2). Only called once the user
// has turned the check on, and only with the packages that check allows: this module never decides what may be sent.
// Requests carry `{ecosystem, name, version}` and nothing else, and go only to OSV_API.

import { promises as fs } from 'fs';
import * as path from 'path';
import { depKey, VULN_ID, type Advisory, type Ecosystem, type Severity } from '../shared/deps';
import { pypiName } from './parse';

export const OSV_API = 'https://api.osv.dev';
const BATCH = 1000;
const TTL_MS = 24 * 60 * 60 * 1000;
const TIMEOUT_MS = 20_000;
const MAX_BATCH_BYTES = 8 * 1024 * 1024;
const MAX_VULN_BYTES = 1024 * 1024;
/** Advisory details read per check; any beyond are listed by id only. */
const MAX_DETAILS = 200;
const CONCURRENCY = 4;
const MAX_CACHED_QUERIES = 20_000;
const MAX_CACHED_VULNS = 5_000;

export interface OsvQuery {
  ecosystem: Ecosystem;
  name: string;
  version: string;
}

interface CachedVuln {
  at: number;
  aliases: string[];
  summary: string;
  severity: Severity;
  /** Fixed versions per affected package, keyed `ecosystem\0name` (names as `samePackage` compares them). */
  fixed: Record<string, string[]>;
}

interface CacheFile {
  version: 1;
  queries: Record<string, { at: number; ids: string[] }>;
  vulns: Record<string, CachedVuln>;
}

export class OsvError extends Error {}

/** Advisories for each package sent, keyed by `depKey`. A package with no known advisory maps to `[]`. */
export type OsvResults = Map<string, Advisory[]>;

export class OsvClient {
  private cache?: CacheFile;
  private loaded?: Promise<void>;

  constructor(
    private readonly opts: {
      /** Where results are kept between sessions; undefined keeps them in memory only. */
      cacheFile?: string;
      fetch?: typeof fetch;
      now?: () => number;
    } = {},
  ) {}

  private get fetch(): typeof fetch {
    return this.opts.fetch ?? fetch;
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  private load(): Promise<void> {
    this.loaded ??= (async () => {
      this.cache = { version: 1, queries: {}, vulns: {} };
      if (!this.opts.cacheFile) return;
      try {
        const raw = JSON.parse(await fs.readFile(this.opts.cacheFile, 'utf8')) as Partial<CacheFile>;
        if (raw.version === 1 && raw.queries && raw.vulns) this.cache = { version: 1, queries: raw.queries, vulns: raw.vulns };
      } catch {
        /* first run, or a damaged file: start empty */
      }
    })();
    return this.loaded;
  }

  private async save(): Promise<void> {
    if (!this.opts.cacheFile || !this.cache) return;
    const trim = <T extends { at: number }>(rec: Record<string, T>, max: number) => {
      const entries = Object.entries(rec);
      if (entries.length <= max) return rec;
      return Object.fromEntries(entries.sort((a, b) => b[1].at - a[1].at).slice(0, max));
    };
    this.cache.queries = trim(this.cache.queries, MAX_CACHED_QUERIES);
    this.cache.vulns = trim(this.cache.vulns, MAX_CACHED_VULNS);
    try {
      await fs.mkdir(path.dirname(this.opts.cacheFile), { recursive: true });
      const tmp = `${this.opts.cacheFile}.${process.pid}.tmp`;
      await fs.writeFile(tmp, JSON.stringify(this.cache));
      await fs.rename(tmp, this.opts.cacheFile);
    } catch {
      /* the cache is best-effort */
    }
  }

  /** Forgets every result, in memory and on disk: turning the check off keeps nothing about earlier lookups. */
  async clear(): Promise<void> {
    this.cache = { version: 1, queries: {}, vulns: {} };
    this.loaded = Promise.resolve();
    if (this.opts.cacheFile) await fs.rm(this.opts.cacheFile, { force: true }).catch(() => undefined);
  }

  /** Looks up `queries` (answering from the cache where it can) and returns their advisories. */
  async check(queries: readonly OsvQuery[], signal?: AbortSignal): Promise<OsvResults> {
    await this.load();
    const cache = this.cache!;
    const now = this.now();
    const unique = new Map<string, OsvQuery>();
    for (const q of queries) unique.set(depKey(q.ecosystem, q.name, q.version), q);
    const missing = [...unique.entries()].filter(([k]) => !(cache.queries[k] && now - cache.queries[k].at < TTL_MS));
    for (let i = 0; i < missing.length; i += BATCH) {
      const chunk = missing.slice(i, i + BATCH);
      const ids = await this.queryBatch(chunk.map(([, q]) => q), signal);
      chunk.forEach(([k], j) => (cache.queries[k] = { at: now, ids: ids[j] }));
    }
    const wanted = new Set<string>();
    for (const k of unique.keys()) for (const id of cache.queries[k].ids) wanted.add(id);
    const toFetch = [...wanted].filter((id) => !(cache.vulns[id] && now - cache.vulns[id].at < TTL_MS)).slice(0, MAX_DETAILS);
    await mapLimit(toFetch, CONCURRENCY, async (id) => {
      try {
        const v = await this.vuln(id, signal);
        if (v) cache.vulns[id] = { ...v, at: now };
      } catch (e) {
        if (signal?.aborted) throw e;
        /* the advisory is still listed, by id and with unknown severity */
      }
    });
    if (missing.length || toFetch.length) await this.save();

    const out: OsvResults = new Map();
    for (const [k, q] of unique) {
      out.set(
        k,
        cache.queries[k].ids.map((id): Advisory => {
          const v = cache.vulns[id];
          return {
            id,
            aliases: v?.aliases ?? [],
            severity: v?.severity ?? 'unknown',
            summary: v?.summary ?? '',
            fixed: v ? (Object.entries(v.fixed).find(([pk]) => pk === packageKey(q.ecosystem, q.name))?.[1] ?? []) : [],
          };
        }),
      );
    }
    return out;
  }

  private async request(url: string, init: RequestInit, maxBytes: number, signal?: AbortSignal): Promise<unknown> {
    const timeout = AbortSignal.timeout(TIMEOUT_MS);
    let res: Response;
    try {
      res = await this.fetch(url, { ...init, signal: signal ? AbortSignal.any([signal, timeout]) : timeout, redirect: 'error' });
    } catch (e) {
      if (signal?.aborted) throw e;
      throw new OsvError("Couldn't reach OSV.dev");
    }
    if (res.status === 404) return undefined;
    if (!res.ok) throw new OsvError(`OSV.dev answered ${res.status}`);
    const text = await readCapped(res, maxBytes);
    if (text === undefined) throw new OsvError('OSV.dev sent more than expected');
    try {
      return JSON.parse(text);
    } catch {
      throw new OsvError('OSV.dev sent something that is not JSON');
    }
  }

  private async queryBatch(queries: OsvQuery[], signal?: AbortSignal): Promise<string[][]> {
    // Exactly OSV's query shape: no file names, repository, commit or anything else.
    const body = JSON.stringify({ queries: queries.map((q) => ({ package: { ecosystem: q.ecosystem, name: q.name }, version: q.version })) });
    const raw = await this.request(`${OSV_API}/v1/querybatch`, { method: 'POST', headers: { 'content-type': 'application/json' }, body }, MAX_BATCH_BYTES, signal);
    const results = (raw as { results?: unknown })?.results;
    if (!Array.isArray(results) || results.length !== queries.length) throw new OsvError('OSV.dev sent an unexpected answer');
    return results.map((r) => {
      const vulns = (r as { vulns?: unknown })?.vulns;
      if (!Array.isArray(vulns)) return [];
      return [...new Set(vulns.map((v) => (v as { id?: unknown })?.id).filter((id): id is string => typeof id === 'string' && VULN_ID.test(id)))];
    });
  }

  private async vuln(id: string, signal?: AbortSignal): Promise<Omit<CachedVuln, 'at'> | undefined> {
    const raw = await this.request(`${OSV_API}/v1/vulns/${encodeURIComponent(id)}`, { method: 'GET' }, MAX_VULN_BYTES, signal);
    return raw && typeof raw === 'object' ? readVuln(raw as Record<string, unknown>) : undefined;
  }
}

/** How two affected-package names compare: PyPI by normalized name, NuGet ignoring case, the rest exactly. */
function packageKey(ecosystem: string, name: string): string {
  const n = ecosystem === 'PyPI' ? pypiName(name) : ecosystem === 'NuGet' ? name.toLowerCase() : name;
  return `${ecosystem}\u0000${n}`;
}

const clean = (s: string, max: number) =>
  s
    // Control and bidi characters in advisory text from the network: stripped on purpose.
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, max);

/** The parts of an OSV record PR This shows, validated. */
export function readVuln(v: Record<string, unknown>): Omit<CachedVuln, 'at'> {
  const aliases = (Array.isArray(v.aliases) ? v.aliases : []).filter((a): a is string => typeof a === 'string' && VULN_ID.test(a)).slice(0, 6);
  const summarySrc = typeof v.summary === 'string' && v.summary.trim() ? v.summary : typeof v.details === 'string' ? v.details.split(/\n/)[0] : '';
  const fixed: Record<string, string[]> = {};
  const severities: Severity[] = [];
  for (const a of Array.isArray(v.affected) ? v.affected : []) {
    const pkg = (a as { package?: { ecosystem?: unknown; name?: unknown } })?.package;
    if (typeof pkg?.ecosystem !== 'string' || typeof pkg.name !== 'string') continue;
    const versions = new Set<string>();
    for (const r of Array.isArray((a as { ranges?: unknown }).ranges) ? ((a as { ranges: unknown[] }).ranges) : []) {
      for (const e of Array.isArray((r as { events?: unknown })?.events) ? (r as { events: unknown[] }).events : []) {
        const f = (e as { fixed?: unknown })?.fixed;
        if (typeof f === 'string' && f.length <= 64 && /^[0-9A-Za-z.+_~:-]+$/.test(f)) versions.add(f);
      }
    }
    const key = packageKey(pkg.ecosystem.replace(/:.*$/, ''), pkg.name);
    fixed[key] = [...new Set([...(fixed[key] ?? []), ...versions])].slice(0, 5);
    const eco = (a as { ecosystem_specific?: { severity?: unknown }; database_specific?: { severity?: unknown } }) ?? {};
    const s = ratingWord(eco.ecosystem_specific?.severity) ?? ratingWord(eco.database_specific?.severity);
    if (s) severities.push(s);
  }
  const dbSeverity = ratingWord((v.database_specific as { severity?: unknown } | undefined)?.severity);
  let cvss: Severity | undefined;
  for (const s of Array.isArray(v.severity) ? v.severity : []) {
    const score = (s as { type?: unknown; score?: unknown })?.score;
    if (typeof score === 'string' && /^CVSS:3\.[01]\//.test(score)) {
      const n = cvss3BaseScore(score);
      if (n !== undefined) cvss = scoreRating(n);
    }
  }
  return { aliases, summary: clean(summarySrc, 240), severity: dbSeverity ?? cvss ?? severities[0] ?? 'unknown', fixed };
}

function ratingWord(v: unknown): Severity | undefined {
  if (typeof v !== 'string') return undefined;
  switch (v.toUpperCase()) {
    case 'CRITICAL':
      return 'critical';
    case 'HIGH':
      return 'high';
    case 'MODERATE':
    case 'MEDIUM':
      return 'medium';
    case 'LOW':
      return 'low';
  }
  return undefined;
}

export function scoreRating(n: number): Severity {
  if (n >= 9) return 'critical';
  if (n >= 7) return 'high';
  if (n >= 4) return 'medium';
  if (n > 0) return 'low';
  return 'unknown';
}

/** The CVSS 3.0/3.1 base score of a vector, or undefined when it isn't a complete base vector. */
export function cvss3BaseScore(vector: string): number | undefined {
  const m: Record<string, string> = {};
  for (const part of vector.split('/').slice(1)) {
    const [k, val] = part.split(':');
    if (k && val) m[k] = val;
  }
  const AV = { N: 0.85, A: 0.62, L: 0.55, P: 0.2 }[m.AV];
  const AC = { L: 0.77, H: 0.44 }[m.AC];
  const UI = { N: 0.85, R: 0.62 }[m.UI];
  const scope = m.S;
  const cia = (x: string) => ({ H: 0.56, L: 0.22, N: 0 })[x];
  const C = cia(m.C);
  const I = cia(m.I);
  const A = cia(m.A);
  const changed = scope === 'C';
  const PR = { N: 0.85, L: changed ? 0.68 : 0.62, H: changed ? 0.5 : 0.27 }[m.PR];
  if ([AV, AC, UI, C, I, A, PR].some((x) => x === undefined) || (scope !== 'U' && scope !== 'C')) return undefined;
  const iss = 1 - (1 - C!) * (1 - I!) * (1 - A!);
  const impact = changed ? 7.52 * (iss - 0.029) - 3.25 * Math.pow(iss - 0.02, 15) : 6.42 * iss;
  const exploitability = 8.22 * AV! * AC! * PR! * UI!;
  if (impact <= 0) return 0;
  return roundUp(Math.min((changed ? 1.08 : 1) * (impact + exploitability), 10));
}

/** CVSS 3.1's Roundup: the smallest number with one decimal that is at least `x`, free of floating-point error. */
function roundUp(x: number): number {
  const i = Math.round(x * 100000);
  return i % 10000 === 0 ? i / 100000 : (Math.floor(i / 10000) + 1) / 10;
}

async function readCapped(res: Response, max: number): Promise<string | undefined> {
  if (!res.body) {
    const t = await res.text();
    return Buffer.byteLength(t) > max ? undefined : t;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return undefined;
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function mapLimit<T>(items: T[], limit: number, fn: (item: T) => Promise<void>): Promise<void> {
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) await fn(items[next++]);
    }),
  );
}
