'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');
const { acquireDirectoryFence } = require('../lib/backup-retention-fences');
const { registerRestoreJobRoutes } = require('../lib/restore-job-routes');
const { restoreJobPaths } = require('../lib/restore-jobs');

const {
  cleanTestDir,
  resetFixtures,
  archiveFor,
  mountedBackup
} = createRoutesBackupFixtures('temp_routes_backup_restore_jobs_retention_fence');

beforeEach(() => {
  resetFixtures();
});

afterAll(() => {
  cleanTestDir();
});

function createFakeRouter() {
  const routes = {};
  return {
    routes,
    post(routePath, ...handlers) { routes[`POST ${routePath}`] = handlers; },
    get() {},
    delete() {}
  };
}

function createResponseMock() {
  const listeners = new Map();
  return {
    statusCode: 200,
    body: null,
    once(event, fn) {
      if (!listeners.has(event)) listeners.set(event, []);
      listeners.get(event).push(fn);
    },
    emit(event) {
      for (const fn of listeners.get(event) || []) fn();
      listeners.delete(event);
    },
    status(code) { this.statusCode = code; return this; },
    json(payload) { this.body = payload; return this; }
  };
}

function mountDirectRestoreJobRoutes(restDir, overrides = {}) {
  const fakeRouter = createFakeRouter();
  const registered = registerRestoreJobRoutes(fakeRouter, {
    fs, path, crypto,
    restoreStagingDir: restDir,
    logger: { error() {}, warn() {}, info() {} },
    env: {},
    restoreJobs: new Map(),
    restoreLockState: {},
    restoreLockPath: d => path.join(d, 'restore.lock'),
    restoreJobPaths: (d, id) => ({ uploadPath: path.join(d, `${id}.zip`), recordPath: path.join(d, `${id}.json`) }),
    protectedRestoreApply: {},
    setIntervalFn: () => ({ unref() {} }),
    clearIntervalFn: () => {},
    ...overrides
  });
  return { fakeRouter, registered };
}

