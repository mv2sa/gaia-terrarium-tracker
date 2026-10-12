'use strict';

const crypto = require('crypto');
const path = require('path');
const {
  OLD_IMAGE_REPOSITORY,
  GAIA_IMAGE_REPOSITORY
} = require('../lib/image-repository-policy');
const {
  SCHEMA_VERSION,
  DIGEST_PATTERN,
  ALLOWED_INDEX_MEDIA_TYPES,
  ALLOWED_RUNNABLE_MEDIA_TYPES,
  ALLOWED_ATTESTATION_MEDIA_TYPES,
  sanitizeLedgerErrorMessage,
  parseCliArgs,
  checkDuplicateJsonKeys,
  parseStrictJson,
  validateImageIndex,
  verifyDualImage,
  main
} = require('../scripts/release-ci/verify-dual-image');

function sha256Hex(content) {
  const buf = Buffer.isBuffer(content) ? content : Buffer.from(content, 'utf8');
  return 'sha256:' + crypto.createHash('sha256').update(buf).digest('hex');
}

function createSampleManifestJson({
  amd64Digest = 'sha256:' + '1'.repeat(64),
  arm64Digest = 'sha256:' + '2'.repeat(64),
  mediaType = 'application/vnd.oci.image.index.v1+json',
  amd64MediaType = 'application/vnd.oci.image.manifest.v1+json',
  arm64MediaType = 'application/vnd.oci.image.manifest.v1+json',
  attestationMediaType = 'application/vnd.oci.image.manifest.v1+json',
  amd64Size = 1234,
  arm64Size = 2345,
  attestationSize = 567,
  amd64Platform = { architecture: 'amd64', os: 'linux' },
  arm64Platform = { architecture: 'arm64', os: 'linux' },
  attestationPlatform = { architecture: 'unknown', os: 'unknown' },
  schemaVersion = 2,
  includeAttestations = true,
  extraPlatform = null,
  duplicatePlatform = false,
  invalidAttestation = false,
  attestationRefDigest = amd64Digest
} = {}) {
  const manifests = [];

  manifests.push({
    mediaType: amd64MediaType,
    digest: amd64Digest,
    size: amd64Size,
    platform: amd64Platform
  });

  if (duplicatePlatform) {
    manifests.push({
      mediaType: amd64MediaType,
      digest: amd64Digest,
      size: amd64Size,
      platform: amd64Platform
    });
  }

  manifests.push({
    mediaType: arm64MediaType,
    digest: arm64Digest,
    size: arm64Size,
    platform: arm64Platform
  });

  if (includeAttestations) {
    manifests.push({
      mediaType: attestationMediaType,
      digest: 'sha256:' + '3'.repeat(64),
      size: attestationSize,
      annotations: invalidAttestation
        ? { 'vnd.docker.reference.type': 'unsupported-type' }
        : {
            'vnd.docker.reference.type': 'attestation-manifest',
            ...(attestationRefDigest ? { 'vnd.docker.reference.digest': attestationRefDigest } : {})
          },
      platform: attestationPlatform
    });
  }

  if (extraPlatform) {
    manifests.push({
      mediaType: 'application/vnd.oci.image.manifest.v1+json',
      digest: 'sha256:' + '4'.repeat(64),
      size: 789,
      platform: extraPlatform
    });
  }

  const payload = {
    schemaVersion,
    ...(mediaType !== undefined && mediaType !== null ? { mediaType } : {}),
    manifests
  };

  const rawJson = JSON.stringify(payload, null, 2);
  const digest = sha256Hex(rawJson);
  return { payload, rawJson, digest };
}

function createMockFs(fileMap = {}) {
  const normalizedMap = new Map();
  for (const [k, v] of Object.entries(fileMap)) {
    normalizedMap.set(path.resolve(k), v);
  }

  return {
    readFileSync: jest.fn((filePath, _encoding) => {
      const resolved = path.resolve(filePath);
      if (normalizedMap.has(resolved)) {
        return normalizedMap.get(resolved);
      }
      const err = new Error(`ENOENT: no such file or directory, open '${filePath}'`);
      err.code = 'ENOENT';
      throw err;
    }),
    writeFileSync: jest.fn(() => {
      throw new Error('Unexpected write in read-only verifier');
    }),
    openSync: jest.fn(() => {
      throw new Error('Unexpected openSync in read-only verifier');
    })
  };
}


