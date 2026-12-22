// The vulnerability check's settings, consent and lookups in VS Code (docs/design/dependency-vulnerabilities.md,
// step 2). Every setting is read from user settings only (machine scope), so a workspace can never turn the check on
// or widen what it sends. Nothing is sent unless `prThis.vulnerabilityCheck` is `on` and the repository isn't turned
// off; sending private packages also needs the user's confirmation on this computer.

import * as path from 'path';
import * as vscode from 'vscode';
import { ECOSYSTEMS, isEcosystem, riskFloor, type DepChange, type DependencyReport, type VulnCheck, type VulnPreview } from '../shared/deps';
import type { ChangeSession } from '../shared/types';
import { applyResults, planCheck, type CheckSettings } from './check';
import { OsvClient, OsvError } from './osv';
import { dependencyFiles, dependencyReport } from './session';
import type { BackgroundQueue } from '../ai/prewarm';

export const CHECK_SETTING = 'prThis.vulnerabilityCheck';
const key = (k: string) => (k ? `vulnerabilityCheck.${k}` : 'vulnerabilityCheck');

const DISMISSED = 'prThis.vulnerabilityCheck.dismissed';
const OFF_REPOS = 'prThis.vulnerabilityCheck.offRepositories';
const PRIVATE_CONFIRMED = 'prThis.vulnerabilityCheck.privateConfirmed';

export interface CheckResult {
  changes: DepChange[];
  check: VulnCheck;
  preview: VulnPreview;
}

interface Floor {
  level?: 'medium' | 'high';
  reasons: string[];
}

/** One per extension: shared by every Change Lens and the Changes view. */
export class DependencyCheck implements vscode.Disposable {
  private readonly emitter = new vscode.EventEmitter<void>();
  /** Fires when anything that changes what is checked or sent changes: panels check again. */
  readonly onDidChange = this.emitter.event;
  private readonly osv: Pick<OsvClient, 'check' | 'clear'>;
  /** Risk minimums by repository and commit, from checks already done; kept in memory only. */
  private readonly floors = new Map<string, Floor>();
  private readonly disposables: vscode.Disposable[] = [];

  constructor(
    private readonly ctx: Pick<vscode.ExtensionContext, 'globalState' | 'globalStorageUri'>,
    osv?: Pick<OsvClient, 'check' | 'clear'>,
  ) {
    this.osv = osv ?? new OsvClient({ cacheFile: vscode.Uri.joinPath(ctx.globalStorageUri, 'dependencies', 'osv-cache.json').fsPath });
    this.disposables.push(
      vscode.workspace.onDidChangeConfiguration((e) => {
        if (!e.affectsConfiguration(CHECK_SETTING)) return;
        void this.onSettingsChanged();
      }),
    );
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.emitter.dispose();
  }

  // --- settings --------------------------------------------------------------------------------------------------

  private user<T>(k: string): T | undefined {
    return vscode.workspace.getConfiguration('prThis').inspect<T>(key(k))?.globalValue;
  }

  get enabled(): boolean {
    return this.user<string>('') === 'on';
  }

  /** What may be sent. `privatePackages: send` counts only once confirmed on this computer. */
  settings(): CheckSettings {
    const patterns = this.user<unknown>('privatePatterns');
    const ecos = this.user<unknown>('ecosystems');
    return {
      publicPackages: this.user<string>('publicPackages') === 'skip' ? 'skip' : 'send',
      privatePackages: this.user<string>('privatePackages') === 'send' && this.ctx.globalState.get<boolean>(PRIVATE_CONFIRMED) === true ? 'send' : 'skip',
      privatePatterns: Array.isArray(patterns) ? patterns.filter((p): p is string => typeof p === 'string').slice(0, 200) : [],
      ecosystems: Array.isArray(ecos) ? ECOSYSTEMS.filter((e) => ecos.some((x) => x === e && isEcosystem(x))) : ECOSYSTEMS,
    };
  }

  private offRepos(): string[] {
    const v = this.ctx.globalState.get<unknown>(OFF_REPOS);
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : [];
  }

  isRepoOff(root: string): boolean {
    return this.offRepos().includes(path.resolve(root));
  }

