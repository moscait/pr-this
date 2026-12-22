import { randomBytes } from 'crypto';
import * as fs from 'fs/promises';
import * as path from 'path';
import * as vscode from 'vscode';
import { isExternalRoot, refUri } from './refContent';
import type { ChangeSession, CiAiOrigin, DiffFile, HostMessage, Overview } from './shared/types';
import type { CiAiBundle } from './shared/ciBundle';
import { parseWebviewMessage } from './shared/protocol';
import { Analyzer } from './ai/analyzer';
import { providerInfo, configureProvider, prewarmContext, runContext, settings } from './ai/config';
import { BackgroundQueue, prewarmSessionFiles } from './ai/prewarm';
import { overviewToMarkdown } from './ai/prompts';
import { ProviderError } from './ai/providers';
import { EMPTY_TREE, readImageRef, sameChange } from './core/git';
import { buildImageSide } from './core/image';
import type { StaticAnalysis } from './staticAnalysis';
import type { SessionMetrics } from './metrics/session';
import type { SessionLogic } from './logic/session';
import { SETTLE_TIMEOUT_MS } from './logic/session';
import { clearCiResults } from './ci/load';
import { ciBundles, ciReaderConfig } from './ciConfig';
import { dismissSuggestions, enableLanguages, enabledLanguages, LANGUAGES_SETTING, logicSuggest } from './codeLogic';
import type { DependencyCheck } from './deps/service';
import { dependencyReport } from './deps/session';
import { VULN_ID, type DependencyReport } from './shared/deps';

/** A webview panel showing one change session at all zoom levels. */
export class LensPanel {
  private static panels = new Map<string, LensPanel>();
  private overview?: Overview;
  private overviewCiAi?: CiAiOrigin;
  private overviewCtl?: AbortController;
  /** Set while an overview run is in flight (epoch ms), so a reloaded webview can resume its timer. */
  private overviewStartedAt?: number;
  private disposed = false;
  private fileCtl = new Map<string, AbortController>();
  private askCtl = new Map<string, AbortController>();
  private disposables: vscode.Disposable[] = [];
  private metricsCtl?: AbortController;
  private logicCtl?: AbortController;
  private ciCtl?: AbortController;
  private ciAi?: CiAiBundle;
  private ciReady: Promise<void> = Promise.resolve();
  private depsCtl?: AbortController;
  /** The open change's dependency changes, before any vulnerability check. */
  private depsReport?: { session: ChangeSession; report: DependencyReport };
  private lastDeps?: HostMessage;
  /** The vulnerability check, shared by every panel; set once at activation. */
  private static deps?: DependencyCheck;

  static useDependencyCheck(deps: DependencyCheck): vscode.Disposable {
    LensPanel.deps = deps;
    return deps.onDidChange(() => {
      for (const p of LensPanel.panels.values()) void p.prepareDeps(true);
    });
  }

  static show(
    ctx: vscode.ExtensionContext,
    analyzer: Analyzer,
    bg: BackgroundQueue,
    analysis: StaticAnalysis,
    metrics: SessionMetrics,
    logic: SessionLogic,
    session: ChangeSession,
    refresh = false,
    onOverviewCached?: (session: ChangeSession, overview?: Overview) => void,
  ): void {
    const existing = LensPanel.panels.get(session.id);
    if (existing) {
      existing.onOverviewCached = onOverviewCached ?? existing.onOverviewCached;
      existing.panel.reveal();
      if (refresh || !sameChange(existing.session, session)) existing.setSession(session);
      return;
    }
    const panel = vscode.window.createWebviewPanel('prThis.lens', LensPanel.tabTitle(session), vscode.ViewColumn.Active, {
      enableScripts: true,
      retainContextWhenHidden: true,
      localResourceRoots: [vscode.Uri.joinPath(ctx.extensionUri, 'dist', 'webview'), vscode.Uri.joinPath(ctx.extensionUri, 'media')],
    });
    LensPanel.panels.set(session.id, new LensPanel(ctx, analyzer, bg, analysis, metrics, logic, panel, session, onOverviewCached));
  }

