# pr-this-ci

Precompute **PR This** exact results (LogicDistillery logic changes, callers, and code metrics) in CI and store them as signed git notes under `refs/notes/pr-this`.

Reviewers using the [PR This](https://github.com/moscait/pr-this) VS Code extension configure `prThis.ci.publicKeys` and get verified results immediately—without downloading or running LogicDistillery modules locally, even for languages turned off in their user settings.

---

## Where `pr-this-ci` Runs

![Where PR This CI runs: CI workflows, container runners, or a self-hosted watch box compute signed git notes in refs/notes/pr-this on the remote code repository or a separate results repository; the PR This VS Code extension fetches and verifies notes against prThis.ci.publicKeys and falls back locally whenever a note is missing or untrusted.](https://raw.githubusercontent.com/moscait/pr-this/main/media/pr-this-ci-topology.png)

| Mode | Where it runs | Reads code from | Writes `refs/notes/pr-this` to |
| :--- | :--- | :--- | :--- |
| **CI Workflows** (`moscait/pr-this/ci@v1`) | GitHub Actions, Forgejo Actions, Gitea Actions | Repo checkout (push & same-repo PR) | `origin` (or separate results repo) |
| **Container / CLI** (`ghcr.io/moscait/pr-this-ci:v1` or `npx pr-this-ci`) | GitLab CI, Jenkins, or any build runner | Runner clone of the repository | `origin` (or separate results repo) |
| **Scheduled / Mirror** (`pr-this-ci watch`) | Self-hosted box (systemd timer, cron, or Docker Compose) | Bare mirror fetched from upstream or read-only pull mirror | Each repo's `results` target (a separate results repo), or the mirrored repo itself when unset |

On each developer's machine, the **PR This** extension fetches `refs/notes/pr-this` from `origin` (or `prThis.ci.results`), checks the ed25519 signature against `prThis.ci.publicKeys` and the LogicDistillery version, and falls back seamlessly to local computation whenever a note is missing, untrusted, or made with a different LogicDistillery version. Uncommitted edits, VS Code static analysis, and Ask Q&A always run locally.

---

## Quick Start

### 1. Generate a signing key pair

```bash
npx pr-this-ci keygen --out pr-this-ci.pem
```

- Store the contents of `pr-this-ci.pem` as a CI secret named **`PR_THIS_CI_SIGNING_KEY`** (never commit the private key).
- Put the printed `ed25519:…` public key in your repository's `.vscode/settings.json`:

```json
{
  "prThis.ci.publicKeys": [
    "ed25519:<paste-public-key-here>"
  ]
}
```

### 2. Add a CI workflow

Ready-to-use workflows are in [`ci/workflows/`](https://github.com/moscait/pr-this/tree/main/ci/workflows):

- **Forgejo / Gitea Actions:** copy `ci/workflows/forgejo-gitea.yml` into `.forgejo/workflows/pr-this.yml` (or `.gitea/workflows/pr-this.yml`).
- **GitHub Actions:** copy `ci/workflows/github.yml` into `.github/workflows/pr-this.yml`.

Both workflows:
- Compute and sign commit bundles on pushes to the default branch.
- Compute and sign pull-request range bundles (`base..head`) for same-repo PRs (fork PRs are skipped so the signing secret is never exposed to untrusted workflows).
- Prune expired bundles on a weekly schedule.
- Expose manual `workflow_dispatch` inputs for **backfill** (`range`, `branch`, `since`, `limit`, `force`) and **prune** (`dry_run`).

You can also invoke the composite Action directly on Forgejo, Gitea, or GitHub:

```yaml
- uses: moscait/pr-this/ci@v1
  with:
    mode: auto
    signing-key: ${{ secrets.PR_THIS_CI_SIGNING_KEY }}
```

The action runs the `pr-this-ci` release that matches it: `@v1` runs the version the `v1` tag points at, and a commit
SHA runs that commit's version. It never resolves "the newest 1.x" from npm at run time. Because the job holds your
signing key (and an AI API key, if you set one), pin the action to a full commit SHA, with the tag in a comment, and let
Dependabot or Renovate propose updates:

```yaml
- uses: moscait/pr-this/ci@<full commit SHA> # v1.10.0
```

Set the `version` input only to run a different exact release, such as `1.10.1`. Ranges and tags like `1` or
`latest` are refused.

### 3. Optional: Repository configuration (`.pr-this-ci.json`)

Add `.pr-this-ci.json` on your **default branch** (always read from the default branch so a PR cannot weaken its own analysis):

```json
{
  "languages": ["java", "typescript", "postgresql", "xlsx"],
  "exclude": ["generated/**"],
  "callers": {
    "scope": "repository",
    "exclude": ["**/fixtures/**"]
  },
  "keep": {
    "days": 90,
    "perBranch": { "branches": ["main"], "count": 50 },
    "pullRequests": "until-closed"
  }
}
```

When `languages` is omitted, `pr-this-ci` automatically detects the LogicDistillery languages present in the commit's tree.

---

## Try It Locally (Without Pushing)

You can test `pr-this-ci` against any local git repository—including end-to-end verification in the VS Code extension—without configuring CI or pushing anything to a remote.

### 1. Inspect detected settings and run an unsigned dry run

```bash
# See which languages and exclusions pr-this-ci will use for HEAD
npx pr-this-ci settings

# Compute a bundle for HEAD without signing or touching git notes
npx pr-this-ci run --commit HEAD --out /tmp/bundle.json --stats

# Or compute a branch / PR range (merge-base of main..HEAD)
npx pr-this-ci run --range main..HEAD --out /tmp/bundle.json --stats
```

### 2. Sign, file a local git note, and verify it

```bash
# Generate a temporary signing key pair outside the repository (mode 0600)
npx pr-this-ci keygen --out /tmp/pr-this-local.pem

# Compute, sign, and store a local git note on HEAD (omit --push so nothing is pushed)
npx pr-this-ci run --commit HEAD --sign /tmp/pr-this-local.pem --note --stats

# Optional: include AI overview + top 5 file explanations using local Ollama (no API key needed)
npx pr-this-ci run --commit HEAD --sign /tmp/pr-this-local.pem --note --stats \
  --ai --ai-provider ollama --ai-model qwen2.5-coder:7b --ai-files 5

# Optional: backfill the last 10 commits locally
npx pr-this-ci backfill --branch main --limit 10 --sign /tmp/pr-this-local.pem

# Verify the local note against the printed public key
npx pr-this-ci verify --commit HEAD --key "ed25519:<paste-public-key-here>"
```

*(With `--ai --ai-provider ollama`, `--ai-model` is required because Ollama has no default model; the URL defaults to `http://localhost:11434`—use `--ai-base-url http://host.docker.internal:11434` if running inside Docker.)*

### 3. Preview the local note in VS Code

Add the temporary public key to `.vscode/settings.json` with `"prThis.ci.fetch": "off"` so the extension reads only your local `refs/notes/pr-this` without fetching from `origin`:

```json
{
  "prThis.ci.publicKeys": [
    "ed25519:<paste-public-key-here>"
  ],
  "prThis.ci.fetch": "off"
}
```

Open `HEAD` in the PR This Change Lens—the LogicDistillery results will load immediately from your local signed note, even for languages turned off in `prThis.logicDistillery.languages`.

### 4. Clean up

Remove the temporary `.vscode/settings.json` entries, then delete the local notes ref and temp files:

```bash
git update-ref -d refs/notes/pr-this
rm -f /tmp/pr-this-local.pem /tmp/bundle.json
```

---

## Container Image

For CI runners without Node.js (or self-hosted boxes), use the container image published alongside each release:

```bash
docker run --rm \
  -v "$PWD:/repo" \
  -v "pr-this-ci-cache:/cache" \
  -e PR_THIS_CI_SIGNING_KEY \
  ghcr.io/moscait/pr-this-ci:v1 \
  run --repo /repo --commit HEAD --push origin
```

LogicDistillery modules are **never bundled** in the npm package or container image; they download once into `PR_THIS_CI_CACHE` and are checked against pinned SHA-256 checksums on every load.

---

## Commands

```bash
pr-this-ci keygen --out FILE                           # generate an ed25519 key pair (mode 0600)
pr-this-ci run --commit REV --push origin              # compute, sign, and push a commit bundle
pr-this-ci run --range BASE..HEAD --push origin        # compute, sign, and push a PR range bundle
pr-this-ci verify --commit REV --key ed25519:...       # verify a commit's note locally (or --fetch origin)
pr-this-ci backfill --branch main --limit 200 --push origin
pr-this-ci prune --push origin [--dry-run]
pr-this-ci watch --watch-config /etc/pr-this-ci/watch.json [--once | --interval 10m]
pr-this-ci settings                                    # print effective layered settings
```

## Scheduled / Mirror Mode (No CI Required)

For a self-hosted box with no CI service—or for a read-only Forgejo pull mirror of an upstream repository—use `pr-this-ci watch`. It maintains bare mirrors (no checkout), fetches new commits on a schedule, signs commit bundles with a local `0600` key file, pushes `refs/notes/pr-this` to each repository's `results` target (default: the repository it mirrors), and prunes expired bundles:

- **Example config:** `ci/self-hosted/watch.example.json`
- **systemd timer:** `ci/self-hosted/pr-this-ci.service` + `ci/self-hosted/pr-this-ci.timer` (runs `--once` every 10 minutes)
- **Docker Compose:** `ci/self-hosted/docker-compose.yml` (runs the polling loop inside `ghcr.io/moscait/pr-this-ci:v1`)

Reviewers keep cloning from upstream (or the mirror) and set `"prThis.ci.results"` in `.vscode/settings.json` to the results repository URL.

## Behind a Proxy or Firewall

`pr-this-ci` downloads each LogicDistillery module it needs once from `github.com` (GitHub release assets, which redirect to `release-assets.githubusercontent.com`) and caches it. If a module can't be downloaded or loaded, `run` exits non-zero and files no bundle, `backfill` and `watch` stop at that commit, and a rerun picks up where it left off. Nothing is filed as "unavailable" for reviewers.

- **Proxy:** Node's `fetch` ignores `HTTPS_PROXY` unless `NODE_USE_ENV_PROXY=1` is set (Node 24 or later). The Action and the container image set it already; set it yourself for `npx pr-this-ci` or a systemd unit. `NO_PROXY` is honored too.
- **TLS-inspecting proxy:** point `NODE_EXTRA_CA_CERTS` at your proxy's CA certificate (PEM).
- **No outbound access at all:** pre-fill the cache (`PR_THIS_CI_CACHE`, or `--cache`) from a machine that has access. Modules are checked against pinned SHA-256 checksums on every load, so copied files are safe to use.

## Key Rotation

Add the new public key to `prThis.ci.publicKeys` alongside the old one, switch `PR_THIS_CI_SIGNING_KEY` to the new private key, and remove the old public key once retention drops or backfill replaces older bundles.

## Separate Results Repository

To keep `refs/notes/pr-this` out of the main repository (or for read-only pull mirrors), pass `--push <results-repo-url>` in CI and set `"prThis.ci.results": "<results-repo-url>"` in `.vscode/settings.json`.

## Opt-In AI Precomputation (Step 6)

By default `pr-this-ci` computes only deterministic LogicDistillery facts and code metrics (no AI key needed). Teams that also want a precomputed overview (and optionally top per-file explanations) signed into the bundle can opt in via `--ai` (or `ai.enabled: true` in `.pr-this-ci.json` / runner config):

```bash
# Cloud provider (API key via PR_THIS_CI_AI_API_KEY)
export PR_THIS_CI_AI_API_KEY="$ANTHROPIC_API_KEY"
pr-this-ci run --commit HEAD --push origin --ai --ai-provider anthropic --ai-model claude-sonnet-5-5 --ai-files 5

# Local Ollama (no API key required; defaults to http://localhost:11434)
pr-this-ci run --commit HEAD --note --ai --ai-provider ollama --ai-model qwen2.5-coder:7b --ai-files 5
```

- Local providers (`ollama`, `lmstudio`) require no `PR_THIS_CI_AI_API_KEY`; specify `--ai-model` (or `PR_THIS_CI_AI_MODEL`) and optionally `--ai-base-url` / `PR_THIS_CI_AI_BASE_URL` (for example `http://host.docker.internal:11434` from a container). Any other server that isn't on the same machine needs `https://`.
- API keys for cloud providers are read strictly from `PR_THIS_CI_AI_API_KEY` (never stored in `.pr-this-ci.json` or passed as a CLI argument), and custom base URLs (`aiBaseUrl` / `--ai-base-url` / `PR_THIS_CI_AI_BASE_URL`) are runner-only so a repository commit can never redirect CI credentials.
- In VS Code, precomputed AI text is labelled with the model and date (`Precomputed in CI by …`), counted as AI in the determinism index, and can always be regenerated locally (or disabled via `"prThis.ci.ai": "off"`).
