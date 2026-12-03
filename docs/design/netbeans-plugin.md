# PR This for Apache NetBeans (Shared Core + Thin Plugin) — Design & Plan

Started Dec 2, 2026. This document outlines the architecture and step-by-step plan for bringing **PR This — AI Change Lens** to Apache NetBeans without duplicating the existing TypeScript core or React UI, while also unlocking standalone CLI/browser usage and future JetBrains/IntelliJ support.

## Status

This plan's steps are numbered M0–M5 so they aren't confused with the phases of the
[LogicDistillery plan](logic-distillery.md#phased-plan).

**Deferred.** Both IDE ports (this one and JetBrains) are on the back burner until the
[LogicDistillery integration](logic-distillery.md) is complete. Which IDE comes first is undecided. Steps M1 and M2
are host-neutral and serve either one, so they should be designed as a shared engine with NetBeans and JetBrains as
two consumers. See [Sequencing](#sequencing-and-fit-with-the-logicdistillery-plan).

| Milestone | Step | Status | Notes |
| --- | --- | --- | --- |
| Design doc (this page) | M0 | Done | Reviewed Dec 2, 2026; see [Review notes](#review-notes-dec-2-2026) |
| Decouple core engine & webview transport | M1 | Deferred | Host-agnostic `Transport` + CSS theme tokens |
| Local loopback server & standalone mode | M2 | Deferred | `127.0.0.1` HTTP + SSE/WS server; usable from any IDE |
| NetBeans `.nbm` plugin MVP | M3 | Deferred | Swing Changes sidebar, Keyring secrets, Open/Diff callbacks |
| NetBeans IDE-native integrations | M4 | Deferred | Java/editor diagnostics, Explorer actions, commit messages |
| Packaging, CI & Plugin Portal release | M5 | Deferred | `.nbm` build/signing, Node vs. sidecar binary, portal listing |


---

## Summary and goals

Today, PR This is split cleanly across three layers (~10.4k non-test LOC, measured Dec 2, 2026):

- **IDE-independent core (~6,100 LOC):** `src/core/` (git, diff, UTF-16 BOM decoding, image previews, diagnostics filtering, pinned downloads), `src/ai/` (7 provider adapters, streaming, prompts, caching, pre-warming, decision engine; only `src/ai/config.ts` imports `vscode`), `src/metrics/` (complexity metrics, read from LogicDistillery's output), `src/logic/` (LogicDistillery worker & rule diffs), and `src/shared/` (types & protocol).
- **Webview UI (~2,350 LOC):** `webview-ui/` — a React + Framer Motion 4-level Change Lens coupled to VS Code through only **17 lines** (`webview-ui/src/vscode.ts`: `postMessage`, `getState`, `setState`) and 27 `--vscode-*` CSS variables.
- **VS Code host glue (~1,900 LOC):** `src/*.ts` and `src/ai/config.ts`.

Rewriting the core and 4-level UI in Java/Swing would create permanent feature drift and 3–5× the effort. Instead, we extract a **host-agnostic local engine + web UI** and wrap it in a **thin Apache NetBeans Platform module (`.nbm`)**.

**Goals**

- Reuse ~80% of PR This (all AI providers, secret redaction, UTF-16 `.sql` decoding, commit filtering, code metrics, LogicDistillery rule diffs, and the 4-level React UI) across VS Code and NetBeans.
- Provide a native NetBeans experience in the IDE: Changes sidebar (`TopComponent`), Options panel, OS-backed `Keyring` secret storage, and jumping directly to NetBeans editors and side-by-side diffs.
- Avoid bundling a ~150 MB Chromium (JCEF) runtime in v1 by rendering the Change Lens in the user's browser over an authenticated `127.0.0.1` loopback server (with an option to embed JCEF later).
- Keep the exact same local engine reusable for a standalone `pr-this` CLI mode and a future IntelliJ IDEA plugin.

**Non-goals for v1**

- Rewriting the AI engine, diff engine, code metrics, LogicDistillery worker, or 4-level Change Lens UI in Java/Swing.
- Shipping an embedded JCEF Chromium runtime inside the initial `.nbm` bundle.
- Full parity for VS Code's universal multi-language diagnostics across every NetBeans language on day one (v1 focuses on Java/open-editor diagnostics).

---

## Architecture overview

```text
┌─────────────────────────────────────────────────────────────────────────┐
│ Apache NetBeans IDE (Java / Swing .nbm plugin)                          │
│  ├─ Changes TopComponent (uncommitted, compare, filtered commit list)   │
│  ├─ OptionsPanelController (NbPreferences) + Keyring (API keys)         │
│  ├─ Editor & Diff Bridge (OpenCookie / LineCookie / NetBeans Diff API)  │
│  ├─ Diagnostics Bridge (ErrorDescription / HintsController -> JSON)     │
│  └─ Engine Process Manager (starts/stops local pr-this server)          │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ loopback JSON-RPC / HTTP+SSE (127.0.0.1)
                                │ authenticated with per-session random token
┌───────────────────────────────▼─────────────────────────────────────────┐
│ Shared PR This Local Engine (bundled Node/TS server)                    │
│  ├─ src/core/    (git, diff, utf16, images, diagnostics, pinned)        │
│  ├─ src/ai/      (providers, prompts, analyzer, prewarm, relevance)     │
│  ├─ src/metrics/ (metrics + cache; from LogicDistillery after its P3)   │
│  ├─ src/logic/   (LogicDistillery worker + RuleIR cache)                │
│  └─ serves dist/webview/ (React 4-level Change Lens UI)                 │
└───────────────────────────────┬─────────────────────────────────────────┘
                                │ browser tab (v1) or optional JCEF (later)
┌───────────────────────────────▼─────────────────────────────────────────┐
│ PR This Change Lens UI (webview-ui/)                                    │
│  └─ Transport adapter (VS Code postMessage OR browser WebSocket/fetch)  │
└─────────────────────────────────────────────────────────────────────────┘
```

---

## Implementation plan

### M1: Decouple core engine & webview transport

Keep the VS Code extension 100% functional while removing remaining assumptions that the host is VS Code.

- [ ] Define a host-agnostic `ConfigStore` and `SecretStore` interface (decoupling `src/ai/config.ts` settings reads from `vscode.workspace.getConfiguration` and `vscode.SecretStorage`).
- [ ] Define a host-agnostic `StoragePaths` interface (`cacheDir`, `logicDir` for LogicDistillery's modules and results, which metrics share, and the risk index) so storage can live in VS Code `globalStorageUri`, NetBeans `Places.getCacheSubdirectory("pr-this")`, or `~/.cache/pr-this`.
- [ ] Define a `HostCallbacks` interface for IDE actions (`openFile(path, line, side)`, `openDiff(path)`, `copyText(text)`, `getDiagnostics(repoRoot, files)`, `configureProvider()`).
- [ ] Extract a shared `LensController` from `src/panel.ts` that owns session state, overview/file/ask orchestration, image loading, metrics, and LogicDistillery passes without importing `vscode`.
- [ ] Refactor `webview-ui/src/vscode.ts` into a pluggable `transport.ts` supporting both `acquireVsCodeApi()` (inside VS Code) and a browser loopback WebSocket/EventSource + `fetch` adapter. The browser adapter also needs a `getState`/`setState` replacement (per-tab `sessionStorage`) for the remembered level and file.
- [ ] Introduce a theme bridge in `webview-ui/src/styles.css` with sensible dark/light fallback tokens when `--vscode-*` variables are absent (and accept injected NetBeans FlatLaf palette CSS variables from the host).
- [ ] Verify all existing VS Code extension tests, typecheck, lint, and `.vsix` packaging remain green with zero regressions.

### M2: Local loopback server & standalone mode

Build the shared local server that powers NetBeans (and also works standalone from any terminal/IDE).

- [ ] Add a bundled server entrypoint (`src/server/index.ts` → `dist/server.js` via `esbuild.mjs`) that binds strictly to `127.0.0.1` on an ephemeral port (`0`).
- [ ] Generate a cryptographically random per-process bearer token (`crypto.randomBytes(32)`) and print `{ protocol, port, token }` as a single JSON line on `stdout` at startup for parent IDEs to consume. `protocol` is an integer the plugin checks before use, so an engine and plugin from different releases fail clearly instead of misbehaving.
- [ ] Enforce strict request security on the loopback server:
  - [ ] Validate `Host` header is `127.0.0.1:<port>` or `localhost:<port>` (prevent DNS rebinding).
  - [ ] Require the per-session token on API/WebSocket calls. The browser gets a one-time code in the URL fragment, exchanges it for an `HttpOnly`, `SameSite=Strict` cookie, and the code is then invalidated and removed from the address bar (`history.replaceState`), so no reusable credential lands in browser history. Tokens are never logged.
  - [ ] Rate-limit the endpoints that send code to an AI provider, so a compromised page can't burn API credit.
  - [ ] Apply the same strict Content-Security-Policy (`default-src 'none'`, no remote scripts/frames) used by the VS Code webview.
  - [ ] Reject non-loopback `Origin` headers on WebSocket upgrades and POST requests.
- [ ] Expose JSON-RPC / HTTP endpoints for IDE sidebars:
  - [ ] `GET /api/changes` (working tree count, recent/filtered commits using full `CommitFilter`: message, author, date range, include/exclude file patterns, min/max files & lines).
  - [ ] `POST /api/session` (create or focus a `working`, `commit`, or `range` session; returns session ID and browser URL).
  - [ ] `POST /api/commit-message` (generate/regenerate condensed & detailed commit messages for staged/working changes).
  - [ ] `POST /api/diagnostics` (allow the parent IDE to push diff-scoped diagnostics into an active session).
  - [ ] Reverse channel (SSE/WebSocket to IDE) for `openFile`, `openDiff`, and `configureProvider` actions clicked inside the Change Lens UI.
- [ ] Add unit and integration tests for server auth, DNS-rebinding rejection, session lifecycle, and protocol round-trips.
- [ ] Verify standalone smoke test: run `node dist/server.js --repo <path>` and review a commit end-to-end in a browser.

### M3: Apache NetBeans plugin MVP (`.nbm`)

Create a Maven-based NetBeans Platform module (`netbeans-plugin/` or companion repo `moscait/pr-this-netbeans`).

- [ ] Scaffold Maven project with `nbm-maven-plugin` targeting current Apache NetBeans LTS/release APIs (Java 17+).
- [ ] Implement **Engine Process Manager**:
  - [ ] Locate Node.js (`PATH` or user-configured path in Options) and launch the bundled `server.js` + `logicWorker.js` sidecar on demand.
  - [ ] Parse the startup `{ port, token }` JSON handshake, monitor health, and cleanly terminate the child process on IDE shutdown (`@OnStop`).
  - [ ] Surface clear, actionable notifications if Node.js or `git` is missing.
- [ ] Implement **Settings & Secrets**:
  - [ ] Create `OptionsPanelController` under **Tools → Options → Team / PR This** storing non-secret settings via `NbPreferences` (provider, model, base URL, language, exclude globs, commit filter defaults, opt-in LogicDistillery languages).
  - [ ] Store API keys securely using NetBeans `org.netbeans.api.keyring.Keyring` (`Keyring.save` / `Keyring.read` / `Keyring.delete`), scoped per origin for `openaiCompatible` and `llmGateway` — mirroring VS Code `SecretStorage`.
  - [ ] Sync config + secret updates to the running local engine over the child process's stdin only (never on disk, in CLI arguments, in environment variables, or over the HTTP API).
- [ ] Implement **Changes Sidebar (`TopComponent`)**:
  - [ ] Docked in the `explorer` or `navigator` mode with actions for **Uncommitted changes**, **Compare branches…**, **Filter commits…**, **Clear filter**, and **Refresh**.
  - [ ] Build the Commit Filter dialog supporting message, author, date range (`since`/`until`), include/exclude file patterns, and min/max files & lines changed.
  - [ ] Display cached-explanation indicators and commit tooltips matching VS Code's `ChangesView`.
  - [ ] Watch active project / editor selection (`Utilities.actionsGlobalContext()`) to auto-detect the current git repository root.
- [ ] Implement **Change Lens Launcher & Theme Sync**:
  - [ ] Read current Swing/FlatLaf UIManager colors (`Panel.background`, `Label.foreground`, `Component.focusColor`, etc.) and pass them to the engine so the Change Lens matches NetBeans Light/Dark themes.
  - [ ] Open the authenticated Change Lens URL via `HtmlBrowser.URLDisplayer.getDefault().showURL(...)` (reusing a single tab/session where possible).
- [ ] Implement **IDE Action Callbacks (from Change Lens back into NetBeans)**:
  - [ ] `openFile(path, line, side)`: resolve `FileObject` (working tree) or temp/read-only `StreamSource` (git ref) and jump to `line` via `LineCookie` / `OpenCookie`.
  - [ ] `openDiff(path)`: open NetBeans' native side-by-side `Diff.getDefault().createDiff(...)` view comparing `leftRef` vs. `rightRef`/working tree.

### M4: NetBeans IDE-native integrations

Bring NetBeans closer to full parity with VS Code-specific features.

- [ ] **Explorer & Editor Context Actions**:
  - [ ] Add **Show Commits Touching This Path (PR This)** to file/folder nodes in Projects/Files views and editor tabs.
  - [ ] Add **Explain Uncommitted Changes** and **Compare Branches…** to the `Team` / `Git` context menu.
- [ ] **Commit Message Suggestions**:
  - [ ] Show **Condensed** and **Detailed** commit message rows under **Uncommitted changes** in the Changes `TopComponent`.
  - [ ] Provide **Copy to Clipboard** and **Regenerate** actions (plus explore whether NetBeans' Git module exposes a safe way to open/pre-fill the Commit dialog or offer a lightweight plugin commit prompt).
- [ ] **Static Analysis Diagnostics Bridge**:
  - [ ] Query NetBeans `HintsController` / `ErrorDescription` annotations for open modified files (starting with Java `javac` hints and open editor diagnostics) and push them to the local engine's `filterDiffDiagnostics()` pipeline.
  - [ ] Subscribe to document save / parser updates to refresh diagnostics while a session is open.
- [ ] **Optional Embedded Webview Exploration (Post-MVP)**:
  - [ ] Evaluate an optional JCEF (Chromium) add-on module for users who want the Change Lens docked directly inside a NetBeans `TopComponent` tab instead of a browser tab.

### M5: Packaging, CI & distribution

- [ ] Decide runtime packaging strategy for Java-only users without Node.js installed (see Open Questions below).
- [ ] Add a GitHub Actions workflow to build the shared engine bundle, run Java + TS tests, and package the signed `.nbm` artifact on tag pushes.
- [ ] Test `.nbm` installation on macOS, Linux, and Windows across current Apache NetBeans versions (FlatLaf Light & Dark themes).
- [ ] Write NetBeans-specific installation & setup docs (including `README.md` link and Plugin Portal description).
- [ ] Publish to the [Apache NetBeans Plugin Portal](https://plugins.netbeans.apache.org/) under **Mosca IT LLC** (`Apache-2.0`).

---

## Security and privacy guardrails

- **Loopback-only engine:** The local server binds exclusively to `127.0.0.1` and requires a per-session random token, plus `Host`/`Origin` validation to block CSRF and DNS-rebinding attacks.
- **No secrets in args or files:** API keys live only in NetBeans `Keyring` and are passed over the authenticated loopback channel (never via command-line arguments, environment variables visible in `ps`, or config files).
- **Same trust boundaries as VS Code:** All secret-path exclusions, credential redaction, untrusted prompt fencing (`<untrusted_*>`), and pinned SHA-256 verification for tree-sitter grammars and LogicDistillery modules are inherited directly from the shared core.
- **Workspace safety:** Provider, model, base URL, max diff size, and opt-in metrics/logic settings remain user-global (`NbPreferences`), never read from repository files.

---

## Review notes (Dec 2, 2026)

Checked against the code on Dec 2, 2026. The architecture holds up, and M1 improves the VS Code extension's
testability whichever IDE comes first. Points to settle before work starts:

- **Idiomatic UI.** A Change Lens in an external browser means constant window switching, and every Open/Diff click goes
  browser → engine → IDE and steals focus. The preference is for what is idiomatic in each IDE, so open question 3
  should be answered before M3, not after the MVP. For NetBeans, evaluate JavaFX WebView (used by NetBeans'
  HTML/Java APIs) before ruling out embedding. For JetBrains, JCEF ships with the IDE, so embedding costs nothing there
  and the browser-tab design should not carry over.
- **New attack surface.** The VS Code webview has no network surface; this engine runs git and holds API keys in
  memory, reachable by any local process or browser tab. The token exchange, stdin-only secrets and rate limits above
  address this. Behaviour on shared multi-user machines still needs stating.
- **Workspace trust.** VS Code runs PR This only in trusted workspaces. NetBeans has no equivalent gate; say what
  replaces it, even if the answer is "none", and document it.
- **Node runtime.** Many NetBeans users have no Node 20+. A Node SEA engine is about 90 MB per platform and needs signing
  and notarization on macOS, so open question 2 drives the install experience more than anything else here.
- **LogicDistillery licensing.** LogicDistillery's license forbids redistributing its modules. They are downloaded on
  first use and checked against pinned SHA-256s, never bundled: not in the `.nbm`, not in a Node SEA engine, and not in
  a Plugin Portal listing.
- **Background pre-warming** relies on VS Code's window-focus and idle signals; the engine needs a host-supplied
  replacement.
- **Testing strategy** is missing: unit tests for `LensController` against fake host callbacks, engine protocol tests,
  and a plugin smoke test per platform.

## Sequencing and fit with the LogicDistillery plan

- LogicDistillery phases 2–4 change the same orchestration in `src/panel.ts` that M1 here extracts into
  `LensController`. Running both at once means constant merge churn, so this work waits for the LogicDistillery
  integration.
- Suggested order once IDE work resumes: M1 (no user-visible change), then M2, then whichever IDE plugin
  is chosen first.
- JetBrains IDEs have a far larger audience than NetBeans; weigh that when choosing which consumer of the shared engine
  comes first.

## Open questions

1. **Repository layout** (recommended: in this repo until the protocol settles): Keep `netbeans-plugin/` inside `moscait/pr-this` (easier atomic updates to the shared protocol & engine) or create a separate `moscait/pr-this-netbeans` repo that consumes a versioned engine artifact from `pr-this` releases?
2. **Node.js runtime dependency:** Require Node.js 20+ on `PATH` in v1 (tiny `.nbm`, ~1 MB) vs. offering an opt-in one-time download of a pinned Node/SEA standalone engine binary (similar to how `PinnedStore` already downloads checksum-verified grammars)?
3. **Browser tab vs. embedded JCEF:** Is launching the Change Lens in the user's default browser (with callbacks back into NetBeans for Open/Diff) acceptable for v1, or is an in-IDE docked browser panel a hard requirement from day one?
4. **IntelliJ IDEA synergy:** M1 and M2 build 100% of the shared backend needed for an IntelliJ plugin as well — should we design the loopback protocol with JetBrains JCEF in mind from the start? (Recommended: yes, zero extra cost.)
