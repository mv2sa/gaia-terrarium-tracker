#!/usr/bin/env bash
# Fixture: dry-run local script with forbidden --load flag.
# This is a committed test fixture, not a real script.

set -euo pipefail

RELEASE_VERSION="$1"
IMAGE_REVISION="$(git rev-parse HEAD)"

node -e "
  const { isVersionReserved } = require('./lib/services/release-ledger');
"

DRY_RUN_OUTPUT="$(mktemp -d)"
trap 'rm -rf "${DRY_RUN_OUTPUT}"' EXIT

docker buildx build \
  --target "runtime" \
  --platform "linux/amd64,linux/arm64" \
  --output "type=oci,dest=${DRY_RUN_OUTPUT}/image.tar" \
  --load \
  --tag "ghcr.io/mv2sa/terrarium-tracker:${RELEASE_VERSION}" \
  --build-arg "IMAGE_REVISION=${IMAGE_REVISION}" \
  --build-arg "IMAGE_VERSION=${RELEASE_VERSION}" \
  --build-arg "APP_DATA_FORMAT_VERSION=2" \
  --attest type=sbom \
  --attest type=provenance,mode=max \
  .
