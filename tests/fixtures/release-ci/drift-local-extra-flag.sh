#!/usr/bin/env bash
# Fixture: local script with an extra --no-cache flag not in the manifest (drift).
# This is a committed test fixture for parity rejection tests.

set -euo pipefail

docker buildx build \
  --target "${BUILD_TARGET}" \
  --platform "${PLATFORMS}" \
  --push \
  --tag "${IMAGE_REF}" \
  --build-arg "IMAGE_REVISION=${IMAGE_REVISION}" \
  --build-arg "IMAGE_VERSION=${RELEASE_VERSION}" \
  --build-arg "APP_DATA_FORMAT_VERSION=2" \
  --attest type=sbom \
  --attest type=provenance,mode=max \
  --no-cache \
  .
