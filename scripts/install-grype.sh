#!/bin/sh
# Installs Grype (Anchore's vulnerability scanner) for the image scans in security.yml and release.yml, on a Linux x64
# runner. Version and SHA-256 are pinned here, so a re-pushed release cannot change what runs; the archive is checked
# before it is unpacked. Dependabot can't update this file: bump it by hand to a release at least 7 days old, taking
# the hash from that release's grype_<version>_checksums.txt.
#
# Not Trivy: its GitHub Actions and releases were hijacked twice in 2026 (GHSA-69fq-xp46-6x23).
#
# Usage: scripts/install-grype.sh <directory to put grype in>
set -eu

VERSION=0.122.1
SHA256=f1ba7e2917ee1395618de20a98da0aa7c0fb1788927797651047c50502a37538

dir=${1:?usage: install-grype.sh <directory>}
archive="grype_${VERSION}_linux_amd64.tar.gz"
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

curl -fsSL --proto '=https' --tlsv1.2 -o "$tmp/$archive" "https://github.com/anchore/grype/releases/download/v${VERSION}/${archive}"
echo "${SHA256}  $tmp/$archive" | sha256sum -c -
mkdir -p "$dir"
tar -xzf "$tmp/$archive" -C "$dir" grype
"$dir/grype" version
