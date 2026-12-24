# Dependency changes and known vulnerabilities — Design

Started Dec 22, 2026. When a change adds or updates a library, show exactly which versions changed and, only with the
user's consent, whether any of those versions has a known vulnerability.

## Status

| Milestone | Status | Notes |
| --- | --- | --- |
| Design (this page) | Done | Waiting on review |
| Step 1: dependency changes, on this machine only | Released (1.11.0) | No network; npm, PyPI, Go, Cargo, NuGet. Not given to the AI yet (see Results) |
| Step 2: vulnerability check on OSV.dev, with consent | Released (1.11.0) | Off by default; public packages only until the user widens it; `localDatabase` values wait for step 4 |
| Step 3: more lock files | Built (unreleased) | Maven `pom.xml`, Gradle lock files, `yarn.lock`, `pnpm-lock.yaml` (formats 5 to 9; the opt-in format 13 is named as not read) |
| Step 4: local vulnerability database | Not started | Checks packages without sending their names anywhere |

## Problem

A commit that bumps a library, or only regenerates a lock file, can bring in a version with a published CVE. PR This
doesn't see that today:

- Lock files are in `prThis.excludeFromAI` by default (they are large and mostly noise), so the AI never sees which
  versions a commit actually installs. A commit that changes only `package-lock.json` is rated without the AI knowing
  what changed in it.
- Manifests such as `package.json` give ranges (`^4.17.0`), not versions, so even when the AI sees them it can't know
  whether a vulnerable version is in use.
- Most CVEs are in indirect dependencies, which appear only in lock files.

## Options considered

- **OSV.dev (chosen).** Free, no key or account. One `POST /v1/querybatch` checks up to 1000 `{ecosystem, name,
  version}` pairs. It aggregates GitHub's advisories, the NVD and each ecosystem's own database, and covers npm, PyPI,
  Go, crates.io, NuGet, Maven, RubyGems and Packagist. It also publishes each ecosystem's whole database as a
  download, which step 4 uses to check packages without sending anything.
- **GitHub's advisory API.** Good data, but it needs a GitHub token, so every lookup is tied to the user's account.
  That's worse for privacy, not better.
- **NVD.** Matches by CPE, which maps poorly to package names, and rate-limits unauthenticated clients heavily.
- **Commercial APIs (Socket, Snyk).** Need keys and send the same names to a third party.

## Design

### Step 1: dependency changes (no network)

For each manifest or lock file the change touches, PR This reads both versions of the file from git, parses them, and
compares the sets of packages:

| Ecosystem | Files read | Exact versions from |
| --- | --- | --- |
| npm | `package-lock.json`, `npm-shrinkwrap.json` (v2/v3) | the lock file's `packages` |
| PyPI | `poetry.lock`, `uv.lock`, `requirements*.txt` | lock files; `==` pins only in requirements |
| Go | `go.mod` | `require` lines (indirect ones included since Go 1.17) |
| crates.io | `Cargo.lock` | `[[package]]` entries |
| NuGet | `packages.lock.json`, `*.csproj` | the lock file; exact `<PackageReference Version>` |

- **Result:** added, updated (old → new, majors marked) and removed packages, direct ones first. Packages whose version
  can't be known (a range with no lock file) are listed as "version not pinned" and never checked.
- **The Lens:** a **Dependencies** card at the Overview level, grouped by ecosystem. It appears only when a change
  touches a file above.
- **Parsers** are small, purpose-written readers for each file's shape (the `[[package]]` subset of TOML, the
  `packages` object of a lock file), with no new runtime dependency. They are capped at 20 MB per file version and
  ignore anything they don't recognize rather than failing the Lens.
- **The AI** gets this list only from files it is already allowed to see. A lock file in `prThis.excludeFromAI` stays
  out, and so do the package names read from it. The list is computed on this machine for the Lens either way.
- **Cost:** nothing leaves the machine in step 1, so it is on for everyone.

### Step 2: the vulnerability check

#### Consent

Nothing is sent to OSV.dev until the user turns the check on. The first time an open change has dependency changes,
the Dependencies card offers it, the same way [logic-suggest.md](logic-suggest.md) offers LogicDistillery languages:

```text
[shield]  This change updates 14 packages. PR This can check those versions for known vulnerabilities on OSV.dev,
          a free database run by Google. Only package names and versions are sent, never code, file names or the
          repository's name. Packages that may be private are not sent.   Show what would be sent
          [Check public packages]   Not now   Don't ask again
```

- **Show what would be sent** opens the exact list of `ecosystem name@version` pairs, split into "would be sent" and
  "kept on this computer (may be private)", before anything is sent.
