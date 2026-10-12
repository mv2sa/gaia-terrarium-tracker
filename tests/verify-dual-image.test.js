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

describe('verify-dual-image CLI argument parsing', () => {
  const validVersion = '2.1.0';
  const validDigest = 'sha256:' + 'a'.repeat(64);

  test('parses required --version and --expected-digest', () => {
    const args = parseCliArgs(['--version', validVersion, '--expected-digest', validDigest]);
    expect(args).toEqual({
      version: validVersion,
      expectedDigest: validDigest,
      ledgerPath: undefined
    });
  });

  test('parses optional --ledger flag', () => {
    const args = parseCliArgs([
      '--version', validVersion,
      '--expected-digest', validDigest,
      '--ledger', 'custom-ledger.jsonl'
    ]);
    expect(args).toEqual({
      version: validVersion,
      expectedDigest: validDigest,
      ledgerPath: 'custom-ledger.jsonl'
    });
  });

  test('rejects missing --version', () => {
    expect(() => parseCliArgs(['--expected-digest', validDigest])).toThrow(
      'Missing required flag: --version'
    );
  });

  test('rejects missing --expected-digest', () => {
    expect(() => parseCliArgs(['--version', validVersion])).toThrow(
      'Missing required flag: --expected-digest'
    );
  });

  test('rejects flag missing value at end of argv', () => {
    expect(() => parseCliArgs(['--version', validVersion, '--expected-digest'])).toThrow(
      'Missing value for flag: --expected-digest'
    );
  });

  test('rejects flag followed by another flag', () => {
    expect(() => parseCliArgs(['--version', '--expected-digest', validDigest])).toThrow(
      'Missing value for flag: --version'
    );
  });

  test('rejects unknown flag', () => {
    expect(() => parseCliArgs(['--version', validVersion, '--expected-digest', validDigest, '--tag', 'latest'])).toThrow(
      'Unknown flag: --tag'
    );
  });

  test('rejects duplicate --version flag', () => {
    expect(() => parseCliArgs(['--version', validVersion, '--version', '2.2.0', '--expected-digest', validDigest])).toThrow(
      'Duplicate flag: --version'
    );
  });

  test('rejects duplicate --expected-digest flag', () => {
    expect(() => parseCliArgs(['--version', validVersion, '--expected-digest', validDigest, '--expected-digest', validDigest])).toThrow(
      'Duplicate flag: --expected-digest'
    );
  });

  test('rejects duplicate --ledger flag', () => {
    expect(() => parseCliArgs([
      '--version', validVersion,
      '--expected-digest', validDigest,
      '--ledger', 'a.jsonl',
      '--ledger', 'b.jsonl'
    ])).toThrow('Duplicate flag: --ledger');
  });

  test('rejects unexpected positional arguments', () => {
    expect(() => parseCliArgs(['positional', '--version', validVersion, '--expected-digest', validDigest])).toThrow(
      'Unexpected argument: positional'
    );
  });
});

describe('strict JSON parser and duplicate key detection', () => {
  test('accepts valid object JSON', () => {
    const json = '{"schemaVersion": 2, "manifests": []}';
    expect(parseStrictJson(json, 'test')).toEqual({ schemaVersion: 2, manifests: [] });
  });

  test('rejects top-level duplicate key', () => {
    const json = '{"a": 1, "b": 2, "a": 3}';
    expect(() => parseStrictJson(json, 'test')).toThrow('Duplicate JSON key: "a"');
  });

  test('rejects nested duplicate key', () => {
    const json = '{"root": {"child": 1, "child": 2}}';
    expect(() => parseStrictJson(json, 'test')).toThrow('Duplicate JSON key: "child"');
  });

  test('rejects unicode-escaped duplicate key', () => {
    const json = '{"\\u0061": 1, "a": 2}';
    expect(() => parseStrictJson(json, 'test')).toThrow('Duplicate JSON key: "a"');
  });

  test('allows duplicate key names in different objects inside arrays', () => {
    const json = '{"items": [{"id": 1}, {"id": 2}]}';
    expect(parseStrictJson(json, 'test')).toEqual({ items: [{ id: 1 }, { id: 2 }] });
  });

  test('rejects non-object root JSON (array)', () => {
    expect(() => parseStrictJson('[]', 'test')).toThrow('root must be an object');
  });

  test('rejects non-object root JSON (primitive)', () => {
    expect(() => parseStrictJson('"hello"', 'test')).toThrow('root must be an object');
  });

  test('rejects malformed JSON', () => {
    expect(() => parseStrictJson('{invalid: json}', 'test')).toThrow('Invalid JSON for test');
  });

  test('rejects empty input', () => {
    expect(() => parseStrictJson('', 'test')).toThrow('Empty JSON input');
  });

  test('rejects trailing data after valid JSON', () => {
    expect(() => parseStrictJson('{"a": 1} extra', 'test')).toThrow('Unexpected trailing data');
  });
});

