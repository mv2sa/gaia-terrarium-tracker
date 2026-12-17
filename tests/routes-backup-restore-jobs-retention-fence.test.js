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
  });
});
