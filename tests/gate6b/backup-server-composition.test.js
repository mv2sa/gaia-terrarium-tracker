'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync } = require('child_process');
const request = require('supertest');
const Database = require('better-sqlite3');
const { createPositiveClosureFixture } = require('../helpers/dla-closure-fixture');
const { makeServerFixtureRoot } = require('../helpers/gaia-http-process');
const { contextEpoch } = require('../../lib/occupancy-authority');
const { canonicalizeBaseline } = require('../../lib/legacy-baseline-classifier');
const { createObservationLogStore } = require('../../lib/observation-log-store');

const repositoryRoot = path.resolve(__dirname, '../..');

function makeDirectory(parent, name) {
  const result = path.join(parent, name);
  fs.mkdirSync(result, { recursive: true, mode: 0o700 });
  fs.chmodSync(result, 0o700);
  return result;
}

function makeNotes(notesDir, registry) {
  fs.mkdirSync(path.join(notesDir, 'terra'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(notesDir, 'auth'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path.join(notesDir, 'terrariums.json'), JSON.stringify(registry));
  fs.writeFileSync(path.join(notesDir, 'terra', 'config.json'), JSON.stringify({ temperatureUnit: 'c' }));
  fs.writeFileSync(path.join(notesDir, 'terra', 'enclosure_baseline.json'), JSON.stringify({
    version: 1, name: 'Synthetic Terra', role: 'animal', has_camera: false, has_sensors: true, bioactive: false
  }));
}

function binaryParser(response, callback) {
  const chunks = [];
  response.on('data', chunk => chunks.push(chunk));
  response.on('end', () => callback(null, Buffer.concat(chunks)));
}

function findDlaDb(root) {
  if (!fs.existsSync(root)) return null;
  const pending = [root];
  while (pending.length) {
    const directory = pending.pop();
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const candidate = path.join(directory, entry.name);
      if (entry.isDirectory()) pending.push(candidate);
      else if (entry.name === 'dla.sqlite') return candidate;
    }
  }
  return null;
}

function treeEntries(root) {
  const result = [];
  const pending = [''];
  while (pending.length) {
    const relative = pending.pop();
    const directory = path.join(root, relative);
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      const child = path.join(relative, entry.name);
      result.push(child);
      if (entry.isDirectory()) pending.push(child);
    }
  }
  return result.sort();
}

function authorityEvidence(dbPath) {
  const db = new Database(dbPath, { readonly: true, fileMustExist: true });
  try {
    return {
      events: db.prepare('SELECT rowid, producer_id, generation_id, sequence, payload_hash FROM sensor_events ORDER BY rowid').all(),
      config: db.prepare('SELECT revision_id, payload_hash, payload_json FROM sensor_config_revisions ORDER BY revision_id').all(),
      calibration: db.prepare('SELECT revision_id, payload_hash, payload_json FROM sensor_calibration_revisions ORDER BY revision_id').all(),
      coordinator: db.prepare('SELECT COUNT(*) AS count FROM sensor_writer_coordinator').get().count
    };
  } finally {
    db.close();
  }
}

class RestoreWriteTrace {
  constructor(notesDir, stagingDir, recoveryRoot, jobId, sha256) {
    this.notesDir = notesDir;
    this.stagingDir = stagingDir;
    this.recoveryRoot = recoveryRoot;
    this.recordPath = path.join(stagingDir, `restore-job-${jobId}.json`);
    this.jobId = jobId;
    this.sha256 = sha256;
    this.lockDir = path.join(notesDir, 'terra', 'enclosure_baseline.json.mutation-lock');
    this.events = [];
    this.owner = null;
    this.checkpoints = 0;
    this.published = false;
  }

  observeDirectorySync(fd) {
    try {
      const actual = fs.fstatSync(fd);
      const expected = fs.statSync(this.stagingDir);
      if (!actual.isDirectory() || actual.dev !== expected.dev || actual.ino !== expected.ino) return;
      const job = JSON.parse(fs.readFileSync(this.recordPath, 'utf8'));
      const matches = fs.readdirSync(this.stagingDir).filter(name => /^restore-job-.*\.json$/.test(name))
        .filter(name => {
          try {
            return JSON.parse(fs.readFileSync(path.join(this.stagingDir, name), 'utf8')).id === this.jobId;
          } catch (_) { return false; }
        });
      if (matches.length !== 1 || path.join(this.stagingDir, matches[0]) !== this.recordPath ||
          job.id !== this.jobId || job.sha256 !== this.sha256 || job.dlaPublished !== true ||
          job.dlaCheckpoint?.phase !== 'published' || !/^[a-f0-9]{32}$/.test(job.recoveryId || '') ||
          job.dlaCheckpoint.recoveryId !== job.recoveryId || !/^[a-f0-9]{64}$/.test(job.dlaCheckpoint.dlaRoot || '') ||
          !Number.isFinite(job.dlaCheckpoint.publishedAt) || job.sensorAuthorityResult?.status !== 'dormant' ||
          job.sensorAuthorityResult.recovery_id !== job.recoveryId ||
          job.sensorAuthorityResult.dla_root !== job.dlaCheckpoint.dlaRoot) return;
      const target = path.join(this.recoveryRoot, job.recoveryId);
      const binding = JSON.parse(fs.readFileSync(path.join(target, 'target-binding.json'), 'utf8'));
      if (binding.contract_version !== 'sensor-recovery-target-binding-v1' ||
          binding.recovery_id !== job.recoveryId || binding.job_id !== this.jobId ||
          binding.archive_sha256 !== this.sha256) return;
      const db = new Database(path.join(target, 'dla.sqlite'), { readonly: true, fileMustExist: true });
      try {
        if (db.pragma('quick_check', { simple: true }) !== 'ok' ||
            db.prepare('SELECT COUNT(*) AS count FROM sensor_events').get().count <= 0) return;
      } finally {
        db.close();
      }
      this.checkpoints += 1;
      this.published = true;
    } catch (_) { /* An incomplete checkpoint is not proof of publication. */ }
  }

  classify(operation, from, to, data) {
    let target;
    try {
      target = typeof to === 'number' ? fs.readlinkSync(`/proc/self/fd/${to}`) : to;
      if (typeof target !== 'string') return null;
      target = path.resolve(target);
    } catch (_) { return null; }
    if (!target.startsWith(`${this.notesDir}${path.sep}`)) return null;
    let kind = 'unknown';
    let owner = null;
    if (operation === 'write' && target === path.join(this.lockDir, 'owner.json')) {
      try {
        const candidate = JSON.parse(String(data));
        const created = Date.parse(candidate.createdAt);
        const lease = Date.parse(candidate.leaseUntil);
        if (candidate.pid === process.pid && /^[a-f0-9]{48}$/.test(candidate.token) &&
            Number.isFinite(created) && Number.isFinite(lease) && created <= Date.now() && lease > Date.now()) {
          kind = 'lock';
          owner = candidate;
        }
      } catch (_) { /* Unknown writes are never exempted. */ }
    } else if (operation === 'rename' && typeof from === 'string' && path.resolve(from) === this.lockDir && this.owner) {
      try {
        const live = JSON.parse(fs.readFileSync(path.join(this.lockDir, 'owner.json'), 'utf8'));
        const suffix = target.slice(`${this.lockDir}.releasing-`.length);
        if (target.startsWith(`${this.lockDir}.releasing-`) && live.pid === process.pid &&
            live.token === this.owner.token && live.createdAt === this.owner.createdAt &&
            live.leaseUntil === this.owner.leaseUntil &&
            new RegExp(`^${this.owner.token}-[a-f0-9]{12}$`).test(suffix)) kind = 'lock';
      } catch (_) { /* Unknown renames are never exempted. */ }
    }
    const relative = path.relative(this.notesDir, target);
    if (kind === 'unknown' && (relative === 'terrariums.json' || relative.startsWith('terrariums.json.') ||
        /^terra\/(?:config\.json|enclosure_baseline\.(?:json|txt))(?:\.|$)/.test(relative))) kind = 'domain';
    return { operation, kind, published: this.published, owner };
  }

