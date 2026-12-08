// Reads and verifies signed PR This CI bundles from git notes (refs/notes/pr-this) and applies them to a
// ChangeSession. Runs without VS Code so it can be unit-tested directly and shared with any host.
// See docs/design/ci-precompute.md, "In the extension".

import { isSecretPath } from '../core/diff';
import { DISTILLER_VERSION } from '../logic/modules';
import { logicEligible } from '../logic/session';
import type { CiAiBundle, CiBundle, CiFileResult } from '../shared/ciBundle';
import { isLogicLanguage, isModuleFailureNote } from '../shared/logic';
import type {
  ArchComponent,
  ArchFlow,
  CellFormulaLink,
  ChangeSession,
  ChangedField,
  ChangedRule,
  CiAiOrigin,
  CiOrigin,
  DiffFile,
  FileDetail,
  FileLogic,
  FileMetrics,
  FileMetricsResult,
  FunctionMetrics,
  HunkNote,
  HunkSpan,
  LineSpan,
  LogicLanguage,
  Overview,
  ReviewFocus,
  RuleCaller,
  RuleCallers,
} from '../shared/types';
import { fetchNotes, NOTES_REF, readVerified } from './notes';

/** How long a fetched notes ref is considered fresh before fetching again. */
export const DEFAULT_FETCH_TTL_MS = 5 * 60_000;

export interface CiReaderConfig {
  /** Trusted ed25519 public keys (`ed25519:<base64>`). Empty disables CI bundle reading. */
  publicKeys: readonly string[];
  /** Git remote name or repository URL holding `refs/notes/pr-this` (default `origin`). */
  results: string;
  /** Whether to fetch `refs/notes/pr-this` automatically when older than `fetchTtlMs`. */
  fetch: 'auto' | 'off';
  /** Whether to use opt-in AI results inside verified CI bundles (default `'use'`). */
  ai?: 'use' | 'off';
}

export interface LoadBundleResult {
  bundle?: CiBundle;
  appliedLogic: DiffFile[];
  appliedMetrics: DiffFile[];
  /** Verified, validated opt-in CI AI results filtered to non-secret/non-excluded files in the session. */
  ai?: CiAiBundle;
  rejected: string[];
  fetched: boolean;
}

