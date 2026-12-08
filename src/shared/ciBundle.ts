// PR This CI: the bundle of exact results a runner computes for a commit or a range, and the settings it runs with.
// Written by the runner (src/cli/) and, later, read by the extension, so both use these types.
// See docs/design/ci-precompute.md.

import { LOGIC_LANGUAGE_LABELS } from './logic';
import type { CiAiOrigin, DiffFile, FileDetail, FileLogic, FileMetricsResult, FileStatus, LogicLanguage, LogicStatus, MetricsStatus, Overview } from './types';

/** Changes whenever a bundle's shape changes; a reader ignores bundles of any other format. */
export const CI_BUNDLE_FORMAT = 'pr-this-ci/1';

/** The repository's own settings file, read from its default branch. */
export const CI_SETTINGS_FILE = '.pr-this-ci.json';

/** Files searched per rule when callers use the extension's own (`local`) scope. */
export const LOCAL_CALLER_FILES = 200;

/** Days a bundle is kept unless a setting says otherwise. */
export const DEFAULT_KEEP_DAYS = 90;

export type CallerScope = 'repository' | 'local';

export type CiAiProviderId = 'ollama' | 'lmstudio' | 'openaiCompatible' | 'llmGateway' | 'openai' | 'anthropic' | 'gemini';

export const CI_AI_PROVIDERS: readonly CiAiProviderId[] = ['ollama', 'lmstudio', 'openaiCompatible', 'llmGateway', 'openai', 'anthropic', 'gemini'];

/** Default diff character budget for CI-computed AI prompts. */
export const DEFAULT_CI_AI_MAX_CHARS = 40_000;
/** Default cap on per-file explanations when `ai.files: true` is set without a number. */
export const DEFAULT_CI_AI_FILES = 10;

/** Opt-in AI settings a repository or runner may configure (keys and base URLs are runner-only, never in the repo file). */
export interface CiAiSettings {
  enabled?: boolean;
  provider?: CiAiProviderId;
  model?: string;
  language?: string;
  maxChars?: number;
  /** Precompute per-file explanations: `false`/`0` = overview only, `true` = up to 10 files, or an explicit count. */
  files?: boolean | number;
}

/** Resolved AI settings recorded in a bundle when AI precomputation is configured. */
export interface ResolvedAiSettings {
  enabled: boolean;
  provider?: CiAiProviderId;
  model?: string;
  /** Runner-only custom base URL; stripped from repository settings so a repo cannot redirect API keys. */
  baseUrl?: string;
  language: string;
  maxChars: number;
  files: number;
}

/** Settings a layer may give. Every field is optional: an absent field leaves the layer below in force. */
export interface CiSettings {
  /** LogicDistillery languages to distill. Absent: the languages the repository contains. */
  languages?: LogicLanguage[];
  /** Globs of files never read. Lists from every layer add up. */
  exclude?: string[];
  callers?: {
    scope?: CallerScope;
    /** Globs of files never searched for callers, on top of `exclude`. Lists from every layer add up. */
    exclude?: string[];
    /** Most files searched per rule. Absent with `repository` scope: no limit. */
    maxFiles?: number;
  };
  keep?: {
    days?: number;
    /** Always keep the newest `count` commits of these branches, however old. */
    perBranch?: { branches: string[]; count: number };
    /** Keep a pull request's bundle until it closes, or only for `days`. */
    pullRequests?: 'until-closed' | 'days';
  };
  /** Opt-in AI precomputation in CI (step 6). Off by default. */
  ai?: CiAiSettings;
}

/** Caps the runner's owner sets, which no other layer can exceed. */
export interface CiLimits {
  keepDays?: number;
  callersMaxFiles?: number;
  /** Only these languages, whatever other layers ask for. */
  languages?: LogicLanguage[];
  /** Set false on a shared runner to forbid repositories from opting into AI precomputation. */
  aiEnabled?: boolean;
  /** Cap on per-file AI explanations per commit/range. */
  aiMaxFiles?: number;
}

