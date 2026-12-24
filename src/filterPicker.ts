// The commit filter picker: what the Changes view's filter button and Filter Commits… open. Kept apart from
// extension.ts so tests can drive it.

import * as vscode from 'vscode';
import { settings } from './ai/config';
import { branchName, branchRefs, isHashPart, MIN_HASH_PART, type CommitFilter } from './core/git';
import { RISK_LEVELS, type RiskLevel } from './risk/index';

export interface FilterPickerDeps {
  /** The filter in force now. */
  current: CommitFilter;
  /** Whether any filter is set, which offers Clear filter. */
  filtered: boolean;
  apply: (filter: CommitFilter) => Promise<void>;
  /** Whether a logic filter can be used now (some LogicDistillery language is on); says why not when it can't. */
  logicReady: () => Promise<boolean>;
  /** The repository's local and remote branches, most recent first. */
  branches: () => Promise<{ ref: string; current: boolean }[]>;
}

/** Let the user set or change what the commit list is filtered by. */
export async function editCommitFilter(deps: FilterPickerDeps): Promise<void> {
  const current = { ...deps.current };
  type Item = vscode.QuickPickItem & { field?: keyof CommitFilter; clear?: boolean };
  const riskLabel = (min?: RiskLevel, max?: RiskLevel) =>
    min && max ? (min === max ? min : `${min}–${max}`) : min ? `≥ ${min}` : max ? `≤ ${max}` : '';
  const names = (refs?: string[]) => branchRefs(refs).map(branchName).join(', ');
  const items: Item[] = [
    { label: '$(git-branch) In branches…', description: names(current.branches), field: 'branches' },
    { label: '$(git-branch) NOT in branches…', description: names(current.excludeBranches), field: 'excludeBranches' },
    { label: '$(git-commit) Commit hash contains…', description: current.hash ?? '', field: 'hash' },
    { label: '$(comment) Commit message contains…', description: current.message ?? '', field: 'message' },
    { label: '$(person) Author contains…', description: current.author ?? '', field: 'author' },
    { label: '$(person) Author does NOT contain…', description: current.excludeAuthor ?? '', field: 'excludeAuthor' },
    { label: '$(calendar) Since date…', description: current.since ?? '', field: 'since' },
    { label: '$(calendar) Until date…', description: current.until ?? '', field: 'until' },
    { label: '$(file) Include file patterns…', description: current.path ?? '', field: 'path' },
    { label: '$(exclude) Exclude file patterns…', description: current.excludePath ?? '', field: 'excludePath' },
    {
      label: '$(arrow-up) Minimum files changed…',
      description: current.minFiles !== undefined ? `≥ ${current.minFiles}` : '',
      field: 'minFiles',
    },
    {
      label: '$(arrow-down) Maximum files changed…',
      description: current.maxFiles !== undefined ? `≤ ${current.maxFiles}` : '',
      field: 'maxFiles',
    },
    {
      label: '$(diff-added) Minimum lines changed…',
      description: current.minLines !== undefined ? `≥ ${current.minLines}` : '',
      field: 'minLines',
    },
    {
      label: '$(diff-removed) Maximum lines changed…',
      description: current.maxLines !== undefined ? `≤ ${current.maxLines}` : '',
      field: 'maxLines',
    },
    { label: '$(warning) Risk at least…', description: current.minRisk ? riskLabel(current.minRisk) : '', field: 'minRisk' },
    { label: '$(shield) Risk at most…', description: current.maxRisk ? riskLabel(undefined, current.maxRisk) : '', field: 'maxRisk' },
    { label: '$(symbol-method) Rule changed…', description: current.rule ?? '', field: 'rule' },
    {
      label: current.hideCosmetic ? '$(eye) Show cosmetic-only commits' : '$(eye-closed) Hide cosmetic-only commits',
      description: current.hideCosmetic ? 'hidden now' : '',
      field: 'hideCosmetic',
    },
  ];
  if (deps.filtered) items.push({ label: '$(clear-all) Clear filter', clear: true });
  const pick = await vscode.window.showQuickPick(items, { title: 'Filter commits', placeHolder: 'Narrow commits by…' });
  if (!pick) return;
  if (pick.clear) return deps.apply({});
  const field = pick.field!;
  if (field === 'hideCosmetic') {
    if (!current.hideCosmetic && !(await deps.logicReady())) return;
    await deps.apply({ ...current, hideCosmetic: !current.hideCosmetic });
    return;
  }
  if (field === 'branches' || field === 'excludeBranches') {
    const include = field === 'branches';
    // A branch on both sides would always leave nothing, so the other side's aren't offered.
    const other = new Set(include ? current.excludeBranches : current.branches);
    const chosen = new Set(current[field]);
    type BranchItem = vscode.QuickPickItem & { ref: string };
    const branches = (await deps.branches()).filter((b) => !other.has(b.ref));
    if (!branches.length) {
      vscode.window.showInformationMessage('PR This: there are no other branches to choose from.');
      return;
    }
    const choice = await vscode.window.showQuickPick<BranchItem>(
      branches
        .map((b) => ({
          label: `${b.ref.startsWith('refs/heads/') ? '$(git-branch)' : '$(cloud)'} ${branchName(b.ref)}`,
          description: b.current ? 'current' : '',
          ref: b.ref,
          picked: chosen.has(b.ref),
        }))
        .sort((a, b) => Number(b.picked) - Number(a.picked)),
      {
        canPickMany: true,
        title: include ? 'Commits in any of these branches' : 'Commits NOT in any of these branches',
        placeHolder: include
          ? 'Shown instead of the current branch. Choose none to go back to it.'
          : 'Hides every commit these branches contain, including history they share. Choose none to stop.',
      },
    );
    if (!choice) return;
    await deps.apply({ ...current, [field]: choice.length ? choice.map((c) => c.ref) : undefined });
    return;
  }
  if (field === 'rule' && !(await deps.logicReady())) return;
  if (field === 'minRisk' || field === 'maxRisk') {
    const isMin = field === 'minRisk';
    const other = isMin ? current.maxRisk : current.minRisk;
    const rank = (l: RiskLevel) => RISK_LEVELS.indexOf(l);
    type LevelItem = vscode.QuickPickItem & { level?: RiskLevel };
    const levels: LevelItem[] = [
      ...RISK_LEVELS.filter((l) => !other || (isMin ? rank(l) <= rank(other) : rank(l) >= rank(other)))
        .slice()
        .reverse()
        .map((l) => ({ label: l, description: current[field] === l ? 'current' : '', level: l })),
      { label: isMin ? 'Any (stop filtering by minimum risk)' : 'Any (stop filtering by maximum risk)' },
    ];
    const s = settings();
    const choice = await vscode.window.showQuickPick(levels, {
      title: isMin ? 'Risk at least' : 'Risk at most',
      placeHolder: `Rates the ${s.scanOrder} ${s.scanCount} commits matching the rest of the filter in the background`,
    });
    if (!choice) return;
    await deps.apply({ ...current, [field]: choice.level });
    return;
  }
  if (field === 'minFiles' || field === 'maxFiles' || field === 'minLines' || field === 'maxLines') {
    const isFiles = field === 'minFiles' || field === 'maxFiles';
    const isMin = field === 'minFiles' || field === 'minLines';
    const unit = isFiles ? 'files' : 'lines';
    const other = isFiles ? (isMin ? current.maxFiles : current.minFiles) : isMin ? current.maxLines : current.minLines;
    const raw = await vscode.window.showInputBox({
      title: `${isMin ? 'Minimum' : 'Maximum'} ${unit} changed`,
      prompt: `Leave empty to stop filtering by ${isMin ? 'minimum' : 'maximum'} ${isFiles ? 'file' : 'line'} count.`,
      placeHolder: isFiles ? (isMin ? 'e.g. 2' : 'e.g. 10') : isMin ? 'e.g. 20' : 'e.g. 200',
      value: current[field] !== undefined ? String(current[field]) : '',
      validateInput: (v) => {
        const t = v.trim();
        if (!t) return undefined;
        if (!/^\d+$/.test(t) || Number(t) < 1) return 'Enter a whole number (1 or greater), or leave empty to clear.';
        const n = Number(t);
        if (isMin && other !== undefined && n > other) return `Must be ≤ maximum ${unit} (${other}).`;
        if (!isMin && other !== undefined && n < other) return `Must be ≥ minimum ${unit} (${other}).`;
        return undefined;
      },
    });
    if (raw === undefined) return;
    const trimmed = raw.trim();
    await deps.apply({ ...current, [field]: trimmed ? Number(trimmed) : undefined });
    return;
  }
  const prompts: Record<
    'hash' | 'message' | 'author' | 'excludeAuthor' | 'since' | 'until' | 'path' | 'excludePath' | 'rule',
    { title: string; prompt: string; placeHolder: string; validateInput?: (v: string) => string | undefined }
  > = {
    hash: {
      title: 'Commit hash contains',
      prompt: `A full or partial commit hash (at least ${MIN_HASH_PART} characters), or several separated by commas. The whole history is searched. Leave empty to stop filtering by hash.`,
      placeHolder: 'e.g. 26f6cff, 4e937fc',
      validateInput: (v) => {
        const bad = v
          .split(',')
          .map((s) => s.trim())
          .filter((s) => s && !isHashPart(s));
        return bad.length ? `Not a commit hash part: ${bad.join(', ')}. Use ${MIN_HASH_PART} to 64 hex digits (0-9, a-f).` : undefined;
      },
    },
    rule: {
      title: 'Rule changed',
      prompt:
        `A rule or field whose logic the commit changed: a glob (*Fee*) or part of its qualified name (Fees.lateFee). LogicDistillery reads the ${settings().scanOrder} ${settings().scanCount} matching commits locally. Leave empty to stop filtering by rule.`,
      placeHolder: 'e.g. *Fee*, Fees.lateFee',
    },
    message: {
      title: 'Commit message contains',
      prompt: 'Case-insensitive, matched literally. Leave empty to stop filtering by message.',
      placeHolder: 'e.g. fix login, JIRA-123',
    },
    author: {
      title: 'Author contains',
      prompt: 'Case-insensitive substring of author name or email. Leave empty to stop filtering by author.',
      placeHolder: 'e.g. Jane, jane@example.com',
    },
    excludeAuthor: {
      title: 'Author does NOT contain',
      prompt: 'Comma-separated, case-insensitive substrings of author name or email; commits by any of them are left out. Leave empty to stop excluding authors.',
      placeHolder: 'e.g. dependabot, renovate[bot], jane@example.com',
    },
    since: {
      title: 'Commits on or after date',
      prompt: 'ISO date (YYYY-MM-DD) or relative git date. Leave empty to clear.',
      placeHolder: 'e.g. 2026-11-01, 7 days ago, yesterday',
    },
    until: {
      title: 'Commits on or before date',
      prompt: 'ISO date (YYYY-MM-DD) or relative git date. Leave empty to clear.',
      placeHolder: 'e.g. 2026-11-30, yesterday',
    },
    path: {
      title: 'Include file patterns',
      prompt: 'Comma-separated globs or path substrings (case-insensitive). Leave empty to stop filtering.',
      placeHolder: 'e.g. *.ts, src/ai/**, README',
    },
    excludePath: {
      title: 'Exclude file patterns',
      prompt: 'Comma-separated globs or path substrings to exclude (case-insensitive). Leave empty to stop excluding.',
      placeHolder: 'e.g. *.md, *.test.ts, docs/**',
    },
  };
  const meta = prompts[field];
  const value = await vscode.window.showInputBox({
    ...meta,
    value: current[field] ?? '',
  });
  if (value === undefined) return;
  await deps.apply({ ...current, [field]: value });
}
