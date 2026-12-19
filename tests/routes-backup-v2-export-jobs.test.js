'use strict';

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { getBackupExportOptions, CATEGORY_LABELS } = require('../routes/backup/export-options');
const { ROUTE_POLICY_TABLE, buildPolicyEntries, classifyRoute, CLASSIFICATIONS, decide, ROLES } = require('../lib/authorization');

const {
  notesDir,
  cleanTestDir,
  resetFixtures,
  loadRegistry,
  backupDeps,
  mountedBackup,
  fakeArchiveToFile
} = createRoutesBackupFixtures('temp_routes_backup_v2_export_jobs');

beforeEach(() => {
  resetFixtures();
});

afterAll(() => {
  cleanTestDir();
});

describe('GET /api/backup/export/options', () => {
  test('is classified under CLASSIFICATIONS.OWNER in authorization table', () => {
    const entries = buildPolicyEntries(ROUTE_POLICY_TABLE);
    const classification = classifyRoute(entries, 'GET', '/api/backup/export/options');
    expect(classification).toBe(CLASSIFICATIONS.OWNER);
  });

  test('returns format_version 2, available categories with designer copy, and limits', async () => {
    const { client } = mountedBackup();
    const res = await client.get('/api/backup/export/options');

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('no-store, no-cache, must-revalidate');
    expect(res.body).toMatchObject({
      format_version: 2,
      terrariums: [
        { id: 'primary', name: 'Primary Habitat', role: 'animal' },
        { id: 'camera-off', name: 'Camera Off', role: 'animal' }
      ],
      limits: {
        max_entries: 5000,
        max_entry_bytes: 50 * 1024 * 1024,
        max_total_bytes: 512 * 1024 * 1024
      }
    });

    // Check exact designer-agreed labels
    expect(CATEGORY_LABELS.core).toBe('Enclosure records');
    expect(CATEGORY_LABELS.observations).toBe('Observations');
    expect(CATEGORY_LABELS.reports).toBe('Historical reports');
    expect(CATEGORY_LABELS.uploads).toBe('Uploaded photos');
    expect(CATEGORY_LABELS.sensor_cache).toBe('Sensor cache');
    expect(CATEGORY_LABELS.sensor_authority).toBe('Canonical sensor history');

    const coreCat = res.body.categories.find(c => c.id === 'core');
    expect(coreCat).toEqual({
      id: 'core',
      label: 'Enclosure records',
      mandatory: true,
      available: true,
      selected_by_default: true
    });

    const sensorAuthCat = res.body.categories.find(c => c.id === 'sensor_authority');
    expect(sensorAuthCat).toEqual({
      id: 'sensor_authority',
      label: 'Canonical sensor history',
      mandatory: false,
      available: false,
      selected_by_default: false,
      reason: 'not-available-in-v2-pr-a'
    });
  });

  test('enforces Owner-only authorization boundary for GET /api/backup/export/options', () => {
    // Owner role allowed
    const ownerDecision = decide({ role: ROLES.OWNER, method: 'GET', path: '/api/backup/export/options' });
    expect(ownerDecision.allowed).toBe(true);
    expect(ownerDecision.classification).toBe(CLASSIFICATIONS.OWNER);

    // Keeper role denied
    const keeperDecision = decide({ role: ROLES.KEEPER, method: 'GET', path: '/api/backup/export/options' });
    expect(keeperDecision.allowed).toBe(false);
    expect(keeperDecision.status).toBe(403);
    expect(keeperDecision.reason).toBe('insufficient_privilege');

    // Viewer or unrecognized role denied
    const viewerDecision = decide({ role: 'viewer', method: 'GET', path: '/api/backup/export/options' });
    expect(viewerDecision.allowed).toBe(false);
    expect(viewerDecision.status).toBe(403);

    // Guest/unrecognized role denied when local auth enabled
    const guestDecision = decide({ role: 'guest', method: 'GET', path: '/api/backup/export/options' });
    expect(guestDecision.allowed).toBe(false);
    expect(guestDecision.status).toBe(403);
  });

  test('getBackupExportOptions helper covers all boundary and fallback branches', () => {
    // No arguments
    const emptyOptions = getBackupExportOptions();
    expect(emptyOptions.terrariums).toEqual([]);
    expect(emptyOptions.format_version).toBe(2);

    // Bare terrarium missing name and role
    const bareOptions = getBackupExportOptions({
      terrariums: [{ id: 'bare-id' }]
    });
    expect(bareOptions.terrariums).toEqual([
      { id: 'bare-id', name: 'bare-id', role: 'animal' }
    ]);

    // Null/empty terrarium entries skipped
    const mixedOptions = getBackupExportOptions({
      terrariums: [null, { id: '' }, { id: '   ' }, { id: 'valid', name: 'Valid', role: 'reference' }]
    });
    expect(mixedOptions.terrariums).toEqual([
      { id: 'valid', name: 'Valid', role: 'reference' }
    ]);

    // Non-array terrariums
    const nonArrayOptions = getBackupExportOptions({ terrariums: 'invalid' });
    expect(nonArrayOptions.terrariums).toEqual([]);
  });
});

