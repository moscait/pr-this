import * as vscode from 'vscode';
import type { CommitInfo } from './shared/types';
import { branchName, branchRefs, countWorkingChanges, hasCommitFilter, hasLogicFilter, hasRiskFilter, listCommits, type CommitFilter } from './core/git';
import { settings } from './ai/config';
import { isRiskLevel, isStaleRating, modelLabel, riskMatches, riskSide, type RiskLevel, type RiskRecord } from './risk/index';
import type { ScanProgress, ScanState } from './risk/scan';
import { logicChanges, logicMatches, type CommitLogic } from './logic/history';
import type { LogicScanProgress, LogicScanState } from './logic/historyScan';
import { COMMIT_MESSAGE_STYLES, type CommitMessages, type CommitMessageStyle } from './commitMessage';

type Node =
  | { kind: 'working'; count: number }
  | { kind: 'commitMessage'; style: CommitMessageStyle }
  | { kind: 'commitBody'; style: CommitMessageStyle; index: number; text: string }
  | { kind: 'compare' }
  | { kind: 'header'; label: string }
  | { kind: 'filter'; filter: CommitFilter }
  | {
      kind: 'commit';
      commit: CommitInfo;
      cached: boolean;
      risk?: RiskRecord;
      stale?: boolean;
      scan?: ScanState;
      /** Set only while a logic filter is. */
      logic?: CommitLogic;
      logicScan?: LogicScanState;
    }
  | { kind: 'riskGroup'; group: 'unscanned' | 'outside'; label: string; commits: Node[] }
  | { kind: 'empty'; label: string; error?: boolean };

/** What the Changes view needs from the risk index and scanner. */
export interface RiskSource {
  get(root: string, sha: string): RiskRecord | undefined;
  /** The signature of the model now in use, when known; ratings from another model are stale. */
  model(): string | undefined;
  state(sha: string): ScanState | undefined;
  progress(): ScanProgress;
  /** The risk filter's window was listed, newest first; `undefined` when no risk filter is set. */
  window(root: string, commits: CommitInfo[] | undefined): void;
  /** How many commits match the risk or logic filter, for the view's badge; `undefined` when neither is set. */
  summary(matches: number | undefined): void;
}

/** What the Changes view needs from the logic index and its scanner. */
export interface LogicSource {
  /** The commit's summary under the current distiller version and settings. */
  get(root: string, sha: string): CommitLogic | undefined;
  state(sha: string): LogicScanState | undefined;
  progress(): LogicScanProgress;
  /** The logic filter's window was listed, newest first; `undefined` when no logic filter is set. */
  window(root: string, commits: CommitInfo[] | undefined): void;
}

/** Why a scanned commit is outside the filter. */
type Miss = 'below' | 'above' | 'cosmetic' | 'rule';

const MISS_LABEL: Record<Miss, string> = { below: 'Below the filter', above: 'Above the filter', cosmetic: 'Cosmetic only', rule: 'Outside the filter' };

const RISK_COLOR: Record<RiskLevel, string> = { high: 'charts.red', medium: 'charts.yellow', low: 'charts.green' };

export function relTime(iso: string): string {
  const s = (Date.now() - new Date(iso).getTime()) / 1000;
  const units: [number, string][] = [
    [60, 'second'],
    [60, 'minute'],
    [24, 'hour'],
    [7, 'day'],
    [4.35, 'week'],
    [12, 'month'],
    [Infinity, 'year'],
  ];
  let v = s;
  for (const [n, u] of units) {
    if (Math.abs(v) < n) {
      const r = Math.max(1, Math.round(v));
      return `${r} ${u}${r === 1 ? '' : 's'} ago`;
    }
    v /= n;
  }
  return '';
}