describe('Restore job routes retention staging fence', () => {
  test('POST /api/backup/restore/jobs returns 409 RESTORE_LOCKED under conflicting staging flock and releases after upload', async () => {
    const archive = await archiveFor({
      files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"ok":true}', 'utf8') }]
    });
    const { client, router } = mountedBackup();
    const stagingDir = router.restoreStagingDir;
    fs.chmodSync(stagingDir, 0o700);

    const hold = acquireDirectoryFence({ root: stagingDir, shared: false });
    try {
      const blocked = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'backup.zip');
      expect(blocked.status).toBe(409);
      expect(blocked.body.code).toBe('RESTORE_LOCKED');
      expect(fs.readdirSync(stagingDir)).toEqual([]);
    } finally {
      hold.close();
    }

    const ok = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'backup.zip');
    expect(ok.status).toBe(201);
    const reacquired = acquireDirectoryFence({ root: stagingDir, shared: false });
    reacquired.close();
  });

  test('POST /api/backup/restore/jobs returns 503 on operational fence failure and releases fence across parser errors and completion', async () => {
    const restDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-upload-fence-'));
    fs.chmodSync(restDir, 0o700);
    try {
      // Operational fence failure -> 503 RESTORE_FENCE_UNAVAILABLE
      const opFail = mountDirectRestoreJobRoutes(restDir, {
        acquireRestoreFenceFn: () => { throw Object.assign(new Error('io'), { code: 'RESTORE_FENCE_UNAVAILABLE', status: 503 }); },
        parseRestoreJobUpload: () => { throw new Error('parser should not run'); }
      });
      try {
        const res = createResponseMock();
        await opFail.fakeRouter.routes['POST /api/backup/restore/jobs'][0]({}, res, () => {});
        expect(res.statusCode).toBe(503);
        expect(res.body.code).toBe('RESTORE_FENCE_UNAVAILABLE');
      } finally {
        clearInterval(opFail.registered.restoreJobCleanupTimer);
      }

      // Parser callback error releases fence
      let closedCb = 0;
      const cbErr = mountDirectRestoreJobRoutes(restDir, {
        acquireRestoreFenceFn: () => ({ close() { closedCb++; } }),
        parseRestoreJobUpload: (_req, _res, cb) => cb(new Error('bad multipart'))
      });
      try {
        const res = createResponseMock();
        let nextErr = null;
        await cbErr.fakeRouter.routes['POST /api/backup/restore/jobs'][0]({}, res, err => { nextErr = err; });
        expect(nextErr).toBeInstanceOf(Error);
        expect(closedCb).toBe(1);
      } finally {
        clearInterval(cbErr.registered.restoreJobCleanupTimer);
      }

      // Rejected promise from async parser releases fence
      let closedRej = 0;
      const rejErr = mountDirectRestoreJobRoutes(restDir, {
        acquireRestoreFenceFn: () => ({ close() { closedRej++; } }),
        parseRestoreJobUpload: () => Promise.reject(new Error('async upload failure'))
      });
      try {
        const res = createResponseMock();
        await expect(rejErr.fakeRouter.routes['POST /api/backup/restore/jobs'][0]({}, res, () => {}))
          .rejects.toThrow('async upload failure');
        expect(closedRej).toBe(1);
      } finally {
        clearInterval(rejErr.registered.restoreJobCleanupTimer);
      }

      // Synchronous throw from parser releases fence
      let closedSync = 0;
      const syncErr = mountDirectRestoreJobRoutes(restDir, {
        acquireRestoreFenceFn: () => ({ close() { closedSync++; } }),
        parseRestoreJobUpload: () => { throw new Error('sync parser crash'); }
      });
      try {
        const res = createResponseMock();
        await expect(syncErr.fakeRouter.routes['POST /api/backup/restore/jobs'][0]({}, res, () => {}))
          .rejects.toThrow('sync parser crash');
        expect(closedSync).toBe(1);
      } finally {
        clearInterval(syncErr.registered.restoreJobCleanupTimer);
      }

      // Normal completion releases fence on response finish and preserves callback-only return for runtimeLifecycle
      let closedDone = 0;
      let triggerCb = null;
      let lifecycleFinished = false;
      const okDone = mountDirectRestoreJobRoutes(restDir, {
        runtimeLifecycle: {
          run: (_name, fn) => Promise.resolve().then(fn).finally(() => { lifecycleFinished = true; }),
          registerProducer() {},
          registerResource() {}
        },
        acquireRestoreFenceFn: () => ({ close() { closedDone++; } }),
        parseRestoreJobUpload: (_req, _res, cb) => { triggerCb = cb; return undefined; }
      });
      try {
        const res = createResponseMock();
        const opPromise = okDone.fakeRouter.routes['POST /api/backup/restore/jobs'][0]({}, res, () => {});
        await new Promise(resolve => setImmediate(resolve));
        expect(typeof triggerCb).toBe('function');
        expect(lifecycleFinished).toBe(false);
        expect(closedDone).toBe(0);
        triggerCb();
        await opPromise;
        expect(lifecycleFinished).toBe(true);
        res.emit('finish');
        expect(closedDone).toBe(1);
        res.emit('close');
        expect(closedDone).toBe(1);
      } finally {
        clearInterval(okDone.registered.restoreJobCleanupTimer);
      }

      // Client disconnect (res 'close') while async multipart parser is still pending holds fence until parser settles!
      let closedAfterDisconnect = 0;
      let finishMultipart;
      const multipartPending = new Promise(resolve => { finishMultipart = resolve; });
      const discMount = mountDirectRestoreJobRoutes(restDir, {
        acquireRestoreFenceFn: () => ({ close() { closedAfterDisconnect++; } }),
        parseRestoreJobUpload: () => multipartPending
      });
      try {
        const res = createResponseMock();
        const op = discMount.fakeRouter.routes['POST /api/backup/restore/jobs'][0]({}, res, () => {});
        await new Promise(resolve => setImmediate(resolve));
        res.emit('close');
        expect(closedAfterDisconnect).toBe(0);
        finishMultipart();
        await op;
        expect(closedAfterDisconnect).toBe(1);
      } finally {
        clearInterval(discMount.registered.restoreJobCleanupTimer);
      }

      // Client disconnect DURING async acquireRestoreFence immediately closes fence on resolution without invoking parser!
      let closedDuringAcquire = 0;
      let parserCalledAfterDisconnect = false;
      let resolveFence;
      const pendingFence = new Promise(resolve => { resolveFence = resolve; });
      const acqDiscMount = mountDirectRestoreJobRoutes(restDir, {
        acquireRestoreFenceFn: () => pendingFence,
        parseRestoreJobUpload: () => { parserCalledAfterDisconnect = true; }
      });
      try {
        const res = createResponseMock();
        const op = acqDiscMount.fakeRouter.routes['POST /api/backup/restore/jobs'][0]({}, res, () => {});
        res.emit('close');
        resolveFence({ close() { closedDuringAcquire++; } });
        await op;
        expect(closedDuringAcquire).toBe(1);
        expect(parserCalledAfterDisconnect).toBe(false);
      } finally {
        clearInterval(acqDiscMount.registered.restoreJobCleanupTimer);
      }

      // Pre-destroyed response before fence acquisition also closes fence without leaking!
      let closedPreDestroyed = 0;
      const preDestMount = mountDirectRestoreJobRoutes(restDir, {
        acquireRestoreFenceFn: async () => ({ close() { closedPreDestroyed++; } }),
        parseRestoreJobUpload: () => { throw new Error('must not parse'); }
      });
      try {
        const res = createResponseMock();
        res.destroyed = true;
        await preDestMount.fakeRouter.routes['POST /api/backup/restore/jobs'][0]({}, res, () => {});
        expect(closedPreDestroyed).toBe(1);
      } finally {
        clearInterval(preDestMount.registered.restoreJobCleanupTimer);
      }

      // Fully consumed JSON request (req.destroyed === true && req.complete === true) MUST NOT be treated as disconnected!
      let closedJsonReq = 0;
      let parserInvokedForJson = false;
      const jsonMount = mountDirectRestoreJobRoutes(restDir, {
        acquireRestoreFenceFn: async () => ({ close() { closedJsonReq++; } }),
        parseRestoreJobUpload: (_req, _res, cb) => { parserInvokedForJson = true; return cb(); }
      });
      try {
        const res = createResponseMock();
        const consumedReq = { destroyed: true, complete: true, aborted: false };
        await jsonMount.fakeRouter.routes['POST /api/backup/restore/jobs'][0](consumedReq, res, () => {});
        expect(parserInvokedForJson).toBe(true);
        // Route handler returns 400 RESTORE_JOB_UPLOAD_MISSING and response finish releases fence
        jsonMount.fakeRouter.routes['POST /api/backup/restore/jobs'][1](consumedReq, res);
        expect(res.statusCode).toBe(400);
        expect(res.body.code).toBe('RESTORE_JOB_UPLOAD_MISSING');
        res.emit('finish');
        expect(closedJsonReq).toBe(1);
      } finally {
        clearInterval(jsonMount.registered.restoreJobCleanupTimer);
      }
    } finally {
      fs.rmSync(restDir, { recursive: true, force: true });
    }
  });

  test('POST /api/backup/restore/jobs/:id/apply returns 409/503 on staging fence contention or error while leaving job state unchanged', async () => {
    const archive = await archiveFor({
      files: [{ path: 'notes/restored/config.json', buffer: Buffer.from('{"restored":true}', 'utf8') }]
    });
    const { client, router } = mountedBackup();
    const stagingDir = router.restoreStagingDir;
    fs.chmodSync(stagingDir, 0o700);

    const upload = await client.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'backup.zip');
    expect(upload.status).toBe(201);
    const jobId = upload.body.id;
    const preview = await client.post(`/api/backup/restore/jobs/${jobId}/preview`).send({ mode: 'additive' });
    expect(preview.status).toBe(200);

    const { recordPath } = restoreJobPaths(stagingDir, jobId);
    const beforeRecord = fs.readFileSync(recordPath, 'utf8');

    const hold = acquireDirectoryFence({ root: stagingDir, shared: false });
    try {
      const blocked = await client.post(`/api/backup/restore/jobs/${jobId}/apply`)
        .send({ sha256: upload.body.sha256, mode: 'additive' });
      expect(blocked.status).toBe(409);
      expect(blocked.body.code).toBe('RESTORE_LOCKED');
      expect(fs.readFileSync(recordPath, 'utf8')).toBe(beforeRecord);
    } finally {
      hold.close();
    }

    const statusAfter409 = await client.get(`/api/backup/restore/jobs/${jobId}`);
    expect(statusAfter409.status).toBe(200);
    expect(statusAfter409.body.status).toBe('previewed');

    // Operational fence error on /:id/apply -> 503 RESTORE_FENCE_UNAVAILABLE with unchanged job state
    let failApplyFence = false;
    const opFs = new Proxy(fs, {
      get(target, key) {
        if (key === 'openSync') {
          return (p, flags, ...rest) => {
            if (failApplyFence && (flags & fs.constants.O_DIRECTORY)) {
              throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
            }
            return target.openSync(p, flags, ...rest);
          };
        }
        return target[key];
      }
    });
    const { client: opClient, router: opRouter } = mountedBackup({ fs: opFs });
    const up2 = await opClient.post('/api/backup/restore/jobs').attach('archive', archive.buffer, 'backup.zip');
    expect(up2.status).toBe(201);
    const id2 = up2.body.id;
    const prev2 = await opClient.post(`/api/backup/restore/jobs/${id2}/preview`).send({ mode: 'additive' });
    expect(prev2.status).toBe(200);
    const rec2Path = restoreJobPaths(opRouter.restoreStagingDir, id2).recordPath;
    const beforeRec2 = fs.readFileSync(rec2Path, 'utf8');
    failApplyFence = true;
    const err503 = await opClient.post(`/api/backup/restore/jobs/${id2}/apply`)
      .send({ sha256: up2.body.sha256, mode: 'additive' });
    expect(err503.status).toBe(503);
    expect(err503.body.code).toBe('RESTORE_FENCE_UNAVAILABLE');
    expect(fs.readFileSync(rec2Path, 'utf8')).toBe(beforeRec2);
    expect(opRouter.restoreJobs.get(id2).status).toBe('previewed');
    expect(opRouter.restoreJobs.get(id2).appliedAt).toBeNull();

    // Post-await ownership recheck on /:id/apply rejects concurrent legacy claim and closes fence!
    const raceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-race-apply-'));
    fs.chmodSync(raceDir, 0o700);
    try {
      const raceLockState = { activeJobId: null };
      let raceFenceClosed = 0;
      const raceJobs = new Map([[id2, {
        id: id2, status: 'previewed', sha256: up2.body.sha256, previewedAt: Date.now(), mode: 'additive', filesWritten: []
      }]]);
      const racePaths = restoreJobPaths(raceDir, id2);
      fs.copyFileSync(restoreJobPaths(opRouter.restoreStagingDir, id2).uploadPath, racePaths.uploadPath);
      fs.copyFileSync(rec2Path, racePaths.recordPath);
      fs.chmodSync(racePaths.uploadPath, 0o600);
      fs.chmodSync(racePaths.recordPath, 0o600);
      const raceMount = mountDirectRestoreJobRoutes(raceDir, {
        restoreJobs: raceJobs,
        restoreLockState: raceLockState,
        restoreJobPaths,
        hashFileAtPath: async () => up2.body.sha256,
        classifyRestoreManifest: async () => ({ kind: 'legacy' }),
        acquireRestoreFenceFn: async () => {
          raceLockState.activeJobId = 'legacy-concurrent';
          return { close() { raceFenceClosed++; } };
        },
        parseRestoreJobUpload: (_req, _res, cb) => cb()
      });
      try {
        const res = createResponseMock();
        await raceMount.fakeRouter.routes['POST /api/backup/restore/jobs/:id/apply'][0](
          { params: { id: id2 }, body: { sha256: up2.body.sha256, mode: 'additive' } }, res
        );
        expect(res.statusCode).toBe(409);
        expect(res.body.code).toBe('RESTORE_LOCKED');
        expect(res.body.held_by).toBe('legacy-concurrent');
        expect(raceFenceClosed).toBe(1);
        expect(raceJobs.get(id2).status).toBe('previewed');
      } finally {
        clearInterval(raceMount.registered.restoreJobCleanupTimer);
      }

      // Legacy POST /api/backup/restore/apply rechecks activeJobId after awaiting shared fence and closes fence!
      const express = require('express');
      const supertest = require('supertest');
      const { createBackupRouter } = require('../routes/backup');
      const { createBackupService } = require('../lib/services/backup');
      const { decodeBackupBase64, RestorePreviewError } = require('../lib/restore-preview');
      const multer = require('multer');
      const legacyNotes = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-race-notes-'));
      const legacyExport = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-race-export-'));
      const legacyRest = fs.mkdtempSync(path.join(os.tmpdir(), 'legacy-race-rest-'));
      for (const d of [legacyNotes, legacyExport, legacyRest]) fs.chmodSync(d, 0o700);
      try {
        let legacyFenceClosed = 0;
        let releaseFirst;
        const firstGate = new Promise(resolve => { releaseFirst = resolve; });
        let markFirstEntered;
        const firstEntered = new Promise(resolve => { markFirstEntered = resolve; });
        let markFirstFinished;
        const firstFinished = new Promise(resolve => { markFirstFinished = resolve; });
        let acquireCount = 0;
        const legacyRouter = createBackupRouter({
          fs, path, crypto, notesDir: legacyNotes, restoreStagingDir: legacyRest,
          env: { BACKUP_EXPORT_STAGING_DIR: legacyExport, BACKUP_RESTORE_STAGING_DIR: legacyRest },
          logger: { info() {}, warn() {}, error() {} },
          setImmediateFn: setImmediate, setIntervalFn: () => ({ unref() {} }), clearIntervalFn: clearInterval,
          nowFn: Date.now, dateFactory: () => new Date(),
          loadRegistry: () => ({ default_terrarium: 'primary', terrariums: [] }),
          getRegistryTerrariums: r => r.terrariums || [], saveRegistry: () => {},
          getTerrariumPathsStrict: () => ({}), decodeBackupBase64, RestorePreviewError,
          parseRestoreArchiveUpload: createBackupService({ multer }).parseRestoreArchiveUpload,
          backupExportService: { createBackupArchiveToFile: () => {} },
          acquireRestoreFenceFn: async () => {
            acquireCount++;
            if (acquireCount === 1) {
              markFirstEntered();
              await firstGate;
              return { close() { legacyFenceClosed++; markFirstFinished(); } };
            }
            return { close() { legacyFenceClosed++; } };
          },
          buildRestorePreview: async () => {
            releaseFirst();
            await firstFinished;
            throw Object.assign(new Error('stop'), { name: 'ArchiveValidationError', code: 'TEST_STOP', status: 400 });
          }
        });
        const legacyApp = express();
        legacyApp.use(express.json({ limit: '5mb' }));
        legacyApp.use(legacyRouter);
        const { WIRE_FORMAT } = require('../lib/keeper-continuity-schema');
        const { buildStoredZipSync } = require('./helpers/retention-valid-archive');
        const legacyZip = buildStoredZipSync([{
          name: 'backup-manifest.json',
          content: JSON.stringify({ format: WIRE_FORMAT, version: 1, files: [], terrariums: [] })
        }]);
        const p1 = supertest(legacyApp).post('/api/backup/restore/apply')
          .send({ archiveBase64: legacyZip.toString('base64'), mode: 'additive' })
          .then(res => res);
        await firstEntered;
        const p2 = supertest(legacyApp).post('/api/backup/restore/apply')
          .send({ archiveBase64: legacyZip.toString('base64'), mode: 'additive' })
          .then(res => res);
        const [r1, r2] = await Promise.all([p1, p2]);
        expect([r1.status, r2.status].sort()).toEqual([400, 409]);
        const conflictRes = r1.status === 409 ? r1 : r2;
        expect(conflictRes.body.code).toBe('RESTORE_LOCKED');
        expect(legacyFenceClosed).toBe(2);

        // Post-fence readRestoreLock() throw closes stagingFence before propagating!
        let errFenceClosed = 0;
        let readLockCalls = 0;
        const lockThrowFs = new Proxy(fs, {
          get(target, key) {
            if (key === 'readFileSync') {
              return (p, ...rest) => {
                if (String(p).endsWith('restore.lock')) {
                  readLockCalls++;
                  if (readLockCalls >= 2) throw Object.assign(new Error('EIO'), { code: 'EIO' });
                }
                return target.readFileSync(p, ...rest);
              };
            }
            return target[key];
          }
        });
        const lockThrowRouter = createBackupRouter({
          fs: lockThrowFs, path, crypto, notesDir: legacyNotes, restoreStagingDir: legacyRest,
          env: { BACKUP_EXPORT_STAGING_DIR: legacyExport, BACKUP_RESTORE_STAGING_DIR: legacyRest },
          logger: { info() {}, warn() {}, error() {} },
          setImmediateFn: setImmediate, setIntervalFn: () => ({ unref() {} }), clearIntervalFn: clearInterval,
          nowFn: Date.now, dateFactory: () => new Date(),
          loadRegistry: () => ({ default_terrarium: 'primary', terrariums: [] }),
          getRegistryTerrariums: r => r.terrariums || [], saveRegistry: () => {},
          getTerrariumPathsStrict: () => ({}), decodeBackupBase64, RestorePreviewError,
          parseRestoreArchiveUpload: createBackupService({ multer }).parseRestoreArchiveUpload,
          backupExportService: { createBackupArchiveToFile: () => {} },
          acquireRestoreFenceFn: async () => ({ close() { errFenceClosed++; } }),
          buildRestorePreview: async () => { throw new Error('must not reach preview'); }
        });
        const lockThrowApp = express();
        lockThrowApp.use(express.json({ limit: '5mb' }));
        lockThrowApp.use(lockThrowRouter);
        fs.writeFileSync(path.join(legacyRest, 'restore.lock'), '{}', { mode: 0o600 });
        try {
          const errRes = await supertest(lockThrowApp).post('/api/backup/restore/apply')
            .send({ archiveBase64: legacyZip.toString('base64'), mode: 'additive' });
          expect(errRes.status).toBe(500);
          expect(errFenceClosed).toBe(1);
        } finally {
          fs.unlinkSync(path.join(legacyRest, 'restore.lock'));
        }
      } finally {
        for (const d of [legacyNotes, legacyExport, legacyRest]) fs.rmSync(d, { recursive: true, force: true });
      }
    } finally {
      fs.rmSync(raceDir, { recursive: true, force: true });
    }
  });
});
