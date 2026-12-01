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
const { createSelectiveBackupArchiveToFile } = require('../lib/backup-selective-export');
const {
  buildRestorePreview,
  readBackupManifest,
  assertRestoreApplyAllowed
} = require('../lib/restore-preview');
const {
  validateSensorAuthorityRestorePreview,
  validateAuthorityScope
} = require('../lib/backup-sensor-authority-restore');
const { buildSelectiveManifest } = require('../lib/backup-manifest-v2');
const { createZipStream } = require('../lib/archive-helper');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { restoreDla } = require('../lib/sensor-authority-dla');

describe('backup sensor authority restore preview and apply refusal', () => {
  let tmpDirs = [];
  let fixture;
  let validArchiveBuffer;
  let validManifest;
  let validNotesDir;

  function makeTmpDir(prefix = 'sensor-auth-restore-') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
    tmpDirs.push(dir);
    fs.chmodSync(dir, 0o700);
    return dir;
  }

  beforeAll(async () => {
    fixture = createPositiveClosureFixture();

    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'auth-restore-setup-'));
    tmpDirs.push(root);
    fs.chmodSync(root, 0o700);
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

    validNotesDir = fs.mkdtempSync(path.join(os.tmpdir(), 'notes-restore-setup-'));
    tmpDirs.push(validNotesDir);
    fs.chmodSync(validNotesDir, 0o700);
    const terraDir = path.join(validNotesDir, 'terra');
    fs.mkdirSync(terraDir, { mode: 0o700 });
    fs.writeFileSync(path.join(terraDir, 'enclosure_baseline.json'), JSON.stringify({
      version: 1,
      name: 'Terra',
      role: 'animal',
      has_camera: false,
      has_sensors: true,
      bioactive: false
    }), 'utf8');
    fs.writeFileSync(path.join(terraDir, 'config.json'), '{}\n', 'utf8');
    fs.mkdirSync(path.join(terraDir, 'branding'), { mode: 0o700 });
    fs.writeFileSync(path.join(terraDir, 'branding', 'fixture.json'), '{}\n', 'utf8');
    fs.writeFileSync(path.join(validNotesDir, 'terrariums.json'), JSON.stringify({
      terrariums: [{ id: 'terra', name: 'Terra', has_camera: false, has_sensors: true, role: 'animal' }]
    }), 'utf8');

    const maintenance = createSensorLogicalAuthorityExportMaintenance({
      config,
      service,
      Database,
      fs,
      notesDir: validNotesDir,
      authDir: fs.mkdtempSync(path.join(os.tmpdir(), 'auth-dir-')),
      mediaDir: fs.mkdtempSync(path.join(os.tmpdir(), 'media-dir-'))
    });

    const parentDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parent-restore-setup-'));
    tmpDirs.push(parentDir);
    fs.chmodSync(parentDir, 0o700);
    const scratchDir = path.join(parentDir, 'scratch.d');
    const tmpPath = path.join(parentDir, 'export.zip.tmp');
    const destPath = path.join(parentDir, 'export.zip');

    const result = await createSelectiveBackupArchiveToFile({
      notesDir: validNotesDir,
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

    validArchiveBuffer = fs.readFileSync(destPath);
    validManifest = result.manifest;
  // Real SQLite backup, fsync and archive setup also runs beside the frontend/Python gate lanes.
  // This is a bounded fixture budget, not a change to coordinator or protocol deadlines.
  }, 30000);

  afterAll(() => {
    if (fixture) {
      try { fixture.v10Db.close(); } catch (_) {}
      try { fixture.dlaDb.close(); } catch (_) {}
    }
    for (const dir of tmpDirs) {
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
    }
  });

  function createCustomZipBuffer(entries) {
    return new Promise((resolve, reject) => {
      const stream = createZipStream(entries);
      const chunks = [];
      stream.on('data', chunk => chunks.push(chunk));
      stream.on('error', reject);
      stream.on('end', () => resolve(Buffer.concat(chunks)));
    });
  }

  test('happy path: buildRestorePreview with flag ON returns dormant summary with exact notice and no activation CTA', async () => {
    const existingRegistry = { terrariums: [{ id: 'terra', name: 'Terra' }] };
    const preview = await buildRestorePreview({
      buffer: validArchiveBuffer,
      notesDir: validNotesDir,
      existingRegistry,
      options: { sensorAuthorityArchiveEnabled: true }
    });

    expect(preview.sensor_authority).toBeDefined();
    expect(preview.sensor_authority.status).toBe('dormant');
    expect(preview.sensor_authority.dla_root).toBe(validManifest.sensor_authority.dla_root);
    expect(typeof preview.sensor_authority.historical_sensor_events_count).toBe('number');
    expect(typeof preview.sensor_authority.logical_series_count).toBe('number');
    expect(preview.sensor_authority.notice).toBe('dormant — requires offline Owner recovery tooling');
    expect(preview.sensor_authority.activation_action).toBeNull();
  });

  test('flag OFF: buildRestorePreview rejects archive containing sensor_authority', async () => {
    const existingRegistry = { terrariums: [{ id: 'terra', name: 'Terra' }] };

    await expect(buildRestorePreview({
      buffer: validArchiveBuffer,
      notesDir: validNotesDir,
      existingRegistry,
      options: { sensorAuthorityArchiveEnabled: false }
    })).rejects.toMatchObject({
      code: 'UNSUPPORTED_MANIFEST'
    });
  });

  test('validateSensorAuthorityRestorePreview rejects when flag is false', async () => {
    await expect(validateSensorAuthorityRestorePreview({
      buffer: validArchiveBuffer,
      manifest: validManifest,
      limits: { maxEntries: 5000, maxEntryBytes: 50 * 1024 * 1024, maxTotalBytes: 512 * 1024 * 1024 },
      options: { sensorAuthorityArchiveEnabled: false }
    })).rejects.toMatchObject({
      code: 'SENSOR_AUTHORITY_RESTORE_DISABLED'
    });
  });

  test('validateAuthorityScope rejects missing core, subset terrariums, or context mismatch', () => {
    // Missing core
    expect(() => validateAuthorityScope({
      selection: { categories: ['sensor_authority'], terrariums: ['terra'] },
      terrariums: [{ id: 'terra' }],
      sensor_authority: { context: { terrariums: ['terra'] } }
    })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCOPE_INVALID' }));

    // Missing sensor_authority in selection
    expect(() => validateAuthorityScope({
      selection: { categories: ['core'], terrariums: ['terra'] },
      terrariums: [{ id: 'terra' }],
      sensor_authority: { context: { terrariums: ['terra'] } }
    })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCOPE_INVALID' }));

    // Subset terrariums in selection
    expect(() => validateAuthorityScope({
      selection: { categories: ['core', 'sensor_authority'], terrariums: ['t1'] },
      terrariums: [{ id: 't1' }, { id: 't2' }],
      sensor_authority: { context: { terrariums: ['t1'] } }
    })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCOPE_INVALID' }));

    // Empty terrariums
    expect(() => validateAuthorityScope({
      selection: { categories: ['core', 'sensor_authority'], terrariums: [] },
      terrariums: [],
      sensor_authority: { context: { terrariums: [] } }
    })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCOPE_INVALID' }));

    // Terrarium ID mismatch between selection and manifest
    expect(() => validateAuthorityScope({
      selection: { categories: ['core', 'sensor_authority'], terrariums: ['t1'] },
      terrariums: [{ id: 't2' }],
      sensor_authority: { context: { terrariums: ['t1'] } }
    })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCOPE_INVALID' }));

    // Missing selection
    expect(() => validateAuthorityScope({
      terrariums: [{ id: 't1' }],
      sensor_authority: { context: { terrariums: ['t1'] } }
    })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCOPE_INVALID' }));

    // Non-array selection.categories or selection.terrariums
    expect(() => validateAuthorityScope({
      selection: { categories: 'core', terrariums: ['t1'] },
      terrariums: [{ id: 't1' }],
      sensor_authority: { context: { terrariums: ['t1'] } }
    })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCOPE_INVALID' }));

    expect(() => validateAuthorityScope({
      selection: { categories: ['core', 'sensor_authority'], terrariums: 't1' },
      terrariums: [{ id: 't1' }],
      sensor_authority: { context: { terrariums: ['t1'] } }
    })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCOPE_INVALID' }));

    // Non-array manifest.terrariums
    expect(() => validateAuthorityScope({
      selection: { categories: ['core', 'sensor_authority'], terrariums: ['t1'] },
      terrariums: 't1',
      sensor_authority: { context: { terrariums: ['t1'] } }
    })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCOPE_INVALID' }));

    // Terrarium item null or missing id
    expect(() => validateAuthorityScope({
      selection: { categories: ['core', 'sensor_authority'], terrariums: ['t1'] },
      terrariums: [null],
      sensor_authority: { context: { terrariums: ['t1'] } }
    })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCOPE_INVALID' }));

    expect(() => validateAuthorityScope({
      selection: { categories: ['core', 'sensor_authority'], terrariums: ['t1'] },
      terrariums: [{ name: 'No ID' }],
      sensor_authority: { context: { terrariums: ['t1'] } }
    })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCOPE_INVALID' }));

    // Context terrariums mismatch or non-array
    expect(() => validateAuthorityScope({
      selection: { categories: ['core', 'sensor_authority'], terrariums: ['t1'] },
      terrariums: [{ id: 't1' }],
      sensor_authority: { context: { terrariums: 't1' } }
    })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCOPE_INVALID' }));

    expect(() => validateAuthorityScope({
      selection: { categories: ['core', 'sensor_authority'], terrariums: ['t1'] },
      terrariums: [{ id: 't1' }],
      sensor_authority: { context: { terrariums: ['different'] } }
    })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCOPE_INVALID' }));
  });

  test('validateSensorAuthorityRestorePreview covers options omission, fallback counts, and error formatting', async () => {
    // Options omitted (defaults to {})
    await expect(validateSensorAuthorityRestorePreview({
      buffer: validArchiveBuffer,
      manifest: validManifest,
      limits: { maxEntries: 5000, maxEntryBytes: 50 * 1024 * 1024, maxTotalBytes: 512 * 1024 * 1024 }
    })).rejects.toMatchObject({
      code: 'SENSOR_AUTHORITY_RESTORE_DISABLED'
    });

    // Counts fallback when physical_counts is missing or not safe integer
    const manifestWithoutCounts = {
      ...validManifest,
      sensor_authority: {
        ...validManifest.sensor_authority,
        context: {
          ...validManifest.sensor_authority.context,
          physical_counts: null
        }
      }
    };
    // Recompute expectedInner
    const innerBytes = Buffer.from(JSON.stringify(manifestWithoutCounts.sensor_authority) + '\n', 'utf8');
    const customZip = await createCustomZipBuffer([
      { name: 'backup-manifest.json', content: JSON.stringify(manifestWithoutCounts, null, 2) },
      { name: 'notes/terrariums.json', content: JSON.stringify({ terrariums: [{ id: 'terra' }] }) },
      { name: 'notes/terra/enclosure_baseline.json', content: JSON.stringify({ version: 1, name: 'Terra', bioactive: false }) },
      { name: 'sensor-authority/manifest.json', buffer: innerBytes },
      { name: 'sensor-authority/companion-v2.json', buffer: Buffer.from(JSON.stringify({ series: [] }), 'utf8') }
    ]);

    // validateDlaManifest will reject if physical_counts is null, but we test the error formatting with check
    await expect(validateSensorAuthorityRestorePreview({
      buffer: customZip,
      manifest: manifestWithoutCounts,
      limits: { maxEntries: 5000, maxEntryBytes: 50 * 1024 * 1024, maxTotalBytes: 512 * 1024 * 1024 },
      options: { sensorAuthorityArchiveEnabled: true }
    })).rejects.toMatchObject({
      code: 'SENSOR_AUTHORITY_INVALID'
    });
  });

  test('inner != outer manifest bytes rejected with SENSOR_AUTHORITY_MANIFEST_MISMATCH', async () => {
    // Construct a zip where sensor-authority/manifest.json differs from outer manifest.sensor_authority
    const tamperedManifest = JSON.parse(JSON.stringify(validManifest));
    // Mutate the inner manifest
    const innerBytes = Buffer.from(JSON.stringify({ ...validManifest.sensor_authority, version: 1, extra: 'tampered' }) + '\n', 'utf8');

    const customZip = await createCustomZipBuffer([
      { name: 'backup-manifest.json', content: JSON.stringify(tamperedManifest, null, 2) },
      { name: 'notes/terrariums.json', content: JSON.stringify({ terrariums: [{ id: 'terra' }] }) },
      { name: 'notes/terra/enclosure_baseline.json', content: JSON.stringify({ version: 1, name: 'Terra', bioactive: false }) },
      { name: 'sensor-authority/manifest.json', buffer: innerBytes }
    ]);

    await expect(validateSensorAuthorityRestorePreview({
      buffer: customZip,
      manifest: tamperedManifest,
      limits: { maxEntries: 5000, maxEntryBytes: 50 * 1024 * 1024, maxTotalBytes: 512 * 1024 * 1024 },
      options: { sensorAuthorityArchiveEnabled: true }
    })).rejects.toMatchObject({
      code: 'SENSOR_AUTHORITY_MANIFEST_MISMATCH'
    });
  });

  test('missing inner manifest entry in zip rejected with SENSOR_AUTHORITY_MANIFEST_MISMATCH', async () => {
    const customZip = await createCustomZipBuffer([
      { name: 'backup-manifest.json', content: JSON.stringify(validManifest, null, 2) },
      { name: 'notes/terrariums.json', content: JSON.stringify({ terrariums: [{ id: 'terra' }] }) },
      { name: 'notes/terra/enclosure_baseline.json', content: JSON.stringify({ version: 1, name: 'Terra', bioactive: false }) }
      // Missing sensor-authority/manifest.json
    ]);

    await expect(validateSensorAuthorityRestorePreview({
      buffer: customZip,
      manifest: validManifest,
      limits: { maxEntries: 5000, maxEntryBytes: 50 * 1024 * 1024, maxTotalBytes: 512 * 1024 * 1024 },
      options: { sensorAuthorityArchiveEnabled: true }
    })).rejects.toMatchObject({
      code: 'SENSOR_AUTHORITY_MANIFEST_MISMATCH'
    });
  });

  test('tampered entry size or hash rejected in restore preview', async () => {
    // Construct a zip where inner manifest matches, but a table chunk has tampered content
    const innerBytes = Buffer.from(JSON.stringify(validManifest.sensor_authority) + '\n', 'utf8');
    const customZip = await createCustomZipBuffer([
      { name: 'backup-manifest.json', content: JSON.stringify(validManifest, null, 2) },
      { name: 'notes/terrariums.json', content: JSON.stringify({ terrariums: [{ id: 'terra' }] }) },
      { name: 'notes/terra/enclosure_baseline.json', content: JSON.stringify({ version: 1, name: 'Terra', bioactive: false }) },
      { name: 'sensor-authority/manifest.json', buffer: innerBytes },
      { name: 'sensor-authority/companion-v2.json', buffer: Buffer.from('tampered content', 'utf8') }
    ]);

    await expect(validateSensorAuthorityRestorePreview({
      buffer: customZip,
      manifest: validManifest,
      limits: { maxEntries: 5000, maxEntryBytes: 50 * 1024 * 1024, maxTotalBytes: 512 * 1024 * 1024 },
      options: { sensorAuthorityArchiveEnabled: true }
    })).rejects.toMatchObject({
      code: 'SENSOR_AUTHORITY_INVALID'
    });
  });

  test('apply refusal: assertRestoreApplyAllowed throws clear error on archives containing sensor_authority', () => {
    // With sensor_authority object
    expect(() => assertRestoreApplyAllowed(validManifest)).toThrow(expect.objectContaining({
      code: 'SENSOR_AUTHORITY_APPLY_UNSUPPORTED',
      status: 400
    }));

    // With null or undefined sensor_authority -> allowed
    expect(() => assertRestoreApplyAllowed({ sensor_authority: null })).not.toThrow();
    expect(() => assertRestoreApplyAllowed({})).not.toThrow();
    expect(() => assertRestoreApplyAllowed(null)).not.toThrow();
  });

  test('readBackupManifest with forApply: true refuses archives containing sensor_authority', async () => {
    await expect(readBackupManifest(validArchiveBuffer, {
      sensorAuthorityArchiveEnabled: true,
      forApply: true
    })).rejects.toMatchObject({
      code: 'SENSOR_AUTHORITY_APPLY_UNSUPPORTED',
      status: 400
    });
  });

  test('buildRestorePreview on normal v2 archive without sensor_authority omits sensor_authority property', async () => {
    const normalPlan = {
      selection: { terrariums: ['terra'], categories: ['core', 'observations'] },
      terrariums: [{ id: 'terra', name: 'Terra', has_camera: false, has_sensors: true, role: 'animal' }],
      categories: [
        { id: 'core', status: 'included' },
        { id: 'observations', status: 'included' },
        { id: 'reports', status: 'excluded', reason: 'category-not-selected' },
        { id: 'uploads', status: 'excluded', reason: 'category-not-selected' },
        { id: 'sensor_cache', status: 'excluded', reason: 'category-not-selected' },
        { id: 'sensor_authority', status: 'unavailable', reason: 'not-available-in-v2-pr-a' }
      ],
      files: [
        {
          path: 'notes/terrariums.json',
          category: 'core',
          terrariumId: null,
          size: 73,
          sha256: crypto.createHash('sha256').update(JSON.stringify({ terrariums: [{ id: 'terra' }] })).digest('hex'),
          transform: 'verbatim'
        },
        {
          path: 'notes/terra/enclosure_baseline.json',
          category: 'core',
          terrariumId: 'terra',
          size: 78,
          sha256: crypto.createHash('sha256').update(JSON.stringify({ version: 1, name: 'Terra', bioactive: false })).digest('hex'),
          transform: 'verbatim'
        },
        {
          path: 'notes/terra/observations/2026-10-01-observations.jsonl',
          category: 'observations',
          terrariumId: 'terra',
          size: 20,
          sha256: crypto.createHash('sha256').update('{"test": true}\n').digest('hex'),
          transform: 'candidate-filter-v2',
          source_size: 25,
          source_sha256: 'b'.repeat(64),
          candidate_filter: {
            dropped_rows: 1,
            unclassified: { oversize: 1, invalid_utf8: 0, unparseable: 0 }
          }
        }
      ]
    };
    const normalStaged = normalPlan.files.map(f => ({ ...f }));
    const normalManifest = buildSelectiveManifest(normalPlan, normalStaged);

    const zip = await createCustomZipBuffer([
      { name: 'backup-manifest.json', content: JSON.stringify(normalManifest, null, 2) },
      { name: 'notes/terrariums.json', content: JSON.stringify({ terrariums: [{ id: 'terra' }] }) },
      { name: 'notes/terra/enclosure_baseline.json', content: JSON.stringify({ version: 1, name: 'Terra', bioactive: false }) },
      { name: 'notes/terra/observations/2026-10-01-observations.jsonl', content: '{"test": true}\n' }
    ]);

    const preview = await buildRestorePreview({
      buffer: zip,
      notesDir: validNotesDir,
      existingRegistry: { terrariums: [{ id: 'terra' }] }
    });

    expect(preview.sensor_authority).toBeUndefined();
    expect(preview.files).toHaveLength(3);
    expect(preview.unclassified_counts).toEqual({ oversize: 1, invalid_utf8: 0, unparseable: 0 });
  });

  // -------------------------------------------------------------------------------------------
  // Real G2 export -> ZIP -> upload-once job -> Apply/Resume integration. The archive above is a
  // genuine selective-v2 export of a coherent V10 snapshot (createSelectiveBackupArchiveToFile +
  // the real DLA exporter). These tests drive lib/restore-job-routes.js directly (the production
  // routes/backup.js composition is outside this lane's ownership) so the sensor authority options
  // are threaded exactly as the route module consumes them.
  // -------------------------------------------------------------------------------------------
  describe('real upload-once apply/resume with a trusted DLA recovery port', () => {
    const express = require('express');
    const request = require('supertest');
    const restoreJobs = require('../lib/restore-jobs');
    const { registerRestoreJobRoutes } = require('../lib/restore-job-routes');
    const { initializeRestoreJobsInfrastructure } = require('../routes/backup/helpers');
    const { restoreLegacyPathRewritesFromRequest } = require('../lib/restore-apply');
    const { classifyRestoreManifest, buildProtectedRestorePreview } = require('../lib/restore-protected-preview');
    const { createRegistryService } = require('../lib/services/registry');
    const { createRegistryRestoreRecovery } = require('../lib/restore-job/registry-recovery');
    const { readSelectiveArchivedRegistry } = require('../lib/restore-selective-registry');

    let routesFixture;
    let recoveryBases = [];

    beforeAll(() => {
      routesFixture = createRoutesBackupFixtures('temp_bw07_apply_recovery');
    });

    afterAll(() => {
      routesFixture.cleanTestDir();
      for (const base of recoveryBases) {
        try { fs.rmSync(base, { recursive: true, force: true }); } catch (_) {}
      }
    });

    function createRecoveryPort(overrides = {}) {
      const base = fs.mkdtempSync(path.join(os.tmpdir(), 'bw07-rec-'));
      fs.chmodSync(base, 0o700);
      recoveryBases.push(base);
      const recoveryRoot = path.join(base, 'recovery');
      fs.mkdirSync(recoveryRoot, { mode: 0o700 });
      const authority = path.join(base, 'authority');
      const protectedNotes = path.join(base, 'protected-notes');
      const protectedAuth = path.join(base, 'protected-auth');
      for (const dir of [authority, protectedNotes, protectedAuth]) fs.mkdirSync(dir, { mode: 0o700 });
      return {
        enabled: true,
        recoveryRoot,
        protectedRoots: { authorityDir: authority, liveDir: authority, notesDir: protectedNotes, authDir: protectedAuth },
        Database,
        ...overrides
      };
    }

    function mountWith({ enabled = true, port, overrides = {} } = {}) {
      routesFixture.resetFixtures();
      const deps = routesFixture.backupDeps(overrides);
      // This archive has ordinary config/branding files but no lifecycle authority. Do not
      // synthesize repair journals or add ordering to explicitly supplied hook variants.
      const emptyLifecycle = {
        prepareRestore: async ({ restoredEpochs, preparedPlan }) => {
          expect(Object.keys(restoredEpochs)).toEqual([]);
          expect(Object.keys(preparedPlan.entries).filter(file => /\/enclosure_baseline\.json$/.test(file))).toEqual([]);
          return { prepared: true, repairIntents: [] };
        },
        inspectRegistryRestoreRepairIntents: ({ terrariumIds }) => {
          expect(terrariumIds.every(id => id === 'terra')).toBe(true);
          return [];
        }
      };
      if (!Object.prototype.hasOwnProperty.call(overrides, 'lifecycleRestoreHooks')) {
        deps.lifecycleRestoreHooks = {
          ...emptyLifecycle,
          withOrderedRestoreApplyLocks: async (_options, callback, prepare) => {
            await prepare();
            return callback({ baselineLocksHeld: new Set(), assertBaselineLocksOwned: () => {} });
          }
        };
      } else if (deps.lifecycleRestoreHooks != null) {
        deps.lifecycleRestoreHooks = { ...emptyLifecycle, ...deps.lifecycleRestoreHooks };
      }
      deps.generateBaselineMarkdown = deps.generateBaselineMarkdown || (() => '');
      deps.installationTimezone = deps.installationTimezone || 'Etc/UTC';
      const registryFile = path.join(routesFixture.notesDir, 'terrariums.json');
      const registryService = createRegistryService({
        fs, path, notesDir: routesFixture.notesDir, publicDir: routesFixture.publicDir,
        registryFile, writeFileAtomic: deps.writeFileAtomic, logger: deps.logger
      });
      deps.restoreStagingDir = path.resolve(deps.restoreStagingDir || path.join(routesFixture.testDir, 'restore-staging'));
      deps.mutateRestoreRegistryDurably ||= registryService.mutateRestoreRegistryDurably;
      deps.resumeRestoreRegistryPublication ||= registryService.resumeRestoreRegistryPublication;
      deps.verifyCompletedRestoreRegistryPublication ||= registryService.verifyCompletedRestoreRegistryPublication;
      deps.registryRestoreRecovery ||= createRegistryRestoreRecovery({
        stagingDir: deps.restoreStagingDir, notesDir: path.resolve(routesFixture.notesDir), fsImpl: fs,
        readRegistryPublicationState: registryService.readRegistryPublicationState,
        readRegistrySnapshot: registryService.readRestoreRegistrySnapshot
      });
      registryService.setRestoreRegistryMutationFence(() => {
        if (deps.registryRestoreRecovery.probe()) {
          throw Object.assign(new Error('Registry restore recovery is active.'), { code: 'REGISTRY_PUBLICATION_PENDING' });
        }
      });
      const restoreState = initializeRestoreJobsInfrastructure(deps, { notesDir: routesFixture.notesDir });
      const app = express();
      app.use(express.json({ limit: '50mb' }));
      const router = express.Router();
      registerRestoreJobRoutes(router, {
        ...deps,
        ...restoreState,
        runtimeLifecycle: deps.runtimeLifecycle,
        setIntervalFn: deps.setIntervalFn,
        clearIntervalFn: deps.clearIntervalFn,
        nowFn: deps.nowFn,
        beforeMutation: () => {},
        restoreLegacyPathRewritesFromRequest,
        classifyRestoreManifest,
        buildProtectedRestorePreview,
        sensorAuthorityArchiveEnabled: enabled,
        ...(port ? { sensorRecoveryPort: port } : {}),
        Database,
        restoreJobPaths: restoreJobs.restoreJobPaths,
        restoreLockPath: restoreJobs.restoreLockPath,
        writeRestoreJobRecord: restoreJobs.writeRestoreJobRecord,
        restoreJobExpired: restoreJobs.restoreJobExpired,
        hashFileAtPath: restoreJobs.hashFileAtPath,
        acquireRestoreLock: restoreJobs.acquireRestoreLock,
        readRestoreLock: restoreJobs.readRestoreLock,
        releaseRestoreLock: restoreJobs.releaseRestoreLock,
        removeRestoreJobFiles: restoreJobs.removeRestoreJobFiles,
        isRestoreDiskFullError: restoreJobs.isRestoreDiskFullError,
        RestoreLockedError: restoreJobs.RestoreLockedError,
        getTerrariumPathsStrict: () => ({}),
        registryFile,
        protectedRestoreApply: {
          stagePreview: () => {}, preflight: () => {}, apply: async () => ({}), abort: async () => ({ status: 'aborted' })
        },
        authorityRestoreEnabled: false
      });
      app.use(router);
      return { client: request(app), router, jobs: restoreState.restoreJobs, lockState: restoreState.restoreLockState,
        stagingDir: restoreState.restoreStagingDir, registryService, registryRecovery: deps.registryRestoreRecovery };
    }

    async function uploadPreviewed(client) {
      const upload = await client.post('/api/backup/restore/jobs').attach('archive', validArchiveBuffer, 'backup.zip');
      expect(upload.status).toBe(201);
      const preview = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});
      expect(preview.status).toBe(200);
      return { id: upload.body.id, sha256: upload.body.sha256, preview };
    }

    function mountReceiptCut(port) {
      let realMutation, stagingDir;
      const cut = { seals: 0 };
      const mutateRestoreRegistryDurably = jest.fn((mutator, options) => realMutation(mutator, {
        ...options,
        sealReceipt: participant => {
          cut.seals += 1;
          if (cut.seals === 1) {
            cut.participant = participant;
            cut.lock = restoreJobs.readRestoreLock(restoreJobs.restoreLockPath(stagingDir));
            throw Object.assign(new Error('synthetic receipt interruption'), { code: 'INJECTED_RECEIPT_FAILURE' });
          }
          return options.sealReceipt(participant);
        }
      }));
      const mounted = mountWith({ port, overrides: { mutateRestoreRegistryDurably } });
      stagingDir = mounted.stagingDir;
      realMutation = mounted.registryService.mutateRestoreRegistryDurably;
      return { ...mounted, cut };
    }

    function findDlaDb(root) {
      const stack = [root];
      while (stack.length) {
        const dir = stack.pop();
        let entries;
        try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch (_) { continue; }
        for (const entry of entries) {
          const candidate = path.join(dir, entry.name);
          if (entry.isDirectory()) stack.push(candidate);
          else if (entry.name === 'dla.sqlite') return candidate;
        }
      }
      return null;
    }

    const registryPath = () => path.join(routesFixture.notesDir, 'terrariums.json');
    function registryHasTerra() {
      try {
        const registry = JSON.parse(fs.readFileSync(registryPath(), 'utf8'));
        return (registry.terrariums || []).some(item => item && item.id === 'terra');
      } catch (_) {
        return false;
      }
    }

    function notesSnapshot() {
      const files = {};
      function visit(dir, relative = '') {
        for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
          const next = path.join(relative, entry.name);
          const full = path.join(dir, entry.name);
          if (entry.isDirectory()) visit(full, next);
          else if (entry.isFile()) files[next] = fs.readFileSync(full).toString('base64');
          else throw new Error('Unexpected non-file fixture entry');
        }
      }
      visit(routesFixture.notesDir);
      return files;
    }

    async function applyWithoutNotesWrites(client, id, sha256) {
      const writes = [];
      const write = fs.writeFileSync;
      const rename = fs.renameSync;
      const inNotes = value => typeof value === 'string' &&
        path.resolve(value).startsWith(`${routesFixture.notesDir}${path.sep}`);
      const writeSpy = jest.spyOn(fs, 'writeFileSync').mockImplementation(function (file, ...args) {
        const result = write.call(this, file, ...args);
        if (inNotes(file)) writes.push(file);
        return result;
      });
      const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation(function (from, to) {
        const result = rename.call(this, from, to);
        if (inNotes(from) || inNotes(to)) writes.push(to);
        return result;
      });
      try {
        const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
        expect(writes).toEqual([]);
        return response;
      } finally {
        writeSpy.mockRestore();
        renameSpy.mockRestore();
      }
    }

    test('applies a real archive: DLA is published, notes are written and the job reaches applied', async () => {
      const executeDla = jest.fn(restoreDla);
      const port = createRecoveryPort({ restoreDla: executeDla });
      const { client, jobs, lockState } = mountWith({ port });
      const { id, sha256 } = await uploadPreviewed(client);

      const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.sensor_authority).toMatchObject({ status: 'dormant' });
      expect(response.body.sensor_authority.counts.sensor_events).toBeGreaterThan(0);
      expect(findDlaDb(port.recoveryRoot)).toBeTruthy();
      expect(registryHasTerra()).toBe(true);
      expect(jobs.get(id).status).toBe('applied');
      expect(jobs.get(id).dlaPublished).toBe(true);
      expect(jobs.get(id).restoredEpochs).toEqual({});
      expect(jobs.get(id).registryRestoreState.repairIntents).toEqual([]);
      expect(lockState.activeJobId).toBeNull();
      expect(executeDla).toHaveBeenCalledTimes(1);
    }, 30000);

    test('typed DLA unchanged registry preserves raw bytes while overwriting notes and releasing the proven lock', async () => {
      const executeDla = jest.fn(restoreDla);
      const port = createRecoveryPort({ restoreDla: executeDla });
      let realMutation, realResume;
      const mutateRestoreRegistryDurably = jest.fn((...args) => realMutation(...args));
      const resumeRestoreRegistryPublication = jest.fn((...args) => realResume(...args));
      const { client, jobs, stagingDir, lockState, registryService, registryRecovery } = mountWith({
        port, overrides: { mutateRestoreRegistryDurably, resumeRestoreRegistryPublication }
      });
      realMutation = registryService.mutateRestoreRegistryDurably;
      realResume = registryService.resumeRestoreRegistryPublication;
      const incoming = await readSelectiveArchivedRegistry(validArchiveBuffer, validManifest);
      const existing = { ...incoming, default_terrarium: incoming.default_terrarium || 'terra' };
      const registryBytes = Buffer.from(`${JSON.stringify(existing, null, 4)}\n\n`);
      fs.writeFileSync(registryPath(), registryBytes);
      const config = path.join(routesFixture.notesDir, 'terra', 'config.json');
      fs.mkdirSync(path.dirname(config), { recursive: true });
      const previousConfig = Buffer.from('{"synthetic_old":true}\n');
      fs.writeFileSync(config, previousConfig);
      const { id, sha256 } = await uploadPreviewed(client);
      const verifyTerminal = jest.spyOn(registryRecovery, 'verifyTerminal');
      let response, terminalCalls, terminalResults;
      try {
        response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });
      } finally {
        terminalCalls = [...verifyTerminal.mock.calls];
        terminalResults = [...verifyTerminal.mock.results];
        verifyTerminal.mockRestore();
      }
      expect(response.status).toBe(200);
      expect(response.body.success).toBe(true);
      expect(response.body.sensor_authority.status).toBe('dormant');
      expect(fs.readFileSync(config)).not.toEqual(previousConfig);
      expect(fs.readFileSync(registryPath())).toEqual(registryBytes);
      expect(mutateRestoreRegistryDurably).not.toHaveBeenCalled();
      expect(resumeRestoreRegistryPublication).not.toHaveBeenCalled();
      expect(registryService.readPendingRestorePublication()).toBeNull();
      expect(registryRecovery.readReceipt(id)).toBeNull();
      const { recordPath } = restoreJobs.restoreJobPaths(stagingDir, id);
      const durable = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
      const digest = crypto.createHash('sha256').update(registryBytes).digest('hex');
      expect(durable.registryRestoreState.unchangedRegistrySha256).toBe(digest);
      expect(durable.registryRestoreState.cleanupAuthorization).toEqual({
        unchangedRegistrySha256: digest, repairSha256: durable.registryRestoreState.repairSha256
      });
      expect(durable.registryRestoreState.cleanupCompleted).toBe(true);
      expect(durable.status).toBe('applied');
      expect(executeDla).toHaveBeenCalledTimes(1);
      expect(findDlaDb(port.recoveryRoot)).toBeTruthy();
      const verified = terminalCalls.findIndex(([_record, lock]) => lock.jobId === id && lock.token === durable.registryRestoreAuth.lockToken);
      expect(verified).toBeGreaterThanOrEqual(0);
      expect(terminalResults[verified]).toMatchObject({ type: 'return', value: true });
      expect(restoreJobs.readRestoreLock(restoreJobs.restoreLockPath(stagingDir))).toBeNull();
      expect(lockState.activeJobId).toBeNull();
    }, 30000);

    test('typed DLA overwrite refuses a changed checkpointed config after registry WAL publication', async () => {
      const port = createRecoveryPort({ restoreDla: jest.fn(restoreDla) });
      const { client, jobs, stagingDir, lockState, registryService, registryRecovery, cut } = mountReceiptCut(port);
      const config = path.join(routesFixture.notesDir, 'terra', 'config.json');
      fs.mkdirSync(path.dirname(config), { recursive: true });
      fs.writeFileSync(config, '{"synthetic_old":true}\n');
      const { id, sha256 } = await uploadPreviewed(client);
      const first = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });
      expect(first.body.success).not.toBe(true);
      expect(jobs.get(id).status).toBe('interrupted');
      expect(jobs.get(id).filesWritten).toContain('notes/terra/config.json');
      expect(registryService.readPendingRestorePublication()).toEqual(cut.participant);
      expect(registryRecovery.readReceipt(id)).toBeNull();
      const lockPath = restoreJobs.restoreLockPath(stagingDir);
      const lock = restoreJobs.readRestoreLock(lockPath);
      expect(lock.jobId).toBe(id);
      const tampered = Buffer.from('{"synthetic_concurrent_change":true}\n');
      fs.writeFileSync(config, tampered);
      const retry = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });
      expect(retry.status).not.toBe(200);
      expect(retry.body.success).not.toBe(true);
      expect(cut.seals).toBe(1);
      expect(fs.readFileSync(config)).toEqual(tampered);
      expect(jobs.get(id).status).toBe('interrupted');
      expect(restoreJobs.readRestoreLock(lockPath)).toEqual(lock);
      expect(lockState.activeJobId).toBe(id);
      expect(registryService.readPendingRestorePublication()).toEqual(cut.participant);
      expect(registryRecovery.readReceipt(id)).toBeNull();
    }, 30000);

    test('typed DLA receipt interruption resumes the same authorized publication without rewriting notes', async () => {
      const executeDla = jest.fn(restoreDla);
      const port = createRecoveryPort({ restoreDla: executeDla });
      const { client, jobs, stagingDir, lockState, registryService, registryRecovery, cut } = mountReceiptCut(port);
      const { id, sha256 } = await uploadPreviewed(client);
      const first = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
      expect(cut.seals).toBe(1);
      expect(first.body.success).not.toBe(true);
      expect(jobs.get(id).status).toBe('interrupted');
      expect(cut.lock.jobId).toBe(id);
      const lockPath = restoreJobs.restoreLockPath(stagingDir);
      expect(restoreJobs.readRestoreLock(lockPath)).toEqual(cut.lock);
      expect(lockState.activeJobId).toBe(id);
      const wal = registryService.readPendingRestorePublication();
      expect(wal).toEqual(cut.participant);
      expect(registryRecovery.readReceipt(id)).toBeNull();
      const proof = registryRecovery.probe();
      expect(proof.registryState).toBe('target');
      expect(proof.registrySnapshot.sha256).toBe(cut.participant.targetSha256);
      expect(proof.registrySnapshot.registry.terrariums.some(item => item.id === 'terra')).toBe(true);
      await expect(registryService.mutateRegistryDurably(current => current))
        .rejects.toMatchObject({ code: 'REGISTRY_PUBLICATION_PENDING' });
      expect(registryHasTerra()).toBe(true);
      expect(crypto.createHash('sha256').update(fs.readFileSync(registryPath())).digest('hex')).toBe(cut.participant.targetSha256);
      const { recordPath } = restoreJobs.restoreJobPaths(stagingDir, id);
      const durable = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
      expect(durable.filesWritten.length).toBeGreaterThan(0);
      expect(durable.dlaPublished).toBe(true);
      expect(durable.sensorAuthorityResult.status).toBe('dormant');
      expect(findDlaDb(port.recoveryRoot)).toBeTruthy();
      expect(executeDla).toHaveBeenCalledTimes(1);
      const ordinaryPaths = durable.filesWritten.map(file => path.join(routesFixture.notesDir, file.replace(/^notes\//, '')));
      const before = ordinaryPaths.map(file => fs.readFileSync(file));
      const ordinaryWrites = [];
      const isOrdinary = file => typeof file === 'string' && ordinaryPaths.some(target => file === target || file.startsWith(`${target}.`));
      const write = fs.writeFileSync;
      const rename = fs.renameSync;
      const writeSpy = jest.spyOn(fs, 'writeFileSync').mockImplementation(function (file, ...args) {
        if (isOrdinary(file)) ordinaryWrites.push(file);
        return write.call(this, file, ...args);
      });
      const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation(function (from, to) {
        if (isOrdinary(from) || isOrdinary(to)) ordinaryWrites.push(to);
        return rename.call(this, from, to);
      });
      const verifyTerminal = jest.spyOn(registryRecovery, 'verifyTerminal');
      let resumed;
      let terminalCalls;
      let terminalResults;
      try {
        // Same-process resume deliberately retains the actual job, lock, WAL and recovery roots.
        resumed = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
      } finally {
        terminalCalls = [...verifyTerminal.mock.calls];
        terminalResults = [...verifyTerminal.mock.results];
        verifyTerminal.mockRestore();
        writeSpy.mockRestore();
        renameSpy.mockRestore();
      }
      expect(resumed.status).toBe(200);
      expect(resumed.body.success).toBe(true);
      expect(executeDla).toHaveBeenCalledTimes(2);
      expect(jobs.get(id).dlaCheckpoint.replayed).toBe(true);
      expect(ordinaryWrites).toEqual([]);
      expect(ordinaryPaths.map(file => fs.readFileSync(file))).toEqual(before);
      expect(registryRecovery.readReceipt(id)).toEqual(cut.participant);
      expect(registryService.readPendingRestorePublication()).toBeNull();
      expect(terminalResults.some(result => result.type === 'return' && result.value === true)).toBe(true);
      expect(terminalCalls.some(([_record, lock]) => lock.token === cut.lock.token && lock.jobId === id)).toBe(true);
      expect(restoreJobs.readRestoreLock(lockPath)).toBeNull();
      expect(lockState.activeJobId).toBeNull();
      expect(jobs.get(id).status).toBe('applied');
    }, 30000);

    test('DLA-bearing apply refuses legacy lifecycle hook before repair or domain writes', async () => {
      const sentinel = path.join(routesFixture.notesDir, 'primary', 'config.json');
      const repair = jest.fn(async () => fs.writeFileSync(sentinel, 'synthetic repair'));
      const legacy = jest.fn(async (_options, callback) => {
        await repair();
        return callback({ baselineLocksHeld: new Set() });
      });
      const executeDla = jest.fn(restoreDla);
      const port = createRecoveryPort({ restoreDla: executeDla });
      const { client, jobs } = mountWith({ port, overrides: {
        lifecycleRestoreHooks: { withRestoreLocks: legacy, applyRestore: repair }
      } });
      const { id, sha256 } = await uploadPreviewed(client);
      const before = notesSnapshot();
      const response = await applyWithoutNotesWrites(client, id, sha256);

      expect(response.status).toBe(500);
      expect(response.body.code).toBe('RESTORE_APPLY_INTERRUPTED');
      expect(jobs.get(id).status).toBe('interrupted');
      expect(legacy).not.toHaveBeenCalled();
      expect(repair).not.toHaveBeenCalled();
      expect(executeDla).not.toHaveBeenCalled();
      expect(findDlaDb(port.recoveryRoot)).toBeNull();
      expect(notesSnapshot()).toEqual(before);
      expect(registryHasTerra()).toBe(false);
    }, 30000);

    test('advertised ordered hook cannot skip this attempt DLA despite an old published checkpoint', async () => {
      let attempts = 0;
      const ordered = jest.fn(async (_options, callback, publishDla) => {
        attempts += 1;
        if (attempts === 1) {
          await publishDla();
          throw Object.assign(new Error('synthetic interruption after DLA checkpoint'), { code: 'INJECTED_CRASH' });
        }
        return callback({ baselineLocksHeld: new Set(), assertBaselineLocksOwned: () => {} });
      });
      const repair = jest.fn();
      const executeDla = jest.fn(restoreDla);
      const port = createRecoveryPort({ restoreDla: executeDla });
      const { client, jobs, stagingDir } = mountWith({ port, overrides: {
        lifecycleRestoreHooks: { withOrderedRestoreApplyLocks: ordered, applyRestore: repair }
      } });
      const { id, sha256 } = await uploadPreviewed(client);
      const before = notesSnapshot();
      const first = await applyWithoutNotesWrites(client, id, sha256);
      expect(first.status).toBe(500);
      expect(first.body.code).toBe('RESTORE_APPLY_INTERRUPTED');
      const { recordPath } = restoreJobs.restoreJobPaths(stagingDir, id);
      expect(JSON.parse(fs.readFileSync(recordPath, 'utf8')).dlaPublished).toBe(true);
      const response = await applyWithoutNotesWrites(client, id, sha256);

      expect(response.status).toBe(500);
      expect(response.body.code).toBe('RESTORE_APPLY_INTERRUPTED');
      expect(jobs.get(id).status).toBe('interrupted');
      expect(ordered).toHaveBeenCalledTimes(2);
      expect(repair).not.toHaveBeenCalled();
      expect(executeDla).toHaveBeenCalledTimes(1);
      expect(findDlaDb(port.recoveryRoot)).toBeTruthy();
      expect(notesSnapshot()).toEqual(before);
      expect(registryHasTerra()).toBe(false);
    }, 30000);

    test('DLA checkpoint persistence failure interrupts before ordinary notes writes', async () => {
      const executeDla = jest.fn(restoreDla);
      const port = createRecoveryPort({ restoreDla: executeDla });
      const { client, jobs, stagingDir } = mountWith({ port });
      const { id, sha256 } = await uploadPreviewed(client);
      const before = notesSnapshot();
      const write = fs.writeFileSync;
      const rename = fs.renameSync;
      const notesWrites = [];
      const inNotes = file => typeof file === 'string' && path.resolve(file).startsWith(`${routesFixture.notesDir}${path.sep}`);
      let injected = false;
      const spy = jest.spyOn(fs, 'writeFileSync').mockImplementation(function (file, data, ...args) {
        if (!injected && typeof file === 'string' && path.resolve(file).startsWith(`${stagingDir}${path.sep}`)) {
          try {
            const record = JSON.parse(String(data));
            if (record.id === id && record.dlaCheckpoint?.phase === 'starting') {
              injected = true;
              throw Object.assign(new Error('synthetic checkpoint failure'), { code: 'EIO' });
            }
          } catch (error) {
            if (error.code === 'EIO') throw error;
          }
        }
        if (inNotes(file)) notesWrites.push(file);
        return write.call(this, file, data, ...args);
      });
      const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation(function (from, to) {
        if (inNotes(from) || inNotes(to)) notesWrites.push(to);
        return rename.call(this, from, to);
      });
      let response;
      try {
        response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
      } finally {
        spy.mockRestore();
        renameSpy.mockRestore();
      }
      expect(injected).toBe(true);
      expect(notesWrites).toEqual([]);
      expect(response.status).toBe(500);
      expect(response.body.code).toBe('RESTORE_APPLY_INTERRUPTED');
      expect(jobs.get(id).status).toBe('interrupted');
      expect(executeDla).not.toHaveBeenCalled();
      expect(findDlaDb(port.recoveryRoot)).toBeNull();
      expect(notesSnapshot()).toEqual(before);
    }, 30000);

    test('lost ordered lease after a durable file checkpoint preserves the prefix and dormant DLA', async () => {
      let leaseOwned = true;
      let lostCode;
      const assertBaselineLocksOwned = jest.fn(() => {
        if (!leaseOwned) {
          const error = Object.assign(new Error('synthetic expired baseline lease'), { code: 'RESTORE_BASELINE_LOCK_LOST' });
          lostCode = error.code;
          throw error;
        }
      });
      const ordered = jest.fn(async (options, callback, publishDla) => {
        expect(options.requireBaselineLeaseFence).toBe(true);
        await publishDla();
        assertBaselineLocksOwned();
        return callback({ baselineLocksHeld: new Set(options.terrariumIds), assertBaselineLocksOwned });
      });
      const executeDla = jest.fn(restoreDla);
      const port = createRecoveryPort({ restoreDla: executeDla });
      let realMutation;
      const mutateRestoreRegistryDurably = jest.fn((...args) => realMutation(...args));
      const { client, jobs, stagingDir, lockState, registryService } = mountWith({
        port, overrides: { mutateRestoreRegistryDurably, lifecycleRestoreHooks: { withOrderedRestoreApplyLocks: ordered } }
      });
      realMutation = registryService.mutateRestoreRegistryDurably;
      const { id, sha256, preview } = await uploadPreviewed(client);
      expect(preview.body.preview.files.map(({ path: file, action }) => ({ file, action }))).toEqual(expect.arrayContaining([
        { file: 'notes/terra/branding/fixture.json', action: 'write' },
        { file: 'notes/terra/config.json', action: 'write' }
      ]));
      const { recordPath } = restoreJobs.restoreJobPaths(stagingDir, id);
      const write = fs.writeFileSync;
      const rename = fs.renameSync;
      const fsync = fs.fsyncSync;
      const laterWrites = [];
      let checkpoint;
      let prefixBytes;
      const inNotes = file => typeof file === 'string' && path.resolve(file).startsWith(`${routesFixture.notesDir}${path.sep}`);
      const writeSpy = jest.spyOn(fs, 'writeFileSync').mockImplementation(function (file, ...args) {
        if (!leaseOwned && inNotes(file)) laterWrites.push(file);
        return write.call(this, file, ...args);
      });
      const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation(function (from, to) {
        if (!leaseOwned && (inNotes(from) || inNotes(to))) laterWrites.push(to);
        return rename.call(this, from, to);
      });
      const fsyncSpy = jest.spyOn(fs, 'fsyncSync').mockImplementation(function (fd) {
        const result = fsync.call(this, fd);
        if (leaseOwned) {
          try {
            const actual = fs.fstatSync(fd);
            const staging = fs.statSync(stagingDir);
            if (actual.isDirectory() && actual.dev === staging.dev && actual.ino === staging.ino) {
              const record = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
              if (record.dlaPublished === true && record.filesWritten?.length === 1) {
                checkpoint = record;
                const relative = record.filesWritten[0].replace(/^notes\//, '');
                prefixBytes = fs.readFileSync(path.join(routesFixture.notesDir, relative));
                leaseOwned = false;
              }
            }
          } catch (_) { /* The checkpoint is not yet durable. */ }
        }
        return result;
      });
      let response;
      try {
        response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
      } finally {
        writeSpy.mockRestore();
        renameSpy.mockRestore();
        fsyncSpy.mockRestore();
      }
      expect(checkpoint.filesWritten).toHaveLength(1);
      expect(lostCode).toBe('RESTORE_BASELINE_LOCK_LOST');
      expect(response.status).toBe(500);
      expect(response.body.code).toBe('RESTORE_APPLY_INTERRUPTED');
      expect(jobs.get(id).status).toBe('interrupted');
      expect(jobs.get(id).filesWritten).toEqual(checkpoint.filesWritten);
      expect(lockState.activeJobId).toBe(id);
      expect(laterWrites).toEqual([]);
      expect(registryHasTerra()).toBe(false);
      expect(mutateRestoreRegistryDurably).not.toHaveBeenCalled();
      expect(executeDla).toHaveBeenCalledTimes(1);
      expect(ordered).toHaveBeenCalledTimes(1);
      const durable = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
      expect(durable.filesWritten).toEqual(checkpoint.filesWritten);
      expect(durable.dlaPublished).toBe(true);
      expect(durable.dlaCheckpoint.phase).toBe('published');
      expect(durable.sensorAuthorityResult.status).toBe('dormant');
      expect(findDlaDb(port.recoveryRoot)).toBeTruthy();
      const first = checkpoint.filesWritten[0].replace(/^notes\//, '');
      expect(fs.readFileSync(path.join(routesFixture.notesDir, first))).toEqual(prefixBytes);

      const registry = JSON.parse(fs.readFileSync(registryPath(), 'utf8'));
      const changedRegistry = JSON.stringify({ ...registry, default_terrarium: 'camera-off' });
      fs.writeFileSync(registryPath(), changedRegistry);
      leaseOwned = true;
      const retry = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
      expect(retry.status).toBe(409);
      expect(retry.body.code).toBe('REGISTRY_CAS_MISMATCH');
      expect(jobs.get(id).status).toBe('interrupted');
      expect(lockState.activeJobId).toBe(id);
      expect(executeDla).toHaveBeenCalledTimes(2);
      expect(jobs.get(id).dlaCheckpoint.replayed).toBe(true);
      expect(fs.readFileSync(registryPath(), 'utf8')).toBe(changedRegistry);
    }, 30000);

    test('restores DLA before ANY notes write', async () => {
      let notesPresentDuringDla = null;
      const port = createRecoveryPort({
        restoreDla: async args => {
          notesPresentDuringDla = registryHasTerra();
          return restoreDla(args);
        }
      });
      const { client } = mountWith({ port });
      const { id, sha256 } = await uploadPreviewed(client);

      const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

      expect(response.status).toBe(200);
      expect(notesPresentDuringDla).toBe(false);
      expect(findDlaDb(port.recoveryRoot)).toBeTruthy();
    }, 30000);

    test('resume revalidates the retained published DLA through restoreDla before finishing notes', async () => {
      let restoreAttempts = 0;
      const port = createRecoveryPort({
        restoreDla: async args => {
          restoreAttempts += 1;
          const result = await restoreDla(args);
          if (restoreAttempts === 1) {
            throw Object.assign(new Error('injected post-publication crash'), { code: 'INJECTED_CRASH' });
          }
          return result;
        }
      });
      const { client, jobs } = mountWith({ port });
      const { id, sha256 } = await uploadPreviewed(client);

      const first = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
      expect(first.status).toBe(500);
      expect(jobs.get(id).status).toBe('interrupted');
      expect(findDlaDb(port.recoveryRoot)).toBeTruthy();
      expect(registryHasTerra()).toBe(false);
      const recoveryId = jobs.get(id).recoveryId;

      const second = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
      expect(second.status).toBe(200);
      expect(second.body.success).toBe(true);
      expect(jobs.get(id).status).toBe('applied');
      expect(jobs.get(id).recoveryId).toBe(recoveryId);
      expect(jobs.get(id).dlaCheckpoint.replayed).toBe(true);
      expect(registryHasTerra()).toBe(true);
      expect(restoreAttempts).toBe(2);
    }, 30000);

    test('default-off capability refuses an authority archive with zero notes writes', async () => {
      const { client } = mountWith({ enabled: false, port: createRecoveryPort() });
      const upload = await client.post('/api/backup/restore/jobs').attach('archive', validArchiveBuffer, 'backup.zip');
      expect(upload.status).toBe(201);

      const preview = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});

      expect(preview.status).toBe(409);
      expect(preview.body.code).toBe('UNSUPPORTED_MANIFEST');
      expect(registryHasTerra()).toBe(false);
    });

    test('capability flag without an operational port still refuses before any mutation', async () => {
      const { client, jobs } = mountWith({ enabled: true });
      const { id, sha256 } = await uploadPreviewed(client);

      const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });

      expect(response.status).toBe(400);
      expect(response.body.code).toBe('SENSOR_AUTHORITY_APPLY_UNSUPPORTED');
      expect(registryHasTerra()).toBe(false);
      expect(jobs.get(id).status).not.toBe('applied');
    });

    test('a wrong immutable SHA confirmation is rejected before any DLA restore or notes write', async () => {
      const port = createRecoveryPort();
      const { client, jobs } = mountWith({ port });
      const { id } = await uploadPreviewed(client);

      const response = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256: '0'.repeat(64), mode: 'additive' });

      expect(response.status).toBe(409);
      expect(response.body.code).toBe('RESTORE_JOB_HASH_MISMATCH');
      expect(findDlaDb(port.recoveryRoot)).toBeNull();
      expect(registryHasTerra()).toBe(false);
      expect(jobs.get(id).status).not.toBe('applied');
    });
  });
});
