'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const request = require('supertest');
const Database = require('better-sqlite3');
const { createPositiveClosureFixture } = require('../helpers/dla-closure-fixture');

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

describe('BW07 backup through actual server composition', () => {
  let root;
  let closure;
  let source;
  let sourceNotes;
  let authorityDir;
  let recoveryRoot;
  let sharedEnv;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'bw07-server-composition-'));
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
      Object.assign(process.env, sharedEnv, overrides);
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
      const notesWrites = [];
      const originalWriteFileSync = fs.writeFileSync;
      const originalRenameSync = fs.renameSync;
      const writeSpy = jest.spyOn(fs, 'writeFileSync').mockImplementation(function (filePath, ...args) {
        if (path.resolve(String(filePath)).startsWith(`${restoreNotes}${path.sep}`)) {
          notesWrites.push({ path: String(filePath), dlaPublished: Boolean(findDlaDb(recoveryRoot)) });
        }
        return originalWriteFileSync.call(this, filePath, ...args);
      });
      const renameSpy = jest.spyOn(fs, 'renameSync').mockImplementation(function (from, to) {
        if (path.resolve(String(to)).startsWith(`${restoreNotes}${path.sep}`)) {
          notesWrites.push({ path: String(to), dlaPublished: Boolean(findDlaDb(recoveryRoot)) });
        }
        return originalRenameSync.call(this, from, to);
      });
      let applied;
      try {
        applied = await client.post(`/api/backup/restore/jobs/${uploadId}/apply`).send({ sha256: uploadSha, mode: 'additive' });
      } finally {
        writeSpy.mockRestore();
        renameSpy.mockRestore();
      }
      expect(applied.status).toBe(200);
      expect(applied.body.sensor_authority).toMatchObject({ status: 'dormant' });
      expect(findDlaDb(recoveryRoot)).toBeTruthy();
      expect(notesWrites.length).toBeGreaterThan(0);
      expect(notesWrites.every(item => item.dlaPublished)).toBe(true);
      const registry = JSON.parse(fs.readFileSync(path.join(restoreNotes, 'terrariums.json'), 'utf8'));
      expect(registry.terrariums.map(item => item.id)).toEqual(['terra']);
      expect(authorityEvidence(source)).toEqual(before);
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
