import { useEffect, useState, type Dispatch } from 'react';
import type { ChangeScope, ChangedField, ChangedRule, CiOrigin, DiffFile, LineSpan, LogicLanguage, RuleCaller } from '../../../src/shared/types';
import { callName, hunkForRule, isCalculation, isCosmetic, isDataOnly, fileLanguage, isWorkbook, logicPillText, LOGIC_LANGUAGE_LABELS, suggestedLanguages } from '../../../src/shared/logic';
import type { Action, State } from '../state';
import { formatBytes } from '../../../src/shared/format';
import { send } from '../vscode';

export type LdState = 'working' | 'on' | 'idle' | 'error' | 'off';

/**
 * LogicDistillery's mark (its copper still), simplified to read at 12-16 px. In colour while LogicDistillery is
 * describing this change; grey and hollow when it is off or has nothing to describe.
 */
export function LdMark({ size = 14, state = 'on' }: { size?: number; state?: LdState }) {
  return (
    <svg className={`ld-mark ld-${state}`} width={size} height={size} viewBox="0 0 128 128" aria-hidden="true" focusable="false">
      <path className="ld-ink" d="M44 26C46 10 82 19 99 25c15 5 15 32 0 34-11 2-11-10 0-9 15 2 15 33 0 35-11 1-11-10 0-9 13 2 11 24 11 26" fill="none" strokeWidth="9" strokeLinecap="round" strokeLinejoin="round" />
      <path className="ld-ink" d="M34 102v14M54 102v14" fill="none" strokeWidth="9" strokeLinecap="round" />
      <path className="ld-copper ld-ink" d="M44 22c-9 6-13 12-13 18a13 9 0 0 0 26 0c0-6-4-12-13-18z" strokeWidth="7" strokeLinejoin="round" />
      <path className="ld-copper ld-ink" d="M18 102V74a26 26 0 0 1 52 0v28z" strokeWidth="8" strokeLinejoin="round" />
      <path className="ld-drop" d="M110 100c0 0-8 10-8 15a8 8 0 0 0 16 0c0-5-8-15-8-15z" strokeWidth="6" />
    </svg>
  );
}

const scopeLabel = (kind?: ChangeScope['kind']) => (kind === 'range' ? 'this range' : 'this commit');

/** Whether LogicDistillery is in use for this change, from the files' logic status and the languages turned on. */
export function ldStatus(files: DiffFile[], languages: LogicLanguage[] | undefined, scopeKind?: ChangeScope['kind']): { state: LdState; text: string } {
  const plural = (n: number, w: string) => `${n} ${w}${n === 1 ? '' : 's'}`;
  const langs = (fs: DiffFile[]) =>
    [...new Set(fs.map((f) => fileLanguage(f)).filter((l): l is LogicLanguage => !!l))].map((l) => LOGIC_LANGUAGE_LABELS[l]).join(', ');
  const pending = files.filter((f) => f.logicStatus === 'pending');
  const ready = files.filter((f) => f.logicStatus === 'ready');
  const failed = files.filter((f) => f.logicStatus === 'unavailable');
  const off = files.filter((f) => f.logicStatus === 'off');
  const skipped = files.filter((f) => !f.logicStatus && f.logicNote);
  const skippedHint = skipped.length ? ` ${plural(skipped.length, 'file')} in those languages ${skipped.length === 1 ? 'was' : 'were'} skipped: ${skipped[0].logicNote}` : '';
  const local = 'It works locally, without an AI model.';
  if (pending.length) return { state: 'working', text: `LogicDistillery is describing ${plural(pending.length, 'file')} (${langs(pending)}). ${local}` };
  if (ready.length) {
    const fromCi = ready.filter((f) => f.logicSource === 'ci');
    const extra = failed.length ? ` ${plural(failed.length, 'file')} couldn't be described.` : '';
    const origin =
      fromCi.length === ready.length
        ? `Computed in CI for ${scopeLabel(scopeKind)}.`
        : fromCi.length > 0
          ? `${plural(fromCi.length, 'file')} computed in CI for ${scopeLabel(scopeKind)}; the rest locally without an AI model.`
          : local;
    return { state: 'on', text: `LogicDistillery described the rules in ${plural(ready.length, 'file')} (${langs(ready)}).${extra} ${origin}${skippedHint}` };
  }
  if (failed.length) return { state: 'error', text: `LogicDistillery couldn't describe ${plural(failed.length, 'file')}: ${failed[0].logicNote ?? 'unknown error'}` };
  const on = languages?.map((l) => LOGIC_LANGUAGE_LABELS[l]).join(', ');
  if (on) {
    const hint = off.length ? ` It could also describe ${langs(off)} files here.` : '';
    if (skipped.length) return { state: 'idle', text: `LogicDistillery is on for ${on}, but it skipped every file it could read here.${skippedHint}${hint}` };
    return { state: 'idle', text: `LogicDistillery is on for ${on}, but no file in this change is in those languages.${hint} Click to choose languages.` };
  }
  const could = off.length ? ` It could describe the ${langs(off)} files in this change.` : '';
  return { state: 'off', text: `LogicDistillery is off.${could} Click to choose languages.` };
}

