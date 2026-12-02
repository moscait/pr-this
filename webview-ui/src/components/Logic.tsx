import { useState, type Dispatch } from 'react';
import type { ChangedRule, DiffFile, LineSpan } from '../../../src/shared/types';
import { hunkForRule, isCosmetic, logicLanguageOf, logicPillText, LOGIC_LANGUAGE_LABELS } from '../../../src/shared/logic';
import type { Action, State } from '../state';
import { send } from '../vscode';

/** Shown on every logic fact, so it is never mistaken for the AI's text. */
const FACT_TOOLTIP = 'Worked out from the code by LogicDistillery, without an AI model.';

const KIND_LABEL: Record<ChangedRule['change'], string> = {
  added: 'added',
  removed: 'removed',
  modified: 'logic changed',
  reformatted: 'reformatted',
};

const lines = (s: LineSpan) => (s.start === s.end ? `L${s.start}` : `L${s.start}–${s.end}`);

/** Rule-change pill for a file card and the file header; nothing until the facts are ready. */
export function LogicBadge({ file }: { file: DiffFile }) {
  const l = file.logicStatus === 'ready' ? file.logic : undefined;
  if (!l) return null;
  const cosmetic = isCosmetic(l);
  const text = logicPillText(l);
  return (
    <span
      className={`logic-pill ${cosmetic ? 'cosmetic' : ''}`}
      title={`${cosmetic ? 'Only layout or comments changed: the logic is the same.' : `Rules this change touches: ${text}.`} ${FACT_TOOLTIP}`}
    >
      {text}
    </span>
  );
}

function RuleRow({ file, rule }: { file: DiffFile; rule: ChangedRule }) {
  const [open, setOpen] = useState(false);
  const hunk = hunkForRule(file, rule);
  const at = rule.after ?? rule.before;
  const go = () => {
    const el = hunk && document.getElementById(`hunk-${hunk.index}`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    else if (at) send({ type: 'openFile', path: file.path, line: at.start, side: rule.after ? 'new' : 'old' });
  };
  const hasCode = !!(rule.beforePseudocode || rule.afterPseudocode);
  // A reformatted rule reads the same before and after, so one side is enough.
  const sides =
    rule.change === 'reformatted'
      ? [{ label: 'Pseudocode', text: rule.afterPseudocode ?? rule.beforePseudocode }]
      : [
          { label: 'Before', text: rule.beforePseudocode },
          { label: 'After', text: rule.afterPseudocode },
        ].filter((x) => x.text);
  return (
    <li className={`rule-row rule-${rule.change}`}>
      <div className="rule-head">
        <span className={`fn-kind ${rule.change}`}>{KIND_LABEL[rule.change]}</span>
        <button className="link mono rule-name" onClick={go} title={hunk ? `Show hunk ${hunk.index}` : 'Open in the editor'}>
          {rule.name}
        </button>
        <span className="muted small mono">
          {rule.after ? lines(rule.after) : rule.before ? `was ${lines(rule.before)}` : ''}
        </span>
        {hasCode && (
          <button className="btn ghost small rule-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? 'Hide pseudocode' : 'Pseudocode'}
          </button>
        )}
      </div>
      {open && (
        <div className={`pseudo-grid ${sides.length > 1 ? 'two-col' : 'one-col'}`}>
          {sides.map((x) => (
            <div key={x.label} className={`pseudo-side pseudo-${x.label.toLowerCase()}`}>
              <div className="pseudo-label">{x.label}</div>
              <pre className="pseudo">{x.text}</pre>
            </div>
          ))}
        </div>
      )}
    </li>
  );
}

/** The Lines-level card of rules a file's change touches, or the file's logic state (downloading, unavailable, off). */
export function FileLogicPanel({ file, state, dispatch }: { file: DiffFile; state: State; dispatch: Dispatch<Action> }) {
  const status = file.logicStatus;
  if (!status) return null;
  if (status === 'off') {
    if (state.logicHintDismissed) return null;
    const lang = logicLanguageOf(file.path);
    return (
      <div className="diag-status-note logic-hint muted small">
        <span>
          LogicDistillery can show which rules this change touches{lang ? ` in ${LOGIC_LANGUAGE_LABELS[lang]} files` : ''}, worked out locally without an AI
          model.
        </span>
        <button className="link" onClick={() => send({ type: 'openLogicSettings' })}>
          Turn it on
        </button>
        <button className="link" onClick={() => dispatch({ type: 'dismissLogicHint' })}>
          Dismiss
        </button>
      </div>
    );
  }
  if (status !== 'ready' || !file.logic) {
    return (
      <div className={`diag-status-note muted small ${status === 'pending' ? 'pending' : 'stale'}`}>
        {status === 'pending' ? (
          <>
            <span className="nav-spinner inline" /> {file.logicNote ?? 'Describing the logic…'}
          </>
        ) : (
          `Logic facts unavailable: ${file.logicNote ?? 'unknown error'}`
        )}
      </div>
    );
  }
  const l = file.logic;
  const outside = l.outsideRules.length;
  return (
    <section className="card logic-card">
      <h2 className="card-title">
        Logic changes{' '}
        <span className="ld-tag" title={`${FACT_TOOLTIP} Distiller ${l.distiller}.`}>
          LogicDistillery
        </span>
      </h2>
      {isCosmetic(l) && <p className="small logic-cosmetic">Only layout or comments changed: the logic is the same.</p>}
      {l.rules.length > 0 ? (
        <ul className="rule-list">
          {l.rules.map((r) => (
            <RuleRow key={`${r.change}:${r.name}`} file={file} rule={r} />
          ))}
        </ul>
      ) : (
        <p className="muted small">No rule's logic changed.</p>
      )}
      {outside > 0 && (
        <p className="muted small">
          Also changed outside any rule (imports, fields or top-level code): {outside} {outside === 1 ? 'place' : 'places'}.
        </p>
      )}
    </section>
  );
}
