'use strict';

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { createZipBuffer, sha256Hex } = require('../lib/archive-helper');

const {
  fs,
  path,
  testDir,
  notesDir,
  cleanTestDir,
  resetFixtures,
  loadRegistry,
  mountedBackup
} = createRoutesBackupFixtures('temp_routes_backup_v2_restore_jobs');

beforeEach(() => {
  resetFixtures();
});

afterAll(() => {
  cleanTestDir();
});

function createSelectiveArchive(overrides = {}) {
  const terrariumsJsonBuf = Buffer.from(JSON.stringify({
    default_terrarium: 'primary',
    terrariums: [
      { id: 'primary', name: 'Primary Habitat', role: 'animal', has_camera: true, has_sensors: true, theme: 'jungle', custom_id: 123 },
      { id: 'camera-off', name: 'Camera Off', role: 'animal', has_camera: false, has_sensors: false, extra_field: 'retained-meta' }
    ]
  }, null, 2), 'utf8');

  const baselineBuf = Buffer.from(JSON.stringify({
    schema_version: 1,
    terrarium_id: 'primary',
    bioactive: true,
    target_temperature_day_c: 28,
    target_temperature_night_c: 22,
    target_humidity_day_percent: 65,
    target_humidity_night_percent: 75
  }, null, 2), 'utf8');

  const baselineCameraOffBuf = Buffer.from(JSON.stringify({
    schema_version: 1,
    terrarium_id: 'camera-off',
    bioactive: false
  }, null, 2), 'utf8');

  const observationBuf = Buffer.from('{"date":"2026-10-01","resident_sighted":true}\n', 'utf8');
  const photoBuf = Buffer.from('photo-bytes', 'utf8');
  const sensorBuf = Buffer.from('{"time":"2026-10-01T12:00:00Z","temp":25}\n', 'utf8');

  const files = [
    {
      path: 'notes/terrariums.json',
      category: 'core',
      terrarium_id: null,
      size: terrariumsJsonBuf.length,
      sha256: sha256Hex(terrariumsJsonBuf),
      transform: 'registry-subset-v2',
      derived_from: 'registry'
    },
    {
      path: 'notes/primary/enclosure_baseline.json',
      category: 'core',
      terrarium_id: 'primary',
      size: baselineBuf.length,
      sha256: sha256Hex(baselineBuf),
      transform: 'verbatim'
    },
    {
      path: 'notes/camera-off/enclosure_baseline.json',
      category: 'core',
      terrarium_id: 'camera-off',
      size: baselineCameraOffBuf.length,
      sha256: sha256Hex(baselineCameraOffBuf),
      transform: 'verbatim'
    },
    {
      path: 'notes/primary/observations/2026-10-01-observations.jsonl',
      category: 'observations',
      terrarium_id: 'primary',
      size: observationBuf.length,
      sha256: sha256Hex(observationBuf),
      transform: 'candidate-filter-v2',
      source_size: observationBuf.length + 100,
      source_sha256: 'a'.repeat(64),
      candidate_filter: {
        dropped_rows: 2,
        unclassified: { oversize: 1, invalid_utf8: 0, unparseable: 1 }
      }
    },
    {
      path: 'notes/camera-off/photos/retained.jpg',
      category: 'uploads',
      terrarium_id: 'camera-off',
      size: photoBuf.length,
      sha256: sha256Hex(photoBuf),
      transform: 'verbatim'
    },
    {
      path: 'notes/camera-off/sensors/2026-10-01-sensors.jsonl',
      category: 'sensor_cache',
      terrarium_id: 'camera-off',
      size: sensorBuf.length,
      sha256: sha256Hex(sensorBuf),
      transform: 'verbatim'
    }
  ];

  const manifest = {
    format: 'terrarium-tracker-backup',
    version: 2,
    archive_scope: 'selective',
    generated_at: '2026-10-03T12:00:00.000Z',
    selection: {
      terrariums: ['camera-off', 'primary'],
      categories: ['core', 'observations', 'uploads', 'sensor_cache']
    },
    terrariums: [
      { id: 'camera-off', name: 'Camera Off', role: 'animal', has_camera: false, has_sensors: false },
      { id: 'primary', name: 'Primary Habitat', role: 'animal', has_camera: true, has_sensors: true }
    ],
    default_terrarium: 'primary',
    categories: [
      { id: 'core', status: 'included' },
      { id: 'observations', status: 'included' },
      { id: 'reports', status: 'excluded', reason: 'category-not-selected' },
      { id: 'uploads', status: 'included' },
      { id: 'sensor_cache', status: 'included' },
      { id: 'sensor_authority', status: 'unavailable' }
    ],
    exclusions: ['auth-protected-paths', 'unselected-categories'],
    excluded_roots: [],
    exclusions_summary: [{ reason: 'terrarium-not-selected', count: 1 }],
    omissions: [
      { category: 'uploads', terrarium_id: 'camera-off', path: 'notes/camera-off/photos/retained.jpg', reason: 'stored-photos-retained-camera-disabled' },
      { category: 'sensor_cache', terrarium_id: 'camera-off', path: 'notes/camera-off/sensors/2026-10-01-sensors.jsonl', reason: 'stored-sensor-cache-retained-sensors-disabled' }
    ],
    files,
    sensor_authority: null,
    ...overrides.manifest
  };

  const manifestBuf = Buffer.from(JSON.stringify(manifest, null, 2), 'utf8');

  return createZipBuffer([
    { name: 'backup-manifest.json', buffer: manifestBuf },
    { name: 'notes/terrariums.json', buffer: terrariumsJsonBuf },
    { name: 'notes/primary/enclosure_baseline.json', buffer: baselineBuf },
    { name: 'notes/camera-off/enclosure_baseline.json', buffer: baselineCameraOffBuf },
    { name: 'notes/primary/observations/2026-10-01-observations.jsonl', buffer: observationBuf },
    { name: 'notes/camera-off/photos/retained.jpg', buffer: photoBuf },
    { name: 'notes/camera-off/sensors/2026-10-01-sensors.jsonl', buffer: sensorBuf }
  ]);
}

