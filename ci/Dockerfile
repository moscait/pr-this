# Minimal container image for pr-this-ci (Node 26 LTS + git, zero bundled LogicDistillery modules).
# Build from the repository root after `npm run package:ci`:
#   docker build -f ci/Dockerfile -t pr-this-ci .
#
# LogicDistillery modules are never bundled: they download once into /cache (mount a volume or CI cache there)
# and are verified against pinned SHA-256 checksums on every load.

# An LTS line only: odd-numbered Node releases are supported for months, not years. Pinned by digest (the multi-platform
# index) so a re-pushed tag cannot change what is built; Dependabot keeps the digest current within the line, and moving
# to the next LTS is done by hand (see .github/dependabot.yml).
FROM node:26-alpine@sha256:5f34ae846dc28d3666d2929d94301a3cf79ca946c36f467525ee869dfb171e33

# apk upgrade: Alpine fixes (busybox, libcurl, …) published after the base digest are picked up at build time, so a
# release's image is current even between Dependabot's digest updates.
# pr-this-ci needs only node and git. The base image's package managers (npm and, where present, corepack and yarn)
# are removed: nothing here runs them, and their bundled dependencies (tar, glob, minimatch) carry CVEs of their own.
RUN apk upgrade --no-cache \
  && apk add --no-cache git ca-certificates \
  && rm -rf /usr/local/lib/node_modules /usr/local/bin/npm /usr/local/bin/npx /usr/local/bin/corepack \
    /usr/local/bin/yarn /usr/local/bin/yarnpkg /opt/yarn-*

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
