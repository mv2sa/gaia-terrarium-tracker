'use strict';

const crypto = require('crypto');
const path = require('path');
const {
  parse,
  verify,
  main,
  ALLOWED_INDEX_MEDIA_TYPES,
  ALLOWED_RUNNABLE_MEDIA_TYPES,
  ALLOWED_ATTESTATION_MEDIA_TYPES,
  checkDuplicateJsonKeys,
  parseStrictJson
} = require('../scripts/release-ci/verify-oci-archive-metadata');

function sha256(data) {
  const buf = Buffer.isBuffer(data) ? data : Buffer.from(data, 'utf8');
  return 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex');
}

function createMockArchive({
  version = '2.1.23',
  revision = 'a'.repeat(40),
  appDataFormatVersion = 2,
  wrapped = true,
  includeAttestations = true,
  rootPrefix = '/tmp/oci-layout-test',
  mutateIndex = null,
  mutateChildIndex = null,
  mutateAmd64Manifest = null,
  mutateArm64Manifest = null,
  mutateAmd64Config = null,
  mutateArm64Config = null,
  mutateBlobs = null
} = {}) {
  const blobs = new Map();

  // 1. Configs
  let amd64ConfigObj = {
    architecture: 'amd64',
    os: 'linux',
    config: {
      Labels: {
        'org.opencontainers.image.version': version,
        'org.opencontainers.image.revision': revision
      },
      Env: [`APP_DATA_FORMAT_VERSION=${appDataFormatVersion}`]
    }
  };
  if (mutateAmd64Config) amd64ConfigObj = mutateAmd64Config(amd64ConfigObj);
  const amd64ConfigBytes = Buffer.from(JSON.stringify(amd64ConfigObj), 'utf8');
  const amd64ConfigDigest = sha256(amd64ConfigBytes);
  blobs.set(amd64ConfigDigest, amd64ConfigBytes);

  let arm64ConfigObj = {
    architecture: 'arm64',
    os: 'linux',
    config: {
      Labels: {
        'org.opencontainers.image.version': version,
        'org.opencontainers.image.revision': revision
      },
      Env: [`APP_DATA_FORMAT_VERSION=${appDataFormatVersion}`]
    }
  };
  if (mutateArm64Config) arm64ConfigObj = mutateArm64Config(arm64ConfigObj);
  const arm64ConfigBytes = Buffer.from(JSON.stringify(arm64ConfigObj), 'utf8');
  const arm64ConfigDigest = sha256(arm64ConfigBytes);
  blobs.set(arm64ConfigDigest, arm64ConfigBytes);

  // 2. Manifests
  let amd64ManifestObj = {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: {
      mediaType: 'application/vnd.oci.image.config.v1+json',
      digest: amd64ConfigDigest,
      size: amd64ConfigBytes.length
    },
    layers: []
  };
  if (mutateAmd64Manifest) amd64ManifestObj = mutateAmd64Manifest(amd64ManifestObj);
  const amd64ManifestBytes = Buffer.from(JSON.stringify(amd64ManifestObj), 'utf8');
  const amd64ManifestDigest = sha256(amd64ManifestBytes);
  blobs.set(amd64ManifestDigest, amd64ManifestBytes);

  let arm64ManifestObj = {
    schemaVersion: 2,
    mediaType: 'application/vnd.oci.image.manifest.v1+json',
    config: {
      mediaType: 'application/vnd.oci.image.config.v1+json',
      digest: arm64ConfigDigest,
      size: arm64ConfigBytes.length
    },
    layers: []
  };
  if (mutateArm64Manifest) arm64ManifestObj = mutateArm64Manifest(arm64ManifestObj);
  const arm64ManifestBytes = Buffer.from(JSON.stringify(arm64ManifestObj), 'utf8');
  const arm64ManifestDigest = sha256(arm64ManifestBytes);
  blobs.set(arm64ManifestDigest, arm64ManifestBytes);

  // 3. Child Manifest Descriptors
  const childManifestDescriptors = [
    {
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      digest: amd64ManifestDigest,
      size: amd64ManifestBytes.length,
      platform: { os: 'linux', architecture: 'amd64' }
    },
    {
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      digest: arm64ManifestDigest,
      size: arm64ManifestBytes.length,
      platform: { os: 'linux', architecture: 'arm64' }
    }
  ];

  // 4. Attestations
  if (includeAttestations) {
    const sbomBytes = Buffer.from(JSON.stringify({ schemaVersion: 2, layers: [] }), 'utf8');
    const sbomDigest = sha256(sbomBytes);
    blobs.set(sbomDigest, sbomBytes);
    childManifestDescriptors.push({
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      digest: sbomDigest,
      size: sbomBytes.length,
      platform: { os: 'unknown', architecture: 'unknown' },
      annotations: {
        'vnd.docker.reference.digest': amd64ManifestDigest,
        'vnd.docker.reference.type': 'attestation-manifest'
      }
    });

    const provBytes = Buffer.from(JSON.stringify({ schemaVersion: 2, layers: [] }), 'utf8');
    const provDigest = sha256(provBytes);
    blobs.set(provDigest, provBytes);
    childManifestDescriptors.push({
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      digest: provDigest,
      size: provBytes.length,
      platform: { os: 'unknown', architecture: 'unknown' },
      annotations: {
        'vnd.docker.reference.digest': arm64ManifestDigest,
        'vnd.docker.reference.type': 'attestation-manifest'
      }
    });
  }

  // 5. Index
  let rootIndexObj;
  if (wrapped) {
    let childIndexObj = {
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: childManifestDescriptors
    };
    if (mutateChildIndex) childIndexObj = mutateChildIndex(childIndexObj);
    const childIndexBytes = Buffer.from(JSON.stringify(childIndexObj), 'utf8');
    const childIndexDigest = sha256(childIndexBytes);
    blobs.set(childIndexDigest, childIndexBytes);

    rootIndexObj = {
      schemaVersion: 2,
      manifests: [
        {
          mediaType: 'application/vnd.oci.image.index.v1+json',
          digest: childIndexDigest,
          size: childIndexBytes.length
        }
      ]
    };
  } else {
    rootIndexObj = {
      schemaVersion: 2,
      manifests: childManifestDescriptors
    };
  }

  if (mutateIndex) rootIndexObj = mutateIndex(rootIndexObj);

  if (mutateBlobs) mutateBlobs(blobs);

  const files = new Map();
  files.set(path.join(rootPrefix, 'index.json'), Buffer.from(JSON.stringify(rootIndexObj), 'utf8'));
  for (const [digest, bytes] of blobs.entries()) {
    const hex = digest.slice(7);
    files.set(path.join(rootPrefix, 'blobs', 'sha256', hex), bytes);
  }

  const calls = [];
  const exec = (command, args) => {
    calls.push([command, args]);
    return '';
  };

  const rmSync = jest.fn();
  const fsImpl = {
    mkdtempSync: () => rootPrefix,
    readFileSync: filePath => {
      const file = files.get(filePath);
      if (!file) throw new Error(`ENOENT: no such file or directory, open '${filePath}'`);
      return file;
    },
    rmSync
  };

  return {
    exec,
    fsImpl,
    calls,
    rmSync,
    files,
    blobs,
    version,
    revision,
    archive: '/tmp/test-image.tar'
  };
}