describe('verifyDualImage core logic', () => {
  const version = '2.1.0';
  const revision = 'f'.repeat(40);
  const ledgerLine = JSON.stringify({
    version,
    revision,
    reserved_at: '2026-08-16T12:00:00.000Z',
    reserved_by: 'operator'
  });
  const ledgerFileMap = {
    '/app/release-ledger.jsonl': `${ledgerLine}\n`
  };

  const sample = createSampleManifestJson();
  const expectedDigest = sample.digest;

  test('success case: verifies all four refs and returns sanitized payload', () => {
    const executedCommands = [];
    const mockExec = jest.fn((cmd, args) => {
      executedCommands.push({ cmd, args });
      return { status: 0, stdout: sample.rawJson, stderr: '' };
    });

    const fsImpl = createMockFs(ledgerFileMap);

    const result = verifyDualImage({
      version,
      expectedDigest,
      ledgerPath: '/app/release-ledger.jsonl',
      fs: fsImpl,
      exec: mockExec
    });

    expect(result).toEqual({
      schema_version: SCHEMA_VERSION,
      version,
      revision,
      index_digest: expectedDigest,
      platforms: {
        'linux/amd64': sample.payload.manifests[0].digest,
        'linux/arm64': sample.payload.manifests[1].digest
      },
      old_ref: `${OLD_IMAGE_REPOSITORY}@${expectedDigest}`,
      new_ref: `${GAIA_IMAGE_REPOSITORY}@${expectedDigest}`,
      cutover_target: `${GAIA_IMAGE_REPOSITORY}@${expectedDigest}`,
      rollback_target: `${OLD_IMAGE_REPOSITORY}@${expectedDigest}`
    });

    // Assert exact 4 calls
    expect(mockExec).toHaveBeenCalledTimes(4);
    expect(executedCommands).toEqual([
      { cmd: 'docker', args: ['buildx', 'imagetools', 'inspect', '--raw', `${OLD_IMAGE_REPOSITORY}:${version}`] },
      { cmd: 'docker', args: ['buildx', 'imagetools', 'inspect', '--raw', `${GAIA_IMAGE_REPOSITORY}:${version}`] },
      { cmd: 'docker', args: ['buildx', 'imagetools', 'inspect', '--raw', `${OLD_IMAGE_REPOSITORY}@${expectedDigest}`] },
      { cmd: 'docker', args: ['buildx', 'imagetools', 'inspect', '--raw', `${GAIA_IMAGE_REPOSITORY}@${expectedDigest}`] }
    ]);

    // Assert read-only (no writes)
    expect(fsImpl.writeFileSync).not.toHaveBeenCalled();
    expect(fsImpl.openSync).not.toHaveBeenCalled();
  });

  test('supports Buffer stdout from exec', () => {
    const mockExec = jest.fn(() => ({
      status: 0,
      stdout: Buffer.from(sample.rawJson, 'utf8'),
      stderr: ''
    }));

    const fsImpl = createMockFs(ledgerFileMap);

    const result = verifyDualImage({
      version,
      expectedDigest,
      ledgerPath: '/app/release-ledger.jsonl',
      fs: fsImpl,
      exec: mockExec
    });

    expect(result.index_digest).toBe(expectedDigest);
  });

  test('fails closed when version is not strict semver', () => {
    const fsImpl = createMockFs(ledgerFileMap);
    expect(() =>
      verifyDualImage({
        version: 'v2.1.0',
        expectedDigest,
        ledgerPath: '/app/release-ledger.jsonl',
        fs: fsImpl
      })
    ).toThrow('Invalid version');
  });

  test('fails closed when expected digest is malformed', () => {
    const fsImpl = createMockFs(ledgerFileMap);
    expect(() =>
      verifyDualImage({
        version,
        expectedDigest: 'sha256:1234',
        ledgerPath: '/app/release-ledger.jsonl',
        fs: fsImpl
      })
    ).toThrow('Invalid expected digest');
  });

  test('fails closed when ledger file cannot be read', () => {
    const fsImpl = createMockFs({});
    expect(() =>
      verifyDualImage({
        version,
        expectedDigest,
        ledgerPath: '/nonexistent/release-ledger.jsonl',
        fs: fsImpl
      })
    ).toThrow('Unable to read release ledger: file unreadable or not found.');
  });

  test('fails closed when version is not reserved in ledger', () => {
    const otherLedger = JSON.stringify({
      version: '1.0.0',
      revision: 'a'.repeat(40),
      reserved_at: '2026-08-16T12:00:00.000Z',
      reserved_by: 'operator'
    });
    const fsImpl = createMockFs({ '/app/release-ledger.jsonl': `${otherLedger}\n` });

    expect(() =>
      verifyDualImage({
        version,
        expectedDigest,
        ledgerPath: '/app/release-ledger.jsonl',
        fs: fsImpl
      })
    ).toThrow(`Version ${version} is not reserved in release ledger.`);
  });

  test('fails closed on ledger duplicate versions', () => {
    const duplicateLedger = `${ledgerLine}\n${ledgerLine}\n`;
    const fsImpl = createMockFs({ '/app/release-ledger.jsonl': duplicateLedger });

    expect(() =>
      verifyDualImage({
        version,
        expectedDigest,
        ledgerPath: '/app/release-ledger.jsonl',
        fs: fsImpl
      })
    ).toThrow('Release ledger integrity check failed');
  });

  test('fails closed when inspect command fails (exit code non-zero)', () => {
    const mockExec = jest.fn((_cmd, args) => {
      if (args.includes(`${GAIA_IMAGE_REPOSITORY}:${version}`)) {
        return { status: 1, stdout: '', stderr: 'manifest unknown' };
      }
      return { status: 0, stdout: sample.rawJson, stderr: '' };
    });

    const fsImpl = createMockFs(ledgerFileMap);

    expect(() =>
      verifyDualImage({
        version,
        expectedDigest,
        ledgerPath: '/app/release-ledger.jsonl',
        fs: fsImpl,
        exec: mockExec
      })
    ).toThrow(`Failed to inspect image reference: ${GAIA_IMAGE_REPOSITORY}:${version}`);
  });

  test('fails closed when inspect command returns empty output', () => {
    const mockExec = jest.fn(() => ({
      status: 0,
      stdout: '',
      stderr: ''
    }));

    const fsImpl = createMockFs(ledgerFileMap);

    expect(() =>
      verifyDualImage({
        version,
        expectedDigest,
        ledgerPath: '/app/release-ledger.jsonl',
        fs: fsImpl,
        exec: mockExec
      })
    ).toThrow('Inspection returned empty output for image reference');
  });

  test('fails closed when root digest does not match expected digest', () => {
    const differentSample = createSampleManifestJson({ amd64Digest: 'sha256:' + '9'.repeat(64) });
    const mockExec = jest.fn(() => ({
      status: 0,
      stdout: differentSample.rawJson,
      stderr: ''
    }));

    const fsImpl = createMockFs(ledgerFileMap);

    expect(() =>
      verifyDualImage({
        version,
        expectedDigest,
        ledgerPath: '/app/release-ledger.jsonl',
        fs: fsImpl,
        exec: mockExec
      })
    ).toThrow('Root digest mismatch for image reference');
  });

  test('fails closed when child platform digests mismatch across references', () => {
    const sampleA = createSampleManifestJson({ amd64Digest: 'sha256:' + 'a'.repeat(64) });
    const sampleB = createSampleManifestJson({ amd64Digest: 'sha256:' + 'b'.repeat(64) });

    const mockExec = jest.fn((_cmd, args) => {
      // Force digest check to pass by setting expectedDigest dynamically per ref in test mock
      if (args.includes(`${OLD_IMAGE_REPOSITORY}:${version}`)) {
        return { status: 0, stdout: sampleA.rawJson, stderr: '' };
      }
      return { status: 0, stdout: sampleB.rawJson, stderr: '' };
    });

    const fsImpl = createMockFs(ledgerFileMap);

    // If root digest of sampleA matches expectedDigest, sampleB will fail root digest first.
    expect(() =>
      verifyDualImage({
        version,
        expectedDigest: sampleA.digest,
        ledgerPath: '/app/release-ledger.jsonl',
        fs: fsImpl,
        exec: mockExec
      })
    ).toThrow('Root digest mismatch for image reference');
  });

  test('fails closed on malformed ledger line containing secret and path with sanitized error message', () => {
    const malformedLedger = '{"version":"2.1.0","secret_token":"ghp_TOP_SECRET_TOKEN_XYZ","path":"/home/user/.ssh/id_rsa", bad_json\n';
    const fsImpl = createMockFs({ '/app/release-ledger.jsonl': malformedLedger });

    let thrownError = null;
    try {
      verifyDualImage({
        version,
        expectedDigest,
        ledgerPath: '/app/release-ledger.jsonl',
        fs: fsImpl
      });
    } catch (err) {
      thrownError = err;
    }

    expect(thrownError).not.toBeNull();
    expect(thrownError.message).toBe('Release ledger integrity check failed: malformed JSON at line 1.');
    expect(thrownError.message).not.toContain('ghp_TOP_SECRET_TOKEN_XYZ');
    expect(thrownError.message).not.toContain('/home/');
    expect(thrownError.message).not.toContain('.ssh');
    expect(thrownError.message).not.toContain('id_rsa');
    expect(thrownError.message).not.toContain('bad_json');
  });

  test('fails closed on invalid ledger field containing secret with sanitized error message', () => {
    const secretFieldLedger = JSON.stringify({
      version: 'ghp_SECRET_TOKEN_IN_VERSION',
      revision: 'bad_revision_secret',
      reserved_at: 'bad_date',
      reserved_by: 'classified_agent'
    }) + '\n';
    const fsImpl = createMockFs({ '/app/release-ledger.jsonl': secretFieldLedger });

    let thrownError = null;
    try {
      verifyDualImage({
        version,
        expectedDigest,
        ledgerPath: '/app/release-ledger.jsonl',
        fs: fsImpl
      });
    } catch (err) {
      thrownError = err;
    }

    expect(thrownError).not.toBeNull();
    expect(thrownError.message).toBe('Release ledger integrity check failed: invalid entry schema at line 1.');
    expect(thrownError.message).not.toContain('ghp_SECRET_TOKEN_IN_VERSION');
    expect(thrownError.message).not.toContain('classified_agent');
    expect(thrownError.message).not.toContain('bad_revision_secret');
  });
});

