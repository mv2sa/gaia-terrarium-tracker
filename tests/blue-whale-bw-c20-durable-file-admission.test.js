'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  CAP_REGISTRY_BASELINE,
  CAP_CARE_PREFERENCE,
  CAP_PROFILE,
  CAP_CONFIG,
  SECRET_CANARY,
  checkCaps,
  assertNotSecretPath,
  validateWriter,
  assertRegularFileAndPermissions,
  assertDirectoryPermissions,
  validateBasis,
  validateDependencies,
  createAccountingTracker,
  assertHardwareResilience
} = require('../tools/blue-whale/bw-c20-durable-admission/file-admission');
const {
  CapsExceededError,
  SecretExcludedError,
  UnsupportedWriterError,
  SymlinkRejectedError,
  InvalidPermissionsError,
  UnknownTerrariumError,
  InvalidBasisError
} = require('../tools/blue-whale/bw-c20-durable-admission/file-errors');

describe('BW-C20 File Admission, Caps, Exclusions, and Permissions Contract', () => {
  let tmpDir;

  beforeEach(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bw-c20-admission-test-'));
    fs.chmodSync(tmpDir, 0o700);
  });

  afterEach(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  test('CAPS: enforces strict caps for registry/baseline, care prefs, profile, and config', () => {
    // Registry / baseline cap: 1 MiB
    expect(() => {
      checkCaps({ category: 'baseline', path: 'terra-1/enclosure_baseline.json', size: CAP_REGISTRY_BASELINE });
    }).not.toThrow();
    expect(() => {
      checkCaps({ category: 'baseline', path: 'terra-1/enclosure_baseline.json', size: CAP_REGISTRY_BASELINE + 1 });
    }).toThrow(CapsExceededError);

    // Care preference cap: 1 MiB
    expect(() => {
      checkCaps({ category: 'prefs', path: 'terra-1/care/resident-weight-preferences.json', size: CAP_CARE_PREFERENCE });
    }).not.toThrow();
    expect(() => {
      checkCaps({ category: 'prefs', path: 'terra-1/care/resident-weight-preferences.json', size: CAP_CARE_PREFERENCE + 1 });
    }).toThrow(CapsExceededError);

    // Resident profile cap: 256 KiB
    expect(() => {
      checkCaps({ category: 'profile', path: 'terra-1/residents/res-1.json', size: CAP_PROFILE });
    }).not.toThrow();
    expect(() => {
      checkCaps({ category: 'profile', path: 'terra-1/residents/res-1.json', size: CAP_PROFILE + 1 });
    }).toThrow(CapsExceededError);

    // Config cap: 256 KiB
    expect(() => {
      checkCaps({ category: 'config', path: 'terra-1/config.json', size: CAP_CONFIG });
    }).not.toThrow();
    expect(() => {
      checkCaps({ category: 'config', path: 'terra-1/config.json', size: CAP_CONFIG + 1 });
    }).toThrow(CapsExceededError);
  });

  test('SECRETS: excludes secret extensions, auth directories, and secret canaries', () => {
    // Secret extensions
    expect(() => assertNotSecretPath('terra-1/auth.key')).toThrow(SecretExcludedError);
    expect(() => assertNotSecretPath('terra-1/certs/server.pem')).toThrow(SecretExcludedError);
    expect(() => assertNotSecretPath('terra-1/.env')).toThrow(SecretExcludedError);
    expect(() => assertNotSecretPath('terra-1/.env.production')).toThrow(SecretExcludedError);

    // Auth protected paths
    expect(() => assertNotSecretPath('auth/token.json')).toThrow(SecretExcludedError);
    expect(() => assertNotSecretPath('terra-1/auth/passwords.txt')).toThrow(SecretExcludedError);

    // Secret canary within content buffer
    const badBuf = Buffer.from(`DATABASE_URI=postgres://user:pass@host\n${SECRET_CANARY}\n`);
    expect(() => assertNotSecretPath('terra-1/config.json', badBuf)).toThrow(SecretExcludedError);

    // Safe path and content passes
    expect(() => assertNotSecretPath('terra-1/config.json', Buffer.from('{"safe": true}'))).not.toThrow();
  });

  test('PERMISSIONS & SYMLINKS: regular files and directories required, symlinks strictly rejected', () => {
    const regularFile = path.join(tmpDir, 'regular.txt');
    fs.writeFileSync(regularFile, 'hello\n', { mode: 0o600 });
    expect(() => assertRegularFileAndPermissions(regularFile)).not.toThrow();

    // Symlink to file rejected
    const symlinkFile = path.join(tmpDir, 'symlink.txt');
    fs.symlinkSync(regularFile, symlinkFile);
    expect(() => assertRegularFileAndPermissions(symlinkFile)).toThrow(SymlinkRejectedError);

    // Subdirectory regular vs symlink
    const subDir = path.join(tmpDir, 'subdir');
    fs.mkdirSync(subDir, { mode: 0o700 });
    expect(() => assertDirectoryPermissions(subDir)).not.toThrow();

    const symlinkDir = path.join(tmpDir, 'symlink-dir');
    fs.symlinkSync(subDir, symlinkDir);
    expect(() => assertDirectoryPermissions(symlinkDir)).toThrow(SymlinkRejectedError);

    // Unsafe group/world writable mode rejected (POSIX)
    if (process.platform !== 'win32') {
      const unsafeFile = path.join(tmpDir, 'unsafe.txt');
      fs.writeFileSync(unsafeFile, 'unsafe\n', { mode: 0o666 });
      expect(() => assertRegularFileAndPermissions(unsafeFile)).toThrow(InvalidPermissionsError);
    }
  });

  test('WRITERS: labels native vs enhanced publishers honestly and blocks unknown writers', () => {
    // Native writers
    expect(validateWriter({ writerId: 'native-registry', category: 'registry' })).toEqual({
      publisherKind: 'native',
      writerId: 'native-registry',
      categories: ['registry', 'core']
    });
    expect(validateWriter({ writerId: 'native-obs', category: 'obs' })).toEqual({
      publisherKind: 'native',
      writerId: 'native-obs',
      categories: ['obs', 'observations']
    });

    // Enhanced generic publishers
    expect(validateWriter({ writerId: 'enhanced-media', category: 'media' })).toEqual({
      publisherKind: 'enhanced-generic',
      writerId: 'enhanced-media',
      categories: ['media', 'uploads']
    });
    expect(validateWriter({ writerId: 'enhanced-unclassified', category: 'safe-unclassified' })).toEqual({
      publisherKind: 'enhanced-generic',
      writerId: 'enhanced-unclassified',
      categories: ['safe-unclassified', 'core']
    });

    // Unknown or unmanaged writer strictly rejected
    expect(() => validateWriter({ writerId: 'unknown-camera-script', category: 'media' })).toThrow(UnsupportedWriterError);
    expect(() => validateWriter({ writerId: 'external-script', category: 'core' })).toThrow(UnsupportedWriterError);

    // Mismatched category for native writer
    expect(() => validateWriter({ writerId: 'native-obs', category: 'config' })).toThrow(UnsupportedWriterError);
  });

  test('BASIS: arbitrary terrariums validated against registry without default fallback', () => {
    const registry = {
      version: 1,
      terrariums: [
        { id: 'terra-alpha', name: 'Alpha' },
        { id: 'terra-beta', name: 'Beta' }
      ]
    };

    // Installation basis
    expect(() => {
      validateBasis({
        basis: { scope: 'installation', registryVersion: 1 },
        root: 'N',
        relativePath: 'terrariums.json',
        registry
      });
    }).not.toThrow();

    // Installation basis rejecting terrariumId
    expect(() => {
      validateBasis({
        basis: { scope: 'installation', registryVersion: 1, terrariumId: 'terra-alpha' },
        root: 'N',
        relativePath: 'terrariums.json',
        registry
      });
    }).toThrow(InvalidBasisError);

    // Terrarium basis for registered terrarium
    expect(() => {
      validateBasis({
        basis: { scope: 'terrarium', terrariumId: 'terra-alpha', registryVersion: 1, contextEpoch: '2026-10-01' },
        root: 'N',
        relativePath: 'terra-alpha/config.json',
        registry
      });
    }).not.toThrow();

    // Unknown terrarium: NO default fallback! Must throw UnknownTerrariumError
    expect(() => {
      validateBasis({
        basis: { scope: 'terrarium', terrariumId: 'terra-unknown', registryVersion: 1, contextEpoch: '2026-10-01' },
        root: 'N',
        relativePath: 'terra-unknown/config.json',
        registry
      });
    }).toThrow(UnknownTerrariumError);

    // Basis terrarium mismatch with path
    expect(() => {
      validateBasis({
        basis: { scope: 'terrarium', terrariumId: 'terra-alpha', registryVersion: 1, contextEpoch: '2026-10-01' },
        root: 'N',
        relativePath: 'terra-beta/config.json',
        registry
      });
    }).toThrow(InvalidBasisError);
  });

  test('DEPENDENCIES: validates dependency descriptors and owner terrariums', () => {
    const registry = {
      version: 1,
      terrariums: [{ id: 'terra-alpha' }]
    };

    // Valid dependencies
    expect(() => {
      validateDependencies(
        [
          { root: 'N', entity: 'terrariums.json', version: 1, ownerTerrarium: 'installation' },
          { root: 'N', entity: 'terra-alpha/config.json', version: 1, ownerTerrarium: 'terra-alpha' }
        ],
        registry
      );
    }).not.toThrow();

    // Unknown owner terrarium in dependency
    expect(() => {
      validateDependencies(
        [{ root: 'N', entity: 'terra-gamma/config.json', version: 1, ownerTerrarium: 'terra-gamma' }],
        registry
      );
    }).toThrow(UnknownTerrariumError);
  });

  test('ACCOUNTING: separately accounts capture bytes, metadata bytes, and writer work', () => {
    const tracker = createAccountingTracker();
    tracker.recordCaptureBytes(1024);
    tracker.recordMetadataBytes(256);
    // Continuity document rewrite is honest writer work, separate from capture delta
    tracker.recordWriterWork(4096, 'native-continuity-full-document-rewrite');
    tracker.recordValidation('schema-check');
    tracker.recordValidation('permissions-check');

    const snap = tracker.snapshot();
    expect(snap.captureBytes).toBe(1024);
    expect(snap.metadataBytes).toBe(256);
    expect(snap.writerWork).toBe(4096);
    expect(snap.validationsCount).toBe(2);
    expect(snap.validationsBreakdown['schema-check']).toBe(1);
    expect(snap.writerWorkBreakdown[0].description).toBe('native-continuity-full-document-rewrite');
  });

  test('HARDWARE RESILIENCE: stored data remains accessible and survives disabled hardware', () => {
    const statusNormal = assertHardwareResilience({ hardwareDisabled: false });
    expect(statusNormal.storedDataAccessible).toBe(true);

    const statusDisabled = assertHardwareResilience({ hardwareDisabled: true });
    expect(statusDisabled.storedDataAccessible).toBe(true);
    expect(statusDisabled.hardwareDisabled).toBe(true);
  });
});