/** Rejects remote names/URLs that could be interpreted as git flags or contain control characters. */
export function safeRemote(raw: string): string | undefined {
  const s = raw.trim() || 'origin';
  if (s.startsWith('-')) return undefined;
  for (let i = 0; i < s.length; i++) {
    const code = s.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return undefined;
  }
  return s;
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isNum = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const isStr = (v: unknown): v is string => typeof v === 'string';

const isSpan = (v: unknown): v is LineSpan => isObj(v) && isNum(v.start) && isNum(v.end);
const isHunkSpan = (v: unknown): v is HunkSpan =>
  isObj(v) && isNum(v.oldStart) && isNum(v.oldLines) && isNum(v.newStart) && isNum(v.newLines);

const CHANGE_KINDS = new Set(['added', 'removed', 'modified', 'reformatted']);

function isRuleCaller(v: unknown): v is RuleCaller {
  if (!isObj(v)) return false;
  if (!isStr(v.name) || !isStr(v.path) || !isNum(v.line)) return false;
  if (v.via !== undefined && !isStr(v.via)) return false;
  if (v.reason !== undefined && !isStr(v.reason)) return false;
  if (v.access !== undefined && v.access !== 'read' && v.access !== 'write') return false;
  return true;
}

function isRuleCallers(v: unknown): v is RuleCallers {
  if (!isObj(v)) return false;
  if (v.side !== 'before' && v.side !== 'after') return false;
  if (!Array.isArray(v.callers) || !v.callers.every(isRuleCaller)) return false;
  if (v.unresolved !== undefined && (!Array.isArray(v.unresolved) || !v.unresolved.every(isRuleCaller))) return false;
  if (!isNum(v.searched) || !isNum(v.mentioned)) return false;
  if (v.related !== undefined && !isNum(v.related)) return false;
  if (v.target !== undefined && !isStr(v.target)) return false;
  return true;
}

function isCellFormulaLink(v: unknown): v is CellFormulaLink {
  if (!isObj(v)) return false;
  if (!isStr(v.workbook) || !isStr(v.formula) || !isStr(v.cell)) return false;
  if (v.access !== 'read' && v.access !== 'write') return false;
  if (!isNum(v.line)) return false;
  if (v.summary !== undefined && !isStr(v.summary)) return false;
  return true;
}

function isChangedRule(v: unknown): v is ChangedRule {
  if (!isObj(v)) return false;
  if (!isStr(v.name) || !isStr(v.change) || !CHANGE_KINDS.has(v.change)) return false;
  if (v.key !== undefined && !isStr(v.key)) return false;
  if (v.before !== undefined && !isSpan(v.before)) return false;
  if (v.after !== undefined && !isSpan(v.after)) return false;
  if (v.beforePseudocode !== undefined && !isStr(v.beforePseudocode)) return false;
  if (v.afterPseudocode !== undefined && !isStr(v.afterPseudocode)) return false;
  if (v.callers !== undefined && !isRuleCallers(v.callers)) return false;
  if (v.sheetRefs !== undefined && (!Array.isArray(v.sheetRefs) || !v.sheetRefs.every(isCellFormulaLink))) return false;
  if (v.beforeCells !== undefined && !isStr(v.beforeCells)) return false;
  if (v.afterCells !== undefined && !isStr(v.afterCells)) return false;
  return true;
}

function isChangedField(v: unknown): v is ChangedField {
  if (!isObj(v)) return false;
  if (!isStr(v.name) || !isStr(v.change) || !CHANGE_KINDS.has(v.change)) return false;
  if (v.before !== undefined && !isSpan(v.before)) return false;
  if (v.after !== undefined && !isSpan(v.after)) return false;
  if (v.beforeDeclaration !== undefined && !isStr(v.beforeDeclaration)) return false;
  if (v.afterDeclaration !== undefined && !isStr(v.afterDeclaration)) return false;
  return true;
}

/** Validates a bundle's `FileLogic` payload so malformed data is dropped rather than trusted. */
export function isValidFileLogic(v: unknown): v is FileLogic {
  if (!isObj(v)) return false;
  if (!isLogicLanguage(v.language) || !isStr(v.distiller)) return false;
  if (!Array.isArray(v.rules) || !v.rules.every(isChangedRule)) return false;
  if (!Array.isArray(v.fields) || !v.fields.every(isChangedField)) return false;
  if (!Array.isArray(v.outsideRules) || !v.outsideRules.every(isHunkSpan)) return false;
  if (v.dataChanged !== undefined && typeof v.dataChanged !== 'boolean') return false;
  return true;
}

function isFunctionMetrics(v: unknown): v is FunctionMetrics {
  return isObj(v) && isStr(v.name) && isNum(v.line) && isNum(v.lines) && isNum(v.complexity) && isNum(v.nesting) && isNum(v.params);
}

function isFileMetrics(v: unknown): v is FileMetrics {
  return (
    isObj(v) &&
    isNum(v.lines) &&
    isNum(v.code) &&
    isNum(v.comments) &&
    isNum(v.complexity) &&
    typeof v.syntaxErrors === 'boolean' &&
    Array.isArray(v.functions) &&
    v.functions.every(isFunctionMetrics)
  );
}

/** Validates a bundle's `FileMetricsResult` payload. */
export function isValidFileMetrics(v: unknown): v is FileMetricsResult {
  if (!isObj(v) || !isLogicLanguage(v.language)) return false;
  if (v.before !== undefined && !isFileMetrics(v.before)) return false;
  if (v.after !== undefined && !isFileMetrics(v.after)) return false;
  return true;
}

const RISK_LEVELS = new Set(['low', 'medium', 'high']);
const SEVERITIES = new Set(['info', 'warn', 'risk']);
const COMP_STATUSES = new Set(['added', 'modified', 'removed', 'context']);

function isCiAiOrigin(v: unknown): v is CiAiOrigin {
  return (
    isObj(v) &&
    isStr(v.provider) &&
    !!v.provider &&
    isStr(v.model) &&
    !!v.model &&
    isStr(v.label) &&
    !!v.label &&
    isStr(v.language) &&
    !!v.language &&
    isStr(v.generatedAt) &&
    !!v.generatedAt
  );
}

function isReviewFocus(v: unknown): v is ReviewFocus {
  return (
    isObj(v) &&
    isStr(v.title) &&
    isStr(v.detail) &&
    (v.path === undefined || isStr(v.path)) &&
    isStr(v.severity) &&
    SEVERITIES.has(v.severity)
  );
}

function isArchComponent(v: unknown): v is ArchComponent {
  return (
    isObj(v) &&
    isStr(v.id) &&
    isStr(v.name) &&
    isStr(v.kind) &&
    isStr(v.status) &&
    COMP_STATUSES.has(v.status) &&
    isStr(v.description) &&
    Array.isArray(v.files) &&
    v.files.every(isStr)
  );
}

function isArchFlow(v: unknown): v is ArchFlow {
  return isObj(v) && isStr(v.from) && isStr(v.to) && isStr(v.label) && isNum(v.order);
}

function isValidOverview(v: unknown): v is Overview {
  if (!isObj(v)) return false;
  if (!isStr(v.headline) || !isStr(v.intent) || !isStr(v.summary) || !isStr(v.changeType)) return false;
  if (!isObj(v.risk) || !isStr(v.risk.level) || !RISK_LEVELS.has(v.risk.level) || !Array.isArray(v.risk.reasons) || !v.risk.reasons.every(isStr)) return false;
  if (!Array.isArray(v.keyChanges) || !v.keyChanges.every(isStr)) return false;
  if (!Array.isArray(v.reviewFocus) || !v.reviewFocus.every(isReviewFocus)) return false;
  if (!Array.isArray(v.components) || !v.components.every(isArchComponent)) return false;
  if (!Array.isArray(v.flows) || !v.flows.every(isArchFlow)) return false;
  if (
    !Array.isArray(v.files) ||
    !v.files.every((x) => isObj(x) && isStr(x.path) && isStr(x.summary) && (x.component === undefined || isStr(x.component)))
  ) {
    return false;
  }
  return true;
}

function isHunkNote(v: unknown): v is HunkNote {
  return (
    isObj(v) &&
    isNum(v.index) &&
    isStr(v.title) &&
    isStr(v.explanation) &&
    (v.concern === undefined || isStr(v.concern)) &&
    isStr(v.severity) &&
    SEVERITIES.has(v.severity)
  );
}

function isValidFileDetail(v: unknown): v is FileDetail {
  return isObj(v) && isStr(v.path) && isStr(v.narrative) && Array.isArray(v.hunks) && v.hunks.every(isHunkNote);
}

/** Validates an optional `ai` section inside a signed CI bundle, rejecting malformed shapes. */
export function isValidCiAi(v: unknown): v is CiAiBundle {
  if (!isObj(v) || !isCiAiOrigin(v.origin)) return false;
  if (v.overview !== undefined && !isValidOverview(v.overview)) return false;
  if (v.files !== undefined) {
    if (!isObj(v.files)) return false;
    for (const [k, d] of Object.entries(v.files)) {
      if (!isValidFileDetail(d) || d.path !== k) return false;
    }
  }
  return v.overview !== undefined || (v.files !== undefined && Object.keys(v.files).length > 0);
}

/** Extracts validated CI AI results for `session`, dropping any file explanations for excluded or secret paths. */
export function extractBundleAi(session: ChangeSession, bundle: CiBundle): CiAiBundle | undefined {
  if (!isValidCiAi(bundle.ai)) return undefined;
  const allowedPaths = new Set(
    session.files.filter((f) => !isSecretPath(f.path) && !(f.oldPath && isSecretPath(f.oldPath)) && (!f.excluded || f.excludedReason === 'binary file')).map((f) => f.path),
  );
  let files: Record<string, FileDetail> | undefined;
  if (bundle.ai.files) {
    const kept: Record<string, FileDetail> = {};
    for (const [p, detail] of Object.entries(bundle.ai.files)) {
      if (allowedPaths.has(p)) kept[p] = detail;
    }
    if (Object.keys(kept).length) files = kept;
  }
  if (!bundle.ai.overview && !files) return undefined;
  return {
    origin: bundle.ai.origin,
    ...(bundle.ai.overview ? { overview: bundle.ai.overview } : {}),
    ...(files ? { files } : {}),
  };
}

/** Whether a verified bundle matches this session's target and our pinned LogicDistillery distiller version. */
export function bundleMatchesSession(b: CiBundle, session: ChangeSession, distillerVersion = DISTILLER_VERSION): boolean {
  if (session.scope.kind === 'working' || !session.rightRef) return false;
  if (!b.logic || b.logic.distiller !== distillerVersion) return false;
  if (!b.target) return false;
  if (session.scope.kind === 'commit') {
    return b.target.kind === 'commit' && b.target.sha === session.rightRef && b.target.parent === session.leftRef;
  }
  return b.target.kind === 'range' && b.target.head === session.rightRef && b.target.mergeBase === session.leftRef;
}

/** Picks the verified bundle that matches `session` and `distillerVersion`, if any. */
export function matchBundle(bundles: readonly CiBundle[], session: ChangeSession, distillerVersion = DISTILLER_VERSION): CiBundle | undefined {
  return bundles.find((b) => bundleMatchesSession(b, session, distillerVersion));
}

function metricsSafeForFile(f: DiffFile): boolean {
  return (!f.binary || !!f.encoding) && !isSecretPath(f.path) && !(f.oldPath && isSecretPath(f.oldPath));
}

function bundleOrigin(bundle: CiBundle): CiOrigin {
  const scope = bundle.settings?.callers?.scope === 'local' ? 'local' : 'repository';
  const maxFiles = bundle.settings?.callers?.maxFiles;
  const languages = Array.isArray(bundle.settings?.languages) ? bundle.settings.languages.filter(isLogicLanguage) : [];
  return {
    callerScope: scope,
    callerMaxFiles: typeof maxFiles === 'number' || maxFiles === null ? maxFiles : undefined,
    languages,
    prThis: isStr(bundle.prThis) ? bundle.prThis : '',
    distiller: bundle.logic.distiller,
  };
}

/**
 * Applies a verified CI bundle's exact results to `session.files` in place.
 *
 * Only `'ready'` and `'unavailable'` entries from CI are applied (and marked `source = 'ci'`), so files in languages
 * CI didn't run stay untouched for the extension's local fallback or suggestion banner. An `'unavailable'` entry that
 * only says CI's module couldn't be downloaded or loaded (older runners filed those) is left for local fallback too. Reviewer secret/exclusion guards
 * are still respected.
 */
export function applyBundle(session: ChangeSession, bundle: CiBundle): { appliedLogic: DiffFile[]; appliedMetrics: DiffFile[] } {
  const byPath = new Map<string, CiFileResult>();
  for (const cf of bundle.files) {
    if (isObj(cf) && isStr(cf.path)) byPath.set(cf.path, cf);
  }
  const appliedLogic: DiffFile[] = [];
  const appliedMetrics: DiffFile[] = [];

  for (const f of session.files) {
    const cf = byPath.get(f.path);
    if (!cf) continue;

    if (logicEligible(f)) {
      if (cf.logicStatus === 'ready' && isValidFileLogic(cf.logic)) {
        f.logic = cf.logic;
        f.logicLanguage = isLogicLanguage(cf.logicLanguage) ? cf.logicLanguage : cf.logic.language;
        f.logicStatus = 'ready';
        f.logicNote = undefined;
        f.logicSource = 'ci';
        appliedLogic.push(f);
      } else if (cf.logicStatus === 'unavailable' && !isModuleFailureNote(cf.logicNote)) {
        f.logic = undefined;
        f.logicLanguage = isLogicLanguage(cf.logicLanguage) ? cf.logicLanguage : f.logicLanguage;
        f.logicStatus = 'unavailable';
        f.logicNote = isStr(cf.logicNote) ? cf.logicNote : undefined;
        f.logicSource = 'ci';
        appliedLogic.push(f);
      }
    }

    if (metricsSafeForFile(f)) {
      if (cf.metricsStatus === 'ready' && isValidFileMetrics(cf.metrics)) {
        f.metrics = cf.metrics;
        f.metricsStatus = 'ready';
        f.metricsNote = undefined;
        f.metricsSource = 'ci';
        if (!f.logicLanguage && isLogicLanguage(cf.logicLanguage)) f.logicLanguage = cf.logicLanguage;
        appliedMetrics.push(f);
      } else if (cf.metricsStatus === 'unavailable' && !isModuleFailureNote(cf.metricsNote)) {
        f.metrics = undefined;
        f.metricsStatus = 'unavailable';
        f.metricsNote = isStr(cf.metricsNote) ? cf.metricsNote : undefined;
        f.metricsSource = 'ci';
        appliedMetrics.push(f);
      }
    }
  }

  if (appliedLogic.length || appliedMetrics.length) {
    session.ci = bundleOrigin(bundle);
  }
  return { appliedLogic, appliedMetrics };
}

/** Removes any CI-supplied results from `session` so a reload (e.g. after removing a public key) recomputes cleanly. */
export function clearCiResults(session: ChangeSession): { clearedLogic: DiffFile[]; clearedMetrics: DiffFile[] } {
  const clearedLogic: DiffFile[] = [];
  const clearedMetrics: DiffFile[] = [];
  session.ci = undefined;
  for (const f of session.files) {
    if (f.logicSource === 'ci') {
      f.logic = f.logicStatus = f.logicNote = f.logicSource = undefined;
      clearedLogic.push(f);
    }
    if (f.metricsSource === 'ci') {
      f.metrics = f.metricsStatus = f.metricsNote = f.metricsSource = undefined;
      clearedMetrics.push(f);
    }
  }
  return { clearedLogic, clearedMetrics };
}

export interface CiBundleLoaderOptions {
  fetchTtlMs?: number;
  ref?: string;
  distillerVersion?: string;
  now?: () => number;
  fetchImpl?: (root: string, remote: string, ref: string) => Promise<boolean>;
}

/**
 * Fetches `refs/notes/pr-this` at most once per `fetchTtlMs` per repository+remote, reads and verifies any matching
 * signed bundle, and applies it to a `ChangeSession`.
 */
export class CiBundleLoader {
  private lastFetch = new Map<string, number>();
  private inFlight = new Map<string, Promise<boolean>>();
  private readonly fetchTtlMs: number;
  private readonly ref: string;
  private readonly distillerVersion: string;
  private readonly now: () => number;
  private readonly fetchImpl: (root: string, remote: string, ref: string) => Promise<boolean>;

  constructor(opts: CiBundleLoaderOptions = {}) {
    this.fetchTtlMs = opts.fetchTtlMs ?? DEFAULT_FETCH_TTL_MS;
    this.ref = opts.ref ?? NOTES_REF;
    this.distillerVersion = opts.distillerVersion ?? DISTILLER_VERSION;
    this.now = opts.now ?? Date.now;
    this.fetchImpl = opts.fetchImpl ?? fetchNotes;
  }

  resetFetchCache(): void {
    this.lastFetch.clear();
  }

  async maybeFetch(root: string, rawRemote: string): Promise<boolean> {
    const remote = safeRemote(rawRemote);
    if (!remote) return false;
    const key = `${root}\0${remote}\0${this.ref}`;
    const last = this.lastFetch.get(key);
    if (last !== undefined && this.now() - last < this.fetchTtlMs) return false;
    const active = this.inFlight.get(key);
    if (active) return active;
    const run = this.fetchImpl(root, remote, this.ref)
      .catch(() => false)
      .finally(() => {
        this.lastFetch.set(key, this.now());
        if (this.inFlight.get(key) === run) this.inFlight.delete(key);
      });
    this.inFlight.set(key, run);
    return run;
  }

  /** Looks for a verified CI bundle for `session`, applies it in place, and returns what was applied. */
  async load(session: ChangeSession, config: CiReaderConfig): Promise<LoadBundleResult> {
    const keys = config.publicKeys.map((k) => k.trim()).filter(Boolean);
    if (!keys.length || session.scope.kind === 'working' || !session.rightRef) {
      return { appliedLogic: [], appliedMetrics: [], rejected: [], fetched: false };
    }
    let fetched = false;
    if (config.fetch === 'auto') {
      fetched = await this.maybeFetch(session.repoRoot, config.results);
    }
    const { bundles, rejected } = await readVerified(session.repoRoot, session.rightRef, keys, this.ref).catch(() => ({
      bundles: [] as CiBundle[],
      rejected: [] as string[],
    }));
    const bundle = matchBundle(bundles, session, this.distillerVersion);
    if (!bundle) return { appliedLogic: [], appliedMetrics: [], rejected, fetched };
    const { appliedLogic, appliedMetrics } = applyBundle(session, bundle);
    const ai = config.ai === 'off' ? undefined : extractBundleAi(session, bundle);
    return { bundle, appliedLogic, appliedMetrics, ...(ai ? { ai } : {}), rejected, fetched };
  }
}

/** Languages in `bundle` that are valid `LogicLanguage` values (helper for tests/callers). */
export function bundleLanguages(bundle: CiBundle): LogicLanguage[] {
  return Array.isArray(bundle.settings?.languages) ? bundle.settings.languages.filter(isLogicLanguage) : [];
}
