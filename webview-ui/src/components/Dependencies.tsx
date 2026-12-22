import { motion, type Variants } from 'framer-motion';
import { useState, type Dispatch } from 'react';
import { ECOSYSTEM_LABELS, worstSeverity, type Advisory, type DepChange, type Severity } from '../../../src/shared/deps';
import type { Action, State } from '../state';
import { send } from '../vscode';
import { Icon } from './Icons';

const plural = (n: number, word: string) => `${n.toLocaleString()} ${word}${n === 1 ? '' : 's'}`;
const ROWS = 25;

const SEVERITY_CLASS: Record<Severity, string> = { critical: 'risk', high: 'risk', medium: 'warn', low: 'info', unknown: 'info' };

/**
 * The Intent-level Dependencies card (docs/design/dependency-vulnerabilities.md): the package versions the change adds,
 * updates or removes, read on this machine, and, only once the user turned it on, their known vulnerabilities from
 * OSV.dev. Hidden when the change touches no dependency file.
 */
export function DependenciesCard({ state, dispatch, variants }: { state: State; dispatch: Dispatch<Action>; variants?: Variants }) {
  const [all, setAll] = useState(false);
  const [showSent, setShowSent] = useState(false);
  const d = state.deps;
  const s = state.session;
  if (!d || !s || !d.report.files.length) return null;
  const { report, check, preview } = d;
  const changes = report.changes;
  const vulnerable = changes.filter((c) => c.advisories?.length);
  const ordered = [...vulnerable, ...changes.filter((c) => !c.advisories?.length)];
  const shown = all ? ordered : ordered.slice(0, ROWS);
  const counts = (['added', 'updated', 'removed'] as const).map((k) => [k, changes.filter((c) => c.kind === k).length] as const).filter(([, n]) => n);
  const kept = changes.filter((c) => c.check === 'private').length;
  const offer = check.status === 'off' && check.offer && state.depsOfferHiddenFor !== s.id;

  return (
    <motion.section className="card deps" variants={variants} data-src="deps">
      <h2 className="card-title">
        Dependencies
        {vulnerable.length > 0 && (
          <span className="deps-vuln-count sev-risk" title="Package versions this change brings in that have known vulnerabilities">
            <Icon.risk size={12} /> {plural(vulnerable.length, 'vulnerable package')}
          </span>
        )}
      </h2>
      {changes.length ? (
        <p className="muted deps-summary">{counts.map(([k, n]) => `${n} ${k}`).join(' · ')}</p>
      ) : (
        <p className="muted deps-summary">No package versions changed.</p>
      )}

      {offer && (
        <div className="deps-offer" role="region" aria-label="Check for known vulnerabilities">
          <p>
            PR This can check {changes.filter((c) => c.to).length === 1 ? 'this version' : 'these versions'} for known vulnerabilities on OSV.dev, a free
            database run by Google. Only package names and versions are sent, never code, file names or the repository&apos;s name.
            {d.privateSent ? ' Packages that may be private are sent too, as your settings say.' : ' Packages that may be private are not sent.'}{' '}
            <button className="link" onClick={() => setShowSent((v) => !v)}>
              {showSent ? 'Hide what would be sent' : 'Show what would be sent'}
            </button>
          </p>
          {showSent && (
            <div className="deps-preview">
              <div>
                <strong>Would be sent ({preview.send.length})</strong>
                <ul>
                  {preview.send.slice(0, 200).map((q) => (
                    <li key={`${q.ecosystem}:${q.name}@${q.version}`}>
                      <code>
                        {ECOSYSTEM_LABELS[q.ecosystem]} {q.name}@{q.version}
                      </code>
                    </li>
                  ))}
                  {!preview.send.length && <li className="muted">Nothing</li>}
                </ul>
              </div>
              {preview.keep.length > 0 && (
                <div>
                  <strong>Kept on this computer ({preview.keep.length})</strong>
                  <ul>
                    {preview.keep.slice(0, 200).map((q) => (
                      <li key={`${q.ecosystem}:${q.name}@${q.version}`} title={q.why}>
                        <code>
                          {ECOSYSTEM_LABELS[q.ecosystem]} {q.name}@{q.version}
                        </code>{' '}
                        <span className="muted">{q.why}</span>
                      </li>
                    ))}
                  </ul>
                </div>
              )}
            </div>
          )}
          <div className="deps-offer-actions">
            <button className="btn primary" onClick={() => send({ type: 'deps:enable' })} disabled={!preview.send.length}>
              {d.privateSent ? 'Turn on the check' : 'Check public packages'}
            </button>
            <button className="link" onClick={() => dispatch({ type: 'hideDepsOffer' })}>
              Not now
            </button>
            <button className="link" onClick={() => send({ type: 'deps:dismiss' })}>
              Don&apos;t ask again
            </button>
          </div>
        </div>
      )}

      {check.status === 'pending' && <p className="muted deps-status">Checking {plural(preview.send.length, 'package')} on OSV.dev…</p>}
      {check.status === 'error' && (
        <p className="deps-status sev-warn">
          {check.message} — not checked.{' '}
          <button className="link" onClick={() => send({ type: 'deps:retry' })}>
            Retry
          </button>
        </p>
      )}

      {changes.length > 0 && (
        <ul className="deps-list">
          {shown.map((c) => (
            <DepRow key={`${c.file}:${c.ecosystem}:${c.name}:${c.kind}:${c.to ?? c.from?.join()}`} c={c} older={!!s.rightRef} />
          ))}
        </ul>
      )}
      {ordered.length > ROWS && (
        <button className="link" onClick={() => setAll((v) => !v)}>
          {all ? 'Show fewer' : `Show all ${ordered.length}`}
        </button>
      )}

      {report.unpinned.length > 0 && (
        <p className="muted deps-note" title="A range has no exact version, so it can't be checked.">
          Not pinned: {report.unpinned.slice(0, 6).map((u) => `${u.name} ${u.spec}`).join(', ')}
          {report.unpinned.length > 6 ? `, +${report.unpinned.length - 6} more` : ''}
        </p>
      )}
      {report.files.some((f) => f.note) && (
        <p className="muted deps-note">
          {report.files
            .filter((f) => f.note)
            .map((f) => `${f.path}: ${f.note}`)
            .join(' · ')}
        </p>
      )}

      {check.status === 'done' && (
        <p className="muted deps-footer">
          Checked on OSV.dev ({plural(check.sent, 'package')} sent
          {kept ? `, ${kept} kept on this computer` : ''}) ·{' '}
          <button className="link" onClick={() => send({ type: 'deps:turnOff' })}>
            Turn off
          </button>{' '}
          ·{' '}
          <button className="link" onClick={() => send({ type: 'deps:repoOff' })}>
            Not for this repository
          </button>{' '}
          ·{' '}
          <button className="link" onClick={() => send({ type: 'deps:manage' })}>
            Manage…
          </button>
        </p>
      )}
      {check.status === 'off' && check.reason === 'repository' && (
        <p className="muted deps-footer">
          The vulnerability check is off for this repository.{' '}
          <button className="link" onClick={() => send({ type: 'deps:manage' })}>
            Manage…
          </button>
        </p>
      )}
    </motion.section>
  );
}