describe('validateImageIndex descriptor checks', () => {
  const amd64Digest = 'sha256:' + 'a'.repeat(64);
  const arm64Digest = 'sha256:' + 'b'.repeat(64);

  test('accepts valid OCI image index with amd64, arm64, and BuildKit attestation', () => {
    const { payload } = createSampleManifestJson({ amd64Digest, arm64Digest, includeAttestations: true });
    const result = validateImageIndex(payload, 'test-ref');
    expect(result).toEqual({
      amd64Digest,
      arm64Digest,
      attestationCount: 1
    });
  });

  test('accepts Docker manifest-list mediaType', () => {
    const { payload } = createSampleManifestJson({
      amd64Digest,
      arm64Digest,
      mediaType: 'application/vnd.docker.distribution.manifest.list.v2+json'
    });
    const result = validateImageIndex(payload, 'test-ref');
    expect(result.amd64Digest).toBe(amd64Digest);
    expect(result.arm64Digest).toBe(arm64Digest);
  });

  test('accepts Docker manifest v2 child mediaType for runnable descriptors', () => {
    const { payload } = createSampleManifestJson({
      amd64Digest,
      arm64Digest,
      amd64MediaType: 'application/vnd.docker.distribution.manifest.v2+json',
      arm64MediaType: 'application/vnd.docker.distribution.manifest.v2+json'
    });
    const result = validateImageIndex(payload, 'test-ref');
    expect(result.amd64Digest).toBe(amd64Digest);
    expect(result.arm64Digest).toBe(arm64Digest);
  });

  test('rejects schemaVersion !== 2', () => {
    const { payload } = createSampleManifestJson({ schemaVersion: 1 });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('expected 2, got 1');
  });

  test('rejects missing root mediaType', () => {
    const { payload } = createSampleManifestJson({ mediaType: null });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('Unsupported index mediaType');
  });

  test('rejects omitted root mediaType property', () => {
    const { payload } = createSampleManifestJson();
    delete payload.mediaType;
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('Unsupported index mediaType');
  });

  test('rejects unsupported root mediaType', () => {
    const { payload } = createSampleManifestJson({ mediaType: 'application/json' });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('Unsupported index mediaType');
  });

  test('rejects image-manifest mediaType at index root', () => {
    const { payload } = createSampleManifestJson({ mediaType: 'application/vnd.oci.image.manifest.v1+json' });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('Unsupported index mediaType');
  });

  test('rejects non-array or empty manifests', () => {
    const payload = {
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: []
    };
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('manifests must be a non-empty array');
  });

  test('rejects missing linux/amd64 descriptor', () => {
    const payload = {
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: [
        {
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          digest: arm64Digest,
          size: 100,
          platform: { architecture: 'arm64', os: 'linux' }
        }
      ]
    };
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('missing required runnable platform: linux/amd64');
  });

  test('rejects missing linux/arm64 descriptor', () => {
    const payload = {
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: [
        {
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          digest: amd64Digest,
          size: 100,
          platform: { architecture: 'amd64', os: 'linux' }
        }
      ]
    };
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('missing required runnable platform: linux/arm64');
  });

  test('rejects duplicate linux/amd64 descriptor', () => {
    const { payload } = createSampleManifestJson({ duplicatePlatform: true });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('Duplicate linux/amd64 platform descriptor');
  });

  test('rejects arbitrary child mediaType for linux/amd64 descriptor', () => {
    const { payload } = createSampleManifestJson({ amd64MediaType: 'application/vnd.oci.image.index.v1+json' });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('Unsupported mediaType for runnable manifest');
  });

  test('rejects arbitrary child mediaType for linux/arm64 descriptor', () => {
    const { payload } = createSampleManifestJson({ arm64MediaType: 'text/plain' });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('Unsupported mediaType for runnable manifest');
  });

  test('rejects Docker manifest v2 child mediaType for attestation descriptor', () => {
    const { payload } = createSampleManifestJson({
      attestationMediaType: 'application/vnd.docker.distribution.manifest.v2+json'
    });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('Unsupported mediaType for attestation manifest');
  });

  test('rejects arbitrary child mediaType for attestation descriptor', () => {
    const { payload } = createSampleManifestJson({ attestationMediaType: 'application/json' });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('Unsupported mediaType for attestation manifest');
  });

  test('rejects runnable descriptor with zero size', () => {
    const { payload } = createSampleManifestJson({ amd64Size: 0 });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('Invalid size in manifest descriptor 0');
  });

  test('rejects runnable descriptor with negative size', () => {
    const { payload } = createSampleManifestJson({ amd64Size: -1 });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('Invalid size in manifest descriptor 0');
  });

  test('rejects runnable descriptor with non-integer size', () => {
    const { payload } = createSampleManifestJson({ amd64Size: 12.34 });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('Invalid size in manifest descriptor 0');
  });

  test('rejects attestation descriptor with zero size', () => {
    const { payload } = createSampleManifestJson({ attestationSize: 0 });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('Invalid size in manifest descriptor 2');
  });

  test('rejects attestation descriptor with negative size', () => {
    const { payload } = createSampleManifestJson({ attestationSize: -5 });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('Invalid size in manifest descriptor 2');
  });

  test('rejects runnable descriptor with variant qualifier on amd64', () => {
    const { payload } = createSampleManifestJson({
      amd64Platform: { architecture: 'amd64', os: 'linux', variant: 'v8' }
    });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('Unsupported platform descriptor');
  });

  test('rejects runnable descriptor with variant qualifier on arm64', () => {
    const { payload } = createSampleManifestJson({
      arm64Platform: { architecture: 'arm64', os: 'linux', variant: 'v8' }
    });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('Unsupported platform descriptor');
  });

  test('rejects runnable descriptor with features qualifier on arm64', () => {
    const { payload } = createSampleManifestJson({
      arm64Platform: { architecture: 'arm64', os: 'linux', features: ['neon'] }
    });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('Unsupported platform descriptor');
  });

  test('rejects runnable descriptor with os.version qualifier on arm64', () => {
    const { payload } = createSampleManifestJson({
      arm64Platform: { architecture: 'arm64', os: 'linux', 'os.version': '10.0' }
    });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('Unsupported platform descriptor');
  });

  test('rejects attestation descriptor with extra variant qualifier', () => {
    const { payload } = createSampleManifestJson({
      attestationPlatform: { architecture: 'unknown', os: 'unknown', variant: 'v1' }
    });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('Unsupported platform descriptor');
  });

  test('rejects attestation descriptor with extra custom qualifiers', () => {
    const { payload } = createSampleManifestJson({
      attestationPlatform: { architecture: 'unknown', os: 'unknown', extraField: true }
    });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('Unsupported platform descriptor');
  });

  test('rejects extra runnable platform (e.g. linux/arm/v7)', () => {
    const { payload } = createSampleManifestJson({
      extraPlatform: { architecture: 'arm', os: 'linux', variant: 'v7' }
    });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('Unsupported platform descriptor');
  });

  test('rejects unknown/unknown platform descriptor without attestation annotation', () => {
    const payload = {
      schemaVersion: 2,
      mediaType: 'application/vnd.oci.image.index.v1+json',
      manifests: [
        {
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          digest: amd64Digest,
          size: 100,
          platform: { architecture: 'amd64', os: 'linux' }
        },
        {
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          digest: arm64Digest,
          size: 100,
          platform: { architecture: 'arm64', os: 'linux' }
        },
        {
          mediaType: 'application/vnd.oci.image.manifest.v1+json',
          digest: 'sha256:' + 'c'.repeat(64),
          size: 50,
          platform: { architecture: 'unknown', os: 'unknown' }
        }
      ]
    };
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('lacks required annotations');
  });

  test('rejects unknown/unknown platform descriptor with invalid attestation type', () => {
    const { payload } = createSampleManifestJson({ invalidAttestation: true });
    expect(() => validateImageIndex(payload, 'test-ref')).toThrow('unrecognized attestation type');
  });

  test('accepts attestation descriptor with valid reference digest', () => {
    const { payload } = createSampleManifestJson({
      amd64Digest,
      arm64Digest,
      attestationRefDigest: amd64Digest
    });
    const result = validateImageIndex(payload, 'test-ref');
    expect(result.attestationCount).toBe(1);
  });

  test('rejects attestation descriptor without a reference digest', () => {
    const { payload } = createSampleManifestJson({ attestationRefDigest: '' });
    expect(() => validateImageIndex(payload, 'test-ref'))
      .toThrow('invalid attestation reference digest');
  });

  test('rejects attestation descriptor referencing an unknown runnable manifest', () => {
    const { payload } = createSampleManifestJson({
      attestationRefDigest: 'sha256:' + '9'.repeat(64)
    });
    expect(() => validateImageIndex(payload, 'test-ref'))
      .toThrow('references an unknown runnable manifest digest');
  });
});

