// Worker thread that runs LogicDistillery's WebAssembly modules, so distilling a large file never blocks the extension
// host. Built on its own as dist/logicWorker.js. It does no I/O: the host hands it verified bytes.

import { parentPort } from 'worker_threads';
import type { LoadResult, WorkerRequest, WorkerResponse } from './protocol';

interface Distiller {
  info(): { abi_version: number; default_distiller_version?: string };
  distill(request: { file_path: string; source_code?: string; source_base64?: string }): Record<string, unknown>;
  query(request: Record<string, unknown>): Record<string, unknown>;
}
type LoadDistiller = (wasm: Uint8Array) => Promise<Distiller>;
interface Loader {
  loadDistiller: LoadDistiller;
  sqlDialect?: (text: string) => string | null;
}

const distillers = new Map<string, Promise<Distiller>>();
let loader: { source: string; load: Promise<Loader> } | undefined;

/** Imports the loader from its verified source, never from a file that could change after it was checked. */
function loaderFrom(source: string): Promise<Loader> {
  if (loader?.source !== source) {
    const url = `data:text/javascript;base64,${Buffer.from(source, 'utf8').toString('base64')}`;
    loader = { source, load: import(url) as Promise<Loader> };
  }
  return loader.load;
}

function distiller(language: string): Promise<Distiller> {
  const d = distillers.get(language);
  if (!d) throw new Error(`The ${language} module is not loaded.`);
  return d;
}

/** LogicDistillery answers `{status: 'error', error, detail}` instead of throwing. */
function unwrap(r: Record<string, unknown>): Record<string, unknown> {
  if (r.status === 'ok') return r;
  const detail = typeof r.detail === 'string' && r.detail ? `: ${r.detail}` : '';
  throw new Error(`${String(r.error ?? 'LogicDistillery failed')}${detail}`);
}

async function handle(req: WorkerRequest): Promise<unknown> {
  switch (req.op) {
    case 'load': {
      const load = loaderFrom(req.loader);
      const p = load.then((m) => m.loadDistiller(req.wasm));
      distillers.set(req.language, p);
      p.catch(() => distillers.get(req.language) === p && distillers.delete(req.language));
      const info = (await p).info();
      return { abiVersion: info.abi_version, distillerVersion: info.default_distiller_version ?? '' } satisfies LoadResult;
    }
    case 'sqlDialect': {
      const m = await loaderFrom(req.loader);
      if (!m.sqlDialect) throw new Error('This LogicDistillery release has no sqlDialect.');
      return m.sqlDialect(req.text);
    }
    case 'distill': {
      const input = typeof req.source === 'string' ? { source_code: req.source } : { source_base64: req.source.base64 };
      const r = unwrap((await distiller(req.language)).distill({ file_path: req.filePath, ...input }));
      if (typeof r.rule_ir_json !== 'string') throw new Error('LogicDistillery returned no RuleIR.');
      return r.rule_ir_json;
    }
    case 'changedRules': {
      const d = await distiller(req.language);
      const r = unwrap(
        d.query({
          op: 'changed_rules',
          ...(req.before !== undefined ? { before: JSON.parse(req.before) } : {}),
          ...(req.after !== undefined ? { after: JSON.parse(req.after) } : {}),
          hunks: req.hunks,
        }),
      );
      return r.result;
    }
    case 'callers': {
      const d = await distiller(req.language);
      const documents = req.documents.map((x) => relocate(JSON.parse(x.ir), x.path));
      return unwrap(d.query({ op: 'callers', documents, names: req.names })).result;
    }
    case 'calls': {
      const d = await distiller(req.language);
      const documents = req.documents.map((x) => relocate(JSON.parse(x.ir), x.path));
      return unwrap(d.query({ op: 'calls', documents, name: req.name, ...(req.filePath ? { file_path: req.filePath } : {}) })).result;
    }
    case 'commitChanges': {
      const d = await distiller(req.language);
      const files = req.files.map((f) => ({
        path: f.path,
        ...(f.old_path ? { old_path: f.old_path } : {}),
        language: f.language,
        ...(f.before !== undefined ? { before: relocate(JSON.parse(f.before), f.old_path ?? f.path) } : {}),
        ...(f.after !== undefined ? { after: relocate(JSON.parse(f.after), f.path) } : {}),
        hunks: f.hunks,
      }));
      const r = unwrap(d.query({ op: 'commit_changes', files, undescribed: req.undescribed }));
      return (r.result as { summary?: unknown } | undefined)?.summary;
    }
  }
}

/** Points every path in a RuleIR document at `path`: a cached document keeps the path its content was first seen at. */
export function relocate(doc: unknown, path: string): unknown {
  const old = (doc as { file_path?: unknown })?.file_path;
  if (typeof old !== 'string' || old === path) return doc;
  const walk = (v: unknown): unknown =>
    v === old ? path : Array.isArray(v) ? v.map(walk) : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)])) : v;
  return walk(doc);
}

const port = parentPort;
if (port) {
  port.on('message', (req: WorkerRequest) => {
    handle(req).then(
      (result) => port.postMessage({ id: req.id, ok: true, result } satisfies WorkerResponse),
      (e: unknown) => port.postMessage({ id: req.id, ok: false, error: e instanceof Error ? e.message : String(e) } satisfies WorkerResponse),
    );
  });
}