  /** Measure open sessions again, e.g. after the user turned metrics on or off for a language. */
  static remeasure(): void {
    for (const p of LensPanel.panels.values()) void p.prepareMetrics();
  }

  /** Describe open sessions' logic again, e.g. after the user turned LogicDistillery on or off for a language. */
  static redistill(): void {
    for (const p of LensPanel.panels.values()) void p.prepareLogic();
  }

  /** Re-read CI bundles and fall back to local computation, e.g. after `prThis.ci.*` settings change. */
  static reloadCi(): void {
    for (const p of LensPanel.panels.values()) void p.prepareExact(true);
  }

  private static sendLogicConfigAll(): void {
    for (const p of LensPanel.panels.values()) void p.sendLogicConfig();
  }

  static broadcastProvider(secrets: vscode.SecretStorage): void {
    for (const p of LensPanel.panels.values()) void p.sendProvider(secrets);
  }

  private static tabTitle(s: ChangeSession): string {
    if (s.scope.kind === 'commit') return `Lens · ${s.scope.sha.slice(0, 7)}`;
    if (s.scope.kind === 'range') return `Lens · ${s.scope.head}`;
    return 'Lens · Working tree';
  }

  private constructor(
    private readonly ctx: vscode.ExtensionContext,
    private readonly analyzer: Analyzer,
    private readonly bg: BackgroundQueue,
    private readonly analysis: StaticAnalysis,
    private readonly metrics: SessionMetrics,
    private readonly logic: SessionLogic,
    private readonly panel: vscode.WebviewPanel,
    private session: ChangeSession,
    private onOverviewCached?: (session: ChangeSession, overview?: Overview) => void,
  ) {
    panel.iconPath = vscode.Uri.joinPath(ctx.extensionUri, 'media', 'icon.svg');
    panel.onDidDispose(() => this.dispose(), null, this.disposables);
    panel.webview.onDidReceiveMessage((raw: unknown) => this.onMessage(raw), null, this.disposables);
    void this.prepareDiagnostics();
    void this.prepareExact(false);
    void this.prepareDeps(false);
    vscode.languages.onDidChangeDiagnostics(
      (e) => {
        if (this.disposed) return;
        for (const uri of e.uris) {
          const f = this.fileAt(uri);
          if (f && this.analysis.refresh(this.session, f)) this.postDiagnostics(f);
        }
      },
      null,
      this.disposables,
    );
    vscode.workspace.onDidSaveTextDocument(
      (doc) => {
        const f = this.disposed ? undefined : this.fileAt(doc.uri);
        if (!f) return;
        // A working-tree diff was read when the Lens opened; after a save the file no longer matches it.
        if (this.session.scope.kind === 'working') this.analysis.markChanged(this.session, f, (x) => this.postDiagnostics(x));
        else void this.analysis.prepare(this.session, [f], { onChange: (x) => this.postDiagnostics(x) });
      },
      null,
      this.disposables,
    );
    panel.webview.html = this.html();
  }

  private fileAt(uri: vscode.Uri): DiffFile | undefined {
    if (uri.scheme !== 'file') return undefined;
    const rel = path.relative(this.session.repoRoot, uri.fsPath).split(path.sep).join('/');
    return this.session.files.find((x) => x.path === rel);
  }

  private postDiagnostics(f: DiffFile): void {
    if (this.session.files.includes(f)) {
      this.post({ type: 'file:diagnostics', path: f.path, diagnostics: f.diagnostics ?? [], status: f.diagnosticsStatus });
    }
  }

  /** Analyse every changed file in the background as soon as the session opens, so results are ready before the user drills in. */
  private async prepareDiagnostics(): Promise<void> {
    try {
      await this.analysis.prepare(this.session, this.session.files, { onChange: (f) => this.postDiagnostics(f) });
    } catch {
      /* static analysis is best-effort */
    }
  }

