// Computes a bundle of exact results for a commit or a range: the same pipeline the Change Lens runs (LogicDistillery's
// logic changes with callers, and code metrics), without VS Code. See docs/design/ci-precompute.md.

import { commitSession, git, rangeSession } from '../core/git';
import { LOGIC_FILES, LOGIC_RELEASE, DISTILLER_VERSION, COMMIT_LOGIC_SCHEMA } from '../logic/modules';
import { SessionLogic, type RuleIrSource } from '../logic/session';
import { SessionMetrics } from '../metrics/session';
import { CI_BUNDLE_FORMAT, fileResult, type CiAiBundle, type CiBundle, type CiTarget, type ResolvedSettings } from '../shared/ciBundle';
import { isModuleFailureNote } from '../shared/logic';
import type { ChangeSession } from '../shared/types';
import { computeCiAi, type ChatFn } from './ai';

export type RunTarget = { kind: 'commit'; rev: string } | { kind: 'range'; base: string; head: string };

export interface RunOptions {
  root: string;
  target: RunTarget;
  settings: ResolvedSettings;
  source: RuleIrSource;
  prThisVersion: string;
  signal?: AbortSignal;
  /** Optional hooks for opt-in CI AI precomputation (step 6). */
  ai?: {
    env?: Record<string, string | undefined>;
    chatImpl?: ChatFn;
    now?: () => Date;
    onWarning?: (w: string) => void;
  };
}

const noop = () => undefined;

/** A LogicDistillery module couldn't be downloaded, verified or loaded on this machine, so no bundle is made. */
export class ModuleFailureError extends Error {}

/** A hint for a download behind a proxy, which Node's `fetch` ignores unless told to use it. */
export function proxyHint(env: Record<string, string | undefined> = process.env): string {
  const proxy = env.HTTPS_PROXY ?? env.https_proxy ?? env.HTTP_PROXY ?? env.http_proxy;
  if (proxy && !env.NODE_USE_ENV_PROXY) return ' A proxy is set, but Node only uses it with NODE_USE_ENV_PROXY=1.';
  if (!proxy) return ' Behind a proxy, set HTTPS_PROXY and NODE_USE_ENV_PROXY=1 (and NODE_EXTRA_CA_CERTS for a TLS-inspecting proxy).';
  return '';
}

/** Builds the change and computes its exact results; static analysis (VS Code's language servers) and AI are left out. */
export async function computeBundle(opts: RunOptions): Promise<CiBundle> {
  const { settings } = opts;
  const session: ChangeSession =
    opts.target.kind === 'commit'
      ? await commitSession(opts.root, opts.target.rev, settings.exclude)
      : await rangeSession(opts.root, opts.target.base, opts.target.head, settings.exclude);
  const enabled = new Set(settings.languages);
  await new SessionLogic(opts.source).distill(session, {
    enabled,
    callers: {
      exclude: [...settings.exclude, ...settings.callers.exclude],
      maxFiles: settings.callers.maxFiles ?? Number.POSITIVE_INFINITY,
    },
    onChange: noop,
    signal: opts.signal,
  });
  await new SessionMetrics(opts.source).measure(session, { enabled, onChange: noop, signal: opts.signal });
  // A module that couldn't be downloaded or loaded is this machine's problem, not the commit's: filing "unavailable"
  // would stop every reviewer from computing the facts locally, and reruns would skip the commit. Fail instead.
  const broken = session.files.find(
    (f) => (f.logicStatus === 'unavailable' && isModuleFailureNote(f.logicNote)) || (f.metricsStatus === 'unavailable' && isModuleFailureNote(f.metricsNote)),
  );
  if (broken) {
    const note = broken.logicStatus === 'unavailable' && isModuleFailureNote(broken.logicNote) ? broken.logicNote : broken.metricsNote;
    throw new ModuleFailureError(`${note?.replace(/\.$/, '')}; no bundle was made.${proxyHint()}`);
  }

  let ai: CiAiBundle | undefined;
  if (settings.ai?.enabled) {
    const computed = await computeCiAi(session, settings.ai, {
      env: opts.ai?.env,
      chatImpl: opts.ai?.chatImpl,
      now: opts.ai?.now,
      signal: opts.signal,
    });
    for (const w of computed.warnings) opts.ai?.onWarning?.(w);
    ai = computed.ai;
  }

  const target: CiTarget =
    opts.target.kind === 'commit'
      ? { kind: 'commit', sha: session.rightRef!, parent: session.leftRef }
      : { kind: 'range', base: await resolve(opts.root, opts.target.base), head: session.rightRef!, mergeBase: session.leftRef };
  const modules: Record<string, string> = { loader: LOGIC_FILES.loader.sha256 };
  for (const l of settings.languages) modules[l] = LOGIC_FILES[l].sha256;
  return {
    format: CI_BUNDLE_FORMAT,
    prThis: opts.prThisVersion,
    logic: { release: LOGIC_RELEASE, distiller: DISTILLER_VERSION, commitLogicSchema: COMMIT_LOGIC_SCHEMA, modules },
    target,
    settings,
    files: session.files.map(fileResult),
    ...(ai ? { ai } : {}),
  };
}

const resolve = async (root: string, rev: string) => (await git(root, ['rev-parse', '--verify', `${rev}^{commit}`])).trim();