describe('OCI archive metadata verifier', () => {
  test('validates wrapped BuildKit OCI layout with attestations without calling docker imagetools', () => {
    const env = createMockArchive();
    expect(verify({ archive: env.archive, version: env.version, revision: env.revision, exec: env.exec, fsImpl: env.fsImpl })).toBe(true);
    expect(env.calls).toHaveLength(1);
    expect(env.calls[0][0]).toBe('tar');
    expect(env.rmSync).toHaveBeenCalledWith('/tmp/oci-layout-test', { recursive: true, force: true });
  });

  test('validates direct-root OCI layout compatibility', () => {
    const env = createMockArchive({ wrapped: false });
    expect(verify({ archive: env.archive, version: env.version, revision: env.revision, exec: env.exec, fsImpl: env.fsImpl })).toBe(true);
    expect(env.rmSync).toHaveBeenCalledWith('/tmp/oci-layout-test', { recursive: true, force: true });
  });

  test('CLI parse and main succeed on valid arguments', () => {
    const parsed = parse(['--archive', '/tmp/image.tar', '--version', '2.1.23', '--revision', 'a'.repeat(40)]);
    expect(parsed).toEqual({
      archive: '/tmp/image.tar',
      version: '2.1.23',
      revision: 'a'.repeat(40)
    });

    const stdout = { write: jest.fn() };
    const stderr = { write: jest.fn() };
    const mockVerify = jest.fn(() => true);
    const status = main(
      ['--archive', '/tmp/image.tar', '--version', '2.1.23', '--revision', 'a'.repeat(40)],
      { stdout, stderr },
      mockVerify
    );
    expect(status).toBe(0);
    expect(mockVerify).toHaveBeenCalledWith(parsed);
    expect(stdout.write).toHaveBeenCalledWith('OCI archive metadata verified.\n');

    const failStatus = main([], { stdout, stderr });
    expect(failStatus).toBe(1);
    expect(stderr.write).toHaveBeenCalledWith(expect.stringContaining('OCI archive metadata verification failed'));
  });

  test('CLI parse throws usage error on invalid flags or arguments', () => {
    expect(() => parse([])).toThrow('Usage: --archive <tar> --version <semver> --revision <sha>.');
    expect(() => parse(['--archive', 'a', '--version', '2.1.23'])).toThrow('Usage');
    expect(() => parse(['--archive', 'a', '--version', '2.1.23', '--revision', 'a'.repeat(40), '--extra'])).toThrow('Usage');
    expect(() => parse(['--archive', 'a', '--archive', 'b', '--version', '2.1.23', '--revision', 'a'.repeat(40)])).toThrow('Usage');
    expect(() => parse(['--unknown'])).toThrow('Usage');
  });

  test('fails closed when root index.json is missing or unreadable', () => {
    const env = createMockArchive();
    env.files.delete('/tmp/oci-layout-test/index.json');
    expect(() => verify({ archive: env.archive, version: env.version, revision: env.revision, exec: env.exec, fsImpl: env.fsImpl }))
      .toThrow('Unable to read OCI archive index.json');
    expect(env.rmSync).toHaveBeenCalled();
  });

  test('fails closed when root index.json contains duplicate keys', () => {
    const env = createMockArchive();
    env.files.set('/tmp/oci-layout-test/index.json', Buffer.from('{"schemaVersion":2,"schemaVersion":2,"manifests":[]}', 'utf8'));
    expect(() => verify({ archive: env.archive, version: env.version, revision: env.revision, exec: env.exec, fsImpl: env.fsImpl }))
      .toThrow('Duplicate JSON key');
    expect(env.rmSync).toHaveBeenCalled();
  });

  test('fails closed when root index.json is not an object or manifests is empty', () => {
    const env1 = createMockArchive({ mutateIndex: () => [] });
    expect(() => verify({ archive: env1.archive, version: env1.version, revision: env1.revision, exec: env1.exec, fsImpl: env1.fsImpl }))
      .toThrow('root must be an object');

    const env2 = createMockArchive({ mutateIndex: idx => ({ ...idx, manifests: [] }) });
    expect(() => verify({ archive: env2.archive, version: env2.version, revision: env2.revision, exec: env2.exec, fsImpl: env2.fsImpl }))
      .toThrow('manifests must be a non-empty array');
  });

  test('fails closed on ambiguous root index descriptors', () => {
    const env = createMockArchive({
      mutateIndex: idx => {
        const desc = idx.manifests[0];
        return {
          ...idx,
          manifests: [desc, desc]
        };
      }
    });
    expect(() => verify({ archive: env.archive, version: env.version, revision: env.revision, exec: env.exec, fsImpl: env.fsImpl }))
      .toThrow('Ambiguous root index descriptors');
  });

  test('fails closed on root index descriptor digest mismatch or size mismatch', () => {
    const env1 = createMockArchive({
      mutateIndex: idx => ({
        ...idx,
        manifests: [{ ...idx.manifests[0], digest: 'sha256:' + 'b'.repeat(64) }]
      })
    });
    expect(() => verify({ archive: env1.archive, version: env1.version, revision: env1.revision, exec: env1.exec, fsImpl: env1.fsImpl }))
      .toThrow('Missing OCI descriptor blob');

    const env2 = createMockArchive({
      mutateIndex: idx => ({
        ...idx,
        manifests: [{ ...idx.manifests[0], size: idx.manifests[0].size + 1 }]
      })
    });
    expect(() => verify({ archive: env2.archive, version: env2.version, revision: env2.revision, exec: env2.exec, fsImpl: env2.fsImpl }))
      .toThrow('OCI descriptor blob size mismatch');
  });

  test('fails closed on child image index schemaVersion or mediaType mismatch', () => {
    const env1 = createMockArchive({ mutateChildIndex: idx => ({ ...idx, schemaVersion: 1 }) });
    expect(() => verify({ archive: env1.archive, version: env1.version, revision: env1.revision, exec: env1.exec, fsImpl: env1.fsImpl }))
      .toThrow('Invalid child image index schemaVersion');

    const env2 = createMockArchive({ mutateChildIndex: idx => ({ ...idx, mediaType: 'application/unknown' }) });
    expect(() => verify({ archive: env2.archive, version: env2.version, revision: env2.revision, exec: env2.exec, fsImpl: env2.fsImpl }))
      .toThrow('Unsupported child image index mediaType');
  });

  test('fails closed on missing or duplicate runnable platforms', () => {
    const envMissingAmd64 = createMockArchive({
      mutateChildIndex: idx => ({
        ...idx,
        manifests: idx.manifests.filter(m => m.platform?.architecture !== 'amd64')
      })
    });
    expect(() => verify({ archive: envMissingAmd64.archive, version: envMissingAmd64.version, revision: envMissingAmd64.revision, exec: envMissingAmd64.exec, fsImpl: envMissingAmd64.fsImpl }))
      .toThrow('Image index is missing required runnable platform: linux/amd64.');

    const envMissingArm64 = createMockArchive({
      mutateChildIndex: idx => ({
        ...idx,
        manifests: idx.manifests.filter(m => m.platform?.architecture !== 'arm64')
      })
    });
    expect(() => verify({ archive: envMissingArm64.archive, version: envMissingArm64.version, revision: envMissingArm64.revision, exec: envMissingArm64.exec, fsImpl: envMissingArm64.fsImpl }))
      .toThrow('Image index is missing required runnable platform: linux/arm64.');

    const envDuplicate = createMockArchive({
      mutateChildIndex: idx => {
        const amd64 = idx.manifests.find(m => m.platform?.architecture === 'amd64');
        return {
          ...idx,
          manifests: [...idx.manifests, amd64]
        };
      }
    });
    expect(() => verify({ archive: envDuplicate.archive, version: envDuplicate.version, revision: envDuplicate.revision, exec: envDuplicate.exec, fsImpl: envDuplicate.fsImpl }))
      .toThrow('Duplicate linux/amd64 platform descriptor');
  });

  test('fails closed when runnable platform descriptors have equal digest', () => {
    const env = createMockArchive({
      mutateChildIndex: idx => {
        const amd64 = idx.manifests.find(m => m.platform?.architecture === 'amd64');
        return {
          ...idx,
          manifests: idx.manifests.map(m => m.platform?.architecture === 'arm64' ? { ...m, digest: amd64.digest, size: amd64.size } : m)
        };
      }
    });
    expect(() => verify({ archive: env.archive, version: env.version, revision: env.revision, exec: env.exec, fsImpl: env.fsImpl }))
      .toThrow('OCI archive platform descriptor digests are missing or not distinct.');
  });

  test('fails closed on extra runnable platforms or invalid platform qualifiers', () => {
    const envExtra = createMockArchive({
      mutateChildIndex: idx => ({
        ...idx,
        manifests: [
          ...idx.manifests,
          {
            mediaType: 'application/vnd.oci.image.manifest.v1+json',
            digest: 'sha256:' + 'c'.repeat(64),
            size: 100,
            platform: { os: 'linux', architecture: 'riscv64' }
          }
        ]
      })
    });
    expect(() => verify({ archive: envExtra.archive, version: envExtra.version, revision: envExtra.revision, exec: envExtra.exec, fsImpl: envExtra.fsImpl }))
      .toThrow('Unsupported platform descriptor in OCI archive: linux/riscv64.');

    const envExtraQualifier = createMockArchive({
      mutateChildIndex: idx => ({
        ...idx,
        manifests: idx.manifests.map(m => m.platform?.architecture === 'amd64' ? { ...m, platform: { os: 'linux', architecture: 'amd64', variant: 'v3' } } : m)
      })
    });
    expect(() => verify({ archive: envExtraQualifier.archive, version: envExtraQualifier.version, revision: envExtraQualifier.revision, exec: envExtraQualifier.exec, fsImpl: envExtraQualifier.fsImpl }))
      .toThrow('extra platform qualifiers or invalid fields');
  });

  test('fails closed on unrecognized or wrongly referenced attestations', () => {
    const envUnrecognized = createMockArchive({
      mutateChildIndex: idx => ({
        ...idx,
        manifests: idx.manifests.map(m => m.platform?.os === 'unknown' ? { ...m, annotations: { 'vnd.docker.reference.type': 'unknown-type', 'vnd.docker.reference.digest': 'sha256:' + 'a'.repeat(64) } } : m)
      })
    });
    expect(() => verify({ archive: envUnrecognized.archive, version: envUnrecognized.version, revision: envUnrecognized.revision, exec: envUnrecognized.exec, fsImpl: envUnrecognized.fsImpl }))
      .toThrow('Descriptor has unrecognized attestation type');

    const envUnknownRef = createMockArchive({
      mutateChildIndex: idx => ({
        ...idx,
        manifests: idx.manifests.map(m => m.platform?.os === 'unknown' ? { ...m, annotations: { 'vnd.docker.reference.type': 'attestation-manifest', 'vnd.docker.reference.digest': 'sha256:' + 'f'.repeat(64) } } : m)
      })
    });
    expect(() => verify({ archive: envUnknownRef.archive, version: envUnknownRef.version, revision: envUnknownRef.revision, exec: envUnknownRef.exec, fsImpl: envUnknownRef.fsImpl }))
      .toThrow('Descriptor in OCI archive references an unknown runnable manifest digest.');
  });

  test('fails closed on runnable manifest digest or size mismatch', () => {
    const env = createMockArchive({
      mutateBlobs: blobs => {
        // Corrupt first manifest blob
        for (const [digest, bytes] of blobs.entries()) {
          const text = bytes.toString('utf8');
          if (text.includes('application/vnd.oci.image.config.v1+json')) {
            blobs.set(digest, Buffer.from(text + ' ', 'utf8'));
            break;
          }
        }
      }
    });
    expect(() => verify({ archive: env.archive, version: env.version, revision: env.revision, exec: env.exec, fsImpl: env.fsImpl }))
      .toThrow(/OCI descriptor blob size mismatch|OCI child descriptor blob hash mismatch/);
  });

  test('fails closed on runnable manifest invalid schemaVersion or missing config', () => {
    const envSchema = createMockArchive({
      mutateAmd64Manifest: m => ({ ...m, schemaVersion: 1 })
    });
    expect(() => verify({ archive: envSchema.archive, version: envSchema.version, revision: envSchema.revision, exec: envSchema.exec, fsImpl: envSchema.fsImpl }))
      .toThrow('Invalid manifest schemaVersion for linux/amd64');

    const envNoConfig = createMockArchive({
      mutateAmd64Manifest: m => ({ ...m, config: null })
    });
    expect(() => verify({ archive: envNoConfig.archive, version: envNoConfig.version, revision: envNoConfig.revision, exec: envNoConfig.exec, fsImpl: envNoConfig.fsImpl }))
      .toThrow('Missing or invalid config descriptor');
  });

  test('fails closed on OS or architecture mismatch in config', () => {
    const envOs = createMockArchive({
      mutateAmd64Config: cfg => ({ ...cfg, os: 'windows' })
    });
    expect(() => verify({ archive: envOs.archive, version: envOs.version, revision: envOs.revision, exec: envOs.exec, fsImpl: envOs.fsImpl }))
      .toThrow('OCI child platform mismatch for linux/amd64.');

    const envArch = createMockArchive({
      mutateAmd64Config: cfg => ({ ...cfg, architecture: 'riscv64' })
    });
    expect(() => verify({ archive: envArch.archive, version: envArch.version, revision: envArch.revision, exec: envArch.exec, fsImpl: envArch.fsImpl }))
      .toThrow('OCI child platform mismatch for linux/amd64.');
  });

  test('fails closed on version, revision, or APP_DATA_FORMAT_VERSION mismatch', () => {
    const envVersion = createMockArchive({ version: '2.1.24' });
    expect(() => verify({ archive: envVersion.archive, version: '2.1.23', revision: envVersion.revision, exec: envVersion.exec, fsImpl: envVersion.fsImpl }))
      .toThrow('Built image metadata does not match the reserved release identity.');

    const envRevision = createMockArchive({ revision: 'b'.repeat(40) });
    expect(() => verify({ archive: envRevision.archive, version: envRevision.version, revision: 'a'.repeat(40), exec: envRevision.exec, fsImpl: envRevision.fsImpl }))
      .toThrow('Built image metadata does not match the reserved release identity.');

    const envFormat = createMockArchive({ appDataFormatVersion: 1 });
    expect(() => verify({ archive: envFormat.archive, version: envFormat.version, revision: envFormat.revision, exec: envFormat.exec, fsImpl: envFormat.fsImpl }))
      .toThrow('Built image metadata does not match the reserved release identity.');
  });

  test('fails closed when Labels or Env are only at top-level instead of standard config.config', () => {
    const envTopLevelLabels = createMockArchive({
      mutateAmd64Config: cfg => ({
        architecture: cfg.architecture,
        os: cfg.os,
        Labels: cfg.config.Labels,
        config: {
          Env: cfg.config.Env
        }
      })
    });
    expect(() => verify({
      archive: envTopLevelLabels.archive,
      version: envTopLevelLabels.version,
      revision: envTopLevelLabels.revision,
      exec: envTopLevelLabels.exec,
      fsImpl: envTopLevelLabels.fsImpl
    })).toThrow('Built image metadata does not match the reserved release identity.');

    const envTopLevelEnv = createMockArchive({
      mutateAmd64Config: cfg => ({
        architecture: cfg.architecture,
        os: cfg.os,
        Env: cfg.config.Env,
        config: {
          Labels: cfg.config.Labels
        }
      })
    });
    expect(() => verify({
      archive: envTopLevelEnv.archive,
      version: envTopLevelEnv.version,
      revision: envTopLevelEnv.revision,
      exec: envTopLevelEnv.exec,
      fsImpl: envTopLevelEnv.fsImpl
    })).toThrow('Built image metadata does not match the reserved release identity.');
  });

  test('JSON helpers throw on malformed JSON or duplicate keys', () => {
    expect(() => checkDuplicateJsonKeys('{"a":1,"a":2}')).toThrow('Duplicate JSON key: "a"');
    expect(() => parseStrictJson(123)).toThrow('expected string');
    expect(() => parseStrictJson('[]')).toThrow('root must be an object');
  });
});