  private postMetrics(f: DiffFile): void {
    if (this.session.files.includes(f)) {
      this.post({ type: 'file:metrics', path: f.path, metrics: f.metrics, status: f.metricsStatus ?? 'unavailable', note: f.metricsNote, source: f.metricsSource });
    }
  }

  /** Measure code metrics for both sides of every file in a language the user turned metrics on for. */
  private async prepareMetrics(): Promise<void> {
    this.metricsCtl?.abort();
    const ctl = (this.metricsCtl = new AbortController());
    const session = this.session;
    try {
      await this.metrics.measure(session, {
        enabled: enabledLanguages(),
        signal: ctl.signal,
        onChange: (f) => {
          if (!ctl.signal.aborted && this.session === session) this.postMetrics(f);
        },
      });
    } catch {
      /* metrics are best-effort */
    }
  }

  private postLogic(f: DiffFile): void {
    if (this.session.files.includes(f)) {
      this.post({ type: 'file:logic', path: f.path, logic: f.logic, language: f.logicLanguage, status: f.logicStatus, note: f.logicNote, source: f.logicSource });
    }
  }

  /**
   * Checks for a verified PR This CI bundle first (instant exact results, even for languages the reviewer has off),
   * then runs local logic/metrics only for any remaining files in languages the reviewer turned on.
   */
  private prepareExact(reloadCi: boolean): Promise<void> {
    this.ciCtl?.abort();
    const ctl = (this.ciCtl = new AbortController());
    const session = this.session;
    const run = (async () => {
      try {
        const hadCiOverview = !!this.overviewCiAi;
        if (reloadCi) {
          this.ciAi = undefined;
          const { clearedLogic, clearedMetrics } = clearCiResults(session);
          this.post({ type: 'session:ci', ci: undefined });
          for (const f of clearedLogic) this.postLogic(f);
          for (const f of clearedMetrics) this.postMetrics(f);
        }
        const loaded = await ciBundles.load(session, ciReaderConfig(session.repoRoot));
        if (ctl.signal.aborted || this.session !== session || this.disposed) return;
        this.ciAi = loaded.ai;
        if (loaded.bundle && (loaded.appliedLogic.length || loaded.appliedMetrics.length)) {
          this.post({ type: 'session:ci', ci: session.ci });
          for (const f of loaded.appliedLogic) this.postLogic(f);
          for (const f of loaded.appliedMetrics) this.postMetrics(f);
        }
        if (reloadCi && (hadCiOverview || loaded.ai?.overview)) {
          void this.runOverview(false);
        }
      } catch {
        /* CI bundle lookup is best-effort; fall back to local computation */
      }
      if (ctl.signal.aborted || this.session !== session || this.disposed) return;
      void this.prepareMetrics();
      void this.prepareLogic();
    })();
    this.ciReady = run;
    return run;
  }