/** The runner's own config for one repository, on the machine that runs it. It wins over the repository's file. */
export interface RunnerConfig extends CiSettings {
  limits?: CiLimits;
  /** The branch the repository's settings file is read from. Absent: `origin/HEAD`, then `main`, then `master`. */
  defaultBranch?: string;
  /** The private key file bundles are signed with (a `0600` file on a self-hosted runner). */
  signingKey?: string;
  /** Runner-only AI provider base URL (never read from a repository's `.pr-this-ci.json`). */
  aiBaseUrl?: string;
}

/** Settings after the layers are combined: what a run actually used, recorded in its bundle. */
export interface ResolvedSettings {
  languages: LogicLanguage[];
  exclude: string[];
  callers: { scope: CallerScope; exclude: string[]; maxFiles: number | null };
  keep: { days: number; perBranch?: { branches: string[]; count: number }; pullRequests: 'until-closed' | 'days' };
  /** Present only when AI precomputation was configured/enabled. */
  ai?: ResolvedAiSettings;
}

/** Optional AI explanations computed in CI and signed inside the bundle (step 6). */
export interface CiAiBundle {
  origin: CiAiOrigin;
  overview?: Overview;
  files?: Record<string, FileDetail>;
}

/** One file's exact results, as the extension would have computed them. */
export interface CiFileResult {
  path: string;
  oldPath?: string;
  status: FileStatus;
  logicLanguage?: LogicLanguage;
  logicStatus?: LogicStatus;
  logicNote?: string;
  logic?: FileLogic;
  metricsStatus?: MetricsStatus;
  metricsNote?: string;
  metrics?: FileMetricsResult;
}

export type CiTarget = { kind: 'commit'; sha: string; parent: string } | { kind: 'range'; base: string; head: string; mergeBase: string };

export interface CiBundle {
  format: typeof CI_BUNDLE_FORMAT;
  /** The PR This version that computed it. */
  prThis: string;
  logic: {
    release: string;
    distiller: string;
    commitLogicSchema: string;
    /** SHA-256 of each LogicDistillery file the run could load, so a reader knows exactly which build produced it. */
    modules: Record<string, string>;
  };
  target: CiTarget;
  settings: ResolvedSettings;
  files: CiFileResult[];
  /** Present only when AI precomputation was opted in (step 6). */
  ai?: CiAiBundle;
}

/** The fields of a file a bundle carries. */
export function fileResult(f: DiffFile): CiFileResult {
  const out: CiFileResult = { path: f.path, status: f.status };
  if (f.oldPath) out.oldPath = f.oldPath;
  for (const k of ['logicLanguage', 'logicStatus', 'logicNote', 'logic', 'metricsStatus', 'metricsNote', 'metrics'] as const) {
    if (f[k] !== undefined) (out as unknown as Record<string, unknown>)[k] = f[k];
  }
  // A skipped file's note (no status) is for the local Change Lens only; the extension applies no status-less entry.
  if (!f.logicStatus) delete out.logicNote;
  return out;
}

const LANGUAGES = Object.keys(LOGIC_LANGUAGE_LABELS) as LogicLanguage[];

const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every((x) => typeof x === 'string');
const isCount = (v: unknown): v is number => typeof v === 'number' && Number.isInteger(v) && v >= 0;

/**
 * Reads one layer's settings. The repository's file is written by whoever commits to it, so anything malformed is
 * dropped with a warning rather than trusted or fatal.
 */
