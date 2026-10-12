'use strict';

// Release-CI command manifest (Amora 2.0 A2-12.3, docs/release-distribution.md §4/§7).
//
// Single source of truth for the multi-arch build parameters that MUST agree between a future
// release workflow's `docker/build-push-action` step and a future local `docker buildx build`
// fallback script. A later parity checker will read this SAME table (never a second, hand-typed
// list) and fail if either file drifts from it, or if a parameter exists on only one side.
//
// This is a sibling to scripts/local-ci/command-manifest.js, not a merge into it: release
// commands need registry credentials that local CI (`npm run ci:all`) must never require. The
// read-only parity parser itself is a structure-stage check that reads files only and never
// executes credentialed commands.
//
// Each parameter's `workflowLine` is the exact literal text the workflow-build-step extractor
// must find inside a release workflow's build step (GitHub Actions `with:` mapping syntax); its
// `localLine` is the exact literal text the local-script-lines extractor must find inside a
// local fallback script's `docker buildx build` invocation (shell CLI flag syntax). The two
// strings are intentionally NOT required to be textually identical — the point is that the same
// semantic parameter exists, expressed correctly in each syntax.
//
// Policy (docs/release-distribution.md §4): GitHub Artifact Attestations are not available for
// private repositories on the current plan. SBOM and provenance are generated as BuildKit
// evidence only, not used as release gates. No private-attestation dependency.

const {
  DEFAULT_IMAGE_REPOSITORY_SELECTOR,
  OLD_IMAGE_REPOSITORY_SELECTOR,
  GAIA_IMAGE_REPOSITORY_SELECTOR,
  IMAGE_REPOSITORY_SELECTORS,
  DEFAULT_IMAGE_REPOSITORY,
  OLD_IMAGE_REPOSITORY,
  GAIA_IMAGE_REPOSITORY,
  IMAGE_REPOSITORIES,
  resolveImageRepository,
  resolveImageRepositorySelector
} = require('../../lib/image-repository-policy');

// Default image repository path (ghcr.io/mv2sa/terrarium-tracker).
const IMAGE_REPOSITORY = DEFAULT_IMAGE_REPOSITORY;
const PLATFORMS = 'linux/amd64,linux/arm64';

function workflowTagLine(selector) {
  const repository = resolveImageRepository(selector);
  return `tags: ${repository}:\${{ env.RELEASE_VERSION }}`;
}

const BUILD_PARAMETERS = [
  {
    id: 'context',
    description: 'Build the checked-out workspace rather than the action default Git context.',
    workflowLine: 'context: .',
    localLine: '.'
  },
  {
    id: 'target',
    description: 'Build the final non-root release stage explicitly, never relying on the Dockerfile\'s last-stage default.',
    workflowLine: 'target: runtime',
    localLine: '--target "${BUILD_TARGET}"'
  },
  {
    id: 'platforms',
    description: 'Multi-arch build: linux/amd64 + linux/arm64.',
    workflowLine: `platforms: ${PLATFORMS}`,
    localLine: '--platform "${PLATFORMS}"'
  },
  {
    id: 'push',
    description: 'Publish the built manifest list to the registry.',
    workflowLine: 'push: true',
    localLine: '--push'
  },
  {
    id: 'tag',
    description: 'Exact version tag, never `latest` or a mutable alias.',
    workflowLine: `tags: ${IMAGE_REPOSITORY}:\${{ env.RELEASE_VERSION }}`,
    localLine: '--tag "${IMAGE_REF}"'
  },
  {
    id: 'build-arg-revision',
    description: 'Embeds the exact git commit the image was built from.',
    workflowLine: 'IMAGE_REVISION=${{ github.sha }}',
    localLine: '--build-arg "IMAGE_REVISION=${IMAGE_REVISION}"'
  },
  {
    id: 'build-arg-version',
    description: 'Embeds the exact release version the image was built for.',
    workflowLine: 'IMAGE_VERSION=${{ env.RELEASE_VERSION }}',
    localLine: '--build-arg "IMAGE_VERSION=${RELEASE_VERSION}"'
  },
  {
    id: 'build-arg-data-format',
    description: 'Embeds the exact app-data format supported by this release.',
    workflowLine: 'APP_DATA_FORMAT_VERSION=2',
    localLine: '--build-arg "APP_DATA_FORMAT_VERSION=2"'
  },
  {
    id: 'sbom',
    description: 'SPDX SBOM via BuildKit attestation (non-gating evidence, not a release gate).',
    workflowLine: 'sbom: true',
    localLine: '--attest type=sbom'
  },
  {
    id: 'provenance',
    description: 'SLSA provenance via BuildKit attestation (non-gating evidence, not a release gate).',
    workflowLine: 'provenance: mode=max',
    localLine: '--attest type=provenance,mode=max'
  }
];

function buildParameters(selector) {
  if (selector === undefined) {
    return BUILD_PARAMETERS;
  }
  const tagLine = workflowTagLine(selector);
  return BUILD_PARAMETERS.map(param => {
    if (param.id === 'tag') {
      return {
        ...param,
        workflowLine: tagLine
      };
    }
    return param;
  });
}

function workflowLines(selector) {
  return buildParameters(selector).map(param => param.workflowLine);
}

function localLines() {
  return BUILD_PARAMETERS.map(param => param.localLine);
}

function parameterIds() {
  return BUILD_PARAMETERS.map(param => param.id);
}

module.exports = {
  DEFAULT_IMAGE_REPOSITORY_SELECTOR,
  OLD_IMAGE_REPOSITORY_SELECTOR,
  GAIA_IMAGE_REPOSITORY_SELECTOR,
  IMAGE_REPOSITORY_SELECTORS,
  DEFAULT_IMAGE_REPOSITORY,
  OLD_IMAGE_REPOSITORY,
  GAIA_IMAGE_REPOSITORY,
  IMAGE_REPOSITORIES,
  resolveImageRepository,
  resolveImageRepositorySelector,
  IMAGE_REPOSITORY,
  PLATFORMS,
  BUILD_PARAMETERS,
  buildParameters,
  workflowTagLine,
  workflowLines,
  localLines,
  parameterIds
};
