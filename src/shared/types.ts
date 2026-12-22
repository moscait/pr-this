// Types shared between the extension host and the webview UI.
import type { DependencyReport, VulnCheck, VulnPreview } from './deps';

export type FileStatus = 'added' | 'modified' | 'deleted' | 'renamed' | 'copied';

export interface DiffLine {
  kind: 'add' | 'del' | 'ctx' | 'meta';
  text: string;
  oldLine?: number;
  newLine?: number;
}

export interface DiffHunk {
  /** 1-based index within the file. */
  index: number;
  header: string;
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  /** Function / section context that git prints after the @@ header. */
  section?: string;
  lines: DiffLine[];
}

export interface ImageSide {
  mime: string;
  bytes: number;
  width?: number;
  height?: number;
  dataUri?: string;
  unavailable?: 'too-large' | 'unreadable' | 'symlink';
}

export interface ImageDiff {
  before?: ImageSide;
  after?: ImageSide;
}

export type DiagnosticSeverity = 'error' | 'warning' | 'info' | 'hint';

/**
 * Whether `diagnostics` can be trusted for a file:
 * - `pending`: language extensions are still analysing it.
 * - `ready`: `diagnostics` matches the diff (an empty list means no problems were reported).
 * - `stale`: the file on disk differs from the version in this diff, so its diagnostics would point at the wrong lines.
 * - `unsaved`: the file has unsaved edits in an editor, so diagnostics describe text that is not in the diff.
 * Undefined when static analysis does not apply (deleted, binary, excluded, no added lines) or is turned off.
 */
export type DiagnosticsStatus = 'pending' | 'ready' | 'stale' | 'unsaved';

export interface DiffDiagnostic {
  /** 1-based start line in the modified file. */
  line: number;
  /** 1-based end line if the diagnostic spans multiple lines. */
  endLine?: number;
  message: string;
  severity: DiagnosticSeverity;
  source?: string;
  code?: string | number;
}

/** Where a file's logic or metrics came from: computed on this machine, or verified from a signed PR This CI bundle. */
export type ResultSource = 'local' | 'ci';

/** Summary of the verified PR This CI bundle applied to a session. */
export interface CiOrigin {
  callerScope: 'repository' | 'local';
  callerMaxFiles?: number | null;
  languages: LogicLanguage[];
  prThis: string;
  distiller: string;
}

/** Provenance of precomputed AI results stored in a signed PR This CI bundle. */
export interface CiAiOrigin {
  provider: string;
  model: string;
  label: string;
  language: string;
  generatedAt: string;
}

export interface DiffFile {
  path: string;
  oldPath?: string;
  status: FileStatus;
  additions: number;
  deletions: number;
  binary: boolean;
  hunks: DiffHunk[];
  /** Present for graphic files (.svg, .png, .jpg, .webp, .gif, .ico, .bmp, .avif) with dimensions and byte sizes. */
  image?: ImageDiff;
  /** Set when git marked the file binary because it is UTF-16 (e.g. SSMS Unicode .sql scripts) and PR This decoded it. */
  encoding?: 'utf-16le' | 'utf-16be';
  /** Static code analysis diagnostics detected on modified lines in this file. */
  diagnostics?: DiffDiagnostic[];
  diagnosticsStatus?: DiagnosticsStatus;
  /** Code metrics for the file before and after the change; only for languages the user turned metrics on for (or from CI). */
  metrics?: FileMetricsResult;
  metricsStatus?: MetricsStatus;
  /** Why metrics are unavailable, shown to the user. */
  metricsNote?: string;
  /** Set when metrics came from a verified CI bundle rather than local computation. */
  metricsSource?: ResultSource;
  /** Business rules the change touches, from LogicDistillery; only for languages the user turned logic facts on for (or from CI). */
  logic?: FileLogic;
  /** The language LogicDistillery reads the file in, when its extension doesn't settle it: a `.sql` file's dialect. */
  logicLanguage?: LogicLanguage;
  logicStatus?: LogicStatus;
  /** Why logic facts are unavailable, shown to the user. */
  logicNote?: string;
  /** Set when logic facts came from a verified CI bundle rather than local computation. */
  logicSource?: ResultSource;
  /** Listed in the UI but not sent to the AI (lock files, generated code, secrets, …). */
  excluded?: boolean;
  /** Why the file is not sent to the AI, shown to the user and in the prompt. */
  excludedReason?: string;
}