- **Check public packages** sets `prThis.vulnerabilityCheck` to `on` in user settings and runs the check.
- **Not now** hides the banner for this change. **Don't ask again** records it in global state (this computer only).
  Neither one sends anything.
- **Quiet:** never a notification, and never offered from the risk scan or background work.
- Sending private package names is never one click away. It takes changing
  `prThis.vulnerabilityCheck.privatePackages`, with a confirmation that names what it sends.

#### Settings

All are `machine`-scoped, so they can only be set in user settings and a workspace can never turn the check on or
widen it.

| Setting | Values | Default |
| --- | --- | --- |
| `prThis.vulnerabilityCheck` | `off`, `on` | `off` |
| `prThis.vulnerabilityCheck.publicPackages` | `send` (OSV.dev's API), `localDatabase` (step 4), `skip` | `send` |
| `prThis.vulnerabilityCheck.privatePackages` | `skip`, `localDatabase` (step 4), `send` | `skip` |
| `prThis.vulnerabilityCheck.privatePatterns` | package name globs always treated as private, such as `@acme/*`, `com.acme.*`, `github.com/acme/*` | `[]` |
| `prThis.vulnerabilityCheck.ecosystems` | which ecosystems to check | all supported |

**Not for this repository** turns the check off for one repository. It is a link in the card, stored in global state by
repository path, and listed in **PR This: Manage Vulnerability Check…**, which can also undo it.

#### Public or private

A package is **public** only when its lock file proves it came from the public registry. Anything else is private, so
in doubt nothing is sent.

| Ecosystem | Public when |
| --- | --- |
| npm | `resolved` is under `https://registry.npmjs.org/`. Not `file:`, `link:`, git or another registry |
| PyPI | `poetry.lock` / `uv.lock` source is PyPI. Requirements files: only when no `--index-url`/`--extra-index-url` is present, and none is set in pip's configuration |
| Go | the module doesn't match `GOPRIVATE`, `GONOPROXY` or `GONOSUMDB` (from `go env` when Go is installed, else the environment); with no way to tell, private |
| crates.io | `source` is the crates.io index (git or sparse) |
| NuGet | every `NuGet.Config` in the project folder and those above it, and the user's, lists only `nuget.org`, or none is present |
| Yarn, pnpm, Maven, Gradle | see [step 3](#step-3-more-lock-files) |

`privatePatterns` overrides all of these. A package that matches is private wherever it came from.

#### Turning it off

All of these stop any further lookup at once and are one step each:

- `prThis.vulnerabilityCheck` → `off` (the setting's description says so);
- a **Turn off** link in the card's footer, beside "Checked on OSV.dev", every time results are shown;
- **Not for this repository**, for one repository;
- **PR This: Manage Vulnerability Check…**, which shows the current choices and changes any of them.

Turning it off also removes the cached results, so nothing about earlier lookups is kept.

#### The lookup

- Only the packages a change **adds or updates** are sent, deduplicated. Never removed packages, file paths, commit ids,
  repository or author names. The request body is OSV's `{package: {ecosystem, name}, version}` and nothing else,
  with no extra headers identifying the user. OSV.dev still sees the computer's IP address, as any web request does.
- One `querybatch` request per change (batched by 1000), then `GET /v1/vulns/{id}` for each advisory found, for its
  severity, summary and fixed versions.
- **Cache:** results, including "no known vulnerabilities", are kept per `ecosystem/name@version` for 24 hours in the
  extension's global storage, so reopening a commit or rating a history doesn't repeat requests.
- **Offline or failed:** the card says "Couldn't reach OSV.dev — not checked" with a retry link. The Lens is never held
  up, and the risk rating isn't changed by a failed lookup.
- **Fixed address:** only `https://api.osv.dev`. VS Code's proxy settings apply.
- **Background:** once the check is on, the risk scan also looks up the commits it rates, which the consent text says.
  It respects `Not for this repository` and the ecosystem list like everything else.

#### Results

- Each affected package in the Dependencies card shows its advisories: ID, severity, a one-line summary, and the
  first fixed version. The link to each advisory is built from its ID (`https://osv.dev/vulnerability/<ID>`, ID
  checked against `^[A-Z][A-Z0-9]*-[A-Za-z0-9._:-]{2,60}$`), never taken from the response.
- **Known today:** results describe what is known now, not when the commit was made. For an older commit the card says
  "now known vulnerable" and whether HEAD still has that version (read locally from HEAD's lock file).
- **Risk:** a known critical or high advisory in a version the change brings in makes the commit's risk at least high;
  medium makes it at least medium. A reason names the package and advisory. This minimum is applied when risk is shown
  or filtered, not stored in the risk index, so it follows new advisories and the setting being turned off. The risk
  filter then finds commits that brought in a vulnerable version.
- **The AI** gets the findings only for packages it was already allowed to see (step 1's rule). The risk minimum
  doesn't need the AI.
- **Deferred:** the first build gives the AI neither the dependency list nor the findings. The overview cache is keyed
  by its prompt, so facts that change when OSV.dev publishes an advisory, or when the check is turned on or off, would
  make new (possibly paid) AI requests for overviews already cached. The risk minimum, applied locally, covers the risk
  rating without that cost. Adding them needs the facts kept out of the cache key, or a key that only changes when
  the list itself does.

#### Security

- OSV.dev's responses are untrusted: sizes are capped, fields are validated, summaries are shown as text and given to
  the AI only inside an untrusted block.
- The webview can only ask for the known actions (`vuln:enable`, `vuln:dismiss`, `vuln:repoOff`, `vuln:show`); the host
  validates them before writing a setting or global state, as for `logic:enable`.
- A workspace can't change any of the settings. PR This already runs only in trusted workspaces.

### Step 3: more lock files

- Maven `pom.xml`: literal versions and properties defined in the same file. Parent POMs and BOMs are not resolved, so
  those versions are listed as "version not pinned".
- Gradle `gradle.lockfile`, `yarn.lock` (v1 and Berry), `pnpm-lock.yaml`.
- Public or private:
  - **Yarn 1** by resolved URL. **Yarn 2+ and pnpm** leave the configured registry out of the lock file, so the settings
    decide: `.npmrc`, `.yarnrc.yml` and `pnpm-workspace.yaml` in and above the lock file's folder, the user's own, and
    the environment. Any other registry named anywhere counts, not only the one that would win.
  - **Maven:** any repository or mirror other than the public ones in the POM, a POM above it in the repository, or
    `settings.xml` (every profile, active or not) makes all packages private. So does an option in `.mvn/maven.config`
    that names another settings file. Packages sharing the first two parts of the project's own group stay private too,
    because modules of one build look like any other dependency.
  - **Gradle** build files are programs. Packages are public only when the build and settings files plainly name public
    repositories and nothing else; `buildSrc`, included builds, applied scripts and init scripts count as unclear.

### Step 4: local vulnerability database

OSV.dev publishes each ecosystem's whole database as a download. With `localDatabase`, PR This downloads the ones the
user's lock files need (once, then refreshed daily while in use) and checks packages on this computer. No package
names leave the machine, so private packages can be checked too. Sizes are to be measured; the setting's description
and the first download's prompt will name them.

### Not in scope

- `pr-this-ci`: a signed bundle is meant to stay true, and vulnerability results change over time. Revisit once the
  extension's check is proven.
- Checking every package in the repository. That is what Dependabot and `npm audit` do; PR This looks at what a change
  brings in.
- Licenses and malware. Possible later uses of the same dependency list.

## Decisions (Dec 22, 2026)

1. **Off by default, and nothing is sent without the user turning it on.** The banner offers public packages only.
2. **Private packages are never sent unless the user changes `privatePackages` themselves**, with a confirmation.
   Packages count as private unless their lock file proves otherwise.
3. **Granular:** public and private packages separately, name patterns, ecosystems, and per repository.
4. **Easy to turn off:** a link in every result, a per-repository link, a command and the setting.
5. **Dependency changes (step 1) need no consent**, because nothing leaves the machine.

## Steps

1. **Dependency changes.** Parsers and the diff with tests from real lock files of each ecosystem; the Dependencies
   card; the list given to the AI under step 1's rule. No network code.
2. **Vulnerability check.** The settings, banner, "Show what would be sent", turn-off paths, OSV client and cache,
   results, the risk minimum. Tests:
   - no request is made while the check is off, dismissed or off for the repository;
   - a request body never contains a private package or a `privatePatterns` match;
   - classification for each ecosystem, including the "in doubt, private" cases;
   - offline and malformed responses.
3. **More lock files.** As in step 3.
4. **Local database.** Measure the downloads first.

## Open questions

- Whether a company that runs its own OSV mirror should be able to point `prThis.vulnerabilityCheck` at it (a
  `machine`-scoped URL).
- Whether medium advisories should raise risk at all, or only show in the card.
- Whether step 1's dependency list should also give a local risk rating to commits that only change lock files (no
  AI request), as cosmetic-only commits are today.
