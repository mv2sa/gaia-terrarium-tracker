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
    const pending = await client.get(url).expect(200);
    expect(pending.body).toMatchObject({ id, sha256, status: 'applied', mode: 'overwrite', completion_pending: true });
    const contrary = await client.post(`${url}/apply`).send({ sha256, mode: 'additive', completion_only: true }).expect(409);
    expect(contrary.body.code).toBe('RESTORE_JOB_MODE_MISMATCH');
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
    const settled = await client.get(url).expect(200);
    expect(settled.body).toMatchObject({ id, sha256, status: 'applied', mode: 'overwrite' });
    expect(settled.body.completion_pending).toBeUndefined();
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
    const { acquireRestoreLock, writeRestoreJobRecord } = require('../lib/restore-jobs');
    const { recordPath } = restoreJobPaths(router.restoreStagingDir, id);
    acquireRestoreLock(restoreLockPath(router.restoreStagingDir), id);
    router.restoreLockState.activeJobId = id;
    writeRestoreJobRecord(recordPath, job);
    const rebuilt = await client.post(`/api/backup/restore/jobs/${id}/preview`);
    expect(rebuilt.status).toBe(200);
    expect(job.status).toBe('interrupted');
    expect(job.careFileSnapshots).toBe(care);
    expect(job.baselineJsonSnapshots).toBe(baselines);
    expect(job.observationBaselines).toBe(observations);
    const saved = fs.readFileSync(recordPath);
    expect(JSON.parse(saved)).toEqual(JSON.parse(JSON.stringify(job)));
    const status = await client.get(`/api/backup/restore/jobs/${id}`).expect(200);
    expect(status.body).toMatchObject({ status: 'interrupted', restore_scope: 'selective', recovery_required: true });
    expect(fs.readFileSync(recordPath)).toEqual(saved);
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

test('an in-memory interruption with both review fields removed cannot replace the contrary previewed record', async () => {
  const { client, router } = mountedBackup();
  const { id } = await uploadPreviewedSelective(client);
  const job = router.restoreJobs.get(id);
  const care = job.careFileSnapshots;
  const baselines = job.baselineJsonSnapshots;
  const observations = job.observationBaselines;
  const { recordPath } = restoreJobPaths(router.restoreStagingDir, id);
  const before = fs.readFileSync(recordPath);
  job.status = 'interrupted';
  delete job.selectivePlan;
  delete job.selectivePublicPreview;
  const rebuilt = await client.post(`/api/backup/restore/jobs/${id}/preview`);
  expect(rebuilt.status).toBe(500);
  expect(rebuilt.body.code).toBe('RESTORE_PREVIEW_FAILED');
  expect(job.status).toBe('interrupted');
  expect(job.careFileSnapshots).toBe(care);
  expect(job.baselineJsonSnapshots).toBe(baselines);
  expect(job.observationBaselines).toBe(observations);
  expect([job.selectivePlan, job.selectivePublicPreview]).toEqual([undefined, undefined]);
  const url = `/api/backup/restore/jobs/${id}`;
  await client.get(url).expect(409);
  await client.post(`${url}/apply`).send({ mode: 'overwrite', sha256: job.sha256, review_id: job.reviewId }).expect(409);
  await client.post(`${url}/abort`).send({}).expect(409);
  expect(fs.readFileSync(recordPath)).toEqual(before);
  expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(false);
});

