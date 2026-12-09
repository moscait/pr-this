# Minimal container image for pr-this-ci (Node 26 LTS + git, zero bundled LogicDistillery modules).
# Build from the repository root after `npm run package:ci`:
#   docker build -f ci/Dockerfile -t pr-this-ci .
#
# LogicDistillery modules are never bundled: they download once into /cache (mount a volume or CI cache there)
# and are verified against pinned SHA-256 checksums on every load.

# An LTS line only: odd-numbered Node releases are supported for months, not years. Pinned by digest (the multi-platform
# index) so a re-pushed tag cannot change what is built; Dependabot keeps the digest current within the line, and moving
# to the next LTS is done by hand (see .github/dependabot.yml).
FROM node:26-alpine@sha256:454d0b047f8c94058fee4e5c4c05c6ff84eb61989321c334cbb6f343f295a9eb

RUN apk add --no-cache git ca-certificates

WORKDIR /opt/pr-this-ci
COPY dist-ci/cli.js dist-ci/logicWorker.js dist-ci/package.json dist-ci/LICENSE ./
RUN chmod 0755 /opt/pr-this-ci/cli.js \
  && ln -s /opt/pr-this-ci/cli.js /usr/local/bin/pr-this-ci \
  && mkdir -p /cache \
  && chown node:node /cache

USER node
ENV PR_THIS_CI_CACHE=/cache \
    NODE_USE_ENV_PROXY=1

ENTRYPOINT ["pr-this-ci"]
