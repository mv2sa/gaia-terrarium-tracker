'use strict';

const { parseStrictJson, validateImageIndex } = require('../release-ci/verify-dual-image');
const { verifyImageMetadata } = require('../release-ci/release-source');
const { fail, hash, imageReference } = require('./deploy-policy');
const { attachFailureDiagnostic, createFailureDiagnostic, observedFailureStatus } = require('./failure-diagnostic');

function metadata(image) {
  const env = Object.fromEntries((image.Config?.Env || []).map(item => item.split(/=(.*)/s).slice(0, 2)));
  return { version: image.Config?.Labels?.['org.opencontainers.image.version'],
    revision: image.Config?.Labels?.['org.opencontainers.image.revision'], appDataFormatVersion: Number(env.APP_DATA_FORMAT_VERSION) };
}
function descriptorFields(value) {
  if (!value || typeof value !== 'object') fail('DEPLOY_RUNTIME_IDENTITY');
  for (const [lower, upper] of [['digest', 'Digest'], ['mediaType', 'MediaType']]) {
    if (Object.hasOwn(value, lower) && Object.hasOwn(value, upper) && value[lower] !== value[upper]) fail('DEPLOY_RUNTIME_IDENTITY');
  }
  const digest = value.digest ?? value.Digest, mediaType = value.mediaType ?? value.MediaType;
  if (typeof digest !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(digest) || typeof mediaType !== 'string') fail('DEPLOY_RUNTIME_IDENTITY');
  return { digest, mediaType };
}
function descriptor(value, expected) {
  const fields = descriptorFields(value);
  if (fields.digest !== expected.child || !['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json'].includes(fields.mediaType)) fail('DEPLOY_RUNTIME_IDENTITY');
}
function localIdentity(local, expected) {
  const value = local.Descriptor;
  const fields = value ? descriptorFields(value) : null;
  if (fields) {
    if (['application/vnd.oci.image.index.v1+json', 'application/vnd.docker.distribution.manifest.list.v2+json'].includes(fields.mediaType)) {
      if (fields.digest !== expected.index) fail('DEPLOY_RUNTIME_IDENTITY');
    } else descriptor(value, expected);
  }
  if (local.ImageManifestDescriptor) descriptor(local.ImageManifestDescriptor, expected);
  if (local.Id === expected.config) return;
  if (local.Id !== expected.index || (!fields && !local.ImageManifestDescriptor)) fail('DEPLOY_IMAGE');
}
function runtimeIdentity(container, local, expected) {
  localIdentity(local, expected);
  if (container.Config?.Image !== expected.ref || container.State?.Running !== true || container.State?.Health?.Status !== 'healthy') fail('DEPLOY_RUNTIME_IDENTITY');
  if (container.ImageManifestDescriptor) descriptor(container.ImageManifestDescriptor, expected);
  if (container.Image !== expected.config) {
    // Some containerd stores expose the index as Image. Accept it only alongside
    // an independently checked selected manifest descriptor, never as a config digest.
    if (container.Image !== expected.index || local.Id !== expected.index || !container.ImageManifestDescriptor) fail('DEPLOY_RUNTIME_IDENTITY');
    localIdentity(local, expected);
  }
  return true;
}
function createImages(docker, failureContext = {}) {
  const runId = failureContext?.runId;
  async function inspect(spec) {
    imageReference(spec.ref);
    const index = spec.ref.split('@')[1];
    const raw = await docker(['buildx', 'imagetools', 'inspect', '--raw', spec.ref]);
    if (`sha256:${hash(raw)}` !== index) fail('DEPLOY_IMAGE');
    const details = validateImageIndex(parseStrictJson(raw), 'deployment');
    const child = spec.platform === 'linux/amd64' ? details.amd64Digest : details.arm64Digest;
    const ref = `${spec.ref.split('@')[0]}@${child}`;
    const manifestRaw = await docker(['buildx', 'imagetools', 'inspect', '--raw', ref]);
    if (`sha256:${hash(manifestRaw)}` !== child) fail('DEPLOY_IMAGE');
    const manifest = parseStrictJson(manifestRaw);
    if (manifest.schemaVersion !== 2 || !['application/vnd.oci.image.manifest.v1+json', 'application/vnd.docker.distribution.manifest.v2+json'].includes(manifest.mediaType) ||
        !/^sha256:[a-f0-9]{64}$/.test(manifest.config?.digest)) fail('DEPLOY_IMAGE');
    let cause = 'unknown';
    let local, found, identity;
    try {
      const inspected = JSON.parse(await docker(['image', 'inspect', spec.ref]));
      if (Array.isArray(inspected) && inspected.length === 0) {
        cause = 'local-image-missing';
        fail('DEPLOY_IMAGE');
      }
      if (!Array.isArray(inspected) || !inspected[0]) {
        cause = 'local-image-identity-invalid';
        fail('DEPLOY_IMAGE');
      }
      cause = 'local-image-identity-invalid';
      local = inspected[0];
      const [os, architecture] = spec.platform.split('/');
      if (local.Os !== os || local.Architecture !== architecture || !(local.RepoDigests || []).includes(spec.ref)) fail('DEPLOY_IMAGE');
      found = metadata(local);
      verifyImageMetadata({ metadata: found, version: spec.version || found.version, revision: spec.revision || found.revision });
      if (!/^\d+\.\d+\.\d+(?:-[A-Za-z0-9.-]+)?$/.test(found.version) || !/^[a-f0-9]{40}$/.test(found.revision)) fail('DEPLOY_IMAGE');
      identity = { ref: spec.ref, platform: spec.platform, index, child, config: manifest.config.digest,
        version: found.version, revision: found.revision, dataFormat: found.appDataFormatVersion };
      localIdentity(local, identity);
    } catch (error) {
      const status = observedFailureStatus(error);
      const diagnostic = createFailureDiagnostic({
        domain: 'image-deployment',
        stage: 'local-image-inspection',
        cause,
        runId,
        outcome: status.outcome,
        exitCode: status.exitCode,
        signal: status.signal,
        cleanupCertain: false
      }, { expectedDomain: 'image-deployment', expectedStage: 'local-image-inspection', expectedRunId: runId });
      if (diagnostic) attachFailureDiagnostic(error, diagnostic, {
        expectedDomain: 'image-deployment',
        expectedStage: 'local-image-inspection',
        expectedRunId: runId
      });
      throw error;
    }
    return identity;
  }
  return { inspect };
}

module.exports = { createImages, runtimeIdentity, descriptorFields };