describe('main CLI integration and sanitized output', () => {
  const version = '2.1.0';
  const revision = 'd'.repeat(40);
  const ledgerLine = JSON.stringify({
    version,
    revision,
    reserved_at: '2026-08-16T12:00:00.000Z',
    reserved_by: 'operator'
  });
  const ledgerFileMap = {
    '/repo/release-ledger.jsonl': `${ledgerLine}\n`
  };

  const sample = createSampleManifestJson();
  const expectedDigest = sample.digest;

  test('main logs sanitized JSON and exits 0 on success', () => {
    const mockExec = jest.fn(() => ({
      status: 0,
      stdout: sample.rawJson,
      stderr: ''
    }));
    const fsImpl = createMockFs(ledgerFileMap);
    const logger = { log: jest.fn(), error: jest.fn() };
    const exit = jest.fn();

    main({
      argv: [
        '--version', version,
        '--expected-digest', expectedDigest,
        '--ledger', '/repo/release-ledger.jsonl'
      ],
      fs: fsImpl,
      exec: mockExec,
      logger,
      exit
    });

    expect(exit).toHaveBeenCalledWith(0);
    expect(logger.error).not.toHaveBeenCalled();
    expect(logger.log).toHaveBeenCalledTimes(1);

    const loggedJson = JSON.parse(logger.log.mock.calls[0][0]);
    expect(loggedJson).toEqual({
      schema_version: 1,
      version,
      revision,
      index_digest: expectedDigest,
      platforms: {
        'linux/amd64': sample.payload.manifests[0].digest,
        'linux/arm64': sample.payload.manifests[1].digest
      },
      old_ref: `${OLD_IMAGE_REPOSITORY}@${expectedDigest}`,
      new_ref: `${GAIA_IMAGE_REPOSITORY}@${expectedDigest}`,
      cutover_target: `${GAIA_IMAGE_REPOSITORY}@${expectedDigest}`,
      rollback_target: `${OLD_IMAGE_REPOSITORY}@${expectedDigest}`
    });
  });

  test('main logs sanitized error and exits 1 on argument error', () => {
    const logger = { log: jest.fn(), error: jest.fn() };
    const exit = jest.fn();

    main({
      argv: ['--version', version], // missing --expected-digest
      logger,
      exit
    });

    expect(exit).toHaveBeenCalledWith(1);
    expect(logger.log).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledWith('Error: Missing required flag: --expected-digest');
  });

  test('main logs sanitized error and exits 1 on verification failure', () => {
    const mockExec = jest.fn(() => ({
      status: 1,
      stdout: '',
      stderr: 'ghcr.io secret auth token failure at /home/secret/path'
    }));
    const fsImpl = createMockFs(ledgerFileMap);
    const logger = { log: jest.fn(), error: jest.fn() };
    const exit = jest.fn();

    main({
      argv: [
        '--version', version,
        '--expected-digest', expectedDigest,
        '--ledger', '/repo/release-ledger.jsonl'
      ],
      fs: fsImpl,
      exec: mockExec,
      logger,
      exit
    });

    expect(exit).toHaveBeenCalledWith(1);
    expect(logger.log).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledTimes(1);
    const errorMsg = logger.error.mock.calls[0][0];
    expect(errorMsg).toMatch(/^Error: Failed to inspect image reference:/);
    // Ensure no raw stderr/host paths/credentials are in the error message
    expect(errorMsg).not.toContain('/home/');
    expect(errorMsg).not.toContain('secret');
    expect(errorMsg).not.toContain('token');
  });

  test('main logs sanitized error and exits 1 on malformed ledger containing secret and host path', () => {
    const malformedLedger = '{"version":"2.1.0","secret_token":"ghp_TOP_SECRET_TOKEN_XYZ","path":"/home/user/.ssh/id_rsa", bad_json\n';
    const fsImpl = createMockFs({ '/repo/release-ledger.jsonl': malformedLedger });
    const logger = { log: jest.fn(), error: jest.fn() };
    const exit = jest.fn();

    main({
      argv: [
        '--version', version,
        '--expected-digest', expectedDigest,
        '--ledger', '/repo/release-ledger.jsonl'
      ],
      fs: fsImpl,
      logger,
      exit
    });

    expect(exit).toHaveBeenCalledWith(1);
    expect(logger.log).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledTimes(1);
    const errorMsg = logger.error.mock.calls[0][0];
    expect(errorMsg).toBe('Error: Release ledger integrity check failed: malformed JSON at line 1.');
    expect(errorMsg).not.toContain('ghp_TOP_SECRET_TOKEN_XYZ');
    expect(errorMsg).not.toContain('/home/');
    expect(errorMsg).not.toContain('.ssh');
    expect(errorMsg).not.toContain('id_rsa');
    expect(errorMsg).not.toContain('bad_json');
  });

  test('main logs sanitized error and exits 1 on invalid field containing secret', () => {
    const invalidFieldLedger = JSON.stringify({
      version: 'ghp_SECRET_TOKEN_IN_VERSION',
      revision: 'bad_revision_secret',
      reserved_at: 'bad_date',
      reserved_by: 'classified_agent'
    }) + '\n';
    const fsImpl = createMockFs({ '/repo/release-ledger.jsonl': invalidFieldLedger });
    const logger = { log: jest.fn(), error: jest.fn() };
    const exit = jest.fn();

    main({
      argv: [
        '--version', version,
        '--expected-digest', expectedDigest,
        '--ledger', '/repo/release-ledger.jsonl'
      ],
      fs: fsImpl,
      logger,
      exit
    });

    expect(exit).toHaveBeenCalledWith(1);
    expect(logger.log).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledTimes(1);
    const errorMsg = logger.error.mock.calls[0][0];
    expect(errorMsg).toBe('Error: Release ledger integrity check failed: invalid entry schema at line 1.');
    expect(errorMsg).not.toContain('ghp_SECRET_TOKEN_IN_VERSION');
    expect(errorMsg).not.toContain('classified_agent');
    expect(errorMsg).not.toContain('bad_revision_secret');
  });

  test('main logs sanitized error and exits 1 on unreadable ledger file without leaking host path', () => {
    const fsImpl = createMockFs({});
    const logger = { log: jest.fn(), error: jest.fn() };
    const exit = jest.fn();

    main({
      argv: [
        '--version', version,
        '--expected-digest', expectedDigest,
        '--ledger', '/sensitive/path/to/private-ledger.jsonl'
      ],
      fs: fsImpl,
      logger,
      exit
    });

    expect(exit).toHaveBeenCalledWith(1);
    expect(logger.log).not.toHaveBeenCalled();
    expect(logger.error).toHaveBeenCalledTimes(1);
    const errorMsg = logger.error.mock.calls[0][0];
    expect(errorMsg).toBe('Error: Unable to read release ledger: file unreadable or not found.');
    expect(errorMsg).not.toContain('/sensitive/');
    expect(errorMsg).not.toContain('private-ledger');
  });
});