  get dismissed(): boolean {
    return this.ctx.globalState.get<boolean>(DISMISSED) === true;
  }

  private async onSettingsChanged(): Promise<void> {
    const wantsPrivate = this.user<string>('privatePackages') === 'send';
    const confirmed = this.ctx.globalState.get<boolean>(PRIVATE_CONFIRMED) === true;
    if (!wantsPrivate && confirmed) await this.ctx.globalState.update(PRIVATE_CONFIRMED, undefined);
    if (wantsPrivate && !confirmed) {
      // However the setting got here (the Settings editor, settings.json), private names are sent only after this.
      const send = 'Send private package names';
      const pick = await vscode.window.showWarningMessage(
        'Send the names of packages that may be private to OSV.dev?',
        {
          modal: true,
          detail:
            'prThis.vulnerabilityCheck.privatePackages is set to "send". PR This would then also send OSV.dev, a database run by Google, the names and versions of packages that come from other registries, git or local paths, which can reveal internal project names. Names matching prThis.vulnerabilityCheck.privatePatterns are never sent.',
        },
        send,
      );
      if (pick === send) await this.ctx.globalState.update(PRIVATE_CONFIRMED, true);
      else await vscode.workspace.getConfiguration('prThis').update(key('privatePackages'), 'skip', vscode.ConfigurationTarget.Global);
    }
    if (!this.enabled) await this.forget();
    this.floors.clear();
    this.emitter.fire();
  }

  // --- what the user can do --------------------------------------------------------------------------------------

  /** Turns the check on, in user settings, with whatever the other settings say (public packages only by default). */
  async enable(root?: string): Promise<void> {
    await this.ctx.globalState.update(DISMISSED, undefined);
    if (root && this.isRepoOff(root)) await this.setRepoOff(root, false);
    await vscode.workspace.getConfiguration('prThis').update(key(''), 'on', vscode.ConfigurationTarget.Global);
  }

  /** Turns the check off and forgets every earlier result. */
  async turnOff(): Promise<void> {
    await vscode.workspace.getConfiguration('prThis').update(key(''), 'off', vscode.ConfigurationTarget.Global);
    await this.forget();
    this.emitter.fire();
  }

  private async forget(): Promise<void> {
    this.floors.clear();
    await this.osv.clear();
  }

  async dismiss(): Promise<void> {
    await this.ctx.globalState.update(DISMISSED, true);
    this.emitter.fire();
  }

  async setRepoOff(root: string, off: boolean): Promise<void> {
    const r = path.resolve(root);
    const now = this.offRepos().filter((x) => x !== r);
    await this.ctx.globalState.update(OFF_REPOS, off ? [...now, r] : now);
    for (const k of [...this.floors.keys()]) if (k.startsWith(`${r}\u0000`)) this.floors.delete(k);
    this.emitter.fire();
  }

  // --- checking --------------------------------------------------------------------------------------------------

  /** What would be sent for these changes with the current settings, as if the check were on. Sends nothing. */
  preview(report: DependencyReport): VulnPreview {
    return planCheck(report.changes, this.settings()).preview;
  }

  /**
   * Checks a change's dependencies when the check is on for its repository, and returns them with their results.
   * When it is off, nothing is sent and the changes come back as they are.
   */
  async check(root: string, report: DependencyReport, signal?: AbortSignal, sha?: string): Promise<CheckResult> {
    const s = this.settings();
    const plan = planCheck(report.changes, s);
    if (!this.enabled || this.isRepoOff(root)) {
      const reason = this.enabled ? 'repository' : 'setting';
      return { changes: report.changes, preview: plan.preview, check: { status: 'off', reason, offer: !this.enabled && !this.dismissed && report.changes.some((c) => c.to) } };
    }
    try {
      const results = plan.send.length ? await this.osv.check(plan.send, signal) : new Map();
      const changes = applyResults(report.changes, plan, results);
      if (sha) this.floors.set(`${path.resolve(root)}\u0000${sha}`, riskFloor(changes) ?? { reasons: [] });
      return { changes, preview: plan.preview, check: { status: 'done', checkedAt: Date.now(), sent: plan.send.length } };
    } catch (e) {
      if (signal?.aborted) throw e;
      const message = e instanceof OsvError ? e.message : "The check couldn't run";
      return { changes: report.changes, preview: plan.preview, check: { status: 'error', message } };
    }
  }