  record(event) {
    if (!event) return;
    if (event.owner) this.owner = event.owner;
    this.events.push(event);
  }
}

describe('BW07 backup through actual server composition', () => {
  let root;
  let closure;
  let source;
  let sourceNotes;
  let authorityDir;
  let recoveryRoot;
  let sharedEnv;

  beforeAll(async () => {
    root = makeServerFixtureRoot('bw07-server-composition-');
    fs.chmodSync(root, 0o700);
    closure = createPositiveClosureFixture();
    sourceNotes = makeDirectory(root, 'source-notes');
    authorityDir = makeDirectory(root, 'authority');
    recoveryRoot = makeDirectory(root, 'recovery');
    source = path.join(authorityDir, 'sensor-authority.db');
    await closure.v10Db.backup(source);
    fs.chmodSync(source, 0o600);
    makeNotes(sourceNotes, {
      default_terrarium: 'terra',
      terrariums: [{ id: 'terra', name: 'Synthetic Terra', role: 'animal', has_camera: false, has_sensors: true }]
    });
    sharedEnv = {
      TERRARIUM_HELPERS_ONLY: '1',
      LOCAL_AUTH_ENABLED: '0',
      AUTH_V2_ENABLED: '0',
      NOTES_DIR: sourceNotes,
      DEMO_NOTES_DIR: makeDirectory(root, 'demo-notes'),
      TIMELAPSE_DIR: makeDirectory(root, 'timelapse'),
      PUBLIC_DIR: makeDirectory(root, 'public'),
      MEDIA_DIR: makeDirectory(root, 'media'),
      SENSOR_AUTHORITY_DIR: authorityDir,
      SENSOR_AUTHORITY_ENABLED: '1',
      SENSOR_AUTHORITY_RUNTIME_SCHEMA: 'v10',
      SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1',
      SENSOR_RECOVERY_ROOT: recoveryRoot,
      SENSOR_HISTORY_SOURCE: 'pi',
      BACKUP_KEY_MANAGEMENT_ENABLED: '0',
      BACKUP_EXPORT_STAGING_DIR: makeDirectory(root, 'export-staging'),
      BACKUP_RESTORE_STAGING_DIR: makeDirectory(root, 'restore-staging'),
      PORT: '0'
    };
  });

  afterAll(() => {
    try { closure?.v10Db.close(); } catch (_) { /* already closed */ }
    try { closure?.dlaDb.close(); } catch (_) { /* already closed */ }
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  async function withComposedServer(overrides, run, { missingDatabase = false } = {}) {
    const originalEnv = { ...process.env };
    let app;
    let recoveryConfigSpy;
    try {
      const isolatedStaging = {
        BACKUP_EXPORT_STAGING_DIR: fs.mkdtempSync(path.join(root, 'case-export-')),
        BACKUP_RESTORE_STAGING_DIR: fs.mkdtempSync(path.join(root, 'case-restore-'))
      };
      Object.assign(process.env, sharedEnv, isolatedStaging, overrides);
      jest.resetModules();
      if (missingDatabase) jest.doMock('better-sqlite3', () => null);
      const databaseConstructor = require('better-sqlite3');
      const recoveryConfig = require('../../lib/server-wiring/sensor-recovery-config');
      recoveryConfigSpy = jest.spyOn(recoveryConfig, 'createSensorRecoveryConfig');
      app = require('../../server');
      return await run({ app, client: request(app), recoveryConfigSpy, databaseConstructor });
    } finally {
      try { await app?.__runtimeContext?.lifecycle?.shutdown('bw07-test-cleanup'); } catch (_) { /* test cleanup */ }
      jest.restoreAllMocks();
      jest.dontMock('better-sqlite3');
      jest.resetModules();
      process.env = originalEnv;
    }
  }

  async function awaitExport(client, jobId) {
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const result = await client.get(`/api/backup/export/jobs/${jobId}`);
      if (result.body.status === 'ready' || result.body.status === 'failed') return result.body;
      // @hygiene-exempt: fixed-sleep (backup export polling interval)
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Composed backup export did not reach a terminal phase.');
  }

  test('production composition injects Database and runs export, upload, preview, restart, and dormant apply', async () => {
    const before = authorityEvidence(source);
    let exportedArchive;
    await withComposedServer({}, async ({ app, client, recoveryConfigSpy, databaseConstructor }) => {
      const configInput = recoveryConfigSpy.mock.calls[0][0];
      expect(configInput.Database).toBe(databaseConstructor);
      expect(configInput.machineAuthority.service).toBeTruthy();
      expect(configInput.machineAuthority.runtimeSchema).toBe('v10');
      expect(typeof configInput.machineAuthority.snapshotLogicalAuthorityForExport).toBe('function');
      expect(configInput.env.SENSOR_AUTHORITY_ARCHIVE_ENABLED).toBe('1');
      expect(configInput.env.SENSOR_RECOVERY_ROOT).toBe(recoveryRoot);

      const options = await client.get('/api/backup/export/options');
      expect(options.status).toBe(200);
      expect(options.body.categories.find(item => item.id === 'sensor_authority')).toMatchObject({
        available: true, selected_by_default: true
      });

      const queued = await client.post('/api/backup/export/jobs').send({
        format_version: 2, categories: ['core', 'sensor_authority'], terrariums: ['terra']
      });
      expect(queued.status).toBe(202);
      const finished = await awaitExport(client, queued.body.job_id);
      expect(finished.status).toBe('ready');
      const download = await client.get(`/api/backup/export/jobs/${queued.body.job_id}/download`).buffer(true).parse(binaryParser);
      expect(download.status).toBe(200);
      exportedArchive = download.body;
      expect(Buffer.isBuffer(exportedArchive)).toBe(true);
      expect(exportedArchive.length).toBeGreaterThan(0);
      expect(authorityEvidence(source)).toEqual(before);
      expect(app.locals.backupExportJobs.get(queued.body.job_id).sha256).toMatch(/^[a-f0-9]{64}$/);
    });

    const restoreNotes = makeDirectory(root, 'restore-notes');
    makeDirectory(restoreNotes, 'auth');
    fs.writeFileSync(path.join(restoreNotes, 'terrariums.json'), JSON.stringify({ terrariums: [] }));
    const restoreEnv = { ...sharedEnv, NOTES_DIR: restoreNotes };
    let uploadId;
    let uploadSha;
    await withComposedServer(restoreEnv, async ({ client }) => {
      const upload = await client.post('/api/backup/restore/jobs').attach('archive', exportedArchive, 'synthetic-backup.zip');
      expect(upload.status).toBe(201);
      uploadId = upload.body.id;
      uploadSha = upload.body.sha256;
      const preview = await client.post(`/api/backup/restore/jobs/${uploadId}/preview`).send({});
      expect(preview.status).toBe(200);
      expect(preview.body.preview.sensor_authority).toMatchObject({ status: 'dormant' });
      expect(preview.body.preview.sensor_authority.historical_sensor_events_count).toBeGreaterThan(0);
    });

    // A new application composition resumes the durable upload-once job after restart.
    await withComposedServer(restoreEnv, async ({ client }) => {
      const staged = await client.get(`/api/backup/restore/jobs/${uploadId}`);
      expect(staged.status).toBe(200);
      expect(staged.body.sha256).toBe(uploadSha);
      const trace = new RestoreWriteTrace(restoreNotes, restoreEnv.BACKUP_RESTORE_STAGING_DIR, recoveryRoot, uploadId, uploadSha);
      const originalWriteFileSync = fs.writeFileSync;
      const originalRenameSync = fs.renameSync;
      const originalFsyncSync = fs.fsyncSync;
      const fsyncSpy = jest.spyOn(fs, 'fsyncSync').mockImplementation(function (fd) {
        const result = originalFsyncSync.call(this, fd);
        trace.observeDirectorySync(fd);
        return result;
      });
      const writeSpy = jest.spyOn(fs, 'writeFileSync').mockImplementation(function (filePath, ...args) {
        const event = trace.classify('write', null, filePath, args[0]);
        const result = originalWriteFileSync.call(this, filePath, ...args);
        trace.record(event);
        return result;
      });
      const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation(function (from, to) {
        const event = trace.classify('rename', from, to);
        const result = originalRenameSync.call(this, from, to);
        trace.record(event);
        return result;
      });
      let applied;
      try {
        applied = await client.post(`/api/backup/restore/jobs/${uploadId}/apply`).send({ sha256: uploadSha, mode: 'additive' });
      } finally {
        writeSpy.mockRestore();
        renameSpy.mockRestore();
        fsyncSpy.mockRestore();
      }
      expect(applied.status).toBe(200);
      expect(applied.body.sensor_authority).toMatchObject({ status: 'dormant' });
      expect(findDlaDb(recoveryRoot)).toBeTruthy();
      expect(trace.checkpoints).toBeGreaterThan(0);
      expect(trace.events.some(item => item.kind === 'domain' && item.published)).toBe(true);
      expect(trace.events.filter(item => item.kind !== 'lock').every(item => item.published)).toBe(true);
      const registry = JSON.parse(fs.readFileSync(path.join(restoreNotes, 'terrariums.json'), 'utf8'));
      expect(registry.terrariums.map(item => item.id)).toEqual(['terra']);
      expect(authorityEvidence(source)).toEqual(before);
    });
  }, 60000);

  test('typed DLA prepublication abort retains evidence and settles the exact lock on restart', async () => {
    let archive;
    await withComposedServer({}, async ({ client }) => {
      const queued = await client.post('/api/backup/export/jobs').send({
        format_version: 2, categories: ['core', 'sensor_authority'], terrariums: ['terra']
      });
      expect(queued.status).toBe(202);
      expect((await awaitExport(client, queued.body.job_id)).status).toBe('ready');
      const download = await client.get(`/api/backup/export/jobs/${queued.body.job_id}/download`).buffer(true).parse(binaryParser);
      expect(download.status).toBe(200);
      archive = download.body;
    });

    const notes = makeDirectory(root, 'abort-notes');
    const stage = makeDirectory(root, 'abort-restore-staging');
    const exportStage = makeDirectory(root, 'abort-export-staging');
    const recovery = makeDirectory(root, 'abort-recovery');
    const registry = { default_terrarium: 'terra', terrariums: [
      { id: 'terra', name: 'Synthetic Terra', role: 'animal', has_camera: false, has_sensors: true }
    ] };
    makeNotes(notes, registry);
    const registryFile = path.join(notes, 'terrariums.json');
    const baselineFile = path.join(notes, 'terra', 'enclosure_baseline.json');
    const configFile = path.join(notes, 'terra', 'config.json');
    const observationDir = makeDirectory(path.join(notes, 'terra'), 'observations');
    const observationFile = path.join(observationDir, '2025-01-01-observations.jsonl');
    const observation = Buffer.from('{"timestamp":"2025-01-01T12:00:00Z","resident_notes":"synthetic append"}\n');
    fs.writeFileSync(observationFile, observation);
    const registryBefore = fs.readFileSync(registryFile);
    const baselineBefore = fs.readFileSync(baselineFile);
    const configBefore = fs.readFileSync(configFile);
    const restoreEnv = { ...sharedEnv, NOTES_DIR: notes, SENSOR_RECOVERY_ROOT: recovery,
      BACKUP_RESTORE_STAGING_DIR: stage, BACKUP_EXPORT_STAGING_DIR: exportStage };
    let id, sha, recordPath, lockPath, uploadPath, receiptPath, recoverySnapshot;
    await withComposedServer(restoreEnv, async ({ client }) => {
      const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive, 'synthetic-backup.zip');
      expect(upload.status).toBe(201);
      id = upload.body.id; sha = upload.body.sha256;
      recordPath = path.join(stage, `restore-job-${id}.json`);
      uploadPath = path.join(stage, `restore-job-${id}.upload`);
      receiptPath = path.join(stage, `restore-job-${id}.registry-receipt.json`);
      lockPath = path.join(stage, 'restore.lock');
      expect((await client.post(`/api/backup/restore/jobs/${id}/preview`).send({})).status).toBe(200);
      // A genuine generic publication pending after preview must not enroll a new typed job.
      const walPath = `${registryFile}.publication-journal`;
      const wal = Buffer.from(JSON.stringify({ version: 1, registry: registryBefore.toString('base64'), manifests: [] }));
      const previewRecord = fs.readFileSync(recordPath);
      const recoveryBefore = treeEntries(recovery);
      fs.writeFileSync(walPath, wal, { flag: 'wx', mode: 0o600 });
      const refused = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256: sha, mode: 'overwrite' });
      expect(refused.status).toBe(409);
      expect(refused.body.code).toBe('RESTORE_REGISTRY_PROOF_REQUIRED');
      expect(fs.existsSync(lockPath)).toBe(false);
      expect(fs.readFileSync(recordPath)).toEqual(previewRecord);
      expect(JSON.parse(fs.readFileSync(recordPath, 'utf8')).registryRestoreAuth).toBeUndefined();
      expect(treeEntries(recovery)).toEqual(recoveryBefore);
      expect(findDlaDb(recovery)).toBeNull();
      expect(fs.readFileSync(walPath)).toEqual(wal);
      expect(fs.readFileSync(registryFile)).toEqual(registryBefore);
      expect(fs.readFileSync(baselineFile)).toEqual(baselineBefore);
      expect(fs.readFileSync(configFile)).toEqual(configBefore);
      expect(fs.readFileSync(observationFile)).toEqual(observation);
      fs.unlinkSync(walPath);
      const originalRename = fs.renameSync;
      let cut = false, preCutJob;
      const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation(function (from, to) {
        if (!cut && (to === configFile || to === baselineFile)) {
          preCutJob = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
          cut = true;
          throw Object.assign(new Error('synthetic ordinary write interruption'), { code: 'EIO' });
        }
        return originalRename.call(this, from, to);
      });
      let applied;
      try {
        applied = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256: sha, mode: 'overwrite' });
      } finally { renameSpy.mockRestore(); }
      expect(cut).toBe(true);
      expect(preCutJob.dlaCheckpoint?.phase).toBe('published');
      expect(preCutJob.registryRestoreState?.participant).toBeUndefined();
      expect(applied.status).not.toBe(200);
      const job = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
      const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      expect(job).toMatchObject({ id, status: 'interrupted', mode: 'overwrite',
        registryRestoreAuth: { version: 1, lockToken: lock.token, mode: 'overwrite' },
        dlaCheckpoint: { phase: 'published' } });
      expect(job.registryRestoreState.planSha256).toMatch(/^[a-f0-9]{64}$/);
      expect(job.registryRestoreState.participant).toBeUndefined();
      expect(lock.jobId).toBe(id);
      expect(findDlaDb(recovery)).toBeTruthy();
      expect(fs.readFileSync(registryFile)).toEqual(registryBefore);
      expect(fs.readFileSync(baselineFile)).toEqual(baselineBefore);
      expect(fs.readFileSync(configFile)).toEqual(configBefore);
      expect(fs.readFileSync(observationFile)).toEqual(observation);
      expect(fs.existsSync(`${registryFile}.publication-journal`)).toBe(false);
      expect(fs.existsSync(receiptPath)).toBe(false);

      let releaseCut = false;
      const releaseSpy = jest.spyOn(fs, 'renameSync').mockImplementation(function (from, to) {
        if (from === lockPath && typeof to === 'string' && to.startsWith(`${lockPath}.releasing-`)) {
          releaseCut = true;
          throw Object.assign(new Error('synthetic lock release interruption'), { code: 'EIO' });
        }
        return originalRename.call(this, from, to);
      });
      try { await client.post(`/api/backup/restore/jobs/${id}/abort`).send({}); }
      finally { releaseSpy.mockRestore(); }
      expect(releaseCut).toBe(true);
      expect(JSON.parse(fs.readFileSync(recordPath, 'utf8'))).toMatchObject({
        id, status: 'aborted', registryRestoreAbort: { version: 1, cleanupCompleted: true }
      });
      expect(JSON.parse(fs.readFileSync(lockPath, 'utf8'))).toEqual(lock);
      expect(fs.readFileSync(registryFile)).toEqual(registryBefore);
      expect(fs.readFileSync(baselineFile)).toEqual(baselineBefore);
      expect(fs.readFileSync(observationFile)).toEqual(observation);
    });
    const files = dir => treeEntries(dir).filter(item => fs.statSync(path.join(dir, item)).isFile())
      .map(item => [item, fs.readFileSync(path.join(dir, item))]);
    recoverySnapshot = files(recovery);
    const recordBefore = fs.readFileSync(recordPath);
    const uploadBefore = fs.readFileSync(uploadPath);
    await withComposedServer(restoreEnv, async ({ client }) => {
      expect((await client.get(`/api/backup/restore/jobs/${id}`)).status).toBe(200);
      expect(fs.existsSync(lockPath)).toBe(false);
      expect(fs.readFileSync(recordPath)).toEqual(recordBefore);
      expect(fs.readFileSync(uploadPath)).toEqual(uploadBefore);
      expect(fs.readFileSync(registryFile)).toEqual(registryBefore);
      expect(fs.readFileSync(baselineFile)).toEqual(baselineBefore);
      expect(fs.readFileSync(configFile)).toEqual(configBefore);
      expect(fs.readFileSync(observationFile)).toEqual(observation);
      expect(fs.existsSync(`${registryFile}.publication-journal`)).toBe(false);
      expect(fs.existsSync(receiptPath)).toBe(false);
      expect(files(recovery)).toEqual(recoverySnapshot);
    });
  }, 60000);

  test.each([[true, false], [false, false], [true, true], [false, true]])(
    'typed DLA post-checkpoint append survives WAL recovery with cutover=%s and identical log=%s', async (cutover, identical) => {
    const caseRoot = makeDirectory(root, `append-cutover-${cutover}-${identical}`);
    const sourceCase = makeDirectory(caseRoot, 'source-notes');
    const notes = makeDirectory(caseRoot, 'target-notes');
    const stage = makeDirectory(caseRoot, 'restore-staging');
    const exportStage = makeDirectory(caseRoot, 'export-staging');
    const recovery = makeDirectory(caseRoot, 'recovery');
    const registryFor = name => ({ default_terrarium: 'terra', terrariums: [
      { id: 'terra', name, role: 'animal', has_camera: false, has_sensors: true }
    ] });
    const baselineFor = source => {
      if (!cutover) return { version: 1, name: source, role: 'animal', has_camera: false, has_sensors: true, bioactive: false };
      const value = { schema_version: 2, installation_timezone: 'UTC', provenance: { source },
        residents: [], periods: [], primary_resident_id: null };
      value.context_epoch = contextEpoch(value);
      return value;
    };
    makeNotes(sourceCase, registryFor('Restored Terra'));
    makeNotes(notes, registryFor('Old Terra'));
    const sourceBaseline = baselineFor('synthetic-source');
    const oldBaseline = baselineFor('synthetic-target');
    fs.writeFileSync(path.join(sourceCase, 'terra', 'enclosure_baseline.json'), JSON.stringify(sourceBaseline));
    const baselineFile = path.join(notes, 'terra', 'enclosure_baseline.json');
    fs.writeFileSync(baselineFile, JSON.stringify(oldBaseline));
    const relativeLog = 'notes/terra/observations/2025-01-01-observations.jsonl';
    const sourceLogDir = makeDirectory(path.join(sourceCase, 'terra'), 'observations');
    const observation = Buffer.from('{"image":"/frames/synthetic.jpg","resident_sighted":true,"resident_confirmed":true}');
    fs.writeFileSync(path.join(sourceLogDir, path.basename(relativeLog)), observation);
    const logDir = makeDirectory(path.join(notes, 'terra'), 'observations');
    const logFile = path.join(logDir, path.basename(relativeLog));
    if (identical) fs.writeFileSync(logFile, observation);
    const registryFile = path.join(notes, 'terrariums.json');
    const walPath = `${registryFile}.publication-journal`;
    const innerLock = `${registryFile}.mutation-lock`;
    const oldRegistry = fs.readFileSync(registryFile);
    const restoreEnv = { ...sharedEnv, NOTES_DIR: notes, SENSOR_RECOVERY_ROOT: recovery,
      BACKUP_RESTORE_STAGING_DIR: stage, BACKUP_EXPORT_STAGING_DIR: exportStage, EVERGREEN_CUTOVER: cutover ? '1' : '0' };
    let archive;
    await withComposedServer({ ...restoreEnv, NOTES_DIR: sourceCase }, async ({ client }) => {
      const queued = await client.post('/api/backup/export/jobs').send({
        format_version: 2, categories: ['core', 'observations', 'sensor_authority'], terrariums: ['terra']
      });
      expect(queued.status).toBe(202);
      expect((await awaitExport(client, queued.body.job_id)).status).toBe('ready');
      const download = await client.get(`/api/backup/export/jobs/${queued.body.job_id}/download`).buffer(true).parse(binaryParser);
      expect(download.status).toBe(200);
      archive = download.body;
    });
    const control = makeDirectory(caseRoot, 'uninterrupted');
    makeNotes(control, registryFor('Old Terra'));
    fs.writeFileSync(path.join(control, 'terra', 'enclosure_baseline.json'), JSON.stringify(oldBaseline));
    const controlLog = makeDirectory(path.join(control, 'terra'), 'observations');
    if (identical) fs.writeFileSync(path.join(controlLog, path.basename(relativeLog)), observation);
    const audit = await withComposedServer({ NOTES_DIR: control, EVERGREEN_CUTOVER: restoreEnv.EVERGREEN_CUTOVER,
      SENSOR_RECOVERY_ROOT: makeDirectory(caseRoot, 'control-recovery') }, async ({ client }) => {
      const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive, 'control.zip');
      const url = `/api/backup/restore/jobs/${upload.body.id}`;
      expect((await client.post(`${url}/preview`).send({})).status).toBe(200);
      const result = await client.post(`${url}/apply`).send({ sha256: upload.body.sha256, mode: 'overwrite' });
      expect(result.status).toBe(200);
      return result.body.restore_audit;
    });
    expect(audit.observation_count).toBe(identical ? 0 : 1);
    let id, sha, recordPath, lockPath, lockAtCut, wal, baselineAtCut, recoveryId, dbEvidence;
    await withComposedServer(restoreEnv, async ({ client }) => {
      const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive, 'synthetic-backup.zip');
      expect(upload.status).toBe(201);
      id = upload.body.id; sha = upload.body.sha256;
      recordPath = path.join(stage, `restore-job-${id}.json`);
      lockPath = path.join(stage, 'restore.lock');
      expect((await client.post(`/api/backup/restore/jobs/${id}/preview`).send({})).status).toBe(200);
      const originalRename = fs.renameSync;
      let cut = false;
      const spy = jest.spyOn(fs, 'renameSync').mockImplementation(function (from, to) {
        if (!cut && to === registryFile && fs.existsSync(walPath)) {
          const pending = JSON.parse(fs.readFileSync(walPath, 'utf8'));
          if (pending.version === 2) {
            cut = true;
            throw Object.assign(new Error('synthetic registry commit interruption'), { code: 'EIO' });
          }
        }
        return originalRename.call(this, from, to);
      });
      let result;
      try { result = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256: sha, mode: 'overwrite' }); }
      finally { spy.mockRestore(); }
      expect(cut).toBe(true);
      expect(result.status).not.toBe(200);
      const job = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
      const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      lockAtCut = fs.readFileSync(lockPath);
      wal = fs.readFileSync(walPath);
      const pending = JSON.parse(wal);
      expect(pending).toEqual({ version: 2, registry: expect.any(String), restoreParticipant: job.registryRestoreState.participant });
      expect(pending.restoreParticipant).toMatchObject({ jobId: id, archiveSha256: sha, mode: 'overwrite', lockToken: lock.token });
      expect(pending.restoreParticipant.preimageSha256).toBe(crypto.createHash('sha256').update(oldRegistry).digest('hex'));
      expect(pending.restoreParticipant.targetSha256).toBe(crypto.createHash('sha256').update(Buffer.from(pending.registry, 'base64')).digest('hex'));
      expect(JSON.parse(Buffer.from(pending.registry, 'base64'))).toEqual(registryFor('Restored Terra'));
      expect(fs.readFileSync(registryFile)).toEqual(oldRegistry);
      expect(job).toMatchObject({ status: 'interrupted', dlaCheckpoint: { phase: 'published' },
        sensorAuthorityResult: { status: 'dormant' }, restoredEpochs: cutover ? { terra: sourceBaseline.context_epoch } : {} });
      expect(Object.hasOwn(job, 'migrationInstant')).toBe(cutover);
      expect(job.filesWritten).toEqual(expect.arrayContaining([relativeLog, 'notes/terra/enclosure_baseline.json']));
      expect(job.registryRestoreWritePaths).toEqual(expect.arrayContaining([relativeLog, 'notes/terra/enclosure_baseline.json']));
      baselineAtCut = fs.readFileSync(baselineFile);
      expect(JSON.parse(baselineAtCut)).toEqual(sourceBaseline);
      expect(baselineAtCut).not.toEqual(Buffer.from(JSON.stringify(oldBaseline)));
      expect(fs.readFileSync(logFile)).toEqual(observation);
      recoveryId = job.recoveryId;
      const dbPath = path.join(recovery, recoveryId, 'dla.sqlite');
      expect(findDlaDb(recovery)).toBe(dbPath);
      const db = new Database(dbPath, { readonly: true, fileMustExist: true });
      try {
        expect(db.pragma('quick_check', { simple: true })).toBe('ok');
        dbEvidence = db.prepare('SELECT rowid, producer_id, generation_id, sequence, payload_hash FROM sensor_events ORDER BY rowid').all();
        expect(dbEvidence.length).toBeGreaterThan(0);
      } finally { db.close(); }
    });
    const appendedEntry = { timestamp: '2025-01-01T12:00:00Z', resident_notes: 'synthetic append' };
    const suffix = Buffer.from(`\n${JSON.stringify(appendedEntry)}\n`);
    await createObservationLogStore({ fs }).appendObservationEntry(logDir, path.basename(relativeLog), appendedEntry);
    expect(fs.readFileSync(logFile)).toEqual(Buffer.concat([observation, suffix]));
    expect(fs.existsSync(innerLock)).toBe(false);
    const child = spawnSync(process.execPath, ['-e', `const fs=require('fs');const s=fs.readFileSync('/proc/self/stat','utf8');process.stdout.write(JSON.stringify({pid:process.pid,start_ticks:s.slice(s.lastIndexOf(')')+2).trim().split(/\\s+/)[19]}));`], { encoding: 'utf8' });
    expect(child.status).toBe(0);
    const owner = JSON.parse(child.stdout);
    expect(fs.existsSync(`/proc/${owner.pid}`)).toBe(false);
    fs.mkdirSync(innerLock);
    fs.writeFileSync(path.join(innerLock, 'owner.json'), JSON.stringify({ ...owner, token: 'synthetic-dead-owner', leaseUntil: '2099-01-01T00:00:00.000Z' }));
    await withComposedServer(restoreEnv, async ({ client }) => {
      expect(fs.readFileSync(walPath)).toEqual(wal);
      expect(fs.readFileSync(lockPath)).toEqual(lockAtCut);
      expect(fs.readFileSync(baselineFile)).toEqual(baselineAtCut);
      expect(fs.readFileSync(logFile)).toEqual(Buffer.concat([observation, suffix]));
      expect(Object.hasOwn(JSON.parse(fs.readFileSync(recordPath, 'utf8')), 'migrationInstant')).toBe(cutover);
      const recordBeforeStatus = fs.readFileSync(recordPath);
      const innerOwnerBeforeStatus = fs.readFileSync(path.join(innerLock, 'owner.json'));
      const dlaBeforeStatus = fs.readFileSync(path.join(recovery, recoveryId, 'dla.sqlite'));
      const status = await client.get(`/api/backup/restore/jobs/${id}`);
      expect(status.status).toBe(200);
      expect(status.body).toMatchObject({ id, sha256: sha, status: 'interrupted', recovery_required: true,
        recovery_guidance: 'review_to_resume' });
      expect(fs.readFileSync(recordPath)).toEqual(recordBeforeStatus);
      expect(fs.readFileSync(lockPath)).toEqual(lockAtCut);
      expect(fs.readFileSync(walPath)).toEqual(wal);
      expect(fs.readFileSync(registryFile)).toEqual(oldRegistry);
      expect(fs.readFileSync(path.join(innerLock, 'owner.json'))).toEqual(innerOwnerBeforeStatus);
      expect(fs.readFileSync(path.join(recovery, recoveryId, 'dla.sqlite'))).toEqual(dlaBeforeStatus);
      expect(fs.readFileSync(baselineFile)).toEqual(baselineAtCut);
      expect(fs.readFileSync(logFile)).toEqual(Buffer.concat([observation, suffix]));
      const originalRename = fs.renameSync;
      const originalWrite = fs.writeFileSync;
      const ordinaryRenames = [];
      const spy = jest.spyOn(fs, 'renameSync').mockImplementation(function (from, to) {
        if (to === logFile || to === baselineFile) ordinaryRenames.push(to);
        return originalRename.call(this, from, to);
      });
      const writeSpy = jest.spyOn(fs, 'writeFileSync').mockImplementation(function (file, ...args) {
        if (file === logFile || file === baselineFile) ordinaryRenames.push(file);
        return originalWrite.call(this, file, ...args);
      });
      let result;
      try { result = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256: sha, mode: 'overwrite' }); }
      finally { spy.mockRestore(); writeSpy.mockRestore(); }
      expect(result.status).toBe(200);
      expect(result.body.sensor_authority).toMatchObject({ status: 'dormant', recovery_id: recoveryId });
      expect(result.body.restore_audit).toEqual(audit);
      expect(ordinaryRenames).toEqual([]);
      expect(fs.existsSync(lockPath)).toBe(false);
      expect(fs.existsSync(innerLock)).toBe(false);
      expect(fs.existsSync(walPath)).toBe(false);
      const receipt = JSON.parse(fs.readFileSync(path.join(stage, `restore-job-${id}.registry-receipt.json`), 'utf8'));
      expect(receipt).toEqual(JSON.parse(wal).restoreParticipant);
      expect(fs.readFileSync(registryFile)).toEqual(Buffer.from(JSON.parse(wal).registry, 'base64'));
      expect(fs.readFileSync(baselineFile)).toEqual(baselineAtCut);
      expect(fs.readFileSync(logFile)).toEqual(Buffer.concat([observation, suffix]));
      expect(Object.hasOwn(JSON.parse(fs.readFileSync(recordPath, 'utf8')), 'migrationInstant')).toBe(cutover);
      const db = new Database(path.join(recovery, recoveryId, 'dla.sqlite'), { readonly: true, fileMustExist: true });
      try {
        expect(db.pragma('quick_check', { simple: true })).toBe('ok');
        expect(db.prepare('SELECT rowid, producer_id, generation_id, sequence, payload_hash FROM sensor_events ORDER BY rowid').all()).toEqual(dbEvidence);
      } finally { db.close(); }
    });
  }, 60000);

  test('typed DLA prepublication observation conflict with identical baseline aborts only its unpublished journal', async () => {
    const caseRoot = makeDirectory(root, 'identical-baseline-conflict');
    const sourceCase = makeDirectory(caseRoot, 'source');
    const notes = makeDirectory(caseRoot, 'target');
    const stage = makeDirectory(caseRoot, 'stage');
    const exportStage = makeDirectory(caseRoot, 'export');
    const recovery = makeDirectory(caseRoot, 'recovery');
    const registryFor = name => ({ default_terrarium: 'terra', terrariums: [
      { id: 'terra', name, role: 'animal', has_camera: false, has_sensors: true }
    ] });
    makeNotes(sourceCase, registryFor('Restored Terra'));
    makeNotes(notes, registryFor('Old Terra'));
    const authority = { schema_version: 2, installation_timezone: 'UTC', provenance: { source: 'synthetic' },
      residents: [], periods: [], primary_resident_id: null };
    authority.context_epoch = contextEpoch(authority);
    const baseline = Buffer.from(JSON.stringify(canonicalizeBaseline(authority, {
      installationTimezone: 'UTC', migrationInstant: '2025-01-01T00:00:00.000Z'
    }), null, 2));
    const baselineFile = path.join(notes, 'terra', 'enclosure_baseline.json');
    fs.writeFileSync(path.join(sourceCase, 'terra', 'enclosure_baseline.json'), baseline);
    fs.writeFileSync(baselineFile, baseline);
    const filename = '2025-01-01-observations.jsonl';
    const sourceLog = makeDirectory(path.join(sourceCase, 'terra'), 'observations');
    const targetLog = makeDirectory(path.join(notes, 'terra'), 'observations');
    const logFile = path.join(targetLog, filename);
    // Both copies must match through preflight. Only the append injected at
    // repair-intent publication should cause the observation conflict.
    const initialLog = Buffer.from('{"timestamp":"2025-01-01T10:00:00Z","resident_notes":"original","image":"/frames/source.jpg","resident_sighted":true,"resident_confirmed":true}\n');
    fs.writeFileSync(path.join(sourceLog, filename), initialLog);
    const append = Buffer.from('{"timestamp":"2025-01-01T11:00:00Z","resident_notes":"concurrent append"}\n');
    fs.writeFileSync(logFile, initialLog);
    const registryFile = path.join(notes, 'terrariums.json');
    const registryBefore = fs.readFileSync(registryFile);
    const journal = path.join(`${baselineFile}.restore-repair-journals`, 'terra.json');
    const env = { ...sharedEnv, NOTES_DIR: notes, SENSOR_RECOVERY_ROOT: recovery,
      BACKUP_RESTORE_STAGING_DIR: stage, BACKUP_EXPORT_STAGING_DIR: exportStage, EVERGREEN_CUTOVER: '1' };
    let archive;
    await withComposedServer({ ...env, NOTES_DIR: sourceCase }, async ({ client }) => {
      const queued = await client.post('/api/backup/export/jobs').send({
        format_version: 2, categories: ['core', 'observations', 'sensor_authority'], terrariums: ['terra']
      });
      expect(queued.status).toBe(202);
      expect((await awaitExport(client, queued.body.job_id)).status).toBe('ready');
      const download = await client.get(`/api/backup/export/jobs/${queued.body.job_id}/download`).buffer(true).parse(binaryParser);
      expect(download.status).toBe(200);
      archive = download.body;
    });
    await withComposedServer(env, async ({ client }) => {
      const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive, 'synthetic-backup.zip');
      expect(upload.status).toBe(201);
      const { id, sha256 } = upload.body;
      const preview = await client.post(`/api/backup/restore/jobs/${id}/preview`).send({});
      expect(preview.status).toBe(200);
      const logPath = `notes/terra/observations/${filename}`;
      expect(preview.body.preview.files).toContainEqual(expect.objectContaining({ path: logPath, ledger: 'identical' }));
      const recordPath = path.join(stage, `restore-job-${id}.json`);
      const lockPath = path.join(stage, 'restore.lock');
      const receiptPath = path.join(stage, `restore-job-${id}.registry-receipt.json`);
      const walPath = `${registryFile}.publication-journal`;
      const originalRename = fs.renameSync;
      let intent, baselineReplacements = 0;
      const spy = jest.spyOn(fs, 'renameSync').mockImplementation(function (from, to) {
        if (to === baselineFile) baselineReplacements += 1;
        const result = originalRename.call(this, from, to);
        if (to === journal && !intent) {
          intent = JSON.parse(fs.readFileSync(journal, 'utf8'));
          fs.appendFileSync(logFile, append);
        }
        return result;
      });
      let result;
      try { result = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'overwrite' }); }
      finally { spy.mockRestore(); }
      const hash = crypto.createHash('sha256').update(baseline).digest('hex');
      expect(intent).toMatchObject({ version: 3, terrarium_id: 'terra', publication_completed: false,
        expected_authority: { exists: true, hash }, target_authority: { hash } });
      expect(Buffer.from(intent.target_authority.bytes, 'base64')).toEqual(baseline);
      expect(result.status).toBe(409);
      expect(result.body).toMatchObject({ code: 'RESTORE_CONFLICT', file_conflicts: [logPath] });
      expect(baselineReplacements).toBe(0);
      const job = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
      expect(job).toMatchObject({ status: 'interrupted', reapprovalRequired: true,
        dlaCheckpoint: { phase: 'published' }, sensorAuthorityResult: { status: 'dormant' } });
      expect(job.registryRestoreState.participant).toBeUndefined();
      expect(fs.existsSync(walPath)).toBe(false);
      expect(fs.existsSync(receiptPath)).toBe(false);
      expect(fs.readFileSync(baselineFile)).toEqual(baseline);
      expect(fs.readFileSync(logFile)).toEqual(Buffer.concat([initialLog, append]));
      expect(fs.readFileSync(registryFile)).toEqual(registryBefore);
      const lock = JSON.parse(fs.readFileSync(lockPath, 'utf8'));
      expect(lock).toMatchObject({ jobId: id, token: job.registryRestoreAuth.lockToken });
      const recoveryFiles = treeEntries(recovery).filter(item => fs.statSync(path.join(recovery, item)).isFile())
        .map(item => [item, fs.readFileSync(path.join(recovery, item))]);
      const dbPath = findDlaDb(recovery);
      expect(dbPath).toBeTruthy();
      const db = new Database(dbPath, { readonly: true, fileMustExist: true });
      try {
        expect(db.pragma('quick_check', { simple: true })).toBe('ok');
        expect(db.prepare('SELECT COUNT(*) AS count FROM sensor_events').get().count).toBeGreaterThan(0);
      } finally { db.close(); }
      const aborted = await client.post(`/api/backup/restore/jobs/${id}/abort`).send({});
      expect(aborted.status).toBe(200);
      expect(aborted.body).toMatchObject({ id, status: 'aborted' });
      expect(fs.existsSync(journal)).toBe(false);
      expect(fs.existsSync(lockPath)).toBe(false);
      expect(fs.existsSync(walPath)).toBe(false);
      expect(fs.existsSync(receiptPath)).toBe(false);
      expect(fs.readFileSync(registryFile)).toEqual(registryBefore);
      expect(fs.readFileSync(baselineFile)).toEqual(baseline);
      expect(fs.readFileSync(logFile)).toEqual(Buffer.concat([initialLog, append]));
      expect(treeEntries(recovery).filter(item => fs.statSync(path.join(recovery, item)).isFile())
        .map(item => [item, fs.readFileSync(path.join(recovery, item))])).toEqual(recoveryFiles);
    });
  }, 60000);

  test('typed DLA additive conflict identifies the retained job and requires recovery before another restore', async () => {
    const caseRoot = makeDirectory(root, 'additive-conflict-recovery');
    const notes = makeDirectory(caseRoot, 'notes');
    const stage = makeDirectory(caseRoot, 'stage');
    const exportStage = makeDirectory(caseRoot, 'export');
    const recovery = makeDirectory(caseRoot, 'recovery');
    const registry = { default_terrarium: 'terra', terrariums: [
      { id: 'terra', name: 'Existing synthetic enclosure', role: 'animal', has_camera: false, has_sensors: true }
    ] };
    makeNotes(notes, registry);
    const registryFile = path.join(notes, 'terrariums.json');
    const baselineFile = path.join(notes, 'terra', 'enclosure_baseline.json');
    const configFile = path.join(notes, 'terra', 'config.json');
    const before = [registryFile, baselineFile, configFile].map(file => fs.readFileSync(file));
    const env = { ...sharedEnv, NOTES_DIR: notes, SENSOR_RECOVERY_ROOT: recovery,
      BACKUP_RESTORE_STAGING_DIR: stage, BACKUP_EXPORT_STAGING_DIR: exportStage };
    let archive;
    await withComposedServer({}, async ({ client }) => {
      const queued = await client.post('/api/backup/export/jobs').send({
        format_version: 2, categories: ['core', 'sensor_authority'], terrariums: ['terra']
      });
      expect(queued.status).toBe(202);
      expect((await awaitExport(client, queued.body.job_id)).status).toBe('ready');
      const download = await client.get(`/api/backup/export/jobs/${queued.body.job_id}/download`).buffer(true).parse(binaryParser);
      expect(download.status).toBe(200);
      archive = download.body;
    });
    let id, sha256, lockPath, recordPath, lockBytes, recordBytes, lock;
    await withComposedServer(env, async ({ client }) => {
      const first = await client.post('/api/backup/restore/jobs').attach('archive', archive, 'synthetic-backup.zip');
      expect(first.status).toBe(201);
      ({ id, sha256 } = first.body);
      expect((await client.post(`/api/backup/restore/jobs/${id}/preview`).send({})).status).toBe(200);
      const conflict = await client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256, mode: 'additive' });
      expect(conflict.status).toBe(409);
      expect(conflict.body).toMatchObject({ code: 'RESTORE_CONFLICT', job_id: id, recovery_required: true });
      expect(conflict.body.error).toMatch(/abort this job before starting another restore/i);
      expect(JSON.stringify(conflict.body)).toMatch(/before.*(?:another|new)/i);
      lockPath = path.join(stage, 'restore.lock');
      recordPath = path.join(stage, `restore-job-${id}.json`);
      lockBytes = fs.readFileSync(lockPath);
      lock = JSON.parse(lockBytes);
      const status = await client.get(`/api/backup/restore/jobs/${id}`);
      expect(status.status).toBe(200);
      expect(status.body).toMatchObject({ id, sha256, status: 'interrupted', mode: 'additive',
        restore_scope: 'selective', recovery_required: true, recovery_guidance: 'cancel_additive_conflict',
        error: { code: 'RESTORE_CONFLICT', message: expect.any(String) } });
      expect(fs.readFileSync(lockPath)).toEqual(lockBytes);
      const job = JSON.parse(fs.readFileSync(recordPath, 'utf8'));
      expect(lock).toMatchObject({ jobId: id, token: expect.stringMatching(/^[a-f0-9]{48}$/) });
      expect(job).toMatchObject({ id, status: 'interrupted', mode: 'additive',
        registryRestoreAuth: { version: 1, lockToken: lock.token, mode: 'additive' }, filesWritten: [] });
      expect(job.registryRestoreState).toBeUndefined();
      expect(findDlaDb(recovery)).toBeNull();
      expect(treeEntries(recovery)).toEqual([]);
      expect([registryFile, baselineFile, configFile].map(file => fs.readFileSync(file))).toEqual(before);
      expect(fs.existsSync(`${registryFile}.publication-journal`)).toBe(false);
      expect(fs.existsSync(path.join(stage, `restore-job-${id}.registry-receipt.json`))).toBe(false);
      recordBytes = fs.readFileSync(recordPath);
    });
    await withComposedServer(env, async ({ client }) => {
      const status = await client.get(`/api/backup/restore/jobs/${id}`);
      expect(status.status).toBe(200);
      expect(status.body).toMatchObject({ id, sha256, status: 'interrupted', mode: 'additive',
        restore_scope: 'selective', recovery_required: true, recovery_guidance: 'cancel_additive_conflict',
        error: { code: 'RESTORE_CONFLICT', message: expect.any(String) } });
      expect(JSON.stringify(status.body)).not.toContain(lock.token);
      expect(fs.readFileSync(lockPath)).toEqual(lockBytes);
      expect(fs.readFileSync(recordPath)).toEqual(recordBytes);
      expect(fs.existsSync(`${registryFile}.publication-journal`)).toBe(false);
      expect(fs.existsSync(path.join(stage, `restore-job-${id}.registry-receipt.json`))).toBe(false);
      expect(findDlaDb(recovery)).toBeNull();
      expect(treeEntries(recovery)).toEqual([]);
      expect([registryFile, baselineFile, configFile].map(file => fs.readFileSync(file))).toEqual(before);
      const repeated = await client.get(`/api/backup/restore/jobs/${id}`);
      expect(repeated.status).toBe(200);
      expect(repeated.body).toEqual(status.body);
      const rereviewed = await client.post(`/api/backup/restore/jobs/${id}/preview`).send({});
      expect(rereviewed.body).toMatchObject({ status: 'interrupted', recovery_guidance: 'cancel_additive_conflict' });
      expect(fs.readFileSync(lockPath)).toEqual(lockBytes);
      expect(fs.readFileSync(recordPath)).toEqual(recordBytes);
      const uploadPath = path.join(stage, `restore-job-${id}.upload`);
      for (const missingPath of [lockPath, uploadPath]) {
        const heldPath = `${missingPath}.synthetic-held`;
        fs.renameSync(missingPath, heldPath);
        try {
          const unverified = await client.get(`/api/backup/restore/jobs/${id}`);
          expect(unverified.status).toBe(200);
          expect(unverified.body).toMatchObject({ id, sha256, recovery_guidance: 'verify_evidence',
            error: { code: 'RESTORE_JOB_RECOVERY_PROOF_REQUIRED', message: expect.any(String) } });
          expect(JSON.stringify(unverified.body)).not.toContain(lock.token);
          expect(fs.existsSync(missingPath)).toBe(false);
          expect(fs.readFileSync(recordPath)).toEqual(recordBytes);
          expect(fs.existsSync(`${registryFile}.publication-journal`)).toBe(false);
          expect(fs.existsSync(path.join(stage, `restore-job-${id}.registry-receipt.json`))).toBe(false);
          expect(treeEntries(recovery)).toEqual([]);
          expect([registryFile, baselineFile, configFile].map(file => fs.readFileSync(file))).toEqual(before);
        } finally { fs.renameSync(heldPath, missingPath); }
      }
      const mismatchedLock = Buffer.from(JSON.stringify({ ...lock, token: lock.token === 'a'.repeat(48) ? 'b'.repeat(48) : 'a'.repeat(48) }));
      fs.writeFileSync(lockPath, mismatchedLock);
      try {
        const preview = await client.post(`/api/backup/restore/jobs/${id}/preview`).send({});
        expect(preview.body).toMatchObject({ status: 'interrupted', recovery_guidance: 'verify_evidence' });
        const unverified = await client.get(`/api/backup/restore/jobs/${id}`);
        expect(unverified.status).toBe(200);
        expect(unverified.body).toMatchObject({ id, sha256, recovery_guidance: 'verify_evidence',
          error: { code: 'RESTORE_JOB_RECOVERY_PROOF_REQUIRED', message: expect.any(String) } });
        expect(JSON.stringify(unverified.body)).not.toContain(lock.token);
        expect(fs.readFileSync(lockPath)).toEqual(mismatchedLock);
        expect(fs.readFileSync(recordPath)).toEqual(recordBytes);
        expect(treeEntries(recovery)).toEqual([]);
        expect([registryFile, baselineFile, configFile].map(file => fs.readFileSync(file))).toEqual(before);
      } finally { fs.writeFileSync(lockPath, lockBytes); }
      const verifiedAgain = await client.get(`/api/backup/restore/jobs/${id}`);
      expect(verifiedAgain.status).toBe(200);
      expect(verifiedAgain.body).toEqual(status.body);
      expect(fs.readFileSync(lockPath)).toEqual(lockBytes);
      expect(fs.readFileSync(recordPath)).toEqual(recordBytes);
      const second = await client.post('/api/backup/restore/jobs').attach('archive', archive, 'second-synthetic-backup.zip');
      expect(second.status).toBe(201);
      expect(second.body.id).not.toBe(id);
      expect((await client.post(`/api/backup/restore/jobs/${second.body.id}/preview`).send({})).status).toBe(200);
      const blocked = await client.post(`/api/backup/restore/jobs/${second.body.id}/apply`)
        .send({ sha256: second.body.sha256, mode: 'overwrite' });
      expect(blocked.status).toBe(409);
      expect(fs.readFileSync(lockPath)).toEqual(lockBytes);
      expect(JSON.parse(fs.readFileSync(recordPath, 'utf8')).registryRestoreAuth.lockToken).toBe(lock.token);
      expect(JSON.parse(fs.readFileSync(path.join(stage, `restore-job-${second.body.id}.json`), 'utf8')).registryRestoreAuth).toBeUndefined();
      expect(findDlaDb(recovery)).toBeNull();
      expect(fs.readFileSync(recordPath)).toEqual(recordBytes);
      expect(treeEntries(recovery)).toEqual([]);
      expect([registryFile, baselineFile, configFile].map(file => fs.readFileSync(file))).toEqual(before);
      expect(fs.existsSync(`${registryFile}.publication-journal`)).toBe(false);
      expect(fs.existsSync(path.join(stage, `restore-job-${id}.registry-receipt.json`))).toBe(false);
      const aborted = await client.post(`/api/backup/restore/jobs/${id}/abort`).send({});
      expect(aborted.status).toBe(200);
      expect(aborted.body).toMatchObject({ id, status: 'aborted' });
      expect(fs.existsSync(lockPath)).toBe(false);
      expect([registryFile, baselineFile, configFile].map(file => fs.readFileSync(file))).toEqual(before);
      expect(treeEntries(recovery)).toEqual([]);
      const next = await client.post(`/api/backup/restore/jobs/${second.body.id}/apply`)
        .send({ sha256: second.body.sha256, mode: 'overwrite' });
      expect(next.status).toBe(200);
      expect(next.body.sensor_authority).toMatchObject({ status: 'dormant' });
      expect(findDlaDb(recovery)).toBeTruthy();
      expect(fs.existsSync(lockPath)).toBe(false);
    });
  }, 60000);

  test('default-off configuration keeps the category unavailable and rejects before recovery writes', async () => {
    const rootEntries = fs.readdirSync(recoveryRoot);
    await withComposedServer({ SENSOR_AUTHORITY_ARCHIVE_ENABLED: '0' }, async ({ client }) => {
      const options = await client.get('/api/backup/export/options');
      expect(options.body.categories.find(item => item.id === 'sensor_authority')).toMatchObject({
        available: false, selected_by_default: false
      });
      const refused = await client.post('/api/backup/export/jobs').send({
        format_version: 2, categories: ['core', 'sensor_authority'], terrariums: ['terra']
      });
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('BACKUP_SELECTION_UNAVAILABLE_CATEGORY');
    });
    expect(fs.readdirSync(recoveryRoot)).toEqual(rootEntries);
  });

  test('configured flag without recovery root remains unavailable through server composition', async () => {
    await withComposedServer({ SENSOR_RECOVERY_ROOT: '' }, async ({ client }) => {
      const options = await client.get('/api/backup/export/options');
      expect(options.body.categories.find(item => item.id === 'sensor_authority').available).toBe(false);
      const refused = await client.post('/api/backup/export/jobs').send({
        format_version: 2, categories: ['core', 'sensor_authority'], terrariums: ['terra']
      });
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('BACKUP_SELECTION_UNAVAILABLE_CATEGORY');
    });
  });

  test('missing SQLite constructor cannot assemble the trusted restore port', async () => {
    const before = treeEntries(recoveryRoot);
    await withComposedServer({
      SENSOR_AUTHORITY_ENABLED: '0', SENSOR_AUTHORITY_ARCHIVE_ENABLED: '1'
    }, async ({ client, recoveryConfigSpy }) => {
      expect(recoveryConfigSpy.mock.calls[0][0].Database).toBeNull();
      const options = await client.get('/api/backup/export/options');
      expect(options.body.categories.find(item => item.id === 'sensor_authority').available).toBe(false);
      const refused = await client.post('/api/backup/export/jobs').send({
        format_version: 2, categories: ['core', 'sensor_authority'], terrariums: ['terra']
      });
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('BACKUP_SELECTION_UNAVAILABLE_CATEGORY');
    }, { missingDatabase: true });
    expect(treeEntries(recoveryRoot)).toEqual(before);
  });

  test('archive flag does not advertise recovery when the configured V10 source is disabled', async () => {
    const before = treeEntries(recoveryRoot);
    await withComposedServer({ SENSOR_AUTHORITY_ENABLED: '0' }, async ({ client }) => {
      const options = await client.get('/api/backup/export/options');
      expect(options.body.categories.find(item => item.id === 'sensor_authority').available).toBe(false);
      const refused = await client.post('/api/backup/export/jobs').send({
        format_version: 2, categories: ['core', 'sensor_authority'], terrariums: ['terra']
      });
      expect(refused.status).toBe(400);
      expect(refused.body.code).toBe('BACKUP_SELECTION_UNAVAILABLE_CATEGORY');
    });
    expect(treeEntries(recoveryRoot)).toEqual(before);
  });
});