/** Header button: LogicDistillery's mark, in colour when it is in use for this change. Opens the setting. */
export function LogicStatusButton({ state }: { state: State }) {
  const { state: ld, text } = ldStatus(state.session?.files ?? [], state.logicLanguages, state.session?.scope.kind);
  return (
    <button className={`icon-btn ld-status ld-status-${ld}`} title={text} aria-label={text} onClick={() => send({ type: 'openLogicSettings' })}>
      <LdMark size={16} state={ld} />
    </button>
  );
}

const CALCULATION_TOOLTIP =
  'One output formula read together with every formula, validation and constant it uses. It changes when any of them does, so a changed rate shows here even though no formula changed.';

/** Shown on every logic fact, so it is never mistaken for the AI's text. */
const FACT_TOOLTIP = 'Worked out from the code by LogicDistillery, without an AI model.';
const ciFactTooltip = (kind?: ChangeScope['kind']) => `Computed in CI for ${scopeLabel(kind)} by LogicDistillery, without an AI model.`;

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
  const cosmetic = isCosmetic(l) || isDataOnly(l);
  const text = logicPillText(l);
  const why = isDataOnly(l)
    ? 'Only data changed: the formulas, validations and constants are the same.'
    : cosmetic
      ? l.language === 'xlsx'
        ? 'Only formatting changed: the formulas, validations, constants and data are the same.'
        : 'Only layout or comments changed: the logic is the same.'
      : `${l.language === 'xlsx' ? 'Formulas' : 'Rules'} this change touches: ${text}.`;
  const tip = file.logicSource === 'ci' ? ciFactTooltip() : FACT_TOOLTIP;
  return (
    <span className={`logic-pill ${cosmetic ? 'cosmetic' : ''}`} title={`${why} ${tip}`}>
      <LdMark size={11} />
      {text}
    </span>
  );
}

/** Callers shown before "show all". */
const CALLERS_SHOWN = 6;

const fileName = (p: string) => p.slice(p.lastIndexOf('/') + 1);

/**
 * Who calls a changed rule, as LogicDistillery resolved it in the files that mention its name. Never says "no callers":
 * a call it couldn't resolve is missing, so an empty list says where it looked.
 */
function CallersRow({ file, rule, fromCi, ci }: { file: DiffFile; rule: ChangedRule; fromCi: boolean; ci?: CiOrigin }) {
  const c = rule.callers;
  if (!c) return null;
  const book = isWorkbook(file.path);
  return (
    <>
      <ResolvedCallers rule={rule} book={book} fromCi={fromCi} ci={ci} />
      {!!c.unresolved?.length && (
        <CallerList
          label={c.side === 'before' ? 'May also have been called by' : 'May also be called by'}
          callers={c.unresolved}
          side={c.side}
          title="Calls with this name whose receiver's type LogicDistillery couldn't determine, so they may or may not reach this rule."
          muted
        />
      )}
    </>
  );
}

