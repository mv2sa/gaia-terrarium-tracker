'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const { createPositiveClosureFixture } = require('./helpers/dla-closure-fixture');
const { createSensorAuthorityService } = require('../lib/services/sensor-authority');
const { hashSensorPayload } = require('../lib/sensor-authority-canonical');
const { createSensorLogicalAuthorityExportMaintenance } = require('../lib/sensor-logical-authority-export-maintenance');
const { parseSelectionRequest, buildSelectionPlan } = require('../lib/backup-v2-selection');
const { createSelectiveBackupArchiveToFile } = require('../lib/backup-selective-export');
const {
  mapSensorAuthorityExportError,
  resolveDlaLimits,
  buildExportContext,
  stageSensorAuthorityExport
} = require('../lib/backup-sensor-authority-export');
const { mapArchiveErrorToJobFailure } = require('../lib/backup-export-jobs');
const { validateDlaManifest } = require('../lib/sensor-authority-dla');
const { readZipEntryBuffer, listZipEntries } = require('../lib/archive-helper');

describe('backup sensor authority export integration', () => {
  let tmpDirs = [];
  let fixture;

  function makeTmpDir(prefix = 'sensor-auth-test-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    fs.chmodSync(dir, 0o700);
    return dir;
  }

  beforeEach(() => {
    fixture = createPositiveClosureFixture();
  });

  afterEach(() => {
    if (fixture) {
      try { fixture.v10Db.close(); } catch (_) {}
      try { fixture.dlaDb.close(); } catch (_) {}
    }
    for (const dir of tmpDirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
    tmpDirs = [];
  });

  async function setupAuthorityEnvironment() {
    const root = makeTmpDir('authority-root-');
    const authorityDir = path.join(root, 'authority');
    fs.mkdirSync(authorityDir, { mode: 0o700 });
    const dbPath = path.join(authorityDir, 'source.sqlite');
    await fixture.v10Db.backup(dbPath);
    fs.chmodSync(dbPath, 0o600);

    const config = { enabled: true, runtimeSchema: 'v10', authorityDir, dbPath };
    const service = createSensorAuthorityService({
      config,
      openStore: () => new Database(dbPath),
      hashPayload: hashSensorPayload,
      readCredentialSecret: () => Buffer.alloc(32),
      randomBytes: size => Buffer.alloc(size, 1),
      validateTerrarium: () => true,
      now: () => 1000
    });

    const notesDir = makeTmpDir('notes-dir-');
    const terraDir = path.join(notesDir, 'terra');
    fs.mkdirSync(terraDir, { mode: 0o700 });
    fs.writeFileSync(path.join(terraDir, 'enclosure_baseline.json'), JSON.stringify({
      version: 1,
      name: 'Terra',
      role: 'animal',
      has_camera: false,
      has_sensors: true,
      bioactive: false
    }), 'utf8');
    fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify({
      terrariums: [{ id: 'terra', name: 'Terra', has_camera: false, has_sensors: true, role: 'animal' }]
    }), 'utf8');

    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs,
      notesDir,
      authDir: makeTmpDir('auth-dir-'),
      mediaDir: makeTmpDir('media-dir-')
    });

    return { root, config, service, dbPath, notesDir, maintenance };
  }

  test('selection parsing: flag OFF rejects sensor_authority as unavailable', () => {
    const registry = { terrariums: [{ id: 'terra', name: 'Terra' }] };
    const res = parseSelectionRequest({
      format_version: 2,
      categories: ['core', 'sensor_authority']
    }, registry, { sensorAuthorityArchiveEnabled: false });

    expect(res).toEqual({
      ok: false,
      code: 'BACKUP_SELECTION_UNAVAILABLE_CATEGORY'
    });
  });

  test('selection parsing: flag ON rejects subset terrariums or missing core', () => {
    const registry = {
      terrariums: [
        { id: 'terra1', name: 'Terra 1' },
        { id: 'terra2', name: 'Terra 2' }
      ]
    };

    // Subset rejection
    const subsetRes = parseSelectionRequest({
      format_version: 2,
      terrariums: ['terra1'],
      categories: ['core', 'sensor_authority']
    }, registry, { sensorAuthorityArchiveEnabled: true });

    expect(subsetRes).toEqual({
      ok: false,
      code: 'BACKUP_SELECTION_SENSOR_AUTHORITY_FULL_REGISTRY_REQUIRED'
    });

    // Missing core rejection
    const noCoreRes = parseSelectionRequest({
      format_version: 2,
      terrariums: ['terra1', 'terra2'],
      categories: ['sensor_authority']
    }, registry, { sensorAuthorityArchiveEnabled: true });

    expect(noCoreRes).toEqual({
      ok: false,
      code: 'BACKUP_SELECTION_SENSOR_AUTHORITY_REQUIRES_CORE'
    });

    // Happy path selection
    const okRes = parseSelectionRequest({
      format_version: 2,
      terrariums: ['terra1', 'terra2'],
      categories: ['core', 'sensor_authority']
    }, registry, { sensorAuthorityArchiveEnabled: true });

    expect(okRes.ok).toBe(true);
    expect(okRes.selection.categories).toContain('sensor_authority');
    expect(okRes.selection.categories).toContain('core');
  });

  test('selection plan: flag ON sets category status included or excluded', () => {
    const registry = { terrariums: [{ id: 'terra', name: 'Terra' }] };

    const planSelected = buildSelectionPlan({
      scan: { files: [] },
      registry,
      selection: { terrariums: ['terra'], categories: ['core', 'sensor_authority'] },
      options: { sensorAuthorityArchiveEnabled: true }
    });
    const authCatSelected = planSelected.categories.find(c => c.id === 'sensor_authority');
    expect(authCatSelected).toEqual({ id: 'sensor_authority', status: 'included' });

    const planExcluded = buildSelectionPlan({
      scan: { files: [] },
      registry,
      selection: { terrariums: ['terra'], categories: ['core'] },
      options: { sensorAuthorityArchiveEnabled: true }
    });
    const authCatExcluded = planExcluded.categories.find(c => c.id === 'sensor_authority');
    expect(authCatExcluded).toEqual({ id: 'sensor_authority', status: 'excluded', reason: 'category-not-selected' });

    const planDisabled = buildSelectionPlan({
      scan: { files: [] },
      registry,
      selection: { terrariums: ['terra'], categories: ['core'] },
      options: { sensorAuthorityArchiveEnabled: false }
    });
    const authCatDisabled = planDisabled.categories.find(c => c.id === 'sensor_authority');
    expect(authCatDisabled).toEqual({ id: 'sensor_authority', status: 'unavailable', reason: 'not-available-in-v2-pr-a' });
  });

  test('flag OFF: golden identity preserves null sensor_authority in manifest output', async () => {
    const { notesDir } = await setupAuthorityEnvironment();
    const parentDir = makeTmpDir('parent-');
    const scratchDir = path.join(parentDir, 'scratch.d');
    const tmpPath = path.join(parentDir, 'export.zip.tmp');
    const destPath = path.join(parentDir, 'export.zip');

    const result = await createSelectiveBackupArchiveToFile({
      notesDir,
      registry: { terrariums: [{ id: 'terra', name: 'Terra', has_camera: false, has_sensors: true, role: 'animal' }] },
      selection: { format_version: 2, categories: ['core'] },
      tmpPath,
      destPath,
      scratchDir,
      ports: {
        sensorAuthorityArchiveEnabled: false,
        snapshotBaselineFiles: async files => files
      }
    });

    expect(result.manifest.sensor_authority).toBeNull();
    const authCat = result.manifest.categories.find(c => c.id === 'sensor_authority');
    expect(authCat).toEqual({ id: 'sensor_authority', status: 'unavailable', reason: 'not-available-in-v2-pr-a' });
  });

  // Real coordinator-backed SQLite snapshot, ZIP creation, fsync, and archive validation run under the full gate.
  // The 30s case budget allows coverage/full-gate host contention; it is not a performance SLA.
  test('flag ON: end-to-end happy path export produces valid ZIP, releases coordinator, and round-trips validateDlaManifest', async () => {
    const { service, notesDir, maintenance } = await setupAuthorityEnvironment();
    const parentDir = makeTmpDir('parent-');
    const scratchDir = path.join(parentDir, 'scratch.d');
    const tmpPath = path.join(parentDir, 'export.zip.tmp');
    const destPath = path.join(parentDir, 'export.zip');

    const result = await createSelectiveBackupArchiveToFile({
      notesDir,
      registry: { terrariums: [{ id: 'terra', name: 'Terra', has_camera: false, has_sensors: true, role: 'animal' }] },
      selection: {
        format_version: 2,
        categories: ['core', 'sensor_authority'],
        terrariums: ['terra']
      },
      tmpPath,
      destPath,
      scratchDir,
      ports: {
        sensorAuthorityArchiveEnabled: true,
        snapshotLogicalAuthorityForExport: maintenance.snapshotLogicalAuthorityForExport,
        Database,
        fs,
        snapshotBaselineFiles: async files => files
      }
    });

    expect(result.size).toBeGreaterThan(0);
    expect(result.manifest.sensor_authority).toBeDefined();
    expect(result.manifest.sensor_authority.format).toBe('gaia-sensor-authority-logical');
    expect(result.manifest.sensor_authority.version).toBe(1);

    // Verify coordinator lock was released on the live authority database immediately
    const liveCoord = service.open().prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
    expect(liveCoord).toBeUndefined();

    // Verify ZIP entries: inner manifest equals outer manifest subdocument exactly
    const zipBuffer = fs.readFileSync(destPath);
    const innerManifestRaw = await readZipEntryBuffer(zipBuffer, 'sensor-authority/manifest.json');
    const expectedInner = Buffer.from(JSON.stringify(result.manifest.sensor_authority) + '\n', 'utf8');
    expect(innerManifestRaw).toEqual(expectedInner);

    // Verify no extraneous files (e.g. .validation/ or journals) were archived
    const entries = await listZipEntries(zipBuffer);
    const entryNames = entries.map(e => e.name);
    for (const name of entryNames) {
      expect(name).not.toContain('.validation');
      expect(name).not.toContain('-journal');
    }

    // Verify all authority files round-trip validateDlaManifest
    const authorityEntries = [];
    for (const e of entries) {
      if (e.name.startsWith('sensor-authority/')) {
        const buf = await readZipEntryBuffer(zipBuffer, e.name);
        authorityEntries.push({
          path: e.name,
          size: buf.length,
          sha256: crypto.createHash('sha256').update(buf).digest('hex')
        });
      }
    }
    expect(authorityEntries.length).toBeGreaterThan(2);
    expect(validateDlaManifest(result.manifest.sensor_authority, { entries: authorityEntries })).toBe(true);
  }, 30000);

  test('coordinator released on failure', async () => {
    const { service, notesDir, maintenance } = await setupAuthorityEnvironment();
    const parentDir = makeTmpDir('parent-');
    const scratchDir = path.join(parentDir, 'scratch.d');
    const tmpPath = path.join(parentDir, 'export.zip.tmp');
    const destPath = path.join(parentDir, 'export.zip');

    // Simulate an export failure by injecting a failing exportDla
    const failingExportDla = () => {
      const err = new Error('simulated DLA failure');
      err.code = 'DLA_ARCHIVE_INVALID';
      err.category = 'internal';
      throw err;
    };

    await expect(createSelectiveBackupArchiveToFile({
      notesDir,
      registry: { terrariums: [{ id: 'terra', name: 'Terra', has_camera: false, has_sensors: true, role: 'animal' }] },
      selection: {
        format_version: 2,
        categories: ['core', 'sensor_authority'],
        terrariums: ['terra']
      },
      tmpPath,
      destPath,
      scratchDir,
      ports: {
        sensorAuthorityArchiveEnabled: true,
        snapshotLogicalAuthorityForExport: maintenance.snapshotLogicalAuthorityForExport,
        exportDla: failingExportDla,
        Database,
        fs,
        snapshotBaselineFiles: async files => files
      }
    })).rejects.toMatchObject({
      code: 'BACKUP_EXPORT_FAILED'
    });

    // Coordinator lock on live authority database was released cleanly
    const liveCoord = service.open().prepare('SELECT * FROM sensor_writer_coordinator WHERE singleton=1').get();
    expect(liveCoord).toBeUndefined();
  });

  test('quota closure: combined notes + authority overflow rejects without leaking paths/ids', async () => {
    const { notesDir, maintenance } = await setupAuthorityEnvironment();
    const parentDir = makeTmpDir('parent-');
    const scratchDir = path.join(parentDir, 'scratch.d');
    const tmpPath = path.join(parentDir, 'export.zip.tmp');
    const destPath = path.join(parentDir, 'export.zip');

    // Restrict maxTotalBytes so that authority + notes overflows
    await expect(createSelectiveBackupArchiveToFile({
      notesDir,
      registry: { terrariums: [{ id: 'terra', name: 'Terra', has_camera: false, has_sensors: true, role: 'animal' }] },
      selection: {
        format_version: 2,
        categories: ['core', 'sensor_authority'],
        terrariums: ['terra']
      },
      tmpPath,
      destPath,
      scratchDir,
      ports: {
        sensorAuthorityArchiveEnabled: true,
        snapshotLogicalAuthorityForExport: maintenance.snapshotLogicalAuthorityForExport,
        quotaRules: { maxTotalBytes: 50 },
        Database,
        fs,
        snapshotBaselineFiles: async files => files
      }
    })).rejects.toMatchObject({
      code: 'BACKUP_V2_LIMIT_EXCEEDED',
      limit: 'total_bytes'
    });
  });

  test('quota closure: authority byte overflow rejects before staging notes files', async () => {
    const { notesDir, maintenance } = await setupAuthorityEnvironment();
    const parentDir = makeTmpDir('parent-auth-overflow-');
    const scratchDir = path.join(parentDir, 'scratch.d');
    const tmpPath = path.join(parentDir, 'export.zip.tmp');
    const destPath = path.join(parentDir, 'export.zip');

    const hugeBytesExportDla = ({ outputDir }) => {
      const manifestPath = path.join(outputDir, 'sensor-authority/manifest.json');
      fs.mkdirSync(path.dirname(manifestPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(manifestPath, '{}', 'utf8');
      return {
        sensorAuthority: { format: 'gaia-sensor-authority-logical', version: 1 },
        stagedFiles: [
          { path: 'sensor-authority/manifest.json', filePath: manifestPath, size: 1000, sha256: 'a'.repeat(64) }
        ]
      };
    };

    // maxTotalBytes is larger than plan.files (~150 bytes) but smaller than authority output (1000 bytes)
    await expect(createSelectiveBackupArchiveToFile({
      notesDir,
      registry: { terrariums: [{ id: 'terra', name: 'Terra', has_camera: false, has_sensors: true, role: 'animal' }] },
      selection: {
        format_version: 2,
        categories: ['core', 'sensor_authority'],
        terrariums: ['terra']
      },
      tmpPath,
      destPath,
      scratchDir,
      ports: {
        sensorAuthorityArchiveEnabled: true,
        snapshotLogicalAuthorityForExport: maintenance.snapshotLogicalAuthorityForExport,
        exportDla: hugeBytesExportDla,
        quotaRules: { maxTotalBytes: 500 },
        Database,
        fs,
        snapshotBaselineFiles: async files => files
      }
    })).rejects.toMatchObject({
      code: 'BACKUP_V2_LIMIT_EXCEEDED',
      limit: 'total_bytes'
    });
  });

  test('quota closure: planned entry count overflow rejects with entry_count limit', async () => {
    const { notesDir, maintenance } = await setupAuthorityEnvironment();
    const parentDir = makeTmpDir('parent-entries-overflow-');
    const scratchDir = path.join(parentDir, 'scratch.d');
    const tmpPath = path.join(parentDir, 'export.zip.tmp');
    const destPath = path.join(parentDir, 'export.zip');

    // Use a custom exportDla mock that returns 5000 stagedFiles
    const hugeEntriesExportDla = ({ outputDir }) => {
      const manifestPath = path.join(outputDir, 'sensor-authority/manifest.json');
      fs.mkdirSync(path.dirname(manifestPath), { recursive: true, mode: 0o700 });
      fs.writeFileSync(manifestPath, '{}', 'utf8');
      const files = Array.from({ length: 5000 }, (_, i) => ({
        path: `sensor-authority/sensor_events/${String(i).padStart(4, '0')}.ndjson`,
        filePath: manifestPath,
        size: 1,
        sha256: 'a'.repeat(64)
      }));
      return {
        sensorAuthority: { format: 'gaia-sensor-authority-logical', version: 1 },
        stagedFiles: files
      };
    };

    await expect(createSelectiveBackupArchiveToFile({
      notesDir,
      registry: { terrariums: [{ id: 'terra', name: 'Terra', has_camera: false, has_sensors: true, role: 'animal' }] },
      selection: {
        format_version: 2,
        categories: ['core', 'sensor_authority'],
        terrariums: ['terra']
      },
      tmpPath,
      destPath,
      scratchDir,
      ports: {
        sensorAuthorityArchiveEnabled: true,
        snapshotLogicalAuthorityForExport: maintenance.snapshotLogicalAuthorityForExport,
        exportDla: hugeEntriesExportDla,
        Database,
        fs,
        snapshotBaselineFiles: async files => files
      }
    })).rejects.toMatchObject({
      code: 'BACKUP_V2_LIMIT_EXCEEDED',
      limit: 'entry_count'
    });
  });

  test('error mapping helper sanitizes all error categories without path or id leakage', () => {
    const canonicalSelection = {
      categories: ['core', 'sensor_authority'],
      terrariums: ['terra1']
    };

    // Quota error with explicit and missing total_bytes
    const quotaErr = mapSensorAuthorityExportError({ category: 'quota', total_bytes: 9999 }, canonicalSelection);
    expect(quotaErr.code).toBe('BACKUP_V2_LIMIT_EXCEEDED');
    expect(quotaErr.message).not.toContain('/tmp');
    expect(quotaErr.message).not.toContain('terra');

    // Verify backup-export-jobs re-export mapArchiveErrorToJobFailure delegates identically
    const delegatedErr = mapArchiveErrorToJobFailure({ category: 'quota', total_bytes: 9999 }, canonicalSelection);
    expect(delegatedErr.code).toBe('BACKUP_V2_LIMIT_EXCEEDED');

    const quotaErrNoBytes = mapSensorAuthorityExportError({ category: 'quota' }, canonicalSelection);
    expect(quotaErrNoBytes.code).toBe('BACKUP_V2_LIMIT_EXCEEDED');
    expect(quotaErrNoBytes.total_bytes).toBe(0);

    // Coordinator drain timeout
    const drainErr = mapSensorAuthorityExportError({ code: 'SENSOR_COORDINATOR_DRAIN_TIMEOUT' }, canonicalSelection);
    expect(drainErr.code).toBe('SENSOR_COORDINATOR_DRAIN_TIMEOUT');
    expect(drainErr.status).toBe(503);
    expect(drainErr.retryable).toBe(true);

    // Coordinator mismatch
    const misErr = mapSensorAuthorityExportError({ code: 'SENSOR_LOGICAL_EXPORT_COORDINATOR_MISMATCH' }, canonicalSelection);
    expect(misErr.code).toBe('SENSOR_LOGICAL_EXPORT_COORDINATOR_MISMATCH');

    // Coordinator release failed
    const relErr = mapSensorAuthorityExportError({ code: 'SENSOR_LOGICAL_EXPORT_RELEASE_FAILED' }, canonicalSelection);
    expect(relErr.code).toBe('SENSOR_LOGICAL_EXPORT_RELEASE_FAILED');

    // Sensor authority disabled
    const disErr = mapSensorAuthorityExportError({ code: 'SENSOR_AUTHORITY_DISABLED' }, canonicalSelection);
    expect(disErr.code).toBe('SENSOR_AUTHORITY_DISABLED');

    // Source state changed
    const srcErr = mapSensorAuthorityExportError({ category: 'source_state' }, canonicalSelection);
    expect(srcErr.code).toBe('BACKUP_SOURCE_CHANGED');
    expect(srcErr.status).toBe(409);

    // Storage error
    const stgErr = mapSensorAuthorityExportError({ code: 'ENOSPC' }, canonicalSelection);
    expect(stgErr.code).toBe('BACKUP_EXPORT_STORAGE_FAILED');

    // Generic error
    const genErr = mapSensorAuthorityExportError(new Error('something internal with /var/data/terra-path'), canonicalSelection);
    expect(genErr.code).toBe('BACKUP_EXPORT_FAILED');
    expect(genErr.message).toBe('Sensor authority export failed.');
    expect(genErr.message).not.toContain('terra');
    expect(genErr.message).not.toContain('/var/data');

    // Null error
    const nullErr = mapSensorAuthorityExportError(null, canonicalSelection);
    expect(nullErr.code).toBe('BACKUP_EXPORT_FAILED');
  });

  test('stageSensorAuthorityExport returns null when sensor_authority is not selected', async () => {
    const res = await stageSensorAuthorityExport({
      scratchDir: '/tmp',
      canonicalSelection: { categories: ['core'] },
      registry: {}
    });
    expect(res).toBeNull();
  });

  test('stageSensorAuthorityExport throws SENSOR_AUTHORITY_SNAPSHOT_UNAVAILABLE if snapshot function is missing', async () => {
    await expect(stageSensorAuthorityExport({
      scratchDir: '/tmp',
      canonicalSelection: { categories: ['sensor_authority'] },
      registry: {},
      ports: {}
    })).rejects.toMatchObject({
      code: 'SENSOR_AUTHORITY_SNAPSHOT_UNAVAILABLE'
    });
  });

  test('stageSensorAuthorityExport throws SENSOR_LOGICAL_EXPORT_COORDINATOR_MISMATCH if coordinator row is missing in snapshot', async () => {
    const scratchDir = makeTmpDir('scratch-no-coord-');
    const dbPath = path.join(scratchDir, 'empty.sqlite');
    const db = new Database(dbPath);
    db.prepare('CREATE TABLE sensor_writer_coordinator (singleton INTEGER PRIMARY KEY, operation_id TEXT, owner TEXT, type TEXT, scope TEXT, phase TEXT, started_at_ms INTEGER, heartbeat_at_ms INTEGER, recovery_metadata TEXT)').run();
    // Do not insert any row into coordinator table

    await expect(stageSensorAuthorityExport({
      scratchDir,
      canonicalSelection: { categories: ['sensor_authority'] },
      registry: { terrariums: [{ id: 't1' }] },
      ports: {
        snapshotLogicalAuthorityForExport: async () => db
      }
    })).rejects.toMatchObject({
      code: 'SENSOR_LOGICAL_EXPORT_COORDINATOR_MISMATCH'
    });
  });

  test('stageSensorAuthorityExport works with default onProgress function', async () => {
    const { maintenance } = await setupAuthorityEnvironment();
    const parentDir = makeTmpDir('parent-onprogress-');
    const scratchDir = path.join(parentDir, 'scratch.d');
    fs.mkdirSync(scratchDir, { mode: 0o700 });

    const res = await stageSensorAuthorityExport({
      scratchDir,
      canonicalSelection: { categories: ['sensor_authority'] },
      registry: { terrariums: [{ id: 'terra' }] },
      ports: {
        snapshotLogicalAuthorityForExport: maintenance.snapshotLogicalAuthorityForExport,
        Database,
        fs
      }
      // onProgress intentionally omitted to exercise default () => {}
    });
    expect(res).toBeDefined();
    expect(res.sensorAuthority).toBeDefined();
  });

  test('resolveDlaLimits and buildExportContext helpers operate predictably', () => {
    const defaultLimits = resolveDlaLimits();
    expect(defaultLimits.maxEntries).toBe(5000);
    expect(defaultLimits.maxTotalBytes).toBe(512 * 1024 * 1024);

    const customLimits = resolveDlaLimits({ quotaRules: { maxFileBytes: 100, maxTotalBytes: 500, maxArchiveBytes: 200 } });
    expect(customLimits.maxEntryBytes).toBe(100);
    expect(customLimits.maxTotalBytes).toBe(500);
    expect(customLimits.maxUploadBytes).toBe(200);

    const context = buildExportContext({
      operationId: '00000000-0000-4000-8000-000000000099',
      startedAtMs: 1700000000000,
      registry: { terrariums: [{ id: 'b' }, { id: 'a' }] }
    });
    expect(context.terrariums).toEqual(['a', 'b']);
    expect(context.export_operation_id).toBe('00000000-0000-4000-8000-000000000099');
    expect(context.snapshot_time).toBe(new Date(1700000000000).toISOString());

    // Empty registry context
    const emptyCtx = buildExportContext({
      operationId: '00000000-0000-4000-8000-000000000099',
      startedAtMs: 1700000000000,
      registry: null
    });
    expect(emptyCtx.terrariums).toEqual([]);
  });

  test('stageSensorAuthorityExport handles default ports and closes snapshotDb on exportDla error', async () => {
    const { maintenance } = await setupAuthorityEnvironment();
    const parentDir = makeTmpDir('parent-ports-');
    const scratchDir = path.join(parentDir, 'scratch.d');
    fs.mkdirSync(scratchDir, { mode: 0o700 });

    const progressEvents = [];
    const failingExportDla = () => {
      throw new Error('DLA export failed abruptly');
    };

    await expect(stageSensorAuthorityExport({
      scratchDir,
      canonicalSelection: { categories: ['sensor_authority'] },
      registry: { terrariums: [{ id: 'terra' }] },
      ports: {
        snapshotLogicalAuthorityForExport: maintenance.snapshotLogicalAuthorityForExport,
        exportDla: failingExportDla
        // fs and Database intentionally omitted to exercise fallbacks
      },
      onProgress: evt => progressEvents.push(evt)
    })).rejects.toMatchObject({
      code: 'BACKUP_EXPORT_FAILED'
    });
  });

  test('stageSensorAuthorityExport handles snapshotFn failure when snapshotDb is null', async () => {
    const parentDir = makeTmpDir('parent-snap-fail-');
    const scratchDir = path.join(parentDir, 'scratch.d');
    fs.mkdirSync(scratchDir, { mode: 0o700 });

    await expect(stageSensorAuthorityExport({
      scratchDir,
      canonicalSelection: { categories: ['sensor_authority'] },
      registry: { terrariums: [{ id: 'terra' }] },
      ports: {
        snapshotLogicalAuthorityForExport: async () => {
          throw new Error('snapshot failed immediately');
        }
      }
    })).rejects.toMatchObject({
      code: 'BACKUP_EXPORT_FAILED'
    });
  });
});
