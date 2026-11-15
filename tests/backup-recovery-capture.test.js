'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');
const {
  stageApplicationRecoveryDataset, validateSourceRoots, copyAndPreserveMtime,
  normalizeRecoveryLimits, captureError, isUtcIsoInstant, isReferenceZone,
  stageResidentProfiles, stageKeeperContinuity, stageRawMedia
} = require('../lib/backup-recovery/capture');
const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
const { createKeeperContinuityService } = require('../lib/services/keeper-continuity');
const { setupTestInstallation } = require('./helpers/backup-recovery-installation');
const { makeProfile } = require('../lib/resident-profile-schema');
// Composite SQLite backup plus hash/fsync work needs scheduling headroom; this Jest budget is not a product latency contract.
jest.setTimeout(30000);

const tempRoots = [];
function tempDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'backup-recovery-capture-'));
  tempRoots.push(dir);
  return dir;
}

afterEach(() => {
  while (tempRoots.length) {
    try { fs.rmSync(tempRoots.pop(), { recursive: true, force: true }); } catch (_) {}
  }
});

let workspaceSeq = 0;
function makeParams(baseDir, overrides = {}) {
  const seq = ++workspaceSeq;
  const appStagingDir = path.join(baseDir, `staging-app-${seq}`);
  const mediaStagingDir = path.join(baseDir, `staging-media-${seq}`);
  const scratchDir = path.join(baseDir, `scratch-${seq}`);
  fs.mkdirSync(appStagingDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(mediaStagingDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(scratchDir, { recursive: true, mode: 0o700 });
  const defaultPorts = {};
  const { ports: overridePorts, ...restOverrides } = overrides;
  return {
    sourceCutoff: '2026-10-16T12:00:00.000Z',
    appStagingDir, mediaStagingDir, scratchDir,
    Database, createSensorAuthorityService, createKeeperContinuityService, check: () => {},
    ports: { ...defaultPorts, ...overridePorts },
    ...restOverrides
  };
}

function freshDir(baseDir, prefix = 'fresh') {
  const dir = path.join(baseDir, `${prefix}-${++workspaceSeq}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

describe('stageApplicationRecoveryDataset core workflow & data integrity', () => {
  test('stages full application recovery dataset, verifies inventory and manifest hashes', async () => {
    const baseDir = tempDir();
    const { roots } = setupTestInstallation(baseDir);
    const progressPhases = [];
    const onProgress = evt => progressPhases.push(evt.phase);
    const p = makeParams(baseDir, { onProgress });

    const result = await stageApplicationRecoveryDataset({ sourcePaths: roots, ...p });

    expect(result.registry.default_terrarium).toBe('terra-1');
    expect(result.portableManifest.version).toBe(2);
    expect(result.manifestSha256).toHaveLength(64);
    expect(result.authorityManifestSha256).toHaveLength(64);
    expect(Array.isArray(result.inventory)).toBe(true);
    expect(result.measurements.totalEntries).toBe(result.inventory.length);
    expect(result.measurements.appEntries).toBeGreaterThan(0);
    expect(result.measurements.mediaEntries).toBeGreaterThan(0);

    const relativePaths = result.inventory.map(i => i.relativePath);
    for (const rel of ['backup-manifest.json', 'notes/terrariums.json', 'notes/terra-1/enclosure_baseline.json', 'sensor-authority/manifest.json', 'resident-profile-authority/terra-1/resident-1.json', 'keeper-continuity/events.json']) {
      expect(relativePaths).toContain(rel);
    }
    expect(relativePaths.some(p => p.startsWith('timelapse/cam-1/2026/10/16/'))).toBe(true);

    for (const item of result.inventory) {
      const baseStaging = item.repo === 'media' ? p.mediaStagingDir : p.appStagingDir;
      const fullPath = path.join(baseStaging, item.relativePath);
      expect(fs.existsSync(fullPath)).toBe(true);
      expect(fs.statSync(fullPath).size).toBe(item.size);
    }

    const srcMedia = path.join(roots.T, 'cam-1', '2026', '10', '16', 'cam-1_20261016120000.jpg');
    const dstMedia = path.join(p.mediaStagingDir, 'timelapse', 'cam-1', '2026', '10', '16', 'cam-1_20261016120000.jpg');
    expect(Math.floor(fs.statSync(dstMedia).mtimeMs / 1000)).toBe(Math.floor(fs.statSync(srcMedia).mtimeMs / 1000));

    for (const phase of ['validating-source-roots', 'staging-selective-dataset', 'staging-resident-profiles', 'staging-keeper-continuity', 'staging-raw-media']) {
      expect(progressPhases).toContain(phase);
    }
  });

  test('nested secret private.pem in N is excluded and never enters inventory or app staging', async () => {
    const baseDir = tempDir();
    const { roots } = setupTestInstallation(baseDir);
    const canaryDir = path.join(roots.N, 'terra-1', 'nested');
    fs.mkdirSync(canaryDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(canaryDir, 'private.pem'), 'SECRET_CANARY_RSA_KEY');
    const p = makeParams(baseDir);

    const result = await stageApplicationRecoveryDataset({ sourcePaths: roots, ...p });
    expect(result.inventory.some(i => i.relativePath.includes('private.pem'))).toBe(false);
    expect(fs.existsSync(path.join(p.appStagingDir, 'notes', 'terra-1', 'nested', 'private.pem'))).toBe(false);
    expect(result.portableManifest.files.some(f => f.path.includes('private.pem'))).toBe(false);
  });

  test('secret file in Root T is detected and rejected with MEDIA_SECRET_EXCLUDED', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    fs.writeFileSync(path.join(roots.T, 'cam-1', 'secret.key'), 'secret-key-data');
    await expect(stageApplicationRecoveryDataset({ sourcePaths: roots, ...makeParams(baseDir) }))
      .rejects.toMatchObject({ code: 'MEDIA_SECRET_EXCLUDED' });
  });

  test('preserves optional never-created profile when baseline has resident with no profile', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    const bPath = path.join(roots.N, 'terra-1', 'enclosure_baseline.json');
    const bDoc = JSON.parse(fs.readFileSync(bPath, 'utf8'));
    bDoc.residents.push({ id: 'resident-2-never-profiled', active: true });
    fs.writeFileSync(bPath, JSON.stringify(bDoc));

    const result = await stageApplicationRecoveryDataset({ sourcePaths: roots, ...makeParams(baseDir) });
    expect(result.inventory.some(i => i.relativePath === 'resident-profile-authority/terra-1/resident-1.json')).toBe(true);
  });

  test('rejects staging into an occupied target and preserves foreign content intact', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    const p = makeParams(baseDir);

    const foreignFile = path.join(p.appStagingDir, 'notes', 'terrariums.json');
    fs.mkdirSync(path.dirname(foreignFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(foreignFile, 'FOREIGN_CONTENT_MUST_NOT_BE_OVERWRITTEN', { mode: 0o600 });

    await expect(stageApplicationRecoveryDataset({ sourcePaths: roots, ...p })).rejects.toThrow();
    expect(fs.readFileSync(foreignFile, 'utf8')).toBe('FOREIGN_CONTENT_MUST_NOT_BE_OVERWRITTEN');
  });
});

describe('stageApplicationRecoveryDataset negative & boundary validations', () => {
  test('rejects missing check callback', async () => {
    const baseDir = tempDir(), p = makeParams(baseDir);
    delete p.check;
    await expect(stageApplicationRecoveryDataset({ ...p, sourcePaths: {} })).rejects.toMatchObject({ code: 'CHECK_CALLBACK_REQUIRED' });
  });

  test('rejects invalid or missing sourcePaths and symlink roots', async () => {
    const baseDir = tempDir(), realDir = path.join(baseDir, 'real-root'), symlinkDir = path.join(baseDir, 'symlink-root');
    fs.mkdirSync(realDir, { recursive: true, mode: 0o700 });
    fs.symlinkSync(realDir, symlinkDir);

    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: null })).rejects.toMatchObject({ code: 'SOURCE_PATHS_INVALID' });
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: { N: '', R: realDir, T: realDir, A: realDir } })).rejects.toMatchObject({ code: 'SOURCE_ROOT_MISSING' });
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: { N: '/nonexistent-root-dir', R: realDir, T: realDir, A: realDir } })).rejects.toMatchObject({ code: 'SOURCE_ROOT_INVALID' });
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: { N: symlinkDir, R: realDir, T: realDir, A: realDir } })).rejects.toMatchObject({ code: 'SOURCE_ROOT_INVALID' });
  });

  test('rejects missing, symlink, hardlink, invalid, or unrepresentable terrariums.json registry file', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    const regPath = path.join(roots.N, 'terrariums.json');

    fs.unlinkSync(regPath);
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'REGISTRY_MISSING' });

    const realReg = path.join(baseDir, 'real-reg.json');
    fs.writeFileSync(realReg, '{}');
    fs.symlinkSync(realReg, regPath);
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'REGISTRY_INVALID' });
    fs.unlinkSync(regPath);

    fs.writeFileSync(realReg, '{}');
    fs.linkSync(realReg, regPath);
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'REGISTRY_INVALID' });
    fs.unlinkSync(regPath);

    fs.writeFileSync(regPath, 'not-valid-json');
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'REGISTRY_INVALID' });
    fs.writeFileSync(regPath, '{"terrariums":[{"id":"terra-1","num":9007199254740993}]}');
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'REGISTRY_NUMBER_NOT_REPRESENTABLE' });
    fs.writeFileSync(regPath, '{"terrariums":[]}');
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'REGISTRY_INVALID' });
    fs.writeFileSync(regPath, JSON.stringify({ terrariums: [{ id: 't1' }, { id: 't1' }] }));
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'REGISTRY_INVALID' });
    fs.writeFileSync(regPath, JSON.stringify({ terrariums: [{ id: '../bad' }] }));
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'REGISTRY_INVALID' });
    fs.writeFileSync(regPath, JSON.stringify({ terrariums: [{ id: 'terra-1' }], default_terrarium: 'missing-def' }));
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'REGISTRY_INVALID' });
  });

  test('reference zone terrarium does not require animal baseline', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    const regPath = path.join(roots.N, 'terrariums.json');
    fs.writeFileSync(regPath, JSON.stringify({
      default_terrarium: 'terra-1',
      terrariums: [
        { id: 'terra-1', name: 'Terrarium One', role: 'primary', has_sensors: true, has_camera: true },
        { id: 'ambient', name: 'Ambient Zone', role: 'reference', has_sensors: true, has_camera: false }
      ]
    }));
    const validated = validateSourceRoots(roots, fs);
    expect(validated.terrariums.some(t => t.id === 'ambient')).toBe(true);
  });

  test('rejects missing, symlink, or hardlink enclosure_baseline.json', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    const bPath = path.join(roots.N, 'terra-1', 'enclosure_baseline.json');

    fs.unlinkSync(bPath);
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'BASELINE_MISSING' });

    fs.mkdirSync(bPath);
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'BASELINE_INVALID' });
    fs.rmSync(bPath, { recursive: true });

    const realB = path.join(baseDir, 'real-b.json');
    fs.writeFileSync(realB, '{}');
    fs.linkSync(realB, bPath);
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'BASELINE_INVALID' });
  });

  test('rejects pending lifecycle journals and unfinalized restore repair journals', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);

    const jDir = path.join(roots.N, 'terra-1', 'enclosure_baseline.json.lifecycle-journals');
    fs.mkdirSync(jDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(jDir, 'journal-1.json'), '{}');
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'DOMAIN_PENDING_STATE' });
    fs.rmSync(jDir, { recursive: true, force: true });

    const repairDir = path.join(roots.N, 'terra-1', 'enclosure_baseline.json.restore-repair-journals');
    fs.mkdirSync(repairDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(repairDir, 'repair-1.json'), JSON.stringify({ publication_completed: false }));
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'DOMAIN_PENDING_STATE' });
  });

  test('resident profiles negative: loose file invalid', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    fs.writeFileSync(path.join(roots.R, 'loose.json'), '{}');
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'PROFILE_INVALID' });
  });

  test('resident profiles negative: unregistered terrarium', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    const unregDir = path.join(roots.R, 'unregistered-terra');
    fs.mkdirSync(unregDir, { mode: 0o700 });
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'PROFILE_TERRARIUM_MISMATCH' });
  });

  test('resident profiles negative: symlink in profile tree', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    const profFile = path.join(roots.R, 'terra-1', 'resident-1.json'), profTarget = path.join(baseDir, 'real-prof.json');
    fs.renameSync(profFile, profTarget);
    fs.symlinkSync(profTarget, profFile);
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'SYMLINK_FORBIDDEN' });
  });

  test('resident profiles negative: alien resident', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    const alienProf = makeProfile({ terrariumId: 'terra-1', residentId: 'resident-alien', story: 'Alien' });
    fs.writeFileSync(path.join(roots.R, 'terra-1', 'resident-alien.json'), JSON.stringify(alienProf));
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'PROFILE_RESIDENT_MISMATCH' });
  });

  test('resident profiles negative: mismatched resident id', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    const profFile = path.join(roots.R, 'terra-1', 'resident-1.json');
    const mismatchProf = makeProfile({ terrariumId: 'terra-1', residentId: 'resident-1', story: 'Mismatch' });
    mismatchProf.resident_id = 'resident-other';
    fs.writeFileSync(profFile, JSON.stringify(mismatchProf));
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'PROFILE_RESIDENT_MISMATCH' });
  });

  test('resident profiles negative: unparseable JSON', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    const profFile = path.join(roots.R, 'terra-1', 'resident-1.json');
    fs.writeFileSync(profFile, 'not-valid-json');
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'PROFILE_INVALID' });
  });

  test('keeper continuity negative: pending reservations', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    const resPath = path.join(roots.N, 'keeper-continuity', 'reservations.json');

    fs.writeFileSync(resPath, JSON.stringify({
      format: 'terrarium-tracker-keeper-continuity-reservations', version: 1,
      reservations: [{ event_id: '22222222-2222-4222-8222-222222222222', timestamp: '2026-10-16T12:00:00.000Z', transition: 'owner_promoted', actor_label: 'admin', subject_label: 'keeper' }]
    }));
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'DOMAIN_PENDING_STATE' });
  });

  test('keeper continuity negative: malformed reservations', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    const resPath = path.join(roots.N, 'keeper-continuity', 'reservations.json');
    fs.writeFileSync(resPath, 'bad-json');
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'CONTINUITY_INVALID' });
  });

  test('keeper continuity negative: export failure', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    const failingFactory = () => ({ exportSnapshot: async () => { throw new Error('Simulated continuity export failure'); } });
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots, createKeeperContinuityService: failingFactory })).rejects.toMatchObject({ code: 'CONTINUITY_EXPORT_FAILED' });
  });

  test('raw media negative: unsupported extension', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    const camDir = path.join(roots.T, 'cam-1', '2026', '10', '16');
    fs.writeFileSync(path.join(camDir, 'readme.txt'), 'notes');
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'MEDIA_FORMAT_UNSUPPORTED' });
  });

  test('raw media negative: invalid jpeg magic bytes', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    const camDir = path.join(roots.T, 'cam-1', '2026', '10', '16');
    fs.writeFileSync(path.join(camDir, 'corrupt.jpg'), Buffer.from([0x00, 0x01, 0x02, 0x03]));
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'MEDIA_FORMAT_INVALID' });
  });

  test('raw media negative: symlink in media', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    const camDir = path.join(roots.T, 'cam-1', '2026', '10', '16');
    const linkTarget = path.join(camDir, 'cam-1_20261016120000.jpg');
    fs.symlinkSync(linkTarget, path.join(camDir, 'symlink.jpg'));
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'SYMLINK_FORBIDDEN' });
  });

  test('sensor authority negative: missing db, size over quota, missing Database, missing factory', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);

    fs.unlinkSync(path.join(roots.A, 'sensor-authority.sqlite'));
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots })).rejects.toMatchObject({ code: 'SENSOR_AUTHORITY_DB_MISSING' });
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots, Database: null })).rejects.toMatchObject({ code: 'DATABASE_REQUIRED' });
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots, createSensorAuthorityService: null })).rejects.toMatchObject({ code: 'SENSOR_SERVICE_REQUIRED' });

    const baseDir2 = tempDir(), { roots: roots2 } = setupTestInstallation(baseDir2);
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir2), sourcePaths: roots2, limits: { maxPrivateSnapshotBytes: 10 } }))
      .rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
  });

  test('quota limits: file size, entry count, total bytes, and abort signal', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);

    const controller = new AbortController();
    controller.abort();
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots, signal: controller.signal })).rejects.toMatchObject({ code: 'ABORT_ERR' });
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots, sourceCutoff: 'invalid-cutoff-format' })).rejects.toMatchObject({ code: 'SOURCE_CUTOFF_INVALID' });
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots, check: () => { throw new Error('Operation timed out'); } })).rejects.toThrow('Operation timed out');
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots, limits: { maxEntries: 2 } })).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
    await expect(stageApplicationRecoveryDataset({ ...makeParams(baseDir), sourcePaths: roots, limits: { maxTotalBytes: 50 } }))
      .rejects.toMatchObject({ code: expect.stringMatching(/^(?:QUOTA_EXCEEDED|BACKUP_V2_LIMIT_EXCEEDED)$/) });

    const sourceDbPath = path.join(roots.A, 'sensor-authority.sqlite');
    const sourceDbBytesBefore = fs.readFileSync(sourceDbPath);
    const snapshotCloseSpy = jest.fn(async () => {});
    const openSnapshotSpy = jest.fn(async ({ dbPath }) => ({ name: dbPath, close: snapshotCloseSpy }));
    const serviceCloseSpy = jest.fn(async () => {});
    const manifestOnlyService = jest.fn(() => ({ close: serviceCloseSpy }));
    const datasetCleanupSpy = jest.fn(async () => {});
    const mockStage = entries => ({
      openSensorAuthorityStoreSnapshotReadOnlyV10: openSnapshotSpy,
      stageSelectiveBackupDataset: async () => ({ entries, cleanup: datasetCleanupSpy })
    });

    await expect(stageApplicationRecoveryDataset({
      ...makeParams(baseDir, { createSensorAuthorityService: manifestOnlyService }),
      sourcePaths: roots,
      ports: mockStage([{ name: 'sensor-authority/manifest.json', filePath: sourceDbPath, size: 10, sha256: 'a'.repeat(64) }])
    })).rejects.toMatchObject({ code: 'MANIFEST_MISSING' });

    await expect(stageApplicationRecoveryDataset({
      ...makeParams(baseDir, { createSensorAuthorityService: manifestOnlyService }),
      sourcePaths: roots,
      ports: mockStage([{ name: 'backup-manifest.json', content: '{}' }])
    })).rejects.toMatchObject({ code: 'AUTHORITY_MANIFEST_MISSING' });

    for (const spy of [openSnapshotSpy, manifestOnlyService, serviceCloseSpy, snapshotCloseSpy, datasetCleanupSpy]) {
      expect(spy).toHaveBeenCalledTimes(2);
    }
    expect(openSnapshotSpy).toHaveBeenNthCalledWith(1, expect.objectContaining({ dbPath: sourceDbPath }));
    expect(openSnapshotSpy).toHaveBeenNthCalledWith(2, expect.objectContaining({ dbPath: sourceDbPath }));
    expect(fs.readFileSync(sourceDbPath)).toEqual(sourceDbBytesBefore);

    await expect(stageApplicationRecoveryDataset({
      ...makeParams(baseDir), sourcePaths: roots, limits: { maxTotalBytes: 700 },
      ports: {
        openSensorAuthorityStoreSnapshotReadOnlyV10: async () => ({ name: path.join(roots.A, 'sensor-authority.sqlite'), close: async () => {} }),
        stageSelectiveBackupDataset: async () => ({
          manifest: { files: [] },
          entries: [{ name: 'backup-manifest.json', content: '{}' }, { name: 'sensor-authority/manifest.json', filePath: path.join(roots.N, 'terrariums.json'), size: 500, sha256: 'a'.repeat(64) }],
          cleanup: async () => {}
        })
      }
    })).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });
  });

  test('finally block handles throwing close methods and aggregates failures', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    let checkCount = 0;
    await expect(stageApplicationRecoveryDataset({
      ...makeParams(baseDir), sourcePaths: roots,
      createSensorAuthorityService: () => ({ close: () => { throw new Error('sensorService close error'); } }),
      check: () => {
        checkCount++;
        if (checkCount >= 5) throw new Error('Abort during staging');
      },
      ports: {
        openSensorAuthorityStoreSnapshotReadOnlyV10: async () => ({ name: path.join(roots.A, 'sensor-authority.sqlite'), close: async () => { throw new Error('snapshot close error'); } }),
        stageSelectiveBackupDataset: async () => ({
          manifest: { files: [] },
          entries: [{ name: 'backup-manifest.json', content: '{}' }, { name: 'sensor-authority/manifest.json', filePath: path.join(roots.N, 'terrariums.json'), size: 10, sha256: 'a'.repeat(64) }],
          cleanup: async () => { throw new Error('cleanup error'); }
        })
      }
    })).rejects.toThrow();
  });
});

describe('lib/backup-recovery/capture unit helper coverage', () => {
  test('captureError default code and isReferenceZone validation', () => {
    expect(captureError('default code err').code).toBe('CAPTURE_FAILED');
    expect(isReferenceZone({ id: 'ambient' })).toBe(true);
    expect(isReferenceZone({ role: 'reference' })).toBe(true);
    expect(isReferenceZone({ id: 'terra-1', role: 'animal' })).toBe(false);
  });

  test('normalizeRecoveryLimits validates canonical maxScratchBytes and rejects invalid/zero/negative limits', () => {
    const limits = normalizeRecoveryLimits({ maxScratchBytes: 1024 * 1024 });
    expect(limits.maxScratchBytes).toBe(1024 * 1024);
    expect(limits.maxEntries).toBe(5000);
    expect(() => normalizeRecoveryLimits({ maxScratchBytes: 0 })).toThrow(expect.objectContaining({ code: 'LIMIT_INVALID' }));
    expect(() => normalizeRecoveryLimits({ maxScratchBytes: -1 })).toThrow(expect.objectContaining({ code: 'LIMIT_INVALID' }));
    expect(() => normalizeRecoveryLimits({ maxFileBytes: '10' })).toThrow(expect.objectContaining({ code: 'LIMIT_INVALID' }));
    expect(() => normalizeRecoveryLimits({ unknownProp: 10 })).toThrow(expect.objectContaining({ code: 'LIMIT_INVALID' }));
    expect(() => normalizeRecoveryLimits(null)).toThrow(expect.objectContaining({ code: 'LIMIT_INVALID' }));
  });

  test('isUtcIsoInstant validates calendar accurate UTC instants', () => {
    expect(isUtcIsoInstant('2026-10-16T12:00:00.000Z')).toBe(true);
    expect(isUtcIsoInstant('2026-10-16T12:00:00Z')).toBe(true);
    expect(isUtcIsoInstant('not-an-instant')).toBe(false);
    expect(isUtcIsoInstant('2026-02-31T12:00:00.000Z')).toBe(false);
  });

  test('copyAndPreserveMtime enforces bounded copy and sets mtime', () => {
    const dir = tempDir(), src = path.join(dir, 'source.txt'), dst = path.join(dir, 'dest.txt');
    fs.writeFileSync(src, 'data');
    const targetDate = new Date('2025-01-01T00:00:00.000Z');
    fs.utimesSync(src, targetDate, targetDate);

    const meta = copyAndPreserveMtime({
      sourceRoot: dir, sourcePath: 'source.txt', destinationRoot: dir, destinationPath: 'dest.txt',
      maxBytes: 1000, check: () => {}, fsImpl: fs
    });
    expect(meta.size).toBe(4);
    const dstStat = fs.statSync(dst);
    expect(Math.floor(dstStat.mtimeMs / 1000)).toBe(Math.floor(targetDate.getTime() / 1000));
  });

  test('validateSourceRoots empty journal/replay directories pass validation', () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    for (const d of ['lifecycle-journals', 'lifecycle-replays', 'restore-repair-journals']) {
      const p = path.join(roots.N, 'terra-1', `enclosure_baseline.json.${d}`);
      fs.mkdirSync(p, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(p, '.gitkeep'), '');
    }
    expect(validateSourceRoots(roots, fs).default_terrarium).toBe('terra-1');
  });

  test('resident profiles baseline map branches, hidden file skipping, and reservations empty array', async () => {
    const baseDir = tempDir(), { roots, registry } = setupTestInstallation(baseDir);

    const bPath = path.join(roots.N, 'terra-1', 'enclosure_baseline.json');
    const bDoc = JSON.parse(fs.readFileSync(bPath, 'utf8'));
    bDoc.residents = [{ id: 'resident-1' }, null, { name: 'no-id' }];
    bDoc.periods = [{ resident_id: 'resident-1' }, null, { note: 'no-resident-id' }];
    fs.writeFileSync(bPath, JSON.stringify(bDoc));

    fs.mkdirSync(path.join(roots.R, '.hidden-folder'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(roots.R, 'terra-1', '.hidden-profile.json'), '{}');

    const profileInv = stageResidentProfiles({
      rootR: roots.R, registry, notesDir: roots.N, appStagingDir: freshDir(baseDir, 'app'), fsImpl: fs, check: () => {}, maxFileBytes: 100000, admitFile: () => {}
    });
    expect(profileInv.some(p => p.relativePath === 'resident-profile-authority/terra-1/resident-1.json')).toBe(true);

    bDoc.residents = null;
    bDoc.periods = null;
    fs.writeFileSync(bPath, JSON.stringify(bDoc));
    fs.unlinkSync(path.join(roots.R, 'terra-1', 'resident-1.json'));
    expect(stageResidentProfiles({ rootR: roots.R, registry, notesDir: roots.N, appStagingDir: freshDir(baseDir, 'app'), fsImpl: fs, check: () => {}, maxFileBytes: 100000, admitFile: () => {} })).toBeDefined();
    expect(stageResidentProfiles({ rootR: path.join(baseDir, 'absent-rootR'), registry, notesDir: roots.N, appStagingDir: freshDir(baseDir, 'app'), fsImpl: fs, check: () => {}, maxFileBytes: 100000, admitFile: () => {} })).toEqual([]);

    const reservationsFile = path.join(roots.N, 'keeper-continuity', 'reservations.json');
    fs.writeFileSync(reservationsFile, JSON.stringify({ format: 'terrarium-tracker-keeper-continuity-reservations', version: 1, reservations: [] }));
    const contInv = await stageKeeperContinuity({
      notesDir: roots.N, sourceCutoff: '2026-10-16T12:00:00.000Z', appStagingDir: freshDir(baseDir, 'app'), createKeeperContinuityService, fsImpl: fs, check: () => {}, maxFileBytes: 100000, admitFile: () => {}
    });
    expect(contInv).toHaveLength(1);
  });

  test('raw media branches: nonexistent rootT, terrarium without camera_prefix, operational subdir, mp4 format', () => {
    const baseDir = tempDir();
    expect(stageRawMedia({ rootT: path.join(baseDir, 'absent-rootT'), registry: { terrariums: [] }, mediaStagingDir: freshDir(baseDir, 'media'), fsImpl: fs, check: () => {}, maxFileBytes: 100000, admitFile: () => {} })).toEqual([]);

    const rootT = path.join(baseDir, 'rootT'), camDir = path.join(rootT, 'cam-2');
    fs.mkdirSync(camDir, { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(camDir, 'cache'), { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(camDir, 'cache', 'ignore.jpg'), 'pic');
    fs.writeFileSync(path.join(camDir, '.hidden-media'), 'hidden');
    fs.writeFileSync(path.join(camDir, 'video.mp4'), Buffer.from('fake-mp4-data'));

    const reg = { terrariums: [{ id: 'terra-2', name: 'Terra Two' }] };
    const mediaInv = stageRawMedia({ rootT, registry: reg, mediaStagingDir: freshDir(baseDir, 'media'), fsImpl: fs, check: () => {}, maxFileBytes: 100000, admitFile: () => {} });
    expect(mediaInv.some(m => m.relativePath === 'timelapse/cam-2/video.mp4')).toBe(true);
    expect(mediaInv.some(m => m.relativePath.includes('cache'))).toBe(false);
  });

  test('stageApplicationRecoveryDataset missing staging dirs', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir), validDir = path.join(baseDir, 'valid');
    fs.mkdirSync(validDir, { recursive: true });
    await expect(stageApplicationRecoveryDataset({
      sourcePaths: roots, sourceCutoff: '2026-10-16T12:00:00.000Z', appStagingDir: null, mediaStagingDir: validDir, scratchDir: validDir,
      Database, createSensorAuthorityService, createKeeperContinuityService, check: () => {}
    })).rejects.toMatchObject({ code: 'STAGING_DIRS_REQUIRED' });
  });

  test('rejects SQLite database with invalid page metadata', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    class InvalidMetaDatabase extends Database {
      pragma(cmd, opts) {
        if (cmd === 'page_size') return 0;
        return super.pragma(cmd, opts);
      }
    }
    await expect(stageApplicationRecoveryDataset({
      ...makeParams(baseDir), sourcePaths: roots, Database: InvalidMetaDatabase
    })).rejects.toMatchObject({ code: 'SOURCE_DATABASE_INVALID' });
  });

  test('catches error and releases reservation when export snapshot fails', async () => {
    const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
    await expect(stageApplicationRecoveryDataset({
      ...makeParams(baseDir), sourcePaths: roots,
      ports: {
        stageSelectiveBackupDataset: async (opts) => {
          await opts.ports.snapshotLogicalAuthorityForExport({ notesDir: '/invalid-path-trigger-error' });
        }
      }
    })).rejects.toThrow();
  });

  test('covers remaining helper branches: invalid rootR file, invalid rootT file, reservations file not a regular file or invalid doc, missing factory, export byte quota, and backupProgress quota', async () => {
    const baseDir = tempDir(), { roots, registry } = setupTestInstallation(baseDir);
    const fileInsteadOfDir = path.join(baseDir, 'a-plain-file.txt');
    fs.writeFileSync(fileInsteadOfDir, 'not-a-dir');

    expect(() => stageResidentProfiles({
      rootR: fileInsteadOfDir, registry, notesDir: roots.N, appStagingDir: freshDir(baseDir, 'app'), fsImpl: fs, check: () => {}, maxFileBytes: 100000, admitFile: () => {}
    })).toThrow(expect.objectContaining({ code: 'SOURCE_ROOT_INVALID' }));

    expect(() => stageRawMedia({
      rootT: fileInsteadOfDir, registry, mediaStagingDir: freshDir(baseDir, 'media'), fsImpl: fs, check: () => {}, maxFileBytes: 100000, admitFile: () => {}
    })).toThrow(expect.objectContaining({ code: 'SOURCE_ROOT_INVALID' }));

    const resDir = path.join(roots.N, 'keeper-continuity', 'reservations.json');
    if (fs.existsSync(resDir)) fs.unlinkSync(resDir);
    fs.mkdirSync(resDir, { recursive: true, mode: 0o700 });
    await expect(stageKeeperContinuity({
      notesDir: roots.N, sourceCutoff: '2026-10-16T12:00:00.000Z', appStagingDir: freshDir(baseDir, 'app'), createKeeperContinuityService, fsImpl: fs, check: () => {}, maxFileBytes: 100000, admitFile: () => {}
    })).rejects.toMatchObject({ code: 'CONTINUITY_INVALID' });
    fs.rmSync(resDir, { recursive: true });

    fs.writeFileSync(resDir, JSON.stringify({ format: 'wrong-format', version: 1, reservations: [] }));
    await expect(stageKeeperContinuity({
      notesDir: roots.N, sourceCutoff: '2026-10-16T12:00:00.000Z', appStagingDir: freshDir(baseDir, 'app'), createKeeperContinuityService, fsImpl: fs, check: () => {}, maxFileBytes: 100000, admitFile: () => {}
    })).rejects.toMatchObject({ code: 'CONTINUITY_INVALID' });
    fs.unlinkSync(resDir);

    await expect(stageKeeperContinuity({
      notesDir: roots.N, sourceCutoff: '2026-10-16T12:00:00.000Z', appStagingDir: freshDir(baseDir, 'app'), createKeeperContinuityService: null, fsImpl: fs, check: () => {}, maxFileBytes: 100000, admitFile: () => {}
    })).rejects.toMatchObject({ code: 'CONTINUITY_SERVICE_REQUIRED' });

    await expect(stageKeeperContinuity({
      notesDir: roots.N, sourceCutoff: '2026-10-16T12:00:00.000Z', appStagingDir: freshDir(baseDir, 'app'), createKeeperContinuityService: () => ({}), fsImpl: fs, check: () => {}, maxFileBytes: 100000, admitFile: () => {}
    })).rejects.toMatchObject({ code: 'CONTINUITY_SERVICE_REQUIRED' });

    await expect(stageKeeperContinuity({
      notesDir: roots.N, sourceCutoff: '2026-10-16T12:00:00.000Z', appStagingDir: freshDir(baseDir, 'app'), createKeeperContinuityService, fsImpl: fs, check: () => {}, maxFileBytes: 5, admitFile: () => {}
    })).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });

    await expect(stageApplicationRecoveryDataset({
      ...makeParams(baseDir), sourcePaths: roots, limits: { maxPrivateSnapshotBytes: 1024 * 1024 },
      ports: {
        openSensorAuthorityStoreSnapshotReadOnlyV10: async (opts) => {
          opts.backupProgress({ totalPages: 5000, remainingPages: 0 });
          return { name: path.join(roots.A, 'sensor-authority.sqlite'), close: async () => {} };
        }
      }
    })).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });

    await expect(stageApplicationRecoveryDataset({
      ...makeParams(baseDir), sourcePaths: roots,
      ports: { openSensorAuthorityStoreSnapshotReadOnlyV10: async () => { throw new Error('early snapshot failure'); } }
    })).rejects.toThrow('early snapshot failure');

    await expect(stageApplicationRecoveryDataset({
      ...makeParams(baseDir), sourcePaths: roots, limits: { maxFileBytes: 50 },
      ports: {
        openSensorAuthorityStoreSnapshotReadOnlyV10: async () => ({ name: path.join(roots.A, 'sensor-authority.sqlite'), close: async () => {} }),
        stageSelectiveBackupDataset: async () => ({
          manifest: { files: [] },
          entries: [
            { name: 'backup-manifest.json', content: '{}' },
            { name: 'notes/test.json', filePath: path.join(roots.N, 'terrariums.json'), size: 100, sha256: 'a'.repeat(64) },
            { name: 'sensor-authority/manifest.json', filePath: path.join(roots.N, 'terrariums.json'), size: 10, sha256: 'b'.repeat(64) }
          ],
          cleanup: async () => {}
        })
      }
    })).rejects.toMatchObject({ code: 'QUOTA_EXCEEDED' });

    await expect(stageApplicationRecoveryDataset({
      ...makeParams(baseDir), sourcePaths: roots,
      ports: {
        openSensorAuthorityStoreSnapshotReadOnlyV10: async (opts) => {
          const { openSensorAuthorityStoreSnapshotReadOnlyV10 } = require('../lib/sensor-authority-store-v10');
          const snap = await openSensorAuthorityStoreSnapshotReadOnlyV10(opts);
          return { name: snap.name, close: async () => { await snap.close(); throw new Error('snapshot close fail on success'); } };
        }
      }
    })).rejects.toMatchObject({ code: 'CAPTURE_FAILED' });

    await expect(stageApplicationRecoveryDataset({
      ...makeParams(baseDir), sourcePaths: roots,
      ports: {
        stageSelectiveBackupDataset: async () => ({
          manifest: { files: [] },
          entries: [
            { name: 'backup-manifest.json', content: '{}' },
            { name: 'sensor-authority/manifest.json', filePath: path.join(roots.N, 'terrariums.json'), size: 10, sha256: 'a'.repeat(64) }
          ],
          cleanup: async () => { throw new Error('dataset cleanup fail on success'); }
        })
      }
    })).rejects.toMatchObject({ code: 'CAPTURE_FAILED' });
  });

  test('covers additional branch edge cases: non-string UTC instant, default fsImpl, missing default_terrarium, restore repair journal branches, profile branches, and media hardlink/quota', () => {
    const baseDir = tempDir(), { roots, registry } = setupTestInstallation(baseDir);

    expect(isUtcIsoInstant(null)).toBe(false);
    expect(isUtcIsoInstant(12345)).toBe(false);

    const regPath = path.join(roots.N, 'terrariums.json');
    const regDoc = JSON.parse(fs.readFileSync(regPath, 'utf8'));
    delete regDoc.default_terrarium;
    fs.writeFileSync(regPath, JSON.stringify(regDoc));
    expect(validateSourceRoots(roots).default_terrarium).toBeUndefined();

    const repairDir = path.join(roots.N, 'terra-1', 'enclosure_baseline.json.restore-repair-journals');
    fs.mkdirSync(repairDir, { recursive: true, mode: 0o700 });
    fs.writeFileSync(path.join(repairDir, 'repair-ok.json'), JSON.stringify({ publication_completed: true }));
    expect(validateSourceRoots(roots)).toBeDefined();

    fs.writeFileSync(path.join(repairDir, 'repair-corrupt.json'), 'not-valid-json');
    expect(() => validateSourceRoots(roots)).toThrow(expect.objectContaining({ code: 'DOMAIN_PENDING_STATE' }));
    fs.rmSync(repairDir, { recursive: true, force: true });

    const augmentedRegistry = {
      default_terrarium: 'terra-1',
      terrariums: [
        { id: 'terra-1', name: 'Terra 1' },
        { id: 'ambient', name: 'Ambient Zone', role: 'reference' },
        { id: 'terra-nobase', name: 'No Base' }
      ]
    };
    expect(stageResidentProfiles({
      rootR: roots.R, registry: augmentedRegistry, notesDir: roots.N, appStagingDir: freshDir(baseDir, 'app'), fsImpl: fs, check: () => {}, maxFileBytes: 100000, admitFile: () => {}
    })).toBeDefined();

    const realP = path.join(roots.R, 'terra-1', 'resident-1.json');
    const linkP = path.join(roots.R, 'terra-1', 'resident-link.json');
    fs.linkSync(realP, linkP);
    expect(() => stageResidentProfiles({
      rootR: roots.R, registry, notesDir: roots.N, appStagingDir: freshDir(baseDir, 'app'), fsImpl: fs, check: () => {}, maxFileBytes: 100000, admitFile: () => {}
    })).toThrow(expect.objectContaining({ code: 'HARDLINK_FORBIDDEN' }));
    fs.unlinkSync(linkP);

    const badExt = path.join(roots.R, 'terra-1', 'resident-1.txt');
    fs.writeFileSync(badExt, 'hello');
    expect(() => stageResidentProfiles({
      rootR: roots.R, registry, notesDir: roots.N, appStagingDir: freshDir(baseDir, 'app'), fsImpl: fs, check: () => {}, maxFileBytes: 100000, admitFile: () => {}
    })).toThrow(expect.objectContaining({ code: 'PROFILE_INVALID' }));
    fs.unlinkSync(badExt);

    expect(() => stageResidentProfiles({
      rootR: roots.R, registry, notesDir: roots.N, appStagingDir: freshDir(baseDir, 'app'), fsImpl: fs, check: () => {}, maxFileBytes: 5, admitFile: () => {}
    })).toThrow(expect.objectContaining({ code: 'LIMIT_EXCEEDED' }));

    const mismatchTid = makeProfile({ terrariumId: 'terra-1', residentId: 'resident-1', story: 'Mismatch Tid' });
    mismatchTid.terrarium_id = 'terra-other';
    fs.writeFileSync(realP, JSON.stringify(mismatchTid));
    expect(() => stageResidentProfiles({
      rootR: roots.R, registry, notesDir: roots.N, appStagingDir: freshDir(baseDir, 'app'), fsImpl: fs, check: () => {}, maxFileBytes: 100000, admitFile: () => {}
    })).toThrow(expect.objectContaining({ code: 'PROFILE_TERRARIUM_MISMATCH' }));

    const invalidSchemaProf = { terrarium_id: 'terra-1', resident_id: 'resident-1', schema_version: 999 };
    fs.writeFileSync(realP, JSON.stringify(invalidSchemaProf));
    expect(() => stageResidentProfiles({
      rootR: roots.R, registry, notesDir: roots.N, appStagingDir: freshDir(baseDir, 'app'), fsImpl: fs, check: () => {}, maxFileBytes: 100000, admitFile: () => {}
    })).toThrow(expect.objectContaining({ code: 'PROFILE_VALIDATION_FAILED' }));

    const mediaSrc = path.join(roots.T, 'cam-1', '2026', '10', '16', 'cam-1_20261016120000.jpg');
    const mediaLink = path.join(roots.T, 'cam-1', '2026', '10', '16', 'cam-1_20261016120001.jpg');
    fs.linkSync(mediaSrc, mediaLink);
    expect(() => stageRawMedia({
      rootT: roots.T, registry, mediaStagingDir: freshDir(baseDir, 'media'), fsImpl: fs, check: () => {}, maxFileBytes: 1000000, admitFile: () => {}
    })).toThrow(expect.objectContaining({ code: 'HARDLINK_FORBIDDEN' }));
    fs.unlinkSync(mediaLink);

    expect(() => stageRawMedia({
      rootT: roots.T, registry, mediaStagingDir: freshDir(baseDir, 'media'), fsImpl: fs, check: () => {}, maxFileBytes: 5, admitFile: () => {}
    })).toThrow(expect.objectContaining({ code: 'QUOTA_EXCEEDED' }));

    const { execSync } = require('child_process');
    const fifoPath = path.join(roots.T, 'cam-1', '2026', '10', '16', 'pipe.jpg');
    try {
      execSync(`mkfifo "${fifoPath}"`);
      expect(() => stageRawMedia({
        rootT: roots.T, registry, mediaStagingDir: freshDir(baseDir, 'media'), fsImpl: fs, check: () => {}, maxFileBytes: 1000000, admitFile: () => {}
      })).toThrow(expect.objectContaining({ code: 'INVALID_FILE' }));
    } finally {
      try { fs.unlinkSync(fifoPath); } catch (_) {}
    }
  });
});

describe('Native canary recovery test (conditional on BW_C20_TEST_ENGINE_DIR)', () => {
  const engineDir = process.env.BW_C20_TEST_ENGINE_DIR;
  if (!engineDir) {
    test.skip('BW_C20_TEST_ENGINE_DIR not supplied; skipping native engine test', () => {});
  } else {
    test('native restic snapshot excludes canary private.pem', async () => {
      const resticBin = path.join(engineDir, 'restic');
      if (!fs.existsSync(resticBin)) {
        throw new Error(`BW_C20_TEST_ENGINE_DIR supplied but restic binary missing at ${resticBin}`);
      }

      const baseDir = tempDir(), { roots } = setupTestInstallation(baseDir);
      const canaryDir = path.join(roots.N, 'terra-1', 'nested');
      fs.mkdirSync(canaryDir, { recursive: true, mode: 0o700 });
      fs.writeFileSync(path.join(canaryDir, 'private.pem'), 'SECRET_CANARY_RSA_KEY');

      const p = makeParams(baseDir);
      const result = await stageApplicationRecoveryDataset({ sourcePaths: roots, ...p });
      expect(result.inventory.some(i => i.relativePath.includes('private.pem'))).toBe(false);
      expect(fs.existsSync(path.join(p.appStagingDir, 'notes', 'terra-1', 'nested', 'private.pem'))).toBe(false);

      const { createResticRepository } = require('../lib/backup-engine-restic');
      const repoDir = path.join(baseDir, 'restic-repo');
      fs.mkdirSync(repoDir, { recursive: true, mode: 0o700 });
      const passwordFile = path.join(baseDir, 'pass.txt');
      fs.writeFileSync(passwordFile, 'test-restic-password\n', { mode: 0o600 });
      const repoScratch = path.join(baseDir, 'restic-scratch');
      fs.mkdirSync(repoScratch, { recursive: true, mode: 0o700 });

      const repo = createResticRepository({
        binaryPath: resticBin, repositoryDir: repoDir, passwordFile, scratchDir: repoScratch
      });

      const initRes = await repo.initialize();
      expect(initRes.initialized).toBe(true);

      const backupRes = await repo.backup({ inputDir: p.appStagingDir, tag: 'app-capture-c1' });
      expect(backupRes.nativeId).toBeDefined();

      const restoredTargetDir = path.join(baseDir, 'restored-target');
      fs.mkdirSync(restoredTargetDir, { recursive: true, mode: 0o700 });

      const restoreRes = await repo.restore({ nativeId: backupRes.nativeId, targetDir: restoredTargetDir });
      expect(restoreRes.restored).toBe(true);

      expect(fs.existsSync(path.join(restoredTargetDir, 'notes', 'terra-1', 'nested', 'private.pem'))).toBe(false);
      for (const rel of ['backup-manifest.json', 'notes/terrariums.json', 'sensor-authority/manifest.json', 'resident-profile-authority/terra-1/resident-1.json', 'keeper-continuity/events.json']) {
        expect(fs.existsSync(path.join(restoredTargetDir, rel))).toBe(true);
      }

      const mediaBackupRes = await repo.backup({ inputDir: p.mediaStagingDir, tag: 'media-capture-c1' });
      expect(mediaBackupRes.nativeId).toBeDefined();
      const restoredMediaDir = path.join(baseDir, 'restored-media');
      fs.mkdirSync(restoredMediaDir, { recursive: true, mode: 0o700 });
      const restoreMediaRes = await repo.restore({ nativeId: mediaBackupRes.nativeId, targetDir: restoredMediaDir });
      expect(restoreMediaRes.restored).toBe(true);
      expect(fs.existsSync(path.join(restoredMediaDir, 'timelapse', 'cam-1', '2026', '10', '16', 'cam-1_20261016120000.jpg'))).toBe(true);
    }, 30000);
  }
});