/** A list of calls, the first few shown, each opening its line. */
function CallerList({ label, callers, side, title, muted }: { label: string; callers: RuleCaller[]; side: 'before' | 'after'; title: string; muted?: boolean }) {
  const [all, setAll] = useState(false);
  const shown = all ? callers : callers.slice(0, CALLERS_SHOWN);
  return (
    <div className={`rule-callers small${muted ? ' muted' : ''}`} title={title}>
      <span className="muted">
        {label} {callers.length}:
      </span>{' '}
      {shown.map((x, i) => {
        const access = x.access ? (x.access === 'write' ? 'writes' : 'reads') : '';
        const detail = [access, x.via ? `via ${x.via}` : ''].filter(Boolean).join(', ');
        return (
          <span key={`${x.path}:${x.line}:${x.name}:${access}`}>
            {i > 0 && <span className="muted"> · </span>}
            <button
              className="link mono"
              title={`${x.path}:${x.line}${access ? ` (${access} cell)` : ''}${x.via ? (x.via.includes(' ') ? ` (via ${x.via})` : ` (through ${x.via}, which has other implementations)`) : ''}${x.reason ? ` (${x.reason})` : ''}`}
              onClick={() => send({ type: 'openFile', path: x.path, line: x.line, side: side === 'before' ? 'old' : 'new' })}
            >
              {x.name}
            </button>
            <span className="muted">
              {' '}
              ({fileName(x.path)}:{x.line}
              {detail ? `, ${detail}` : ''})
            </span>
          </span>
        );
      })}
      {callers.length > CALLERS_SHOWN && (
        <button className="link rule-callers-more" onClick={() => setAll(!all)}>
          {all ? ' show fewer' : ` and ${callers.length - CALLERS_SHOWN} more`}
        </button>
      )}
    </div>
  );
}

function ResolvedCallers({ rule, book, fromCi, ci }: { rule: ChangedRule; book: boolean; fromCi: boolean; ci?: CiOrigin }) {
  const c = rule.callers;
  if (!c) return null;
  const word = c.target ?? callName(rule.name) ?? rule.name;
  const related = c.related ? ` and ${c.related} that ${c.related === 1 ? 'declares a supertype' : 'declare supertypes'}` : '';
  const where = fromCi
    ? c.searched < c.mentioned
      ? `searched ${c.searched} of ${c.mentioned} files that mention ${word} in CI (limit reached)${related}`
      : ci?.callerScope === 'repository'
        ? `searched the whole repository in CI (${c.searched} ${c.searched === 1 ? 'file' : 'files'} that mention ${word}${related})`
        : `in ${c.searched} ${c.searched === 1 ? 'file' : 'files'} that mention ${word}${related} in CI`
    : (c.searched < c.mentioned
        ? `searched ${c.searched} of ${c.mentioned} files that mention ${word}`
        : `in ${c.searched} ${c.searched === 1 ? 'file' : 'files'} that mention ${word}`) + related;
  const label = book
    ? c.side === 'before'
      ? 'Cells read/written before this change by'
      : 'Cells read/written by'
    : c.side === 'before'
      ? 'Called before this change by'
      : 'Called by';
  if (!c.callers.length) {
    return (
      <div className="rule-callers muted small" title={fromCi ? 'Computed in CI by LogicDistillery. Calls it couldn\'t resolve are listed separately when there are any.' : "Found by LogicDistillery. Calls it couldn't resolve are listed separately when there are any."}>
        {book ? 'No code references found' : 'No callers found'} ({where}).
      </div>
    );
  }
  return <CallerList label={label} callers={c.callers} side={c.side} title={`Found by LogicDistillery: ${where}.`} />;
}

