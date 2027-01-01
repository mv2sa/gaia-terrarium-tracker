'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const Database = require('better-sqlite3');
const {
  validateSelectiveManifest,
  getAuthorityManifestInventory
} = require('../../lib/backup-manifest-v2-validation');
const { CATEGORY_IDS } = require('../../lib/backup-v2-categories');
const { hashOverallRoot, hashTable, sha256 } = require('../../lib/sensor-authority-dla/evidence');
const { TABLES, DESCRIPTORS, CLASSES, COMPANION_PATH, MANIFEST_PATH } = require('../../lib/sensor-authority-dla/archive-contract');
const {
  stagePlanFiles,
  createSelectiveBackupArchiveToFile
} = require('../../lib/backup-selective-export');
const { parseSelectionRequest, buildSelectionPlan } = require('../../lib/backup-v2-selection');
const {
  assertRestoreApplyAllowed,
  validateAuthorityScope,
  validateSensorAuthorityRestorePreview
} = require('../../lib/backup-sensor-authority-restore');
const { createZipBuffer } = require('../../lib/archive-helper');
const {
  ensureRestoreStagingDir,
  sweepRestoreStagingDir,
  restoreJobPaths,
  restoreLockPath,
  writeRestoreJobRecord,
  acquireRestoreLock,
  releaseRestoreLock
} = require('../../lib/restore-jobs');
const { createSensorAuthorityGroup } = require('../../lib/server-wiring/sensor-authority-group');
const { createV9Fixture } = require('../helpers/sensor-authority-v10-fixture');
const { migrateV9ToV10 } = require('../../scripts/sensor-authority-v10-offline-migration');
const { createRoutesBackupFixtures } = require('../routes-backup-demo-fixtures');
const { registerRestoreJobRoutes } = require('../../lib/restore-job-routes');

const REGISTRY = {
  default_terrarium: 'primary',
  terrariums: [
    { id: 'primary', name: 'Primary', role: 'animal', has_camera: false, has_sensors: true },
    { id: 'second', name: 'Second', role: 'animal', has_camera: false, has_sensors: false }
  ]
};
const SELECTED = ['primary', 'second'];
const SELECTED_CATEGORIES = ['core', 'sensor_authority'];
const OPERATION_ID = '00000000-0000-4000-8000-000000000091';
const JOB_ID = '00000000-0000-4000-8000-000000000092';

function makeAuthorityManifest() {
  const tables = TABLES.map(source => ({
    source,
    dla_table: DESCRIPTORS[source].dlaTable,
    root: hashTable(source, []),
    rows: 0,
    chunks: []
  }));
  return {
    format: 'gaia-sensor-authority-logical',
    version: 1,
    context: {
      source_fingerprint: sha256('synthetic source fingerprint'),
      snapshot_time: '2030-01-01T00:00:00.000Z',
      export_operation_id: OPERATION_ID,
      app_version: '1.2.3',
      terrariums: SELECTED,
      physical_counts: Object.fromEntries(TABLES.map(table => [table, 0])),
      unresolved: 0
    },
    tables,
    companion: { path: COMPANION_PATH, sha256: sha256('companion') },
    digest_classes: [...CLASSES],
    dla_root: hashOverallRoot(tables.map(table => ({ tableName: table.source, rowCount: table.rows, tableRoot: table.root })))
  };
}

function makeSelectiveManifest(sensorAuthority = null, { selected = SELECTED, categories = SELECTED_CATEGORIES, enabled = true } = {}) {
  const registryBytes = Buffer.from(JSON.stringify({ default_terrarium: 'primary', terrariums: REGISTRY.terrariums }));
  return {
    format: 'terrarium-tracker-backup',
    version: 2,
    archive_scope: 'selective',
    generated_at: '2030-01-01T00:00:00.000Z',
    selection: { terrariums: selected, categories },
    terrariums: REGISTRY.terrariums.filter(item => selected.includes(item.id)),
    default_terrarium: 'primary',
    categories: CATEGORY_IDS.map(id => {
      if (categories.includes(id)) return { id, status: 'included' };
      if (id === 'sensor_authority' && !enabled) return { id, status: 'unavailable', reason: 'not-available-in-v2-pr-a' };
      return { id, status: 'excluded', reason: 'category-not-selected' };
    }),
    exclusions: [],
    excluded_roots: [],
    exclusions_summary: [],
    omissions: [],
    files: [{
      path: 'notes/terrariums.json', category: 'core', terrarium_id: null,
      size: registryBytes.length, sha256: crypto.createHash('sha256').update(registryBytes).digest('hex'),
      transform: 'registry-subset-v2', derived_from: 'registry'
    }],
    sensor_authority: sensorAuthority
  };
}

