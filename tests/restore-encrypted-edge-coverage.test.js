'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');

const { createRestoreApplyEngine } = require('../lib/restore-apply');
const {
  readBackupManifest,
  buildRestorePreview,
  assertRestoreManifestPathAllowed
} = require('../lib/restore-preview');
const { readSelectiveArchivedRegistry } = require('../lib/restore-selective-registry');
const {
  writeRestoreJobFilesForApply,
  failApplyForJob,
  performRestoreJobApply
} = require('../lib/restore-job/apply-pipeline');
const { buildRestoreJobConflictCheck } = require('../lib/restore-job/conflict-check');
const { buildSelectiveRestorePlan } = require('../lib/restore-job/selective');
const { createZipBuffer, sha256Hex } = require('../lib/archive-helper');
const { createEncryptedFixture, readSmallFixture } = require('./helpers/blue-whale-c06b-fixture');
const { openEncryptedRestoreDataset } = require('../lib/restore-encrypted-dataset');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const registerSelectiveRegistryEdgeTests = require('./helpers/restore-encrypted-edge-registry-tests');
const registerRouteHelperEdgeTests = require('./helpers/restore-encrypted-edge-routes-tests');

describe('C06b restore encrypted edge coverage closure', () => {
  let rootDir;

  beforeEach(() => {
    rootDir = fs.mkdtempSync(path.join(os.tmpdir(), 'c06b-edge-cov-'));
  });

  afterEach(() => {
    if (rootDir && fs.existsSync(rootDir)) {
      fs.rmSync(rootDir, { recursive: true, force: true });
    }
  });

  describe('restore-apply edge coverage', () => {
    const f = createRoutesBackupFixtures('temp_c06b_edge_restore_apply');
    beforeEach(() => f.resetFixtures());
    afterAll(() => f.cleanTestDir());

    test('branch 446: care validation readIncoming uses prepared bytes and bypasses zip reader, writes byte exact', async () => {
      const baseline = { bioactive: false, residents: [{ id: 'gecko1', name: 'Gecko' }] };
      fs.writeFileSync(path.join(f.notesDir, 'primary', 'enclosure_baseline.json'), JSON.stringify(baseline));

      const careRel = 'notes/primary/care/resident-weights.jsonl';
      const careBytes = Buffer.from(JSON.stringify({ type: 'resident_weight', version: 2,
        record_id: '123e4567-e89b-42d3-a456-000000000001', corrects: null,
        terrarium_id: 'primary', resident_id: 'gecko1', context_epoch: 'a'.repeat(64), request_hash: 'b'.repeat(64),
        source_value: '25', source_unit: 'g', grams: '25', measured_date: '2026-07-01',
        entered_at: '2026-07-01T12:00:00.000Z', note: '', actor: { kind: 'keeper', label: 'Fixture' } }) + '\n');
      const zip = await f.archiveFor({
        terrariums: [{ id: 'primary', name: 'Primary', role: 'animal', has_camera: false, has_sensors: false }],
        files: [{ path: careRel, buffer: careBytes }]
      });

      const mockReadZip = jest.fn((buf, name) => careBytes);
      const engine = createRestoreApplyEngine({
        ...f.backupDeps({ crypto }),
        readZipEntryBuffer: mockReadZip,
        path
      });

      const preview = await f.buildRestorePreview({ buffer: zip.buffer, notesDir: f.notesDir });
      const writes = preview.files.filter(file => file.path === careRel);

      // Case A: preparedPlan supplied -> readIncoming returns preparedPlan buffer, mockReadZip is not called
      const preparedBytes = Buffer.from(careBytes);
      const preparedPlan = {
        entries: {
          [careRel]: {
            buffer: preparedBytes,
            targetPath: path.join(f.notesDir, 'primary/care/resident-weights.jsonl'),
            corrections: []
          }
        }
      };

      mockReadZip.mockClear();
      const res1 = await engine.writeRestoreFiles({
        buffer: zip.buffer,
        notesDir: f.notesDir,
        writes,
        legacyPathRewrites: [],
        audit: engine.createRestoreAudit([{ id: 'primary' }]),
        baselineLocksHeld: new Set(['primary']),
        careFileSnapshots: { [careRel]: { exists: false, sha256: null } },
        preparedPlan
      });

      expect(res1.filesWritten).toEqual([careRel]);
      expect(mockReadZip).not.toHaveBeenCalled();
      const writtenBytes1 = fs.readFileSync(path.join(f.notesDir, 'primary/care/resident-weights.jsonl'));
      expect(writtenBytes1).toEqual(preparedBytes);

      // Clean up for Case B
      fs.unlinkSync(path.join(f.notesDir, 'primary/care/resident-weights.jsonl'));

      // Case B: preparedPlan omitted -> readIncoming falls back to readZipEntryBuffer, writes byte exact
      mockReadZip.mockClear();
      const res2 = await engine.writeRestoreFiles({
        buffer: zip.buffer,
        notesDir: f.notesDir,
        writes,
        legacyPathRewrites: [],
        audit: engine.createRestoreAudit([{ id: 'primary' }]),
        baselineLocksHeld: new Set(['primary']),
        careFileSnapshots: { [careRel]: { exists: false, sha256: null } },
        preparedPlan: null
      });

      expect(res2.filesWritten).toEqual([careRel]);
      expect(mockReadZip).toHaveBeenCalled();
      const writtenBytes2 = fs.readFileSync(path.join(f.notesDir, 'primary/care/resident-weights.jsonl'));
      expect(writtenBytes2).toEqual(careBytes);
    });

    test('line 97: applyRestoreLifecycle evaluates default arguments when called with empty inputs', async () => {
      const applyRestore = jest.fn();
      const engine = createRestoreApplyEngine({
        ...f.backupDeps({ crypto }),
        lifecycleRestoreHooks: { applyRestore }
      });

      await engine.applyRestoreLifecycle();
      expect(applyRestore).toHaveBeenCalledWith({
        terrariumIds: [],
        restoredEpochs: {},
        context: null,
        incomingTerrariums: [],
        baselineLocksHeld: expect.any(Set)
      });
    });
  });

  describe('restore-preview edge coverage', () => {
    test('line 124 & 265: authority manifest options forApply without capability rejects; buildRestorePreview surfaces dormant summary', async () => {
      const fixture = await createEncryptedFixture(rootDir, { authority: true, baseline: true });
      const rows = await readSmallFixture(fixture);
      const zip = await createZipBuffer(rows.map(r => ({ name: r.name, buffer: r.bytes })));

      // Line 124: readBackupManifest with forApply: true and sensorAuthorityArchiveEnabled: true (no operational recoveryPort)
      await expect(
        readBackupManifest(zip.buffer, { forApply: true, sensorAuthorityArchiveEnabled: true })
      ).rejects.toMatchObject({
        code: 'SENSOR_AUTHORITY_APPLY_UNSUPPORTED',
        status: 400
      });

      // Line 265 & 347: buildRestorePreview with sensorAuthorityArchiveEnabled: true returns dormant summary
      const notesDir = path.join(rootDir, 'preview-notes');
      fs.mkdirSync(notesDir, { recursive: true });
      const preview = await buildRestorePreview({
        buffer: zip.buffer,
        notesDir,
        options: { sensorAuthorityArchiveEnabled: true }
      });
      expect(preview.sensor_authority).toMatchObject({
        status: 'dormant',
        historical_sensor_events_count: 0
      });
    });

    test('line 117 & 121: readBackupManifest rejects unparseable selective manifest or schema validation failure', async () => {
      // Line 117: JSON.parse succeeds, but parseSelectiveManifestBytes fails due to duplicate key
      const duplicateKeyJson = '{"format":"terrarium-tracker-backup","version":2,"archive_scope":"selective","dup":1,"dup":2}';
      const duplicateKeyZip = await createZipBuffer([
        { name: 'backup-manifest.json', buffer: Buffer.from(duplicateKeyJson) }
      ]);
      await expect(readBackupManifest(duplicateKeyZip.buffer)).rejects.toMatchObject({
        code: 'UNSUPPORTED_MANIFEST'
      });

      // Line 121: selective manifest passes parseSelectiveManifestBytes but fails schema validation
      const invalidSchemaJson = JSON.stringify({
        format: 'terrarium-tracker-backup',
        version: 2,
        archive_scope: 'selective'
      });
      const invalidSchemaZip = await createZipBuffer([
        { name: 'backup-manifest.json', buffer: Buffer.from(invalidSchemaJson) }
      ]);
      await expect(readBackupManifest(invalidSchemaZip.buffer)).rejects.toMatchObject({
        code: 'UNSUPPORTED_MANIFEST'
      });
    });

    test('lines 167, 170, 256, 259: reject manifest and archive paths matching lifecycle or repair journals', async () => {
      const notesDir = path.join(rootDir, 'notes-journal');
      fs.mkdirSync(notesDir, { recursive: true });

      const zipWithLifecycleJournal = await createZipBuffer([
        {
          name: 'backup-manifest.json',
          buffer: Buffer.from(JSON.stringify({
            format: 'terrarium-tracker-backup',
            version: 1,
            files: [{ path: 'notes/habitat/enclosure_baseline.json.lifecycle-journals/test' }]
          }))
        },
        { name: 'notes/habitat/enclosure_baseline.json.lifecycle-journals/test', buffer: Buffer.from('x') }
      ]);

      await expect(buildRestorePreview({ buffer: zipWithLifecycleJournal.buffer, notesDir })).rejects.toMatchObject({
        code: 'UNSUPPORTED_MANIFEST_PATH'
      });

      const zipWithRepairJournal = await createZipBuffer([
        {
          name: 'backup-manifest.json',
          buffer: Buffer.from(JSON.stringify({
            format: 'terrarium-tracker-backup',
            version: 1,
            files: [{ path: 'notes/habitat/enclosure_baseline.json.restore-repair-journals' }]
          }))
        },
        { name: 'notes/habitat/enclosure_baseline.json.restore-repair-journals', buffer: Buffer.from('journal') }
      ]);
      await expect(buildRestorePreview({ buffer: zipWithRepairJournal.buffer, notesDir })).rejects.toMatchObject({
        code: 'UNSUPPORTED_MANIFEST_PATH'
      });
      expect(() => assertRestoreManifestPathAllowed(
        'notes/habitat/enclosure_baseline.json.restore-repair-journals',
        { terrariums: [{ id: 'habitat' }] }
      )).toThrow(expect.objectContaining({ code: 'UNSUPPORTED_MANIFEST_PATH' }));
    });

    test('lines 293-294 & 311: care restore validation errors convert to 409 and care snapshots map replace_conflict vs write', async () => {
      const notesDir = path.join(rootDir, 'notes-care-preview');
      const careDir = path.join(notesDir, 'habitat/care');
      fs.mkdirSync(careDir, { recursive: true });

      // Baseline exists
      fs.writeFileSync(path.join(notesDir, 'habitat/enclosure_baseline.json'), JSON.stringify({ residents: [{ id: 'gecko1' }] }));
      // Care file on disk -> replace_conflict
      fs.writeFileSync(path.join(careDir, 'resident-weights.jsonl'), 'existing\n');

      const weightBytes = Buffer.from('{"resident_id":"gecko1","weight_grams":15,"recorded_at":"2026-07-01T00:00:00.000Z"}\n');
      const lengthBytes = Buffer.from('{"resident_id":"gecko1","length_mm":120,"recorded_at":"2026-07-01T00:00:00.000Z"}\n');

      const validCareZip = await createZipBuffer([
        {
          name: 'backup-manifest.json',
          buffer: Buffer.from(JSON.stringify({
            format: 'terrarium-tracker-backup',
            version: 1,
            terrariums: [{ id: 'habitat', name: 'Habitat', role: 'animal', has_camera: false, has_sensors: false }],
            files: [
              { path: 'notes/habitat/care/resident-weights.jsonl', size: weightBytes.length, sha256: sha256Hex(weightBytes) },
              { path: 'notes/habitat/care/resident-lengths.jsonl', size: lengthBytes.length, sha256: sha256Hex(lengthBytes) }
            ]
          }))
        },
        { name: 'notes/habitat/care/resident-weights.jsonl', buffer: weightBytes },
        { name: 'notes/habitat/care/resident-lengths.jsonl', buffer: lengthBytes }
      ]);

      const preview = await buildRestorePreview({ buffer: validCareZip.buffer, notesDir });
      const weightFile = preview.files.find(f => f.path.endsWith('resident-weights.jsonl'));
      const lengthFile = preview.files.find(f => f.path.endsWith('resident-lengths.jsonl'));
      expect(weightFile.action).toBe('replace_conflict');
      expect(lengthFile.action).toBe('write');

      // Care validation error -> 409
      const invalidWeightBytes = Buffer.from('{"type":"resident_weight","version":1}\n');
      const invalidCareZip = await createZipBuffer([
        {
          name: 'backup-manifest.json',
          buffer: Buffer.from(JSON.stringify({
            format: 'terrarium-tracker-backup',
            version: 1,
            terrariums: [{ id: 'habitat', name: 'Habitat', role: 'animal', has_camera: false, has_sensors: false }],
            files: [{ path: 'notes/habitat/care/resident-weights.jsonl', size: invalidWeightBytes.length, sha256: sha256Hex(invalidWeightBytes) }]
          }))
        },
        { name: 'notes/habitat/care/resident-weights.jsonl', buffer: invalidWeightBytes }
      ]);

      await expect(buildRestorePreview({ buffer: invalidCareZip.buffer, notesDir })).rejects.toMatchObject({
        status: 409,
        code: expect.stringMatching(/^RESTORE_WEIGHT_/)
      });

      const event = {
        version: 2,
        type: 'resident_weight',
        record_id: '123e4567-e89b-42d3-a456-000000000001',
        corrects: null,
        terrarium_id: 'habitat',
        resident_id: 'gecko1',
        context_epoch: 'a'.repeat(64),
        request_hash: 'b'.repeat(64),
        source_value: '15',
        source_unit: 'g',
        grams: '15',
        measured_date: '2026-07-01',
        entered_at: '2026-07-01T00:00:00.000Z',
        note: '',
        actor: { kind: 'keeper', label: 'Keeper' }
      };
      const eventBytes = Buffer.from(`${JSON.stringify(event)}\n`);
      const inaccessibleBaselineZip = await createZipBuffer([
        {
          name: 'backup-manifest.json',
          buffer: Buffer.from(JSON.stringify({
            format: 'terrarium-tracker-backup',
            version: 1,
            terrariums: [{ id: 'habitat', name: 'Habitat', role: 'animal', has_camera: false, has_sensors: false }],
            files: [{ path: 'notes/habitat/care/resident-weights.jsonl', size: eventBytes.length, sha256: sha256Hex(eventBytes) }]
          }))
        },
        { name: 'notes/habitat/care/resident-weights.jsonl', buffer: eventBytes }
      ]);
      fs.unlinkSync(path.join(notesDir, 'habitat/enclosure_baseline.json'));
      fs.mkdirSync(path.join(notesDir, 'habitat/enclosure_baseline.json'), { recursive: true });
      await expect(buildRestorePreview({ buffer: inaccessibleBaselineZip.buffer, notesDir })).rejects.toMatchObject({
        code: 'EISDIR'
      });
    });
  });

  registerSelectiveRegistryEdgeTests({ createZipBuffer, readSelectiveArchivedRegistry });

  describe('apply-pipeline edge coverage', () => {
    test('lines 39-43: failApplyForJob marks interrupted resume failure when hasRestoreEvidence is true', () => {
      const job = { id: 'job-1', filesWritten: ['notes/a.json'] };
      const persistJobSafely = jest.fn();
      const failJobCleanly = jest.fn();
      const releaseLockFor = jest.fn();

      const result = failApplyForJob(
        job,
        new Error('Resume failed'),
        { status: 500, body: { error: 'Failed' } },
        { releaseLockFor, restoreLockState: {}, failJobCleanly, persistJobSafely }
      );

      expect(result).toMatchObject({
        retainLock: true,
        status: 500,
        body: { error: 'Failed', job_id: 'job-1' }
      });
      expect(job.status).toBe('interrupted');
      expect(job.recoveryAbortRequired).toBe(true);
      expect(persistJobSafely).toHaveBeenCalledWith(job, 'recording an interrupted resume failure');
      expect(releaseLockFor).not.toHaveBeenCalled();
    });

    test('lines 217-219: handleRestoreApplyError catches typed care validation error and returns 409 with filesWritten', async () => {
      const job = {
        id: 'job-care-err',
        status: 'previewed',
        filesWritten: ['notes/first.json'],
        mode: 'additive'
      };
      const careError = Object.assign(new Error('Invalid care ledger weight'), {
        code: 'RESTORE_WEIGHT_INVALID'
      });
      const restoreApplyEngine = {
        createRestoreAudit: jest.fn(() => ({})),
        preflightRestoreFiles: jest.fn(async () => ({ entries: {} })),
        withRestoreLocks: jest.fn(async (opts, cb) => {
          throw careError;
        })
      };

      const context = {
        persistJobSafely: jest.fn(),
        failApplyForJob: jest.fn(),
        restoreJobPaths: () => ({ uploadPath: '/tmp/upload.zip' }),
        restoreStagingDir: '/tmp/staging',
        restoreApplyEngine,
        authorityRestoreEnabled: false,
        nowFn: () => Date.now(),
        installationTimezone: 'UTC',
        notesDir: '/tmp/notes',
        getRegistryTerrariums: () => [],
        cameraConfigurationValidation: () => {},
        mutateRegistryDurably: jest.fn(),
        saveRegistry: jest.fn(),
        loadRegistry: jest.fn(),
        logger: { error: jest.fn(), log: jest.fn() },
        isRestoreDiskFullError: () => false,
        beforeMutation: jest.fn(),
        sensorAuthorityArchiveEnabled: false,
        limits: {},
        fs: {}
      };

      const preview = {
        files: [{ path: 'notes/habitat/care/resident-weights.jsonl' }],
        manifest: { files: [] }
      };

      const result = await writeRestoreJobFilesForApply({
        job,
        mode: 'additive',
        preview,
        incomingTerrariums: [],
        merged: { registry: { terrariums: [] }, created: [], updated: [] },
        existingRegistry: { terrariums: [] },
        legacyPathRewrites: [],
        resumedFilePaths: new Set(),
        absentBaselinePaths: new Set(),
        context
      });

      expect(result).toMatchObject({
        ok: false,
        retainLock: true,
        status: 409,
        body: {
          error: 'Invalid care ledger weight',
          code: 'RESTORE_WEIGHT_INVALID',
          files_written: ['notes/first.json']
        }
      });
      expect(job.status).toBe('interrupted');
      expect(job.error).toEqual({ code: 'RESTORE_WEIGHT_INVALID', message: 'Invalid care ledger weight' });
    });

    test('line 257: executes sensor authority DLA restore on authority manifest with fake trusted port', async () => {
      const fixture = await createEncryptedFixture(rootDir, { authority: true, baseline: true });
      const dataset = await openEncryptedRestoreDataset(fixture.options);
      try {
      const job = {
        id: 'job-dla',
        status: 'previewed',
        filesWritten: [],
        sha256: fixture.options.expectedSha256
      };
      const restoreDla = jest.fn(async options => {
        expect(options.archiveSha256).toBe(job.sha256);
        expect(options.jobId).toBe(job.id);
        const companion = await options.readChunk(options.manifest.companion.path);
        expect(sha256Hex(companion)).toBe(options.manifest.companion.sha256);
        return { recoveryId: options.recoveryId, dlaRoot: options.manifest.dla_root,
          counts: options.manifest.context.physical_counts, replayed: false };
      });
      const Database = jest.fn(() => { throw new Error('SQLite is forbidden in this unit probe.'); });
      const recoveryPort = {
        enabled: true,
        recoveryRoot: '/tmp/rec-root',
        protectedRoots: { authorityDir: '/tmp/a', liveDir: '/tmp/a', notesDir: '/tmp/n', authDir: '/tmp/c' },
        Database,
        restoreDla
      };

      const restoreApplyEngine = {
        createRestoreAudit: jest.fn(() => ({})),
        writeRestoreFiles: jest.fn(async () => ({ filesWritten: [], legacyPathCorrections: [] })),
        preflightRestoreFiles: jest.fn(async () => ({ entries: {} })),
        withRestoreLocks: jest.fn(async (opts, cb) => cb({ baselineLocksHeld: new Set(['habitat']) })),
        withOrderedRestoreApplyLocks: jest.fn(async (opts, cb, beforeLifecycle) => {
          await beforeLifecycle();
          expect(restoreDla).toHaveBeenCalledTimes(1);
          return cb({ baselineLocksHeld: new Set(['habitat']), assertBaselineLocksOwned: () => {} });
        }),
        validateCarePreimages: jest.fn(),
        validateCarePlan: jest.fn(),
        prepareRestoreLifecycle: jest.fn(),
        applyRestoreLifecycle: jest.fn(),
        markRestorePublicationCompleted: jest.fn(),
        finalizeRestoreLifecycle: jest.fn()
      };

      const context = {
        archiveSource: dataset,
        persistJob: jest.fn(),
        persistJobSafely: jest.fn(),
        failApplyForJob: jest.fn(),
        restoreJobPaths: () => ({ uploadPath: fixture.options.archivePath }),
        restoreStagingDir: fixture.scratchParent,
        restoreApplyEngine,
        authorityRestoreEnabled: false,
        nowFn: () => 1234,
        installationTimezone: 'UTC',
        notesDir: fixture.notesDir,
        getRegistryTerrariums: () => [{ id: 'habitat' }],
        cameraConfigurationValidation: () => {},
        mutateRegistryDurably: jest.fn(),
        saveRegistry: jest.fn(),
        loadRegistry: () => ({ terrariums: [{ id: 'habitat' }] }),
        logger: { error: jest.fn(), log: jest.fn() },
        isRestoreDiskFullError: () => false,
        beforeMutation: jest.fn(),
        sensorAuthorityArchiveEnabled: true,
        recoveryPort,
        limits: {},
        fs
      };

      const preview = {
        manifest: fixture.result.manifest,
        files: []
      };

      const result = await writeRestoreJobFilesForApply({
        job,
        mode: 'additive',
        preview,
        incomingTerrariums: [{ id: 'habitat' }],
        merged: { registry: { terrariums: [{ id: 'habitat' }] }, created: [], updated: [] },
        existingRegistry: { terrariums: [{ id: 'habitat' }] },
        legacyPathRewrites: [],
        resumedFilePaths: new Set(),
        absentBaselinePaths: new Set(),
        context
      });

      expect(result.ok).toBe(true);
      expect(restoreDla).toHaveBeenCalled();
      expect(job.sensorAuthorityResult).toMatchObject({
        status: 'dormant',
        dla_root: fixture.result.manifest.sensor_authority.dla_root,
        counts: { sensor_events: 0 }
      });
      expect(Database).not.toHaveBeenCalled();
      } finally { await dataset.close(); }
    });

    test('line 414: successful pipeline preserves a previously published sensor_authority result', async () => {
      const job = {
        id: 'plain-success',
        filesWritten: [],
        sensorAuthorityResult: { status: 'dormant', dla_root: 'a'.repeat(64) }
      };
      const response = {
        status: jest.fn(function() { return this; }),
        json: jest.fn(value => value)
      };
      const releaseLockFor = jest.fn();
      const preview = { files: [] };
      const restoreAudit = { count: 0 };
      const writeResult = { filesWritten: [], legacyPathCorrections: [] };

      const result = await performRestoreJobApply({}, response, job, 'additive', {
        restoreLegacyPathRewritesFromRequest: () => [],
        failApplyForJob: jest.fn(),
        verifyRestoreJobUploadForApply: async () => ({ ok: true, uploadPath: '/staging/immutable.zip' }),
        buildRestoreJobConflictCheck: async () => ({
          ok: true,
          existingRegistry: { terrariums: [] },
          preview,
          resumedFilePaths: new Set(),
          absentBaselinePaths: new Set()
        }),
        mergeRestoreJobRegistryForApply: async () => ({
          ok: true,
          merged: { created: [], updated: [] },
          incomingTerrariums: []
        }),
        writeRestoreJobFilesForApply: async () => ({ ok: true, restoreAudit, writeResult }),
        releaseLockFor,
        failJobCleanly: jest.fn(),
        persistJobSafely: jest.fn(() => null),
        interruptedApplyFailure: jest.fn(),
        restoreApplyEngine: { finalizeRestoreAudit: audit => audit },
        nowFn: () => 123,
        conflictContext: {},
        mergeContext: {}
      });

      expect(result).toMatchObject({ success: true, job_id: 'plain-success', mode: 'additive' });
      expect(result.sensor_authority).toEqual(job.sensorAuthorityResult);
      expect(job.status).toBe('applied');
      expect(releaseLockFor).toHaveBeenCalledWith('plain-success');
    });
  });

  describe('conflict-check edge coverage', () => {
    test('line 71: returns RESTORE_JOB_REPREVIEW_REQUIRED 409 when preview has care files but job lacks careFileSnapshots', async () => {
      const preview = {
        files: [{
          path: 'notes/habitat/care/resident-weights.jsonl',
          care_file_snapshot: { exists: false, sha256: null }
        }],
        terrariums: []
      };
      const job = {
        id: 'job-missing-care-snaps',
        careFileSnapshots: null
      };

      const result = await buildRestoreJobConflictCheck('/tmp/upload.zip', 'additive', job, [], {
        notesDir: '/tmp/notes',
        loadRegistry: () => ({ terrariums: [] }),
        buildRestorePreview: async () => preview,
        authorityRestoreEnabled: false,
        readBackupManifest: async () => ({ version: 1, files: preview.files }),
        restoreApplyEngine: {}
      });

      expect(result).toMatchObject({
        ok: false,
        status: 409,
        body: {
          code: 'RESTORE_JOB_REPREVIEW_REQUIRED',
          error: 'Resident care restore requires its original preview authorization.'
        }
      });
    });

    test('lines 130-131: interrupted overwrite baseline replacement matching original snapshot is accepted as pendingBaselinePaths', async () => {
      const baselinePath = 'notes/habitat/enclosure_baseline.json';
      const preview = {
        files: [
          {
            path: baselinePath,
            action: 'replace_conflict',
            auth_protected: false,
            baseline_json_snapshot: { exists: true, sha256: 'baseline-orig-sha' }
          }
        ],
        terrariums: [{ id: 'habitat', action: 'conflict' }]
      };

      const job = {
        id: 'job-interrupted-baseline',
        status: 'interrupted',
        filesWritten: [],
        baselineJsonSnapshots: {
          [baselinePath]: { exists: true, sha256: 'baseline-orig-sha' }
        }
      };

      const restoreApplyEngine = {
        restoredFileMatches: jest.fn(async () => false)
      };

      const result = await buildRestoreJobConflictCheck('/tmp/upload.zip', 'overwrite', job, [], {
        notesDir: '/tmp/notes',
        loadRegistry: () => ({ terrariums: [{ id: 'habitat' }] }),
        buildRestorePreview: async () => preview,
        authorityRestoreEnabled: false,
        readBackupManifest: async () => ({ version: 1, files: preview.files }),
        restoreApplyEngine
      });

      expect(result).toMatchObject({
        ok: true
      });
      expect(result.resumedFilePaths).toBeDefined();
    });
  });

  describe('selective restore plan edge coverage', () => {
    test('lines 114, 191, 198: buildSelectiveRestorePlan surfaces sensor_authority summary from authority manifest', async () => {
      const fixture = await createEncryptedFixture(rootDir, { authority: true, baseline: true });
      const rows = await readSmallFixture(fixture);
      const zip = await createZipBuffer(rows.map(r => ({ name: r.name, buffer: r.bytes })));

      const plan = await buildSelectiveRestorePlan({
        source: zip.buffer,
        manifest: fixture.result.manifest,
        notesDir: fixture.notesDir,
        options: { sensorAuthorityArchiveEnabled: true }
      });

      expect(plan.publicPreview.sensor_authority).toMatchObject({ status: 'dormant' });
      expect(plan.selectivePlan.sensor_authority).toMatchObject({ status: 'dormant' });
    });
  });

  registerRouteHelperEdgeTests(() => rootDir);
});
