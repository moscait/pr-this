# PR This CI: results computed ahead — Design (proposal)

Started Dec 5, 2026. Steps 1–5 shipped in 1.7.0 and step 6 in 1.8.0. The user settled the open questions on Dec 5; see [Decisions](#decisions-dec-5-2026). LogicDistillery
reviewed the parts that touch it on Dec 5 and agreed (modules called directly, RuleIR keyed by distiller version,
module hashes recorded, downloads cached).

## Status

| Step | Status | Notes |
| --- | --- | --- |
| Design (this page) | Done | |
| 1. Headless runner (`src/cli/`) for exact results | Released (1.7.0) | `pr-this-ci run` and `settings`; see [As built (step 1)](#as-built-step-1) |
| 2. Signed bundles, stored as git notes | Released (1.7.0) | `keygen`, `run --sign --note --push`, `verify`; `backfill`, `prune`; see [As built (step 2)](#as-built-step-2) and [Retention and backfill, as built](#retention-and-backfill-as-built) |
| 3. The extension uses a bundle when one verifies | Released (1.7.0) | `prThis.ci.publicKeys`, `prThis.ci.results`, `prThis.ci.fetch`; see [As built (step 3)](#as-built-step-3) |
| 4. Forgejo/Gitea workflow, then GitHub | Released (1.7.0) | `ci/action.yml`, `ci/workflows/`, `ci/Dockerfile`, `package:ci`, and `release.yml`; see [As built (step 4)](#as-built-step-4) |
| 5. Scheduled mode for a self-hosted box (mirrors) | Released (1.7.0) | `pr-this-ci watch`, `ci/self-hosted/`; see [As built (step 5)](#as-built-step-5) |
| 6. AI results computed in CI (opt-in) | Released (1.8.0) | Labelled as precomputed; see [As built (step 6)](#as-built-step-6) |

## Why

Opening a change in PR This means distilling both sides of each changed file with LogicDistillery, measuring them,
and searching the repository for callers. For a large change, or a language whose module is big (PostgreSQL is about
17 MB), a reviewer waits for that before the facts appear, and every reviewer of the same commit repeats the work.

These results are exact: they depend only on the files' contents and the pinned LogicDistillery version. A CI/CD
process near the repository can compute them once per commit, and every reviewer's extension can use them at once.

PR This is free and open source, and so is this. It has to work for a team with modest resources: a self-hosted
Forgejo or Gitea on one small machine, possibly mirroring GitHub, with no paid CI service and no AI key.

## Topology

![Where PR This CI runs relative to remote repositories, optional separate results repositories, and the developer's local clone and VS Code extension: CI workflows, container runners, or a self-hosted watch box sign bundles into refs/notes/pr-this; the extension fetches and verifies notes against prThis.ci.publicKeys and falls back locally when a bundle is missing or untrusted.](img/ci-topology.svg)

<sub>Also as [PNG](img/ci-topology.png).</sub>

## Who writes results

In a shared project, results are written by the CI/CD process, not by users. The design makes that checkable:

- CI signs each bundle with a key only CI holds. The project puts the matching public key in its settings
  (`prThis.ci.publicKeys`, in the repository's `.vscode/settings.json` or workspace settings).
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

- **Per blob (left out for now):** LogicDistillery's RuleIR of each changed file's sides, keyed like the extension's
  cache, would also help local work: the before side of an uncommitted edit is usually a blob CI has distilled. Step 1
  measured it at over three times the size of the results, so it is not in bundles (decision 9). If it's wanted later, it belongs in
  a store of its own rather than in every commit's note.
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
  - per-file results (logic changes with callers, and metrics). Per-blob RuleIR is left out; see
    [As built (step 1)](#as-built-step-1);
  - the signature, over everything else.
- The format is defined once in `src/shared/`, so the runner writes it and the extension reads it from the same types.
- A bundle made with another LogicDistillery version than the reviewer's is not used: LogicDistillery bumps the
  distiller version for any change in its output, patch releases included. Different settings don't matter: CI's
  results are shown even for languages the reviewer has turned off (see [In the extension](#in-the-extension)).
- Within one distiller version the output is deterministic, and LogicDistillery checks that the native build and the
  WebAssembly modules agree before each release. So a bundle CI made is what the extension would have computed. The
  module SHA-256s in the bundle say exactly which build produced it.

## Where bundles live

**Git notes** under `refs/notes/pr-this`, one note per commit. This works with any git host, needs no extra service
or API token, and the extension fetches it with the git access it already has
(`git fetch <remote> refs/notes/pr-this:refs/notes/pr-this`).

- **A separate results repository is allowed.** A note is keyed by commit SHA, so the notes ref doesn't have to live in
  the repository the commits came from. By default the extension reads notes from `origin`; the `prThis.ci.results`
  setting can name another git URL. That covers:
  - a read-only mirror (for example a Forgejo pull mirror of a GitHub repository), where nothing can be pushed;
  - a project whose CI can't push to the main repository;
  - keeping the main repository free of anything but code.
- **Alternative:** the CI system's artifacts. Each host needs its own API and a token to read, so this is not planned
  first. The signature check would be the same.

## Configuration

The runner's settings (languages, retention, callers) come from three layers. A later layer wins:

1. **Defaults** built into the runner.
2. **The repository's file**, `.pr-this-ci.json`, read from the repository's **default branch**, never from the commit
   being processed. Otherwise a pull request could change its own analysis, for example a `callers.exclude` that hides
   the callers of the rule it changes. The bundle would still verify, because a signature proves where a result came
   from, not that its settings were fair.
3. **The runner's own config**, per repository, on the machine that runs it (for example
   `/etc/pr-this-ci/<repository>.json`, or the CI job's inputs). It wins over the repository's file, and it can also
   set **limits** the repository's file can't exceed, such as a maximum `keep.days` or `callers.maxFiles`.

Why the runner gets the last word:

- **A mirror of someone else's project** has no `.pr-this-ci.json`, and none can be added: the upstream isn't yours
  and the mirror is read-only. The runner's config is the only place to configure it.
- **The machine belongs to whoever runs it.** A repository's file is written by whoever commits to it, and it shouldn't
  be able to ask a small shared box to keep everything forever or search 200,000 files.

In ordinary CI there is usually no runner config, so the repository's file (from the default branch) and the defaults
are all there is. The bundle records the settings it was made with.

**Languages:** `languages` lists the LogicDistillery languages to distill. The default is the languages the repository
contains, so a runner never downloads a module (PostgreSQL's is about 17 MB) for files a project doesn't have.

## Retention and reruns

Bundles are a cache: dropping one loses nothing, because the extension computes locally when a bundle is missing.
How long to keep them is the project's choice, set in the runner's [configuration](#configuration):

- `keep.days` (for example 90): commits older than this lose their bundle.
- `keep.perBranch`: always keep the newest N commits of each listed branch, however old.
- `keep.pullRequests`: keep a PR's bundle until the PR closes, or for `keep.days`.
- The runner prunes by rewriting the notes ref with only what is kept, so the ref's history doesn't grow without end.

**Reruns:** `pr-this-ci backfill` computes bundles for older commits: a range (`main~200..main`), a date (`--since`),
or a branch. Workflows expose it as a manual run with those inputs. It matters in three cases:

- turning the feature on for an existing project;
- after a pin change, since a new distiller version makes every bundle's RuleIR unusable (LogicDistillery bumps the
  version for any output change). The extension then computes locally until the backfill has run;
- bringing back history that retention dropped, when someone starts reviewing older work.

Commits that already have a bundle for the current versions are skipped, so a backfill can be rerun safely.

## In the extension

- New settings: `prThis.ci.publicKeys` (turns the feature on; a list, see [Keys](#keys)), `prThis.ci.results` (where notes are, default
  `origin`) and `prThis.ci.fetch` (`auto` or `off`).
- When a change opens, the extension fetches the notes ref if it is older than a few minutes, looks for the commit's
  bundle, and verifies it. If it verifies and the versions match, its results are shown at once. If not, the extension
  computes locally, as today, so nothing is ever worse than now.
- **CI's results are shown even for languages the reviewer has turned off.** They cost the reviewer nothing: no
  download, no parsing. The reviewer's `languages` setting only decides what is computed locally.
- Results from CI are marked as such in their tooltips ("Computed in CI for this commit"). They are exact either way,
  so the exact meter treats them the same.
- Static analysis and AI work start as they do now.

## Callers in CI

CI searches more widely for callers than the extension does locally, because the time it takes costs no reviewer
anything. The scope is configurable in `.pr-this-ci.json`:

- `callers.scope`: `repository` (the default in CI: every file of a caller language) or `local` (the extension's own
  search, for a project that wants identical results).
- `callers.exclude`: globs to skip (generated code, vendored dependencies), added to the extension's existing
  exclusions.
- `callers.maxFiles`: a cap for very large repositories. When it is hit, the bundle says so, and the UI says the
  search was cut short rather than implying there are no more callers.

The extension shows where CI looked ("searched the whole repository in CI").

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

## Hosts

The first target is a self-hosted **Forgejo or Gitea**, because that is what a small team can run itself for free.

- Forgejo Actions and Gitea Actions run workflows in GitHub Actions' format. So one workflow file (and one `action.yml`)
  should serve Forgejo, Gitea and GitHub. That needs checking on each host before it's promised; the runner itself
  doesn't depend on the host.
- **GitLab** and others come later. They need only a short CI file calling the runner or its container image.

## CI setup

- Run on pushes to protected branches and on pull requests.
- **Pull requests from forks** must not get the signing key, because a fork's PR runs its own version of the
  workflow. The signing job runs from the base repository's workflow (for example on `workflow_run`): it checks out
  the fork's commit and runs the runner, which only reads git objects and never runs the repository's code, then signs.
  A project can also skip forks.
- The signing key is a CI secret. See [Keys](#keys) for rotation.

## Without CI: a scheduled runner

For a team with no CI at all, or one that mirrors repositories it doesn't control (a Forgejo pull mirror of a GitHub
project):

- `pr-this-ci watch` runs on a schedule (cron, a systemd timer, or a loop in the container). It fetches each configured
  repository, computes bundles for new commits, and pushes the notes to that repository's results target (default: the
  repository it mirrors).
- It needs no CI service, no host API and no AI key: git access, Node or the container image, and disk for the module
  cache. Step 1 measures what memory and CPU a typical change and a backfill need, so a project can size the machine
  before it starts.
- With a mirror, reviewers keep cloning from GitHub (or the mirror) and set `prThis.ci.results` to the results
  repository. Commit SHAs are the same in both, so the notes apply.
- **Commits only, at first.** Per-PR bundles (merge base to head) need to know which pull requests exist, which takes
  the host's API. CI learns that from its trigger; the scheduled runner only sees commits. PR bundles in scheduled mode
  come later, through the Forgejo or Gitea API when a token is configured. Reviewers of a PR still get every commit's
  bundle meanwhile.
- **The signing key** is a file on the machine, readable only by the user the runner runs as (mode `0600`), named in
  the runner's config. See [Keys](#keys).

## Keys

- `prThis.ci.publicKeys` is a **list**. The extension accepts a bundle signed by any key in it.
- **Rotation without a gap:** add the new public key to the list, switch the runner to the new private key, and
  remove the old public key once retention has dropped the bundles it signed (or after a backfill). Bundles stay
  usable throughout.
- In CI the private key is a secret; on a self-hosted runner it is a `0600` file. It is never in a repository.

## Releases

- The runner and the extension share a version number and release together from this repository, because they must
  agree on the bundle format and the LogicDistillery pins.
- One tag publishes the extension, the npm package and the image, and moves the Action's `v1` tag.

## AI results (later)

- Opt-in per project. The team picks the provider, and the key lives only in CI.
- Prompts depend on each user's settings, so CI would compute one standard overview and set of explanations. The UI
  labels them with the model and date, for example "Precomputed in CI by Claude Sonnet 5.5 on Dec 5", and a reviewer can always ask for a fresh run locally.
- The exact meter counts them as AI, the same as local AI text.

## Decisions (Dec 5, 2026)

1. **Retention is configurable**, with a backfill command to compute bundles for older commits. See
   [Retention and reruns](#retention-and-reruns).
2. **CI searches more widely for callers**, configurably. See [Callers in CI](#callers-in-ci).
3. **CI's results are shown** even for languages the reviewer has turned off. See [In the extension](#in-the-extension).
4. **Forgejo or Gitea first**, self-hosted and possibly mirroring GitHub, with a scheduled mode that needs no CI. The
   project stays free and open source, sized for teams with modest resources. See [Hosts](#hosts) and
   [Without CI](#without-ci-a-scheduled-runner).
5. **Configuration is layered:** defaults, then the repository's `.pr-this-ci.json` from its default branch, then the
   runner's own per-repository config, which wins and can set limits. See [Configuration](#configuration).
6. **Languages** are configurable and default to those the repository contains.
7. **Scheduled mode is commits-only at first**; PR bundles there need the host's API and come later.
8. **Keys:** the extension trusts a list of public keys, so rotation never invalidates existing bundles. A self-hosted
   runner's private key is a `0600` file. See [Keys](#keys).
9. **LogicDistillery's raw parsed output (RuleIR) stays out of bundles** (Dec 5, after step 1's measurements): it is
   over three times the size of the results. If it's wanted later for local edits, it gets a store of its own.

## As built (step 1)

- **`src/cli/`:** `main.ts` (the command line), `config.ts` (the three settings layers, the default branch, the languages
  a repository contains) and `run.ts` (`computeBundle`). The bundle and settings types, `parseSettings` and
  `resolveSettings` are in `src/shared/ciBundle.ts`, for the extension to read in step 3.
- **Commands:** `pr-this-ci run --commit REV` or `--range BASE..HEAD` (the head against its merge base, as a pull
  request), with `--config` (the runner's own config), `--cache`, `--out` and `--stats`; and `pr-this-ci settings`,
  which prints the combined settings and where the repository's file was read from.
- **The same pipeline as the Change Lens:** `SessionLogic` (with callers) and `SessionMetrics` on a `commitSession` or
  `rangeSession`. A test checks that a bundle's files equal what the extension computes for the same commit, and that
  a second run gives the same bytes.
- **Settings:** a repository's `.pr-this-ci.json` is read from its default branch. Malformed fields are dropped with a
  warning, and `limits` and `defaultBranch` in it are ignored. Languages default to those in the commit's tree; any
  `.sql` file brings all three dialects. Exclusion lists add up across layers; scalars come from the highest layer
  that sets them, capped by the runner's limits.
- **Callers:** `SessionLogic` takes a `maxFiles` for the callers search. CI passes none (the whole repository) unless a
  layer sets one; `local` uses the extension's 200.
- **Build:** esbuild writes `dist/cli.js` next to `dist/logicWorker.js`. It is kept out of the VSIX. npm packaging and
  the container image come with step 4.
- **No VS Code:** a lint rule forbids importing `vscode` in `src/core`, `src/logic`, `src/metrics`, `src/shared` and
  `src/cli`.

**Measured (Dec 5, on PR This's own repository, TypeScript and JavaScript, Apple silicon):**

| Run | Files | Time | Peak memory | Bundle |
| --- | --- | --- | --- | --- |
| One commit (13 files), modules downloaded | 13 | 1.5 s | 148 MB | 63 KB |
| v1.0.0..v1.5.0, cold cache | 72 | 3.8 s | 163 MB | 642 KB (100 KB gzipped) |
| The same, warm cache | 72 | 0.25 s | 122 MB | identical bytes |

- **RuleIR stays out of bundles.** That range's RuleIR is 2.2 MB, more than three times its bundle. Bundles with it
  would make the notes ref grow fast, for a gain the per-file results already give. The extension's local cache still
  fills from its own work.
- **Still to measure:** callers searched across a whole large Java or C# repository (`repository` scope), the heaviest
  case, before choosing whether CI's default needs a cap.

## As built (step 2)

- **Keys** (`src/ci/sign.ts`): ed25519 through Node's `crypto`. `pr-this-ci keygen --out FILE` writes the private key
  as PKCS#8 PEM, mode `0600`, and never overwrites a file; it prints the public key as `ed25519:<base64 of the raw 32
  bytes>`, the form `prThis.ci.publicKeys` will take. The runner reads the key from `--sign FILE`, `signingKey` in its
  own config (relative to that file), or the PEM text in `PR_THIS_CI_SIGNING_KEY` (a CI secret), and warns when the
  file can be read by other users. A repository's `.pr-this-ci.json` can't set `signingKey`.
- **Signed bundle** (`pr-this-ci-signed/1`): `{ format, payload, signatures: [{ key, sig }] }`. `payload` is the bundle's
  JSON, and the signature covers its exact bytes, so verifying needs no canonical JSON. `key` is the first 16 hex digits
  of the SHA-256 of the public key string, so a reader with several trusted keys tries the right one. Verifying checks
  the signature first, then that the payload is a `pr-this-ci/1` bundle.
- **Notes** (`src/ci/notes.ts`): one note per commit in `refs/notes/pr-this`, holding
  `{ format: "pr-this-ci-note/1", bundles: [...] }` gzip-compressed. A commit's own bundle and those of pull-request
  ranges it heads share its note. A new bundle replaces one with the same target (commit, or merge base and head) and
  distiller version, and keeps the rest, so bundles from two pins can sit side by side during an upgrade. The blob is
  written with `git hash-object` and attached with `git notes add -C`, so git never cleans its bytes up. A runner with
  no git identity commits notes as `pr-this-ci <pr-this-ci@localhost>`.
- **Publishing:** `run --push REMOTE` fetches the remote's notes ref over the local one, files the bundle, and pushes
  without force. When another runner pushed first (git reports `[rejected]`, or `cannot lock ref` for simultaneous
  pushes), it waits a random, growing while and tries again, up to eight times. A test publishes from four clones at
  once; all four land.
- **`pr-this-ci verify`** reads a commit's or a range's note (after `--fetch REMOTE`), checks it against `--key` (or
  `PR_THIS_CI_PUBLIC_KEYS`), and prints what it found; it exits 1 when no bundle verifies. This is the same reading
  the extension will do in step 3.
- **Measured:** the note for one 13-file commit, holding its commit bundle and one range bundle, is 16.6 KB
  (each bundle about 70 KB of JSON).
- Pruning and backfill came next; see [Retention and backfill, as built](#retention-and-backfill-as-built).

## Retention and backfill, as built

- **Age** (`src/ci/prune.ts`): a bundle's age runs from the later of its commit's date and when it was filed. A note
  records `filed` next to each signed bundle, outside the signature, so bundles stay byte-for-byte reproducible.
  Measuring from the filing date means a backfill of old history lasts `keep.days` from the backfill, not until the
  next prune. Changing `filed` only changes how long a bundle is kept, and only someone who can push notes can
  change it. A bundle of unknown age is kept.
- **What is kept past `keep.days`:**
  - a commit bundle on one of the newest `keep.perBranch.count` first-parent commits of a listed branch;
  - with `keep.pullRequests: "until-closed"`, a range bundle whose head is still on a branch other than the default
    branch. git has no notion of a pull request, so "open" means that its branch still exists and isn't merged. A
    merged or deleted branch counts as closed. A fork's pull request has no branch in the repository, so its bundle
    lasts `keep.days`.
- **`pr-this-ci prune [--push REMOTE] [--dry-run]`** reads `keep` from the layered settings. With `--push` it judges
  open pull requests by REMOTE's branches, fetched into `refs/pr-this-ci/heads/*`; without it, by the local and
  remote-tracking branches. It rewrites the notes ref as one commit with no parent: notes that keep everything keep
  their blob, and notes that lose some get a new one. It does this even when nothing is dropped, since every filed note
  adds a commit to the ref's history. The push uses `--force-with-lease` against the ref it fetched, so a runner's
  bundle pushed in between is never lost: the prune starts over (up to eight tries). Runners and readers already fetch
  the ref with `+`, so they follow the rewrite.
- **`pr-this-ci backfill (--range BASE..HEAD | --branch B) [--since DATE] [--limit N] [--force]`** lists commits newest
  first with `git rev-list`. That covers every commit in the range, merged-in branches included, not only first-parent
  ones. The default is the default branch and at most 200 commits, with a warning when there are more. A branch name
  also finds `origin/<name>`, since a CI clone often has no local branch. It skips a commit whose note already holds
  its commit bundle for the current distiller version (`--force` recomputes it). It reads each commit's settings as
  `run` does, and files the signed bundles 25 at a time, pushing each batch with the same retry as `run --push`, so a
  long backfill that stops keeps what it has done. A commit that fails is reported, and the backfill goes on and exits 1.
- **Measured** on this repository: backfilling 20 commits of `main` took about 6 s, including downloading the
  LogicDistillery modules into an empty cache. Rerunning it skipped all 20 in under a second.

## As built (step 3)

- **Settings** (`package.json`, `src/ciConfig.ts`): `prThis.ci.publicKeys` (list of trusted `ed25519:<base64>` keys;
  setting one or more turns CI bundle reading on), `prThis.ci.results` (remote name or separate results repository URL,
  default `origin`) and `prThis.ci.fetch` (`auto` or `off`). All three have `resource` scope so a repository's
  `.vscode/settings.json` can configure them in a trusted workspace.
- **Reader** (`src/ci/load.ts`, no VS Code imports): `CiBundleLoader` throttles `git fetch` of `refs/notes/pr-this`
  to once every 5 minutes per repository+remote (rejecting flag-like remote names), verifies signatures against
  `publicKeys`, matches the session's target (`commit` sha+parent or `range` mergeBase+head) and the pinned
  `DISTILLER_VERSION`, validates every file's logic and metrics payload as untrusted data, and applies verified
  `ready` / `unavailable` entries onto `session.files` while still respecting the reviewer's secret and exclusion rules.
  An `unavailable` entry whose note only says CI's LogicDistillery module couldn't be downloaded or loaded is not
  applied, so the reviewer's machine computes that file instead. The runner no longer files such entries: a module
  failure fails `run` (non-zero, no bundle) and stops `backfill` and `watch` at that commit, so a rerun retries it.
- **Fallback and coexistence** (`src/panel.ts`, `src/logic/session.ts`, `src/logic/callers.ts`, `src/metrics/session.ts`):
  when a Change Lens opens, `prepareExact` runs the CI check first and awaits it before AI prompts settle. Verified CI
  results are shown at once—even for languages the reviewer has turned off—without downloading or loading modules.
  Local `SessionLogic`, `findCallers` and `SessionMetrics` skip CI-sourced files (`logicSource === 'ci'` /
  `metricsSource === 'ci'`) and compute locally only for remaining files in languages the reviewer turned on. Changing
  `prThis.ci.*` settings resets the fetch throttle and reloads open panels.
- **UI markings** (`webview-ui/src/components/Logic.tsx`, `Metrics.tsx`): CI-sourced results are marked in tooltips
  ("Computed in CI for this commit" / "this range"), in card tags (`LogicDistillery · CI`, `CI`), and in caller rows
  ("searched the whole repository in CI" or "limit reached" when capped). The determinism meter treats them identically
  to locally computed exact results.

## As built (step 4)

- **Portable Action** (`ci/action.yml`): one composite Actions-format action (`moscait/pr-this/ci@v1`) for Forgejo
  Actions, Gitea Actions, and GitHub Actions. Passes all inputs through `env:` (no raw `${{ ... }}` interpolation in
  shell code), handles `auto`, `commit`, `range`, `backfill`, and `prune`, and uses `pr-this-ci` on `PATH` when present
  (for container runs) or `npx --yes pr-this-ci@<version>` otherwise.
- **Workflow templates** (`ci/workflows/forgejo-gitea.yml`, `ci/workflows/github.yml`, `ci/README.md`): full checkout
  (`fetch-depth: 0`), commit bundles on `push`, range bundles on same-repo `pull_request` (fork PRs skipped so
  `PR_THIS_CI_SIGNING_KEY` is never exposed), weekly `schedule` prune, `workflow_dispatch` inputs for manual backfill
  and prune, and module cache reuse.
- **Packaging & container** (`scripts/stage-ci-package.mjs`, `npm run package:ci`, `ci/Dockerfile`): stages a
  zero-dependency `pr-this-ci` npm package (`dist-ci/`) sharing the extension's version, license, and metadata, plus a
  minimal `node:26-alpine` (LTS) + `git` container image running as `node` with `PR_THIS_CI_CACHE=/cache` and no bundled
  LogicDistillery modules. Both `ci/**` and `dist-ci/**` are kept out of the VSIX via `.vscodeignore`.
- **Release workflow** (`.github/workflows/release.yml`, `RELEASING.md`): pushing `vX.Y.Z` stages and packs
  `pr-this-ci-*.tgz` in `build`, attaches it to the GitHub Release alongside the `.vsix`, moves the floating major tag
  (`v1`) for the Action, and publishes to npm (`publish-npm`, OIDC Trusted Publishing with `--provenance`) and GHCR
  (`publish-container`, `ghcr.io/moscait/pr-this-ci`) in parallel least-privilege jobs.

## As built (step 5)

- **Watch engine** (`src/cli/watch.ts`, `src/cli/main.ts`): `pr-this-ci watch` runs either from a multi-repository
  `--watch-config FILE` (or `PR_THIS_CI_WATCH_CONFIG`) or directly against a single `--repo DIR`. For URL-configured
  repositories it clones bare mirrors (`<workDir>/<name>.git`, no working tree) and fetches updated heads (`--prune`)
  each pass, pulls existing notes from each repo's `results` target (supporting a separate results repository for
  read-only mirrors), computes signed commit bundles for new commits via `backfill`, pushes them via `publishNotes`,
  and optionally runs `pruneRemote` to enforce retention. Errors are isolated per repository so one unreachable repo
  never blocks others.
- **One-shot or loop**: `--once` (or omitting `interval`) runs a single pass for `cron` or a `systemd` timer;
  `--interval <dur>` (e.g. `10m`, `30s`) or `interval` in `watch.json` runs a polling loop that handles `SIGINT` and
  `SIGTERM` cleanly for containers.
- **Deployment templates** (`ci/self-hosted/`): `watch.example.json` (showing a read-only mirror pushing to a separate
  results repo alongside a writable Forgejo repo), hardened `pr-this-ci.service` + `pr-this-ci.timer` systemd units,
  and `docker-compose.yml` running `ghcr.io/moscait/pr-this-ci:v1`.

## As built (step 6)

- **Opt-in settings & security (`src/shared/ciBundle.ts`, `src/cli/config.ts`):** off by default (`settings.ai` omitted
  when unconfigured, keeping exact-only bundles byte-for-byte unchanged). A repository's `.pr-this-ci.json` may opt in
  with `ai: { enabled, provider, model, language, maxChars, files }`, while `aiBaseUrl` and `limits` (`aiEnabled`,
  `aiMaxFiles`) are runner-only and stripped with a warning if set in the repository file. API keys come strictly from
  `PR_THIS_CI_AI_API_KEY` (never config files or CLI flags), and sending a key over non-loopback `http://` is refused.
- **Headless AI precomputation (`src/cli/ai.ts`, `src/cli/run.ts`, `src/cli/main.ts`, `ci/action.yml`):** reuses PR
  This's exact prompts, JSON schemas, normalizers, and provider client without VS Code. Runs after LogicDistillery
  facts finish so prompts include precomputed rules, callers, and workbook links. Computes the standard overview plus
  up to `ai.files` prioritized per-file explanations (`reviewFocus` paths first); per-file errors warn without dropping
  the overview or exact bundle. `backfill` keeps AI off unless `--ai` is passed explicitly.
- **Extension reader & UI (`src/ci/load.ts`, `src/ciConfig.ts`, `src/panel.ts`, `package.json`, `webview-ui/`):**
  `prThis.ci.ai` (`"use"` default / `"off"`) controls whether verified CI AI results are shown. `isValidCiAi` and
  `extractBundleAi` validate all fields and drop any file explanations for excluded or secret paths. `OverviewLevel`
  and `LinesLevel` label precomputed explanations with model and date (`Precomputed in CI by <provider · model> on
  <date>`) plus a **Run locally** action to regenerate with the reviewer's own provider. The determinism index counts
  CI AI text identically to local AI text, confirming its references against the LogicDistillery facts.

## To check while building

- Whether one Actions-style workflow runs unchanged on Forgejo, Gitea and GitHub.
- Whether Forgejo and Gitea support a trigger like GitHub's `workflow_run` for pull requests from forks. If not, the
  workflow skips forks there.
- Bundle and notes sizes for large changes, and a run's memory and CPU (step 1).
