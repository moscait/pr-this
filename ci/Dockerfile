# Minimal container image for pr-this-ci (Node 24 + git, zero bundled LogicDistillery modules).
# Build from the repository root after `npm run package:ci`:
#   docker build -f ci/Dockerfile -t pr-this-ci .
#
# LogicDistillery modules are never bundled: they download once into /cache (mount a volume or CI cache there)
# and are verified against pinned SHA-256 checksums on every load.

FROM node:24-alpine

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
