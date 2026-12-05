// Marks the references AI text makes (code spans) as confirmed or contradicted by the change's exact facts.
// See docs/design/determinism-index.md.

import { createContext, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import {
  buildFactIndex,
  checkReference,
  extractCodeSpans,
  grounding,
  measureChange,
  type FactIndex,
  type Share,
  type Source,
  type WholeChangeCoverage,
  type WholeChangeShare,
} from '../../src/shared/grounding';
import type { DiffFile } from '../../src/shared/types';

export { grounding, measureChange, type Share, type Source, type WholeChangeCoverage, type WholeChangeShare };

const Facts = createContext<FactIndex | undefined>(undefined);

/** Provides the facts AI text is checked against: the change's files and LogicDistillery's results. */
export function FactsProvider({ files, children }: { files: DiffFile[]; children: ReactNode }) {
  const index = useMemo(() => buildFactIndex({ files }), [files]);
  return <Facts.Provider value={index}>{children}</Facts.Provider>;
}

/** A code span in AI text: underlined when the facts confirm it, flagged when they contradict it. */
export function Ref({ text }: { text: string }) {
  const index = useContext(Facts);
  const check = index ? checkReference(text, index) : { status: 'unchecked' as const };
  if (check.status === 'confirmed') {
    return (
      <code className="ref ref-ok" title={`Confirmed: ${check.fact}`}>
        {text}
      </code>
    );
  }
  if (check.status === 'contradicted') {
    return (
      <code className="ref ref-bad" title={`AI reference not confirmed. ${check.fact}`}>
        {text}
      </code>
    );
  }
  return <code>{text}</code>;
}

const SOURCE_LABELS: Record<Source | 'grounded', string> = {
  diff: 'Diff',
  analysis: 'Static analysis',
  metrics: 'Code metrics',
  logic: 'LogicDistillery',
  grounded: 'AI, confirmed by facts',
  ai: 'AI',
};

const textLength = (el: Element) => (el.textContent ?? '').replace(/\s+/g, ' ').trim().length;

/**
 * The determinism index of what `root` shows (docs/design/determinism-index.md): each outermost `[data-src]` block
 * weighs its visible characters; an AI block counts `1 − ½·g`, where `g` is the share of its code spans confirmed.
 */
export function measure(root: ParentNode): Share {
  const share: Share = { total: 0, ai: 0, bySource: {}, refs: { total: 0, confirmed: 0, contradicted: [] } };
  const add = (k: Source | 'grounded', n: number) => (share.bySource[k] = (share.bySource[k] ?? 0) + n);
  for (const el of Array.from(root.querySelectorAll('[data-src]'))) {
    if (el.parentElement?.closest('[data-src]')) continue; // counted with its outermost block
    const n = textLength(el);
    if (!n) continue;
    const src = el.getAttribute('data-src') as Source;
    share.total += n;
    if (src !== 'ai') {
      add(src, n);
      continue;
    }
    const codes = el.querySelectorAll('code').length;
    const confirmed = el.querySelectorAll('code.ref-ok').length;
    share.refs.total += codes;
    share.refs.confirmed += confirmed;
    for (const bad of Array.from(el.querySelectorAll('code.ref-bad'))) {
      share.refs.contradicted.push({ text: bad.textContent ?? '', fact: (bad.getAttribute('title') ?? '').replace(/^AI reference not confirmed\. /, '') });
    }
    const g = grounding(confirmed, codes);
    share.ai += n * (1 - g / 2);
    add('ai', n * (1 - g / 2));
    if (g) add('grounded', (n * g) / 2);
  }
  const pending = Array.from(root.querySelectorAll('[data-pending]')).map((el) => el.getAttribute('data-pending'));
  if (pending.length) share.pending = pending.includes('ai') ? 'ai' : 'exact';
  return share;
}

const pct = (n: number, total: number) => `${Math.round((n / total) * 100)}%`;

const shortPct = (s: Share | undefined) => (s && !s.pending && s.total ? pct(s.total - s.ai, s.total) : undefined);

/** "72% deterministic" for a share; undefined when nothing is shown. */
export function exactLabel(s: Share): string | undefined {
  return s.total ? `${pct(s.total - s.ai, s.total)} deterministic` : undefined;
}

/** Human-readable summary of what generated AI content is included in a whole-change count. */
export function coverageNote(c: WholeChangeCoverage): string {
  const parts: string[] = ['diff & exact facts'];
  if (c.hasOverview) parts.push('overview');
  if (c.explainedFiles > 0) {
    parts.push(`${c.explainedFiles} of ${Math.max(c.totalFiles, c.explainedFiles)} file explanation${c.explainedFiles === 1 ? '' : 's'}`);
  }
  if (c.askAnswers > 0) parts.push(`${c.askAnswers} Ask answer${c.askAnswers === 1 ? '' : 's'}`);
  return `Whole-change count includes: ${parts.join(', ')}.`;
}

/** The pending meter's tooltip: why there is no number yet. */
export function pendingNote(s: Share, whole = false): string {
  const scope = whole ? 'this change' : 'this view';
  return [
    s.pending === 'ai' ? `AI text for ${scope} is still on its way.` : `Metrics, analysis or LogicDistillery results for ${scope} are still on their way.`,
    'The share of deterministic content is shown once everything has arrived, so it never reads high just because the AI has not answered yet.',
  ].join('\n');
}

/** The determinism index of the view under `selector`, plus the whole-change index on hover and in the breakdown. */
export function ExactMeter({ selector, deps, wholeChange }: { selector: string; deps: unknown[]; wholeChange?: WholeChangeShare }) {
  const [share, setShare] = useState<Share>();
  useEffect(() => {
    const root = document.querySelector(selector);
    if (!root) return;
    let timer: number | undefined;
    const update = () => {
      clearTimeout(timer);
      timer = window.setTimeout(() => setShare(measure(root)), 250);
    };
    update();
    const observer = new MutationObserver(update);
    observer.observe(root, { subtree: true, childList: true, characterData: true });
    return () => {
      clearTimeout(timer);
      observer.disconnect();
    };
  }, [selector, ...deps]);
  const [open, setOpen] = useState(false);
  const wrap = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    const onClick = (e: MouseEvent) => !wrap.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('keydown', onKey);
    document.addEventListener('mousedown', onClick);
    return () => {
      document.removeEventListener('keydown', onKey);
      document.removeEventListener('mousedown', onClick);
    };
  }, [open]);
  const label = share && exactLabel(share);
  if (!share || (!label && !share.pending)) return null;
  const exact = share.total ? (share.total - share.ai) / share.total : 0;
  const pending = share.pending;
  const wholeLabel = wholeChange && !wholeChange.pending ? exactLabel(wholeChange) : undefined;
  const tooltip = pending
    ? pendingNote(share)
    : wholeLabel
      ? `This view: ${label} · Whole change: ${wholeLabel}. Click for the breakdown.`
      : 'How much of this view is deterministic. Click for the breakdown.';
  const show = (i: number) => {
    const el = document.querySelector(selector)?.querySelectorAll('code.ref-bad')[i];
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' });
    setOpen(false);
  };
  return (
    <span className="exact-wrap" ref={wrap}>
      <button className={`exact-meter ${pending ? 'pending' : ''}`} title={tooltip} aria-expanded={open} onClick={() => setOpen(!open)}>
        <span className="exact-bar">
          <i style={pending ? undefined : { width: `${Math.round(exact * 100)}%` }} />
        </span>
        {pending === 'ai' ? 'waiting for AI' : pending ? 'measuring…' : label}
      </button>
      {open && <ExactPanel share={share} wholeChange={wholeChange} onShowRef={show} />}
    </span>
  );
}

