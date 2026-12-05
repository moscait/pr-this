# PR This CI: results computed ahead — Design (proposal)

Started Dec 5, 2026. Nothing is built yet; [open questions](#open-questions) are listed at the end. LogicDistillery
reviewed the parts that touch it on Dec 5 and agreed (modules called directly, RuleIR keyed by distiller version,
module hashes recorded, downloads cached).

## Status

| Step | Status | Notes |
| --- | --- | --- |
| Design (this page) | Draft | |
| 1. Headless runner (`src/cli/`) for exact results | Not started | Reuses `core`, `logic`, `metrics`, `shared` |
| 2. Signed bundles, stored as git notes | Not started | ed25519 key held by CI; public key in the project's settings |
| 3. The extension uses a bundle when one verifies | Not started | Falls back to computing locally, as today |
| 4. GitHub Action and CI templates | Not started | GitHub first, then GitLab |
| 5. AI results computed in CI (opt-in) | Later | Labelled as precomputed; see [AI results](#ai-results-later) |

## Why

Opening a change in PR This means distilling both sides of each changed file with LogicDistillery, measuring them,
and searching the repository for callers. For a large change, or a language whose module is big (PostgreSQL is about
17 MB), a reviewer waits for that before the facts appear, and every reviewer of the same commit repeats the work.

These results are exact: they depend only on the files' contents and the pinned LogicDistillery version. A CI/CD
process near the repository can compute them once per commit, and every reviewer's extension can use them at once.

## Who writes results

In a shared project, results are written by the CI/CD process, not by users. The design makes that checkable:

- CI signs each bundle with a key only CI holds. The project puts the matching public key in its settings
  (`prThis.ci.publicKey`, in the repository's `.vscode/settings.json` or workspace settings).
- The extension uses a bundle only if its signature verifies against that key. A bundle written by anyone else,
  including a teammate with push access, is ignored.
- Because the signature proves the source, the storage needs no special protection. See [Where bundles live](#where-bundles-live).

A signature proves a bundle came from CI. It doesn't prove that CI's input was harmless. A pull request can contain
files written to shape the output (misleading rule names, text aimed at the reader). So the extension still treats a
verified bundle as data: it checks the schema and versions, takes no code from it, and renders its text as it renders
AI text now.

**Signing:** ed25519, verified with Node's built-in `crypto`, so there are no new dependencies and it works on any CI
host. Keyless signing through the CI's OIDC identity (Sigstore) could come later, so that no long-lived key is held.

## What CI computes

The exact pipeline the extension already runs, without VS Code:

- **Per blob:** LogicDistillery's RuleIR and the SQL dialect of each changed file's before and after sides. These are
  keyed by distiller version, language and blob SHA, the same keys as the extension's cache (`RuleIrCache`), so they
  can fill it directly. This also helps local work: the before side of an uncommitted edit is usually a blob CI has
  already distilled.
- **Per commit (against its first parent):** the finished results the panel shows: each file's logic changes
  (`FileLogic`), metrics, and callers. With these, the extension doesn't have to load a language module at all for
  that commit.
- **Per pull request:** the same, for the PR's range (merge base to head), keyed by both commits.

**Not included:**

- **Static analysis.** It comes from VS Code's language servers (`src/staticAnalysis.ts`), which don't run in CI. The
  extension adds it locally as now. Running linters in CI is possible later.
- **AI results.** See [AI results](#ai-results-later).
- **Uncommitted changes.** Only the blob cache helps there.

## The bundle

- One JSON document per commit (or per PR range), gzip-compressed, with:
  - a format version, the PR This version, the LogicDistillery version and every module's hash;
  - the commit (or base and head), and the settings that affect results (enabled languages, caller exclusions);
  - per-blob RuleIR and dialects, and per-file results;
  - the signature, over everything else.
- The format is defined once in `src/shared/`, so the runner writes it and the extension reads it from the same types.
- A bundle whose LogicDistillery version or settings differ from the reviewer's is not used for results. Its RuleIR is
  still used when the distiller version matches. RuleIR is never reused across distiller versions: LogicDistillery
  bumps the distiller version for any change in its output, patch releases included.
- Within one distiller version the output is deterministic, and LogicDistillery checks that the native build and the
  WebAssembly modules agree before each release. So a bundle CI made is what the extension would have computed. The
  module SHA-256s in the bundle say exactly which build produced it.

## Where bundles live

**Git notes** under `refs/notes/pr-this`, one note per commit. This works with any git host, needs no extra service
or API token, and the extension fetches it with the git access it already has
(`git fetch origin refs/notes/pr-this:refs/notes/pr-this`).

- Notes accumulate. CI keeps a window (for example the last 90 days of commits, or the last N per branch) by rewriting
  the notes ref now and then. Old bundles are only a cache, so dropping them loses nothing.
- **Alternative:** the CI system's artifacts. Simpler to start with on one host, but each host needs its own API and a
  token to read. The signature check is the same either way, so a second store could be added later.

## In the extension

- New settings: `prThis.ci.publicKey` (turns the feature on) and `prThis.ci.fetch` (`auto` or `off`).
- When a change opens, the extension fetches the notes ref if it is older than a few minutes, looks for the commit's
  bundle, and verifies it. If it verifies and the versions match, its results are shown at once. If not, the extension
  computes locally, as today, so nothing is ever worse than now.
- Results from CI are marked as such in their tooltips ("Computed in CI for this commit"). They are exact either way,
  so the exact meter treats them the same.
- Static analysis and AI work start as they do now.

## Code layout

- **Same repository, one more entry point.** `src/cli/main.ts` builds a change from git, runs the pipeline, then writes
  and signs the bundle. esbuild builds it as `dist/cli.js`, next to the extension.
- `src/core`, `src/logic`, `src/metrics` and `src/shared` already import nothing from VS Code. A lint rule
  (`no-restricted-imports` of `vscode`) on those folders and `src/cli` keeps it that way.
- No move into `packages/` for now. An npm-workspaces split is worth it only if the runner grows dependencies of its own.

## Installation

- **Runner:** published to npm as `pr-this-ci` (`npx pr-this-ci …`), and as a small container image for CI setups
  without Node.
- **GitHub Action:** an `action.yml` that calls the runner. It can live in this repository (`moscait/pr-this/ci@v1`).
  A GitHub Marketplace listing needs the action at a repository's root, so listing it would mean a small
  `pr-this-ci` repository holding only `action.yml`.
- **LogicDistillery modules** are never bundled, in the runner or the image. The runner downloads the pinned modules,
  checks their hashes, and keeps them in the CI cache, keyed by version and hashes, so each cache downloads a version
  once. Any GitHub API call (such as listing releases) uses the CI token, because unauthenticated limits are low.
- **Modules, not LogicDistillery's CLI.** The runner calls the modules directly, like the extension, so both share
  one code path. LogicDistillery's CLI builds its commit summaries from the same core code, so using it would only add
  a second thing to pin. The commit-logic agreement fixture keeps PR This and the CLI in step.
- **Extension:** nothing new to install. A project turns the feature on with the public key setting.

## CI setup

- Run on pushes to protected branches and on pull requests.
- **Pull requests from forks** must not get the signing key, because a fork's PR runs its own version of the
  workflow. The signing job runs from the base repository's workflow (for example on `workflow_run`): it checks out
  the fork's commit and runs the runner, which only reads git objects and never runs the repository's code, then signs.
  A project can also skip forks.
- The signing key is a CI secret. Rotating it means updating the secret and the `prThis.ci.publicKey` setting.

## Releases

- The runner and the extension share a version number and release together from this repository, because they must
  agree on the bundle format and the LogicDistillery pins.
- One tag publishes the extension, the npm package and the image, and moves the Action's `v1` tag.

## AI results (later)

- Opt-in per project. The team picks the provider, and the key lives only in CI.
- Prompts depend on each user's settings, so CI would compute one standard overview and set of explanations. The UI
  labels them "Precomputed in CI by <model> on <date>", and a reviewer can always ask for a fresh run locally.
- The exact meter counts them as AI, the same as local AI text.

## Open questions

1. **Retention:** how long to keep bundles, and whether per-PR bundles are removed when the PR closes.
2. **Callers' scope:** CI can search the whole repository for callers at no cost to the reviewer. Should CI use a
   wider search than the extension does locally?
3. **Settings mismatch:** a reviewer with a language turned off that CI has on. Show CI's results for it anyway,
   since they cost nothing, or follow the reviewer's settings?
4. **GitLab and others:** which host after GitHub.