/** Languages code metrics cover: every language LogicDistillery reads (setting `prThis.logicDistillery.languages`). */
export type MetricsLanguage = LogicLanguage;

/** `pending`: being measured (the parser may be downloading); `unavailable`: see `metricsNote`. */
export type MetricsStatus = 'pending' | 'ready' | 'unavailable';

export interface FunctionMetrics {
  /** Qualified where the language has classes, e.g. `Invoice.total` or `Invoice.Total.get`. */
  name: string;
  /** 1-based first line. */
  line: number;
  /** Lines the function spans. */
  lines: number;
  /** McCabe cyclomatic complexity: 1 + decision points (branches, loops, cases, catches, ?:, &&, ||, ??). */
  complexity: number;
  /** Deepest nesting of control structures inside the function. */
  nesting: number;
  params: number;
}

export interface FileMetrics {
  lines: number;
  /** Lines with code (not blank, not only comments). */
  code: number;
  /** Lines with a comment. */
  comments: number;
  functions: FunctionMetrics[];
  /** Sum of all function complexities plus decisions outside functions. */
  complexity: number;
  /** True when the parser found syntax errors, so numbers may be off. */
  syntaxErrors: boolean;
}

/** Metrics for both sides of a change; a side is missing when the file did not exist there. */
export interface FileMetricsResult {
  language: MetricsLanguage;
  before?: FileMetrics;
  after?: FileMetrics;
}

/** Languages LogicDistillery can describe (setting `prThis.logicDistillery.languages`). */
export type LogicLanguage = 'java' | 'python' | 'javascript' | 'typescript' | 'csharp' | 'tsql' | 'postgresql' | 'mysql' | 'xlsx';

/**
 * `pending`: being distilled (the module may be downloading); `unavailable`: see `logicNote`; `off`: LogicDistillery
 * reads the file's language, but the user hasn't turned it on.
 */
export type LogicStatus = 'pending' | 'ready' | 'unavailable' | 'off';

/** 1-based, inclusive line range. */
export interface LineSpan {
  start: number;
  end: number;
}

/**
 * One rule (function, method, procedure, …) the change touches. `reformatted` means only layout or comments changed:
 * the logic is the same.
 */
export interface ChangedRule {
  /** Qualified where the language has classes, e.g. `Invoice.total`. */
  name: string;
  /** LogicDistillery's stable identity for the rule, which tells overloads apart. */
  key?: string;
  change: 'added' | 'removed' | 'modified' | 'reformatted';
  before?: LineSpan;
  after?: LineSpan;
  /** What the rule does, as deterministic pseudocode, before and after the change. */
  beforePseudocode?: string;
  afterPseudocode?: string;
  /** Who calls the rule, when callers were looked for (see `docs/design/callers.md`). */
  callers?: RuleCallers;
  /** Workbook formulas reached by a code rule that reads or writes their cells (see `docs/design/spreadsheets.md`, step 2). */
  sheetRefs?: CellFormulaLink[];
  /** Workbooks: the cells the formula or validation covers, e.g. `Invoice!B8` or `Lines!D2:D201`. */
  beforeCells?: string;
  afterCells?: string;
}

/** A workbook formula reached by a code rule that reads or writes its cell (Excel step 2). */
export interface CellFormulaLink {
  /** Workbook path in the repository, e.g. `models/pricing.xlsx`. */
  workbook: string;
  /** Qualified formula name in the workbook, e.g. `Invoice.NetTotal`. */
  formula: string;
  /** Cell or range in `Sheet!Ref` form, e.g. `Invoice!B8`. */
  cell: string;
  /** Whether the code reads or writes the cell. */
  access: 'read' | 'write';
  /** 1-based line in the code rule where the cell is accessed. */
  line: number;
  /** Deterministic lifted formula expression from LogicDistillery, e.g. `Subtotal - Discount`. */
  summary?: string;
}

