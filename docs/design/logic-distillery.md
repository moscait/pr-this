# PR This × LogicDistillery — Design

Started Dec 1, 2026. This file is the design of record. It was drafted in a shared Claude Docs document, and changes
are now made here, alongside the code.

## Status

Phase 1 shipped in PR This 0.8.0 ([PR #26](https://github.com/moscait/pr-this/pull/26)). Phases 2, 3 and 4 shipped in 1.0.0 (#28, #29, #33); 1.1.0 adds field changes, stable rule keys, the suggestion banner and supertypes in the callers search. 1.2.0 adds phase 5 (logic across history), Excel workbooks and one callers query per change. This table is updated as each milestone merges.

| Milestone | Phase | Status | PR / notes |
| --- | --- | --- | --- |
| Design doc (this page) | 0 | Done | |
| Pinned module list + download store | 1 | Released (0.8.0) | Pins LogicDistillery v0.1.2, including JavaScript. The shared `PinnedStore` backs both the metrics grammars and the modules. #26 |
| Distiller worker thread | 1 | Released (0.8.0) | `dist/logicWorker.js`. A timeout restarts the worker; cancelling drops the answer. Tested with the real modules. #26 |
| Session pass: distill both sides, cache, `changed_rules` | 1 | Released (0.8.0) | RuleIR cached by distiller version + blob SHA. Shares `core/sides.ts` with metrics. UTF-16 T-SQL decoded. #26 |
| Types, protocol, `prThis.logic.languages` setting | 1 | Released (0.8.0) | `DiffFile.logic`, `file:logic`, webview state, setting. #26 |
| UI: rule cards (Lines), logic pills and Cosmetic (Files) | 1 | Released (0.8.0) | Checked under the panel CSP in headless Chrome. The LogicDistillery mark in the header shows whether it is in use. #26 |
| File prompt uses changed rules | 1 | Released (0.8.0) | File and Ask prompts; facts capped at a quarter of the diff budget; explanations wait up to 15 s for facts. #26 |
| LogicDistillery v0.1.1: per-rule pseudocode, manifest ABI fix | 1 (LogicDistillery) | Done | [LogicDistillery#19](https://github.com/moscait/LogicDistillery/pull/19), released in [v0.1.1](https://github.com/moscait/logic-distillery-releases/releases/tag/v0.1.1). |
| LogicDistillery: JavaScript adapter and module | 1 (LogicDistillery) | Done | [LogicDistillery#20](https://github.com/moscait/LogicDistillery/pull/20), released in [v0.1.2](https://github.com/moscait/logic-distillery-releases/releases/tag/v0.1.2). `.js`, `.mjs`, `.cjs`, `.jsx`; ABI 2; `distiller.mjs` unchanged. |
| Overview grounding + cosmetic-only weighting | 2 | Released (1.0.0) | Only when the overview diff is over budget. Cosmetic-only files score relevance 0; a file whose diff would be trimmed sends its changed rules (redacted, in the untrusted diff block) when they fit its share. The cache key is the prompt without facts plus `logic:<distiller version>`, like relevance scores, so background overviews (no facts) and Change Lens overviews (facts) find each other. The panel waits for facts (up to 15 s) only on a cache miss. |
| LogicDistillery v0.1.3: per-rule and per-file code metrics | 3 (LogicDistillery) | Done | [LogicDistillery#21](https://github.com/moscait/LogicDistillery/pull/21), released in [v0.1.3](https://github.com/moscait/logic-distillery-releases/releases/tag/v0.1.3). ABI 2, distiller 1.5.0; `file_metrics` and per-rule metrics are additive. A port of PR This's counting rules. |
| Metrics from LogicDistillery; Python and T-SQL metrics | 3 | Released (1.0.0) | Pins v0.1.3. Metrics read `file_metrics` from the same cached RuleIR as logic facts (`RuleIrSource`, one distill per blob for both). Identical to the tree-sitter engine on 197 files / 16,891 functions. `web-tree-sitter` and the grammar downloads are removed. `.mts`/`.cts` were passed as `.ts` until v0.1.4 accepted them. |
| LogicDistillery v0.1.4: TypeScript accepts `.mts` and `.cts` | 3 (LogicDistillery) | Done | [LogicDistillery#23](https://github.com/moscait/LogicDistillery/pull/23), released in [v0.1.4](https://github.com/moscait/logic-distillery-releases/releases/tag/v0.1.4). Distiller still 1.5.0, so cached results stay valid. PR This pins it and drops its `.ts` workaround. |
| LogicDistillery v0.1.6: `rule_key`, changed fields, `xlsx` module | 1.x (LogicDistillery) | Done | Released in [v0.1.6](https://github.com/moscait/logic-distillery-releases/releases/tag/v0.1.6). Distiller 1.7.0, RuleIR schema 1.7. Overloads matched by `rule_key`; Java and C# field declarations compared. PR This's side is #39. |
| LogicDistillery v0.1.7: `commit_changes` and the `commit-logic/1` summary | 5 (LogicDistillery) | Done | Released in [v0.1.7](https://github.com/moscait/logic-distillery-releases/releases/tag/v0.1.7). Distiller still 1.7.0, so cached results stay valid. PR This pins it for code languages in 1.1.0, so the modules are downloaded once for 1.1.0 and phase 5; the `xlsx` module is for [spreadsheets.md](spreadsheets.md). |
| Callers of changed rules (Java, C#, T-SQL) | 4 | Released (1.0.0) | [callers.md](callers.md). Candidates by `git grep` of the rule's name (at most 200 files), distilled through the shared RuleIR cache; one `callers` query per rule until 1.2.0, then one per change (v0.1.10). Rule cards and the file and Ask prompts. |
| Field changes and stable rule keys; callers follow supertypes | 1.1 | Released (1.1.0) | Pins v0.1.7 (#41). Changed Java and C# fields in rule cards and prompts; overloads matched by `rule_key` (#39); supertype files added to the callers search ([callers.md](callers.md#supertypes), #40). |
| Suggest turning languages on | 1.1 | Released (1.1.0) | [logic-suggest.md](logic-suggest.md): a banner in the Change Lens for languages in a change that are off |
| LogicDistillery v0.1.9 and v0.1.10: `commit-logic/2` (`previous_rule_key`); `callers` for several names, with unresolved calls | 5, 4 (LogicDistillery) | Done | Released in [v0.1.9](https://github.com/moscait/logic-distillery-releases/releases/tag/v0.1.9) and [v0.1.10](https://github.com/moscait/logic-distillery-releases/releases/tag/v0.1.10). Distiller still 1.7.0. PR This pins v0.1.10 in 1.2.0 (#45, #47). |
| Logic across history (with LogicDistillery P4) | 5 | Released (1.2.0) | [logic-history.md](logic-history.md): the logic index, **Rule changed…** and **Hide cosmetic-only commits** filters (#43, #44), and rule history (#45) |
| Spreadsheet formulas (`xlsx`) | 1.x | Released (1.2.0) | [spreadsheets.md](spreadsheets.md): step 1, workbooks in logic changes, the prompts and the suggestion banner (#46) |
| SQL dialects: PostgreSQL and MySQL (v0.1.11) | 1.x | Released (1.3.0) | [sql-dialects.md](sql-dialects.md): `.sql` files routed by `sqlDialect()` |
| LogicDistillery v0.1.12: workbook calculations, history SQL dialects, PostgreSQL and MySQL data statements | 1.x | Released (1.5.0) | Distiller 1.9.0, RuleIR schema 1.9; `commit-logic/2` unchanged. Every file's hash checked against my own download. Calculations labelled ([spreadsheets.md](spreadsheets.md#calculations-v0112)); SQL cases added to the shared fixture ([sql-dialects.md](sql-dialects.md)). |
| LogicDistillery v0.1.13: TypeScript calls resolved through declared types; rule_key spacing | 1.x | Released (1.6.0) | Distiller 1.10.0, RuleIR schema 1.9; `commit-logic/2` unchanged. Every file's hash checked against my own download. The shared fixture's summaries differ from 1.9.0's only in the version stamp and `procedure shop_check(INT UNSIGNED)`. TypeScript callers stay off: methods now resolve through types, but top-level functions still match by name across modules (raised with LogicDistillery). |
| LogicDistillery v0.1.14: shadowing fix; `file_path` on `calls` and `callers` | 1.x | Released (1.7.0) | Distiller 1.10.0 and RuleIR unchanged, so cached RuleIR stays valid. Every file's hash checked against my own download. |
| LogicDistillery v0.1.15: source nested more than 1,000 levels deep is refused instead of crashing the module | 1.x | Done (unreleased) | Security fix. Distiller 1.10.0, RuleIR and the loader (`distiller.mjs`) unchanged, so cached results stay valid. Every file's hash checked against `SHA256SUMS` and the manifest; checked end to end with `pr-this-ci`: with v0.1.14 a 3,000-deep TypeScript file failed with "memory access out of bounds" and took the commit's other TypeScript file down with it; with v0.1.15 only that file is refused. |

## Summary and goals

PR This shows which functions a change really altered, worked out by LogicDistillery without an AI model, and lets the
AI explain those facts instead of guessing them from raw diffs.

Before this feature, every explanation in PR This came from a model reading the diff. That is useful, but a model can
miss a change, misjudge one, or call a reformat a logic change. LogicDistillery parses code with tree-sitter and
reduces each function (a "rule") to pseudocode. The same input always gives the same output, and it makes no AI
calls. Comparing a file's rules before and after a change tells us exactly which rules were added, removed, changed in
logic, or only reformatted.

**Goals**

- Show, for each changed file in a supported language, the rules that changed and how, with pseudocode before and after.
- Mark files whose changes are cosmetic only (formatting, comments, renamed locals), without asking the AI.
- Give the AI these facts as context, so explanations agree with what actually changed.
- Keep the facts and the AI's prose visibly separate in the UI.
- Stay opt-in per language, local-only, and as safe as the existing code-metrics download.

**Non-goals for now**

- Replacing the AI explanations. LogicDistillery says what changed; the AI still says why it matters.
- Workspace-wide scans. Phases 1 to 3 only distill the files in the change.
- The JetBrains plugin, which is deferred. This design keeps it possible (see Open questions) but doesn't build it.

## Background

LogicDistillery ships what PR This needs: one WASM module per language, a small JavaScript loader, and a
`changed_rules` query built for diff hunks. Its own roadmap lists this integration as P2.

**PR This (v0.7.2).** A VS Code extension that explains a commit, a branch comparison or uncommitted changes at four
zoom levels (Overview, Architecture, Files, Lines), using a local or cloud model. It already had the pattern this
design copies: opt-in code metrics that download a tree-sitter parser per language on first use, check it against a
SHA-256 pinned in source, read both sides of each changed file, and cache results by git blob hash.

**LogicDistillery releases** ([releases repository](https://github.com/moscait/logic-distillery-releases/releases)).
Each release has per-language modules plus `distiller.mjs`, `manifest.json` and `SHA256SUMS`. The loader runs in Node
with no file or network access and exchanges JSON:

- `distill({ file_path, source_code })` returns the file's RuleIR (`rule_ir_json`), rendered pseudocode and
  `content_sha256`.
- `query({ op: 'changed_rules', before, after, hunks })` returns each rule the hunks touch as `added`, `removed`,
  `modified` or `reformatted`, with that rule's pseudocode before and after, plus the hunks outside any rule. Its hunk
  fields match PR This's parsed hunks one to one. Since v0.1.1 the pseudocode fields hold only the rule's own text;
  a side the rule doesn't exist on is absent.
- Other queries: `find_concept`, `calls` / `callers`, `find_message`. They read RuleIR only, so any module answers them
  for every language.

| Module | File extensions | Size (v0.1.2) |
| --- | --- | --- |
| Java | `.java` | 1.4 MB |
| Python | `.py` | 1.4 MB |
| JavaScript | `.js`, `.mjs`, `.cjs`, `.jsx` | 1.4 MB |
| TypeScript | `.ts`, `.tsx` | 3.8 MB |
| C# | `.cs` | 8.3 MB |
| T-SQL | `.sql` | 11.3 MB |

**Checked against the published release.** Loading the published Java module with the published `distiller.mjs` works:
the module reports ABI 2 and distiller version 1.4.0. For a test file where one method gained an `if` and another only
had its spacing changed, `changed_rules` reported `modified P.tax` and `reformatted P.keep`, which is correct.

Two things found in v0.1.0 along the way, both fixed in v0.1.1:

- The published `manifest.json` said `abi_version: 1` while the modules reported 2. PR This trusts neither the
  manifest nor the modules' own claims; it pins every file's checksum and checks `info()` against the pinned values.
- Each rule's pseudocode was a whole markdown document (file header, rule index, then the rule). PR This needs only the
  rule, so v0.1.1 returns it on its own.

## User experience

Each zoom level gains a small, clearly labeled block of logic facts next to the AI's prose, never mixed into it.

| Zoom level | What it adds | Phase |
| --- | --- | --- |
| Lines | A **Logic changes** card above the hunks: one row per changed rule with its change kind, its line range, and pseudocode before and after (expandable). Clicking a rule scrolls to its hunk. | 1 |
| Files | A pill on each file card and in the file header, such as "2 rules changed · 1 reformatted". A file whose rules are all reformatted, with nothing changed outside a rule, gets a **Cosmetic** pill. | 1 |
| Overview | One line in the change summary, such as "14 rules changed in 6 files; 3 files cosmetic only". | 2 |
| Ask | No new UI. Answers about a file are grounded in its changed rules (see AI prompt integration). | 1 |

**Facts vs AI.** Logic cards and pills carry a small "LogicDistillery" label and a neutral, dashed style, distinct from
AI text. Their tooltip says they were worked out from the code without a model.

**States a file can be in**, each shown in place of the facts:

- Language not turned on: a one-line hint linking to the `prThis.logic.languages` setting. It can be dismissed, and then
  stays hidden for as long as the Lens panel is open.
- Downloading the module (first use): a spinner with the module's name and size.
- Unsupported file type (for example `.rb`): nothing shown.
- Skipped: secret file, file excluded from AI, or a binary file. Nothing shown.
- Failed (file too large, parse error, download refused by checksum): a short reason. AI explanations still work as
  before.

**Off by default.** Nothing is downloaded and nothing changes until the user turns on at least one language.

## Architecture

A `src/logic/` folder mirrors `src/metrics/`: a pinned module list, a worker that runs the WASM, and a session pass
that attaches rule changes to each `DiffFile`.

![Runtime architecture: LensPanel asks SessionLogic to distill each file; SessionLogic reads both sides through core/sides, reuses the RuleIR cache, and calls WorkerDistiller, which loads pinned modules through LogicModuleStore from the LogicDistillery releases and runs them in a worker thread. Results reach the webview as file:logic messages.](img/logic-distillery-architecture.svg)

<sub>Also as [PNG](img/logic-distillery-architecture.png).</sub>

The session pass reads both sides of a file, reuses a cached RuleIR when the content was seen before, and otherwise
asks the worker to distill it. Its result reaches the webview and the prompts through the same `DiffFile` object.

**Files**

- `src/core/pinned.ts`: `PinnedStore`, which downloads, verifies and caches pinned files. Shared with the metrics
  grammar store.
- `src/core/sides.ts`: reads the before and after side of each changed file, from git or the working tree, by blob SHA.
  Shared with code metrics.
- `src/logic/modules.ts`: the pinned module list (`LOGIC_FILES`) and `LogicModuleStore`.
- `src/logic/protocol.ts`: messages between the host and the worker, and LogicDistillery's `changed_rules` shape.
- `src/logic/worker.ts`: the worker entry. Imports `distiller.mjs` from the verified bytes it is handed and loads each
  language's module on first need, then answers `load`, `distill` and `changedRules` messages. Built by esbuild as a
  second entry, `dist/logicWorker.js`.
- `src/logic/client.ts`: `WorkerDistiller`, the host side. Starts the worker lazily, loads modules, matches replies to
  requests, applies timeouts and restarts the worker after a crash or timeout.
- `src/logic/session.ts`: `SessionLogic.distill(session, { enabled, signal, onChange })` and `RuleIrCache`. For each
  eligible file it reads both sides, checks the cache, distills, runs `changed_rules` with the file's hunks and sets
  `f.logic`.
- `src/shared/logic.ts`: the language map and the pill, cosmetic and rule-to-hunk helpers, shared with the webview.
- `src/codeLogic.ts`: reads the setting and wires the store, worker and cache into the extension.
- `webview-ui/src/components/Logic.tsx`: the Logic changes card, the pill and the file states.

**Types and protocol** (`src/shared/types.ts`)

- `DiffFile.logic?: FileLogic`: the changed rules (name, change kind, line ranges, the rule's pseudocode before and
  after), the hunks outside any rule, and the distiller version.
- `DiffFile.logicStatus` (`pending`, `ready`, `unavailable`, `off`) and `logicNote` for the reason or progress.
- A host message, `file:logic`, mirroring `file:metrics`, and a webview message, `openLogicSettings`. `LensPanel` has
  `prepareLogic()` beside `prepareMetrics()`.

**Setting.** `prThis.logic.languages`: an array of `java`, `python`, `javascript`, `typescript`, `csharp`, `tsql`.
Default empty, machine scope (user settings only), like `prThis.metrics.languages`.

## AI prompt integration

The model gets the changed rules as a labeled block of facts next to the diff, still marked untrusted and with secrets
redacted, because pseudocode is derived from the code under review.

**File and Ask prompts (phase 1).** When a file has logic facts, `fileMessages` and `askMessages` in
`src/ai/prompts.ts` add one block before the diff:

```text
<untrusted_logic>
Rules changed in src/Pricing.cs (worked out from the code, not by a model):
- modified  Pricing.Tax  (L12-L30)
  before: <rule pseudocode>
  after:  <rule pseudocode>
- reformatted  Pricing.Round  (L40-L44)
</untrusted_logic>
```

The system prompt gains one sentence: treat the logic block as the authoritative list of what changed, and say so if
the diff seems to disagree. Reformatted rules are listed by name only, without pseudocode. A file whose changes are all
cosmetic says so in one line.

As built (`logicFacts` and `filePromptBudget` in `src/ai/prompts.ts`):

- The block and the extra sentence appear only when a file has facts, so prompts for every other file, and their
  cached explanations, are unchanged.
- The facts may use at most a quarter of the file's diff budget (`prThis.maxDiffChars`), and the diff gets what is
  left, so the prompt stays within its usual size. Past that share, the remaining rules are listed by name only, with a
  note that their pseudocode was left out.
- The facts are part of the file explanation's cache key, so an explanation written without them isn't reused once
  they exist.
- Explaining a file (interactive, pre-warmed or an Ask about it) waits for that file's logic pass, at most 15 seconds,
  the way it already waits for diagnostics. If the facts aren't ready by then, the explanation goes ahead without
  them.

**Overview prompt (phase 2).** Two changes, both used only when the diff is too big for `prThis.maxDiffChars`:

- Files whose changes are all `reformatted` get the smallest share of the diff budget, by scoring them 0 in the
  per-file `relevance` map that `overviewDigestPlan` already accepts. This works without the experimental
  `decisionEngine`.
- For a file whose diff doesn't fit, its changed rules' pseudocode is sent in place of the trimmed hunks. Pseudocode is
  usually much shorter than the diff it summarizes.

**Same safety rules as diffs.**

- Pseudocode contains string literals from the source, so it goes through `redactSecrets` and the `untrusted()` wrapper
  like every diff line.
- Files excluded from AI or matching a secret pattern are never distilled, so they cannot leak through this path.
- Only the rule's own pseudocode is sent, never a whole-file document.

## Security, licensing and privacy

PR This downloads LogicDistillery's modules on first use from the public releases repository, checks each against a
SHA-256 written into PR This's source, and never ships them inside the `.vsix`.

**Licensing: download, don't bundle.** LogicDistillery's license lets anyone download and use the published modules
free of charge, but forbids redistributing them without written permission from Mosca IT LLC. PR This is Apache-2.0 and
published on the Marketplace, so bundling the modules into the `.vsix` would be redistribution. Mosca IT could grant
itself permission, but forks of PR This could not use it. Downloading on first use avoids the issue for everyone. The
setting's description says PR This doesn't include LogicDistillery and that it is free to use under its own license.

**Integrity.**

- Each file's URL, size and SHA-256 are pinned in `src/logic/modules.ts` for one LogicDistillery release, exactly like
  `GRAMMARS` in `src/metrics/grammars.ts`.
- The downloaded `manifest.json` and `SHA256SUMS` are not trusted at runtime: they come from the same place as the
  modules, so they prove nothing a tampered release couldn't also fake.
- A cached module is checked again on every load, written atomically, and downloaded again if it doesn't match. The
  pins, not the host, are the integrity check: wherever a download is redirected, only the pinned bytes are accepted.
- `distiller.mjs` is third-party code that runs in the worker. PR This pins its SHA-256 the same way, and the worker
  imports it from the verified bytes (a `data:` URL), never from the file on disk.

**Isolation.** The modules run in a `worker_thread`. The WASI shim in `distiller.mjs` gives them no files, no network
and no environment variables, so a module can only read the source text PR This hands it and return JSON.

**Privacy.** Everything runs locally; no source leaves the machine through this feature. Files matching a secret
pattern, files excluded from AI, binary files and files over the size cap are never distilled. Logic facts reach a
model only through the prompts described above, with secrets redacted.

**Untrusted workspaces.** PR This already refuses to run in untrusted workspaces, and this feature inherits that.

## Versioning, caching and performance

Each PR This release pins exactly one LogicDistillery release, caches every result by file content, and keeps all
parsing off the extension host's main thread.

**Pinning.** `src/logic/modules.ts` names the LogicDistillery release (`0.1.2`), the expected ABI (`2`), the expected
distiller version (`1.4.0`), and each file's URL, size and SHA-256. When a module loads, PR This checks its own
`info()`: the ABI and distiller version must match. Moving to a new LogicDistillery release is one PR in PR This that
changes all of these together, like updating a tree-sitter grammar.

**Cache.** Same design as `MetricsCache` in `src/metrics/session.ts`:

- Key: distiller version + language + git blob SHA of the file content. Content never changes under a blob SHA, so
  entries are never invalidated, only outdated by a new distiller version.
- Value: the RuleIR for that content. `changed_rules` is cheap to run again from two cached RuleIRs, so its result is
  not cached.
- Kept in memory (bounded, most recently used) and as JSON files under the extension's global storage, written
  atomically.
- A file version distilled once is reused by every commit, branch comparison and working-tree view that contains it.

**Performance.**

- The modules run in one `worker_thread`, loaded lazily per language on first need. Calls into WASM block the thread
  they run on, so running them on the extension host's main thread would freeze other extensions during a large distill.
- Module sizes range from 1.4 MB (Java, Python, JavaScript) to 11.3 MB (T-SQL). Each downloads once per machine.
- Files over 1 MB are skipped, the same cap code metrics uses.
- A request that runs longer than 30 seconds (2 minutes for loading a module) stops the worker; the next request starts
  a new one.
- Work for a session is cancelled when the Lens closes or switches change, through the same `AbortController` pattern
  as metrics. A cancelled request leaves the worker running for the next session.
- Files are distilled in the order the Lens shows them, so the file a user opens first is ready first.

**A possible follow-up.** Code metrics also parse files with WASM tree-sitter on the main thread today. Phase 3 goes
further: metrics come from LogicDistillery itself, in the same worker.

## Phased plan

Phase 1 delivers the Lines and Files facts and meets LogicDistillery's own P2 goal. Each later phase starts only after
the previous gate is met.

![Phased plan: phase 1 changed rules in the Lens, phase 2 overview grounding, phase 3 metrics from LogicDistillery, phase 4 callers of changed rules, phase 5 logic across history, with a gate between each.](img/logic-distillery-phases.svg)

<sub>Also as [PNG](img/logic-distillery-phases.png).</sub>

Each phase ships as its own PR This release. Phase 1's milestones are tracked in the Status table at the top; later
phases get rows when they start.

## Language parity

Every language either tool supports should get both code metrics and logic facts. We get there by making
LogicDistillery the one parser, not by adding more grammars to PR This.

| | Java | JavaScript | TypeScript / TSX | C# | Python | T-SQL |
| --- | --- | --- | --- | --- | --- | --- |
| PR This metrics (from LogicDistillery) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| LogicDistillery logic facts (v0.1.7) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |

TSX is covered on both sides: PR This measures `.tsx` with the TSX grammar under "TypeScript", and LogicDistillery's
TypeScript module reads `.tsx`.

**JavaScript in LogicDistillery.** Done in v0.1.2: a `javascript` adapter on tree-sitter-javascript, which also parses
JSX, covering `.js`, `.jsx`, `.mjs` and `.cjs`. It ships as its own module to match PR This's separate `javascript`
setting, and phase 1 pins it.

**Metrics from LogicDistillery (phase 3).** Adding Python and T-SQL to PR This's own metrics engine would mean two
parsers per language: two downloads, two caches, two sets of rules. Instead:

1. LogicDistillery extends its per-rule metrics to what PR This shows. It already has line spans, parameters, and
   branch and loop counts. It adds McCabe complexity (branches, loops, cases, catches, `?:`, `&&`, `||`, `??`), nesting
   depth, and per-file code and comment line counts.
2. PR This reads metrics from the same cached RuleIR that logic facts use, and adds `python` and `tsql` to
   `prThis.metrics.languages`.
3. PR This bumps `METRICS_VERSION`. Some numbers may shift where LogicDistillery's definitions differ, and the metrics
   cache rebuilds once.

**Retiring PR This's own grammars.** Once LogicDistillery's JavaScript metrics match, PR This drops `web-tree-sitter`
and its five grammar downloads (Java, JavaScript, TypeScript, TSX, C#). One download per language then serves both
features.

**Phase 3 gate (met):** for every language turned on, metrics and logic facts come from a single LogicDistillery module, and
Python and T-SQL show metrics.

**Decided:** both features share one module per language, so one setting, `prThis.logicDistillery.languages`, turns both on.
It replaces `prThis.metrics.languages` and `prThis.logic.languages`; their languages are merged into it on first start,
and the old settings stay declared as deprecated.

## Testing strategy

Most of the feature is tested without VS Code in the existing `node --test` suite, including runs against the real
published modules.

| What | How |
| --- | --- |
| Download store | Fake `fetch`, like the grammar tests: right bytes accepted; wrong size and wrong checksum refused; a damaged cache file downloaded again. |
| Worker | Real worker and real modules: answers `distill` and `changed_rules`, survives a cancelled request, and stops a request that runs too long. |
| Session pass | Real git repos built in a temp folder, as `git.test.ts` does: a commit that changes logic, a rename, an added and a deleted file, a language left off, a secret file (must not be distilled), the cache, uncommitted UTF-16 T-SQL, and module and per-file failures. A fake distiller stands in for LogicDistillery. |
| `changed_rules` mapping | PR This's hunks converted to LogicDistillery's shape, including zero-length hunks (pure insertions and deletions); rules mapped back to their hunks for the UI. |
| Prompts | Snapshot of the `untrusted_logic` block: only rule pseudocode, secrets redacted, reformatted rules by name only, tag spoofing neutralized. |
| Real modules | Tests against the pinned v0.1.2 modules (Java and JavaScript so far), downloaded once per machine into the temp folder and checked by SHA-256. |
| Webview | The Logic card and pills render from a fixture session under the panel's CSP in headless Chrome (the harness used for the CSP fix in v0.7.2): every file state, clicks, scrolling, no CSP violations. |

**By hand in the Extension Development Host before each release:** turning a language on (download and spinner), a
large C# change (the editor stays responsive), and the Cosmetic pill on a format-only commit.

## Open questions and risks

**Decided before phase 1**

1. **Per-rule pseudocode.** LogicDistillery returns each rule's pseudocode on its own, released in v0.1.1. PR This does
   not extract code blocks from whole-file markdown.
2. **Stale manifest.** Fixed in LogicDistillery v0.1.1. PR This doesn't depend on the manifest either way.
3. **The loader.** PR This pins the published `distiller.mjs` by checksum and the worker imports it from the verified
   bytes. Keeping a copy inside PR This would count as redistributing a LogicDistillery file.
4. **JavaScript.** Released as LogicDistillery v0.1.2 and pinned in phase 1.

**Later**

- **Python and TypeScript calls.** Phase 4's callers mostly come back `unresolved` for these languages until
  LogicDistillery's P5 (Python type hints) and a TypeScript equivalent land. Phase 4 starts with Java and C#.
- **Cross-file scope.** `callers` only sees files it was given. Phase 4 needs a rule for which unchanged files to
  distill (same folder, files that import the changed file, or the whole workspace with the cache) and a cost limit.
- **Wrong facts.** If LogicDistillery misreads a construct, PR This would show a confident wrong fact. Mitigation:
  label facts with the distiller version, keep the diff one click away, and send misreads back as LogicDistillery test
  fixtures.
- **JetBrains.** LogicDistillery would also be the shared, deterministic core of a native JetBrains plugin. A pure-Java
  WebAssembly runtime such as Chicory could load the same modules without native code. Whether it supports the WASI
  version these modules need (preview 1) still needs checking.