  /** Waits briefly for any in-flight CI bundle check so AI prompts see CI facts before starting. */
  private async waitForCi(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) return;
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    await Promise.race([
      this.ciReady,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, SETTLE_TIMEOUT_MS);
        onAbort = resolve;
        signal?.addEventListener('abort', onAbort, { once: true });
      }),
    ]);
    clearTimeout(timer);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }

  /** Describe the business rules each change touches, for files in a language the user turned LogicDistillery on for. */
  private async prepareLogic(): Promise<void> {
    this.logicCtl?.abort();
    const ctl = (this.logicCtl = new AbortController());
    const session = this.session;
    const enabled = enabledLanguages();
    void this.sendLogicConfig();
    try {
      await this.logic.distill(session, {
        enabled,
        callers: { exclude: settings().exclude },
        signal: ctl.signal,
        onChange: (f) => {
          if (!ctl.signal.aborted && this.session === session) this.postLogic(f);
        },
      });
    } catch {
      /* logic facts are best-effort */
    }
  }

  /**
   * The change's dependency changes (read locally), then, only when the vulnerability check is on for this
   * repository, their known vulnerabilities. `again` reuses the dependency changes and only checks again.
   */
  private async prepareDeps(again: boolean): Promise<void> {
    const deps = LensPanel.deps;
    if (!deps) return;
    this.depsCtl?.abort();
    const ctl = (this.depsCtl = new AbortController());
    const session = this.session;
    const root = session.repoRoot;
    let report: DependencyReport;
    try {
      report = again && this.depsReport?.session === session ? this.depsReport.report : await dependencyReport(session);
    } catch {
      report = { files: [], changes: [], unpinned: [] };
    }
    if (ctl.signal.aborted || this.session !== session) return;
    this.depsReport = { session, report };
    const privateSent = deps.settings().privatePackages === 'send';
    if (!report.files.length) {
      this.postDeps({ type: 'deps', report, check: { status: 'off', reason: 'setting', offer: false }, preview: { send: [], keep: [] }, privateSent });
      return;
    }
    if (deps.enabled && !deps.isRepoOff(root) && report.changes.some((c) => c.to)) {
      this.postDeps({ type: 'deps', report, check: { status: 'pending' }, preview: deps.preview(report), privateSent });
    }
    try {
      const sha = session.scope.kind === 'commit' ? session.scope.sha : undefined;
      const r = await deps.check(root, report, ctl.signal, sha);
      if (ctl.signal.aborted || this.session !== session) return;
      this.postDeps({ type: 'deps', report: { ...report, changes: r.changes }, check: r.check, preview: r.preview, privateSent });
    } catch {
      /* aborted: a newer check is on its way */
    }
  }

  private postDeps(m: HostMessage): void {
    this.lastDeps = m;
    this.post(m);
  }

  /** The languages turned on, and what the suggestion banner may offer. */
  private async sendLogicConfig(): Promise<void> {
    const languages = [...enabledLanguages()];
    const suggest = await logicSuggest(this.ctx, (l) => this.logic.isDownloaded(l));
    this.post({ type: 'logic:config', languages, suggest });
  }

  private post(m: HostMessage): void {
    if (this.disposed) return;
    try {
      void this.panel.webview.postMessage(m).then(undefined, () => undefined);
    } catch {
      /* panel already disposed */
    }
  }

  private setSession(s: ChangeSession): void {
    this.bg.cancelPrefix(`file:${this.session.id}:`);
    for (const c of this.fileCtl.values()) c.abort();
    this.fileCtl.clear();
    for (const c of this.askCtl.values()) c.abort();
    this.askCtl.clear();
    this.session = s;
    this.ciAi = undefined;
    this.overviewCiAi = undefined;
    void this.prepareDiagnostics();
    void this.prepareExact(false);
    this.lastDeps = undefined;
    void this.prepareDeps(false);
    this.overview = undefined;
    this.post({ type: 'session', session: s });
    void this.runOverview(false);
  }

  private async sendProvider(secrets: vscode.SecretStorage): Promise<void> {
    this.post({ type: 'provider', provider: await providerInfo(secrets) });
  }

  private async onMessage(raw: unknown): Promise<void> {
    const m = parseWebviewMessage(raw);
    if (!m) return;
    switch (m.type) {
      case 'ready':
        this.post({ type: 'session', session: this.session });
        void this.sendLogicConfig();
        void this.sendProvider(this.ctx.secrets);
        if (this.lastDeps) this.post(this.lastDeps);
        // 'ready' can arrive more than once (handshake retry, webview reload). Never abort an
        // in-flight run for it: local models can spend minutes on prompt processing.
        if (this.overview) this.post({ type: 'overview', overview: this.overview, cached: true, ...(this.overviewCiAi ? { ciAi: this.overviewCiAi } : {}) });
        else if (this.overviewStartedAt) this.post({ type: 'overview:start', startedAt: this.overviewStartedAt });
        else void this.runOverview(false);
        break;
      case 'regenerate':
        void this.runOverview(true);
        break;
      case 'explainFile':
        void this.runFile(m.path, !!m.force);
        break;
      case 'loadImage':
        void this.loadImage(m.path);
        break;
      case 'openDiff':
        await this.openDiff(m.path);
        break;
      case 'openFile':
        await this.openFile(m.path, m.line, m.side);
        break;
      case 'configureProvider':
        if (await configureProvider(this.ctx.secrets)) {
          LensPanel.broadcastProvider(this.ctx.secrets);
          if (!this.overview) void this.runOverview(false);
        }
        break;
      case 'openLogicSettings':
        await vscode.commands.executeCommand('workbench.action.openSettings', LANGUAGES_SETTING);
        break;
      case 'logic:enable':
        // Changing the setting describes every open change again (see onDidChangeConfiguration).
        await enableLanguages(m.languages).catch((e: unknown) => {
          vscode.window.showErrorMessage(`PR This couldn't turn LogicDistillery on: ${e instanceof Error ? e.message : String(e)}`);
          void this.sendLogicConfig(); // lets the banner's button be used again
        });
        break;
      case 'logic:history':
        // From the change's newer side; uncommitted changes start from HEAD.
        await vscode.commands.executeCommand('prThis.showLogicHistory', {
          root: this.session.repoRoot,
          rev: this.session.rightRef ?? 'HEAD',
          path: m.path,
          key: m.key,
          name: m.name,
        });
        break;
      case 'logic:dismiss':
        await dismissSuggestions(this.ctx, m.languages);
        LensPanel.sendLogicConfigAll();
        break;
      case 'deps:enable':
        // Changing the setting checks every open change again (DependencyCheck.onDidChange).
        await LensPanel.deps?.enable(this.session.repoRoot);
        break;
      case 'deps:dismiss':
        await LensPanel.deps?.dismiss();
        break;
      case 'deps:turnOff':
        await LensPanel.deps?.turnOff();
        break;
      case 'deps:repoOff':
        await LensPanel.deps?.setRepoOff(this.session.repoRoot, true);
        break;
      case 'deps:retry':
        void this.prepareDeps(true);
        break;
      case 'deps:manage':
        await LensPanel.deps?.manage(this.session.repoRoot);
        break;
      case 'deps:advisory':
        // Built from the id, never from a link in OSV's answer.
        if (VULN_ID.test(m.id)) await vscode.env.openExternal(vscode.Uri.parse(`https://osv.dev/vulnerability/${encodeURIComponent(m.id)}`));
        break;
      case 'copyMarkdown':
        if (this.overview) {
          await vscode.env.clipboard.writeText(overviewToMarkdown(this.session, this.overview));
          vscode.window.setStatusBarMessage('$(check) Review summary copied as Markdown', 3000);
        }
        break;
      case 'ask':
        void this.runAsk(m.id, m.history, m.question, m.path);
        break;
      case 'cancelAsk':
        this.askCtl.get(m.id)?.abort();
        break;
    }
  }

  private errorMessage(e: unknown, aborted = false): string {
    if (e instanceof ProviderError) return e.message;
    const err = e as Error | undefined;
    // An abort we did not ask for, or the response stream dying mid-read (undici reports "terminated").
    if (aborted || err?.name === 'AbortError' || /terminated|aborted|socket|ECONNRESET/i.test(err?.message ?? '')) {
      return 'The request was cancelled before the model finished. Local models can take minutes to read a large diff — press Retry to start again.';
    }
    return err?.message ?? String(e);
  }

  private async runOverview(force: boolean): Promise<void> {
    this.overviewCtl?.abort();
    const ctl = (this.overviewCtl = new AbortController());
    if (!this.session.files.length) {
      this.post({ type: 'overview:error', message: 'There are no changes to explain.' });
      return;
    }
    const startedAt = (this.overviewStartedAt = Date.now());
    const session = this.session;
    this.post({ type: 'overview:start', startedAt });
    try {
      if (!force) {
        await this.waitForCi(ctl.signal);
        if (ctl.signal.aborted || this.session !== session) return;
        if (this.ciAi?.overview) {
          this.overview = this.ciAi.overview;
          this.overviewCiAi = this.ciAi.origin;
          this.post({ type: 'overview', overview: this.ciAi.overview, cached: true, ciAi: this.ciAi.origin });
          this.onOverviewCached?.(this.session, this.ciAi.overview);
          return;
        }
      }
      this.overviewCiAi = undefined;
      const { overview, cached } = await this.bg.runInteractive(
        async () => {
          const { cfg, maxChars, language } = await runContext(this.ctx.secrets);
          let last = 0;
          return this.analyzer.overview(this.session, cfg, {
            maxChars,
            language,
            force,
            signal: ctl.signal,
            // Ground a too-large overview in the logic facts when they are on their way (bounded wait per file).
            factsSettled: async () => {
              await this.waitForCi(ctl.signal);
              await Promise.all(this.session.files.map((f) => this.logic.settled(f, ctl.signal)));
            },
            onProgress: (chars, partial) => {
              if (chars - last > 64) {
                last = chars;
                this.post({ type: 'overview:progress', chars, partial });
              }
            },
          });
        },
        force ? undefined : `overview:${this.session.id}`,
      );
      if (ctl.signal.aborted) return;
      this.overview = overview;
      this.post({ type: 'overview', overview, cached });
      this.onOverviewCached?.(this.session, overview);
      this.scheduleFilePrewarm(overview);
    } catch (e) {
      // A run replaced by a newer one reports nothing: the newer run owns the UI now.
      if (this.overviewCtl !== ctl || this.disposed) return;
      this.post({ type: 'overview:error', message: this.errorMessage(e, ctl.signal.aborted) });
    } finally {
      if (this.overviewCtl === ctl) this.overviewStartedAt = undefined;
    }
  }

  private scheduleFilePrewarm(overview: Overview): void {
    const session = this.session;
    prewarmSessionFiles(
      this.bg,
      this.analyzer,
      session,
      overview,
      async () => {
        if (this.disposed || this.session !== session) return undefined;
        return prewarmContext(this.ctx.secrets);
      },
      3,
      async (file, signal) => {
        await this.analysis.prepare(session, [file], { signal, onChange: (f) => this.postDiagnostics(f) });
        // Explain with the file's logic facts when they are on their way (bounded wait; see SessionLogic.settled).
        await this.waitForCi(signal);
        await this.logic.settled(file, signal);
      },
    );
  }

  private async runFile(p: string, force: boolean): Promise<void> {
    const session = this.session;
    const f = session.files.find((x) => x.path === p);
    if (!f || (this.fileCtl.has(p) && !force)) return;
    this.fileCtl.get(p)?.abort();
    const ctl = new AbortController();
    this.fileCtl.set(p, ctl);
    this.post({ type: 'file:start', path: p, startedAt: Date.now() });
    try {
      if (!force) {
        await this.waitForCi(ctl.signal);
        if (this.session === session && !ctl.signal.aborted && this.ciAi?.files?.[p]) {
          this.post({ type: 'file', path: p, detail: this.ciAi.files[p], ciAi: this.ciAi.origin });
          return;
        }
      }
      const detail = await this.bg.runInteractive(
        async () => {
          // Usually settled already (analysis starts when the panel opens); waits at most a few seconds otherwise.
          await this.analysis.prepare(session, [f], { signal: ctl.signal, onChange: (x) => this.postDiagnostics(x) }).catch(() => undefined);
          await this.waitForCi(ctl.signal);
          await this.logic.settled(f, ctl.signal);
          const { cfg, maxChars, language } = await runContext(this.ctx.secrets);
          let last = 0;
          return this.analyzer.fileDetail(session, f, this.overview, cfg, {
            maxChars,
            language,
            force,
            signal: ctl.signal,
            onProgress: (chars) => {
              if (chars - last > 64 && this.session === session) {
                last = chars;
                this.post({ type: 'file:progress', path: p, chars });
              }
            },
          });
        },
        force ? undefined : `file:${session.id}:${p}`,
      );
      if (this.session === session && !ctl.signal.aborted) {
        this.post({ type: 'file', path: p, detail });
      }
    } catch (e) {
      if (this.fileCtl.get(p) === ctl && this.session === session && !this.disposed) {
        this.post({ type: 'file:error', path: p, message: this.errorMessage(e, ctl.signal.aborted) });
      }
    } finally {
      if (this.fileCtl.get(p) === ctl) this.fileCtl.delete(p);
    }
  }

  private async loadImage(filePath: string): Promise<void> {
    const session = this.session;
    const file = session.files.find((f) => f.path === filePath);
    if (!file || !file.image) return;
    const oldP = file.oldPath ?? file.path;
    const [beforeRes, afterRes] = await Promise.all([
      file.status === 'added' ? Promise.resolve(undefined) : readImageRef(session.repoRoot, session.leftRef, oldP),
      file.status === 'deleted' ? Promise.resolve(undefined) : readImageRef(session.repoRoot, session.rightRef, file.path),
    ]);
    const before = beforeRes ? buildImageSide(beforeRes.buf, oldP, true, beforeRes.bytes, beforeRes.unavailable) : undefined;
    const after = afterRes ? buildImageSide(afterRes.buf, file.path, true, afterRes.bytes, afterRes.unavailable) : undefined;
    if (this.session === session && (before || after)) {
      this.post({ type: 'file:image', path: filePath, image: { before, after } });
    }
  }

  private async runAsk(id: string, history: { role: 'user' | 'assistant'; content: string }[], q: string, p?: string): Promise<void> {
    const ctl = new AbortController();
    this.askCtl.set(id, ctl);
    try {
      await this.bg.runInteractive(async () => {
        const { cfg, maxChars, language } = await runContext(this.ctx.secrets);
        const file = p ? this.session.files.find((f) => f.path === p) : undefined;
        if (file) await this.logic.settled(file, ctl.signal);
        await this.analyzer.ask(this.session, this.overview, file, history, q, cfg, {
          maxChars,
          language,
          signal: ctl.signal,
          onDelta: (text) => this.post({ type: 'ask:chunk', id, text }),
        });
      });
      this.post({ type: 'ask:done', id });
    } catch (e) {
      if (ctl.signal.aborted) this.post({ type: 'ask:done', id });
      else this.post({ type: 'ask:error', id, message: this.errorMessage(e) });
    } finally {
      this.askCtl.delete(id);
    }
  }

  // --- editor integration -------------------------------------------------

  private gitUri(rel: string, ref: string): vscode.Uri {
    if (isExternalRoot(this.session.repoRoot)) return refUri(this.session.repoRoot, rel, ref);
    const abs = path.join(this.session.repoRoot, rel);
    return vscode.Uri.file(abs).with({ scheme: 'git', query: JSON.stringify({ path: abs, ref }) });
  }

  /** Whether `rel` holds a caller found for one of this session's changed rules, on `side`. */
  private isCallerPath(rel: string, side: 'old' | 'new'): boolean {
    const want = side === 'old' ? 'before' : 'after';
    return this.session.files.some((f) => f.logic?.rules.some((r) => r.callers?.side === want && [...r.callers.callers, ...(r.callers.unresolved ?? [])].some((c) => c.path === rel)));
  }

  private isSafeRepoPath(rel: string): boolean {
    const root = path.resolve(this.session.repoRoot);
    const resolved = path.resolve(root, rel);
    return resolved.startsWith(root + path.sep);
  }

  /**
   * The working-tree file for `rel`, or undefined when a symlink (the file itself or a folder on its path)
   * leads outside the repository. A missing file is allowed: there is nothing to follow.
   */
  private async workingFileUri(rel: string): Promise<vscode.Uri | undefined> {
    const full = path.join(this.session.repoRoot, rel);
    try {
      const [root, real] = await Promise.all([fs.realpath(this.session.repoRoot), fs.realpath(full)]);
      if (!real.startsWith(root + path.sep)) {
        vscode.window.setStatusBarMessage(`$(warning) ${rel} is a link to a file outside the repository, so it was not opened`, 5000);
        return undefined;
      }
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== 'ENOENT') return undefined;
    }
    return vscode.Uri.file(full);
  }

  private async openDiff(rel: string): Promise<void> {
    const f = this.session.files.find((x) => x.path === rel);
    if (!f || !this.isSafeRepoPath(f.path) || (f.oldPath && !this.isSafeRepoPath(f.oldPath))) return;
    await vscode.extensions.getExtension('vscode.git')?.activate();
    const s = this.session;
    const right = s.rightRef ? this.gitUri(f.path, s.rightRef) : await this.workingFileUri(f.path);
    if (!right) return;
    const title = `${path.basename(f.path)} (${s.scope.kind === 'working' ? 'Working Tree' : (s.rightRef ?? '').slice(0, 7)})`;
    if (f.status === 'added' || s.leftRef === EMPTY_TREE) {
      await vscode.commands.executeCommand('vscode.open', right, { preview: true });
      return;
    }
    const left = this.gitUri(f.oldPath ?? f.path, s.leftRef);
    if (f.status === 'deleted') {
      await vscode.commands.executeCommand('vscode.open', left, { preview: true });
      return;
    }
    await vscode.commands.executeCommand('vscode.diff', left, right, title, { preview: true });
  }

  private async openFile(rel: string, line?: number, side: 'old' | 'new' = 'new'): Promise<void> {
    // A changed file, or a file where a caller of one of the changed rules was found, at that side of the change.
    const f = this.session.files.find((x) => x.path === rel);
    if (!f && !this.isCallerPath(rel, side)) return;
    const targetRel = f ? (side === 'old' ? (f.oldPath ?? f.path) : f.path) : rel;
    if (!this.isSafeRepoPath(targetRel)) return;
    const s = this.session;
    await vscode.extensions.getExtension('vscode.git')?.activate();
    let uri: vscode.Uri | undefined;
    if (side === 'old') uri = this.gitUri(targetRel, s.leftRef);
    else if (s.rightRef) uri = this.gitUri(targetRel, s.rightRef);
    else uri = await this.workingFileUri(targetRel);
    if (!uri) return;
    const sel = line ? new vscode.Range(line - 1, 0, line - 1, 0) : undefined;
    await vscode.window.showTextDocument(uri, { selection: sel, preview: true, viewColumn: vscode.ViewColumn.Beside });
  }

  // --- html ---------------------------------------------------------------

  private html(): string {
    const w = this.panel.webview;
    const base = vscode.Uri.joinPath(this.ctx.extensionUri, 'dist', 'webview', 'assets');
    const js = w.asWebviewUri(vscode.Uri.joinPath(base, 'index.js'));
    const css = w.asWebviewUri(vscode.Uri.joinPath(base, 'index.css'));
    const nonce = randomBytes(16).toString('hex');
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${w.cspSource} data:; style-src ${w.cspSource} 'nonce-${nonce}'; font-src ${w.cspSource}; script-src 'nonce-${nonce}' ${w.cspSource}; connect-src ${w.cspSource};">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<link rel="stylesheet" href="${css}">
<title>Change Lens</title>
</head>
<body>
<div id="root"></div>
<script nonce="${nonce}" type="module" src="${js}"></script>
</body>
</html>`;
  }

  private dispose(): void {
    this.disposed = true;
    this.bg.cancelPrefix(`file:${this.session.id}:`);
    LensPanel.panels.delete(this.session.id);
    this.overviewCtl?.abort();
    this.ciCtl?.abort();
    this.metricsCtl?.abort();
    this.logicCtl?.abort();
    this.depsCtl?.abort();
    for (const c of this.fileCtl.values()) c.abort();
    for (const c of this.askCtl.values()) c.abort();
    this.disposables.forEach((d) => d.dispose());
  }
}