export function parseSettings(raw: unknown, source: string): { settings: RunnerConfig; warnings: string[] } {
  const warnings: string[] = [];
  const warn = (field: string) => warnings.push(`${source}: ignored ${field}, which is not valid`);
  const settings: RunnerConfig = {};
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    return { settings, warnings: [`${source}: ignored, not a JSON object`] };
  }
  const o = raw as Record<string, unknown>;
  if (o.languages !== undefined) {
    if (isStrings(o.languages) && o.languages.every((l) => LANGUAGES.includes(l as LogicLanguage))) settings.languages = o.languages as LogicLanguage[];
    else warn('languages');
  }
  if (o.exclude !== undefined) {
    if (isStrings(o.exclude)) settings.exclude = o.exclude;
    else warn('exclude');
  }
  if (o.callers !== undefined) {
    const c = o.callers as Record<string, unknown>;
    if (typeof c !== 'object' || c === null) warn('callers');
    else {
      settings.callers = {};
      if (c.scope !== undefined) {
        if (c.scope === 'repository' || c.scope === 'local') settings.callers.scope = c.scope;
        else warn('callers.scope');
      }
      if (c.exclude !== undefined) {
        if (isStrings(c.exclude)) settings.callers.exclude = c.exclude;
        else warn('callers.exclude');
      }
      if (c.maxFiles !== undefined) {
        if (isCount(c.maxFiles) && c.maxFiles > 0) settings.callers.maxFiles = c.maxFiles;
        else warn('callers.maxFiles');
      }
    }
  }
  if (o.keep !== undefined) {
    const k = o.keep as Record<string, unknown>;
    if (typeof k !== 'object' || k === null) warn('keep');
    else {
      settings.keep = {};
      if (k.days !== undefined) {
        if (isCount(k.days) && k.days > 0) settings.keep.days = k.days;
        else warn('keep.days');
      }
      if (k.perBranch !== undefined) {
        const b = k.perBranch as Record<string, unknown>;
        if (b && isStrings(b.branches) && isCount(b.count)) settings.keep.perBranch = { branches: b.branches, count: b.count };
        else warn('keep.perBranch');
      }
      if (k.pullRequests !== undefined) {
        if (k.pullRequests === 'until-closed' || k.pullRequests === 'days') settings.keep.pullRequests = k.pullRequests;
        else warn('keep.pullRequests');
      }
    }
  }
  if (o.ai !== undefined) {
    const a = o.ai as Record<string, unknown>;
    if (typeof a !== 'object' || a === null || Array.isArray(a)) warn('ai');
    else {
      settings.ai = {};
      if (a.enabled !== undefined) {
        if (typeof a.enabled === 'boolean') settings.ai.enabled = a.enabled;
        else warn('ai.enabled');
      }
      if (a.provider !== undefined) {
        if (typeof a.provider === 'string' && CI_AI_PROVIDERS.includes(a.provider as CiAiProviderId)) {
          settings.ai.provider = a.provider as CiAiProviderId;
        } else warn('ai.provider');
      }
      if (a.model !== undefined) {
        if (typeof a.model === 'string' && a.model.trim()) settings.ai.model = a.model.trim();
        else warn('ai.model');
      }
      if (a.language !== undefined) {
        if (typeof a.language === 'string' && a.language.trim()) settings.ai.language = a.language.trim();
        else warn('ai.language');
      }
      if (a.maxChars !== undefined) {
        if (isCount(a.maxChars) && a.maxChars >= 4000) settings.ai.maxChars = a.maxChars;
        else warn('ai.maxChars');
      }
      if (a.files !== undefined) {
        if (typeof a.files === 'boolean' || isCount(a.files)) settings.ai.files = a.files;
        else warn('ai.files');
      }
    }
  }
  // Runner-only fields: a repository's file can't set them (see resolveSettings).
  if (o.limits !== undefined) {
    const l = o.limits as Record<string, unknown>;
    if (typeof l !== 'object' || l === null) warn('limits');
    else {
      settings.limits = {};
      if (l.keepDays !== undefined) {
        if (isCount(l.keepDays) && l.keepDays > 0) settings.limits.keepDays = l.keepDays;
        else warn('limits.keepDays');
      }
      if (l.callersMaxFiles !== undefined) {
        if (isCount(l.callersMaxFiles) && l.callersMaxFiles > 0) settings.limits.callersMaxFiles = l.callersMaxFiles;
        else warn('limits.callersMaxFiles');
      }
      if (l.languages !== undefined) {
        if (isStrings(l.languages) && l.languages.every((x) => LANGUAGES.includes(x as LogicLanguage))) settings.limits.languages = l.languages as LogicLanguage[];
        else warn('limits.languages');
      }
      if (l.aiEnabled !== undefined) {
        if (typeof l.aiEnabled === 'boolean') settings.limits.aiEnabled = l.aiEnabled;
        else warn('limits.aiEnabled');
      }
      if (l.aiMaxFiles !== undefined) {
        if (isCount(l.aiMaxFiles)) settings.limits.aiMaxFiles = l.aiMaxFiles;
        else warn('limits.aiMaxFiles');
      }
    }
  }
  if (o.defaultBranch !== undefined) {
    if (typeof o.defaultBranch === 'string' && /^[\w./-]+$/.test(o.defaultBranch)) settings.defaultBranch = o.defaultBranch;
    else warn('defaultBranch');
  }
  if (o.signingKey !== undefined) {
    if (typeof o.signingKey === 'string' && o.signingKey) settings.signingKey = o.signingKey;
    else warn('signingKey');
  }
  if (o.aiBaseUrl !== undefined) {
    if (typeof o.aiBaseUrl === 'string' && /^https?:\/\/.+/.test(o.aiBaseUrl.trim())) settings.aiBaseUrl = o.aiBaseUrl.trim();
    else warn('aiBaseUrl');
  }
  return { settings, warnings };
}

