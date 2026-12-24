# Changelog

All notable changes to PR This are listed here. The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and versions follow [Semantic Versioning](https://semver.org/).

<!-- Add `## [Unreleased]` (and its compare link at the bottom) with the first change after a release; the release renames it, so no empty section ships in the extension's Changelog tab. -->

## [Unreleased]

### Added

- **Dependencies card: more files.** It now also reads `yarn.lock` (Yarn 1 and later), `pnpm-lock.yaml`, Maven's `pom.xml` and Gradle's lock files. In a `pom.xml`, versions set by a parent POM or a BOM are listed as not pinned, because that file doesn't say what they are.
- **Vulnerability check for Maven and Gradle.** If you have the check on, public Maven packages are now sent to OSV.dev too, unless you set `prThis.vulnerabilityCheck.ecosystems` yourself; leave out `Maven` there to stop that. Yarn, pnpm, Maven and Gradle files often don't say which registry a package came from, so PR This reads your registry settings on this computer and keeps packages private when those name another registry or aren't clear. Maven packages in your project's own group also stay private.
- **Private patterns match Maven groups**: `com.acme` or `com.acme.*` in `prThis.vulnerabilityCheck.privatePatterns` covers `com.acme:any-artifact`.

### Security

- **NuGet sources above the repository**: a `NuGet.Config` in a folder above the repository that names another package source now makes NuGet packages private, as NuGet itself reads it. Before, with the vulnerability check on, their names could be sent as public.

## [1.12.0] - 2026-12-23

### Added

- **Branch filters**: **Filter Commits… → In branches…** lists the commits of one or more local or remote branches instead of the current one's, without checking them out. **NOT in branches…** leaves out every commit the chosen branches contain: leave out `main` to see only what your branch adds. Both combine with every other filter, including the risk and logic filters.

### Changed

- **Unencrypted servers on other machines are refused**: PR This no longer sends diffs or API keys over plain `http://` to a server that isn't on this computer. **If you use one, such as Ollama on another machine, turn on the new user setting `prThis.allowInsecureHttp`** or switch to `https://`. The setup wizard turns it on when you confirm **Use Anyway**. The setting covers every server you use, and a workspace can't change it.
- **`pr-this-ci` refuses them too**, with or without an API key, and has no override. `localhost`, and `host.docker.internal` or `host.containers.internal` without an API key, still work.

### Security

- **More secrets kept from the AI**: OpenZiti, zrok and `llm-gateway` configuration files and `*.jwt` files are never sent, and `llm-gateway` keys, unquoted secrets in `.env` and YAML lines (`DB_PASSWORD=…`) and truncated private keys are replaced with `[REDACTED]`. As before, `prThis.sendSecretFiles` turns this off.
- **OpenZiti gateway without a key**: setup now warns when a gateway on another machine has no API key.

## [1.11.0] - 2026-12-22

### Added

- **Dependencies card**: the Change Lens lists the packages a change adds, updates or removes, read on this computer from npm, PyPI (requirements files, Poetry, uv), Go, Cargo and NuGet lock files and manifests. It marks direct dependencies and major updates, flags version ranges that aren't pinned, and, for an older commit, says whether HEAD still has that version. Nothing leaves the computer.
- **Vulnerability check** (off until you turn it on): checks the package versions a change brings in against OSV.dev. Before it is on, **Show what would be sent** lists exactly which names and versions would go and which would stay. Only public packages are sent by default; packages from other registries, git or local paths stay on the computer unless you set `prThis.vulnerabilityCheck.privatePackages` to `send` and confirm it, and names matching `prThis.vulnerabilityCheck.privatePatterns` are never sent. Every setting is read from user settings only, so a workspace can't turn the check on or widen it. Turn it off from the card, for one repository, or with **PR This: Manage Vulnerability Check…**; turning it off also forgets earlier results.
- **Risk from known vulnerabilities**: with the check on, a version with a known critical or high advisory makes the commit's risk at least high (medium: at least medium), in the Change Lens and the risk filter, without an AI request.

### Fixed

- **Rule history from a rule card**: the history button on a rule card in the Change Lens now opens the rule's history. Before, the click was dropped and nothing happened; **Show Logic History** from the editor was not affected.

## [1.10.1] - 2026-12-22

### Security

- **LogicDistillery v0.1.15**: a source file nested more than 1,000 levels deep is now refused, and shown as not described, instead of crashing LogicDistillery's module. Before, one such file (a few kilobytes is enough) left every file of its language in the change without logic changes, in the Change Lens and in `pr-this-ci`. The distiller version is unchanged (1.10.0), so nothing is described again.
- **`pr-this-ci` container image**: rebuilt on Node 26.15.1 with current Alpine packages, which fixes a critical and several high Node.js CVEs and high CVEs in busybox and libcurl. npm is no longer in the image (`pr-this-ci` never used it), which also removes the CVEs in its bundled `tar`, `glob` and `minimatch`. Each image is now scanned before it is published, and a known high or critical CVE with a fix stops the release.

## [1.10.0] - 2026-12-09

### Added

- **Commit hash filter**: **Commit hash contains…** finds commits by a full or partial hash (at least 4 hex digits, case-insensitive), such as the short hash on a Lens tab (`Lens · 26f6cff`), or several separated by commas. It searches the whole history, not only recent commits, and combines with every other filter.
- **Author does NOT contain filter**: the commit filter can leave out commits by one or more authors (comma-separated, case-insensitive substrings of name or email), for example `dependabot, renovate`. It combines with every other filter, including *Author contains*.

### Changed

- **Requires VS Code 1.101 or later** (was 1.90): VS Code 1.101 is the first release that runs extensions on Node 22. Node 20, which older versions use, reached end of life in April 2026. Editors based on an older VS Code, including some forks, keep the last version that supports them.
- **`pr-this-ci` requires Node 22 or later** (was 18), the oldest Node release still supported. The Action and container image already use Node 24.

### Security

- **The PR This CI Action runs the `pr-this-ci` release that matches it**: `ci/action.yml` ran `npx pr-this-ci@1`, which fetched whatever 1.x was newest on npm at run time, even when a workflow pinned the action to a commit. It now runs the exact version released with the action, so pinning the action pins the CLI. The `version` input accepts only an exact version; a workflow that set it to a range such as `1` must set an exact version or remove the input.
- **The floating `v1` tag moves only once `pr-this-ci` is on npm**: the release no longer moves it; the new **Promote Action tag** workflow does, after the staged npm release is approved, so `@v1` never points at a version npm doesn't have yet.
- **Dependabot no longer auto-merges packages that ship to users**: updates to `react`, `react-dom`, `framer-motion`, `esbuild`, `vite` and `@vitejs/plugin-react`, whose code or output is bundled into the extension, now wait for a person's review, in their own Dependabot group.
- **Dependabot auto-merges only npm updates**: GitHub Actions run in the release jobs, which can publish to the Marketplace, npm and GHCR, and the container's base image is published as `pr-this-ci`, so updates to either now wait for a person's review.
- **The `pr-this-ci` container image is pinned and attested**: `ci/Dockerfile` uses the Node 26 LTS line (`node:26-alpine`), pinned by digest, which Dependabot keeps current within that line, and each release attaches signed SLSA build provenance to the GHCR image. Check it with `gh attestation verify oci://ghcr.io/moscait/pr-this-ci:<version> --owner moscait`.

## [1.9.0] - 2026-12-08

### Fixed

- **CI module failures no longer reach reviewers**: when `pr-this-ci` can't download or load a LogicDistillery module (for example behind a proxy or firewall), `run` exits non-zero and files no bundle, and `backfill` and `watch` stop at that commit so a rerun retries it. Previously the job passed and filed "unavailable" for every file in that language, which reviewers saw instead of computing the facts locally, and reruns skipped the commit. The extension now ignores such entries in bundles already filed and falls back to local computation.
- **Download errors say why**: a failed module download now names the host and the underlying cause (DNS, refused connection, untrusted proxy certificate) instead of only "fetch failed".

### Added

- **Proxy support for `pr-this-ci`**: the Action and container image set `NODE_USE_ENV_PROXY=1`, so Node's `fetch` uses `HTTPS_PROXY` / `NO_PROXY`; `ci/README.md` documents proxies, TLS-inspecting proxies (`NODE_EXTRA_CA_CERTS`) and offline caches.
- **Change Lens explains missing logic**: a file in a language you turned on that LogicDistillery skips (excluded from AI, a likely secrets file, binary, or `.d.ts`) says why, the LogicDistillery header counts skipped files, and a rule without pseudocode shows *no pseudocode* with an explanation instead of nothing.
- **PR This CI topology diagram**: `README.md`, `ci/README.md` and `docs/design/ci-precompute.md` show where `pr-this-ci` runs (CI workflows, container runners, or a self-hosted `watch` box), where signed notes live, and how the extension verifies them or falls back locally.

## [1.8.2] - 2026-12-05

### Changed

- **Release workflow staged npm publishing**: switched the `publish-npm` job in `.github/workflows/release.yml` to `npm stage publish --provenance --access public` so CI stages `pr-this-ci` releases via npm Trusted Publishing (OIDC) while requiring maintainer 2FA approval (`npm stage approve`) before publishing live, and documented the approval step in `RELEASING.md`.

## [1.8.1] - 2026-12-05

### Fixed

- **Release workflow npm Trusted Publishing**: removed `registry-url` from the `publish-npm` job's `actions/setup-node` step so it does not generate an empty `_authToken=${NODE_AUTH_TOKEN}` `.npmrc` that can interfere with npm OIDC Trusted Publishing, and documented the exact Trusted Publisher and first-publish settings in `RELEASING.md`.

## [1.8.0] - 2026-12-05

### Added

- **Excel cell-to-formula links**: workbook formula cards now list the Python (`openpyxl`/`xlwings`), Java (Apache POI), C# (ClosedXML/EPPlus), TypeScript, and JavaScript (`xlsx`/`exceljs`) rules that read or write their cells, and code rule cards that access workbook cells link directly to each target workbook formula and its lifted expression (in the Change Lens, AI prompts, determinism grounding, and CI bundles).
- **SQL callers from Java, Python, and TypeScript**: T-SQL, PostgreSQL, and MySQL procedures, functions, and table triggers now list callers from enabled Java (JDBC + JPA `@Table` ORM writes), Python (DB-API), and TypeScript SQL calls alongside C# and SQL, with case-insensitive SQL candidate search and `via INSERT/UPDATE/DELETE <table>` annotations for table triggers.
- **Callers for Python**: changed Python methods and functions now list callers resolved through type hints, constructors, class inheritance (following supertypes across files), and module imports, with untyped method receivers listed under **May also be called by**.
- **Callers for JavaScript**: changed JavaScript functions and methods now list callers resolved through ESM named/namespace imports, CommonJS `require`, constructors (`new`), and class inheritance across files, with untyped method receivers listed under **May also be called by**.
- **PR This CI opt-in AI results (step 6)**: teams can opt in to precomputing a standard AI overview and up to N prioritized per-file explanations in CI (`pr-this-ci run --ai`, `.pr-this-ci.json` `ai`, and `ci/action.yml` inputs; API keys strictly via `PR_THIS_CI_AI_API_KEY` and runner-only `aiBaseUrl`). Verified CI AI explanations display immediately with model & date provenance (`Precomputed in CI by …`), count as AI in the determinism index, and include a one-click **Run locally** action (plus `prThis.ci.ai: "off"` to opt out per workspace).

## [1.7.0] - 2026-12-05

### Added

- **Whole-change determinism index**: hovering the header's `x% deterministic` meter now shows both the current view's share and the whole change's share, and clicking the meter adds a **This view / Whole change** switcher to the breakdown popover with source bars, total confirmed/contradicted AI references across the overview, file explanations, and Ask answers, and a coverage note showing which AI pieces have been generated so far.
- **PR This CI bundles in the Change Lens**: when `prThis.ci.publicKeys` is configured (in user or workspace settings), PR This fetches `refs/notes/pr-this` from `prThis.ci.results` (default `origin`, or a separate results repository URL; disable automatic fetches with `prThis.ci.fetch: "off"`), verifies the ed25519 signature and LogicDistillery version, and displays precomputed logic changes, callers, and code metrics at once—even for languages turned off locally. Missing, untrusted, or older-version bundles fall back seamlessly to local computation.
- **PR This CI packaging & workflows**: added `npm run package:ci` (`pr-this-ci` zero-dependency npm package), `ci/Dockerfile`, portable composite Action (`ci/action.yml`), and ready-to-copy workflow templates for Forgejo/Gitea (`ci/workflows/forgejo-gitea.yml`) and GitHub Actions (`ci/workflows/github.yml`), wired into `.github/workflows/release.yml` for npm Trusted Publishing, GHCR container images, and floating Action major tags.
- **PR This CI scheduled / mirror mode (`pr-this-ci watch`)**: self-hosted scheduled runner that maintains bare mirrors of configured repositories (including read-only pull mirrors), computes signed commit bundles for new commits, pushes notes to a separate results repository, and prunes expired bundles—either once per run (`--once`, for cron / systemd timers) or in a polling loop (`--interval`, for containers), with templates in `ci/self-hosted/`.

### Changed

- LogicDistillery is pinned at v0.1.14. The distiller version is unchanged (1.10.0), so nothing is described again.

### Fixed

- TypeScript callers no longer include a call to a local function or parameter that has the same name as the imported function.

## [1.6.0] - 2026-12-05

### Added

- **Callers for TypeScript**: under each changed method or function, the rules that call it. Method calls are followed through declared types, and function calls through imports.

### Changed

- LogicDistillery is pinned at v0.1.13 (distiller 1.10.0), so files are described again once. Rule names keep the space in multi-word SQL types, for example `procedure shop_check(INT UNSIGNED)`.

### Fixed

- A rule's callers no longer include calls to another rule of the same name in a different file, such as two modules' own `run` functions.

## [1.5.1] - 2026-12-05

### Changed

- The header meter and each Ask answer read "x% deterministic" instead of "x% exact", the name the docs use for the measure.
- The README explains what counts as a logic change and what is only reformatted.

### Fixed

- Asking about a whole change now gives the AI the formulas and calculations of the change's Excel workbooks, as file explanations and the overview already did, so an answer about a workbook no longer sees only "binary file".
- Source files that `.gitattributes` marks binary (`-diff` or `binary`) but that are plain text, in a language LogicDistillery reads (SQL, C#, Java and the others), are now diffed, described and measured, and the AI sees their changes instead of "binary file". Other files marked binary stay binary.

## [1.5.0] - 2026-12-05

### Added

- Excel workbooks show **calculations**: each output formula read together with every formula, validation and constant it uses, as one piece of pseudocode, for example the whole path from unit price and quantity to the rounded net total. A changed rate now shows the constant and the calculation it changes. Calculations carry their own tag in the Logic changes card, are counted on their own in the file pill, and are named as such to the AI.

### Changed

- LogicDistillery is pinned at v0.1.12 (distiller 1.9.0), so files are described again once. Workbook formulas read more plainly (lookups, conditional sums, ranges named by their headers), and PostgreSQL and MySQL data statements read like T-SQL's (`SELECT … INTO`, `INSERT`, `UPDATE`, `RETURNING`).

## [1.4.0] - 2026-12-05

### Added

- AI text marks the names it uses that the change's exact facts confirm. A file path, a rule, field or constant from LogicDistillery, a caller, a sheet or a workbook cell, written in code style in an explanation or an Ask answer, gets a dotted underline, and its tooltip shows the fact it matches (for example "Formula Invoice.NetTotal (modified) in pricing.xlsx, Invoice!B8, from LogicDistillery"). A clear near miss, such as a file the change has in another folder or `Rates.NetTotal` when the change has `Invoice.NetTotal`, gets a warning underline that says what the change has instead. Computed in the panel; nothing is sent anywhere.
- A meter in the Change Lens header shows how much of the view you're reading is exact (computed from the change: the diff, static analysis, code metrics, LogicDistillery) rather than AI-written, for example "72% exact". Click it for the breakdown: each source's share, how many of the AI text's references the facts confirm, and any they contradict, each a click away from where it appears. While the view is still waiting for AI text or other results, the meter shows a faint, pulsing bar labelled "waiting for AI" or "measuring…" instead of a number. AI text whose names the facts confirm counts half as exact. Each Ask answer shows the same, with how many of its references the facts confirm.

## [1.3.0] - 2026-12-05

### Added

- PostgreSQL and MySQL as LogicDistillery languages (`postgresql`, `mysql`), for logic changes, code metrics and callers. Each `.sql` file is read in the dialect its text shows, decided by LogicDistillery (`.pgsql` and `.psql` are always PostgreSQL); a script that shows none, such as a migration of `ALTER TABLE`s, is read in the dialect most of the change's other scripts use, or T-SQL. The suggestion banner names the dialect it found. Commit summaries and rule history decide dialects the same way, by the rule agreed with LogicDistillery.

### Changed

- LogicDistillery is pinned at v0.1.11 (distiller 1.8.0), so files are described again once.

### Fixed

- AI provider setup checks the API key before saving it. A key the provider rejects (401 or 403) is no longer saved and no model list is offered with it: PR This says the key was rejected and asks for another one, or keeps your current settings if you cancel. An unreachable local server (Ollama, LM Studio) says so, with **Try Again** or **Enter Model Name**, instead of an empty model list.
- Ollama: only models that can chat are listed and auto-detected. Embedding and classifier models (Ollama's `completion` capability is missing) were sometimes auto-picked, and every explanation then failed with "does not support chat". That error now also says to choose a model that can chat.

## [1.2.0] - 2026-12-04

### Added

- Excel workbooks (`.xlsx`, `.xlsm`) as a LogicDistillery language (`xlsx`, labelled Excel). A changed workbook gets a *Logic changes* card listing the formulas, data validations and constants that changed, with their sheet and cells and before/after pseudocode, instead of "binary file". The file card says **Data only** or **Formatting only** when no formula changed. File explanations, Ask and the overview get the changed formulas as facts; cell data is never sent. A commit that only changes workbook data or formatting is rated low by the risk scan without asking the model. Workbooks are read up to 20 MB per version, and the suggestion banner offers Excel when a change has workbooks.

- Logic history: **PR This: Show Logic History** (editor context menu, or **History** on a rule card in the Change Lens) lists the commits that changed a function's logic, newest first, in a new **Logic History** view. It follows the rule through file renames, moves between files and parameter-type changes, compares the pseudocode before and after each commit, and says how far back it looked (at most 100 commits of the file).
- Callers: calls with a changed rule's name whose receiver type LogicDistillery couldn't determine are now listed under the rule as **May also be called by**, dimmed, with the reason on hover, and given to the AI as possible callers.
- Logic filters for the commit list, from LogicDistillery: **Rule changed…** keeps commits that changed the logic of a matching rule or field (a glob such as `*Fee*`, or part of a qualified name), and **Hide cosmetic-only commits** leaves out commits that only reformat code or change comments. A rule moved to another file unchanged doesn't count as a change. They combine with every other filter, including risk, and work through the scan window in the background, locally and without asking. Each commit's summary (rule names and change kinds, no code) is kept in a local index, cleared with **Clear Explanation Cache**.

### Changed

- `prThis.riskScan.count` and `prThis.riskScan.order` are now `prThis.scan.count` and `prThis.scan.order`, since the logic filters use the same window. Values you set are moved automatically.
- LogicDistillery is pinned at v0.1.10 (distiller 1.7.0, `commit-logic/2`). Since v0.1.9 it tells history when a rule's parameter types changed. With v0.1.10 a change's callers are found with one query for all its rules instead of one per rule. Cached RuleIR stays valid.
- The risk scan reuses a commit's logic summary, when there is one, to tell that a commit is cosmetic only.

## [1.1.0] - 2026-12-03

### Added

- The Change Lens suggests turning LogicDistillery on when a change has files in a supported language that is off: a banner names the languages and the download sizes, and **Turn on** adds them to `prThis.logicDistillery.languages` and describes the change straight away. **Not now** hides it for that change; **Don't suggest again** stops suggesting those languages on this computer. It replaces the per-file hint at the Lines level.
- Field changes in Java and C#: the *Logic changes* card lists each field declaration the change touched, with its old and new declaration (`int rate = 5` → `int rate = 7`), and the file card counts them. A changed initializer is a logic change, so the file is no longer called cosmetic and the AI is told about it; a field that was only reformatted still counts as cosmetic.

### Changed

- Callers find calls made through an inherited method: the search also distills the files that declare the supertypes of the types it found (up to 100 more files per change), even when those files don't mention the rule's name. On LogicDistillery's measurements this raises the share of callers found from 76–97% to 97–99.6%.
- LogicDistillery is pinned at v0.1.7 (distiller 1.7.0). Rules are matched by a stable key that includes parameter types, so adding an overload above an existing method no longer shows the existing one as removed and added. Results cached by older versions are worked out again on first use; this happens locally, but an overview of a large change that used logic facts is requested again once.

## [1.0.0] - 2026-12-02

### Added

- Callers of changed rules (Java, C# and T-SQL): each added, changed or removed rule in the *Logic changes* card lists the rules that call it, with links, found by LogicDistillery in the files that mention its name (up to 200 per change). C# that runs a stored procedure counts as its caller. File explanations and Ask get the callers as facts, so they can describe a change's impact.
- Filter the Changes view by the AI's risk rating: **Risk at least…** and **Risk at most…** in the commit filter. PR This rates the newest (or oldest) commits matching the rest of the filter in the background (`prThis.riskScan.count`, `prThis.riskScan.order`); matches appear as they are rated, with progress, Pause/Resume and a match count on the view. With a cloud provider it asks before spending requests unless `prThis.backgroundPrewarm` is `always`.
- Rated commits show their risk (red, amber or green) with the reasons in the tooltip, whether or not a filter is set.
- The risk scan rates a commit whose every change is cosmetic (layout or comments, as LogicDistillery finds) low without an AI request, so tidy-up commits cost nothing to rate.
- Code metrics for Python and T-SQL.
- The overview uses logic changes for changes too large to send whole: a file whose diff would be cut short is described by its changed rules and their pseudocode, and files with only cosmetic changes get the smallest share of the prompt. An overview made this way is reused for the same change by background explanations and the risk scan.

### Changed

- Code metrics now come from LogicDistillery, the same module as logic changes, instead of PR This's own tree-sitter parsers. The numbers for Java, JavaScript, TypeScript and C# are unchanged; one download per language now serves both features, and PR This no longer ships a parser runtime. The old parser downloads and metrics cache are removed from global storage. Logic changes now also cover `.mts` and `.cts` files.
- LogicDistillery is pinned at v0.1.4, which reads `.mts` and `.cts` files itself. Results cached with v0.1.3 are still used.
- One setting, `prThis.logicDistillery.languages`, now turns on both logic changes and code metrics per language, since both come from the same module. It replaces `prThis.logic.languages` and `prThis.metrics.languages`: languages from either are moved to it automatically, so a language that had only one of the two features turned on now gets both.

## [0.8.0] - 2026-12-02

### Added

- Opt-in logic changes from [LogicDistillery](https://github.com/moscait/logic-distillery-releases) for Java, Python, JavaScript, TypeScript, C# and T-SQL: which rules (functions, methods, procedures) a change added, removed, changed the logic of, or only reformatted, worked out on this machine without an AI model. They appear as a *Logic changes* card with before/after pseudocode at the Lines level, as a rule pill on each file card (*Cosmetic* when only layout or comments changed), and as facts in the file and Ask prompts. Turn languages on with `prThis.logic.languages` (user settings only). Each language's module is downloaded once on first use and checked against a pinned checksum; PR This does not bundle LogicDistillery.
- The LogicDistillery mark in the Change Lens header shows whether it is in use for the change: in colour when it is, grey when it is off or has nothing to describe. Click it to choose languages.

## [0.7.2] - 2026-12-01

### Fixed

- The Changes view and the commit picker report a failure to list commits (for example a corrupt repository) instead of showing it as "No commits yet" or "No commits match the filter".

### Security

- The Change Lens panel's Content Security Policy no longer allows inline styles; the animation styles it needs are allowed by nonce.
- Opening a working-tree file from the Change Lens no longer follows a symbolic link that leads outside the repository.
- Updated the development dependency `cross-spawn` to 7.1.2 (GHSA-ghv9-86vm-4v8m). It is not part of the packaged extension.

## [0.7.1] - 2026-12-01

### Changed

- Relicensed the project from MIT to the Apache License, Version 2.0 (`Apache-2.0`).

## [0.7.0] - 2026-12-01

### Added

- Support for UTF-16 LE and UTF-16 BE BOM text files — such as SQL Server Management Studio "Unicode" `.sql` scripts — that git normally flags as binary. PR This detects and decodes them in memory to produce unified diffs, AI explanations, secret redaction, and an encoding badge in the Lines view.

## [0.6.1] - 2026-11-28

### Changed

- Updated extension Marketplace description and README highlights to cover opt-in code metrics and expanded commit history filtering.

## [0.6.0] - 2026-11-28

### Added

- Opt-in code metrics for Java, JavaScript, TypeScript and C#: per-function cyclomatic complexity, nesting depth, parameter count and length, plus line counts, before and after each change. They appear in a *Code metrics* card at the Intent level, as a complexity pill on each file card, and as a table of changed functions at the Lines level. Turn languages on with `prThis.metrics.languages` (user settings only). Each language's parser is downloaded once on first use and checked against a pinned checksum. Results are cached by file content, so each version of a file is measured only once.
- Expanded commit filtering in the Changes view: include and exclude file patterns (comma-separated globs, brace groups, or path substrings), author name/email, date range (`since` / `until`), minimum/maximum files changed, and minimum/maximum lines changed.

## [0.5.0] - 2026-11-26

### Added

- Filter the commit list in the Changes view by commit message text, by file name or path, or both. The filter searches the whole history, not just the commits already listed. Use the filter button in the view's title bar, or right-click a file or folder in the Explorer (or an editor tab) and choose **Show Commits Touching This Path**.

## [0.4.1] - 2026-11-24

### Changed

- The Marketplace page links to a [how-to video](https://youtu.be/p0EruS_rgww) in the description and the overview, and to the repository and issue tracker in the sidebar.

## [0.4.0] - 2026-11-24

### Added

- **Extension API.** Other extensions can open the Change Lens on a repository outside the workspace, such as a blobless clone of an Azure DevOps or GitHub repository, with `reviewRange(repoPath, base, head, { context })`. Optional `context` (for example linked work item titles) helps the AI explain why a change exists. See [Extension API](README.md#extension-api).
- Files in those repositories open in diffs and editors from the panel even though VS Code's git extension does not have the repository open.

## [0.3.0] - 2026-11-22

### Added

- **Commit message suggestions.** A condensed (one-line) and a detailed (subject and body) commit message for your uncommitted changes appear under **Uncommitted changes** in the PR This view, so you can compare them. Click one to put it in the Source Control commit box, or copy or regenerate it. They describe your staged changes when anything is staged, otherwise all uncommitted changes.
  - Messages are cached by the change itself, so they are only written again when the files change, the provider or model changes, or you click **Regenerate**.
  - New setting `prThis.commitMessages`: `background` (default) writes both in the background, `onClick` writes each when you click it, `off` hides them.
  - Also available from a sparkle button in the Source Control view and **PR This: Generate Commit Message…**.
- Experimental local "decision engine" support (`prThis.decisionEngine`) that scores how central each file is, so large changes keep the files that matter in the overview.
- Security policy for reporting vulnerabilities privately.

### Changed

- Releases are published to the VS Code Marketplace automatically. Marketplace users get everything since 0.1.0 with this release.

## [0.2.1] - 2026-11-18

### Changed

- Updated React, React DOM, and Framer Motion to their current major versions.

## [0.2.0] - 2026-11-18

### Added

- OpenZiti LLM Gateway provider, with guidance on gateway routing and zrok in provider setup.
- Static analysis on changed lines: problems your language extensions and linters report are shown at every zoom level and passed to the AI (`prThis.staticAnalysis`).
- Before/after previews and metadata for changed image files.

### Security

- Content from the change under review is fenced off from the AI's instructions, and prompts and paths are kept bounded.

## [0.1.0] - 2026-11-18

### Added

- First release: explain uncommitted changes, a commit, or a branch comparison at four zoom levels (intent, architecture, files, lines), with review Q&A and Markdown export, using Ollama, LM Studio, OpenAI-compatible servers, OpenAI, Anthropic, or Gemini.

[Unreleased]: https://github.com/moscait/pr-this/compare/v1.12.0...HEAD
[1.12.0]: https://github.com/moscait/pr-this/compare/v1.11.0...v1.12.0
[1.11.0]: https://github.com/moscait/pr-this/compare/v1.10.1...v1.11.0
[1.10.1]: https://github.com/moscait/pr-this/compare/v1.10.0...v1.10.1
[1.10.0]: https://github.com/moscait/pr-this/compare/v1.9.0...v1.10.0
[1.9.0]: https://github.com/moscait/pr-this/compare/v1.8.2...v1.9.0
[1.8.2]: https://github.com/moscait/pr-this/compare/v1.8.1...v1.8.2
[1.8.1]: https://github.com/moscait/pr-this/compare/v1.8.0...v1.8.1
[1.8.0]: https://github.com/moscait/pr-this/compare/v1.7.0...v1.8.0
[1.7.0]: https://github.com/moscait/pr-this/compare/v1.6.0...v1.7.0
[1.6.0]: https://github.com/moscait/pr-this/compare/v1.5.1...v1.6.0
[1.5.1]: https://github.com/moscait/pr-this/compare/v1.5.0...v1.5.1
[1.5.0]: https://github.com/moscait/pr-this/compare/v1.4.0...v1.5.0
[1.4.0]: https://github.com/moscait/pr-this/compare/v1.3.0...v1.4.0
[1.3.0]: https://github.com/moscait/pr-this/compare/v1.2.0...v1.3.0
[1.2.0]: https://github.com/moscait/pr-this/compare/v1.1.0...v1.2.0
[1.1.0]: https://github.com/moscait/pr-this/compare/v1.0.0...v1.1.0
[1.0.0]: https://github.com/moscait/pr-this/compare/v0.8.0...v1.0.0
[0.8.0]: https://github.com/moscait/pr-this/compare/v0.7.2...v0.8.0
[0.7.2]: https://github.com/moscait/pr-this/compare/v0.7.1...v0.7.2
[0.7.1]: https://github.com/moscait/pr-this/compare/v0.7.0...v0.7.1
[0.7.0]: https://github.com/moscait/pr-this/compare/v0.6.1...v0.7.0
[0.6.1]: https://github.com/moscait/pr-this/compare/v0.6.0...v0.6.1
[0.6.0]: https://github.com/moscait/pr-this/compare/v0.5.0...v0.6.0
[0.5.0]: https://github.com/moscait/pr-this/compare/v0.4.1...v0.5.0
[0.4.1]: https://github.com/moscait/pr-this/compare/v0.4.0...v0.4.1
[0.4.0]: https://github.com/moscait/pr-this/compare/v0.3.0...v0.4.0
[0.3.0]: https://github.com/moscait/pr-this/compare/v0.2.1...v0.3.0
[0.2.1]: https://github.com/moscait/pr-this/compare/v0.2.0...v0.2.1
[0.2.0]: https://github.com/moscait/pr-this/compare/v0.1.0...v0.2.0
[0.1.0]: https://github.com/moscait/pr-this/releases/tag/v0.1.0
