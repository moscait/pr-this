<p align="center">
  <img src="media/icon.png" alt="PR This icon: a pull-request branch graph beside an exclamation mark" width="128" height="128">
</p>

# PR This — AI Change Lens for Visual Studio Code

Understand any commit, branch comparison, or uncommitted working change at a glance. Zoom continuously from a one-line intent down to hunk-level explanations, powered by locally running AI or popular cloud offerings.

<p align="center">
  <a href="https://youtu.be/p0EruS_rgww"><img src="https://img.youtube.com/vi/p0EruS_rgww/maxresdefault.jpg" alt="How to use PR This: watch the video on YouTube" width="640"></a>
  <br>
  <a href="https://youtu.be/p0EruS_rgww"><b>▶ Watch how to use PR This</b></a> (2½ minutes): install it, choose an AI provider, and review a commit.
</p>

Inspired by [PR Lens](https://github.com/coldteadotai/pr-lens), built natively by **Mosca IT LLC** as an interactive Visual Studio Code extension with animated architecture diagrams, blast-radius analysis, and code-review navigation.

---

## Highlights

- **4 Zoom Levels**:
  - **Level 0 (Intent)**: Why the change exists, summary of what changed, risk assessment, key changes, and review focus areas.
  - **Level 1 (Architecture)**: Animated component DAG with data-flow tracing and step-by-step walkthrough ("Play flow").
  - **Level 2 (Files)**: File cards grouped by component or folder with status badges, +/- bars, and intent summaries.
  - **Level 3 (Lines)**: Side-by-side file tree and hunk-by-hunk AI commentary highlighting potential bugs and edge cases.
- **Static Analysis on Changed Lines**: problems your language extensions and linters report (TypeScript, ESLint, Pylance, …) on the lines a change adds, shown at every level and passed to the AI. See [Static analysis](#static-analysis).
- **Opt-In Code Metrics**: deterministic before/after cyclomatic complexity, nesting depth, parameter count, function length, and line counts for Java, Python, JavaScript, TypeScript, C# and T-SQL, measured locally by LogicDistillery. See [Code metrics](#code-metrics).
- **Opt-In Logic Changes (LogicDistillery)**: which functions and methods (rules) a change added, removed, changed the logic of, or only reformatted, with before/after pseudocode, for Java, Python, JavaScript, TypeScript, C# and T-SQL. Worked out locally, without an AI model, and given to the AI as facts. See [Logic changes](#logic-changes).
- **Precomputed CI Results (`pr-this-ci`)**: compute LogicDistillery logic changes, repo-wide callers, code metrics (and opt-in AI explanations) once in CI or on a self-hosted mirror box and store them as ed25519-signed git notes (`refs/notes/pr-this`) so reviewers see verified facts immediately. See [Precomputed CI results (PR This CI)](#precomputed-ci-results-pr-this-ci).
- **Commit History Filtering**: search the full git history in the Changes view by branch (only commits in the branches you pick, or not in them, such as what your branch adds to `main`), commit hash (full or partial, such as the short hash on a Lens tab), commit message, author (or authors to leave out, such as bots), date range (`since` / `until`), include/exclude file patterns (globs, brace groups, or path substrings), and minimum/maximum files or lines changed, or by the AI's risk rating (see [Risk filter](#risk-filter)) — or right-click any file/folder in the Explorer or editor tab and choose **Show Commits Touching This Path**.
- **Any Git Change Scope**:
  - Uncommitted working changes (staged + unstaged + untracked).
  - Individual commits (browse commit history or right-click from VS Code Timeline).
  - Branch / range comparisons (PR-style merge-base diffs).
- **Run Locally or in the Cloud**:
  - **Local**: Ollama (e.g. `qwen2.5-coder:7b`, `deepseek-coder`, `llama3.1`), LM Studio, or any OpenAI-compatible server (vLLM, llama.cpp).
  - **Gateway**: optionally send requests through an [OpenZiti LLM Gateway](https://github.com/openziti/llm-gateway), which routes them to cloud or self-hosted models.
  - **Cloud**: OpenAI (default `gpt-4.1-mini`), Anthropic Claude (default `claude-sonnet-5-5`), Google Gemini (default `gemini-flash-latest`, Google's alias for its current Flash model). The model picker lists every chat model your API key can use, and requests adapt to models that reject parameters such as `temperature`.
  - `prThis.reasoningEffort` (default `medium`) sets how long reasoning models think: lower for faster overviews, `high` for the most thorough review.
  - API keys are stored in VS Code SecretStorage — never saved to settings or plain text.
  - Provider, model, base URL, max diff size, and background pre-warming can only be set in user settings, so a repository's `.vscode/settings.json` cannot send your API key or code to another server or force expensive cloud calls.
  - Files that commonly hold secrets (`.env`, private keys, certificates, `.npmrc`, …) are listed but never sent to the AI, whatever `prThis.excludeFromAI` says, unless you turn on `prThis.sendSecretFiles`. Templates such as `.env.example` are sent.
  - Large untracked files (over 512 KB) are listed but not read, and at most 200 untracked files are included; you are told when files are left out.
- **Interactive Review Q&A**: Ask follow-up questions about the change (`Cmd+K` / `Ctrl+K`).
- **AI References Checked Against the Facts**: names an explanation or answer writes in code style (a file, a rule, field or constant, a caller, a sheet or a workbook cell) are underlined when the change's exact facts confirm them, and the tooltip shows the fact. A clear near miss, such as a file the change has in another folder, gets a warning underline instead. A meter in the header shows how much of the current view is deterministic rather than AI-written ("72% deterministic", by characters; click it for the breakdown by source and any contradicted references, and it waits while content loads), and each Ask answer shows how many of its references the facts confirm. See [docs/design/determinism-index.md](docs/design/determinism-index.md).
- **Commit Message Suggestions**: Under **Uncommitted changes** in the PR This view, a **condensed** message (one line) and a **detailed** one (subject plus a body explaining what changed and why) are written in the background, so you can compare them. Expand the detailed one to read its body; click either to put it in the Source Control commit box; hover for **Copy** and **Regenerate**.
  - They describe your staged changes when anything is staged (what `git commit` will record), otherwise all uncommitted changes.
  - They are cached by the change itself, so they are only written again when the files change, the provider or model changes, or you click **Regenerate**.
  - `prThis.commitMessages`: `background` (default), `onClick` (write each only when you click it), or `off` (hide the rows and buttons). In `background` mode your uncommitted changes go to the configured provider without a click whenever they change.
  - Also available from the sparkle button in the Source Control view and **PR This: Generate Commit Message…** in the command palette, which use the same cached messages.
- **Markdown Export**: Copy formatted change summaries ready to paste directly into GitHub / GitLab PR descriptions.
- **Theme-Native GUI**: Built with React, Vite, Framer Motion, and VS Code CSS design tokens.

## Language support

AI explanations, Ask and commit messages work for changes in any language, because the AI reads the diff itself. The deterministic features below are opt-in and cover these languages. One setting, `prThis.logicDistillery.languages`, turns both on per language:

| | Java | JavaScript | TypeScript / TSX | C# | Python | T-SQL |
| --- | --- | --- | --- | --- | --- | --- |
| [Logic changes](#logic-changes) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |
| [Code metrics](#code-metrics) | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ |

[Static analysis](#static-analysis) covers whatever your installed language extensions and linters report, such as Pylance for Python.

---

## Installation

### From the Visual Studio Marketplace (recommended)

Search for **PR This** in the **Extensions** view (`Cmd+Shift+X` / `Ctrl+Shift+X`) and click **Install**, or run:

```bash
code --install-extension moscait.pr-this
```

### Option A: Install Pre-Packaged Extension (`.vsix`)

Download the `.vsix` from the [latest GitHub release](https://github.com/moscait/pr-this/releases/latest).

#### Via VS Code Command Line:
```bash
code --install-extension pr-this-<version>.vsix
```

#### Via VS Code User Interface:
1. Open VS Code.
2. Go to the **Extensions** view (`Cmd+Shift+X` on macOS or `Ctrl+Shift+X` on Windows/Linux).
3. Click the **`...`** (Views and More Actions) menu at the top-right corner of the Extensions pane.
4. Select **Install from VSIX...**.
5. Choose the downloaded `pr-this-<version>.vsix` and click **Install**.

---

### Option B: Build and Package from Source

#### Prerequisites
- **Node.js** (v18 or higher; v20+ recommended).
- **npm** (v9 or higher).
- **Git** installed and available on `PATH`.
- VS Code 1.101.0 or higher.

#### 1. Clone & Install Dependencies
```bash
git clone https://github.com/moscait/pr-this.git
cd pr-this
npm install
```

#### 2. Build the Extension & Webview
```bash
npm run build
```
This compiles the webview bundle via Vite into `dist/webview/` and the extension host bundle via esbuild into `dist/extension.js`.

#### 3. Package as `.vsix`
```bash
npm run package
```
This generates `pr-this-<version>.vsix` in the project root directory.

#### 4. Run Tests & Typecheck (Optional)
```bash
# Run unit tests
npm test

# Typecheck both extension and webview
npm run typecheck
```

---

## Development & Debugging

You can run and debug the extension directly inside VS Code without packaging:

1. Open the repository root in VS Code:
   ```bash
   code .
   ```
2. Press **`F5`** (or select **Run > Start Debugging** from the menu).
   - This automatically runs the `npm run build` task and launches an **Extension Development Host** window.
3. In the new window, open any git repository folder.
4. Click the **PR This** icon in the Activity Bar (left sidebar) or press `Cmd+Shift+P` / `Ctrl+Shift+P` and choose:
   ```text
   PR This: Open Change Lens
   ```

To watch for changes during development:
```bash
# In terminal 1 (watch extension host):
npm run watch:ext

# In terminal 2 (watch webview UI):
npm run watch:webview
```

---

## Configuring an AI Provider

After opening the extension:
1. Press `Cmd+Shift+P` (or `Ctrl+Shift+P`) and choose:
   ```text
   PR This: Configure AI Provider
   ```
   *(Or click the provider chip in the top right of the Change Lens panel).*
2. Select your preferred provider:
   - **Ollama (Local)**: Default `http://localhost:11434`. Auto-detects installed models (e.g. `qwen2.5-coder:7b`). Make sure `ollama serve` is running.
   - **LM Studio (Local)**: Default `http://localhost:1234/v1`.
   - **OpenAI-compatible**: Custom base URL for vLLM, llama.cpp, LiteLLM, or OpenRouter.
   - **OpenZiti LLM Gateway** (optional): Default `http://localhost:8080/v1`. See [Using the OpenZiti LLM Gateway](#using-the-openziti-llm-gateway).
   - **Google Gemini**: Paste your API key (defaults to `gemini-flash-latest`).
   - **Anthropic**: Paste your API key (defaults to `claude-sonnet-5-5`).
   - **OpenAI**: Paste your API key (defaults to `gpt-4.1-mini`).

### Using the OpenZiti LLM Gateway

[openziti/llm-gateway](https://github.com/openziti/llm-gateway) puts OpenAI, Anthropic, and self-hosted models behind one OpenAI-compatible endpoint. PR This connects to it over standard OpenAI-compatible HTTP(S) (it does not embed the OpenZiti SDK).

- **Address**: the gateway's `listen` address plus `/v1`, e.g. `http://localhost:8080/v1`.
- **API key**: optional. If the gateway has `api_keys` enabled, paste a virtual key from `llm-gateway genkey`. It is stored in SecretStorage for that gateway address only. When using `zrok access private` or a local OpenZiti tunneler, enabling `api_keys` on the gateway is recommended so other processes on the same machine cannot use the loopback listener unauthenticated.
- **Model**: the gateway routes by model name: `gpt-*`, `o1-*`, `o3-*` go to OpenAI, `claude-*` goes to Anthropic, and everything else goes to the gateway's self-hosted backends (Ollama, vLLM, llama-server, …). Leave the model empty to use the gateway's `auto` model, which exists only when semantic routing is enabled.

**zrok is optional.** You don't need zrok or OpenZiti on your machine to use the gateway. zrok matters in only two cases:

- The gateway runs on another machine and is shared **privately** over zrok. Run `zrok access private <share-token>` and use the local address it prints as the base URL. A **public** zrok share gives you an HTTPS URL to use directly.
- The gateway reaches its own backends through zrok (`zrok_share_token` in its config). That is the gateway's business; PR This is not involved.

> [!CAUTION]
> **The gateway is treated as a cloud provider, even on `localhost`.** A local address does not mean your code stays local: depending on the model, the gateway may forward your diffs to OpenAI or Anthropic, and PR This cannot see its routing config. So the panel shows a cloud badge, background pre-warming is off unless `prThis.backgroundPrewarm` is `always`, and the larger cloud diff budget applies. Choose a model your gateway routes to a self-hosted backend if your code must not leave your network.

> [!WARNING]
> Use `https://` for a gateway on another host. PR This refuses unencrypted `http://` requests to non-loopback hosts unless you explicitly enable `prThis.allowInsecureHttp` in user settings (which the setup wizard sets if you confirm **Use Anyway**).

---

## Risk filter

Every overview rates a change's risk as low, medium or high. **Filter Commits… → Risk at least… / Risk at most…** narrows the Changes view to commits in that range, together with any other filter.

- **What gets rated.** PR This rates the newest 50 commits that match the rest of the filter, in the background. Change how many with `prThis.scan.count` (1–500) and which end of history with `prThis.scan.order` (`newest` or `oldest`). The [logic filters](#logic-filters) share this window.
- **As ratings arrive.** Matching commits are listed by date, so new matches slot into place. Commits not rated yet wait under **Not scanned yet**, and rated commits outside the range under **Below the filter** (or **Above**). The filter row shows progress with **Pause** and **Resume**, and the view's badge counts the matches.
- **Everywhere.** A rated commit shows its risk as a red, amber or green dot with the reasons in its tooltip, filtered or not. A hollow dot means a different model rated it.
- **Cost.** Rating a commit that hasn't been explained yet is one overview request, the same as opening it. Commits already explained are free, and so is a commit that only reformats code or changes comments in languages turned on in `prThis.logicDistillery.languages`: LogicDistillery finds that on this machine and the commit is rated low without asking the model. With a local model the scan just runs; with a cloud provider PR This asks first, unless `prThis.backgroundPrewarm` is `always`. Interactive work always goes first.
- Ratings are kept in `globalStorageUri/risk` and cleared with **PR This: Clear Explanation Cache**.

## Logic filters

With LogicDistillery turned on for a language (see [Logic changes](#logic-changes)), the commit filter can look at what each commit did to the code's logic, not just which files it touched:

- **Filter Commits… → Rule changed…** keeps commits that added, removed or changed the logic of a matching rule or field. Type a glob (`*Fee*`) or part of a qualified name (`Fees.lateFee`), case-insensitive. Reformatting doesn't count, and neither does a rule moved to another file unchanged; one moved *and* changed does.
- **Filter Commits… → Hide cosmetic-only commits** leaves out commits that only reformat code or change comments.

Both combine with every other filter, including the risk filter, and scan the same window (`prThis.scan.count` and `prThis.scan.order`). The work is local and free, so it starts without asking: LogicDistillery reads each commit in the background, against its first parent, and commits move out of **Not scanned yet** as it goes. Each commit's tooltip lists the rules it changed.

- **What can be read.** Files in a language turned on, up to 1 MB per version. Excluded and secret-like files are never read, and commits changing more than 300 files are not read at all. A commit with a file that couldn't be read is never called cosmetic-only, and its tooltip says how many files were left out.
- Summaries hold rule names and change kinds only, no code. They are kept in `globalStorageUri/logic-history` and cleared with **PR This: Clear Explanation Cache**.

## Logic history

**PR This: Show Logic History** (also in the editor's context menu) lists the commits that changed the logic of the function or method under the cursor, newest first, in a **Logic History** view in the PR This sidebar. A rule card in the Change Lens has a **History** button that does the same.

- **What counts.** Commits that added, removed or changed what the rule does. Reformatting doesn't count. The history follows the rule when its file is renamed, when it moves to another file, and when its parameter types change.
- **Each entry** shows the commit, its author and the kind of change. Click it to compare the rule's pseudocode before and after that commit; **Open Commit** opens it in the Change Lens.
- **How far back.** At most the last 100 commits of the file. The view says how far back it looked, whether it reached the commit that added the rule, and how many commits had files it couldn't read. It never claims a rule has no history. Merge commits are skipped: the commit that made a change on a branch is listed instead.
- It starts from the last commit, so changes you haven't committed aren't in it. It uses the same local summaries as the [logic filters](#logic-filters), so it is free and nothing leaves your machine.

## Static analysis

PR This shows the problems your installed language extensions and linters report, limited to the lines the change adds. It runs no analysis of its own, so what you see depends on which extensions you have (TypeScript, ESLint, Pylance, rust-analyzer, …).

**Where to find it**
- **Intent**: a *Static analysis* card with error, warning and info counts across the change and the files with the most problems. Click a file to jump to its lines.
- **Files**: error, warning and info counts on each file card.
- **Lines**: a colored dot per file in the sidebar, counts in the file header, and each message directly under the line it applies to, with the tool and rule (e.g. `[eslint] (no-unused-vars)`).
- **The AI**: problems on a file's changed lines are included when it explains that file or answers questions about it. Credential-shaped strings in messages are redacted first.

**How it works**
- When the Lens opens, PR This opens each changed file in the background (no editor tabs) so your language extensions analyse it, and waits a few seconds for their results. Up to 60 files per change are opened; files over 1 MB are skipped. Set `prThis.staticAnalysis` to `reportedOnly` to use only results that already exist, or `off` to turn it off.
- Results always describe the file **as it is on disk now**. For a commit or branch comparison, they are only shown for files whose content on disk still matches that version. Otherwise they would point at the wrong lines, so the file says *changed on disk since this version* instead.
- A file with unsaved edits shows no results until you save it.
- A file no language extension looked at shows no count rather than "no problems".

## Code metrics

Opt-in, deterministic metrics for **Java, Python, JavaScript, TypeScript, C#, T-SQL, PostgreSQL and MySQL**, measured on both sides of every change so you can see whether it made the code more or less complex. Turn languages on with `prThis.logicDistillery.languages` in your user settings, for example `["typescript", "java"]`; the same setting turns on [logic changes](#logic-changes). Metrics are off by default.

**What is measured**
- Per function: **cyclomatic complexity** (McCabe: 1 plus each `if`, loop, `case`, `catch`, `?:`, `&&`, `||` and `??`), **nesting depth** of control structures, **parameter count** and **length** in lines.
- Per file: total complexity, code lines, comment lines and number of functions.
- Java and C# lambdas count toward the method that contains them. In JavaScript and TypeScript, each function, including each arrow function, is measured on its own, as ESLint does. Declarations without a body (abstract and interface methods, C# `get;` auto-properties) are not counted.
- Python: `elif`, `except`, `and`/`or`, `match` cases (except `case _`) and the `for`/`if` of comprehensions also count; lambdas count toward their `def`, `self` counts as a parameter, and docstrings count as comment lines.
- T-SQL: procedures, functions, triggers and views are measured. `IF`, `WHILE`, `CASE WHEN`, `BEGIN CATCH` and `IIF` count, and `AND`/`OR` count only in an `IF` or `WHILE` condition, never in `WHERE`, `ON` or `HAVING`. Parameters are the `@` parameters.

**Where to find it**
- **Intent**: a *Code metrics* card with complexity, functions over 10 and code lines before → after across the change, and the functions whose complexity rose the most.
- **Files**: a `CC before → after` pill on each file card, amber when complexity rose and green when it fell.
- **Lines**: a table of the functions whose metrics changed (added, removed or changed), with links to each function. Functions above 10 are marked *complex*.

**How it works**
- Files are measured by [LogicDistillery](https://github.com/moscait/logic-distillery-releases), the same module that describes [logic changes](#logic-changes), so the numbers do not depend on which extensions you have installed. Results for older versions come straight from git, so commits and branch comparisons are measured exactly as they were, with no checkout.
- Each version of a file is parsed once and cached by its git hash in VS Code's global storage (`globalStorageUri/logic`), shared with logic changes.
- The first time a language is used, its LogicDistillery module (1.4–11 MB) is downloaded once from the official LogicDistillery release and checked against a SHA-256 checksum pinned in the extension. A file that does not match is never loaded. One download per language serves both metrics and logic changes.
- Files over 1 MB, binary files and files that commonly hold secrets are not measured. A file with syntax errors is still measured, with a note that the numbers may be off.

## Logic changes

Opt-in, deterministic descriptions of the **rules** (functions, methods, procedures) a change touches, from [LogicDistillery](https://github.com/moscait/logic-distillery-releases). Supported languages: **Java, Python, JavaScript, TypeScript, C#, SQL (T-SQL, PostgreSQL and MySQL) and Excel workbooks** (see [Excel workbooks](#excel-workbooks)). Each `.sql` file is read in the dialect its text shows, as LogicDistillery decides it (`.pgsql` and `.psql` are PostgreSQL); a script that shows none, such as a migration of `ALTER TABLE`s, is read in the dialect most of the change's other scripts use, or T-SQL. Turn on each dialect you use (`tsql`, `postgresql`, `mysql`); the suggestion banner names the one it found. Turn languages on with `prThis.logicDistillery.languages` in your user settings, for example `["java", "tsql"]` (the same setting turns on [code metrics](#code-metrics)), or click the LogicDistillery mark (a small still) in the Change Lens header. It is off by default.

When a change has files in a supported language that is off, the Change Lens offers to turn it on: **Turn on Java, C#** adds those languages to the setting and describes the change straight away, after saying how large the downloads are. **Not now** hides the offer for that change; **Don't suggest again** stops suggesting those languages on this computer.

**What counts as a logic change**
- **Deterministic, not AI-guessed.** LogicDistillery parses both the before and after versions of each file on your machine into a normalized structural representation (RuleIR) and pseudocode, then matches and compares them rule by rule (functions, methods, procedures, fields, and workbook formulas/validations/calculations).
- **Logic changed (`added`, `removed`, `modified`):** a rule is added or removed; its distilled behavior changes (branches, conditions, calls, expressions, return values, SQL statements, or workbook formulas); or a field/constant initializer changes (for example `RATE = 5` → `RATE = 7`, or a named workbook constant). In Excel workbooks, a **calculation** also counts as changed whenever any formula, validation, or constant it uses changes.
- **Reformatted / Cosmetic:** the git diff touches a rule or field, but its distilled representation before and after is identical—such as whitespace, indentation, line wrapping, or comments. When every touched rule and field in a file is only reformatted and nothing changed outside rules, the file is marked **Cosmetic** (or **Formatting only** for a workbook).
- **Moved rules:** in the Change Lens, a rule moved to another file shows as removed from one file and added to the other. Across commit history (the **Hide cosmetic-only commits** filter and rule history), LogicDistillery recognizes a rule moved unchanged, so a commit that only moves rules counts as cosmetic.
- **Conservative by design:** changes outside rules (such as top-level code), workbook cell data edits (**Data only**), or files in languages that are off or couldn't be read are never marked cosmetic-only.

**Where to find it**
- **Header**: the LogicDistillery mark is in colour while LogicDistillery is describing or has described this change, and grey and hollow when it is off or no file is in a language you turned on. Hover it for details; click it to choose languages.
- **Files**: a pill on each file card, such as `2 rules changed · 1 reformatted`. *Cosmetic* marks a file whose changes are layout or comments only.
- **Lines**: a *Logic changes* card listing each rule that was added, removed, had its logic changed or was only reformatted, with a link to its hunk and before/after pseudocode. In Java and C#, changed field declarations are listed too, with the old and new declaration: a changed initializer (`RATE = 5` → `RATE = 7`) is a logic change.
- **Callers** (Java, C#, TypeScript, T-SQL, PostgreSQL and MySQL): under each added, changed or removed rule, the rules that call it, with links to each call. They are found in the files that mention the rule's name, plus the files declaring their supertypes so inherited calls resolve, in the commit's own tree (or the working tree), and an empty list says where it looked rather than "no callers". Calls with the rule's name whose receiver type LogicDistillery couldn't determine are listed separately, dimmed, as **May also be called by**. C# code that runs a stored procedure or function counts as a caller of it. A TypeScript function outside a class is called through its imports, so its **May also be called by** list only has calls imported through a path alias (such as `@/util/helper`), which LogicDistillery doesn't follow. Callers in Python and JavaScript come once LogicDistillery can resolve their calls.
- **AI explanations**: file explanations and Ask use the changed rules as facts, so the AI is told which rules really changed and which only moved or were reformatted, and who calls them. When a change is too large for the overview to send every diff whole, files whose diff would be cut short send their changed rules and pseudocode instead, and files with only cosmetic changes get the smallest share of the space.

**How it works**
- Both versions of each file are distilled on this machine in a worker thread, so the editor stays responsive. Older versions come straight from git.
- Results are cached by distiller version and the file content's git hash in `globalStorageUri/logic`. A version of a file is only ever distilled once.
- The first time a language is used, its LogicDistillery module (1–11 MB) is downloaded once from LogicDistillery's GitHub releases and checked against a SHA-256 checksum pinned in PR This. A file that does not match is never loaded. Modules are stored in `globalStorageUri/logic-distillery`.
- PR This does not include LogicDistillery. Its modules are free to use under LogicDistillery's own license, which does not allow redistributing them, so they are downloaded rather than bundled.
- Files over 1 MB (20 MB for workbooks) and binary files other than workbooks are not distilled. A file in a language you turned on that is skipped (excluded from AI, a likely secrets file, binary, or a `.d.ts` declaration file) says why on its *Lines* level, and the header's tooltip counts skipped files.
- A rule with no *Pseudocode* button shows *no pseudocode* instead: LogicDistillery found the rule but returned no pseudocode for it.
- **Behind a proxy or firewall:** modules download with Node's `fetch`, which VS Code extends with its proxy settings (`http.proxy` or your system proxy) and your system's CA certificates while `http.fetchAdditionalSupport` is on (the default). The download needs `github.com` and `release-assets.githubusercontent.com`. If it fails, every file in that language says so, with the underlying reason (for example a refused connection or an untrusted proxy certificate).
- Finding callers searches at most 200 files per change, keeping those that mention the most changed rules. Files excluded from AI and files that may hold secrets are never searched. Searched files are cached like changed ones, so the next change in the same repository is mostly cached.

### Excel workbooks

With `xlsx` in `prThis.logicDistillery.languages`, `.xlsx` and `.xlsm` files are described like code, though git sees them as binary:

- **Rules** are formulas and data validations. Formulas filled down a column count as one, with their range. Cell references are named from defined names, table columns and header rows, so pseudocode reads `Subtotal - Discount` rather than `B6-B7`.
- **Constants** (a single cell a name or formula refers to, such as a VIP discount rate) are listed with their old and new values, like fields in code.
- **Files**: the pill says `2 formulas changed` or `1 constant changed`. **Data only** means the formulas, validations and constants are the same and only data changed; **Formatting only** means nothing but formatting changed.
- **Lines**: the *Logic changes* card is the workbook's whole change: each formula or validation with its sheet and cells (`Invoice!B8`, `Lines!D2:D201`) and its before/after pseudocode.
- **AI**: file explanations, Ask and the overview get the changed formulas in place of the diff git can't show. **Cell data is never sent**: only formulas, validations, sheet, table and column names, and the values LogicDistillery reads as constants, labels and headers (numbers, booleans, or text up to 64 characters), with secrets redacted.
- **Risk filter**: a commit that only changes workbooks' data or formatting (plus any cosmetic code changes) is rated low without asking the model.
- Workbooks up to 20 MB per version are read; larger ones show "too large to describe". Older `.xls` and `.ods` files aren't read. Workbooks matching `prThis.excludeFromAI` are never read.

---

## Precomputed CI results (PR This CI)

Instead of every reviewer downloading LogicDistillery modules and computing logic changes, callers, and metrics locally for every commit, teams can run **`pr-this-ci`** once per commit or pull request and publish ed25519-signed bundles as git notes under `refs/notes/pr-this`.

![Where PR This CI runs: CI workflows, container runners, or a self-hosted watch box compute signed git notes in refs/notes/pr-this on the remote code repository or a separate results repository; the PR This VS Code extension fetches and verifies notes against prThis.ci.publicKeys and falls back locally whenever a note is missing or untrusted.](media/pr-this-ci-topology.png)

- **Where `pr-this-ci` can run:**
  - **CI workflows (`moscait/pr-this/ci@v1`):** GitHub Actions, Forgejo Actions, or Gitea Actions on push (`--commit`) and same-repo pull requests (`--range base..head`), plus manual backfill and weekly pruning.
  - **Container or any CI runner (`ghcr.io/moscait/pr-this-ci:v1` / `npx pr-this-ci`):** GitLab CI, Jenkins, or custom build hosts without requiring Node.js on the host.
  - **Self-hosted box with no CI (`pr-this-ci watch`):** a systemd timer, cron job, or Docker Compose service maintaining bare mirrors of upstream or read-only pull mirrors and pushing signed notes to each repository's results repository (by default, the repository it mirrors).
- **Where signed notes live:** by default in `refs/notes/pr-this` on the same remote repository (`origin`). Point `prThis.ci.results` at a **separate results repository** for read-only pull mirrors, restricted CI permissions, or code-only main repositories.
- **How the VS Code extension uses them:** list your team's ed25519 public key(s) in `prThis.ci.publicKeys` (in `.vscode/settings.json` or user settings). PR This fetches `refs/notes/pr-this`, verifies the signature and LogicDistillery version, and displays verified logic changes, repo-wide callers, code metrics, and opt-in CI AI explanations immediately—even for languages turned off locally. Missing or untrusted bundles, or bundles made with a different LogicDistillery version, fall back seamlessly to local computation; uncommitted edits, VS Code static analysis, and Ask Q&A always run locally.

See [`ci/README.md`](ci/README.md) for setup, commands, container usage, and self-hosted mirror templates, and [`docs/design/ci-precompute.md`](docs/design/ci-precompute.md) for the full design.

---

## Keyboard Shortcuts

| Shortcut | Action |
| :--- | :--- |
| `+` / `=` | Zoom in one level |
| `-` / `_` | Zoom out one level |
| `1` – `4` | Jump directly to level (1: Intent, 2: Arch, 3: Files, 4: Lines) |
| `Esc` | Zoom out (or close Q&A panel) |
| `Cmd+K` / `Ctrl+K` | Open change Q&A assistant |
| `j` / `k` | Next / previous file (in Lines level) |
| `Ctrl + Scroll` | Pinch / smooth zoom between levels |

---

## Settings

| Setting | Default | Scope | Description |
| :--- | :--- | :--- | :--- |
| `prThis.provider` | `"ollama"` | User (`machine`) | AI provider (`ollama`, `lmstudio`, `openaiCompatible`, `llmGateway`, `openai`, `anthropic`, `gemini`). Can only be set in user settings. |
| `prThis.model` | `""` | User (`machine`) | Model name. Leave empty to use the provider default. Can only be set in user settings. |
| `prThis.baseUrl` | `""` | User (`machine`) | Override the provider base URL. Can only be set in user settings. |
| `prThis.allowInsecureHttp` | `false` | User (`machine`) | Allow unencrypted `http://` requests to non-loopback servers (loopback addresses are always allowed). Can only be set in user settings. |
| `prThis.temperature` | `0.2` | Workspace | Sampling temperature (`0`–`2`). |
| `prThis.reasoningEffort` | `"medium"` | Workspace | Reasoning effort (`default`, `low`, `medium`, `high`) for Claude, OpenAI reasoning models, and Ollama thinking models. |
| `prThis.maxDiffChars` | `60000` | User (`machine`) | Maximum characters of diff sent for the overview (local providers default to `24000` unless explicitly set). Can only be set in user settings. |
| `prThis.ollamaContextLength` | `32768` | Workspace | Maximum context window (`num_ctx`) requested from Ollama (sized down to 8k/16k/32k tiers when smaller). |
| `prThis.excludeFromAI` | Lockfiles, `*.min.*`, `*.map`, `*.snap` | Workspace | Glob patterns whose diffs are listed but not sent to the AI. |
| `prThis.sendSecretFiles` | `false` | User (`machine`) | Send diffs of secret-like files (`.env`, private keys, credentials, …) to the AI. Can only be set in user settings. |
| `prThis.explanationLanguage` | `"English"` | Workspace | Language the AI should write explanations in. |
| `prThis.commitCount` | `50` | Workspace | Number of recent commits to list in the sidebar. |
| `prThis.scan.count` | `50` | Workspace | How many commits a [risk filter](#risk-filter) or [logic filter](#logic-filters) scans in the background (1–500). Replaces `prThis.riskScan.count`, which is moved here automatically. |
| `prThis.scan.order` | `"newest"` | Workspace | Scan the `newest` or the `oldest` commits that match the rest of the filter. Replaces `prThis.riskScan.order`. |
| `prThis.commitMessages` | `"background"` | User (`machine`) | Commit message suggestions under Uncommitted changes: `background`, `onClick`, or `off`. |
| `prThis.backgroundPrewarm` | `"local"` | User (`machine`) | Pre-compute explanations in the background while idle: `local` only for providers that keep code on this machine, `always` for every provider (this spends cloud API calls on changes you may never open), or `off`. Can only be set in user settings. |
| `prThis.logicDistillery.languages` | `[]` | User (`machine`) | Languages to analyse with LogicDistillery, for both [logic changes](#logic-changes) and [code metrics](#code-metrics): any of `java`, `python`, `javascript`, `typescript`, `csharp`, `tsql`. A language's module is downloaded the first time it is used. Replaces `prThis.logic.languages` and `prThis.metrics.languages`, which are moved here automatically. Can only be set in user settings. |
| `prThis.staticAnalysis` | `"openFiles"` | Workspace | Show problems language extensions report on changed lines: `openFiles` opens changed files in the background so they get analysed, `reportedOnly` uses only what is already reported (usually just files open in an editor), `off` turns it off. |
| `prThis.vulnerabilityCheck` | `"off"` | User (`machine`) | Check the package versions a change brings in against [OSV.dev](https://osv.dev) (`on`/`off`). See [Privacy & Data](#privacy--data). Can only be set in user settings. |
| `prThis.vulnerabilityCheck.publicPackages` | `"send"` | User (`machine`) | With the check on, send public packages (from the npm registry, PyPI, crates.io, nuget.org or Maven Central, and Go modules not matched by `GOPRIVATE`) to OSV.dev (`send`) or don't check them (`skip`). |
| `prThis.vulnerabilityCheck.privatePackages` | `"skip"` | User (`machine`) | Packages that may be private (other registries, git, local paths, `GOPRIVATE`) stay on this computer (`skip`), or are sent too (`send`, after a confirmation). |
| `prThis.vulnerabilityCheck.privatePatterns` | `[]` | User (`machine`) | Package names never sent, whatever else is set (`*` matches anything, e.g. `@acme/*`). |
| `prThis.vulnerabilityCheck.ecosystems` | All six | User (`machine`) | Which of `npm`, `PyPI`, `Go`, `crates.io`, `NuGet`, `Maven` (also Gradle) are checked. |
| `prThis.ci.publicKeys` | `[]` | Workspace | Ed25519 public keys (`ed25519:<base64>`, from `pr-this-ci keygen`) trusted to sign `refs/notes/pr-this` CI bundles. Listing one or more keys turns CI bundle reading on. |
| `prThis.ci.results` | `"origin"` | Workspace | Git remote name or separate repository URL where PR This fetches `refs/notes/pr-this` notes. |
| `prThis.ci.fetch` | `"auto"` | Workspace | Fetch `refs/notes/pr-this` automatically (`auto`, throttled) or read only notes already present locally (`off`). |
| `prThis.ci.ai` | `"use"` | Workspace | Show verified opt-in AI overviews and file explanations from signed CI bundles (`use`), or ignore CI AI text and compute AI locally (`off`). |

---

## Extension API

Other extensions can open the Change Lens on a repository that is not in the workspace, such as a clone of an Azure DevOps or GitHub repository. PR This returns this API from `activate()`:

```ts
interface PrThisApi {
  readonly version: 1;
  reviewRange(repoPath: string, base: string, head: string, options?: { context?: string }): Promise<void>;
}

const api = vscode.extensions.getExtension<PrThisApi>('moscait.pr-this')?.exports;
if (api?.version === 1) await api.reviewRange(clonePath, lastSeenSha, 'origin/main', { context: 'AB#1234 Raise the upload limit' });
```

- Declare `"extensionDependencies": ["moscait.pr-this"]` so PR This is active before you call it. The full contract, with comments, is in [`src/api.ts`](src/api.ts); copy the types into your extension.
- `repoPath` must be the absolute top folder of a non-bare git repository. It does not need a checkout: `git clone --filter=blob:none --no-checkout` is enough, and git downloads only the file contents the diff needs.
- The review works like **Branch comparison…**: it shows the changes from the merge base of `base` and `head` up to `head`. It uses the user's configured provider, exclusions and secret-file rules, which a caller cannot change.
- `context` is optional background on the change, such as linked work item titles, for the AI to use when it explains why the change exists. It is treated as untrusted data, credential-shaped strings are redacted, and at most 4,000 characters are used.

---

## Privacy & Data

- **What is sent to your configured AI provider**:
  - The repository name, change scope, commit metadata (short SHA and commit message), the list of changed file paths and line counts, and the unified diff (bounded by `prThis.maxDiffChars`).
  - When another extension opens a review through the [Extension API](#extension-api), the same is sent for that repository, which may not be in your workspace, along with any background text the extension supplies.
  - Binary files, files matching `prThis.excludeFromAI`, and files matching built-in secret path patterns (`.env*`, private keys, certificates, `.npmrc`, `.netrc`, `.aws/credentials`, `.kube/config`, `*.tfvars`, `*.tfstate`, `secrets.*`, `service-account*.json`, `*.ziti.json`, `*.jwt`, `llm-gateway.yaml`, …) are **never sent** unless `prThis.sendSecretFiles` is explicitly enabled in user settings.
  - Credential-shaped strings (AWS access keys, OpenAI/Anthropic/GitHub/Slack/Google API tokens, `llm-gateway` virtual keys, JWTs, unquoted YAML secret tokens, and PEM private key blocks) in added or context lines are automatically replaced with `[REDACTED]` before prompts are built unless `prThis.sendSecretFiles` is enabled.
- **Local explanation cache**:
  - Generated overviews and file explanations (which paraphrase your code changes) are cached as plain-text JSON files in VS Code's extension global storage directory (`globalStorageUri/cache`), keyed by a SHA-256 hash of the prompt and provider configuration.
  - The cache keeps at most **2,000 entries** and automatically prunes entries unused for more than **30 days**.
  - Run **`PR This: Clear Explanation Cache`** (`prThis.clearCache`) from the Command Palette at any time to delete all cached explanations from disk.
- **Code metrics** (off unless you turn on `prThis.logicDistillery.languages`):
  - Measured entirely on this machine; no code, file name or metric is sent anywhere.
  - The only network request is a one-time download of each enabled language's LogicDistillery module from `github.com/moscait/logic-distillery-releases`, verified against a pinned SHA-256 checksum before it is used. It is the same module logic changes use.
  - Results are cached with logic changes' in `globalStorageUri/logic`. Delete that folder to remove them.
- **Logic changes** (off unless you turn on `prThis.logicDistillery.languages`):
  - Distilled entirely on this machine; LogicDistillery reads no files and makes no network requests. The rules it finds are sent to your AI provider only as part of the explanations you ask for, like the diff itself.
  - For Excel workbooks, cell data is never sent: only formulas, validations, names, and constants, labels and headers of at most 64 characters (see [Excel workbooks](#excel-workbooks)).
  - The only network request is a one-time download of each enabled language's module from `github.com/moscait/logic-distillery-releases`, verified against a pinned SHA-256 checksum before it is used.
  - Results (rule names, line ranges and pseudocode) are cached in `globalStorageUri/logic`. Delete that folder to remove them.
- **Dependencies and the vulnerability check**:
  - The Dependencies card is read entirely on this machine, from the change's lock files and manifests.
  - It reads npm, Yarn and pnpm lock files, `poetry.lock`, `uv.lock` and requirements files, `go.mod`, `Cargo.lock`, NuGet lock and project files, Maven's `pom.xml`, and Gradle's lock files (`gradle.lockfile`; a Gradle build without dependency locking has none).
  - Yarn 2+, pnpm, Maven and Gradle files don't say which registry a package came from. For those PR This reads your registry settings (`.npmrc`, `.yarnrc.yml`, `pnpm-workspace.yaml`, Maven's `settings.xml`, Gradle build files) on this machine, and treats packages as private when the settings name another registry or aren't clear.
  - The vulnerability check is **off** until you turn it on. Then only the ecosystem, name and version of the packages a change brings in are sent to `api.osv.dev` (run by Google); no file, path, repository or registry name. **Show what would be sent** in the card lists exactly what would go and what would stay.
  - By default only public packages are sent. Packages that may be private stay on this computer unless you set `prThis.vulnerabilityCheck.privatePackages` to `send` and confirm it; names matching `prThis.vulnerabilityCheck.privatePatterns` are never sent.
  - Turn it off from the card, for one repository only, or with **PR This: Manage Vulnerability Check…**. Results are cached for 24 hours in `globalStorageUri/dependencies` and deleted when the check is turned off.
- **Credentials & Workspace Isolation**:
  - API keys are stored in OS-backed VS Code `SecretStorage` (scoped per origin for `openaiCompatible` and `llmGateway` servers).
  - Security-sensitive settings (`prThis.provider`, `prThis.model`, `prThis.baseUrl`, `prThis.allowInsecureHttp`, `prThis.maxDiffChars`, `prThis.sendSecretFiles`, `prThis.backgroundPrewarm`, `prThis.logicDistillery.languages` and every `prThis.vulnerabilityCheck` setting) are `machine`-scoped and cannot be overridden by a repository's `.vscode/settings.json`.