describe('a selective peer advances during', () => {
  async function preparePeer(phase) {
    const { acquireRestoreStagingSharedFenceAsync } = require('../lib/backup-retention-fences');
    let advance;
    const origin = mountedBackup({ nowFn: Date.now,
      acquireRestoreFenceFn: async options => {
        const fence = await acquireRestoreStagingSharedFenceAsync(options);
        if (advance && phase === 'Apply') await advance();
        return fence;
      },
      lifecycleRestoreHooks: { abandonRestore: async () => { if (phase === 'Abort') await advance(); } }
    });
    const { router, client } = origin;
    const { id, sha256 } = await uploadPreviewedSelective(client);
    const sibling = await uploadPreviewedSelective(client);
    const dir = router.restoreStagingDir;
    const { recordPath, uploadPath } = restoreJobPaths(dir, id);
    const lock = restoreLockPath(dir);
    const url = `/api/backup/restore/jobs/${id}`;
    const job = router.restoreJobs.get(id);
    const keys = ['careFileSnapshots', 'baselineJsonSnapshots', 'observationBaselines'];
    const originals = keys.map(key => job[key]);
    const before = JSON.stringify(job);
    const snapshot = files => files.map(file => fs.existsSync(file) ? [fs.statSync(file).ino, sha256Hex(fs.readFileSync(file))] : null);
    const siblingFiles = Object.values(restoreJobPaths(dir, sibling.id));
    const untouched = snapshot(siblingFiles);
    const evidence = () => snapshot([recordPath, uploadPath, lock, path.join(notesDir, 'terrariums.json'),
      path.join(notesDir, 'primary', 'observations', '2026-10-01-observations.jsonl')]);
    const peer = mountedBackup({ nowFn: Date.now });
    const body = { mode: 'overwrite', sha256, review_id: job.reviewId };
    const apply = actor => actor.post(`${url}/apply`).send(body);
    let installed;
    advance = async () => {
      const spy = phase === 'Finish' ? failTerminalAppliedPersist(recordPath) : null;
      let reply;
      try { reply = await apply(peer.client); } finally { spy?.mockRestore(); }
      expect(reply.status).toBe(200);
      expect(Boolean(reply.body.persistence_warning)).toBe(phase === 'Finish');
      installed = evidence();
    };

    async function expectStaleReview(status) {
      expect(installed).toBeDefined();
      await client.get(url).expect(409);
      await apply(client).expect(409);
      await client.post(`${url}/abort`).expect(409);
      router.restoreOperationInFlight.add(sibling.id);
      try { await router.cleanupRestoreJobs(Number.MAX_SAFE_INTEGER); }
      finally { router.restoreOperationInFlight.delete(sibling.id); }
      expect(router.restoreJobs.get(id)).toBe(job);
      expect(JSON.stringify(job)).toBe(before);
      keys.forEach((key, i) => expect(job[key]).toBe(originals[i]));
      const next = mountedBackup({ nowFn: Date.now });
      expect((await next.client.get(url).expect(200)).body.status).toBe(status);
      expect(evidence()).toEqual(installed);
    }

    async function expectReplay() {
      expect((await apply(mountedBackup({ nowFn: Date.now }).client).expect(200)).body.idempotent_replay).toBe(true);
      expect(fs.existsSync(lock)).toBe(false);
      expect(snapshot(siblingFiles)).toEqual(untouched);
    }

    return { client, peer, url, body, uploadPath, apply, advance, expectStaleReview, expectReplay };
  }

  test('Apply; the old review cannot decide cleanup', async () => {
    const { client, apply, expectStaleReview, expectReplay } = await preparePeer('Apply');
    await apply(client).expect(409);
    await expectStaleReview('applied');
    await expectReplay();
  });

  test('Abort; the old review cannot decide cleanup', async () => {
    const { client, url, expectStaleReview, expectReplay } = await preparePeer('Abort');
    await client.post(`${url}/abort`).expect(409);
    await expectStaleReview('applied');
    await expectReplay();
  });

  test('failure; the old review cannot decide cleanup', async () => {
    const { client, url, uploadPath, advance, expectStaleReview, expectReplay } = await preparePeer('failure');
    const { PassThrough } = require('node:stream');
    const { createReadStream } = fs;
    let publishing;
    const stream = jest.spyOn(fs, 'createReadStream').mockImplementation((file, ...args) => {
      if (file !== uploadPath || publishing) return createReadStream(file, ...args);
      const delayed = new PassThrough();
      publishing = advance().finally(() => delayed.destroy(new Error('synthetic unavailable upload')));
      return delayed;
    });
    try { await client.post(`${url}/preview`).expect(410); await publishing; } finally { stream.mockRestore(); }
    await expectStaleReview('applied');
    await expectReplay();
  });

  test('expiry; the old review cannot decide cleanup', async () => {
    const { advance, expectStaleReview, expectReplay } = await preparePeer('expiry');
    await advance();
    await expectStaleReview('applied');
    await expectReplay();
  });

  test('Finish; the old review cannot decide cleanup', async () => {
    const { peer, url, body, advance, expectStaleReview, expectReplay } = await preparePeer('Finish');
    await advance();
    await expectStaleReview('interrupted');
    expect((await peer.client.get(url).expect(200)).body.completion_pending).toBe(true);
    await peer.client.post(`${url}/apply`).send({ ...body, completion_only: true }).expect(200);
    await expectReplay();
  });
});

