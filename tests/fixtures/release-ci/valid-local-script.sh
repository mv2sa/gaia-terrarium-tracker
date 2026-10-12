#!/usr/bin/env bash
# Fixture: minimal valid local build script with docker buildx build invocation.
# This is a committed test fixture, not a real script.
# It contains exactly the manifest-expected flag lines in the canonical layout.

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
  .