/** Workbook formulas reached by a code rule that reads or writes their cells (Excel step 2). */
function SheetRefsRow({ file, rule, fromCi }: { file: DiffFile; rule: ChangedRule; fromCi: boolean }) {
  const [all, setAll] = useState(false);
  const refs = rule.sheetRefs;
  if (!refs?.length) return null;
  const shown = all ? refs : refs.slice(0, CALLERS_SHOWN);
  const side = rule.change === 'removed' ? 'old' : 'new';
  const targetPath = side === 'old' ? (file.oldPath ?? file.path) : file.path;
  const title = fromCi
    ? 'Excel workbook cells this rule reads or writes, linked to their formulas in CI by LogicDistillery.'
    : 'Excel workbook cells this rule reads or writes, linked to their formulas by LogicDistillery.';
  return (
    <div className="rule-callers small" title={title}>
      <span className="muted">Workbook cells {refs.length}:</span>{' '}
      {shown.map((x, i) => (
        <span key={`${x.workbook}:${x.formula}:${x.cell}:${x.line}:${x.access}`}>
          {i > 0 && <span className="muted"> · </span>}
          <span className="muted">{x.access === 'write' ? 'writes' : 'reads'} </span>
          <span className="mono">{x.cell}</span>
          <span className="muted"> → </span>
          <span className="mono" title={x.summary ? `${x.formula} = ${x.summary} (${x.workbook})` : `${x.formula} (${x.workbook})`}>
            {x.formula}
          </span>
          {x.summary && <span className="muted mono"> = {x.summary}</span>}
          <span className="muted"> ({fileName(x.workbook)}, </span>
          <button
            className="link mono"
            title={`Open ${targetPath}:${x.line}`}
            onClick={() => send({ type: 'openFile', path: targetPath, line: x.line, side })}
          >
            L{x.line}
          </button>
          <span className="muted">)</span>
        </span>
      ))}
      {refs.length > CALLERS_SHOWN && (
        <button className="link rule-callers-more" onClick={() => setAll(!all)}>
          {all ? ' show fewer' : ` and ${refs.length - CALLERS_SHOWN} more`}
        </button>
      )}
    </div>
  );
}

const NO_PSEUDOCODE_TOOLTIP =
  'LogicDistillery found this rule but returned no pseudocode for either side, so there is nothing to show. The diff still has the change. If this keeps happening for a language, it may be a LogicDistillery gap worth reporting.';

