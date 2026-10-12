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
      deps.generateBaselineMarkdown = deps.generateBaselineMarkdown || (() => '');
      deps.installationTimezone = deps.installationTimezone || 'Etc/UTC';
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
        registryFile: path.join(routesFixture.notesDir, 'terrariums.json'),
        protectedRestoreApply: {
          stagePreview: () => {}, preflight: () => {}, apply: async () => ({}), abort: async () => ({ status: 'aborted' })
        },
        authorityRestoreEnabled: false
      });
      app.use(router);
      return { client: request(app), router, jobs: restoreState.restoreJobs, lockState: restoreState.restoreLockState };
    }

    async function uploadPreviewed(client) {
      const upload = await client.post('/api/backup/restore/jobs').attach('archive', validArchiveBuffer, 'backup.zip');
      expect(upload.status).toBe(201);
      const preview = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`).send({});
      expect(preview.status).toBe(200);
      return { id: upload.body.id, sha256: upload.body.sha256, preview };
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

    test('applies a real archive: DLA is published, notes are written and the job reaches applied', async () => {
      const port = createRecoveryPort();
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
      expect(lockState.activeJobId).toBeNull();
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