/** One call to a changed rule, found by LogicDistillery's call resolution. */
export interface RuleCaller {
  /** The calling rule, e.g. `Invoice.close`. */
  name: string;
  path: string;
  /** Line of the call, or of the calling rule when the call is inside an expression. */
  line: number;
  /** The interface or base type the call goes through, when it could reach several implementations. */
  via?: string;
  /** For a call that may reach the rule: why its target couldn't be determined. */
  reason?: string;
  /** For a code caller of a workbook formula: whether the code reads or writes the cell. */
  access?: 'read' | 'write';
}

/**
 * The callers of a changed rule on one side of the change: after it for an added or modified rule, before it for a
 * removed one. Only files that mention the rule's name are searched, so an empty list means "none found".
 */
export interface RuleCallers {
  side: 'before' | 'after';
  callers: RuleCaller[];
  /** Calls with the rule's method name whose target LogicDistillery couldn't determine, so they may reach it. */
  unresolved?: RuleCaller[];
  /** Files searched: the files that mention the rule's name, up to the limit. */
  searched: number;
  /** Files that mention the name; more than `searched` when the limit cut the search. */
  mentioned: number;
  /** Files also searched because they declare a supertype of a type in the search (they needn't mention the name). */
  related?: number;
  /** Word searched in candidate files when it differs from `callName(rule.name)` (e.g. a workbook's filename). */
  target?: string;
}

/** Changed line ranges, in diff-hunk terms. */
export interface HunkSpan {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
}

export interface FileLogic {
  language: LogicLanguage;
  /** LogicDistillery's distiller version the facts come from. */
  distiller: string;
  rules: ChangedRule[];
  /** Field declarations the change touches (Java and C#); a changed initializer is a logic change. */
  fields: ChangedField[];
  /** Changes outside any rule or recorded field (imports, top-level statements, fields in other languages). */
  outsideRules: HunkSpan[];
  /** Workbooks: whether any cell that isn't a formula changed. */
  dataChanged?: boolean;
}

export interface ChangedField {
  /** `Type.field`. */
  name: string;
  change: ChangedRule['change'];
  before?: LineSpan;
  after?: LineSpan;
  /** The declaration as tokens without comments, e.g. `int rate = 7`. */
  beforeDeclaration?: string;
  afterDeclaration?: string;
}

export type ChangeScope =
  | { kind: 'commit'; sha: string }
  | { kind: 'range'; base: string; head: string }
  | { kind: 'working' };

export interface CommitInfo {
  sha: string;
  shortSha: string;
  author: string;
  email: string;
  date: string;
  subject: string;
  body: string;
}

export interface ChangeSession {
  id: string;
  repoRoot: string;
  repoName: string;
  scope: ChangeScope;
  title: string;
  subtitle: string;
  commits: CommitInfo[];
  files: DiffFile[];
  /** Background on the change from another extension (e.g. linked work items), given to the AI as untrusted data. */
  context?: string;
  /** Things the user should know about how the session was built (e.g. files left out). */
  notices?: string[];
  additions: number;
  deletions: number;
  /** Git ref of the "before" side. */
  leftRef: string;
  /** Git ref of the "after" side; undefined means the working tree. */
  rightRef?: string;
  /** Set when a verified PR This CI bundle supplied exact results for this session. */
  ci?: CiOrigin;
}

export type ComponentStatus = 'added' | 'modified' | 'removed' | 'context';

export interface ArchComponent {
  id: string;
  name: string;
  kind: string;
  status: ComponentStatus;
  description: string;
  files: string[];
}

export interface ArchFlow {
  from: string;
  to: string;
  label: string;
  order: number;
}

export type Severity = 'info' | 'warn' | 'risk';

export interface ReviewFocus {
  title: string;
  detail: string;
  path?: string;
  severity: Severity;
}

export interface Overview {
  headline: string;
  intent: string;
  summary: string;
  changeType: string;
  risk: { level: 'low' | 'medium' | 'high'; reasons: string[] };
  keyChanges: string[];
  reviewFocus: ReviewFocus[];
  components: ArchComponent[];
  flows: ArchFlow[];
  files: { path: string; summary: string; component?: string }[];
}

export interface HunkNote {
  index: number;
  title: string;
  explanation: string;
  concern?: string;
  severity: Severity;
}

export interface FileDetail {
  path: string;
  narrative: string;
  hunks: HunkNote[];
}