async function makeAuthorityArchive({ invalidRoot = false } = {}) {
  const sensorAuthority = makeAuthorityManifest();
  if (invalidRoot) sensorAuthority.dla_root = 'f'.repeat(64);
  const registryBytes = Buffer.from(JSON.stringify({ default_terrarium: 'primary', terrariums: REGISTRY.terrariums }));
  const manifest = makeSelectiveManifest(sensorAuthority);
  const companionBytes = Buffer.from('companion');
  return createZipBuffer([
    { name: 'backup-manifest.json', buffer: Buffer.from(JSON.stringify(manifest)) },
    { name: 'notes/terrariums.json', buffer: registryBytes },
    { name: MANIFEST_PATH, buffer: Buffer.from(JSON.stringify(sensorAuthority) + '\n') },
    { name: COMPANION_PATH, buffer: companionBytes }
  ]);
}

function makeTempDirectory(prefix) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  fs.chmodSync(directory, 0o700);
  return directory;
}

describe('backup composition final public-path coverage closure', () => {
  test('authority inventory accounts for the manifest, companion and only well-formed table chunks', () => {
    const inventory = getAuthorityManifestInventory({
      companion: { path: COMPANION_PATH },
      tables: [
        { chunks: [{ path: 'sensor-authority/chunk-1', size: 7 }, { path: 'sensor-authority/chunk-zero', size: 0 }, null] },
        { chunks: 'not-an-array' },
        {}
      ]
    });
    expect([...inventory.paths].sort()).toEqual([
      COMPANION_PATH, 'sensor-authority/chunk-1', 'sensor-authority/chunk-zero', 'sensor-authority/manifest.json'
    ].sort());
    expect(inventory.bytes).toBeGreaterThan(7);
    const withoutTables = getAuthorityManifestInventory({ tables: [] });
    expect(withoutTables.paths).toEqual(new Set(['sensor-authority/manifest.json']));
    expect(withoutTables.bytes).toBeGreaterThan(0);
    expect(getAuthorityManifestInventory({ companion: { sha256: 'no-path' } }).paths)
      .toEqual(new Set(['sensor-authority/manifest.json']));
  });

  test('selective validator supports enabled sensor authority excluded from selection with its required unavailable/excluded status contract', () => {
    const manifest = makeSelectiveManifest(null, { categories: ['core'], enabled: true });
    expect(validateSelectiveManifest(manifest, null, null, { sensorAuthorityArchiveEnabled: true }).valid).toBe(true);
    const unavailable = structuredClone(manifest);
    unavailable.categories.find(category => category.id === 'sensor_authority').status = 'unavailable';
    unavailable.categories.find(category => category.id === 'sensor_authority').reason = 'offline';
    expect(validateSelectiveManifest(unavailable, null, null, { sensorAuthorityArchiveEnabled: true }).valid).toBe(true);
    const unreasoned = structuredClone(unavailable);
    unreasoned.categories.find(category => category.id === 'sensor_authority').reason = '  ';
    expect(validateSelectiveManifest(unreasoned, null, null, { sensorAuthorityArchiveEnabled: true }).valid).toBe(false);
  });

  test('sensor authority apply gate handles operational-port aliases and hash confirmation through its public contract', () => {
    const manifest = makeSelectiveManifest(makeAuthorityManifest());
    expect(() => assertRestoreApplyAllowed(manifest, { sensorAuthorityArchiveEnabled: false }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_APPLY_UNSUPPORTED', status: 400 }));
    expect(() => assertRestoreApplyAllowed(manifest, { sensorAuthorityArchiveEnabled: true }))
      .toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_APPLY_UNSUPPORTED' }));
    expect(() => assertRestoreApplyAllowed(manifest, {
      sensorAuthorityArchiveEnabled: true,
      sensorRecoveryPort: { recoveryRoot: '/offline/recovery', enabled: true },
      confirmationSha256: 'a'.repeat(64), archiveSha256: 'b'.repeat(64)
    })).toThrow(expect.objectContaining({ code: 'RESTORE_JOB_HASH_MISMATCH', status: 409 }));
    expect(() => assertRestoreApplyAllowed(manifest, {
      sensorAuthorityArchiveEnabled: true,
      recoveryPort: { recoveryRoot: '/offline/recovery', enabled: true },
      confirmationSha256: 'a'.repeat(64), archiveSha256: 'a'.repeat(64)
    })).not.toThrow();
    expect(() => assertRestoreApplyAllowed(manifest, {
      sensorAuthorityArchiveEnabled: true,
      recoveryPort: { recoveryRoot: '' },
      recoveryRoot: '/fallback/recovery',
      archiveSha256: 'a'.repeat(64)
    })).not.toThrow();
    expect(() => assertRestoreApplyAllowed(manifest, {
      sensorAuthorityArchiveEnabled: true,
      sensorRecoveryPort: { recoveryRoot: '/offline/recovery', enabled: true },
      confirmationSha256: 'a'.repeat(64)
    })).not.toThrow();
    expect(() => assertRestoreApplyAllowed(manifest, {
      sensorAuthorityArchiveEnabled: true,
      sensorAuthorityRecovery: { recoveryRoot: '/offline/recovery', enabled: true },
      confirmationSha256: 'a'.repeat(64), archiveSha256: 'a'.repeat(64)
    })).not.toThrow();
    expect(() => validateAuthorityScope({
      selection: { categories: ['core', 'sensor_authority'], terrariums: SELECTED },
      terrariums: REGISTRY.terrariums,
      sensor_authority: { context: { terrariums: ['second', 'primary'] } }
    })).toThrow(expect.objectContaining({ code: 'SENSOR_AUTHORITY_SCOPE_INVALID' }));
  });

  test('sensor authority restore preview retains typed missing-entry, mismatch, invalid-subdocument and success outcomes', async () => {
    const manifest = makeSelectiveManifest(makeAuthorityManifest());
    const validZip = await makeAuthorityArchive();
    const limits = { maxEntries: 5000, maxEntryBytes: 50 * 1024 * 1024, maxTotalBytes: 512 * 1024 * 1024 };
    await expect(validateSensorAuthorityRestorePreview({ buffer: validZip.buffer, manifest, limits, options: {} }))
      .rejects.toMatchObject({ code: 'SENSOR_AUTHORITY_RESTORE_DISABLED' });
    await expect(validateSensorAuthorityRestorePreview({
      buffer: validZip.buffer, manifest, limits, options: { sensorAuthorityArchiveEnabled: true }
    })).resolves.toMatchObject({ status: 'dormant', activation_action: null });

    const missingInner = await createZipBuffer([
      { name: 'backup-manifest.json', buffer: Buffer.from(JSON.stringify(manifest)) },
      { name: 'notes/terrariums.json', buffer: Buffer.from(JSON.stringify({ default_terrarium: 'primary', terrariums: REGISTRY.terrariums })) }
    ]);
    await expect(validateSensorAuthorityRestorePreview({ buffer: missingInner.buffer, manifest, limits, options: { sensorAuthorityArchiveEnabled: true } }))
      .rejects.toMatchObject({ code: 'SENSOR_AUTHORITY_MANIFEST_MISMATCH' });

    const invalidAuthority = { ...manifest, sensor_authority: { ...manifest.sensor_authority, dla_root: 'f'.repeat(64) } };
    const invalidZip = await createZipBuffer([
      { name: 'backup-manifest.json', buffer: Buffer.from(JSON.stringify(invalidAuthority)) },
      { name: 'notes/terrariums.json', buffer: Buffer.from(JSON.stringify({ default_terrarium: 'primary', terrariums: REGISTRY.terrariums })) },
      { name: MANIFEST_PATH, buffer: Buffer.from(JSON.stringify(invalidAuthority.sensor_authority) + '\n') },
      { name: COMPANION_PATH, buffer: Buffer.from('companion') }
    ]);
    await expect(validateSensorAuthorityRestorePreview({ buffer: invalidZip.buffer, manifest: invalidAuthority, limits, options: { sensorAuthorityArchiveEnabled: true } }))
      .rejects.toMatchObject({ code: 'SENSOR_AUTHORITY_INVALID' });
  });

  test('stagePlanFiles initializes zero-valued authority totals without rewriting unrelated plan fields', async () => {
    const notesDir = makeTempDirectory('backup-stage-zero-notes-');
    const scratchDir = path.join(makeTempDirectory('backup-stage-zero-scratch-'), 'scratch.d');
    fs.mkdirSync(scratchDir, { mode: 0o700 });
    try {
      const plan = { files: [], omissions: [{ path: 'keep-me', reason: 'fixture' }], excludedRoots: [] };
      const result = await stagePlanFiles({
        plan, notesDir, scratchDir, canonicalSelection: { terrariums: [], categories: ['core'] },
        registry: { terrariums: [] }, onProgress: () => {},
        initialRunningTotals: { totalBytes: 0, categoryTotals: {}, terrariumTotals: {} }
      });
      expect(result).toMatchObject({ runningTotalBytes: 0, runningCategoryTotals: {}, runningTerrariumTotals: {} });
      expect(plan.omissions).toEqual([{ path: 'keep-me', reason: 'fixture' }]);
      expect(result.stagedMap.size).toBe(0);
    } finally {
      fs.rmSync(path.dirname(scratchDir), { recursive: true, force: true });
      fs.rmSync(notesDir, { recursive: true, force: true });
    }
  });

  test('restore TTL sweep only retires expired unlocked jobs and preserves append-only payload bytes', () => {
    const stagingDir = makeTempDirectory('backup-restore-terminal-sweep-');
    try {
      const id = '33333333-4444-4333-8444-555555555555';
      const paths = restoreJobPaths(stagingDir, id);
      fs.writeFileSync(paths.uploadPath, 'archive bytes', { mode: 0o600 });
      const job = {
        id, createdAt: 1, status: 'applied', appliedAt: 2, sha256: 'a'.repeat(64), filesWritten: ['notes/primary/config.json'],
        selectivePlan: { archive_scope: 'selective', manifest: { version: 2, archive_scope: 'selective', files: [], sensor_authority: null } },
        result: { success: true, job_id: id, archive_scope: 'selective', files_written: ['notes/primary/config.json'] },
        registryPlan: {
          repairIds: ['primary'], expected: { primary: { id: 'primary', custom: 'old' } },
          target: { primary: { id: 'primary', custom: 'new' } },
          targetRegistry: { terrariums: [{ id: 'primary', custom: 'new' }] }, publication: { completed: true }
        }
      };
      writeRestoreJobRecord(paths.recordPath, job);
      const sweep = sweepRestoreStagingDir(stagingDir, { now: 100, ttlMs: 10 });
      expect(sweep.jobs).toEqual([]);
      expect(fs.existsSync(paths.uploadPath)).toBe(false);
      expect(fs.existsSync(paths.recordPath)).toBe(false);
    } finally { fs.rmSync(stagingDir, { recursive: true, force: true }); }
  });

  test('terminal selective restart distinguishes matching registry preimages from changed preimages', () => {
    function makeLockedStage(stagingDir, id, { sameRegistry, topLevel, hash = 'b'.repeat(64), emptyLockToken = false }) {
      const paths = restoreJobPaths(stagingDir, id);
      fs.writeFileSync(paths.uploadPath, 'archive bytes', { mode: 0o600 });
      const expectedEntry = { id: 'primary', custom: 'old' };
      const targetEntry = sameRegistry ? expectedEntry : { id: 'primary', custom: 'new' };
      writeRestoreJobRecord(paths.recordPath, {
        id, createdAt: 1, status: 'applied', appliedAt: 2, sha256: hash,
        filesWritten: ['notes/primary/config.json'],
        selectivePlan: { archive_scope: 'selective', manifest: { version: 2, archive_scope: 'selective', files: [], sensor_authority: null } },
        result: { success: true, job_id: id, archive_scope: 'selective', files_written: ['notes/primary/config.json'] },
        registryPlan: {
          repairIds: ['primary'], expected: { primary: expectedEntry }, target: { primary: targetEntry },
          targetRegistry: { terrariums: [targetEntry] }, publication: { completed: false },
          ...(topLevel ? { topLevel } : {})
        }
      });
      if (emptyLockToken) {
        fs.writeFileSync(restoreLockPath(stagingDir), JSON.stringify({ jobId: id, token: '' }), { mode: 0o600 });
      } else {
        acquireRestoreLock(restoreLockPath(stagingDir), id);
      }
    }
    const dir = makeTempDirectory('backup-selective-lock-matrix-');
    try {
      const sameId = '44444444-5555-4555-8555-666666666666';
      makeLockedStage(dir, sameId, { sameRegistry: true });
      const same = sweepRestoreStagingDir(dir, { now: 100, ttlMs: 10 });
      expect(same.jobs).toHaveLength(1);
      expect(same.jobs[0].status).toBe('applied');
      expect(same.lock).toBeNull();

      const mismatchId = '77777777-8888-4888-8888-999999999999';
      makeLockedStage(dir, mismatchId, { sameRegistry: false });
      const mismatch = sweepRestoreStagingDir(dir, { now: 100, ttlMs: 10 });
      expect(mismatch.jobs.find(job => job.id === mismatchId)?.status).toBe('interrupted');
      expect(mismatch.lock).toMatchObject({ jobId: mismatchId });
      releaseRestoreLock(restoreLockPath(dir), mismatchId, mismatch.lock.token);

      const topLevelId = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
      const topLevel = {
        default_terrarium: { exists: true, value: 'primary' },
        target: { default_terrarium: { exists: true, value: 'primary' } }
      };
      makeLockedStage(dir, topLevelId, { sameRegistry: true, topLevel });
      const topLevelSweep = sweepRestoreStagingDir(dir, { now: 100, ttlMs: 10 });
      expect(topLevelSweep.jobs.find(job => job.id === topLevelId)?.status).toBe('applied');
      expect(topLevelSweep.lock).toBeNull();

      const invalidHashId = 'bbbbbbbb-cccc-4ddd-8eee-ffffffffffff';
      makeLockedStage(dir, invalidHashId, { sameRegistry: true, hash: '' });
      const invalidHashSweep = sweepRestoreStagingDir(dir, { now: 100, ttlMs: 10 });
      expect(invalidHashSweep.jobs.find(job => job.id === invalidHashId)?.status).toBe('interrupted');
      releaseRestoreLock(restoreLockPath(dir), invalidHashId, invalidHashSweep.lock.token);

      const unownedLockId = 'cccccccc-dddd-4eee-8fff-000000000000';
      makeLockedStage(dir, unownedLockId, { sameRegistry: true, emptyLockToken: true });
      const unownedLockSweep = sweepRestoreStagingDir(dir, { now: 100, ttlMs: 10 });
      expect(unownedLockSweep.jobs.find(job => job.id === unownedLockId)).toMatchObject({ status: 'applied', protectedLockCleanupPending: true });
      expect(unownedLockSweep.lock).toMatchObject({ jobId: unownedLockId, token: '' });
    } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  });

  test('flagged V2 sensor-authority preview rechecks the manifest and apply still refuses without a trusted recovery port', async () => {
    const fixture = createRoutesBackupFixtures('backup-composition-final-sensor-route');
    try {
      fixture.resetFixtures();
      const { client, router } = fixture.mountedBackup({ sensorRecoveryConfig: { archiveEnabled: true } });
      const archive = await makeAuthorityArchive();
      const uploaded = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'authority.zip');
      expect(uploaded.status).toBe(201);
      const preview = await client.post(`/api/backup/restore/jobs/${uploaded.body.id}/preview`);
      if (preview.status !== 200) throw new Error(JSON.stringify(preview.body));
      expect(preview.status).toBe(200);
      expect(preview.body.restore_scope).toBe('selective');
      expect(router.restoreJobs.get(uploaded.body.id).selectivePlan.manifest.sensor_authority.dla_root).toBe(makeAuthorityManifest().dla_root);
      const apply = await client.post(`/api/backup/restore/jobs/${uploaded.body.id}/apply`).send({ sha256: uploaded.body.sha256 });
      expect(apply.status).toBe(400);
      expect(apply.body.code).toBe('SENSOR_AUTHORITY_APPLY_UNSUPPORTED');
      expect(router.restoreLockState.activeJobId).toBeNull();
    } finally { fixture.cleanTestDir(); }
  });

  test('invalid flagged sensor-authority manifests remain unsupported during preview and apply recheck', async () => {
    const fixture = createRoutesBackupFixtures('backup-composition-final-invalid-sensor-route');
    try {
      fixture.resetFixtures();
      const { client, router } = fixture.mountedBackup({ sensorRecoveryConfig: { archiveEnabled: true } });
      const archive = await makeAuthorityArchive({ invalidRoot: true });
      const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'invalid-authority.zip');
      expect(upload.status).toBe(201);
      const job = router.restoreJobs.get(upload.body.id);
      const preview = await client.post(`/api/backup/restore/jobs/${job.id}/preview`);
      expect(preview.status).toBe(409);
      expect(preview.body.code).toBe('UNSUPPORTED_MANIFEST');
      job.previewedAt = Date.now();
      job.status = 'previewed';
      const apply = await client.post(`/api/backup/restore/jobs/${job.id}/apply`).send({ sha256: job.sha256 });
      expect(apply.status).toBe(409);
      expect(apply.body.code).toBe('UNSUPPORTED_MANIFEST');
      expect(router.restoreLockState.activeJobId).toBeNull();
    } finally { fixture.cleanTestDir(); }
  });

  test('legacy apply write failure remains visibly interrupted with the restore lock retained', async () => {
    const fixture = createRoutesBackupFixtures('backup-composition-final-interrupted-route');
    try {
      fixture.resetFixtures();
      const archive = await fixture.archiveFor({
        files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"append_only":"unchanged"}') }],
        terrariums: [{ id: 'restored', name: 'Restored', role: 'animal', has_camera: false, has_sensors: false }]
      });
      expect(Buffer.isBuffer(archive.buffer)).toBe(true);
      const writeError = Object.assign(new Error('injected restore storage failure'), { code: 'EIO' });
      const { client, router } = fixture.mountedBackup({ writeFileAtomic: () => { throw writeError; } });
      const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'legacy.zip');
      if (upload.status !== 201) throw new Error(JSON.stringify(upload.body));
      expect(upload.status).toBe(201);
      const preview = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`);
      expect(preview.status).toBe(200);
      const apply = await client.post(`/api/backup/restore/jobs/${upload.body.id}/apply`).send({ sha256: upload.body.sha256 });
      expect(apply.status).toBe(500);
      expect(apply.body.code).toBe('RESTORE_APPLY_INTERRUPTED');
      expect(router.restoreJobs.get(upload.body.id).status).toBe('interrupted');
      expect(router.restoreLockState.activeJobId).toBe(upload.body.id);
      expect(fs.readFileSync(path.join(fixture.notesDir, 'terrariums.json'), 'utf8')).toContain('primary');
    } finally { fixture.cleanTestDir(); }
  });

  test('registry-change checkpoint failure is classified as a durable interrupted restore', async () => {
    const fixture = createRoutesBackupFixtures('backup-composition-final-registry-checkpoint');
    const originalWrite = fs.writeFileSync;
    try {
      fixture.resetFixtures();
      const archive = await fixture.archiveFor({
        files: [],
        terrariums: [{ id: 'new-room', name: 'New Room', role: 'animal', has_camera: false, has_sensors: false }],
        defaultTerrarium: 'new-room'
      });
      const { client, router } = fixture.mountedBackup();
      const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'registry-change.zip');
      expect(upload.status).toBe(201);
      const preview = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`);
      expect(preview.status).toBe(200);
      const jobId = upload.body.id;
      let failedCheckpoint = false;
      jest.spyOn(fs, 'writeFileSync').mockImplementation(function (filePath, data, options) {
        if (typeof data === 'string' && data.includes('"registryChange"')) {
          failedCheckpoint = true;
          throw Object.assign(new Error('checkpoint storage failure'), { code: 'EIO' });
        }
        return originalWrite.call(this, filePath, data, options);
      });
      const apply = await client.post(`/api/backup/restore/jobs/${jobId}/apply`).send({ sha256: upload.body.sha256 });
      expect(apply.status).toBe(500);
      expect(apply.body.code).toBe('RESTORE_APPLY_INTERRUPTED');
      expect(failedCheckpoint).toBe(true);
      expect(router.restoreJobs.get(jobId).status).toBe('interrupted');
      expect(router.restoreLockState.activeJobId).toBe(jobId);
      expect(fs.existsSync(path.join(router.restoreStagingDir, 'restore.lock'))).toBe(true);
    } finally {
      if (jest.isMockFunction(fs.writeFileSync)) fs.writeFileSync.mockRestore();
      fixture.cleanTestDir();
    }
  });

  // Real V10 fixture migration/snapshot I/O needs bounded headroom under integrated-gate load; not a latency SLA.
  test('V10 composition selects and protects media roots by explicit override and environment fallback', async () => {
    const source = createV9Fixture();
    const migrationDb = new Database(source.dbPath);
    migrateV9ToV10(migrationDb);
    migrationDb.close();
    fs.chmodSync(source.dbPath, 0o600);
    const root = makeTempDirectory('backup-composition-v10-media-');
    const authorityDir = path.join(root, 'authority');
    fs.renameSync(source.tempDir, authorityDir);
    const notesDir = path.join(root, 'notes');
    const authDir = path.join(notesDir, 'auth');
    const groupMedia = path.join(root, 'group-media');
    const envMedia = path.join(root, 'env-media');
    const sensorEnvMedia = path.join(root, 'sensor-env-media');
    for (const dir of [notesDir, groupMedia, envMedia, sensorEnvMedia]) fs.mkdirSync(dir, { mode: 0o700 });
    function group(env = {}, mediaDir) {
      return createSensorAuthorityGroup({
        env: { SENSOR_AUTHORITY_ENABLED: '1', SENSOR_AUTHORITY_DIR: authorityDir, SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v10', ...env },
        notesDir, authDir, registryFile: path.join(notesDir, 'terrariums.json'),
        loadRegistry: () => ({ terrariums: [] }), getRegistryTerrariums: value => value.terrariums,
        fs, Database, now: () => 100, mediaDir
      });
    }
    const snapshotParent = path.join(groupMedia, 'snapshot-parent');
    fs.mkdirSync(snapshotParent, { mode: 0o700 });
    const primary = group({ MEDIA_DIR: envMedia, SENSOR_MEDIA_DIR: sensorEnvMedia }, groupMedia);
    const primarySnapshot = await primary.snapshotLogicalAuthorityForExport({
      operationId: '11111111-1111-4111-8111-111111111111',
      jobId: '22222222-2222-4222-8222-222222222222',
      snapshotParent,
      mediaDir: envMedia
    });
    try {
      expect(primarySnapshot).toBeTruthy();
      await expect(primary.snapshotLogicalAuthorityForExport())
        .rejects.toMatchObject({ code: 'SENSOR_LOGICAL_EXPORT_INVALID' });
    } finally {
      primarySnapshot.close();
    }
    const groupFallback = group({}, groupMedia);
    await expect(groupFallback.snapshotLogicalAuthorityForExport({
      operationId: '33333333-3333-4333-8333-333333333333',
      jobId: '44444444-4444-4444-8444-444444444444',
      snapshotParent
    })).rejects.toMatchObject({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE' });
    const envFallback = group({ MEDIA_DIR: envMedia, SENSOR_MEDIA_DIR: sensorEnvMedia });
    const envParent = path.join(envMedia, 'snapshot-parent');
    fs.mkdirSync(envParent, { mode: 0o700 });
    await expect(envFallback.snapshotLogicalAuthorityForExport({
      operationId: '55555555-5555-4555-8555-555555555555',
      jobId: '66666666-6666-4666-8666-666666666666',
      snapshotParent: envParent,
      mediaDir: undefined
    })).rejects.toMatchObject({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE' });
    const sensorEnvFallback = group({ SENSOR_MEDIA_DIR: sensorEnvMedia });
    const sensorEnvParent = path.join(sensorEnvMedia, 'sensor-snapshot-parent');
    fs.mkdirSync(sensorEnvParent, { mode: 0o700 });
    await expect(sensorEnvFallback.snapshotLogicalAuthorityForExport({
      operationId: '77777777-7777-4777-8777-777777777777',
      jobId: '88888888-8888-4888-8888-888888888888',
      snapshotParent: sensorEnvParent
    })).rejects.toMatchObject({ code: 'SENSOR_AUTHORITY_STORAGE_INSECURE' });
    for (const instance of [primary, groupFallback, envFallback, sensorEnvFallback]) instance.close();
    fs.rmSync(root, { recursive: true, force: true });
  }, 30000);

  test('restore route registration accepts each server-owned recovery-port compatibility seam', () => {
    const directory = makeTempDirectory('backup-restore-port-wiring-');
    const makeRouter = () => ({ post: jest.fn(), get: jest.fn() });
    const common = {
      fs,
      crypto,
      notesDir: directory,
      restoreStagingDir: path.join(directory, 'staging'),
      parseRestoreJobUpload: jest.fn(),
      restoreApplyEngine: {},
      restoreLegacyPathRewritesFromRequest: () => [],
      buildRestorePreview: jest.fn(),
      readBackupManifest: jest.fn(),
      loadRegistry: jest.fn(),
      saveRegistry: jest.fn(),
      getRegistryTerrariums: value => value?.terrariums || [],
      cameraConfigurationValidation: jest.fn(),
      RestorePreviewError: class extends Error {},
      logger: { error: jest.fn() },
      env: {},
      setIntervalFn: () => ({ unref() {} }),
      nowFn: () => 1,
      restoreJobs: new Map(),
      restoreLockState: { activeJobId: null },
      restoreJobPaths,
      restoreLockPath,
      writeRestoreJobRecord: jest.fn(),
      restoreJobExpired: () => false,
      hashFileAtPath: jest.fn(),
      acquireRestoreLock: jest.fn(),
      readRestoreLock: jest.fn(),
      releaseRestoreLock: jest.fn(),
      removeRestoreJobFiles: jest.fn(),
      isRestoreDiskFullError: () => false,
      RestoreLockedError: class extends Error {},
      protectedRestoreApply: { stagePreview() {}, preflight() {}, apply() {}, abort() {} },
      sensorAuthorityArchiveEnabled: true
    };
    const port = { recoveryRoot: path.join(directory, 'recovery'), protectedRoots: { notesDir: directory }, Database, enabled: true };
    try {
      ensureRestoreStagingDir(common.restoreStagingDir);
      expect(fs.statSync(common.restoreStagingDir).mode & 0o777).toBe(0o700);
      for (const authority of [
        { sensorRecoveryPort: port },
        { recoveryPort: port },
        { sensorAuthorityRecovery: port },
        { recoveryRoot: port.recoveryRoot, protectedRoots: port.protectedRoots, Database }
      ]) {
        const router = makeRouter();
        const state = registerRestoreJobRoutes(router, { ...common, ...authority });
        expect(router.post).toHaveBeenCalled();
        expect(router.get).toHaveBeenCalled();
        expect(typeof state.cleanupRestoreJobs).toBe('function');
        state.cleanupRestoreJobs();
      }
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });
});