function RuleRow({ file, rule, ci }: { file: DiffFile; rule: ChangedRule; ci?: CiOrigin }) {
  const [open, setOpen] = useState(false);
  const hunk = hunkForRule(file, rule);
  const at = rule.after ?? rule.before;
  const go = () => {
    const el = hunk && document.getElementById(`hunk-${hunk.index}`);
    if (el) el.scrollIntoView({ behavior: 'smooth', block: 'start' });
    else if (at) send({ type: 'openFile', path: file.path, line: at.start, side: rule.after ? 'new' : 'old' });
  };
  const hasCode = !!(rule.beforePseudocode || rule.afterPseudocode);
  // A workbook rule lives in cells, not lines, and the file can't be opened at a line.
  const book = isWorkbook(file.path);
  const where = book
    ? (rule.afterCells ?? (rule.beforeCells ? `was ${rule.beforeCells}` : ''))
    : rule.after
      ? lines(rule.after)
      : rule.before
        ? `was ${lines(rule.before)}`
        : '';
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
        {book ? (
          <span className="mono rule-name">{rule.name}</span>
        ) : (
          <button className="link mono rule-name" onClick={go} title={hunk ? `Show hunk ${hunk.index}` : 'Open in the editor'}>
            {rule.name}
          </button>
        )}
        {book && isCalculation(rule) && (
          <span className="fn-kind calc" title={CALCULATION_TOOLTIP}>
            calculation
          </span>
        )}
        <span className="muted small mono">{where}</span>
        {hasCode ? (
          <button className="btn ghost small rule-toggle" aria-expanded={open} onClick={() => setOpen(!open)}>
            {open ? 'Hide pseudocode' : 'Pseudocode'}
          </button>
        ) : (
          <span className="muted small rule-no-code" title={NO_PSEUDOCODE_TOOLTIP}>
            no pseudocode
          </span>
        )}
        {rule.key && rule.change !== 'removed' && (
          <button
            className="btn ghost small"
            title="The commits that changed this rule's logic"
            onClick={() => send({ type: 'logic:history', path: file.path, key: rule.key!, name: rule.name })}
          >
            History
          </button>
        )}
      </div>
      <CallersRow file={file} rule={rule} fromCi={file.logicSource === 'ci'} ci={ci} />
      <SheetRefsRow file={file} rule={rule} fromCi={file.logicSource === 'ci'} />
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

/** A changed field declaration: a changed initializer is a logic change, so the old and new declarations are shown. */
function FieldRow({ file, field }: { file: DiffFile; field: ChangedField }) {
  const at = field.after ?? field.before;
  const decl =
    field.change === 'modified' && field.beforeDeclaration && field.afterDeclaration
      ? [field.beforeDeclaration, field.afterDeclaration]
      : [field.afterDeclaration ?? field.beforeDeclaration].filter((x): x is string => !!x);
  return (
    <li className={`rule-row rule-${field.change}`}>
      <div className="rule-head">
        <span className={`fn-kind ${field.change}`}>{KIND_LABEL[field.change]}</span>
        <span className="muted small">{isWorkbook(file.path) ? 'constant' : 'field'}</span>
        {isWorkbook(file.path) ? (
          <span className="mono rule-name">{field.name}</span>
        ) : (
          <>
            <button
              className="link mono rule-name"
              title="Open in the editor"
              onClick={() => at && send({ type: 'openFile', path: file.path, line: at.start, side: field.after ? 'new' : 'old' })}
            >
              {field.name}
            </button>
            <span className="muted small mono">{field.after ? lines(field.after) : field.before ? `was ${lines(field.before)}` : ''}</span>
          </>
        )}
      </div>
      {decl.length > 0 && (
        <div className="field-decl mono small">
          {decl.length === 2 ? (
            <>
              <span className="field-before">{decl[0]}</span> <span className="muted">→</span> <span className="field-after">{decl[1]}</span>
            </>
          ) : (
            <span>{decl[0]}</span>
          )}
        </div>
      )}
    </li>
  );
}

/** The Lines-level card of rules a file's change touches, or the file's logic state (downloading, unavailable, off). */
export function FileLogicPanel({ file, ci, scopeKind }: { file: DiffFile; ci?: CiOrigin; scopeKind?: ChangeScope['kind'] }) {
  const status = file.logicStatus;
  // No status: LogicDistillery doesn't read the file. A note says why when its language is on (excluded, secret, …).
  if (!status) return file.logicNote ? <div className="diag-status-note muted small stale">LogicDistillery skipped this file: {file.logicNote}</div> : null;
  // A language that is off is suggested once, for the whole change, by the banner (LogicSuggestBanner).
  if (status === 'off') return null;
  if (status !== 'ready' || !file.logic) {
    return (
      <div className={`diag-status-note muted small ${status === 'pending' ? 'pending' : 'stale'}`} data-pending={status === 'pending' ? 'exact' : undefined}>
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
  const book = l.language === 'xlsx';
  const fromCi = file.logicSource === 'ci';
  return (
    <section className="card logic-card" data-src="logic">
      <h2 className="card-title">
        Logic changes{' '}
        <span className="ld-tag" title={`${fromCi ? ciFactTooltip(scopeKind) : FACT_TOOLTIP} Distiller ${l.distiller}.`}>
          <LdMark size={11} />
          {fromCi ? 'LogicDistillery · CI' : 'LogicDistillery'}
        </span>
      </h2>
      {book ? (
        isDataOnly(l) ? (
          <p className="small logic-cosmetic">Only data changed: the formulas, validations and constants are the same.</p>
        ) : isCosmetic(l) ? (
          <p className="small logic-cosmetic">Only formatting changed: the formulas, validations, constants and data are the same.</p>
        ) : l.dataChanged ? (
          <p className="muted small">Data (cells that aren't formulas) changed too. PR This doesn't show cell data.</p>
        ) : null
      ) : (
        isCosmetic(l) && <p className="small logic-cosmetic">Only layout or comments changed: the logic is the same.</p>
      )}
      {l.rules.length > 0 ? (
        <ul className="rule-list">
          {(book ? [...l.rules].sort((a, b) => Number(isCalculation(a)) - Number(isCalculation(b))) : l.rules).map((r) => (
            <RuleRow key={`${r.change}:${r.key ?? r.name}`} file={file} rule={r} ci={ci} />
          ))}
        </ul>
      ) : (
        <p className="muted small">{book ? 'No formula or validation changed.' : "No rule's logic changed."}</p>
      )}
      {l.fields.length > 0 && (
        <ul className="rule-list field-list">
          {l.fields.map((x) => (
            <FieldRow key={`${x.change}:${x.name}`} file={file} field={x} />
          ))}
        </ul>
      )}
      {outside > 0 && (
        <p className="muted small">
          Also changed outside any rule (imports or top-level code): {outside} {outside === 1 ? 'place' : 'places'}.
        </p>
      )}
    </section>
  );
}

const listOf = (items: string[]) => (items.length < 3 ? items.join(' and ') : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

/**
 * Suggests turning LogicDistillery on for the languages of this change's files that it could describe but that are off.
 * One click adds them to `prThis.logicDistillery.languages`; "Not now" hides it for this change, and "Don't suggest
 * again" stops suggesting those languages on this computer.
 */
export function LogicSuggestBanner({ state, dispatch }: { state: State; dispatch: Dispatch<Action> }) {
  const [busy, setBusy] = useState<string>();
  const s = state.session;
  const suggest = state.logicSuggest;
  useEffect(() => setBusy(undefined), [suggest]); // a new config means turning on finished or failed
  if (!s || !suggest || state.logicSuggestHiddenFor === s.id) return null;
  const langs = suggestedLanguages(s.files, suggest.dismissed);
  if (!langs.length) return null;
  const key = `${s.id}:${langs.join()}`;
  const names = langs.map((l) => LOGIC_LANGUAGE_LABELS[l]);
  const downloads = langs.filter((l) => suggest.downloadBytes[l]).map((l) => `${LOGIC_LANGUAGE_LABELS[l]} ${formatBytes(suggest.downloadBytes[l]!)}`);
  return (
    <div className="ld-suggest" role="region" aria-label="Turn on LogicDistillery">
      <LdMark size={18} state="on" />
      <div className="ld-suggest-body">
        <p>
          This change has {listOf(names)} files. LogicDistillery can show which functions they really changed, and how complex they are, worked
          out on this machine without an AI model.
          {downloads.length > 0 && (
            <span className="muted">
              {' '}
              Turning {langs.length === 1 ? 'it' : 'them'} on downloads {downloads.length === 1 ? 'its module' : 'their modules'} ({downloads.join(', ')})
              once from LogicDistillery&apos;s release, checked against a pinned checksum.
            </span>
          )}
        </p>
        <div className="ld-suggest-actions">
          <button
            className="btn primary"
            disabled={busy === key}
            onClick={() => {
              setBusy(key);
              send({ type: 'logic:enable', languages: langs });
            }}
          >
            {busy === key ? 'Turning on…' : `Turn on ${names.join(', ')}`}
          </button>
          <button className="link" onClick={() => dispatch({ type: 'hideLogicSuggest' })}>
            Not now
          </button>
          <button className="link" onClick={() => send({ type: 'logic:dismiss', languages: langs })}>
            Don&apos;t suggest again
          </button>
        </div>
      </div>
    </div>
  );
}