const CHECK_NOTE: Partial<Record<NonNullable<DepChange['check']>, string>> = {
  private: 'Not checked: may be private, so kept on this computer',
  ecosystemOff: 'Not checked: this ecosystem is turned off in prThis.vulnerabilityCheck.ecosystems',
  skipped: 'Not checked: prThis.vulnerabilityCheck.publicPackages is skip',
};

function DepRow({ c, older }: { c: DepChange; older: boolean }) {
  const worst = c.advisories?.length ? worstSeverity(c.advisories) : undefined;
  const note = c.check ? CHECK_NOTE[c.check] : undefined;
  const sourceNote = c.source.kind === 'private' ? `May be private: ${c.source.why}` : undefined;
  return (
    <li className={`deps-row kind-${c.kind}${worst ? ` sev-border-${SEVERITY_CLASS[worst]}` : ''}`}>
      <div className="deps-line">
        <span className={`deps-kind kind-${c.kind}`}>{c.kind}</span>
        <code className="deps-name" title={`${ECOSYSTEM_LABELS[c.ecosystem]} · ${c.file}`}>
          {c.name}
        </code>
        <span className="deps-version">
          {c.kind === 'removed' ? c.from?.join(', ') : c.kind === 'updated' ? `${c.from?.join(', ')} → ${c.to}` : c.to}
        </span>
        {c.major && <span className="deps-tag">major</span>}
        {c.direct === false && <span className="deps-tag subtle">indirect</span>}
        {c.check === 'private' && (
          <span className="deps-tag subtle" title={note}>
            kept here
          </span>
        )}
        {c.check === 'checked' && !worst && <span className="deps-tag ok">no known vulnerabilities</span>}
        {older && worst && c.inHead !== undefined && <span className="deps-tag subtle">{c.inHead ? 'still in HEAD' : 'since changed in HEAD'}</span>}
      </div>
      {(note || sourceNote) && c.check !== 'checked' && c.check !== 'removed' && c.check !== 'private' && <div className="muted deps-why">{note}</div>}
      {c.advisories?.map((a) => <AdvisoryLine key={a.id} a={a} older={older} />)}
    </li>
  );
}

function AdvisoryLine({ a, older }: { a: Advisory; older: boolean }) {
  const cve = a.aliases.find((x) => x.startsWith('CVE-'));
  return (
    <div className="deps-advisory">
      <span className={`deps-sev sev-${SEVERITY_CLASS[a.severity]}`}>{a.severity}</span>
      <button className="link deps-id" onClick={() => send({ type: 'deps:advisory', id: a.id })} title={`Open ${a.id} on osv.dev${older ? ' (known now, not necessarily when the commit was made)' : ''}`}>
        {cve ?? a.id}
      </button>
      {a.summary && <span className="deps-summary-text">{a.summary}</span>}
      {a.fixed.length > 0 && <span className="muted"> · fixed in {a.fixed.join(', ')}</span>}
    </div>
  );
}
