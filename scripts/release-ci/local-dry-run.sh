#!/usr/bin/env bash
# Local fallback: non-publishing multi-architecture release dry run (A2-12.3c).
#
# Mirrors .github/workflows/release-dry-run.yml without requiring GitHub Actions.
# Uses a disposable OCI output directory; never pushes, tags, signs, or mutates the ledger.
# Validates the version reservation in release-ledger.jsonl before building.
# Default repository: ghcr.io/mv2sa/terrarium-tracker (selector: old).
#
# Usage:
#   ./scripts/release-ci/local-dry-run.sh <version> [repository]
#
# Requirements: docker with buildx, node, qemu-user-static (for cross-platform).

set -euo pipefail

if [[ $# -lt 1 || $# -gt 2 ]]; then
  echo "Usage: $0 <version> [repository]" >&2
  exit 1
fi

RELEASE_VERSION="$1"
REPOSITORY_SELECTOR="${2:-old}"
BUILD_TARGET="runtime"
PLATFORMS="linux/amd64,linux/arm64"
RESERVATION_ROOT="$(pwd -P)"

# Resolve image repository selector via shared policy (read-only, fail closed)
IMAGE_REPOSITORY="$(REPOSITORY_SELECTOR="${REPOSITORY_SELECTOR}" node -e "
  const { resolveImageRepository } = require('./lib/image-repository-policy');
  try {
    console.log(resolveImageRepository(process.env.REPOSITORY_SELECTOR));
  } catch (err) {
    console.error('FAIL: ' + err.message);
    process.exit(1);
  }
")"
IMAGE_REF="${IMAGE_REPOSITORY}:${RELEASE_VERSION}"

# Bind the authoritative committed ledger to a clean detached source worktree.
SOURCE_JSON="$(node scripts/release-ci/release-source-cli.js --prepare "${RELEASE_VERSION}")"
BUILD_CONTEXT="$(SOURCE_JSON="${SOURCE_JSON}" node -e 'const value=JSON.parse(process.env.SOURCE_JSON); process.stdout.write(value.worktree)')"
IMAGE_REVISION="$(SOURCE_JSON="${SOURCE_JSON}" node -e 'const value=JSON.parse(process.env.SOURCE_JSON); process.stdout.write(value.revision)')"
echo "OK: release source matches the committed ${RELEASE_VERSION} reservation."

# Disposable OCI output — cleaned on success or failure
DRY_RUN_OUTPUT="$(mktemp -d)"
trap 'rm -rf "${DRY_RUN_OUTPUT}"; cd "${RESERVATION_ROOT}"; node scripts/release-ci/release-source-cli.js --cleanup "${BUILD_CONTEXT}"' EXIT

cd "${BUILD_CONTEXT}"

docker buildx build \
  --target "${BUILD_TARGET}" \
  --platform "${PLATFORMS}" \
  --output "type=oci,dest=${DRY_RUN_OUTPUT}/image.tar" \
  --tag "${IMAGE_REF}" \
  --build-arg "IMAGE_REVISION=${IMAGE_REVISION}" \
  --build-arg "IMAGE_VERSION=${RELEASE_VERSION}" \
  --build-arg "APP_DATA_FORMAT_VERSION=2" \
  --attest type=sbom \
  --attest type=provenance,mode=max \
  .

cd "${RESERVATION_ROOT}"
node scripts/release-ci/verify-oci-archive-metadata.js --archive "${DRY_RUN_OUTPUT}/image.tar" --version "${RELEASE_VERSION}" --revision "${IMAGE_REVISION}"

echo "Dry-run build succeeded; disposable output cleaned on exit."
