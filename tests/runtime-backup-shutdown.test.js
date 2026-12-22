'use strict';

const { EventEmitter } = require('node:events');
const { createRuntimeLifecycle } = require('../lib/runtime-lifecycle');
const { registerBackupOperation } = require('../lib/restore-job-routes');
const { restoreJobPaths, restoreLockPath } = require('../lib/restore-jobs');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');

const fixtures = createRoutesBackupFixtures('temp_runtime_backup_shutdown');
const { fs, path, notesDir, mountedBackup, archiveFor } = fixtures;
const barrier = () => {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
};
const turn = () => new Promise(resolve => setImmediate(resolve));
function lifecycle() {
  const timers = [];
  const runtime = createRuntimeLifecycle({ timeoutMs: 100, cancelReserveMs: 20,
    setTimeoutFn: (fn, ms) => { timers.push({ fn, ms }); return fn; }, clearTimeoutFn: jest.fn() });
  return { runtime, cancel: () => timers.find(timer => timer.ms === 80).fn(),
    timeout: () => timers.find(timer => timer.ms === 100).fn() };
}
function response() {
  const res = new EventEmitter();
  Object.assign(res, { status: jest.fn(() => res), json: jest.fn(() => res),
    setHeader: jest.fn(), removeHeader: jest.fn(), destroy: jest.fn(), headersSent: false });
  return res;
}
function route(router, method, url) {
  return router.stack.find(layer => layer.route?.path === url && layer.route.methods[method]).route.stack[0].handle;
}

beforeEach(() => fixtures.resetFixtures());
afterEach(() => jest.restoreAllMocks());
afterAll(() => fixtures.cleanTestDir());

test.each(['ordinary', 'protected', 'continuity'])('%s export is owned before deferred dispatch and through archive settlement', async kind => {
  const { runtime } = lifecycle();
  const dispatched = barrier(), archive = barrier();
  let dispatch;
  const createArchive = jest.fn(async () => { await archive.promise; throw new Error('archive failed'); });
  const { client, router, deps } = mountedBackup({ runtimeLifecycle: runtime,
    setImmediateFn: fn => { dispatch = fn; dispatched.resolve(); }, clearIntervalFn: jest.fn(),
    createBackupArchiveToFile: createArchive, createProtectedResidentArchive: createArchive,
    protectedResidentProfileGroup: { profileService: {}, mediaService: {} },
    authorizeOwner: async () => true,
    continuityService: { snapshot: createArchive }
  });
  const url = kind === 'ordinary' ? '/api/backup/export/jobs' :
    `/api/backup/export/jobs/${kind === 'protected' ? 'protected-resident-profile' : 'keeper-continuity'}`;
  const body = kind === 'ordinary' ? {} : kind === 'protected' ? { terrarium_id: 'primary', resident_id: 'resident', expected_revision: null, media_ids: [], sensitive_media_acknowledged: true } : { event_ids: [] };
  const accepted = await client.post(url).send(body);
  expect(accepted.status).toBe(202);
  await dispatched.promise;
  let drained = false;
  const stop = runtime.shutdown('SIGTERM').then(result => { drained = true; return result; });
  await turn();
  expect(drained).toBe(false);
  expect(deps.clearIntervalFn).toHaveBeenCalledTimes(2);
  dispatch();
  await turn();
  expect(createArchive).toHaveBeenCalledTimes(1);
  expect(drained).toBe(false);
  archive.resolve();
  expect((await stop).status).toBe('drained');
  expect(router.backupExportState.activeJobId).toBeNull();
  expect(router.backupExportJobs.size).toBe(0);
  expect((await client.post('/api/backup/export/jobs')).status).toBe(503);
});