describe('selective publication across mounted routers', () => {
  const mount = () => mountedBackup({ nowFn: Date.now });
  async function stage(origin = mount()) {
    const { router, client } = origin;
    const { id, sha256 } = await uploadPreviewedSelective(client);
    const sibling = await uploadPreviewedSelective(client);
    const dir = router.restoreStagingDir;
    const url = `/api/backup/restore/jobs/${id}`;
    const { recordPath, uploadPath } = restoreJobPaths(dir, id);
    const lock = restoreLockPath(dir);
    const job = router.restoreJobs.get(id);
    const body = { sha256, mode: 'overwrite', review_id: job.reviewId };
    const apply = (api, extra) => api.post(`${url}/apply`).send({ ...body, ...extra });
    const snapshot = files => files.map(file => fs.existsSync(file) ? [fs.statSync(file).ino, sha256Hex(fs.readFileSync(file))] : null);
    const targets = () => snapshot([path.join(notesDir, 'terrariums.json'),
      path.join(notesDir, 'primary', 'observations', '2026-10-01-observations.jsonl'), ...Object.values(restoreJobPaths(dir, sibling.id))]);
    const evidence = () => [...snapshot([recordPath, uploadPath, lock]), ...targets()];
    return { origin, id, sibling, job, apply, url, recordPath, uploadPath, lock, targets, evidence };
  }

  async function deferTerminal(t, phase) {
    const { readFileSync, renameSync } = fs;
    let failed = false;
    const read = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
      if (phase === 'read' && !failed && file === t.recordPath && t.job.status === 'applied') {
        failed = true;
        throw new Error('terminal predecessor temporarily unavailable');
      }
      return readFileSync(file, ...args);
    });
    const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (phase !== 'read' && to === t.recordPath && t.job.status === 'applied') {
        if (phase === 'installed') renameSync(from, to);
        failed = true;
        throw new Error('terminal acknowledgement unavailable');
      }
      return renameSync(from, to);
    });
    let response;
    try { response = await t.apply(t.origin.client); }
    finally { rename.mockRestore(); read.mockRestore(); }
    expect([failed, response.status, response.body.persistence_warning?.code]).toEqual([true, 200, 'RESTORE_APPLY_PERSIST_FAILED']);
    expect(t.job.completionPersistPending).toBe(true);
    return JSON.parse(JSON.stringify(t.job));
  }

  test.each(['origin', 'peer', 'installed', 'read'])('only confirmed Finish discharges %s completion', async phase => {
    const t = await stage();
    const expected = await deferTerminal(t, phase);
    const before = t.evidence();
    const peer = mount();
    const other = mount();
    const view = peer.router.restoreJobs.get(t.id);
    const reference = view.observationBaselines;
    expect((await peer.client.get(t.url).expect(200)).body.status).toBe(phase === 'installed' ? 'applied' : 'interrupted');
    expect((await t.origin.client.get(t.url).expect(200)).body.completion_pending).toBe(true);
    await peer.client.post(`${t.url}/abort`).expect(409);
    await t.apply(peer.client, { completion_only: true, mode: 'additive' }).expect(409);
    await t.apply(peer.client, { sha256: '0'.repeat(64) }).expect(409);
    expect(t.evidence()).toEqual(before);
    other.router.restoreLockState.activeJobId = t.sibling.id;
    const actor = phase === 'origin' ? t.origin.client : peer.client;
    const finish = await t.apply(actor, { completion_only: true }).expect(200);
    expect(finish.body).toEqual({ ...expected.result, idempotent_replay: true });
    expect(JSON.parse(fs.readFileSync(t.recordPath))).toEqual(expected);
    expect(t.targets()).toEqual(before.slice(3));
    expect([view.observationBaselines, fs.existsSync(t.lock)]).toEqual([reference, false]);
    expect(view.observationBaselines).toBe(reference);
    expect(other.router.restoreLockState.activeJobId).toBe(t.sibling.id);
    other.router.restoreLockState.activeJobId = null;
    for (const instance of [t.origin, peer, other, mount()]) {
      const status = (await instance.client.get(t.url).expect(200)).body;
      expect([status.status, status.completion_pending, instance.router.restoreBlocked()]).toEqual(['applied', undefined, false]);
      expect(instance.router.restoreJobs.get(t.id)).toEqual(expected);
    }
  });

  test('terminal settlement preserves a newer interrupted reference and rejects contrary durable evidence', async () => {
    const t = await stage();
    const expected = await deferTerminal(t, 'peer');
    const peer = mount();
    const view = peer.router.restoreJobs.get(t.id);
    const changed = { ...view.observationBaselines };
    view.observationBaselines = changed;
    const original = t.job.targetSnapshots;
    t.job.targetSnapshots = { ...original };
    const held = t.evidence();
    try { await t.apply(t.origin.client, { completion_only: true }).expect(409); }
    finally { t.job.targetSnapshots = original; }
    expect(t.evidence()).toEqual(held);
    const previous = fs.readFileSync(t.recordPath);
    const record = JSON.parse(previous);
    fs.writeFileSync(t.recordPath, JSON.stringify({ ...record, createdAt: record.createdAt + 1 }));
    const contrary = t.evidence();
    await t.apply(t.origin.client, { completion_only: true }).expect(409);
    await peer.client.post(`${t.url}/abort`).expect(409);
    expect(t.evidence()).toEqual(contrary);
    fs.writeFileSync(t.recordPath, previous);
    await t.apply(t.origin.client, { completion_only: true }).expect(200);
    expect(JSON.parse(fs.readFileSync(t.recordPath))).toEqual(expected);
    expect(view.observationBaselines).toBe(changed);
    expect([view.status, peer.router.restoreBlocked(), t.origin.router.restoreBlocked()]).toEqual(['interrupted', true, false]);
  });

  test('a missing locked upload retains only authenticated Abort authority', async () => {
    const t = await stage();
    require('../lib/restore-jobs').acquireRestoreLock(t.lock, t.id);
    fs.unlinkSync(t.uploadPath);
    const { client, router } = mount();
    const before = t.evidence();
    expect((await client.get(t.url).expect(200)).body).toMatchObject({ status: 'interrupted', cancel_required: true });
    expect((await t.apply(client).expect(409)).body.code).toBe('RESTORE_JOB_RECOVERY_ABORT_REQUIRED');
    await client.post(`${t.url}/preview`).expect(409);
    router.restoreOperationInFlight.add(t.sibling.id);
    try { await router.cleanupRestoreJobs(Number.MAX_SAFE_INTEGER); } finally { router.restoreOperationInFlight.delete(t.sibling.id); }
    expect(t.evidence()).toEqual(before);
    fs.renameSync(t.lock, `${t.lock}.original`);
    fs.copyFileSync(`${t.lock}.original`, t.lock);
    try { await client.post(`${t.url}/abort`).expect(409); } finally { fs.renameSync(`${t.lock}.original`, t.lock); }
    expect(t.evidence()).toEqual(before);
    await client.post(`${t.url}/abort`).expect(200);
    expect(t.evidence()).toEqual([null, null, null, ...before.slice(3)]);
    expect(router.restoreBlocked()).toBe(false);
  });

  test('a diagnostic survives a transient predecessor read and allows explicit cleanup', async () => {
    const t = await stage();
    fs.unlinkSync(t.uploadPath);
    const before = t.evidence();
    const { readFileSync } = fs;
    let missed = false;
    const read = jest.spyOn(fs, 'readFileSync').mockImplementation((file, ...args) => {
      if (file === t.recordPath && t.job.status === 'failed') { missed = true; throw new Error('diagnostic read'); }
      return readFileSync(file, ...args);
    });
    try { await t.origin.client.post(`${t.url}/preview`).expect(410); } finally { read.mockRestore(); }
    expect([missed, t.evidence()]).toEqual([true, before]);
    expect((await t.origin.client.get(t.url).expect(200)).body.status).toBe('failed');
    await t.origin.client.post(`${t.url}/abort`).expect(200);
    expect(t.evidence()).toEqual([null, null, null, ...before.slice(3)]);
  });

  test.each(['Apply', 'Abort'])('a returned claim can be verified after initial inspection fails: %s', async action => {
    const t = await stage();
    const { openSync } = fs;
    let missed = false;
    const open = jest.spyOn(fs, 'openSync').mockImplementation((file, flags, ...args) => {
      if (file === t.lock && (flags & fs.constants.O_NONBLOCK)) { missed = true; throw new Error('inspection unavailable'); }
      return openSync(file, flags, ...args);
    });
    try { await t.apply(t.origin.client).expect(500); } finally { open.mockRestore(); }
    expect([missed, fs.existsSync(t.lock), t.origin.router.restoreBlocked()]).toEqual([true, true, true]);
    const before = t.evidence();
    fs.renameSync(t.lock, `${t.lock}.original`);
    fs.copyFileSync(`${t.lock}.original`, t.lock);
    try { await t.origin.client.post(`${t.url}/abort`).expect(409); } finally { fs.renameSync(`${t.lock}.original`, t.lock); }
    expect(t.evidence()).toEqual(before);
    const request = action === 'Abort' ? t.origin.client.post(`${t.url}/abort`) : t.apply(t.origin.client);
    await request.expect(200);
    expect([fs.existsSync(t.lock), t.job.status, t.origin.router.restoreBlocked()]).toEqual([false, action === 'Abort' ? 'aborted' : 'applied', false]);
    expect(t.targets().slice(2)).toEqual(before.slice(5));
  });

  test('an exact interrupted mirror follows all verified selective checkpoints to release', async () => {
    const t = await stage();
    let peer;
    const { renameSync } = fs;
    const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      renameSync(from, to);
      if (!peer && to === t.recordPath && t.job.status === 'applying') peer = mount();
    });
    let result;
    try { result = await t.apply(t.origin.client); } finally { rename.mockRestore(); }
    expect(result.status).toBe(200);
    const saved = JSON.parse(fs.readFileSync(t.recordPath));
    expect(saved.result).toEqual(result.body);
    expect(peer.router.restoreJobs.get(t.id)).toEqual(saved);
    expect(peer.router.restoreBlocked()).toBe(false);
    const before = t.evidence();
    expect((await t.apply(peer.client).expect(200)).body.idempotent_replay).toBe(true);
    expect(t.evidence()).toEqual(before);
  });

  test.each(['unlink', 'sync'])('an installed terminal receipt requires explicit settlement after failed %s', async phase => {
    const t = await stage();
    const renamed = `${t.lock}.releasing-${t.id}-${process.pid}`;
    const { unlinkSync, fsyncSync } = fs;
    let removed = false;
    let syncFailed = false;
    const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementation(file => {
      if (file === renamed && phase === 'unlink') throw new Error('synthetic pending lock removal');
      unlinkSync(file);
      if (file === renamed) removed = true;
    });
    const sync = jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      if (removed && !syncFailed && fs.fstatSync(fd).isDirectory()) {
        syncFailed = true;
        throw new Error('synthetic pending directory flush');
      }
      fsyncSync(fd);
    });
    let result;
    try { result = await t.apply(t.origin.client); } finally { sync.mockRestore(); unlink.mockRestore(); }
    expect([removed, syncFailed]).toEqual([phase === 'sync', phase === 'sync']);
    expect(result.body.persistence_warning?.code).toBe('RESTORE_APPLY_PERSIST_FAILED');
    const before = t.evidence();
    const peer = mount();
    expect((await peer.client.get(t.url).expect(200)).body.completion_pending).toBe(true);
    await peer.client.post(`${t.url}/abort`).expect(409);
    expect([fs.existsSync(renamed), peer.router.restoreBlocked(), t.evidence()]).toEqual([phase === 'unlink', true, before]);
    await t.apply(peer.client, { completion_only: true }).expect(200);
    expect([fs.existsSync(renamed), t.origin.router.restoreBlocked(), peer.router.restoreBlocked()]).toEqual([false, false, false]);
    expect(t.evidence()).toEqual(before);
  });

  async function pauseRelease(t, phase, action) {
    const renamed = `${t.lock}.releasing-${t.id}-${process.pid}`;
    const { renameSync, unlinkSync, fsyncSync } = fs;
    let removed = false;
    let stopped = false;
    const interrupt = () => {
      stopped = true;
      throw new Error('synthetic release interruption');
    };
    const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === t.recordPath && JSON.parse(fs.readFileSync(from)).status === 'applying') throw new Error('preflight');
      renameSync(from, to);
      if (to === renamed && phase === 'rename') interrupt();
    });
    const unlink = jest.spyOn(fs, 'unlinkSync').mockImplementation(file => {
      if (file === renamed && phase === 'unlink') interrupt();
      unlinkSync(file);
      if (file === renamed) removed = true;
    });
    const sync = jest.spyOn(fs, 'fsyncSync').mockImplementation(fd => {
      if (removed && fs.fstatSync(fd).isDirectory()) interrupt();
      fsyncSync(fd);
    });
    let reply;
    try { reply = await action(); }
    finally { sync.mockRestore(); unlink.mockRestore(); rename.mockRestore(); }
    expect([stopped, removed, fs.existsSync(renamed), fs.existsSync(t.lock)]).toEqual([true, phase === 'sync', phase !== 'sync', false]);
    expect(reply.status).toBeGreaterThanOrEqual(400);
    return renamed;
  }

  async function pauseAbort(phase) {
    const t = await stage();
    require('../lib/restore-jobs').acquireRestoreLock(t.lock, t.id);
    const actor = mount();
    const peer = mount();
    const changed = mount();
    const stale = changed.router.restoreJobs.get(t.id);
    const references = { ...stale.targetSnapshots };
    stale.targetSnapshots = references;
    const before = t.evidence();
    const abort = api => api.post(`${t.url}/abort`).send({});
    const renamed = await pauseRelease(t, phase, () => abort(actor.client));
    const next = mount();
    const state = t.evidence();
    return { t, actor, peer, changed, stale, references, before, abort, renamed, next, state };
  }

  test.each(['rename', 'unlink'])('Abort resumes after %s only with verified release evidence', async phase => {
    const { t, actor, peer, changed, stale, references, before, abort, renamed, next, state } = await pauseAbort(phase);
    expect(state).toEqual([...before.slice(0, 2), null, ...before.slice(3)]);
    await t.apply(next.client).expect(409);
    const held = `${t.lock}.held`;
    fs.renameSync(renamed, held);
    try { await abort(peer.client).expect(409); }
    finally { fs.renameSync(held, renamed); }
    expect([t.evidence(), peer.router.restoreBlocked(), next.router.restoreBlocked()]).toEqual([state, true, true]);
    await abort(next.client).expect(200);
    for (const instance of [actor, peer, next]) {
      expect([(await instance.client.get(t.url).expect(200)).body.status, instance.router.restoreBlocked()]).toEqual(['aborted', false]);
    }
    expect([stale.status, changed.router.restoreBlocked(), fs.existsSync(renamed)]).toEqual(['interrupted', true, false]);
    expect(stale.targetSnapshots).toBe(references);
    expect(t.evidence()).toEqual([null, null, null, ...before.slice(3)]);
  });

  test('Abort resumes after sync only with verified release evidence', async () => {
    const { t, actor, peer, changed, stale, references, before, abort, renamed, next, state } = await pauseAbort('sync');
    expect(state).toEqual([...before.slice(0, 2), null, ...before.slice(3)]);
    await t.apply(next.client).expect(409);
    expect([t.evidence(), peer.router.restoreBlocked(), next.router.restoreBlocked()]).toEqual([state, true, true]);
    await abort(next.client).expect(200);
    for (const instance of [actor, peer, next]) {
      expect([(await instance.client.get(t.url).expect(200)).body.status, instance.router.restoreBlocked()]).toEqual(['aborted', false]);
    }
    expect([stale.status, changed.router.restoreBlocked(), fs.existsSync(renamed)]).toEqual(['interrupted', true, false]);
    expect(stale.targetSnapshots).toBe(references);
    expect(t.evidence()).toEqual([null, null, null, ...before.slice(3)]);
  });

  test.each(['rename', 'unlink', 'sync'])('clean preflight release resumes after %s before explicit Cancel', async phase => {
    const t = await stage();
    const before = t.evidence();
    const renamed = await pauseRelease(t, phase, () => t.apply(t.origin.client));
    const peer = mount();
    const other = mount();
    other.router.restoreLockState.activeJobId = t.sibling.id;
    expect([peer.router.restoreBlocked(), t.origin.router.restoreBlocked(), t.evidence()]).toEqual([true, true, before]);
    await t.apply(peer.client, { completion_only: true }).expect(409);
    await peer.client.post(`${t.url}/preview`).expect(409);
    expect(t.evidence()).toEqual(before);
    await peer.client.post(`${t.url}/abort`).expect(200);
    expect([peer.router.restoreBlocked(), t.origin.router.restoreBlocked(), fs.existsSync(renamed)]).toEqual([false, false, false]);
    expect(other.router.restoreLockState.activeJobId).toBe(t.sibling.id);
    expect([t.job.status, t.evidence()]).toEqual(['aborted', [null, null, null, ...before.slice(3)]]);
  });

  test('immediate descriptor capture retains the claim when both path stats are unavailable', async () => {
    const t = await stage();
    const { statSync, lstatSync } = fs;
    const unavailable = original => (file, options) => {
      if (file === t.lock && options?.bigint) throw new Error('synthetic lock metadata unavailable');
      return original(file, options);
    };
    const stat = jest.spyOn(fs, 'statSync').mockImplementation(unavailable(statSync));
    const lstat = jest.spyOn(fs, 'lstatSync').mockImplementation(unavailable(lstatSync));
    try { await t.apply(t.origin.client).expect(500); }
    finally { lstat.mockRestore(); stat.mockRestore(); }
    const peer = mount();
    const before = t.evidence();
    fs.renameSync(t.lock, `${t.lock}.saved`);
    fs.copyFileSync(`${t.lock}.saved`, t.lock);
    try { await peer.client.post(`${t.url}/abort`).expect(409); }
    finally { fs.renameSync(`${t.lock}.saved`, t.lock); }
    expect([t.evidence(), t.origin.router.restoreBlocked()]).toEqual([before, true]);
    await peer.client.post(`${t.url}/abort`).expect(200);
    expect([t.job.status, peer.router.restoreBlocked(), t.origin.router.restoreBlocked()]).toEqual(['aborted', false, false]);
    expect(t.evidence()).toEqual([null, null, null, ...before.slice(3)]);
  });

  test('a clean preflight failure publishes its diagnostic to the exact mounted interruption', async () => {
    const t = await stage();
    const before = t.targets();
    const { renameSync } = fs;
    let peer;
    const rename = jest.spyOn(fs, 'renameSync').mockImplementation((from, to) => {
      if (to === t.recordPath && JSON.parse(fs.readFileSync(from)).status === 'applying') {
        peer = mount();
        throw new Error('synthetic initialization failure');
      }
      renameSync(from, to);
    });
    try { await t.apply(t.origin.client).expect(500); } finally { rename.mockRestore(); }
    const record = JSON.parse(fs.readFileSync(t.recordPath));
    expect(record).toMatchObject({ status: 'failed', filesWritten: [], mode: 'overwrite' });
    expect(peer.router.restoreJobs.get(t.id)).toEqual(record);
    expect([peer.router.restoreBlocked(), t.origin.router.restoreBlocked(), fs.existsSync(t.lock)]).toEqual([false, false, false]);
    expect((await peer.client.get(t.url).expect(200)).body.status).toBe('failed');
    await peer.client.post(`${t.url}/abort`).expect(200);
    expect(t.targets()).toEqual(before);
  });

  test('a returned logical claim alone cannot authenticate a later mount', async () => {
    const t = await stage();
    const { statSync, lstatSync, openSync } = fs;
    // Keep the original no-proof control: the exclusive descriptor is now
    // another possible source, so deny its metadata through both vetoes.
    const { fstatSync } = fs;
    let creator;
    const metadata = jest.spyOn(fs, 'fstatSync').mockImplementation((fd, options) => {
      if (fd === creator && options?.bigint) throw new Error('synthetic creator metadata unavailable');
      return fstatSync(fd, options);
    });
    const unavailable = original => (file, options) => {
      if (file === t.lock && options?.bigint) throw new Error('synthetic lock metadata unavailable');
      return original(file, options);
    };
    const stat = jest.spyOn(fs, 'statSync').mockImplementation(unavailable(statSync));
    const lstat = jest.spyOn(fs, 'lstatSync').mockImplementation(unavailable(lstatSync));
    const open = jest.spyOn(fs, 'openSync').mockImplementation((file, flags, ...args) => {
      if (file === t.lock && (flags & fs.constants.O_NONBLOCK)) throw new Error('synthetic descriptor unavailable');
      if (file === t.lock && (flags & fs.constants.O_EXCL)) {
        creator = openSync(file, flags, ...args);
        return creator;
      }
      return openSync(file, flags, ...args);
    });
    let peer;
    try {
      try { await t.apply(t.origin.client).expect(500); }
      finally { open.mockRestore(); lstat.mockRestore(); stat.mockRestore(); }
      const before = t.evidence();
      peer = mount();
      await t.apply(peer.client).expect(409);
      await peer.client.post(`${t.url}/abort`).expect(409);
      await t.origin.client.post(`${t.url}/abort`).expect(409);
      expect([fs.existsSync(t.lock), t.evidence(), peer.router.restoreBlocked()]).toEqual([true, before, true]);
      expect(fstatSync(creator).ino).toBe(statSync(t.lock).ino);
    } finally { metadata.mockRestore(); }
    await peer.client.post(`${t.url}/abort`).expect(200);
    expect([t.job.status, t.origin.router.restoreBlocked(), peer.router.restoreBlocked()]).toEqual(['aborted', false, false]);
  });

  const registerCreationTests = require('./helpers/restore-selective-creation-tests');
  registerCreationTests({ fs, stage, mount, mountedBackup });
});
