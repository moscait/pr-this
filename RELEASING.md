# Releasing PR This

Pushing a tag `vX.Y.Z` runs [.github/workflows/release.yml](.github/workflows/release.yml) in four jobs:

- **build** (read-only): checks that the tag matches `package.json` and has a `CHANGELOG.md` section, then type-checks, lints, tests, packages the `.vsix`, and stages & packs `pr-this-ci` (`dist-ci/` and `pr-this-ci-X.Y.Z.tgz`). Hands both artifacts to the publish jobs for one day.
- **publish**: publishes the `.vsix` to the VS Code Marketplace (OIDC Trusted Publishing), and attaches both the `.vsix` and `pr-this-ci-*.tgz` to the GitHub release. It does not move the floating major tag (e.g. `v1`): see step 8.
- **publish-npm**: stages `pr-this-ci` on npm via `npm stage publish --provenance` using npm Trusted Publishing (OIDC, no stored token), deferring final publish to maintainer 2FA approval (`npm stage approve`). Runs in parallel so Marketplace and GitHub Releases succeed independently.
- **publish-container**: builds `ghcr.io/moscait/pr-this-ci` from the staged `dist-ci/` artifact and `ci/Dockerfile`, scans it with Grype ([scripts/install-grype.sh](scripts/install-grype.sh)), then pushes it (`X.Y.Z`, `vX.Y`, `vX`, `latest`) and attests it. A known high or critical CVE that has a fix stops the job before anything is pushed.

## How publishing is authorized

- **VS Code Marketplace:** uses **Marketplace Trusted Publishing** (OIDC, no stored token). The policy lives at <https://marketplace.visualstudio.com/manage> → publisher **`moscait`** → **Trusted Publishing**, naming owner `moscait`, repository `pr-this`, workflow `release.yml`, and no environment.
- **npm (`pr-this-ci`):** uses **npm Trusted Publishing** (OIDC, `id-token: write`, no stored token) with **staged publishing** required (leaving direct bypass unchecked on npmjs.com). The policy lives at <https://www.npmjs.com/package/pr-this-ci/access> → **Trusted Publisher** → **GitHub Actions**, naming organization/user `moscait`, repository `pr-this`, workflow filename `release.yml`, and no environment. The `publish-npm` job omits `registry-url` and `NODE_AUTH_TOKEN` so npm 11.15+ authenticates natively via OIDC and runs `npm stage publish`. (For a brand-new npm package name, publish once manually via `npm run package:ci && npm publish ./dist-ci --access public` first so the package exists on npmjs.com before configuring Trusted Publishing.)
- **GHCR (`ghcr.io/moscait/pr-this-ci`):** uses the workflow's built-in `GITHUB_TOKEN` with `packages: write`.

## Each release

1. Make sure `main` is green in CI.
2. Pick the version (`patch` for fixes, `minor` for features) and update the files:
   ```bash
   npm version 0.3.0 --no-git-tag-version   # updates package.json and package-lock.json
   ```
3. In `CHANGELOG.md`, rename `## [Unreleased]` to `## [0.3.0] - YYYY-MM-DD` and, at the bottom, replace its `[Unreleased]` compare link with `[0.3.0]: …/compare/vPREVIOUS...v0.3.0`. Don't add a new empty `## [Unreleased]`: the file ships in the `.vsix`, and the Marketplace and VS Code Changelog tab would show an empty section linking to unreleased commits. The first change after the release adds `## [Unreleased]` and its `[Unreleased]: …/compare/v0.3.0...HEAD` link back.
4. Commit and merge as usual (`chore(release): v0.3.0`).
5. Tag the merged commit on `main` and push the tag:
   ```bash
   git checkout main && git pull
   git tag v0.3.0
   git push origin v0.3.0
   ```
6. Watch the **Release** workflow. The new version appears on the Marketplace within a few minutes of the publish step, after Microsoft's automated scan.
7. Approve the staged `pr-this-ci` npm release with 2FA (on npmjs.com or via `npm stage list pr-this-ci` and `npm stage approve <stage-id>`).
8. Move the floating Action tag: run the **Promote Action tag** workflow ([promote-action-tag.yml](.github/workflows/promote-action-tag.yml)) from the Actions tab with the release tag (`v0.3.0`). It refuses until `pr-this-ci` 0.3.0 is live on npm. The action runs the `pr-this-ci` version released with it, so moving `v1` before the approval would break every workflow that uses `moscait/pr-this/ci@v1` until then. Prereleases don't move it.

## If something goes wrong

- **Tag does not match `package.json`:** delete the tag (`git push origin :refs/tags/v0.3.0 && git tag -d v0.3.0`), fix the version, and tag again.
- **Publish refused (401/403):** check the Trusted Publishing policy matches the owner, repository and workflow file exactly (and the environment, if any), then re-run the workflow. A version can only be published once, so if the Marketplace already has it, bump to the next patch version instead.
- **Publish failed but the GitHub release step never ran:** fix the cause and re-run the failed job; the tag stays as it is.
- **Image scan failed (publish-container):** nothing was pushed, and the Marketplace, GitHub release and npm jobs are unaffected. The job log lists each CVE and the version that fixes it. Usually the fix is a newer base image: update the `FROM` digest in `ci/Dockerfile` (or merge Dependabot's docker PR), release the next patch version, and the image goes out with it. Re-running the job alone can also pass once Alpine has published a fixed package, since the image runs `apk upgrade` when it is built.
- **Last resort:** check out the tag, build the `.vsix` locally (`npm ci && npx vsce package`), and upload it by hand on the publisher management page.
- **Pulling a bad version:** publish a fixed patch release. `npx vsce unpublish` removes the whole extension, not one version, so avoid it.