/** The meter's breakdown: each source's share of the view (and the whole change), plus AI reference checks. */
export function ExactPanel({
  share,
  wholeChange,
  initialScope = 'view',
  onShowRef,
}: {
  share: Share;
  wholeChange?: WholeChangeShare;
  initialScope?: 'view' | 'change';
  onShowRef?: (i: number) => void;
}) {
  const [scope, setScope] = useState<'view' | 'change'>(wholeChange && initialScope === 'change' ? 'change' : 'view');
  const active: Share = scope === 'change' && wholeChange ? wholeChange : share;
  const isWhole = scope === 'change' && !!wholeChange;
  const order: (Source | 'grounded')[] = ['diff', 'logic', 'metrics', 'analysis', 'grounded', 'ai'];
  const rows = order.filter((k) => (active.bySource[k] ?? 0) > 0);
  const { refs } = active;
  const viewPct = shortPct(share);
  const changePct = shortPct(wholeChange);
  return (
    <div className="exact-panel" role="dialog" aria-label="Determinism index">
      {wholeChange && (
        <div className="exact-tabs" role="tablist" aria-label="Determinism scope">
          <button type="button" role="tab" aria-selected={!isWhole} className={`exact-tab ${!isWhole ? 'on' : ''}`} onClick={() => setScope('view')}>
            This view{viewPct ? ` · ${viewPct}` : ''}
          </button>
          <button type="button" role="tab" aria-selected={isWhole} className={`exact-tab ${isWhole ? 'on' : ''}`} onClick={() => setScope('change')}>
            Whole change{changePct ? ` · ${changePct}` : ' · …'}
          </button>
        </div>
      )}
      <div className="exact-panel-head">
        {active.pending ? 'Still loading' : `${exactLabel(active)} ${isWhole ? 'across the whole change' : 'of what this view shows'}`}
      </div>
      {active.pending && <p className="muted small">{pendingNote(active, isWhole)}</p>}
      {!!active.total && (
        <table className="exact-rows">
          <tbody>
            {rows.map((k) => (
              <tr key={k} className={k === 'ai' ? 'ai' : k === 'grounded' ? 'grounded' : ''}>
                <td>{SOURCE_LABELS[k]}</td>
                <td className="exact-row-bar">
                  <i style={{ width: pct(active.bySource[k]!, active.total) }} />
                </td>
                <td className="num">{pct(active.bySource[k]!, active.total)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
      {!!refs.total && (
        <p className="small">
          {refs.confirmed} of {refs.total} code references in AI text confirmed by the change's facts
          {refs.contradicted.length ? <span className="bad">, {refs.contradicted.length} contradicted</span> : ''}.
        </p>
      )}
      {!!refs.contradicted.length && (
        <ul className="exact-bad-refs">
          {refs.contradicted.map((r, i) => (
            <li key={i}>
              {!isWhole && onShowRef ? (
                <button className="link-btn" onClick={() => onShowRef(i)} title="Show it in the view">
                  <code className="ref ref-bad">{r.text}</code>
                </button>
              ) : (
                <code className="ref ref-bad">{r.text}</code>
              )}{' '}
              <span className="muted">{r.fact}</span>
            </li>
          ))}
        </ul>
      )}
      {isWhole && wholeChange && <p className="muted small">{coverageNote(wholeChange.coverage)}</p>}
      <p className="muted small">
        Counted by characters. Deterministic content is computed from the change and is the same every time. AI text can differ between runs and can be wrong;
        the names it uses that the facts confirm count half toward the deterministic share.
      </p>
    </div>
  );
}

/** For one AI answer: its references, how many the facts confirm, and its determinism index. */
export function useAnswerGrounding(text: string): { references: number; confirmed: number; contradicted: number; exact: number } {
  const index = useContext(Facts);
  return useMemo(() => {
    const spans = extractCodeSpans(text);
    const checks = index ? spans.map((s) => checkReference(s, index).status) : [];
    const confirmed = checks.filter((c) => c === 'confirmed').length;
    const contradicted = checks.filter((c) => c === 'contradicted').length;
    return { references: spans.length, confirmed, contradicted, exact: grounding(confirmed, spans.length) / 2 };
  }, [index, text]);
}
