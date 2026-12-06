import type { CiAiOrigin } from './types';

/** Maximum image size embedded as a data URI for previewing in the webview (5 MB). */
export const MAX_PREVIEW_IMAGE_BYTES = 5 * 1024 * 1024;

/** Format byte count into human-readable B, KB, or MB string. */
export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Formats a precomputed CI AI provenance label, e.g. `Precomputed in CI by Anthropic · claude-sonnet-5-5 on Dec 5`. */
export function formatCiAiOrigin(origin: CiAiOrigin): string {
  const d = new Date(origin.generatedAt);
  const when = Number.isNaN(d.getTime()) ? '' : ` on ${MONTHS[d.getUTCMonth()]} ${d.getUTCDate()}`;
  return `Precomputed in CI by ${origin.label || origin.model}${when}`;
}