/** One-line summary of an active filter, e.g. `author: "alice" · include: "*.ts" · files: 2–5`. */
export function describeFilter(f: CommitFilter): string {
  const parts: string[] = [];
  const branches = (refs?: string[]) => branchRefs(refs).map(branchName).join(', ');
  if (branches(f.branches)) parts.push(`branch: ${branches(f.branches)}`);
  if (branches(f.excludeBranches)) parts.push(`not in branch: ${branches(f.excludeBranches)}`);
  if (f.hash?.trim()) parts.push(`hash: "${f.hash.trim()}"`);
  if (f.message?.trim()) parts.push(`message: "${f.message.trim()}"`);
  if (f.author?.trim()) parts.push(`author: "${f.author.trim()}"`);
  if (f.excludeAuthor?.trim()) parts.push(`not author: "${f.excludeAuthor.trim()}"`);
  const since = f.since?.trim();
  const until = f.until?.trim();
  if (since && until) parts.push(`date: ${since}..${until}`);
  else if (since) parts.push(`since: ${since}`);
  else if (until) parts.push(`until: ${until}`);
  if (f.path?.trim()) parts.push(`include: "${f.path.trim()}"`);
  if (f.excludePath?.trim()) parts.push(`exclude: "${f.excludePath.trim()}"`);
  const rangePart = (label: string, min?: number, max?: number) => {
    if (min !== undefined && max !== undefined) parts.push(min === max ? `${label}: ${min}` : `${label}: ${min}–${max}`);
    else if (min !== undefined) parts.push(`${label}: ≥${min}`);
    else if (max !== undefined) parts.push(`${label}: ≤${max}`);
  };
  rangePart('files', f.minFiles, f.maxFiles);
  rangePart('lines', f.minLines, f.maxLines);
  if (f.minRisk && f.maxRisk) parts.push(f.minRisk === f.maxRisk ? `risk: ${f.minRisk}` : `risk: ${f.minRisk}–${f.maxRisk}`);
  else if (f.minRisk) parts.push(`risk: ≥${f.minRisk}`);
  else if (f.maxRisk) parts.push(`risk: ≤${f.maxRisk}`);
  if (f.rule?.trim()) parts.push(`rule: "${f.rule.trim()}"`);
  if (f.hideCosmetic) parts.push('no cosmetic-only');
  return parts.join(' · ');
}

export class ChangesView implements vscode.TreeDataProvider<Node> {
  private emitter = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.emitter.event;
  private timer?: NodeJS.Timeout;
  private commitFilter: CommitFilter = {};

  constructor(
    private readonly getRoot: () => Promise<string | undefined>,
    private readonly isCommitCached?: (root: string, sha: string) => boolean,
    private readonly onCommitsListed?: (root: string, commits: CommitInfo[]) => void,
    private readonly commitMessages?: CommitMessages,
    private readonly risk?: RiskSource,
    private readonly logic?: LogicSource,
  ) {}

  private commitMessagesOn(): boolean {
    return !!this.commitMessages && this.commitMessages.mode() !== 'off';
  }

  get filter(): CommitFilter {
    return { ...this.commitFilter };
  }

  get filtered(): boolean {
    return hasCommitFilter(this.commitFilter);
  }

