// A small stand-in for the `vscode` module, so UI code (tree views, pickers, settings) can run under `node --test`.
// Import it before anything that imports `vscode`: it hooks `require('vscode')` when it is evaluated.

/* eslint-disable @typescript-eslint/no-explicit-any */
import Module from 'module';

export class EventEmitter<T> {
  private listeners: ((e: T) => void)[] = [];
  readonly event = (l: (e: T) => void) => {
    this.listeners.push(l);
    return { dispose: () => (this.listeners = this.listeners.filter((x) => x !== l)) };
  };
  fire(e: T): void {
    for (const l of this.listeners) l(e);
  }
  dispose(): void {
    this.listeners = [];
  }
}

export const TreeItemCollapsibleState = { None: 0, Collapsed: 1, Expanded: 2 } as const;

export class TreeItem {
  id?: string;
  description?: string;
  tooltip?: string | MarkdownString;
  iconPath?: ThemeIcon;
  contextValue?: string;
  command?: { command: string; title: string; arguments?: unknown[] };
  constructor(
    public label: string,
    public collapsibleState: number = TreeItemCollapsibleState.None,
  ) {}
}

export class ThemeColor {
  constructor(public readonly id: string) {}
}

export class ThemeIcon {
  constructor(
    public readonly id: string,
    public readonly color?: ThemeColor,
  ) {}
}

export class MarkdownString {
  value = '';
  constructor(value?: string, public supportThemeIcons = false) {
    this.value = value ?? '';
  }
  appendMarkdown(s: string): this {
    this.value += s;
    return this;
  }
  appendText(s: string): this {
    this.value += s.replace(/[\\`*_{}[\]()#+\-.!|<>]/g, '\\$&');
    return this;
  }
  appendCodeblock(s: string, lang = ''): this {
    this.value += `\n\`\`\`${lang}\n${s}\n\`\`\`\n`;
    return this;
  }
}

export const ConfigurationTarget = { Global: 1, Workspace: 2, WorkspaceFolder: 3 } as const;

/** Settings under `prThis`, by scope; keys are relative (`scan.count`). */
export const config = {
  global: {} as Record<string, unknown>,
  workspace: {} as Record<string, unknown>,
  /** When set, `update` throws, as for a settings file that can't be written. */
  readOnly: false,
  reset(): void {
    this.global = {};
    this.workspace = {};
    this.readOnly = false;
  },
};

const scopeOf = (target: number) => (target === ConfigurationTarget.Global ? config.global : config.workspace);

type ConfigListener = (e: { affectsConfiguration: (section: string) => boolean }) => unknown;
const configListeners = new Set<ConfigListener>();

/** Tells every `onDidChangeConfiguration` listener that `changed` (full keys, e.g. `prThis.scan.count`) changed. */
export async function fireConfigChange(...changed: string[]): Promise<void> {
  const e = { affectsConfiguration: (section: string) => changed.some((k) => k === section || k.startsWith(`${section}.`)) };
  for (const l of [...configListeners]) await l(e);
}

export const workspace = {
  onDidChangeConfiguration(listener: ConfigListener) {
    configListeners.add(listener);
    return { dispose: () => configListeners.delete(listener) };
  },
  getConfiguration(_section?: string) {
    return {
      get<T>(key: string, fallback?: T): T {
        if (key in config.workspace) return config.workspace[key] as T;
        if (key in config.global) return config.global[key] as T;
        return fallback as T;
      },
      inspect<T>(key: string) {
        return { key, globalValue: config.global[key] as T | undefined, workspaceValue: config.workspace[key] as T | undefined, workspaceFolderValue: undefined };
      },
      async update(key: string, value: unknown, target: number) {
        if (config.readOnly) throw new Error('settings file is read-only');
        const scope = scopeOf(target);
        if (value === undefined) delete scope[key];
        else scope[key] = value;
      },
      has: (key: string) => key in config.global || key in config.workspace,
    };
  },
  workspaceFolders: undefined,
};

type Answer = (...args: any[]) => unknown;

/** Scripted answers to `window.show*` calls, taken in order, and a log of what was shown. */
export const ui = {
  answers: [] as Answer[],
  shown: [] as { kind: string; args: any[] }[],
  reset(): void {
    this.answers = [];
    this.shown = [];
  },
};

function answer(kind: string, args: any[]): Promise<unknown> {
  ui.shown.push({ kind, args });
  const next = ui.answers.shift();
  return Promise.resolve(next ? next(...args) : undefined);
}

export const window = {
  showQuickPick: (...args: any[]) => answer('quickPick', args),
  showInputBox: (...args: any[]) => answer('inputBox', args),
  showInformationMessage: (...args: any[]) => answer('info', args),
  showWarningMessage: (...args: any[]) => answer('warning', args),
  showErrorMessage: (...args: any[]) => answer('error', args),
  withProgress: <T>(_opts: unknown, task: (progress: { report: () => void }) => Promise<T>) => task({ report: () => undefined }),
};

export const ProgressLocation = { SourceControl: 1, Window: 10, Notification: 15 } as const;

export const executed: { command: string; args: unknown[] }[] = [];

export const commands = {
  executeCommand: async (command: string, ...args: unknown[]) => {
    executed.push({ command, args });
    return undefined;
  },
  registerCommand: () => ({ dispose: () => undefined }),
};

export const Uri = {
  file: (fsPath: string) => ({ fsPath, toString: () => `file://${fsPath}` }),
  joinPath: (base: { fsPath: string }, ...parts: string[]) => ({ fsPath: [base.fsPath, ...parts].join('/') }),
};

const stub = { EventEmitter, TreeItem, TreeItemCollapsibleState, ThemeColor, ThemeIcon, MarkdownString, ConfigurationTarget, ProgressLocation, workspace, window, commands, Uri };

const M = Module as unknown as { _load: (request: string, ...rest: unknown[]) => unknown };
const load = M._load;
M._load = function (request: string, ...rest: unknown[]) {
  return request === 'vscode' ? stub : load.call(this, request, ...rest);
};
