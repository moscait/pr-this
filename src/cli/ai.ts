// Opt-in headless AI precomputation for PR This CI (docs/design/ci-precompute.md, step 6).
// Runs without VS Code, reusing the extension's exact prompts, JSON schemas, normalizers, and provider client.

import { extractJson } from '../core/json';
import {
  describedWorkbook,
  FILE_DETAIL_JSON_SCHEMA,
  fileMessages,
  normalizeFileDetail,
  normalizeOverview,
  OVERVIEW_JSON_SCHEMA,
  overviewMessages,
} from '../ai/prompts';
import { chat, isInsecureRemoteUrl, PROVIDERS, type ProviderConfig, type ProviderId } from '../ai/providers';
import { CI_AI_PROVIDERS, type CiAiBundle, type CiAiProviderId, type ResolvedAiSettings } from '../shared/ciBundle';
import type { ChangeSession, DiffFile, FileDetail, Overview } from '../shared/types';

export type ChatFn = typeof chat;

export interface CiAiComputeOptions {
  env?: Record<string, string | undefined>;
  chatImpl?: ChatFn;
  now?: () => Date;
  signal?: AbortSignal;
}

/** Whether `baseUrl` names the machine a Docker or Podman container runs on. */
function isContainerHostUrl(baseUrl: string): boolean {
  try {
    return ['host.docker.internal', 'host.containers.internal'].includes(new URL(baseUrl).hostname.toLowerCase());
  } catch {
    return false;
  }
}

/**
 * Resolves the AI provider config for a CI run. API keys come strictly from `PR_THIS_CI_AI_API_KEY` (never from
 * repository files or CLI flags), and custom base URLs come strictly from runner config or `PR_THIS_CI_AI_BASE_URL`.
 */
export function resolveCiAiProvider(
  ai: ResolvedAiSettings,
  env: Record<string, string | undefined> = process.env,
): { cfg: ProviderConfig; label: string } {
  const rawProvider = ai.provider ?? env.PR_THIS_CI_AI_PROVIDER?.trim();
  if (!rawProvider || !CI_AI_PROVIDERS.includes(rawProvider as CiAiProviderId)) {
    throw new Error(
      `CI AI needs a valid provider (${CI_AI_PROVIDERS.join(', ')}): set ai.provider in config, --ai-provider, or PR_THIS_CI_AI_PROVIDER.`,
    );
  }
  const id = rawProvider as ProviderId;
  const meta = PROVIDERS[id];
  const model = (ai.model ?? env.PR_THIS_CI_AI_MODEL?.trim() ?? meta.defaultModel).trim();
  if (!model) {
    throw new Error(`CI AI provider "${id}" needs a model name: set ai.model in config, --ai-model, or PR_THIS_CI_AI_MODEL.`);
  }
  const baseUrl = (ai.baseUrl ?? env.PR_THIS_CI_AI_BASE_URL?.trim() ?? meta.defaultBaseUrl).trim();
  const apiKey = env.PR_THIS_CI_AI_API_KEY?.trim() || undefined;
  if (meta.needsKey && !apiKey) {
    throw new Error(`CI AI provider "${id}" requires PR_THIS_CI_AI_API_KEY in the environment.`);
  }
  // From a container, the machine running it (a local Ollama, say) is reachable only by these names, over plain HTTP.
  const containerHost = !apiKey && isContainerHostUrl(baseUrl);
  if (isInsecureRemoteUrl(baseUrl) && !containerHost) {
    throw new Error(
      apiKey
        ? `Refusing to send repository diffs and PR_THIS_CI_AI_API_KEY over insecure HTTP to ${baseUrl}. Use HTTPS (or a loopback address).`
        : `Refusing to send repository diffs over insecure HTTP to ${baseUrl}. Use HTTPS (or a loopback address).`,
    );
  }
  const cfg: ProviderConfig = {
    id,
    baseUrl,
    model,
    ...(apiKey ? { apiKey } : {}),
    temperature: 0.2,
    ollamaContextLength: 32_768,
    ...(containerHost ? { allowInsecureHttp: true } : {}),
  };
  return { cfg, label: `${meta.label} · ${model}` };
}

const explainableFile = (f: DiffFile) => (!f.excluded && !f.binary && f.hunks.length > 0) || describedWorkbook(f);

/** Picks up to `limit` files to explain, prioritizing files called out in `overview.reviewFocus` by severity. */
export function selectCiAiFiles(session: ChangeSession, overview: Overview, limit: number): DiffFile[] {
  if (limit <= 0) return [];
  const rank: Record<string, number> = { risk: 0, warn: 1, info: 2 };
  const byPath = new Map(session.files.filter(explainableFile).map((f) => [f.path, f]));
  const picked: DiffFile[] = [];
  const seen = new Set<string>();
  const focused = [...overview.reviewFocus]
    .filter((r) => r.path && byPath.has(r.path))
    .sort((a, b) => (rank[a.severity] ?? 9) - (rank[b.severity] ?? 9));
  for (const r of focused) {
    if (picked.length >= limit) break;
    const p = r.path!;
    if (seen.has(p)) continue;
    seen.add(p);
    picked.push(byPath.get(p)!);
  }
  for (const f of session.files) {
    if (picked.length >= limit) break;
    if (!byPath.has(f.path) || seen.has(f.path)) continue;
    seen.add(f.path);
    picked.push(f);
  }
  return picked;
}

/**
 * Computes a standard AI overview (and optionally per-file explanations) for `session` using its already-computed
 * LogicDistillery facts. Per-file errors are returned as warnings rather than discarding the overview or exact bundle.
 */
export async function computeCiAi(
  session: ChangeSession,
  ai: ResolvedAiSettings,
  opts: CiAiComputeOptions = {},
): Promise<{ ai?: CiAiBundle; warnings: string[] }> {
  const warnings: string[] = [];
  if (!session.files.length) return { warnings };
  const { cfg, label } = resolveCiAiProvider(ai, opts.env);
  const chatImpl = opts.chatImpl ?? chat;
  const language = ai.language || 'English';
  const maxChars = ai.maxChars;

  const ovText = await chatImpl(cfg, overviewMessages(session, maxChars, language), {
    json: true,
    jsonSchema: OVERVIEW_JSON_SCHEMA,
    signal: opts.signal,
  });
  const overview = normalizeOverview(extractJson(ovText), session);

  const files: Record<string, FileDetail> = {};
  for (const f of selectCiAiFiles(session, overview, ai.files)) {
    if (opts.signal?.aborted) break;
    try {
      const fText = await chatImpl(cfg, fileMessages(session, f, overview, maxChars, language), {
        json: true,
        jsonSchema: FILE_DETAIL_JSON_SCHEMA,
        signal: opts.signal,
      });
      files[f.path] = normalizeFileDetail(extractJson(fText), f);
    } catch (e) {
      if (opts.signal?.aborted) break;
      warnings.push(`CI AI skipped file explanation for ${f.path}: ${(e as Error).message}`);
    }
  }

  const generatedAt = (opts.now ?? (() => new Date()))().toISOString();
  return {
    ai: {
      origin: {
        provider: cfg.id,
        model: cfg.model,
        label,
        language,
        generatedAt,
      },
      overview,
      ...(Object.keys(files).length ? { files } : {}),
    },
    warnings,
  };
}