describe('Legacy restore endpoints reject selective v2 archives', () => {
  test('POST /api/backup/restore/dry-run returns 409 SELECTIVE_RESTORE_JOB_REQUIRED', async () => {
    const archive = await createSelectiveArchive();
    const { client } = mountedBackup();

    const res = await client
      .post('/api/backup/restore/dry-run')
      .send({ archiveBase64: archive.buffer.toString('base64') });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: 'Selective v2 backup archives require an upload-once restore job.',
      code: 'SELECTIVE_RESTORE_JOB_REQUIRED'
    });
  });

  test('POST /api/backup/restore/apply returns 409 SELECTIVE_RESTORE_JOB_REQUIRED', async () => {
    const archive = await createSelectiveArchive();
    const { client } = mountedBackup();

    const res = await client
      .post('/api/backup/restore/apply')
      .send({ archiveBase64: archive.buffer.toString('base64') });

    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      error: 'Selective v2 backup archives require an upload-once restore job.',
      code: 'SELECTIVE_RESTORE_JOB_REQUIRED'
    });
  });
});

describe('Upload-once restore job pipeline with selective v2 archive', () => {
  test('uploads, previews, applies, replays, and gets selective restore job with unclassified counts and full metadata', async () => {
    const archive = await createSelectiveArchive();
    const { client, deps } = mountedBackup();

    // 1. Upload job
    const uploadRes = await client
      .post('/api/backup/restore/jobs')
      .attach('archive', archive.buffer, 'selective.zip');

    expect(uploadRes.status).toBe(201);
    expect(uploadRes.body).toMatchObject({
      status: 'uploaded',
      sha256: sha256Hex(archive.buffer)
    });
    const jobId = uploadRes.body.id;

    // Apply before preview is rejected
    const earlyApply = await client
      .post(`/api/backup/restore/jobs/${jobId}/apply`)
      .send({ sha256: uploadRes.body.sha256 });
    expect(earlyApply.status).toBe(409);
    expect(earlyApply.body.code).toBe('RESTORE_JOB_PREVIEW_REQUIRED');

    // 2. Preview job
    const previewRes = await client.post(`/api/backup/restore/jobs/${jobId}/preview`);
    expect(previewRes.status).toBe(200);
    expect(previewRes.body).toMatchObject({
      status: 'previewed',
      restore_scope: 'selective',
      preview: {
        archive_scope: 'selective',
        selection: {
          terrariums: ['camera-off', 'primary'],
          categories: ['core', 'observations', 'uploads', 'sensor_cache']
        },
        unclassified_counts: {
          oversize: 1,
          invalid_utf8: 0,
          unparseable: 1
        }
      }
    });

    // Repeated preview returns cached preview
    const repeatedPreview = await client.post(`/api/backup/restore/jobs/${jobId}/preview`);
    expect(repeatedPreview.status).toBe(200);
    expect(repeatedPreview.body.preview.archive_scope).toBe('selective');

    // 3. Apply job validation checks: hash mismatch, invalid mode
    const hashMismatch = await client
      .post(`/api/backup/restore/jobs/${jobId}/apply`)
      .send({ sha256: 'wrong-hash-echo', mode: 'additive' });
    expect(hashMismatch.status).toBe(409);
    expect(hashMismatch.body.code).toBe('RESTORE_JOB_HASH_MISMATCH');

    const invalidMode = await client
      .post(`/api/backup/restore/jobs/${jobId}/apply`)
      .send({ sha256: uploadRes.body.sha256, mode: 'invalid_mode' });
    expect(invalidMode.status).toBe(400);
    expect(invalidMode.body.code).toBe('UNSUPPORTED_RESTORE_MODE');

    // 4. Apply job in additive mode with existing terrarium detects conflict
    const conflictRes = await client
      .post(`/api/backup/restore/jobs/${jobId}/apply`)
      .send({ sha256: uploadRes.body.sha256, mode: 'additive' });
    expect(conflictRes.status).toBe(409);
    expect(conflictRes.body.code).toBe('RESTORE_CONFLICT');

    // Apply job in overwrite mode succeeds
    const applyRes = await client
      .post(`/api/backup/restore/jobs/${jobId}/apply`)
      .send({ sha256: uploadRes.body.sha256, mode: 'overwrite' });

    expect(applyRes.status).toBe(200);
    expect(applyRes.body).toMatchObject({
      success: true,
      job_id: jobId,
      mode: 'overwrite',
      archive_scope: 'selective',
      selection: {
        terrariums: ['camera-off', 'primary'],
        categories: ['core', 'observations', 'uploads', 'sensor_cache']
      },
      unclassified_counts: {
        oversize: 1,
        invalid_utf8: 0,
        unparseable: 1
      }
    });

    // Verify observation file and flag-disabled photo/sensor files were restored
    const obsPath = path.join(notesDir, 'primary', 'observations', '2026-10-01-observations.jsonl');
    expect(fs.existsSync(obsPath)).toBe(true);

    const photoPath = path.join(notesDir, 'camera-off', 'photos', 'retained.jpg');
    expect(fs.existsSync(photoPath)).toBe(true);

    const sensorPath = path.join(notesDir, 'camera-off', 'sensors', '2026-10-01-sensors.jsonl');
    expect(fs.existsSync(sensorPath)).toBe(true);

    // Verify registry merge preserved full custom metadata from notes/terrariums.json
    const registryAfter = loadRegistry();
    const primaryMeta = registryAfter.terrariums.find(t => t.id === 'primary');
    expect(primaryMeta.theme).toBe('jungle');
    expect(primaryMeta.custom_id).toBe(123);

    // 5. Idempotent replay
    const replayRes = await client
      .post(`/api/backup/restore/jobs/${jobId}/apply`)
      .send({ sha256: uploadRes.body.sha256, mode: 'overwrite' });
    expect(replayRes.status).toBe(200);
    expect(replayRes.body.idempotent_replay).toBe(true);
    expect(replayRes.body.archive_scope).toBe('selective');
    expect(replayRes.body.unclassified_counts).toEqual({
      oversize: 1,
      invalid_utf8: 0,
      unparseable: 1
    });

    // Mode mismatch on replay rejected
    const modeMismatch = await client
      .post(`/api/backup/restore/jobs/${jobId}/apply`)
      .send({ sha256: uploadRes.body.sha256, mode: 'additive' });
    expect(modeMismatch.status).toBe(409);
    expect(modeMismatch.body.code).toBe('RESTORE_JOB_MODE_MISMATCH');

    // 6. GET job status returns restore_scope: 'selective'
    const getRes = await client.get(`/api/backup/restore/jobs/${jobId}`);
    expect(getRes.status).toBe(200);
    expect(getRes.body).toMatchObject({
      id: jobId,
      status: 'applied',
      restore_scope: 'selective'
    });
  });

  test('detects observation change after preview and rejects with RESTORE_CONFLICT', async () => {
    const archive = await createSelectiveArchive();
    const { client } = mountedBackup();

    const uploadRes = await client
      .post('/api/backup/restore/jobs')
      .attach('archive', archive.buffer, 'selective.zip');
    expect(uploadRes.status).toBe(201);
    const jobId = uploadRes.body.id;

    const previewRes = await client.post(`/api/backup/restore/jobs/${jobId}/preview`);
    expect(previewRes.status).toBe(200);

    // Change target observation log on disk after preview was taken
    const obsPath = path.join(notesDir, 'primary', 'observations', '2026-10-01-observations.jsonl');
    fs.mkdirSync(path.dirname(obsPath), { recursive: true });
    fs.writeFileSync(obsPath, 'concurrent live append\n', 'utf8');

    // Apply job in overwrite mode detects observation conflict
    const applyConflict = await client
      .post(`/api/backup/restore/jobs/${jobId}/apply`)
      .send({ sha256: uploadRes.body.sha256, mode: 'overwrite' });

    expect(applyConflict.status).toBe(409);
    expect(applyConflict.body.code).toBe('RESTORE_CONFLICT');
  });

  test('aborts an uploaded selective restore job cleanly', async () => {
    const archive = await createSelectiveArchive();
    const { client } = mountedBackup();

    const uploadRes = await client
      .post('/api/backup/restore/jobs')
      .attach('archive', archive.buffer, 'selective.zip');
    expect(uploadRes.status).toBe(201);
    const jobId = uploadRes.body.id;

    const abortRes = await client.post(`/api/backup/restore/jobs/${jobId}/abort`);
    expect(abortRes.status).toBe(200);
    expect(abortRes.body).toEqual({ id: jobId, status: 'aborted' });

    // Subsequent preview of aborted job fails with 410
    const previewAborted = await client.post(`/api/backup/restore/jobs/${jobId}/preview`);
    expect(previewAborted.status).toBe(410);
    expect(previewAborted.body.code).toBe('RESTORE_JOB_ABORTED');

    // Subsequent apply of aborted job fails with 410
    const applyAborted = await client
      .post(`/api/backup/restore/jobs/${jobId}/apply`)
      .send({ sha256: uploadRes.body.sha256, mode: 'additive' });
    expect(applyAborted.status).toBe(410);
    expect(applyAborted.body.code).toBe('RESTORE_JOB_ABORTED');
  });

  test('admits selective v2 archives with sensor_authority excluded only when sensor authority archival is enabled and reason is valid', async () => {
    const excludedCategories = [
      { id: 'core', status: 'included' },
      { id: 'observations', status: 'included' },
      { id: 'reports', status: 'excluded', reason: 'category-not-selected' },
      { id: 'uploads', status: 'included' },
      { id: 'sensor_cache', status: 'included' },
      { id: 'sensor_authority', status: 'excluded', reason: 'category-not-selected' }
    ];
    const validExcluded = await createSelectiveArchive({ manifest: { categories: excludedCategories } });
    const missingReason = await createSelectiveArchive({
      manifest: {
        categories: excludedCategories.map(c => (c.id === 'sensor_authority' ? { id: c.id, status: 'excluded' } : c))
      }
    });

    // Disabled sensor-authority archival remains fail-closed.
    const disabled = mountedBackup();
    const disabledUp = await disabled.client.post('/api/backup/restore/jobs').attach('archive', validExcluded.buffer, 'excluded.zip');
    const disabledPrev = await disabled.client.post(`/api/backup/restore/jobs/${disabledUp.body.id}/preview`);
    expect(disabledPrev.status).toBe(409);
    expect(disabledPrev.body.code).toBe('UNSUPPORTED_MANIFEST');

    // Enabled sensor-authority archival admits valid excluded manifest across preview and apply, while rejecting invalid missing reason.
    const enabled = mountedBackup({
      sensorRecoveryConfig: {
        archiveEnabled: true,
        sourceOperational: true,
        recoveryPort: { recoveryRoot: path.join(notesDir, '..', 'sensor-recovery') }
      }
    });
    const enabledUp = await enabled.client.post('/api/backup/restore/jobs').attach('archive', validExcluded.buffer, 'excluded.zip');
    const enabledPrev = await enabled.client.post(`/api/backup/restore/jobs/${enabledUp.body.id}/preview`);
    expect(enabledPrev.status).toBe(200);
    const enabledApply = await enabled.client
      .post(`/api/backup/restore/jobs/${enabledUp.body.id}/apply`)
      .send({ sha256: enabledUp.body.sha256, mode: 'overwrite' });
    expect(enabledApply.status).toBe(200);
    expect(enabledApply.body.success).toBe(true);

    const invalidUp = await enabled.client.post('/api/backup/restore/jobs').attach('archive', missingReason.buffer, 'missing-reason.zip');
    const invalidPrev = await enabled.client.post(`/api/backup/restore/jobs/${invalidUp.body.id}/preview`);
    expect(invalidPrev.status).toBe(409);
    expect(invalidPrev.body.code).toBe('UNSUPPORTED_MANIFEST');
  });
});