describe('POST /api/backup/export/jobs (current v2 selection)', () => {
  test('creates a full-selection V2 export job when body is absent or empty', async () => {
    const fake = fakeArchiveToFile(Buffer.from('zip-content'), 'fake-sha256');
    const { client } = mountedBackup({ createBackupArchiveToFile: fake });

    // Empty body
    const res = await client.post('/api/backup/export/jobs').send({});
    expect(res.status).toBe(202);
    expect(res.body.status).toBe('queued');
    expect(res.body.archive_scope).toBe('selective');

    // Defaults are an explicit current selection, never a legacy writer selector.
    expect(fake).toHaveBeenCalledWith(expect.objectContaining({
      selectionPlan: res.body.selection
    }));
    expect(res.body.selection).toEqual({ terrariums: ['camera-off', 'primary'], categories: ['core', 'observations', 'reports', 'uploads', 'sensor_cache'] });
  });

  test('creates a selective v2 export job when format_version: 2 is provided and aggregates unclassified counts', async () => {
    const manifestMeta = {
      version: 2,
      archive_scope: 'selective',
      selection: { terrariums: ['primary'], categories: ['core', 'observations'] },
      categories: [{ id: 'core', status: 'included' }],
      omissions: [{ category: 'reports', reason: 'category-not-selected' }],
      exclusions_summary: [{ reason: 'terrarium-not-selected', count: 1 }],
      files: [
        {
          path: 'notes/primary/observations/2026-10-01-observations.jsonl',
          candidate_filter: {
            dropped_rows: 2,
            unclassified: { oversize: 2, invalid_utf8: 1, unparseable: 0 }
          }
        },
        {
          path: 'notes/primary/enclosure_baseline.json'
        }
      ]
    };
    const fake = jest.fn(async ({ destPath, onProgress } = {}) => {
      if (typeof onProgress === 'function') onProgress();
      return { path: destPath, size: 100, sha256: 'fake-v2-sha', manifest: manifestMeta };
    });

    const { client } = mountedBackup({ createBackupArchiveToFile: fake });

    const reqBody = {
      format_version: 2,
      terrariums: ['primary'],
      categories: ['core', 'observations']
    };
    const res = await client.post('/api/backup/export/jobs').send(reqBody);

    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({
      status: 'queued',
      archive_scope: 'selective',
      selection: {
        terrariums: ['primary'],
        categories: ['core', 'observations']
      }
    });

    expect(fake).toHaveBeenCalledWith(expect.objectContaining({
      selectionPlan: {
        terrariums: ['primary'],
        categories: ['core', 'observations']
      }
    }));

    // Poll GET /api/backup/export/jobs/:id to verify serialized manifest metadata and unclassified_counts
    const jobRes = await client.get(`/api/backup/export/jobs/${res.body.job_id}`);
    expect(jobRes.status).toBe(200);
    expect(jobRes.body).toMatchObject({
      status: 'ready',
      archive_scope: 'selective',
      selection: {
        terrariums: ['primary'],
        categories: ['core', 'observations']
      },
      categories: manifestMeta.categories,
      exclusions_summary: manifestMeta.exclusions_summary,
      unclassified_counts: {
        oversize: 2,
        invalid_utf8: 1,
        unparseable: 0
      }
    });
  });

  test('creates a selective v2 export job with format_version: 2 alone (all registered)', async () => {
    const fake = fakeArchiveToFile(Buffer.from('zip'), 'v2-all-sha');
    const { client } = mountedBackup({ createBackupArchiveToFile: fake });

    const res = await client.post('/api/backup/export/jobs').send({ format_version: 2 });
    expect(res.status).toBe(202);
    expect(res.body.archive_scope).toBe('selective');
    expect(res.body.selection.terrariums).toEqual(['camera-off', 'primary']);
    expect(res.body.selection.categories).toEqual(['core', 'observations', 'reports', 'uploads', 'sensor_cache']);
  });

  test('preserves BACKUP_V2_LIMIT_EXCEEDED with sanitized details on export failure', async () => {
    const limitError = Object.assign(new Error('Selected data exceeds limits.'), {
      code: 'BACKUP_V2_LIMIT_EXCEEDED',
      details: {
        total_bytes: 600000000,
        category_totals: { uploads: 550000000 },
        terrarium_totals: { primary: 600000000 },
        raw_private_file: '/secret/path' // Must be sanitized away
      }
    });
    const fake = jest.fn(async () => {
      throw limitError;
    });

    const { client } = mountedBackup({ createBackupArchiveToFile: fake });

    const res = await client.post('/api/backup/export/jobs').send({ format_version: 2 });
    expect(res.status).toBe(202);

    const jobRes = await client.get(`/api/backup/export/jobs/${res.body.job_id}`);
    expect(jobRes.status).toBe(200);
    expect(jobRes.body).toMatchObject({
      status: 'failed',
      phase: 'failed',
      error: {
        code: 'BACKUP_V2_LIMIT_EXCEEDED',
        message: 'Selected data exceeds limits.',
        details: {
          total_bytes: 600000000,
          category_totals: { uploads: 550000000 },
          terrarium_totals: { primary: 600000000 }
        }
      }
    });
    expect(jobRes.body.error.details.raw_private_file).toBeUndefined();
  });

  test('rejects invalid request bodies with 400 and stable codes', async () => {
    const { client } = mountedBackup();

    // Array body (non-object)
    const resArray = await client.post('/api/backup/export/jobs').send(['primary']);
    expect(resArray.status).toBe(400);
    expect(resArray.body.code).toBe('BACKUP_SELECTION_INVALID_BODY');

    // Unknown field
    const resUnknown = await client.post('/api/backup/export/jobs').send({ format_version: 2, extra: true });
    expect(resUnknown.status).toBe(400);
    expect(resUnknown.body.code).toBe('BACKUP_SELECTION_UNKNOWN_FIELD');

    // Filters without format_version
    const resNoVer = await client.post('/api/backup/export/jobs').send({ terrariums: ['primary'] });
    expect(resNoVer.status).toBe(400);
    expect(resNoVer.body.code).toBe('BACKUP_SELECTION_VERSION_REQUIRED');

    // Unsupported version
    const resBadVer = await client.post('/api/backup/export/jobs').send({ format_version: 1 });
    expect(resBadVer.status).toBe(400);
    expect(resBadVer.body.code).toBe('BACKUP_SELECTION_VERSION_UNSUPPORTED');

    // Unknown terrarium ID
    const resBadTid = await client.post('/api/backup/export/jobs').send({ format_version: 2, terrariums: ['ghost-enclosure'] });
    expect(resBadTid.status).toBe(400);
    expect(resBadTid.body.code).toBe('BACKUP_SELECTION_UNKNOWN_TERRARIUM');

    // Empty terrariums array
    const resEmptyTid = await client.post('/api/backup/export/jobs').send({ format_version: 2, terrariums: [] });
    expect(resEmptyTid.status).toBe(400);
    expect(resEmptyTid.body.code).toBe('BACKUP_SELECTION_EMPTY_TERRARIUMS');

    // Unavailable category
    const resUnavail = await client.post('/api/backup/export/jobs').send({ format_version: 2, categories: ['sensor_authority'] });
    expect(resUnavail.status).toBe(400);
    expect(resUnavail.body.code).toBe('BACKUP_SELECTION_UNAVAILABLE_CATEGORY');

    // Unknown category
    const resBadCat = await client.post('/api/backup/export/jobs').send({ format_version: 2, categories: ['mythical_category'] });
    expect(resBadCat.status).toBe(400);
    expect(resBadCat.body.code).toBe('BACKUP_SELECTION_UNKNOWN_CATEGORY');
  });

  test('returns 409 if an export job is already active', async () => {
    const { client, deps } = mountedBackup();
    deps.backupExportState.activeJobId = 'existing-active-job';
    deps.backupExportJobs.set('existing-active-job', {
      id: 'existing-active-job',
      phase: 'scanning',
      status: 'running',
      createdAt: 1000,
      finishedAt: null
    });

    const res = await client.post('/api/backup/export/jobs').send({ format_version: 2 });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('BACKUP_EXPORT_JOB_ACTIVE');
    expect(res.body.error).toBe('Another backup is running. Try again when it finishes.');
  });

  test('MS-02: rejects competing enclosure, protected, and mixed-encryption exports with 409, then exports and restores only the requested ZIP', async () => {
    const fs = require('fs');
    const os = require('os');
    const path = require('path');
    const { createBackupArchiveToFile } = require('../lib/backup-export');
    const { listZipEntries, readZipEntryBuffer } = require('../lib/archive-helper');
    const { migrateLegacyOccupancy } = require('../lib/occupancy-authority');
    const { createStrictManagedBackupKeys, selectionFor } = require('./helpers/backup-managed-owner-test-harness');

    // Seed two distinct enclosures (primary = A with observations + uploads + resident ref photo; camera-off = B)
    const resident = { id: 'rex', name: 'Rex', species: 'Test Gecko', gender: 'unknown_unsexed', gender_confirmed: false, active: true };
    const makeBaseline = () => migrateLegacyOccupancy({
      baseline: { resident, residents: [resident], primary_resident_id: resident.id, care_profiles: [], care_sheet: '', general_instructions: '', enclosure: {}, soil: {}, environment_targets: {}, schedules: {}, cleanup_crew: {}, plants: {} },
      installationTimezone: 'Etc/UTC',
      migrationInstant: '2026-01-01T00:00:00.000Z'
    });
    fs.mkdirSync(path.join(notesDir, 'primary', 'observations'), { recursive: true });
    fs.mkdirSync(path.join(notesDir, 'primary', 'residents', 'rex'), { recursive: true });
    fs.writeFileSync(path.join(notesDir, 'primary', 'enclosure_baseline.json'), JSON.stringify(makeBaseline()));
    fs.writeFileSync(path.join(notesDir, 'primary', 'observations', '2026-05-01-observations.jsonl'),
      '{"timestamp":"2026-05-01T10:00:00Z","type":"caretaker_note","note":"A-only note","resident_sighted":true,"resident_confirmed":true}\n');
    fs.writeFileSync(path.join(notesDir, 'primary', 'residents', 'rex', 'profile.jpg'), Buffer.from('resident-ref-photo-bytes'));
    fs.writeFileSync(path.join(notesDir, 'camera-off', 'enclosure_baseline.json'), JSON.stringify(makeBaseline()));
    fs.writeFileSync(path.join(notesDir, 'camera-off', 'config.json'), '{"enclosure":"B"}');

    const queued = [];
    const passphrase = Buffer.from('B'.repeat(43), 'utf8');
    const managedSelection = selectionFor(passphrase);
    const keys = createStrictManagedBackupKeys({ selection: managedSelection, passphrase });
    const { mountOwnerBackup } = require('./helpers/backup-managed-owner-test-harness');
    const { client, router } = mountOwnerBackup(
      { backupDeps },
      {
        createBackupArchiveToFile,
        backupKeys: keys.service,
        authorizeOwner: () => true,
        setImmediateFn: fn => { queued.push(fn); }
      }
    );

    // 1. Start core-only export for B (camera-off)
    const startB = await client.post('/api/backup/export/jobs').set('x-c07-test-owner', 'owner').send({
      format_version: 2,
      terrariums: ['camera-off'],
      categories: ['core']
    });
    expect(startB.status).toBe(202);
    expect(startB.body.selection).toEqual({ terrariums: ['camera-off'], categories: ['core'] });

    // 2. While B is active, competing plain request for A (core + observations + uploads) returns 409
    const competePlain = await client.post('/api/backup/export/jobs').set('x-c07-test-owner', 'owner').send({
      format_version: 2,
      terrariums: ['primary'],
      categories: ['core', 'observations', 'uploads']
    });
    expect(competePlain.status).toBe(409);
    expect(competePlain.body).toMatchObject({
      code: 'BACKUP_EXPORT_JOB_ACTIVE',
      error: 'Another backup is running. Try again when it finishes.',
      active_job_id: startB.body.job_id
    });

    // 3. While B (plain) is active, competing managed encrypted request for A also returns 409 without leasing key material
    const competeManaged = await client.post('/api/backup/export/jobs').set('x-c07-test-owner', 'owner').send({
      format_version: 2,
      terrariums: ['primary'],
      categories: ['core'],
      encryption: managedSelection
    });
    expect(competeManaged.status).toBe(409);
    expect(competeManaged.body.code).toBe('BACKUP_EXPORT_JOB_ACTIVE');
    expect(keys.state.calls.withExportMaterial).toHaveLength(0);

    // Finish B and verify only one job ran
    expect(queued).toHaveLength(1);
    await queued.shift()();
    const statusB = await client.get(`/api/backup/export/jobs/${startB.body.job_id}`);
    expect(statusB.body.status).toBe('ready');

    // 3b. Reverse mixed-encryption collision: while managed export is active, plain request returns 409
    const startManaged = await client.post('/api/backup/export/jobs').set('x-c07-test-owner', 'owner').send({
      format_version: 2,
      terrariums: ['primary'],
      categories: ['core'],
      encryption: managedSelection
    });
    expect(startManaged.status).toBe(202);
    expect(startManaged.body.encryption).toEqual(managedSelection);
    const competePlainDuringManaged = await client.post('/api/backup/export/jobs').set('x-c07-test-owner', 'owner').send({
      format_version: 2,
      terrariums: ['camera-off'],
      categories: ['core']
    });
    expect(competePlainDuringManaged.status).toBe(409);
    expect(competePlainDuringManaged.body.code).toBe('BACKUP_EXPORT_JOB_ACTIVE');
    await queued.shift()();
    const statusManaged = await client.get(`/api/backup/export/jobs/${startManaged.body.job_id}`);
    expect(statusManaged.body.status).toBe('ready');
    expect(statusManaged.body.encryption).toEqual(managedSelection);

    // 4. Now request A (primary only, core + observations + uploads), verify real ZIP manifest & entries
    const startA = await client.post('/api/backup/export/jobs').set('x-c07-test-owner', 'owner').send({
      format_version: 2,
      terrariums: ['primary'],
      categories: ['core', 'observations', 'uploads']
    });
    expect(startA.status).toBe(202);
    await queued.shift()();
    const statusA = await client.get(`/api/backup/export/jobs/${startA.body.job_id}`);
    expect(statusA.status).toBe(200);
    expect(statusA.body).toMatchObject({
      job_id: startA.body.job_id,
      status: 'ready',
      archive_scope: 'selective',
      selection: { terrariums: ['primary'], categories: ['core', 'observations', 'uploads'] }
    });
    expect(statusA.body.encryption).toBeUndefined();

    const dlA = await client.get(`/api/backup/export/jobs/${startA.body.job_id}/download`).buffer(true).parse((res, cb) => {
      const chunks = [];
      res.on('data', c => chunks.push(c));
      res.on('end', () => cb(null, Buffer.concat(chunks)));
    });
    expect(dlA.status).toBe(200);
    expect(dlA.headers['x-backup-sha256']).toBe(statusA.body.sha256);
    const manifestA = JSON.parse((await readZipEntryBuffer(dlA.body, 'backup-manifest.json')).toString('utf8'));
    expect(manifestA.archive_scope).toBe('selective');
    expect(manifestA.selection).toEqual({ terrariums: ['primary'], categories: ['core', 'observations', 'uploads'] });
    const entryNames = (await listZipEntries(dlA.body)).map(e => e.name);
    expect(entryNames).toContain('notes/primary/observations/2026-05-01-observations.jsonl');
    expect(entryNames).toContain('notes/primary/photos/keeper.jpg');
    expect(entryNames).toContain('notes/primary/residents/rex/profile.jpg');
    expect(entryNames.some(name => name.startsWith('notes/camera-off/'))).toBe(false);

    // 5. Restore A's real ZIP into a fresh isolated workspace via upload-once restore job API
    const freshRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'w1b-fresh-restore-'));
    try {
      const freshFixtures = createRoutesBackupFixtures('w1b_fresh_workspace');
      freshFixtures.resetFixtures();
      // Empty fresh workspace
      fs.rmSync(path.join(freshFixtures.notesDir, 'primary'), { recursive: true, force: true });
      fs.rmSync(path.join(freshFixtures.notesDir, 'camera-off'), { recursive: true, force: true });
      freshFixtures.writeRegistry({ default_terrarium: null, terrariums: [] });
      const fresh = freshFixtures.mountedBackup();
      const uploadRes = await fresh.client.post('/api/backup/restore/jobs').attach('archive', dlA.body, 'a-only.zip');
      expect(uploadRes.status).toBe(201);
      const previewRes = await fresh.client.post(`/api/backup/restore/jobs/${uploadRes.body.id}/preview`).send({});
      expect(previewRes.status).toBe(200);
      expect(previewRes.body.preview.checksum_verified).toBe(true);
      expect(previewRes.body.preview.terrariums.map(t => t.id)).toEqual(['primary']);
      const applyRes = await fresh.client.post(`/api/backup/restore/jobs/${uploadRes.body.id}/apply`).send({
        mode: 'additive',
        sha256: uploadRes.body.sha256
      });
      expect(applyRes.status).toBe(200);
      expect(applyRes.body.success).toBe(true);
      expect(fs.readFileSync(path.join(freshFixtures.notesDir, 'primary', 'observations', '2026-05-01-observations.jsonl'), 'utf8'))
        .toContain('A-only note');
      expect(fs.existsSync(path.join(freshFixtures.notesDir, 'camera-off'))).toBe(false);
      freshFixtures.cleanTestDir();
    } finally {
      fs.rmSync(freshRoot, { recursive: true, force: true });
    }

    // 6. While a protected resident export is active, selective export returns 409
    router.backupExportJobs.set('prot-1', { id: 'prot-1', phase: 'archiving', status: 'running', archiveScope: 'protected_resident_profile', createdAt: 1000, finishedAt: null });
    router.backupExportState.activeJobId = 'prot-1';
    const competeProtected = await client.post('/api/backup/export/jobs').send({
      format_version: 2,
      terrariums: ['primary'],
      categories: ['core']
    });
    expect(competeProtected.status).toBe(409);
    expect(competeProtected.body.code).toBe('BACKUP_EXPORT_JOB_ACTIVE');
    expect(competeProtected.body.error).toBe('Another backup is running. Try again when it finishes.');
  });

  test('MS-02: fails closed when produced manifest selection or archive_scope contradicts the requested job', async () => {
    const fs = require('fs');
    const path = require('path');
    for (const badManifest of [
      undefined, {}, { version: 2, archive_scope: 'selective' },
      { version: 2, archive_scope: 'selective', selection: { terrariums: ['primary'], categories: ['core', 'core'] } },
      { version: 2, archive_scope: 'selective', selection: { terrariums: ['camera-off'], categories: ['core', 'uploads'] } },
      { version: 2, archive_scope: 'selective', selection: { terrariums: ['primary'], categories: ['core', 'observations'] } },
      { version: 2, archive_scope: 'protected_resident_profile', selection: { terrariums: ['primary'], categories: ['core', 'uploads'] } }
    ]) {
      const fakeMismatch = jest.fn(async ({ destPath }) => {
        fs.mkdirSync(path.dirname(destPath), { recursive: true });
        fs.writeFileSync(destPath, 'mismatched-zip');
        return { path: destPath, size: 14, sha256: 'e'.repeat(64), manifest: badManifest };
      });
      const { client } = mountedBackup({ createBackupArchiveToFile: fakeMismatch });
      const started = await client.post('/api/backup/export/jobs').send({
        format_version: 2,
        terrariums: ['primary'],
        categories: ['core', 'uploads']
      });
      expect(started.status).toBe(202);
      const status = await client.get(`/api/backup/export/jobs/${started.body.job_id}`);
      expect(status.status).toBe(200);
      expect(status.body.status).toBe('failed');
      expect(status.body.error.code).toBe('BACKUP_EXPORT_FAILED');
      const dl = await client.get(`/api/backup/export/jobs/${started.body.job_id}/download`);
      expect(dl.status).toBe(409);
    }
  });

  test('sync GET /api/backup/export error path', async () => {
    const { client } = mountedBackup({
      createBackupArchive: jest.fn(async () => {
        throw new Error('Sync export failed');
      })
    });
    const res = await client.get('/api/backup/export');
    expect(res.status).toBe(500);
    expect(res.body.code).toBe('BACKUP_EXPORT_FAILED');
  });
});
