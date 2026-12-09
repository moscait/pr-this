# Minimal container image for pr-this-ci (Node 24 + git, zero bundled LogicDistillery modules).
# Build from the repository root after `npm run package:ci`:
#   docker build -f ci/Dockerfile -t pr-this-ci .
#
# LogicDistillery modules are never bundled: they download once into /cache (mount a volume or CI cache there)
# and are verified against pinned SHA-256 checksums on every load.

# Pinned by digest (the multi-platform index) so a re-pushed tag cannot change what is built; Dependabot keeps it current.
FROM node:25-alpine@sha256:bdf2cca6fe3dabd014ea60163eca3f0f7015fbd5c7ee1b0e9ccb4ced6eb02ef4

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