describe('sanitizeLedgerErrorMessage unit checks', () => {
  test('sanitizes malformed JSON error and extracts line number without leaking line content or secrets', () => {
    const err = new Error('Ledger line 4 is not valid JSON: {"version":"2.1.0","token":"ghp_SECRET_12345","path":"/root/secret.pem", malformed');
    const sanitized = sanitizeLedgerErrorMessage(err);
    expect(sanitized).toBe('Release ledger integrity check failed: malformed JSON at line 4.');
    expect(sanitized).not.toContain('ghp_SECRET_12345');
    expect(sanitized).not.toContain('/root');
    expect(sanitized).not.toContain('secret.pem');
  });

  test('sanitizes invalid entry schema error and extracts line number without leaking field values or secrets', () => {
    const err = new Error('Ledger line 7 has invalid entry: Invalid SemVer version: ghp_SECRET_TOKEN. Unexpected fields: secret_field.');
    const sanitized = sanitizeLedgerErrorMessage(err);
    expect(sanitized).toBe('Release ledger integrity check failed: invalid entry schema at line 7.');
    expect(sanitized).not.toContain('ghp_SECRET_TOKEN');
    expect(sanitized).not.toContain('secret_field');
  });

  test('sanitizes duplicate versions error with stable category', () => {
    const err = new Error('Ledger contains duplicate versions: 1.0.0, 1.0.0.');
    const sanitized = sanitizeLedgerErrorMessage(err);
    expect(sanitized).toBe('Release ledger integrity check failed: duplicate version entries detected.');
  });

  test('sanitizes non-string content error with stable category', () => {
    const err = new Error('Ledger content must be a string.');
    const sanitized = sanitizeLedgerErrorMessage(err);
    expect(sanitized).toBe('Release ledger integrity check failed: invalid content format.');
  });

  test('falls back to stable generic category for unknown error', () => {
    const err = new Error('Random internal error with secret path /home/user/app');
    const sanitized = sanitizeLedgerErrorMessage(err);
    expect(sanitized).toBe('Release ledger integrity check failed.');
    expect(sanitized).not.toContain('/home/');
  });
});
