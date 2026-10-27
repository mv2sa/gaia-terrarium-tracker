'use strict';

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { getBackupExportOptions, CATEGORY_LABELS } = require('../routes/backup/export-options');
const { ROUTE_POLICY_TABLE, buildPolicyEntries, classifyRoute, CLASSIFICATIONS, decide, ROLES } = require('../lib/authorization');

const {
  notesDir,
  cleanTestDir,
  resetFixtures,
  loadRegistry,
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