test.each(['legacy', 'durable'])('%s restore remains owned after disconnect until final durable write settles', async kind => {
  const { runtime, cancel } = lifecycle();
  const entered = barrier(), release = barrier();
  const lifecycleRestoreHooks = {
    withRestoreLocks: async (_options, fn) => fn({ baselineLocksHeld: new Set() }),
    applyRestore: async () => { entered.resolve(); await release.promise; }
  };
  const { client, router } = mountedBackup({ runtimeLifecycle: runtime, lifecycleRestoreHooks });
  const archive = await archiveFor({ terrariums: [fixtures.defaultRegistry.terrariums[0]], files: [{ path: 'notes/primary/config.json', buffer: Buffer.from('{"restored":true}') }] });
  let url = '/api/backup/restore/apply', body = { mode: 'overwrite', archiveBase64: archive.buffer.toString('base64') };
  let job;
  if (kind === 'durable') {
    const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'backup.zip');
    expect(upload.status).toBe(201);
    expect((await client.post(`/api/backup/restore/jobs/${upload.body.id}/preview`)).status).toBe(200);
    job = router.restoreJobs.get(upload.body.id);
    url = `/api/backup/restore/jobs/${job.id}/apply`;
    body = { mode: 'overwrite', sha256: job.sha256 };
  }
  const req = client.post(url).send(body);
  req.end(() => {});
  await entered.promise;
  req.abort();
  req.app.close();
  let drained = false;
  const stop = runtime.shutdown('SIGTERM').then(result => { drained = true; return result; });
  cancel();
  await turn();
  expect(drained).toBe(false);
  expect(JSON.parse(fs.readFileSync(path.join(notesDir, 'primary/config.json')))).toEqual({ restored: true });
  if (job) {
    expect(job.status).toBe('applying');
    expect(fs.existsSync(restoreJobPaths(router.restoreStagingDir, job.id).recordPath)).toBe(true);
  }
  release.resolve();
  expect((await stop).status).toBe('drained');
  expect(router.restoreLockState.activeJobId).toBeNull();
  if (job) expect(job.status).toBe('applied');
});

test('timeout never cancels a durable write or removes its recovery journal', async () => {
  const { runtime, cancel, timeout } = lifecycle();
  const entered = barrier(), release = barrier();
  const { client, router } = mountedBackup({ runtimeLifecycle: runtime, lifecycleRestoreHooks: {
    withRestoreLocks: async (_options, fn) => fn({ baselineLocksHeld: new Set() }),
    applyRestore: async () => { entered.resolve(); await release.promise; throw new Error('write failed'); }
  } });
  const archive = await archiveFor({ terrariums: [], files: [] });
  const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'backup.zip');
  const id = upload.body.id;
  await client.post(`/api/backup/restore/jobs/${id}/preview`);
  const apply = client.post(`/api/backup/restore/jobs/${id}/apply`).send({ sha256: upload.body.sha256 }).then(result => result);
  await entered.promise;
  const stop = runtime.shutdown('SIGTERM');
  cancel(); timeout();
  expect(await stop).toMatchObject({ status: 'timed_out', pending: expect.arrayContaining(['backup:post:/api/backup/restore/jobs/:id/apply']) });
  release.resolve();
  expect((await apply).status).toBe(500);
  expect(router.restoreJobs.get(id).status).toBe('interrupted');
  expect(fs.existsSync(restoreJobPaths(router.restoreStagingDir, id).recordPath)).toBe(true);
  expect(fs.existsSync(restoreLockPath(router.restoreStagingDir))).toBe(true);
});

test.each(['disconnect', 'cancel', 'error', 'pipe-throw', 'complete'])('download waits for real source close on %s before resource cleanup', async mode => {
  const { runtime, cancel } = lifecycle();
  const { router } = mountedBackup({ runtimeLifecycle: runtime });
  const archivePath = path.join(router.backupExportStagingDir, 'backup-export-00000000-0000-4000-8000-000000000001.zip');
  fs.writeFileSync(archivePath, 'archive');
  const job = { id: 'download', status: 'ready', phase: 'ready', path: archivePath, finishedAt: 1000, sha256: 'hash' };
  router.backupExportJobs.set(job.id, job);
  const stream = new EventEmitter();
  stream.pipe = jest.fn(() => { if (mode === 'pipe-throw') throw new Error('pipe failed'); });
  stream.destroy = jest.fn();
  jest.spyOn(fs, 'createReadStream').mockReturnValue(stream);
  const res = response(), next = jest.fn();
  const operation = route(router, 'get', '/api/backup/export/jobs/:id/download')({ params: { id: job.id } }, res, next);
  let drained = false;
  const stop = runtime.shutdown('SIGTERM').then(result => { drained = true; return result; });
  if (mode === 'disconnect') res.emit('close');
  if (mode === 'cancel') cancel();
  if (mode === 'error') stream.emit('error', new Error('read failed'));
  if (mode === 'complete') res.emit('finish');
  router.cleanupBackupExportJobs(Infinity);
  await turn();
  expect(drained).toBe(false);
  expect(fs.existsSync(archivePath)).toBe(true);
  stream.emit('close');
  await operation;
  expect((await stop).status).toBe('drained');
  expect(fs.existsSync(archivePath)).toBe(false);
  expect(res.listenerCount('close')).toBe(0);
  if (mode === 'pipe-throw') expect(next).toHaveBeenCalledWith(expect.any(Error));
});

