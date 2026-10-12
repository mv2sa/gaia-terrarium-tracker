#!/usr/bin/env bash
set -euo pipefail

if [[ $# -ne 1 ]]; then
  echo "Usage: $0 <reserved-version>" >&2
  exit 1
fi

RELEASE_VERSION="$1"
node -e 'require("./scripts/release-ci/quarantined-releases").assertReleasePublishable(process.argv[1])' "${RELEASE_VERSION}"
RESERVATION_ROOT="$(pwd -P)"
BUILD_CONTEXT=""
SOURCE_MANIFEST=""
cleanup() {
  if [[ -n "${SOURCE_MANIFEST}" ]]; then rm -f "${SOURCE_MANIFEST}"; fi
  cd "${RESERVATION_ROOT}"
  if [[ -n "${BUILD_CONTEXT}" ]]; then node scripts/release-ci/release-source-cli.js --cleanup "${BUILD_CONTEXT}"; fi
}
trap cleanup EXIT
SOURCE_JSON="$(node scripts/release-ci/release-source-cli.js --prepare "${RELEASE_VERSION}")"
BUILD_CONTEXT="$(SOURCE_JSON="${SOURCE_JSON}" node -e 'const value=JSON.parse(process.env.SOURCE_JSON);process.stdout.write(value.worktree)')"
IMAGE_REVISION="$(SOURCE_JSON="${SOURCE_JSON}" node -e 'const value=JSON.parse(process.env.SOURCE_JSON);process.stdout.write(value.revision)')"
SOURCE_MANIFEST="$(mktemp)"
printf '%s\n' "${SOURCE_JSON}" > "${SOURCE_MANIFEST}"
cd "${BUILD_CONTEXT}"
docker buildx build \
  --target runtime \
  --platform linux/amd64,linux/arm64 \
  --push \
  --tag "ghcr.io/mv2sa/terrarium-tracker:${RELEASE_VERSION}" \
  --tag "ghcr.io/mv2sa/gaia-terrarium-tracker:${RELEASE_VERSION}" \
  --build-arg "IMAGE_REVISION=${IMAGE_REVISION}" \
  --build-arg "IMAGE_VERSION=${RELEASE_VERSION}" \
  --build-arg "APP_DATA_FORMAT_VERSION=2" \
  --attest type=sbom \
  --attest type=provenance,mode=max \
  .
cd "${RESERVATION_ROOT}"
INDEX_JSON="$(docker buildx imagetools inspect --format '{{json .Manifest}}' "ghcr.io/mv2sa/gaia-terrarium-tracker:${RELEASE_VERSION}")"
EXPECTED_DIGEST="$(INDEX_JSON="${INDEX_JSON}" node -e 'const value=JSON.parse(process.env.INDEX_JSON);if(!/^sha256:[a-f0-9]{64}$/.test(value.digest))throw new Error("published index digest is invalid");process.stdout.write(value.digest)')"
node scripts/release-ci/verify-dual-image.js \
  --version "${RELEASE_VERSION}" \
  --expected-digest "${EXPECTED_DIGEST}"
node scripts/release-ci/verify-published-metadata.js \
  --version "${RELEASE_VERSION}" \
  --revision "${IMAGE_REVISION}"
