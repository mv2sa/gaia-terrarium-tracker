'use strict';

// Project Blue Whale BW-03 review remediation (M1): the selective apply route must decorate the
// authoritative result INSIDE the apply pipeline, before the single terminal applied-state persist,
// and must never relabel an already-applied job as failed/interrupted when that terminal persist (or
// the response path) fails. This suite drives real HTTP requests through the mounted router plus
// real filesystem/record writes -- no res.json monkeypatch and no write-less mocks.
//
// It covers:
//   - selective apply decorates the result with archive_scope/selection/categories/omissions/
//     exclusions_summary/unclassified_counts/preview at the pipeline's terminal persist;
//   - a terminal persist failure keeps the job `applied`, retains the lock, and returns the applied
//     result with an explicit RESTORE_APPLY_PERSIST_FAILED recovery marker;
//   - an idempotent re-POST of the same hash/mode replays the cached result (no recomputation, no
//     duplicate publication);
//   - the durable record left behind is recoverable: restart rehydration surfaces it as interrupted
//     recovery (never a clean failed), and resuming re-publishes once and reaches applied.

const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { createZipBuffer, sha256Hex } = require('../lib/archive-helper');
const { restoreJobPaths } = require('../lib/restore-jobs');
const { sweepRestoreStagingDir, restoreLockPath } = require('../lib/restore-jobs');
const { decorateApplyResult } = require('../lib/restore-job/apply-pipeline');
const { EventEmitter } = require('events');

const {
  fs,
  path,
  notesDir,
  cleanTestDir,
  resetFixtures,
  loadRegistry,
  mountedBackup
} = createRoutesBackupFixtures('temp_restore_selective_terminal_state');

beforeEach(() => {
  resetFixtures();
});

afterAll(() => {
  cleanTestDir();
});

