// The Logic History view: the commits that changed one rule's logic, newest first, with how far back it looked.

import * as vscode from 'vscode';
import { relTime } from './changesView';
import type { HistoryEntry, RuleHistory } from './logic/ruleHistory';

export type HistoryState =
  | { kind: 'loading'; name: string; path: string; looked: number }
  | { kind: 'error'; name: string; message: string }
  | { kind: 'done'; history: RuleHistory };

type Node = { kind: 'header' } | { kind: 'entry'; entry: HistoryEntry } | { kind: 'note'; label: string; tooltip?: string };

const ICON: Record<HistoryEntry['change'], string> = {
  added: 'diff-added',
  removed: 'diff-removed',
  modified: 'diff-modified',
  moved: 'arrow-right',
  'moved and modified': 'arrow-swap',
};

const month = (iso: string) => new Date(iso).toLocaleDateString(undefined, { month: 'short', year: 'numeric' });

/** The view's one line on how far back it looked. Never claims a rule has no history. */
export function historyScope(h: RuleHistory): string {
  const file = h.path.split('/').pop();
  const back = h.oldest ? `, back to ${month(h.oldest.date)}` : '';
  const commits = `${h.looked} commit${h.looked === 1 ? '' : 's'} that changed ${file}${back}`;
  if (h.complete) return `Complete: looked at ${commits}`;
  if (h.limited) return `Looked at the last ${commits}; older history not read`;
  return `Looked at ${commits}`;
}

export class LogicHistoryView implements vscode.TreeDataProvider<Node> {
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private state?: HistoryState;

  set(state: HistoryState | undefined): void {
    this.state = state;
    this.emitter.fire();
  }

  get current(): HistoryState | undefined {
    return this.state;
  }

  getChildren(el?: Node): Node[] {
    const st = this.state;
    if (el || !st) return [];
    if (st.kind !== 'done') return [{ kind: 'header' }];
    const h = st.history;
    const notes: Node[] = [{ kind: 'note', label: historyScope(h) }];
    if (h.partial) {
      notes.push({
        kind: 'note',
        label: `${h.partial} of them couldn't be fully read`,
        tooltip: 'Some files in those commits were not described (another language, a language turned off, excluded, or too large), so a change to the rule there could be missing.',
      });
    }
    if (!h.entries.length) notes.unshift({ kind: 'note', label: 'No logic change found in those commits' });
    return [{ kind: 'header' }, ...h.entries.map((entry) => ({ kind: 'entry', entry }) as Node), ...notes];
  }

  getTreeItem(n: Node): vscode.TreeItem {
    const st = this.state!;
    switch (n.kind) {
      case 'header': {
        const name = st.kind === 'done' ? st.history.name : st.name;
        const t = new vscode.TreeItem(name);
        t.iconPath = new vscode.ThemeIcon(st.kind === 'loading' ? 'loading~spin' : st.kind === 'error' ? 'error' : 'symbol-method');
        if (st.kind === 'loading') t.description = `reading ${st.path}'s history… ${st.looked}`;
        else if (st.kind === 'error') t.description = st.message;
        else {
          const n = st.history.entries.length;
          t.description = `${n} logic change${n === 1 ? '' : 's'} · ${st.history.path}`;
          t.tooltip = `${st.history.key}\n${historyScope(st.history)}`;
        }
        return t;
      }
      case 'note': {
        const t = new vscode.TreeItem(n.label);
        t.iconPath = new vscode.ThemeIcon('info');
        t.tooltip = n.tooltip ?? n.label;
        return t;
      }
      case 'entry': {
        const e = n.entry;
        const c = e.commit;
        const t = new vscode.TreeItem(c.subject || '(no message)');
        t.id = `history:${c.sha}:${e.key}`;
        t.contextValue = 'logicHistoryEntry';
        t.description = `${e.change} · ${c.author} · ${relTime(c.date)}`;
        t.iconPath = new vscode.ThemeIcon(ICON[e.change]);
        const md = new vscode.MarkdownString(undefined, true);
        md.appendMarkdown('**');
        md.appendText(c.subject || '(no message)');
        md.appendMarkdown(`**\n\n\`${c.shortSha}\` · `);
        md.appendText(`${c.author} · ${new Date(c.date).toLocaleString()}`);
        md.appendMarkdown('\n\n');
        md.appendText(e.from ? `${e.name} ${e.change}: ${e.from} → ${e.path}` : `${e.name} ${e.change} in ${e.path}`);
        if (e.previousKey) {
          md.appendMarkdown('\n\n');
          md.appendText(`Its signature changed: was ${e.previousKey}`);
        }
        md.appendMarkdown('\n\n$(diff) Click to compare the pseudocode before and after');
        t.tooltip = md;
        t.command = { command: 'prThis.logicHistory.compare', title: 'Compare Pseudocode', arguments: [e] };
        return t;
      }
    }
  }
}
