import * as path from 'path';
import * as vscode from 'vscode';
import { Analyzer } from './ai/analyzer';
import { configureProvider, decisionEngineConfig, migrateScanSettings, prewarmContext, runContext, settings, shouldPrewarm, type RunContext } from './ai/config';
import { RelevanceScorer } from './ai/relevance';
import { BackgroundQueue, prewarmSessionFiles } from './ai/prewarm';
import { StaticAnalysis } from './staticAnalysis';
import { removeOldMetricsStorage } from './codeMetrics';
import { createLogicDistillery, enabledLanguages, migrateLanguageSettings } from './codeLogic';
import { ciBundles } from './ciConfig';
import { ChangesView, describeFilter } from './changesView';
import { CommitMessages, isCommitMessageStyle, pickCommitMessageStyle, type CommitMessageStyle } from './commitMessage';
import { cleanContext, type PrThisApi } from './api';
import { commitSession, type CommitFilter, defaultBaseBranch, hasRiskFilter, exactRepoRoot, findRepoRoot, listCommits, listRefs, rangeSession, workingSession } from './core/git';
import { LensPanel } from './panel';
import { allowExternalRoot, RefContentProvider, REF_SCHEME } from './refContent';
import type { ChangeSession, CommitInfo, Overview } from './shared/types';
import { modelLabel, modelSignature, RiskIndex, withRiskFloor } from './risk/index';
import { RiskScanner } from './risk/scan';
import { cosmeticOnly } from './risk/cosmetic';
import { editCommitFilter as editCommitFilter_ } from './filterPicker';
import { buildCommitLogic, LogicIndex, logicScope, noLogicChange } from './logic/history';
import { LogicScanner } from './logic/historyScan';
import { entryPseudocode, ruleAt, ruleHistory, type HistoryEntry } from './logic/ruleHistory';
import { LOGIC_LANGUAGE_LABELS, logicLanguageOf } from './logic/modules';
import { isSqlScript } from './shared/logic';
import { LogicHistoryView } from './logicHistoryView';
import { globToRegExp, isSecretPath } from './core/diff';
import { gitBlobSha } from './core/sides';
import { DependencyCheck } from './deps/service';

let lastRoot: string | undefined;

async function repoRoots(): Promise<string[]> {
  const roots = await Promise.all((vscode.workspace.workspaceFolders ?? []).map((f) => findRepoRoot(f.uri.fsPath)));
  return [...new Set(roots.filter((r): r is string => !!r))];
}

/** The repo of the active editor, else the last used repo, else the first. */
async function currentRoot(interactive: boolean): Promise<string | undefined> {
  const doc = vscode.window.activeTextEditor?.document;
  if (doc?.uri.scheme === 'file') {
    const r = await findRepoRoot(path.dirname(doc.uri.fsPath));
    if (r) return (lastRoot = r);
  }
  const roots = await repoRoots();
  if (lastRoot && roots.includes(lastRoot)) return lastRoot;
  if (roots.length <= 1 || !interactive) return (lastRoot = roots[0]);
  const pick = await vscode.window.showQuickPick(
    roots.map((r) => ({ label: path.basename(r), description: r, r })),
    { placeHolder: 'Choose a repository' },
  );
  return (lastRoot = pick?.r);
}

