// Marks the references AI text makes (code spans) as confirmed or contradicted by the change's exact facts.
// See docs/design/determinism-index.md.

import { createContext, useContext, useMemo, type ReactNode } from 'react';
import { buildFactIndex, checkReference, type FactIndex } from '../../src/shared/grounding';
import type { DiffFile } from '../../src/shared/types';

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