const aiFileCount = (v: boolean | number | undefined): number | undefined =>
  v === undefined ? undefined : typeof v === 'number' ? v : v ? DEFAULT_CI_AI_FILES : 0;

const min = (a: number | undefined, b: number | undefined) => (a === undefined ? b : b === undefined ? a : Math.min(a, b));

/**
 * Combines the layers: defaults, then the repository's file (from its default branch), then the runner's own config,
 * which wins and whose `limits` cap the result. Exclusion lists add up across layers, since excluding more is always
 * safe. `contained` is the languages the repository contains, the default for `languages`.
 */
export function resolveSettings(layers: { repository?: CiSettings; runner?: RunnerConfig }, contained: LogicLanguage[], defaultExclude: readonly string[]): ResolvedSettings {
  const repo = layers.repository ?? {};
  const runner = layers.runner ?? {};
  const limits = runner.limits ?? {};
  let languages = runner.languages ?? repo.languages ?? contained;
  if (limits.languages) languages = languages.filter((l) => limits.languages!.includes(l));
  const scope = runner.callers?.scope ?? repo.callers?.scope ?? 'repository';
  const askedFiles = runner.callers?.maxFiles ?? repo.callers?.maxFiles ?? (scope === 'local' ? LOCAL_CALLER_FILES : undefined);
  const maxFiles = min(askedFiles, limits.callersMaxFiles);
  const unique = (xs: string[]) => [...new Set(xs)];
  let ai: ResolvedAiSettings | undefined;
  if (repo.ai || runner.ai || runner.aiBaseUrl !== undefined || limits.aiEnabled !== undefined || limits.aiMaxFiles !== undefined) {
    const rawEnabled = runner.ai?.enabled ?? repo.ai?.enabled ?? false;
    const enabled = limits.aiEnabled === false ? false : rawEnabled;
    const provider = runner.ai?.provider ?? repo.ai?.provider;
    const model = runner.ai?.model ?? repo.ai?.model;
    const language = runner.ai?.language ?? repo.ai?.language ?? 'English';
    const maxChars = runner.ai?.maxChars ?? repo.ai?.maxChars ?? DEFAULT_CI_AI_MAX_CHARS;
    const askedAiFiles = aiFileCount(runner.ai?.files) ?? aiFileCount(repo.ai?.files) ?? 0;
    const files = min(askedAiFiles, limits.aiMaxFiles) ?? 0;
    ai = {
      enabled,
      ...(provider ? { provider } : {}),
      ...(model ? { model } : {}),
      // baseUrl is runner-only so a repository commit can never redirect CI API keys.
      ...(runner.aiBaseUrl ? { baseUrl: runner.aiBaseUrl } : {}),
      language,
      maxChars,
      files,
    };
  }
  return {
    languages: LANGUAGES.filter((l) => languages.includes(l)),
    exclude: unique([...defaultExclude, ...(repo.exclude ?? []), ...(runner.exclude ?? [])]),
    callers: {
      scope,
      exclude: unique([...(repo.callers?.exclude ?? []), ...(runner.callers?.exclude ?? [])]),
      maxFiles: maxFiles ?? null,
    },
    keep: {
      days: min(runner.keep?.days ?? repo.keep?.days ?? DEFAULT_KEEP_DAYS, limits.keepDays)!,
      ...((runner.keep?.perBranch ?? repo.keep?.perBranch) ? { perBranch: runner.keep?.perBranch ?? repo.keep?.perBranch } : {}),
      pullRequests: runner.keep?.pullRequests ?? repo.keep?.pullRequests ?? 'until-closed',
    },
    ...(ai ? { ai } : {}),
  };
}
