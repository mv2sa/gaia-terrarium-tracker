#!/usr/bin/env bash
# Fixture: local script with docker buildx build but no closing `.` context (malformed).
# This is a committed test fixture for parity rejection tests.

set -euo pipefail

docker buildx build \
  --target "${BUILD_TARGET}" \
  --platform "${PLATFORMS}" \
  --push