export function activate(ctx: vscode.ExtensionContext): PrThisApi {
  const bg = new BackgroundQueue();
  const analysis = new StaticAnalysis();
  const logicDistillery = createLogicDistillery(ctx);
  ctx.subscriptions.push(analysis, logicDistillery);
  removeOldMetricsStorage(ctx);
  void migrateLanguageSettings();
  void migrateScanSettings();
  const log = vscode.window.createOutputChannel('PR This', { log: true });
  ctx.subscriptions.push(log);
  const relevance = new RelevanceScorer(decisionEngineConfig, (level, message) => log[level](message));
  const cachedCommits = new Set<string>();
  const probedCommits = new Set<string>();
  let headTimer: NodeJS.Timeout | undefined;

  /** Signature of the provider and model now in use, so ratings from another model show as stale. */
  let currentModel: string | undefined;
  const refreshModel = async () => {
    try {
      currentModel = modelSignature((await runContext(ctx.secrets)).cfg);
    } catch {
      currentModel = undefined;
    }
    view.refresh();
  };

  /** Keep a commit's risk rating whenever its overview is produced or read, wherever that happens. */
  const recordRisk = async (session: ChangeSession, overview: Overview) => {
    if (session.scope.kind !== 'commit') return;
    try {
      riskIndex.record(session.repoRoot, session.scope.sha, overview.risk, modelSignature((await runContext(ctx.secrets)).cfg));
    } catch {
      /* no provider: nothing to attribute the rating to */
    }
  };

  const markOverviewCached = (session: ChangeSession, overview?: Overview) => {
    if (overview) void recordRisk(session, overview);
    if (session.scope.kind === 'commit') {
      const key = `${session.repoRoot}:${session.scope.sha}`;
      if (!cachedCommits.has(key)) {
        cachedCommits.add(key);
        view.refresh();
      }
    }
  };

  const probeVisibleCommits = async (root: string, commits: CommitInfo[]) => {
    const unprobed = commits.slice(0, 5).filter((c) => !probedCommits.has(`${root}:${c.sha}`));
    if (!unprobed.length) return;
    for (const c of unprobed) probedCommits.add(`${root}:${c.sha}`);
    try {
      const { cfg, maxChars, language, settings: s } = await runContext(ctx.secrets);
      let found = false;
      for (const c of unprobed) {
        const key = `${root}:${c.sha}`;
        if (cachedCommits.has(key)) continue;
        const session = await commitSession(root, c.sha, s.exclude, s.sendSecretFiles, { images: false });
        if (session.files.length && (await analyzer.hasOverview(session, cfg, { maxChars, language }))) {
          cachedCommits.add(key);
          found = true;
        }
      }
      if (found) view.refresh();
    } catch {
      /* provider not configured yet */
    }
  };

  const onCommitsListed = (root: string, commits: CommitInfo[]) => {
    void probeVisibleCommits(root, commits);
    const sha = commits[0]?.sha;
    if (!sha) return;
    const key = `${root}:${sha}`;
    if (cachedCommits.has(key)) return;
    clearTimeout(headTimer);
    headTimer = setTimeout(() => {
      bg.enqueue({
        id: `head:${key}`,
        key: `overview:${root}::${JSON.stringify({ kind: 'commit', sha })}`,
        run: async (signal) => {
          const pctx = await prewarmContext(ctx.secrets);
          if (!pctx || signal.aborted) return;
          const { cfg, maxChars, language, settings: s } = pctx;
          const session = await commitSession(root, sha, s.exclude, s.sendSecretFiles, { images: false });
          if (!session.files.length || signal.aborted) return;
          const already = await analyzer.hasOverview(session, cfg, { maxChars, language });
          const { overview } = await analyzer.overview(session, cfg, { maxChars, language, signal });
          if (signal.aborted) return;
          riskIndex.record(root, sha, overview.risk, modelSignature(cfg));
          cachedCommits.add(key);
          view.refresh();
          if (!already) {
            prewarmSessionFiles(bg, analyzer, session, overview, () => prewarmContext(ctx.secrets), 2, (file, sig) =>
              analysis.prepare(session, [file], { signal: sig }),
            );
          }
        },
      });
    }, 3000);
  };

  // The callbacks below refer to `view`, which exists before any of them can run.
  const analyzer = new Analyzer(vscode.Uri.joinPath(ctx.globalStorageUri, 'cache').fsPath, 2000, 30, () => view.refresh(), relevance);
  const commitMessages = new CommitMessages(ctx.secrets, analyzer, bg, () => view.refresh());

  const riskIndex = new RiskIndex(vscode.Uri.joinPath(ctx.globalStorageUri, 'risk', 'index.json').fsPath);
  // Known vulnerabilities in what a change brings in: off until the user turns it on (docs/design/dependency-vulnerabilities.md).
  const depsCheck = new DependencyCheck(ctx);
  ctx.subscriptions.push(depsCheck, LensPanel.useDependencyCheck(depsCheck), depsCheck.onDidChange(() => view.refresh()));

  // Commit logic summaries for the logic filters: local and free, so the scan never asks first.
  const logicIndex = new LogicIndex(vscode.Uri.joinPath(ctx.globalStorageUri, 'logic-history', 'index.json').fsPath);
  const logicSource = logicDistillery.source;
  const currentScope = () => logicScope(enabledLanguages(), settings().exclude);
  const indexedLogic = (root: string, sha: string) => logicIndex.get(root, sha, logicSource.version, currentScope());
  /** A commit's logic summary from the index, or built now and recorded. */
  const summaryFor = async (root: string, sha: string, signal?: AbortSignal) => {
    const known = indexedLogic(root, sha);
    if (known) return known;
    const scope = currentScope();
    const summary = await buildCommitLogic(logicSource, root, sha, { enabled: enabledLanguages(), exclude: settings().exclude, signal });
    if (!signal?.aborted) logicIndex.record(root, sha, logicSource.version, scope, summary);
    return summary;
  };
  let logicProgressShown = false;
  const logicScanner: LogicScanner = new LogicScanner({
    queue: bg,
    get: indexedLogic,
    build: async (root, sha, signal) => void (await summaryFor(root, sha, signal)),
    onChange: () => {
      if (logicScanner.progress().scanning && !logicProgressShown) {
        logicProgressShown = true;
        void vscode.window
          .withProgress({ location: { viewId: 'prThis.changes' } }, () => logicScanner.idle())
          .then(() => (logicProgressShown = false));
      }
      view.refresh();
    },
  });
  let scanProgressShown = false;
  const riskScanner: RiskScanner<RunContext> = new RiskScanner<RunContext>({
    queue: bg,
    index: riskIndex,
    context: async () => {
      try {
        return await runContext(ctx.secrets);
      } catch {
        return undefined;
      }
    },
    allowed: (c) => shouldPrewarm(c.settings.backgroundPrewarm, c.cfg),
    session: (root, sha) => commitSession(root, sha, settings().exclude, settings().sendSecretFiles, { images: false }),
    analyzer,
    cosmetic: (s, signal) => {
      // A commit already summarized for a logic filter needs no second look.
      const known = s.scope.kind === 'commit' ? indexedLogic(s.repoRoot, s.scope.sha) : undefined;
      return known ? Promise.resolve(noLogicChange(known)) : cosmeticOnly(logicDistillery.logic, s, enabledLanguages(), signal);
    },
    onChange: () => {
      const p = riskScanner.progress();
      void vscode.commands.executeCommand('setContext', 'prThis.riskScanning', p.scanning);
      void vscode.commands.executeCommand('setContext', 'prThis.riskScanPaused', p.paused);
      if (p.scanning && !scanProgressShown) {
        scanProgressShown = true;
        void vscode.window
          .withProgress({ location: { viewId: 'prThis.changes' } }, () => riskScanner.idle())
          .then(() => (scanProgressShown = false));
      }
      view.refresh();
    },
  });
  const view: ChangesView = new ChangesView(
    () => currentRoot(false),
    (root, sha) => cachedCommits.has(`${root}:${sha}`),
    onCommitsListed,
    commitMessages,
    {
      // A commit that brings in a known-vulnerable version is rated at least that high (shown and filtered, not stored).
      get: (root, sha) => withRiskFloor(riskIndex.get(root, sha), depsCheck.floor(root, sha)),
      model: () => currentModel,
      state: (sha) => riskScanner.state(sha),
      progress: () => riskScanner.progress(),
      window: (root, commits) => {
        if (!commits) {
          if (riskScanner.active) riskScanner.stop();
          bg.cancelPrefix('deps:');
          return;
        }
        riskScanner.sync(root, settings().scanOrder === 'oldest' ? [...commits].reverse() : commits);
        depsCheck.syncWindow(
          bg,
          root,
          commits.map((c) => c.sha),
          (r, sha) => commitSession(r, sha, settings().exclude, settings().sendSecretFiles, { images: false }),
          () => view.refresh(),
        );
      },
      summary: (matches) => {
        // Only called while listing commits, after `treeView` below exists.
        treeView.badge = matches ? { value: matches, tooltip: `${matches} commit${matches === 1 ? '' : 's'} match the filter` } : undefined;
      },
    },
    {
      get: indexedLogic,
      state: (sha) => logicScanner.state(sha),
      progress: () => logicScanner.progress(),
      window: (root, commits) => {
        if (!commits) {
          if (logicScanner.active) logicScanner.stop();
          return;
        }
        logicScanner.sync(root, settings().scanOrder === 'oldest' ? [...commits].reverse() : commits);
      },
    },
  );
  const treeView = vscode.window.createTreeView('prThis.changes', { treeDataProvider: view });
  void riskIndex.load().then(refreshModel);
  void logicIndex.load().then(() => view.refresh());
  ctx.subscriptions.push(
    treeView,
    commitMessages,
    { dispose: () => { clearTimeout(headTimer); bg.dispose(); void riskIndex.flush(); void logicIndex.flush(); } },
  );

  /**
   * Before a risk filter spends cloud requests, ask once per provider and model. Returns false when the user only
   * wants ratings PR This already has.
   */
  const approveRiskScan = async (): Promise<boolean> => {
    let rc: RunContext;
    try {
      rc = await runContext(ctx.secrets);
    } catch {
      return false;
    }
    if (shouldPrewarm(rc.settings.backgroundPrewarm, rc.cfg) || riskScanner.approved(rc.cfg)) return true;
    const n = rc.settings.scanCount;
    const scan = 'Rate Commits';
    const pick = await vscode.window.showInformationMessage(
      `Rate the risk of up to ${n} commits with ${modelLabel(modelSignature(rc.cfg))}?`,
      {
        modal: true,
        detail:
          `Commits already explained are free. Each other commit is one AI request to your provider, run in the background (prThis.scan.count is ${n}). ` +
          'Without rating, the filter uses only ratings PR This already has.',
      },
      scan,
      'Use Existing Ratings Only',
    );
    if (pick !== scan) return false;
    riskScanner.approve(rc.cfg);
    return true;
  };

  const applyCommitFilter = async (filter: CommitFilter) => {
    const before = view.filter;
    if (hasRiskFilter(filter) && (filter.minRisk !== before.minRisk || filter.maxRisk !== before.maxRisk)) await approveRiskScan();
    view.setFilter(filter);
    await vscode.commands.executeCommand('setContext', 'prThis.riskFiltered', hasRiskFilter(view.filter));
    treeView.description = view.filtered ? describeFilter(view.filter) : undefined;
    await vscode.commands.executeCommand('setContext', 'prThis.commitsFiltered', view.filtered);
  };

  // Rule history: the Logic History view, filled by Show Logic History.
  const historyView = new LogicHistoryView();
  const historyTree = vscode.window.createTreeView('prThis.logicHistory', { treeDataProvider: historyView });
  const pseudo = new Map<string, string>();
  const PSEUDO_SCHEME = 'prthis-pseudocode';
  ctx.subscriptions.push(
    historyTree,
    vscode.workspace.registerTextDocumentContentProvider(PSEUDO_SCHEME, { provideTextDocumentContent: (uri) => pseudo.get(uri.path) ?? '' }),
  );
  let historyRun: AbortController | undefined;
  let historyRoot: string | undefined;

  const showHistory = async (root: string, start: { rev: string; path: string; key: string; name: string }) => {
    historyRun?.abort();
    const run = (historyRun = new AbortController());
    historyRoot = root;
    historyView.set({ kind: 'loading', name: start.name, path: start.path, looked: 0 });
    await vscode.commands.executeCommand('setContext', 'prThis.logicHistoryShown', true);
    await vscode.commands.executeCommand('prThis.logicHistory.focus');
    try {
      const history = await vscode.window.withProgress({ location: { viewId: 'prThis.logicHistory' } }, () =>
        ruleHistory(root, start, {
          summary: summaryFor,
          signal: run.signal,
          onProgress: (looked) => run === historyRun && historyView.set({ kind: 'loading', name: start.name, path: start.path, looked }),
        }),
      );
      if (run === historyRun) historyView.set({ kind: 'done', history });
    } catch (e) {
      if (run === historyRun && !run.signal.aborted) historyView.set({ kind: 'error', name: start.name, message: (e as Error).message.split('\n')[0] });
    }
  };

  /** The rule under the cursor, from the file as it is in the editor now. */
  const historyAtCursor = async () => {
    const editor = vscode.window.activeTextEditor;
    if (!editor || editor.document.uri.scheme !== 'file') {
      vscode.window.showInformationMessage('PR This: put the cursor inside a function or method in a file of your repository.');
      return;
    }
    const file = editor.document.uri.fsPath;
    const root = await findRepoRoot(path.dirname(file));
    if (!root) {
      vscode.window.showInformationMessage('PR This: that file is not inside a git repository.');
      return;
    }
    const rel = path.relative(root, file).split(path.sep).join('/');
    let lang = logicLanguageOf(rel);
    // A script's dialect from its own text, as LogicDistillery decides; T-SQL when it shows none.
    if (lang && isSqlScript(rel) && enabledLanguages().size) lang = (await logicSource.distiller.sqlDialect(editor.document.getText()).catch(() => null)) ?? 'tsql';
    if (!lang) {
      vscode.window.showInformationMessage("PR This: LogicDistillery doesn't read this file's language.");
      return;
    }
    if (!(await logicFilterReady()) || !enabledLanguages().has(lang)) {
      if (enabledLanguages().size) vscode.window.showInformationMessage(`PR This: turn on ${LOGIC_LANGUAGE_LABELS[lang]} (${lang}) in prThis.logicDistillery.languages to see its rules' history.`);
      return;
    }
    if (isSecretPath(rel) || settings().exclude.some((g) => globToRegExp(g).test(rel))) {
      vscode.window.showInformationMessage('PR This: this file is excluded (prThis.excludeFromAI or a secrets file), so it is not read.');
      return;
    }
    try {
      const content = Buffer.from(editor.document.getText(), 'utf8');
      const ir = await logicSource.get(lang, gitBlobSha(content), rel, async () => content);
      const at = await ruleAt(logicSource, lang, ir, editor.selection.active.line + 1);
      if (!at) {
        vscode.window.showInformationMessage('PR This: put the cursor inside a function or method to see its history.');
        return;
      }
      await showHistory(root, { rev: 'HEAD', path: rel, ...at });
    } catch (e) {
      vscode.window.showErrorMessage(`PR This couldn't read the rule under the cursor: ${(e as Error).message.split('\n')[0]}`);
    }
  };

  /** The tree passes its node; the item's own command passes the entry. */
  const entryOf = (arg: unknown): HistoryEntry | undefined =>
    arg && typeof arg === 'object' && 'entry' in arg ? (arg as { entry: HistoryEntry }).entry : (arg as HistoryEntry | undefined);

  const comparePseudocode = async (arg: unknown) => {
    const e = entryOf(arg);
    if (!e?.commit || !historyRoot) return;
    try {
      const p = await vscode.window.withProgress({ location: { viewId: 'prThis.logicHistory' } }, () =>
        entryPseudocode(logicSource, historyRoot!, e, { enabled: enabledLanguages(), exclude: settings().exclude }),
      );
      if (!p.before && !p.after) {
        vscode.window.showInformationMessage("PR This: that version of the file couldn't be read, so there is no pseudocode to compare.");
        return;
      }
      const id = `${e.commit.sha}/${encodeURIComponent(e.key)}`;
      const name = e.name.replace(/[\\/]/g, '_');
      pseudo.set(`/${id}/before/${name}`, p.before ?? '');
      pseudo.set(`/${id}/after/${name}`, p.after ?? '');
      await vscode.commands.executeCommand(
        'vscode.diff',
        vscode.Uri.from({ scheme: PSEUDO_SCHEME, path: `/${id}/before/${name}` }),
        vscode.Uri.from({ scheme: PSEUDO_SCHEME, path: `/${id}/after/${name}` }),
        `${e.name}: ${e.change} in ${e.commit.shortSha} (pseudocode)`,
        { preview: true },
      );
    } catch (err) {
      vscode.window.showErrorMessage(`PR This couldn't compare the pseudocode: ${(err as Error).message.split('\n')[0]}`);
    }
  };

  /** Logic filters read only the languages turned on: with none, say so instead of scanning for nothing. */
  const logicFilterReady = async (): Promise<boolean> => {
    if (enabledLanguages().size) return true;
    const open = 'Open Settings';
    const pick = await vscode.window.showInformationMessage(
      'PR This: logic filters use LogicDistillery, which has no language turned on. Turn on the languages to read in prThis.logicDistillery.languages.',
      open,
    );
    if (pick === open) await vscode.commands.executeCommand('workbench.action.openSettings', 'prThis.logicDistillery.languages');
    return false;
  };

  const editCommitFilter = () =>
    editCommitFilter_({
      current: view.filter,
      filtered: view.filtered,
      apply: applyCommitFilter,
      logicReady: logicFilterReady,
      branches: async () => {
        const root = await currentRoot(false);
        const refs = root ? await listRefs(root) : [];
        return refs.filter((r) => r.kind !== 'tag').map((r) => ({ ref: `refs/${r.kind === 'local' ? 'heads' : 'remotes'}/${r.name}`, current: r.current }));
      },
    });

  const open = async (build: () => Promise<ChangeSession>, label: string, refresh = false) => {
    try {
      const session = await vscode.window.withProgress(
        { location: { viewId: 'prThis.changes' }, title: label },
        build,
      );
      if (!session.files.length) {
        vscode.window.showInformationMessage('No changes found to explain.');
        return;
      }
      for (const n of session.notices ?? []) void vscode.window.showWarningMessage(`PR This: ${n}`);
      LensPanel.show(ctx, analyzer, bg, analysis, logicDistillery.metrics, logicDistillery.logic, session, refresh, markOverviewCached);
    } catch (e) {
      vscode.window.showErrorMessage(`PR This: ${(e as Error).message}`);
    }
  };

  const rowTarget = async (arg: unknown): Promise<[string | undefined, CommitMessageStyle | undefined]> => {
    const style = isCommitMessageStyle(arg) ? arg : (arg as { style?: unknown } | undefined)?.style;
    return [await needRoot(), isCommitMessageStyle(style) ? style : undefined];
  };

  const needRoot = async () => {
    const root = await currentRoot(true);
    if (!root) vscode.window.showWarningMessage('PR This: open a folder inside a git repository first.');
    return root;
  };

  const pickCommitSha = async (root: string): Promise<string | undefined> => {
    // The picker still accepts a pasted SHA when the list can't be read.
    const commits = await listCommits(root, 200).catch((e: Error) => {
      vscode.window.showWarningMessage(`PR This: couldn't list commits: ${e.message.split('\n')[0]}`);
      return [];
    });
    type Item = vscode.QuickPickItem & { sha: string };
    const baseItems: Item[] = commits.map((c) => ({
      label: c.subject,
      description: `${c.shortSha} · ${c.author}`,
      detail: new Date(c.date).toLocaleString(),
      sha: c.sha,
    }));
    return new Promise<string | undefined>((resolve) => {
      const qp = vscode.window.createQuickPick<Item>();
      qp.placeholder = 'Pick a commit to explain (type to filter, or paste a SHA)';
      qp.matchOnDescription = true;
      qp.items = baseItems;
      let resolved = false;
      const done = (val?: string) => {
        if (resolved) return;
        resolved = true;
        qp.dispose();
        resolve(val);
      };
      qp.onDidChangeValue((val) => {
        const trimmed = val.trim();
        if (/^[0-9a-f]{7,40}$/i.test(trimmed)) {
          const exact = baseItems.find((i) => i.sha.startsWith(trimmed.toLowerCase()));
          if (!exact) {
            qp.items = [{ label: `$(git-commit) Explain commit ${trimmed}`, description: 'Pasted SHA', alwaysShow: true, sha: trimmed }, ...baseItems];
            return;
          }
        }
        if (qp.items.length !== baseItems.length) qp.items = baseItems;
      });
      qp.onDidAccept(() => {
        const sel = qp.selectedItems[0];
        if (sel) return done(sel.sha);
        const trimmed = qp.value.trim();
        if (/^[0-9a-f]{7,40}$/i.test(trimmed)) return done(trimmed);
      });
      qp.onDidHide(() => done(undefined));
      qp.show();
    });
  };

  const reviewCommit = async (sha?: string, root?: string) => {
    root ??= await needRoot();
    if (!root) return;
    if (!sha) {
      sha = await pickCommitSha(root);
    }
    if (!sha) return;
    const r = root;
    await open(() => commitSession(r, sha!, settings().exclude, settings().sendSecretFiles), 'Reading commit…');
  };

  const reviewRange = async () => {
    const root = await needRoot();
    if (!root) return;
    const refs = await listRefs(root);
    const def = await defaultBaseBranch(root);
    const current = refs.find((r) => r.current)?.name ?? 'HEAD';
    const icon = (k: string) => (k === 'local' ? '$(git-branch)' : k === 'remote' ? '$(cloud)' : '$(tag)');
    const items = (exclude?: string) =>
      refs
        .filter((r) => r.name !== exclude)
        .map((r) => ({ label: `${icon(r.kind)} ${r.name}`, description: r.current ? 'current' : r.name === def ? 'default' : '', name: r.name }));

    const headItems = [{ label: '$(git-commit) HEAD', description: `current (${current})`, name: 'HEAD' }, ...items()];
    const head = await vscode.window.showQuickPick(headItems, { title: 'Compare · 1/2', placeHolder: 'Branch with the changes (head)' });
    if (!head) return;
    const baseItems = items(head.name).sort((a, b) => (a.name === def ? -1 : b.name === def ? 1 : 0));
    const base = await vscode.window.showQuickPick(baseItems, { title: 'Compare · 2/2', placeHolder: `Base to compare ${head.name} against` });
    if (!base) return;
    await open(() => rangeSession(root, base.name, head.name, settings().exclude, settings().sendSecretFiles), 'Comparing…');
  };

  const reviewWorking = async () => {
    const root = await needRoot();
    if (!root) return;
    await open(() => workingSession(root, settings().exclude, settings().sendSecretFiles), 'Reading working tree…', true);
  };

  ctx.subscriptions.push(
    vscode.commands.registerCommand('prThis.open', async () => {
      const pick = await vscode.window.showQuickPick(
        [
          { label: '$(diff-modified) Uncommitted changes', id: 'w' },
          { label: '$(git-commit) A commit…', id: 'c' },
          { label: '$(git-compare) Branch comparison…', id: 'r' },
          { label: '$(sparkle) Generate a commit message for uncommitted changes…', id: 'm' },
        ],
        { placeHolder: 'What do you want to understand?' },
      );
      if (pick?.id === 'w') await reviewWorking();
      if (pick?.id === 'c') await reviewCommit();
      if (pick?.id === 'r') await reviewRange();
      if (pick?.id === 'm') await vscode.commands.executeCommand('prThis.generateCommitMessage');
    }),
    vscode.commands.registerCommand('prThis.reviewWorkingTree', reviewWorking),
    vscode.commands.registerCommand('prThis.reviewCommit', (sha?: string) => reviewCommit(typeof sha === 'string' ? sha : undefined)),
    vscode.commands.registerCommand('prThis.reviewRange', reviewRange),
    vscode.commands.registerCommand('prThis.reviewTimelineCommit', async (item: { id?: string; ref?: string }, uri?: vscode.Uri) => {
      const sha = item?.ref ?? item?.id;
      const root = uri ? await findRepoRoot(path.dirname(uri.fsPath)) : undefined;
      if (sha && /^[0-9a-f]{7,40}$/i.test(sha)) await reviewCommit(sha, root);
      else vscode.window.showWarningMessage('PR This: could not determine the commit for this timeline item.');
    }),
    // From the Source Control title bar the argument is the git SourceControl (rootUri); from a Changes / Staged
    // Changes header it is the resource group (find the repo from one of its files); from a keybinding it may be a style.
    vscode.commands.registerCommand('prThis.generateCommitMessage', async (arg?: unknown) => {
      const a = arg as { rootUri?: vscode.Uri; resourceStates?: { resourceUri?: vscode.Uri }[] } | undefined;
      const fileUri = a?.resourceStates?.find((r) => r.resourceUri?.scheme === 'file')?.resourceUri;
      const scmDir = a?.rootUri?.scheme === 'file' ? a.rootUri.fsPath : fileUri ? path.dirname(fileUri.fsPath) : undefined;
      const root = (scmDir && (await findRepoRoot(scmDir))) || (await needRoot());
      if (!root) return;
      const style = isCommitMessageStyle(arg) ? arg : await pickCommitMessageStyle();
      if (style) await commitMessages.generateAndUse(root, style);
    }),
    // Rows under "Uncommitted changes": clicks pass the style, inline actions pass the tree node.
    vscode.commands.registerCommand('prThis.commitMessage.use', async (arg?: unknown) => {
      const [root, style] = await rowTarget(arg);
      if (root && style) await commitMessages.generateAndUse(root, style);
    }),
    vscode.commands.registerCommand('prThis.commitMessage.generate', async (arg?: unknown) => {
      const [root, style] = await rowTarget(arg);
      if (root && style) await commitMessages.refreshRow(root, style, false);
    }),
    vscode.commands.registerCommand('prThis.commitMessage.regenerate', async (arg?: unknown) => {
      const [root, style] = await rowTarget(arg);
      if (root && style) await commitMessages.refreshRow(root, style, true);
    }),
    vscode.commands.registerCommand('prThis.commitMessage.copy', async (arg?: unknown) => {
      const [, style] = await rowTarget(arg);
      const st = style && commitMessages.state(style);
      if (st && st.status === 'ready') {
        await vscode.env.clipboard.writeText(st.message);
        vscode.window.showInformationMessage('PR This: commit message copied to the clipboard.');
      }
    }),
    vscode.commands.registerCommand('prThis.configureProvider', async () => {
      if (await configureProvider(ctx.secrets)) {
        LensPanel.broadcastProvider(ctx.secrets);
        void refreshModel();
      }
    }),
    vscode.commands.registerCommand('prThis.refreshCommits', () => view.refresh()),
    vscode.commands.registerCommand('prThis.filterCommits', () => editCommitFilter()),
    vscode.commands.registerCommand('prThis.clearCommitFilter', () => applyCommitFilter({})),
    vscode.commands.registerCommand('prThis.filterCommitsByFile', async (uri?: vscode.Uri) => {
      uri ??= vscode.window.activeTextEditor?.document.uri;
      if (uri?.scheme !== 'file') return;
      const root = await findRepoRoot(path.dirname(uri.fsPath));
      if (!root) {
        vscode.window.showWarningMessage('PR This: that file is not inside a git repository.');
        return;
      }
      const rel = path.relative(root, uri.fsPath).split(path.sep).join('/');
      await applyCommitFilter({ ...view.filter, path: rel });
      await vscode.commands.executeCommand('prThis.changes.focus');
    }),
    vscode.commands.registerCommand('prThis.riskScan.pause', () => riskScanner.pause()),
    vscode.commands.registerCommand('prThis.riskScan.resume', () => riskScanner.resume()),
    vscode.commands.registerCommand('prThis.riskScan.approve', async () => {
      if (await approveRiskScan()) riskScanner.resume();
    }),
    vscode.commands.registerCommand('prThis.showLogicHistory', async (arg?: { root: string; rev: string; path: string; key: string; name: string }) => {
      if (arg && typeof arg.root === 'string' && typeof arg.key === 'string') return showHistory(arg.root, arg);
      return historyAtCursor();
    }),
    vscode.commands.registerCommand('prThis.logicHistory.compare', comparePseudocode),
    vscode.commands.registerCommand('prThis.logicHistory.openCommit', (arg: unknown) => {
      const e = entryOf(arg);
      if (e?.commit) return vscode.commands.executeCommand('prThis.reviewCommit', e.commit.sha);
    }),
    vscode.commands.registerCommand('prThis.logicHistory.close', async () => {
      historyRun?.abort();
      historyView.set(undefined);
      await vscode.commands.executeCommand('setContext', 'prThis.logicHistoryShown', false);
    }),
    vscode.commands.registerCommand('prThis.manageVulnerabilityCheck', async () => depsCheck.manage(await currentRoot(false))),
    vscode.commands.registerCommand('prThis.clearCache', async () => {
      cachedCommits.clear();
      probedCommits.clear();
      await riskIndex.clear();
      riskScanner.reset();
      await logicIndex.clear();
      logicScanner.reset();
      await analyzer.clearCache();
      ciBundles.resetFetchCache();
      commitMessages.reset();
      vscode.window.showInformationMessage('PR This: explanation cache cleared.');
    }),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('prThis')) {
        commitMessages.reset();
        cachedCommits.clear();
        probedCommits.clear();
        LensPanel.broadcastProvider(ctx.secrets);
        riskScanner.reset();
        logicScanner.reset();
        void refreshModel();
      }
      if (['prThis.logicDistillery', 'prThis.metrics', 'prThis.logic'].some((k) => e.affectsConfiguration(k))) {
        LensPanel.remeasure();
        LensPanel.redistill();
      }
      if (e.affectsConfiguration('prThis.ci')) {
        ciBundles.resetFetchCache();
        LensPanel.reloadCi();
      }
    }),
    vscode.window.onDidChangeActiveTextEditor(async () => {
      const prev = lastRoot;
      const next = await currentRoot(false);
      if (next && next !== prev) view.refresh();
    }),
  );

  ctx.subscriptions.push(vscode.workspace.registerTextDocumentContentProvider(REF_SCHEME, new RefContentProvider()));

  // Refresh the tree when git state changes.
  const watcher = vscode.workspace.createFileSystemWatcher('**/.git/{HEAD,index,refs/heads/**}');
  watcher.onDidChange(() => view.refresh());
  watcher.onDidCreate(() => view.refresh());
  watcher.onDidDelete(() => view.refresh());
  ctx.subscriptions.push(watcher, vscode.workspace.onDidSaveTextDocument(() => view.refresh()));

  return {
    version: 1,
    async reviewRange(repoPath, base, head, options) {
      if (typeof repoPath !== 'string' || typeof base !== 'string' || typeof head !== 'string' || !base.trim() || !head.trim()) {
        throw new TypeError('PR This: reviewRange(repoPath, base, head) takes three non-empty strings.');
      }
      const root = await exactRepoRoot(repoPath);
      if (!root) throw new Error(`PR This: ${repoPath} is not the top folder of a git repository.`);
      if (!vscode.workspace.getWorkspaceFolder(vscode.Uri.file(root))) allowExternalRoot(root);
      const context = cleanContext(options?.context);
      await open(async () => {
        const session = await rangeSession(root, base.trim(), head.trim(), settings().exclude, settings().sendSecretFiles);
        return context ? { ...session, context } : session;
      }, 'Comparing…');
    },
  };
}

export function deactivate(): void {
  /* nothing */
}