  /** Replace the commit filter and redraw at once (no debounce: the user is waiting for the result). */
  setFilter(filter: CommitFilter): void {
    const clean = (s?: string) => s?.trim() || undefined;
    const bound = (n?: number) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined);
    const branches = (refs?: string[]) => (branchRefs(refs).length ? branchRefs(refs) : undefined);
    this.commitFilter = {
      branches: branches(filter.branches),
      excludeBranches: branches(filter.excludeBranches),
      hash: clean(filter.hash),
      message: clean(filter.message),
      author: clean(filter.author),
      excludeAuthor: clean(filter.excludeAuthor),
      since: clean(filter.since),
      until: clean(filter.until),
      path: clean(filter.path),
      excludePath: clean(filter.excludePath),
      minFiles: bound(filter.minFiles),
      maxFiles: bound(filter.maxFiles),
      minLines: bound(filter.minLines),
      maxLines: bound(filter.maxLines),
      minRisk: isRiskLevel(filter.minRisk) ? filter.minRisk : undefined,
      maxRisk: isRiskLevel(filter.maxRisk) ? filter.maxRisk : undefined,
      rule: clean(filter.rule),
      hideCosmetic: filter.hideCosmetic === true || undefined,
    };
    clearTimeout(this.timer);
    this.emitter.fire();
  }

  refresh(): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.emitter.fire(), 1500);
  }

  async getChildren(el?: Node): Promise<Node[]> {
    const root = await this.getRoot();
    if (!root) return [];
    if (!el) {
      const count = await countWorkingChanges(root);
      const filtered = this.filtered;
      const risky = hasRiskFilter(this.commitFilter) && !!this.risk;
      const logical = hasLogicFilter(this.commitFilter) && !!this.logic;
      const scanned = risky || logical;
      const s = settings();
      let commits: CommitInfo[] = [];
      let listError: string | undefined;
      try {
        commits = await listCommits(
          root,
          scanned ? s.scanCount : s.commitCount,
          undefined,
          filtered ? this.commitFilter : undefined,
          scanned ? s.scanOrder : 'newest',
        );
      } catch (e) {
        listError = `Couldn't list commits: ${(e as Error).message.split('\n')[0]}`;
      }
      if (commits.length) this.onCommitsListed?.(root, commits);
      this.risk?.window(root, risky && !listError ? commits : undefined);
      this.logic?.window(root, logical && !listError ? commits : undefined);
      const nodes = commits.map((c) => this.commitNode(root, c, logical));
      if (scanned && commits.length) {
        const matches: Node[] = [];
        const unscanned: Node[] = [];
        const outside: Node[] = [];
        const misses = new Set<Miss>();
        for (const n of nodes) {
          const v = this.verdict(n, risky, logical);
          if (v === 'match') matches.push(n);
          else if (v === 'unknown') unscanned.push(n);
          else {
            outside.push(n);
            misses.add(v);
          }
        }
        this.risk?.summary(matches.length);
        const outsideLabel = misses.size === 1 ? MISS_LABEL[[...misses][0]] : 'Outside the filter';
        const busy = (risky && this.risk!.progress().scanning) || (logical && this.logic!.progress().scanning);
        return [
          ...(count ? [{ kind: 'working', count } as Node] : []),
          { kind: 'compare' },
          { kind: 'header', label: 'Matching commits' },
          { kind: 'filter', filter: this.filter },
          ...(matches.length ? matches : [{ kind: 'empty', label: busy ? 'No matches yet' : 'No scanned commit matches' } as Node]),
          ...(unscanned.length ? [{ kind: 'riskGroup', group: 'unscanned', label: 'Not scanned yet', commits: unscanned } as Node] : []),
          ...(outside.length ? [{ kind: 'riskGroup', group: 'outside', label: outsideLabel, commits: outside } as Node] : []),
        ];
      }
      this.risk?.summary(undefined);
      return [
        ...(count ? [{ kind: 'working', count } as Node] : []),
        { kind: 'compare' },
        { kind: 'header', label: filtered ? 'Matching commits' : 'Recent commits' },
        ...(filtered ? [{ kind: 'filter', filter: this.filter } as Node] : []),
        ...(commits.length
          ? nodes
          : [{ kind: 'empty', label: listError ?? (filtered ? 'No commits match the filter' : 'No commits yet'), error: !!listError } as Node]),
      ];
    }
    if (el.kind === 'riskGroup') return el.commits;
    if (el.kind === 'working' && this.commitMessages && this.commitMessagesOn()) {
      await this.commitMessages.sync(root);
      return COMMIT_MESSAGE_STYLES.map((style) => ({ kind: 'commitMessage', style }) as Node);
    }
    if (el.kind === 'commitMessage' && this.commitMessages) {
      const st = this.commitMessages.state(el.style);
      if (st.status !== 'ready') return [];
      return st.message
        .split('\n')
        .slice(1)
        .map((text, index) => ({ kind: 'commitBody', style: el.style, index, text }) as Node)
        .filter((n) => n.kind === 'commitBody' && n.text.trim());
    }
    return [];
  }

  private commitNode(root: string, c: CommitInfo, logical: boolean): Node {
    const risk = this.risk?.get(root, c.sha);
    const model = this.risk?.model();
    const logic = logical ? this.logic?.get(root, c.sha) : undefined;
    return {
      kind: 'commit',
      commit: c,
      cached: !!this.isCommitCached?.(root, c.sha),
      risk,
      stale: !!risk && isStaleRating(risk, model),
      scan: risk ? undefined : this.risk?.state(c.sha),
      ...(logical ? { logic, logicScan: logic ? undefined : this.logic?.state(c.sha) } : {}),
    };
  }

  /** Whether a commit passes every scanned condition: any miss puts it outside, else anything unscanned leaves it waiting. */
  private verdict(n: Node, risky: boolean, logical: boolean): 'match' | 'unknown' | Miss {
    if (n.kind !== 'commit') return 'unknown';
    const f = this.commitFilter;
    let unknown = false;
    if (risky) {
      if (!n.risk) unknown = true;
      else if (!riskMatches(n.risk.level, f.minRisk, f.maxRisk)) return riskSide(n.risk.level, f.minRisk);
    }
    if (logical) {
      if (!n.logic) unknown = true;
      else if (!logicMatches(n.logic, f)) return f.hideCosmetic && n.logic.cosmetic && n.logic.complete ? 'cosmetic' : 'rule';
    }
    return unknown ? 'unknown' : 'match';
  }

  /** The filter row's progress text and its context value, which picks its inline buttons (risk scans only). */
  private scanStatus(): { text: string; context: string } {
    const parts: string[] = [];
    let context = 'commitFilter';
    if (hasRiskFilter(this.commitFilter) && this.risk) {
      const p = this.risk.progress();
      const done = p.rated + p.skipped + p.failed;
      if (p.scanning) [context, parts[0]] = ['commitFilter:scanning', `rating ${done}/${p.total}`];
      else if (p.paused) [context, parts[0]] = ['commitFilter:paused', `paused at ${done}/${p.total}`];
      else if (p.waiting) [context, parts[0]] = ['commitFilter:waiting', `${p.waiting} not rated · ▶ to rate`];
      else parts.push(`rated ${p.rated}/${p.total}`);
    }
    if (hasLogicFilter(this.commitFilter) && this.logic) {
      const p = this.logic.progress();
      if (p.scanning) parts.push(`reading logic ${p.done + p.failed}/${p.total}`);
      else parts.push(`logic ${p.done}/${p.total}${p.failed ? ` · ${p.failed} failed` : ''}`);
    }
    return { text: parts.join(' · '), context };
  }

  getTreeItem(n: Node): vscode.TreeItem {
    switch (n.kind) {
      case 'working': {
        const t = new vscode.TreeItem(
          'Uncommitted changes',
          this.commitMessagesOn() ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None,
        );
        t.id = 'working'; // stable across refreshes so the expanded state is kept when the file count changes
        t.contextValue = 'working';
        t.description = `${n.count} file${n.count === 1 ? '' : 's'}`;
        t.iconPath = new vscode.ThemeIcon('diff-modified', new vscode.ThemeColor('gitDecoration.modifiedResourceForeground'));
        t.command = { command: 'prThis.reviewWorkingTree', title: 'Explain' };
        t.tooltip = 'Explain staged + unstaged + untracked changes';
        return t;
      }
      case 'commitMessage':
        return this.commitMessageItem(n.style);
      case 'commitBody': {
        const t = new vscode.TreeItem(n.text.trim());
        t.id = `commitBody:${n.style}:${n.index}`;
        t.tooltip = n.text;
        return t;
      }
      case 'compare': {
        const t = new vscode.TreeItem('Compare branches…');
        t.iconPath = new vscode.ThemeIcon('git-compare');
        t.command = { command: 'prThis.reviewRange', title: 'Compare' };
        t.tooltip = 'Explain everything on a branch since it diverged (PR-style)';
        return t;
      }
      case 'header': {
        const t = new vscode.TreeItem(n.label.toUpperCase());
        t.description = '';
        return t;
      }
      case 'filter': {
        const t = new vscode.TreeItem(describeFilter(n.filter));
        const status = this.scanStatus();
        t.id = 'filter';
        t.contextValue = status.context;
        t.description = status.text;
        t.iconPath = new vscode.ThemeIcon('filter-filled');
        t.command = { command: 'prThis.filterCommits', title: 'Edit Filter' };
        if (hasRiskFilter(n.filter) || hasLogicFilter(n.filter)) {
          const s = settings();
          const what = [
            ...(hasRiskFilter(n.filter) ? ['risk is rated by the AI'] : []),
            ...(hasLogicFilter(n.filter) ? ['logic is read by LogicDistillery, locally'] : []),
          ].join(' and ');
          t.tooltip =
            `${what[0].toUpperCase()}${what.slice(1)} for the ${s.scanOrder} ${s.scanCount} commits that match the rest of the filter ` +
            '(prThis.scan.count and prThis.scan.order). Commits move out of "Not scanned yet" as they are scanned. Click to change the filter.';
        } else {
          t.tooltip = 'Searching all history. Click to change the filter.';
        }
        return t;
      }
      case 'riskGroup': {
        const t = new vscode.TreeItem(n.label, vscode.TreeItemCollapsibleState.Collapsed);
        t.id = `riskGroup:${n.group}`; // keeps a group open across refreshes
        t.description = String(n.commits.length);
        t.iconPath = new vscode.ThemeIcon(n.group === 'unscanned' ? 'history' : 'eye-closed');
        t.tooltip =
          n.group === 'unscanned'
            ? 'Commits in the scan window not scanned yet. They move up as they are scanned.'
            : 'Scanned commits outside the filter.';
        return t;
      }
      case 'empty': {
        const t = new vscode.TreeItem(n.label);
        if (n.error) {
          t.iconPath = new vscode.ThemeIcon('error', new vscode.ThemeColor('list.errorForeground'));
          t.tooltip = n.label;
        }
        return t;
      }
      case 'commit': {
        const c = n.commit;
        const t = new vscode.TreeItem(c.subject || '(no message)');
        const r = n.risk;
        const scan = n.scan;
        const note = r ? ` · ${r.level} risk` : scan?.kind === 'queued' ? ' · queued' : scan?.kind === 'failed' ? ' · not rated' : scan?.kind === 'skipped' ? ' · nothing to rate' : n.cached ? ' · ready' : '';
        const lg = n.logic;
        const changes = lg ? logicChanges(lg) : [];
        const logicNote = lg
          ? lg.cosmetic
            ? ' · cosmetic'
            : changes.length
              ? ` · ${changes.length} logic change${changes.length === 1 ? '' : 's'}`
              : ''
          : n.logicScan?.kind === 'failed'
            ? ' · logic unavailable'
            : n.logicScan?.kind === 'queued' && !note
              ? ' · queued'
              : '';
        t.description = `${c.author} · ${relTime(c.date)}${note}${logicNote}`;
        t.iconPath = r
          ? new vscode.ThemeIcon(n.stale ? 'circle-outline' : 'circle-filled', new vscode.ThemeColor(RISK_COLOR[r.level]))
          : scan?.kind === 'failed'
            ? new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'))
            : scan?.kind === 'skipped'
              ? new vscode.ThemeIcon('circle-slash')
              : scan?.kind === 'queued'
                ? new vscode.ThemeIcon('circle-outline')
                : n.cached
                  ? new vscode.ThemeIcon('sparkle', new vscode.ThemeColor('charts.green'))
                  : new vscode.ThemeIcon('git-commit');
        const md = new vscode.MarkdownString(undefined, true);
        // appendText escapes Markdown, so subjects and author names render as written.
        md.appendMarkdown('**');
        md.appendText(c.subject || '(no message)');
        md.appendMarkdown('**\n\n');
        if (c.body) md.appendText(c.body + '\n\n');
        md.appendMarkdown(`\`${c.shortSha}\` · `);
        md.appendText(`${c.author} · ${new Date(c.date).toLocaleString()}`);
        if (r) {
          md.appendMarkdown(`\n\n**Risk: ${r.level}**`);
          for (const reason of r.reasons) {
            md.appendMarkdown('\n- ');
            md.appendText(reason);
          }
          if (n.stale) {
            md.appendMarkdown('\n\n');
            md.appendText(`Rated by ${modelLabel(r.model)}, not the model now in use.`);
          }
        } else if (scan?.kind === 'failed') {
          md.appendMarkdown('\n\n$(warning) ');
          md.appendText(`Couldn't rate the risk: ${scan.message}`);
        } else if (scan?.kind === 'skipped') {
          md.appendMarkdown('\n\nNothing to rate: the commit has no changes PR This can explain.');
        }
        if (lg) {
          if (lg.cosmetic) md.appendMarkdown('\n\n**Logic:** cosmetic only (layout or comments)');
          else if (changes.length) {
            md.appendMarkdown('\n\n**Logic changes**');
            for (const ch of changes.slice(0, 10)) {
              md.appendMarkdown('\n- ');
              md.appendText(`${ch.name} (${ch.change})`);
            }
            if (changes.length > 10) md.appendText(`\n…and ${changes.length - 10} more`);
          } else md.appendMarkdown('\n\n**Logic:** no rule changed in the files described');
          if (!lg.complete) {
            md.appendMarkdown('\n\n');
            md.appendText(`${lg.undescribed} file${lg.undescribed === 1 ? '' : 's'} couldn't be described (another language, a language turned off, excluded, or too large).`);
          }
        } else if (n.logicScan?.kind === 'failed') {
          md.appendMarkdown('\n\n$(warning) ');
          md.appendText(`Couldn't read the logic: ${n.logicScan.message}`);
        }
        md.appendMarkdown(n.cached ? '\n\n$(sparkle) Explanation cached — click to open instantly' : '\n\n$(telescope) Click to explain');
        t.tooltip = md;
        t.command = { command: 'prThis.reviewCommit', title: 'Explain', arguments: [c.sha] };
        return t;
      }
    }
  }

  private commitMessageItem(style: CommitMessageStyle): vscode.TreeItem {
    const name = style === 'detailed' ? 'Detailed commit message' : 'Condensed commit message';
    const st = this.commitMessages?.state(style) ?? { status: 'idle' as const };
    const t = new vscode.TreeItem(name);
    t.id = `commitMessage:${style}`;
    t.contextValue = `commitMessage:${st.status}`;
    switch (st.status) {
      case 'idle': {
        const background = this.commitMessages?.mode() === 'background';
        t.description = background ? 'queued' : 'click to generate';
        t.iconPath = new vscode.ThemeIcon('sparkle');
        t.command = { command: 'prThis.commitMessage.generate', title: 'Generate', arguments: [style] };
        t.tooltip = `Write a ${style === 'detailed' ? 'subject line plus a body explaining what changed and why' : 'one-line'} commit message for the staged changes (or all uncommitted changes when nothing is staged)`;
        break;
      }
      case 'pending':
        t.description = 'writing…';
        t.iconPath = new vscode.ThemeIcon('loading~spin');
        break;
      case 'error':
        t.description = 'failed · click to retry';
        t.iconPath = new vscode.ThemeIcon('warning', new vscode.ThemeColor('problemsWarningIcon.foreground'));
        t.command = { command: 'prThis.commitMessage.regenerate', title: 'Retry', arguments: [style] };
        t.tooltip = st.error;
        break;
      case 'ready': {
        const [subject, ...body] = st.message.split('\n');
        t.label = subject;
        t.description = style;
        t.iconPath = new vscode.ThemeIcon('sparkle', new vscode.ThemeColor('charts.green'));
        if (body.some((l) => l.trim())) t.collapsibleState = vscode.TreeItemCollapsibleState.Collapsed;
        t.command = { command: 'prThis.commitMessage.use', title: 'Use', arguments: [style] };
        const md = new vscode.MarkdownString();
        md.appendMarkdown(`**${name}**\n\n`);
        md.appendCodeblock(st.message, 'text');
        md.appendMarkdown('\nClick to put it in the Source Control commit box.');
        t.tooltip = md;
        break;
      }
    }
    return t;
  }
}