test('cleanup timers are stopped and late ticks are fenced; resource errors are not clean shutdown', async () => {
  const { runtime } = lifecycle();
  const ticks = [], clearIntervalFn = jest.fn();
  const { router } = mountedBackup({ runtimeLifecycle: runtime, clearIntervalFn,
    setIntervalFn: fn => { ticks.push(fn); return { unref() {} }; } });
  ticks.forEach(tick => tick());
  router.backupExportJobs.set('stale', { phase: 'ready', finishedAt: 0, path: router.backupExportStagingDir });
  const stop = runtime.shutdown('SIGTERM');
  ticks.forEach(tick => tick());
  expect(await stop).toMatchObject({ status: 'failed', failures: ['backup:export-cleanup'] });
  expect(clearIntervalFn).toHaveBeenCalledTimes(2);
});

test('failed deferred dispatch remains visibly incomplete instead of reporting a clean shutdown', async () => {
  const { runtime } = lifecycle();
  const { client, deps } = mountedBackup({ runtimeLifecycle: runtime,
    setImmediateFn: () => { throw new Error('dispatch failed'); } });
  expect((await client.post('/api/backup/export/jobs')).status).toBe(202);
  expect(deps.logger.error).toHaveBeenCalledWith('[backup/export/jobs] Deferred export failed:', 'dispatch failed');
  expect(await runtime.shutdown('SIGTERM')).toMatchObject({ status: 'failed', failures: ['backup:export-cleanup'] });
});

test('accepted continuity authorization can enqueue its owned descendant after shutdown starts', async () => {
  const { runtime } = lifecycle();
  const authorized = barrier(), entered = barrier(), dispatched = barrier();
  let dispatch;
  const { client } = mountedBackup({ runtimeLifecycle: runtime,
    authorizeOwner: async () => { entered.resolve(); return authorized.promise; },
    continuityService: { snapshot: async () => { throw new Error('export failed'); } },
    setImmediateFn: fn => { dispatch = fn; dispatched.resolve(); }
  });
  const request = client.post('/api/backup/export/jobs/keeper-continuity').send({ event_ids: [] }).then(result => result);
  await entered.promise;
  let drained = false;
  const stop = runtime.shutdown('SIGTERM').then(result => { drained = true; return result; });
  authorized.resolve(true);
  await dispatched.promise;
  expect((await request).status).toBe(202);
  expect(drained).toBe(false);
  dispatch();
  expect((await stop).status).toBe('drained');
});

test('failed upload cleanup is retried after consumers and remains a shutdown failure if unlink still fails', async () => {
  const { runtime } = lifecycle();
  const { client, router } = mountedBackup({ runtimeLifecycle: runtime });
  const archive = await archiveFor({ terrariums: [], files: [] });
  jest.spyOn(fs, 'renameSync').mockImplementation(() => { throw new Error('rename failed'); });
  jest.spyOn(fs, 'unlinkSync').mockImplementation(() => { throw new Error('unlink failed'); });
  expect((await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'backup.zip')).status).toBe(500);
  expect(router.restoreJobs.size).toBe(0);
  expect(await runtime.shutdown('SIGTERM')).toMatchObject({ status: 'failed', failures: ['backup:restore-cleanup'] });
});

test.each(['next', 'json', 'error', 'throw', 'handler-throw', 'json-throw'])('upload ownership follows parser callback settlement: %s', async mode => {
  const { runtime } = lifecycle();
  const router = { post: jest.fn() }, handler = jest.fn(() => { if (mode === 'handler-throw') throw new Error('handler'); });
  let settle;
  const parse = (_req, res, next) => {
    if (mode === 'throw') throw new Error('parser');
    return new Promise((resolve, reject) => {
      settle = () => {
        try {
          if (mode === 'json' || mode === 'json-throw') res.json({ error: 'upload' });
          else next(mode === 'error' ? new Error('upload') : undefined);
          resolve();
        } catch (error) { reject(error); }
      };
    });
  };
  registerBackupOperation(router, 'post', '/upload', runtime, parse, handler);
  const res = response(), next = jest.fn();
  if (mode === 'json-throw') res.json.mockImplementation(() => { throw new Error('response'); });
  const operation = router.post.mock.calls[0][1]({}, res, next);
  res.emit('close'); res.emit('finish');
  let drained = false;
  const stop = runtime.shutdown('SIGTERM').then(result => { drained = true; return result; });
  if (mode !== 'throw') {
    await turn();
    expect(drained).toBe(false);
    settle();
  }
  await operation;
  expect((await stop).status).toBe('drained');
  expect(handler).toHaveBeenCalledTimes(['next', 'handler-throw'].includes(mode) ? 1 : 0);
  expect(next).toHaveBeenCalledTimes(['error', 'throw', 'handler-throw', 'json-throw'].includes(mode) ? 1 : 0);
});