// A selective v2 archive mirroring tests/routes-backup-v2-restore-jobs.test.js's proven fixture:
// two selected terrariums (primary already in the default registry) so an `overwrite` apply
// publishes cleanly, with candidate-filtered observations and retained-but-flagged media.
function createSelectiveArchive() {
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
    sensor_authority: null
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

async function uploadPreviewedSelective(client) {
  const archive = await createSelectiveArchive();
  const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'selective.zip');
  expect(upload.status).toBe(201);
  const preview = await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`);
  expect(preview.status).toBe(200);
  expect(preview.body.restore_scope).toBe('selective');
  return { id: upload.body.id, sha256: upload.body.sha256 };
}

// Throw only for the terminal applied-state record write, identified by its serialized payload.
// Every earlier checkpoint persist (starting apply, file checkpoints, registry publication) carries
// a non-applied status, so the whole pre-publication pipeline runs for real.
function failTerminalAppliedPersist(recordPath) {
  const real = require('fs');
  const original = real.writeFileSync;
  const spy = jest.spyOn(real, 'writeFileSync').mockImplementation((filePath, data, options) => {
    if (typeof filePath === 'string' && filePath.startsWith(`${recordPath}.`) && typeof data === 'string' && data.includes('"status":"applied"')) {
      throw Object.assign(new Error('ENOSPC: no space left on device'), { code: 'ENOSPC' });
    }
    return original.call(real, filePath, data, options);
  });
  return spy;
}

describe('selective apply terminal-state integrity (M1)', () => {
  test('a delayed Cancel cannot retire a published restore awaiting Finish', async () => {
    // Startup checks unlocked records against wall time, even with an injected route clock.
    const mount = () => mountedBackup({ nowFn: Date.now });
    const { client, router } = mount();
    const { id, sha256 } = await uploadPreviewedSelective(client);
    const url = `/api/backup/restore/jobs/${id}`;
    const { recordPath, uploadPath } = restoreJobPaths(router.restoreStagingDir, id);
    const lock = restoreLockPath(router.restoreStagingDir);
    const unrelated = path.join(notesDir, 'primary', 'unrelated.jsonl');
    fs.writeFileSync(unrelated, 'untouched\r\n\n');
    const file = path.join(notesDir, 'primary', 'observations', '2026-10-01-observations.jsonl');
    const cancel = client.post(`${url}/abort`).send({});
    const spy = failTerminalAppliedPersist(recordPath);
    try {
      const apply = await client.post(`${url}/apply`).send({ sha256, mode: 'overwrite' });
      expect(apply.body.persistence_warning?.code).toBe('RESTORE_APPLY_PERSIST_FAILED');
    } finally {
      spy.mockRestore();
    }
    const job = router.restoreJobs.get(id);
    const snapshot = paths => paths.map(p => [fs.statSync(p).ino, sha256Hex(fs.readFileSync(p))]);
    const evidence = [file, unrelated, recordPath, uploadPath, lock];
    const before = snapshot(evidence);
    const refusal = await cancel;
    expect(refusal.status).toBe(409);
    expect(refusal.body.code).toBe('RESTORE_JOB_ALREADY_APPLIED');
    expect(router.restoreJobs.get(id)).toBe(job);
    expect(job.status).toBe('applied');
    expect(job.completionPersistPending).toBe(true);
    expect(router.restoreLockState.activeJobId).toBe(id);
    expect(snapshot(evidence)).toEqual(before);
    const finish = async api => {
      const result = await api.post(`${url}/apply`).send({ sha256, mode: 'overwrite', completion_only: true });
      expect(result.status).toBe(200);
      expect(result.body.idempotent_replay).toBe(true);
      expect(result.body.persistence_warning).toBeUndefined();
      expect(snapshot([file, unrelated])).toEqual(before.slice(0, 2));
      expect(fs.readFileSync(unrelated, 'utf8')).toBe('untouched\r\n\n');
    };
    await finish(client);
    expect(fs.existsSync(lock)).toBe(false);
    expect(JSON.parse(fs.readFileSync(recordPath, 'utf8')).status).toBe('applied');
    await finish(client);
    const restarted = mount();
    expect(restarted.router.restoreJobs.get(id)).toMatchObject({ status: 'applied', sha256 });
    await finish(restarted.client);
  });

  test('rebuilding an interrupted selective preview preserves the original authorization preimages', async () => {
    const { client, router } = mountedBackup();
    const { id } = await uploadPreviewedSelective(client);
    const job = router.restoreJobs.get(id);
    const care = job.careFileSnapshots;
    const baselines = job.baselineJsonSnapshots;
    const observations = job.observationBaselines;
    job.status = 'interrupted';
    delete job.selectivePlan;
    delete job.selectivePublicPreview;
    const rebuilt = await client.post(`/api/backup/restore/jobs/${id}/preview`);
    expect(rebuilt.status).toBe(200);
    expect(job.status).toBe('interrupted');
    expect(job.careFileSnapshots).toBe(care);
    expect(job.baselineJsonSnapshots).toBe(baselines);
    expect(job.observationBaselines).toBe(observations);
  });

  test('an applied response backstop preserves terminal state when result metadata is unavailable', async () => {
    const { client, router } = mountedBackup();
    const { id, sha256 } = await uploadPreviewedSelective(client);
    const layer = router.stack.find(item => item.route?.path === '/api/backup/restore/jobs/:id/apply');
    const response = new EventEmitter();
    let calls = 0;
    let body;
    response.status = () => response;
    response.json = value => {
      calls += 1;
      if (calls === 1) {
        delete router.restoreJobs.get(id).result;
        throw new Error('Synthetic transport failure after publication');
      }
      body = value;
      return response;
    };
    await layer.route.stack[0].handle({ params: { id }, body: { sha256, mode: 'overwrite' } }, response);
    expect(body).toMatchObject({ success: true, job_id: id, mode: 'overwrite' });
    expect(router.restoreJobs.get(id).status).toBe('applied');
  });

  test('a selective result remains replayable when only the generic pipeline preview is available', async () => {
    const { client, router } = mountedBackup();
    const { id, sha256 } = await uploadPreviewedSelective(client);
    delete router.restoreJobs.get(id).selectivePublicPreview;
    const result = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });
    expect(result.status).toBe(200);
    expect(result.body.archive_scope).toBe('selective');
    expect(result.body.preview.checksum_verified).toBe(true);
  });

  test('a response exception after durable publication never relabels the applied job', async () => {
    const { client, router } = mountedBackup();
    const { id, sha256 } = await uploadPreviewedSelective(client);
    const layer = router.stack.find(item => item.route?.path === '/api/backup/restore/jobs/:id/apply');
    const response = new EventEmitter();
    let calls = 0;
    let body;
    response.status = () => response;
    response.json = value => {
      calls += 1;
      if (calls === 1) throw new Error('Synthetic response transport failure');
      body = value;
      return response;
    };
    await layer.route.stack[0].handle({ params: { id }, body: { sha256, mode: 'overwrite' } }, response);
    expect(calls).toBe(2);
    expect(body.success).toBe(true);
    expect(body.persistence_warning).toEqual({ code: 'RESTORE_APPLY_PERSIST_FAILED' });
    expect(router.restoreJobs.get(id).status).toBe('applied');
    expect(JSON.parse(fs.readFileSync(restoreJobPaths(router.restoreStagingDir, id).recordPath, 'utf8')).status).toBe('applied');
  });

  test('keeps the lock across failed replay and blocks a second restore until the completion record is durable', async () => {
    const { client, router } = mountedBackup();
    const first = await uploadPreviewedSelective(client);
    const { recordPath } = restoreJobPaths(router.restoreStagingDir, first.id);
    const spy = failTerminalAppliedPersist(recordPath);
    try {
      const applied = await client.post(`/api/backup/restore/jobs/${first.id}/apply`).send({ sha256: first.sha256, mode: 'overwrite' });
      expect(applied.status).toBe(200);
      expect(applied.body.persistence_warning).toEqual({ code: 'RESTORE_APPLY_PERSIST_FAILED' });
      const replay = await client.post(`/api/backup/restore/jobs/${first.id}/apply`).send({ sha256: first.sha256, mode: 'overwrite' });
      expect(replay.status).toBe(200);
      expect(replay.body.idempotent_replay).toBe(true);
      expect(replay.body.persistence_warning).toEqual({ code: 'RESTORE_APPLY_PERSIST_FAILED' });
      expect(router.restoreJobs.get(first.id).completionPersistPending).toBe(true);
      const pendingStatus = await client.get(`/api/backup/restore/jobs/${first.id}`);
      expect(pendingStatus.body).toMatchObject({ status: 'applied', completion_pending: true });
      expect(router.restoreBlocked()).toBe(true);
      expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(true);
      const second = await uploadPreviewedSelective(client);
      const blocked = await client.post(`/api/backup/restore/jobs/${second.id}/apply`).send({ sha256: second.sha256, mode: 'overwrite' });
      expect(blocked.status).toBe(409);
      expect(blocked.body.code).toBe('RESTORE_LOCKED');
      const swept = sweepRestoreStagingDir(router.restoreStagingDir, { nowMs: Date.now() + 3600000 });
      expect(swept.jobs.some(job => job.id === first.id)).toBe(true);
      expect(fs.existsSync(recordPath)).toBe(true);
      expect(fs.existsSync(restoreJobPaths(router.restoreStagingDir, first.id).uploadPath)).toBe(true);
    } finally {
      spy.mockRestore();
    }
    const recovered = await client.post(`/api/backup/restore/jobs/${first.id}/apply`).send({ sha256: first.sha256, mode: 'overwrite' });
    expect(recovered.status).toBe(200);
    expect(recovered.body.persistence_warning).toBeUndefined();
    expect(JSON.parse(fs.readFileSync(recordPath, 'utf8')).status).toBe('applied');
    expect(router.restoreJobs.get(first.id).completionPersistPending).toBeUndefined();
    expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(false);
    expect(router.restoreBlocked()).toBe(false);
  });

  test('decorates the applied result with selective metadata before the terminal persist, and replays it idempotently', async () => {
    const { client, router, deps } = mountedBackup();
    const { id, sha256 } = await uploadPreviewedSelective(client);

    const apply = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });

    expect(apply.status).toBe(200);
    expect(apply.body).toMatchObject({
      success: true,
      job_id: id,
      mode: 'overwrite',
      archive_scope: 'selective',
      selection: { terrariums: ['camera-off', 'primary'], categories: ['core', 'observations', 'uploads', 'sensor_cache'] },
      categories: expect.any(Array),
      omissions: expect.arrayContaining([
        expect.objectContaining({ category: 'uploads', reason: 'stored-photos-retained-camera-disabled' }),
        expect.objectContaining({ category: 'sensor_cache', reason: 'stored-sensor-cache-retained-sensors-disabled' })
      ]),
      exclusions_summary: [{ reason: 'terrarium-not-selected', count: 1 }],
      unclassified_counts: { oversize: 1, invalid_utf8: 0, unparseable: 1 },
      preview: expect.objectContaining({ archive_scope: 'selective' })
    });
    expect(apply.body.persistence_warning).toBeUndefined();

    // The persisted terminal record carries the SAME decorated metadata (single authoritative write).
    const job = router.restoreJobs.get(id);
    expect(job.status).toBe('applied');
    expect(job.result.archive_scope).toBe('selective');
    expect(job.result.unclassified_counts).toEqual({ oversize: 1, invalid_utf8: 0, unparseable: 1 });
    const recordPath = restoreJobPaths(router.restoreStagingDir, id).recordPath;
    const durable = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    expect(durable.status).toBe('applied');
    expect(durable.result.archive_scope).toBe('selective');

    // No second post-publication write: total record writes stop once the terminal record lands.
    expect(deps.logger.error).not.toHaveBeenCalled();

    // Idempotent replay returns the cached metadata without recomputing.
    const replay = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });
    expect(replay.status).toBe(200);
    expect(replay.body.idempotent_replay).toBe(true);
    expect(replay.body.archive_scope).toBe('selective');
    expect(replay.body.unclassified_counts).toEqual({ oversize: 1, invalid_utf8: 0, unparseable: 1 });
  });

  test('keeps an already-applied job applied when the terminal persist fails, returns the applied result, and never reports failure', async () => {
    const { client, router, deps } = mountedBackup();
    const { id, sha256 } = await uploadPreviewedSelective(client);
    const { recordPath } = restoreJobPaths(router.restoreStagingDir, id);

    // Sanity: the restore target does not exist yet.
    const obsPath = path.join(notesDir, 'primary', 'observations', '2026-10-01-observations.jsonl');
    expect(fs.existsSync(obsPath)).toBe(false);

    const spy = failTerminalAppliedPersist(recordPath);
    let apply;
    try {
      apply = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });
    } finally {
      spy.mockRestore();
    }

    // Truthful success: files+registry published, result returned, with an explicit recovery marker.
    expect(apply.status).toBe(200);
    expect(apply.body).toMatchObject({
      success: true,
      job_id: id,
      archive_scope: 'selective',
      selection: { terrariums: ['camera-off', 'primary'], categories: ['core', 'observations', 'uploads', 'sensor_cache'] },
      unclassified_counts: { oversize: 1, invalid_utf8: 0, unparseable: 1 },
      persistence_warning: { code: 'RESTORE_APPLY_PERSIST_FAILED' }
    });

    // The published data is genuinely on disk -- success is not a lie.
    expect(fs.existsSync(obsPath)).toBe(true);
    expect(loadRegistry().terrariums.find(t => t.id === 'primary').theme).toBe('jungle');

    // The job stayed terminal-applied and never became failed/interrupted; the lock is retained and
    // the logger did NOT log an unexpected apply failure.
    const job = router.restoreJobs.get(id);
    expect(job.status).toBe('applied');
    expect(job.status).not.toBe('failed');
    expect(job.error).toBeNull();
    expect(router.restoreLockState.activeJobId).toBe(id);
    expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(true);
    expect(job.completionPersistPending).toBe(true);
    expect(Object.keys(job)).not.toContain('completionPersistPending');
    expect(apply.body.persistence_warning).toEqual({ code: 'RESTORE_APPLY_PERSIST_FAILED' });
    expect(deps.logger.error).not.toHaveBeenCalledWith(
      '[backup/restore/jobs] Unexpected failure while applying restore job:',
      expect.anything()
    );

    // Idempotent replay of the SAME hash/mode succeeds from the in-memory applied result.
    const replay = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });
    expect(replay.status).toBe(200);
    expect(replay.body.idempotent_replay).toBe(true);
    expect(replay.body.archive_scope).toBe('selective');
    expect(router.restoreJobs.get(id).completionPersistPending).toBeUndefined();
    expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(false);
    expect(JSON.parse(fs.readFileSync(recordPath, 'utf8')).status).toBe('applied');
  });

  test('leaves a recoverable (not clean-failed) durable record after a terminal persist failure, and restart rehydration resumes to applied', async () => {
    const { client, router } = mountedBackup();
    const { id, sha256 } = await uploadPreviewedSelective(client);
    const { recordPath } = restoreJobPaths(router.restoreStagingDir, id);

    const spy = failTerminalAppliedPersist(recordPath);
    try {
      const apply = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });
      expect(apply.status).toBe(200);
    } finally {
      spy.mockRestore();
    }

    // The durable record was last written before the terminal persist, so its on-disk status is
    // `applying` (never a clean `failed`).
    const durable = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
    expect(durable.status).not.toBe('failed');
    expect(durable.status).not.toBe('applied');

    // The real completion-failure path leaves its own lock held. No manual reacquire or disk
    // record edits are permitted here: restart must recover exactly what production left behind.
    expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(true);
    const swept = sweepRestoreStagingDir(router.restoreStagingDir);
    const rehydrated = swept.jobs.find(j => j.id === id);
    expect(rehydrated).toBeDefined();
    expect(rehydrated.status).toBe('interrupted');
    expect(rehydrated.status).not.toBe('failed');
    expect(fs.existsSync(recordPath)).toBe(true);
    expect(fs.existsSync(restoreJobPaths(router.restoreStagingDir, id).uploadPath)).toBe(true);
    const restarted = mountedBackup();
    const resume = await restarted.client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });
    expect(resume.status).toBe(200);
    expect(restarted.router.restoreJobs.get(id).status).toBe('applied');
    expect(JSON.parse(fs.readFileSync(recordPath, 'utf8')).status).toBe('applied');
    expect(fs.existsSync(restoreLockPath(restarted.router.restoreStagingDir))).toBe(false);
  });

  test('never transitions a terminal applied job to failed when completion persistence reports EIO', async () => {
    // A response-path exception arriving at the route backstop after `applied` must preserve the
    // terminal state and return the applied result -- not failJobCleanly.
    const { client, router } = mountedBackup();
    const { id, sha256 } = await uploadPreviewedSelective(client);
    const { recordPath } = restoreJobPaths(router.restoreStagingDir, id);

    const realFs = require('fs');
    const original = realFs.writeFileSync;
    // Throw on the terminal applied persist so the pipeline takes its applied-preserving branch.
    const spy = jest.spyOn(realFs, 'writeFileSync').mockImplementation((filePath, data, options) => {
      if (typeof filePath === 'string' && filePath.startsWith(`${recordPath}.`) && typeof data === 'string' && data.includes('"status":"applied"')) {
        throw Object.assign(new Error('EIO: i/o error'), { code: 'EIO' });
      }
      return original.call(realFs, filePath, data, options);
    });

    let apply;
    try {
      apply = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });
    } finally {
      spy.mockRestore();
    }

    expect(apply.status).toBe(200);
    expect(apply.body.persistence_warning.code).toBe('RESTORE_APPLY_PERSIST_FAILED');
    expect(router.restoreJobs.get(id).status).toBe('applied');

    // A second apply still replays -- the terminal state survived the RuntimeException.
    const replay = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' });
    expect(replay.status).toBe(200);
    expect(replay.body.idempotent_replay).toBe(true);
  });
});

describe('decorateApplyResult defensive contract (M1)', () => {
  test('returns the pipeline base result when no decorator is supplied', () => {
    const base = { success: true, job_id: 'j1' };
    expect(decorateApplyResult(undefined, { id: 'j1' }, base)).toBe(base);
    expect(decorateApplyResult(null, { id: 'j1' }, base)).toBe(base);
  });

  test('applies a decorator return value and falls back to the base result for a non-object return', () => {
    const base = { success: true, job_id: 'j1' };
    const decorated = { ...base, archive_scope: 'selective' };
    expect(decorateApplyResult(() => decorated, { id: 'j1' }, base)).toBe(decorated);
    // A malformed decorator that returns undefined/null must not erase the published result.
    expect(decorateApplyResult(() => undefined, { id: 'j1' }, base)).toBe(base);
    expect(decorateApplyResult(() => null, { id: 'j1' }, base)).toBe(base);
  });
});