  /** The risk minimum known for a commit, from a check already done. */
  floor(root: string, sha: string): Floor | undefined {
    if (!this.enabled) return undefined;
    return this.floors.get(`${path.resolve(root)}\u0000${sha}`);
  }

  /**
   * Checks, in the background, the dependencies of the commits a risk filter lists, so their rating includes known
   * vulnerabilities. Only while the check is on for the repository; commits that touch no dependency file cost a
   * local diff and nothing else.
   */
  syncWindow(queue: Pick<BackgroundQueue, 'enqueue' | 'cancelPrefix'>, root: string, shas: string[], session: (root: string, sha: string) => Promise<ChangeSession>, onChange: () => void): void {
    queue.cancelPrefix('deps:');
    if (!this.enabled || this.isRepoOff(root)) return;
    for (const sha of shas) {
      if (this.floors.has(`${path.resolve(root)}\u0000${sha}`)) continue;
      queue.enqueue({
        id: `deps:${root}:${sha}`,
        run: async (signal) => {
          const s = await session(root, sha);
          if (signal.aborted) return;
          if (!dependencyFiles(s.files).length) {
            this.floors.set(`${path.resolve(root)}\u0000${sha}`, { reasons: [] });
            return;
          }
          const report = await dependencyReport(s);
          if (signal.aborted) return;
          const r = await this.check(root, report, signal, sha);
          if (r.check.status === 'done' && this.floor(root, sha)?.level) onChange();
        },
      });
    }
  }

  // --- the Manage command ------------------------------------------------------------------------------------------

  async manage(root?: string): Promise<void> {
    type Item = vscode.QuickPickItem & { run?: () => Thenable<unknown> };
    const s = this.settings();
    const items: Item[] = [];
    if (this.enabled) {
      items.push({ label: '$(shield) Turn off the vulnerability check', description: 'On', detail: 'Stops every lookup and forgets earlier results.', run: () => this.turnOff() });
    } else {
      items.push({
        label: '$(shield) Turn on the vulnerability check',
        description: 'Off',
        detail: 'Checks the package versions a change brings in on OSV.dev. Only public packages are sent unless you change prThis.vulnerabilityCheck.privatePackages.',
        run: () => this.enable(root),
      });
    }
    items.push({
      label: s.privatePackages === 'send' ? '$(eye) Packages that may be private are sent' : '$(lock) Packages that may be private stay on this computer',
      detail: s.privatePackages === 'send' ? 'Stop sending them' : 'Change prThis.vulnerabilityCheck.privatePackages to send them',
      run:
        s.privatePackages === 'send'
          ? () => Promise.resolve(vscode.workspace.getConfiguration('prThis').update(key('privatePackages'), 'skip', vscode.ConfigurationTarget.Global))
          : () => Promise.resolve(vscode.commands.executeCommand('workbench.action.openSettings', `${CHECK_SETTING}.privatePackages`)),
    });
    if (root) {
      const off = this.isRepoOff(root);
      items.push({
        label: off ? `$(check) Check ${path.basename(root)} again` : `$(circle-slash) Not for ${path.basename(root)}`,
        detail: off ? 'The check is off for this repository.' : 'Turn the check off for this repository only.',
        run: () => this.setRepoOff(root, !off),
      });
    }
    for (const r of this.offRepos().filter((x) => !root || x !== path.resolve(root))) {
      items.push({ label: `$(check) Check ${path.basename(r)} again`, description: r, run: () => this.setRepoOff(r, false) });
    }
    if (this.dismissed) items.push({ label: '$(bell) Offer the check again in the Change Lens', run: () => this.ctx.globalState.update(DISMISSED, undefined).then(() => this.emitter.fire()) });
    items.push({ label: '$(gear) Open the vulnerability check settings', run: () => Promise.resolve(vscode.commands.executeCommand('workbench.action.openSettings', CHECK_SETTING)) });
    const pick = await vscode.window.showQuickPick(items, { title: 'PR This: Vulnerability Check', placeHolder: this.enabled ? 'The check is on' : 'The check is off' });
    await pick?.run?.();
  }
}