export interface ProviderInfo {
  id: string;
  label: string;
  model: string;
  local: boolean;
}

export interface ChatTurn {
  role: 'user' | 'assistant';
  content: string;
}

// ---------------------------------------------------------------------------
// Messages

export type HostMessage =
  | { type: 'session'; session: ChangeSession }
  | { type: 'provider'; provider: ProviderInfo }
  /** `startedAt` (epoch ms) lets a reloaded webview resume the elapsed-time counter. */
  | { type: 'overview:start'; startedAt: number }
  | { type: 'overview:progress'; chars: number; partial?: Overview }
  | { type: 'overview'; overview: Overview; cached: boolean; ciAi?: CiAiOrigin }
  | { type: 'overview:error'; message: string }
  | { type: 'file:start'; path: string; startedAt: number }
  | { type: 'file:progress'; path: string; chars: number }
  | { type: 'file'; path: string; detail: FileDetail; ciAi?: CiAiOrigin }
  | { type: 'file:error'; path: string; message: string }
  | { type: 'file:image'; path: string; image: ImageDiff }
  | { type: 'file:diagnostics'; path: string; diagnostics: DiffDiagnostic[]; status?: DiagnosticsStatus }
  | { type: 'file:metrics'; path: string; metrics?: FileMetricsResult; status: MetricsStatus; note?: string; source?: ResultSource }
  | { type: 'file:logic'; path: string; logic?: FileLogic; language?: LogicLanguage; status?: LogicStatus; note?: string; source?: ResultSource }
  | { type: 'session:ci'; ci?: CiOrigin }
  /** Languages the user turned LogicDistillery on for (`prThis.logicDistillery.languages`), and what to suggest. */
  | { type: 'logic:config'; languages: LogicLanguage[]; suggest: LogicSuggest }
  /** The change's dependency changes and the state of the vulnerability check (docs/design/dependency-vulnerabilities.md). */
  | { type: 'deps'; report: DependencyReport; check: VulnCheck; preview: VulnPreview; privateSent: boolean }
  | { type: 'ask:chunk'; id: string; text: string }
  | { type: 'ask:done'; id: string }
  | { type: 'ask:error'; id: string; message: string };

export type WebviewMessage =
  | { type: 'ready' }
  | { type: 'regenerate' }
  | { type: 'explainFile'; path: string; force?: boolean }
  | { type: 'loadImage'; path: string }
  | { type: 'openDiff'; path: string }
  | { type: 'openFile'; path: string; line?: number; side?: 'old' | 'new' }
  | { type: 'ask'; id: string; history: ChatTurn[]; question: string; path?: string }
  | { type: 'cancelAsk'; id: string }
  | { type: 'configureProvider' }
  | { type: 'copyMarkdown' }
  /** Open the `prThis.logicDistillery.languages` setting. */
  | { type: 'openLogicSettings' }
  /** Turn LogicDistillery on for these languages, from the suggestion banner. */
  | { type: 'logic:enable'; languages: LogicLanguage[] }
  /** Stop suggesting these languages on this computer. */
  | { type: 'logic:dismiss'; languages: LogicLanguage[] }
  /** Show the commits that changed a rule's logic, from a rule card. */
  | { type: 'logic:history'; path: string; key: string; name: string }
  /** Vulnerability check: turn it on (public packages only by default), from the Dependencies card. */
  | { type: 'deps:enable' }
  /** Don't offer the check again on this computer. */
  | { type: 'deps:dismiss' }
  /** Turn the check off everywhere and forget earlier results. */
  | { type: 'deps:turnOff' }
  /** Turn the check off for this change's repository. */
  | { type: 'deps:repoOff' }
  | { type: 'deps:retry' }
  | { type: 'deps:manage' }
  /** Open an advisory on osv.dev; `id` is checked against VULN_ID. */
  | { type: 'deps:advisory'; id: string };

/** What the Change Lens needs to suggest turning LogicDistillery on for the languages in a change. */
export interface LogicSuggest {
  /** Languages the user asked never to be suggested again, on this computer. */
  dismissed: LogicLanguage[];
  /** Download size of each language's module that isn't on this computer yet. */
  downloadBytes: Partial<Record<LogicLanguage, number>>;
}
