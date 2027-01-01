'use strict';

const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { acquireRestoreLock, readRestoreLock, releaseRestoreLock, restoreLockPath,
  restoreJobPaths, writeRestoreJobRecord, readRestoreJobRecord } = require('../lib/restore-jobs');
const { acquireCapturedRestoreLock } = require('../lib/restore-job/staging');
const { continuityFence, createContinuityRelease, preserveContinuityReleases } = require('../lib/restore-job/continuity-release');
const { bindTargetReview } = require('../lib/restore-job/target-review');
const { registerRestoreJobRoutes } = require('../lib/restore-job-routes');
const { createRoutesBackupFixtures } = require('./routes-backup-demo-fixtures');

const acquire = acquireCapturedRestoreLock.bind(null, acquireRestoreLock);
const conflict = expect.objectContaining({ code: 'RESTORE_JOB_ABORT_CONFLICT' });
let dir, file, recordPath, uploadPath, job, fence, reviews, ordinary;
const save = (record = job) => writeRestoreJobRecord(recordPath, record);
const read = () => readRestoreJobRecord(recordPath);
const open = capture => acquire(file, job.id, undefined, capture);
const release = (local = fence) => createContinuityRelease({ fs, lockPath: file, restoreLockState: {},
  restoreJobs: new Map([[job.id, job]]), fence: local });

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'restore-evidence-'));
  file = restoreLockPath(dir);
  job = { id: randomUUID(), status: 'previewed', createdAt: 10, previewedAt: 20, mode: null, error: null,
    filesWritten: [], result: null, appliedAt: null, sha256: 'a'.repeat(64), size: 3, targetSnapshots: {}, zoneSnapshots: {} };
  ({ recordPath, uploadPath } = restoreJobPaths(dir, job.id));
  fs.writeFileSync(uploadPath, 'zip', { mode: 0o600 });
  fence = continuityFence(fs, dir);
  ({ reviews } = fence);
  ({ ordinary } = reviews);
});
afterEach(() => {
  jest.restoreAllMocks();
  fs.rmSync(dir, { recursive: true, force: true });
});

function stage(selective = false) {
  if (selective) Object.assign(job, { selectivePlan: {}, observationBaselines: {} });
  bindTargetReview(job, selective);
  save();
  reviews.rehydrate(job);
}
function interrupted(selective = false) {
  stage(selective);
  const lock = selective ? reviews.acquire(job, acquire) : ordinary.acquire(job, open);
  reviews.bind(job, lock);
  Object.assign(job, { status: 'interrupted', mode: 'additive' });
  reviews.write(job, save);
  return lock;
}
function completeHeld() {
  interrupted(true);
  Object.assign(job, { status: 'applied', result: { success: true }, externalAtomicHold: { attempt: 'operation' },
    encryptedCleanupPending: { code: 'RESTORE_DATASET_UNSETTLED', attempts: [{ name: 'operation', quiescent: false }] } });
  reviews.write(job, save);
  expect(reviews.held(job, job.mode)).toBe(false);
  expect(reviews.unlock(job)).toBe(true);
  expect(reviews.held(job, job.mode)).toBe(true);
  expect(fs.existsSync(file)).toBe(false);
}

test.each(['before', 'after'])('a lost accounting acknowledgement %s rename permits only the exact warning retry', phase => {
  completeHeld();
  const prior = read();
  job.keyAccountingWarning = { code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' };
  expect(() => reviews.write(job, () => {
    if (phase === 'after') save();
    throw new Error('lost acknowledgement');
  })).toThrow('lost acknowledgement');
  Object.defineProperty(job, 'keyAccountingWarningPersistPending', { configurable: true, value: true });
  expect(fence.lookup(job.id).terminal).toEqual(prior);
  expect(reviews.held(job, job.mode)).toBe(true);
  expect(reviews.held(job, 'overwrite')).toBe(false);
  job.result.success = false;
  expect(reviews.held(job, job.mode)).toBe(false);
  expect(() => reviews.write(job, save)).toThrow(conflict);
  job.result.success = true;
  reviews.write(job, save);
  delete job.keyAccountingWarningPersistPending;
  expect(read()).toEqual(job);
  expect(reviews.held(job, job.mode)).toBe(true);
  expect(fence.blocker()).toBe(job.id);
  expect(() => reviews.finish(job, job.mode, save, jest.fn())).toThrow(conflict);
  expect(() => reviews.unlock(job, jest.fn())).toThrow(conflict);
  expect(() => reviews.enrolled(job)).toThrow(conflict);
  expect(() => reviews.install(job, job, () => true)).toThrow(conflict);
  const durable = read();
  delete job.keyAccountingWarning;
  expect(() => reviews.write(job, save)).toThrow(conflict);
  job.status = 'interrupted';
  expect(() => reviews.write(job, save)).toThrow(conflict);
  expect(read()).toEqual(durable);
});

test('a cleanup guard with contrary references or a new lock never proves a terminal replay', () => {
  completeHeld();
  const saved = read();
  const peer = continuityFence(fs, dir).reviews;
  peer.rehydrate(saved);
  expect(peer.held(saved, saved.mode)).toBe(true);
  acquireRestoreLock(file, job.id);
  expect(() => peer.held(saved, saved.mode)).toThrow(conflict);
  fs.unlinkSync(file);
  job.targetSnapshots = {};
  expect(reviews.held(job, job.mode)).toBe(false);
  expect(() => reviews.view(job)).toThrow(conflict);
  expect(() => reviews.write(job, save)).toThrow(conflict);
  expect(() => reviews.enrolled({ ...job })).toThrow(conflict);
  expect(read()).toEqual(saved);
  expect(peer.held(saved, saved.mode)).toBe(true);
});

test('only an enrolled unchanged preview can display the in-memory cancellation requirement', () => {
  stage(true);
  const prior = read();
  Object.assign(job, { status: 'interrupted', reapprovalRequired: true, mode: 'overwrite' });
  expect(reviews.cancelOnly(job)).toBe(true);
  expect(reviews.cancelOnly({ ...job })).toBe(false);
  expect(reviews.adopt(job)).toBe(false);
  job.targetSnapshots = {};
  expect(reviews.cancelOnly(job)).toBe(false);
  expect(read()).toEqual(prior);
});

test('ordinary admission cannot borrow a returned token without creator evidence', () => {
  expect(() => ordinary.acquire(job, open)).toThrow(conflict);
  expect(ordinary.exact(job)).toBe(false);
  expect(ordinary.confirmed(job)).toBe(false);
  stage();
  expect(() => ordinary.acquire(job, () => acquireRestoreLock(file, job.id))).toThrow(conflict);
  expect(ordinary.owns(job)).toBe(false);
  fs.writeFileSync(file, 'invalid');
  expect(ordinary.ready(job)).toBe(false);
  expect(read()).toEqual(job);
});

test('a stale swept review or substituted record cannot take the ordinary claim', () => {
  const lock = interrupted();
  expect(fence.blocker(randomUUID())).toBe(job.id);
  const peer = continuityFence(fs, dir).reviews;
  const changed = { ...read(), createdAt: 25 };
  peer.rehydrate(changed, lock);
  expect(peer.ordinary.owns(changed)).toBe(false);
  save(changed);
  peer.rehydrate(changed, lock);
  expect(peer.ordinary.owns(changed)).toBe(false);
  expect(peer.adopt(changed)).toBe(false);
  const earlier = { ...job, status: 'applying' };
  save(earlier);
  peer.rehydrate({ ...earlier, status: 'interrupted' }, lock);
  expect(ordinary.ready(job)).toBe(false);
  save();
  job.targetSnapshots = {};
  expect(ordinary.exact(job)).toBe(false);
  expect(() => ordinary.release(job, jest.fn(), jest.fn())).toThrow(conflict);
  expect(readRestoreLock(file)).toEqual(lock);
});

test('ordinary readback distinguishes an uninstalled write from a lost acknowledgement', () => {
  const lock = interrupted();
  const prior = read();
  job.error = { code: 'IO_ERROR' };
  expect(() => reviews.write(job, () => {})).toThrow(conflict);
  expect(read()).toEqual(prior);
  expect(() => reviews.write(job, () => { save(); throw new Error('lost response'); })).toThrow('lost response');
  expect(reviews.adopt(job)).toBe(true);
  expect(ordinary.predecessor(job)).toEqual(read());
  expect(() => ordinary.release(job, () => false)).toThrow(conflict);
  expect(() => ordinary.release(job, () => true)).toThrow(conflict);
  expect(readRestoreLock(file)).toEqual(lock);
});

test('ordinary removal must verify both artifacts are absent after unlink', () => {
  interrupted();
  expect(() => ordinary.release(job, token => releaseRestoreLock(file, job.id, token), () => fs.unlinkSync(uploadPath))).toThrow(conflict);
  expect(read()).toEqual(job);
  job.status = 'aborted';
  expect(ordinary.exact(job)).toBe(false);
  expect(fence.blocker()).toBe(job.id);
});

test.each(['live', 'disk', 'lock', 'unacknowledged', 'removal'])(
  'ordinary terminal settlement refuses contrary %s evidence', change => {
    const lock = interrupted();
    Object.assign(job, { status: 'applied', result: { success: true } });
    if (change === 'unacknowledged') {
      expect(() => reviews.write(job, () => { save(); throw new Error('unacknowledged'); })).toThrow('unacknowledged');
    } else expect(() => reviews.write(job, save)).not.toThrow();
    if (change === 'live') job.result.success = false;
    if (change === 'disk') save({ ...job, appliedAt: 40 });
    if (change === 'lock') { fs.renameSync(file, `${file}.original`); fs.copyFileSync(`${file}.original`, file); }
    const prior = read();
    expect(() => ordinary.release(job, jest.fn(), change === 'removal' ? jest.fn() : undefined)).toThrow(conflict);
    expect(readRestoreLock(file)).toEqual(lock);
    expect(read()).toEqual(prior);
    expect(fence.blocker()).toBe(job.id);
  });

test('a legacy swept job without target review provides only an abort diagnostic', () => {
  Object.assign(job, { status: 'interrupted', mode: 'overwrite' });
  save();
  const lock = acquireRestoreLock(file, job.id);
  reviews.rehydrate(job, lock);
  expect(reviews.cancelOnly(job)).toBe(true);
  job.createdAt++;
  expect(reviews.cancelOnly(job)).toBe(false);
  expect(readRestoreLock(file)).toEqual(lock);
});

test('failed upload diagnostics never accept a changed upload, changed review, or successful preview as authorization', async () => {
  Object.assign(job, { status: 'failed', previewedAt: null, error: { code: 'RESTORE_WEIGHT_INVALID' } });
  save();
  reviews.remember(job, true);
  Object.assign(job, { status: 'previewed', previewedAt: 20 });
  const context = { verifyRestoreJobUploadForApply: jest.fn().mockResolvedValueOnce({ ok: false }).mockResolvedValue({ ok: true, uploadPath }),
    buildRestoreJobConflictCheck: jest.fn().mockResolvedValueOnce({ ok: true }).mockResolvedValue({ ok: false, body: { code: 'OTHER' } }),
    restoreLegacyPathRewritesFromRequest: () => [] };
  const validate = () => ordinary.validateDiagnostic(job, 'overwrite', {}, context, new Map([[job.id, job]]));
  expect(ordinary.diagnostic(job)).toBe(true);
  expect(await validate()).toBeUndefined();
  expect(context.buildRestoreJobConflictCheck).not.toHaveBeenCalled();
  expect(await validate()).toBeUndefined();
  expect(await validate()).toBeUndefined();
  job.reviewId = 'changed';
  expect(await validate()).toBeUndefined();
  expect(context.buildRestoreJobConflictCheck).toHaveBeenCalledTimes(2);
  expect(read().status).toBe('failed');
  expect(fs.existsSync(file)).toBe(false);
});

test('a shared staging slot rejects recursive entry and duplicate lock capture', () => {
  stage(true);
  const done = fence.claim(job.id);
  const other = continuityFence(fs, dir);
  expect(() => other.claim(randomUUID())).toThrow(conflict);
  expect(() => reviews.acquire(job, () => other.captures.reserve(jest.fn()))).toThrow(conflict);
  expect(() => reviews.acquire(job, () => ({}))).toThrow(conflict);
  expect(() => reviews.acquire({ ...job }, acquire)).toThrow(conflict);
  expect(() => reviews.acquire(job, acquire)).not.toThrow();
  job.targetSnapshots = {};
  expect(reviews.writable(job)).toBe(false);
  done();
  const next = other.claim('next');
  done();
  expect(fence.running()).toBe('next');
  next();
  expect(() => fence.begin(job, readRestoreLock(file))).toThrow(conflict);
  expect(() => fence.retire(job, {})).toThrow(conflict);
});

test('selective enrollment authenticates an existing lock and cannot be reused after discharge', () => {
  stage(true);
  const lock = acquireRestoreLock(file, job.id);
  reviews.bind(job, lock);
  expect(fence.blocker()).toBe(job.id);
  reviews.enrolled(job);
  expect(fence.blocker()).toBeNull();
  expect(readRestoreLock(file)).toEqual(lock);
  expect(reviews.current(job)).toBe(false);
  expect(read()).toEqual(job);
});

test('a missing-upload selective mirror remains abort-only across repeated mounts', () => {
  const lock = interrupted(true);
  fs.unlinkSync(uploadPath);
  const peer = continuityFence(fs, dir);
  const mirror = { ...read(), recoveryAbortRequired: true, error: { code: 'RESTORE_JOB_RECOVERY_ABORT_REQUIRED' } };
  peer.reviews.rehydrate(mirror, lock);
  expect(peer.reviews.current(mirror)).toBe(true);
  expect(() => peer.reviews.write(mirror, save)).toThrow(conflict);
  expect(() => peer.reviews.enrolled(mirror)).toThrow(conflict);
  fs.writeFileSync(uploadPath, 'zip');
  expect(peer.reviews.current(mirror)).toBe(false);
  fs.unlinkSync(file);
  expect(preserveContinuityReleases(fs, dir, new Set(), peer).get(job.id)).toEqual(mirror);
  fs.unlinkSync(recordPath);
  fs.writeFileSync(uploadPath, 'zip');
  expect(preserveContinuityReleases(fs, dir, new Set(), peer).has(job.id)).toBe(false);
});

test('a selective write must read back the submitted checkpoint and reject conflicting peer state', () => {
  const lock = interrupted(true);
  const peer = continuityFence(fs, dir).reviews;
  const mirror = read();
  peer.rehydrate(mirror, lock);
  const old = read();
  job.error = { code: 'IO_ERROR' };
  expect(() => reviews.write(job, () => {})).toThrow(conflict);
  expect(read()).toEqual(old);
  expect(() => reviews.write(job, () => { save(); throw new Error('lost response'); })).toThrow('lost response');
  expect(reviews.current(job)).toBe(true);
  expect(peer.current(mirror)).toBe(false);
  expect(() => peer.write(mirror, () => save(mirror))).toThrow(conflict);
  expect(() => peer.unlock(mirror)).toThrow(conflict);
  expect(read()).toEqual(job);
  job.status = 'aborted';
  expect(reviews.current(job)).toBe(false);
  expect(readRestoreLock(file)).toEqual(lock);
});

test('a selective rehydration refuses divergent or missing evidence, including a release in progress', () => {
  const lock = interrupted(true);
  const peer = continuityFence(fs, dir).reviews;
  const mirror = read();
  peer.rehydrate({ ...mirror, registryRestoreAuth: {} }, lock);
  peer.rehydrate({ ...mirror, size: 5 }, lock);
  mirror.size++;
  save(mirror);
  peer.rehydrate(mirror, lock);
  expect(peer.current(mirror)).toBe(false);
  expect(() => reviews.install(job, job, () => true)).toThrow(conflict);
  save();
  fs.unlinkSync(recordPath);
  peer.rehydrate(job, lock);
  expect(peer.current(job)).toBe(false);
});

test.each(['create', 'unlink', 'short', 'vanish-before', 'vanish-after', 'hard-link', 'replacement'])
('temporary checkpoint refuses %s and never overwrites the durable record', fault => {
  save();
  const prior = read();
  let checks = 0;
  const io = { ...fs,
    openSync(name, flags, mode) {
      if (flags !== 'wx') return fs.openSync(name, flags, mode);
      if (fault === 'create') throw new Error('exclusive creation failed');
      const fd = fs.openSync(name, flags, mode);
      if (fault === 'unlink') fs.unlinkSync(name);
      if (fault === 'hard-link') fs.linkSync(name, path.join(dir, 'sibling'));
      return fd;
    },
    lstatSync(name, options) {
      if (++checks === (fault === 'vanish-before' ? 1 : fault === 'vanish-after' ? 2 : -1)) fs.unlinkSync(name);
      return fs.lstatSync(name, options);
    },
    writeFileSync(name, bytes, options) {
      fence.temporary().retry();
      fs.writeFileSync(name, fault === 'short' || fault === 'replacement' ? '' : bytes, options);
    },
    unlinkSync(name) {
      fs.unlinkSync(name);
      if (fault === 'replacement') fs.writeFileSync(name, 'replacement', { mode: 0o600 });
    } };
  const actor = continuityFence(io, dir);
  expect(() => actor.temporary(true).persist({ ...job, status: 'failed' })).toThrow();
  expect(read()).toEqual(prior);
  actor.temporary()?.retry();
  const remaining = fs.readdirSync(dir).filter(name => name.endsWith('.tmp'))
    .map(name => fs.readFileSync(path.join(dir, name), 'utf8'));
  expect(remaining).toEqual(fault === 'replacement' ? ['replacement'] : fault === 'hard-link' ? [''] : []);
  actor.temporary()?.shutdown();
});

function boundary() {
  return { ...job, status: 'interrupted', mode: 'additive', continuityCheckpoint: { phase: 'roll_forward_boundary', at: 12 },
    continuityPlan: { archive_scope: 'keeper_continuity', archive_sha256: job.sha256, event_count: 1 } };
}

test('continuity recovery cannot clear a hold on failed inspection, lost registration or contradictory publication', async () => {
  const { createContinuityRecovery } = require('../lib/restore-job/continuity');
  const published = { ...boundary(), status: 'applied', appliedAt: 30, continuityCheckpoint: { phase: 'publication', at: 28 },
    result: { success: true, job_id: job.id, archive_scope: 'keeper_continuity', event_count: 1, additions: 1, no_ops: 0, result_count: 1 } };
  const jobs = new Map([[job.id, job]]);
  const actor = release();
  const session = createContinuityRecovery({ jobs, release: actor, read, current: value => jobs.get(job.id) === value,
    active: () => false, readLock: () => readRestoreLock(file) });
  save(published);
  const pending = jest.spyOn(actor, 'pending').mockImplementation(() => { throw new Error('storage unavailable'); });
  expect(session.completionPending(published)).toBe(true);
  expect(session.expirable(published)).toBe(false);
  pending.mockRestore();
  Object.assign(job, { ...boundary(), createdAt: 25 });
  expect(() => session.projection(job)).toThrow(conflict);
  Object.assign(job, published);
  expect(session.completionPending(job)).toBe(false);
  jobs.clear();
  expect(session.completionPending(job)).toBe(true);
  expect(session.terminal(job)).toBe(false);
  expect(read()).toEqual(published);
});

test('a terminal continuity lock cannot discharge when sync or settlement changes the predecessor', () => {
  const { createContinuityRecovery } = require('../lib/restore-job/continuity');
  Object.assign(job, boundary(), { status: 'applied', appliedAt: 30, continuityCheckpoint: { phase: 'publication', at: 28 },
    result: { success: true, job_id: job.id, archive_scope: 'keeper_continuity', event_count: 1, additions: 1, no_ops: 0, result_count: 1 } });
  const actor = release();
  const session = createContinuityRecovery({ jobs: new Map([[job.id, job]]), release: actor, read, current: () => true,
    readLock: () => readRestoreLock(file) });
  const changed = { ...job, createdAt: 99 };
  save();
  const lock = acquireRestoreLock(file, job.id);
  const sync = jest.spyOn(actor, 'sync').mockImplementationOnce(() => save(changed));
  expect(session.terminal(job)).toBe(false);
  expect(readRestoreLock(file)).toEqual(lock);
  sync.mockRestore();
  save();
  const settle = jest.spyOn(actor, 'settle').mockImplementationOnce(() => save(changed));
  expect(session.terminal(job)).toBe(false);
  expect(read()).toEqual(changed);
  expect(readRestoreLock(file)).toEqual(lock);
  settle.mockRestore();
});

test.each(['replacement', 'hard link'])('temporary write cannot redirect bytes through a %s', fault => {
  save();
  const prior = read();
  const unrelated = path.join(dir, 'unrelated');
  fs.writeFileSync(unrelated, 'untouched', { mode: 0o600 });
  let tmp;
  const io = { ...fs, writeFileSync(fd, bytes) {
    tmp = require('./helpers/restore-write-target')(fd);
    fs.renameSync(tmp, `${tmp}.original`);
    if (fault === 'replacement') fs.writeFileSync(tmp, 'untouched', { mode: 0o600 });
    else fs.linkSync(unrelated, tmp);
    fs.writeFileSync(fd, bytes);
  } };
  const actor = continuityFence(io, dir);
  expect(() => actor.temporary(true).persist({ ...job, status: 'failed' })).toThrow(conflict);
  actor.temporary().retry();
  expect([tmp, unrelated].map(name => fs.readFileSync(name, 'utf8'))).toEqual(['untouched', 'untouched']);
  expect(read()).toEqual(prior);
  actor.temporary().shutdown();
});

test.each(['stable', 'writer', 'release', 'invalid plan', 'claim', 'same job', 'placement'])(
  'continuity preflight yields while scanning a large inventory and rechecks %s', async fault => {
    save();
    for (let i = 0; i < 96; i++) {
      const id = randomUUID();
      fs.writeFileSync(restoreJobPaths(dir, id).recordPath, JSON.stringify({ ...job, id }), { mode: 0o600 });
    }
    const actor = release();
    const done = fence.claim(job.id);
    const clock = require('../lib/restore-job/staging').writerClock(fs, dir);
    let yielded = false;
    const intervening = new Promise(resolve => setImmediate(() => {
      yielded = true;
      if (fault === 'writer') clock.generation++;
      if (fault === 'release') save({ ...job, continuityRelease: {} });
      if (fault === 'invalid plan') save({ ...job, registryPlan: {} });
      if (fault === 'claim' || fault === 'same job') done();
      if (fault === 'same job') fence.claim(job.id);
      if (fault === 'placement') { fs.renameSync(dir, `${dir}-parked`); fs.mkdirSync(dir); }
      resolve();
    }));
    try {
      const result = await actor.preflight(job).then(verify => { verify(); return true; }).catch(() => false);
      expect(yielded).toBe(true);
      expect(result).toBe(fault === 'stable');
      expect(fs.existsSync(file)).toBe(false);
    } finally {
      await intervening;
      done();
      if (fault === 'placement') { fs.rmdirSync(dir); fs.renameSync(`${dir}-parked`, dir); }
    }
  });

test.each(['replaced', 'wrong-size', 'edited', 'permissions'])('legacy boundary cannot inherit %s upload evidence', change => {
  const record = boundary();
  save(record);
  const lock = acquireRestoreLock(file, job.id);
  const actor = release();
  const proof = actor.owner(lock);
  fence.boundary.hold(record);
  fence.boundary.verify(record, proof);
  if (change === 'edited') save({ ...record, createdAt: 22 });
  if (change === 'wrong-size') fs.appendFileSync(uploadPath, 'x');
  if (change === 'permissions') fs.chmodSync(uploadPath, 0o644);
  if (change === 'replaced') {
    fs.renameSync(uploadPath, `${uploadPath}.old`);
    fs.writeFileSync(uploadPath, 'zip', { mode: 0o600 });
  }
  expect(() => fence.boundary.verify(record, proof)).toThrow(conflict);
  expect(() => fence.boundary.finish(record)).toThrow(conflict);
  expect(() => fence.boundary.retire(record, proof)).toThrow(conflict);
  expect(readRestoreLock(file)).toEqual(lock);
});

test('continuity preflight and release reject stale proof, wrong caller and replacement locks', async () => {
  const actor = release();
  save();
  await expect(actor.preflight({ ...job, size: 44 })).rejects.toMatchObject({ code: 'RESTORE_JOB_ABORT_CONFLICT' });
  const lock = acquireRestoreLock(file, job.id);
  const proof = actor.owner(lock);
  expect(() => actor.owner({ ...lock, startedAt: lock.startedAt + 1 })).toThrow(conflict);
  expect(() => actor.resume(boundary())).toThrow(conflict);
  expect(() => actor.resume({ ...job, continuityCheckpoint: { owner: {} } })).toThrow(conflict);
  expect(actor.resume({ ...job, continuityCheckpoint: { owner: proof } })).toEqual(lock);
  expect(() => fence.acquire(job, capture => capture(lock, null))).toThrow(conflict);
  const pending = { ...job, continuityRelease: { binding: 'pending', owner: proof } };
  fence.reserve(pending);
  await expect(actor.preflight(job)).rejects.toMatchObject({ code: 'RESTORE_JOB_ABORT_CONFLICT' });
  expect(() => fence.reserve({ ...pending, createdAt: 98 })).toThrow(conflict);
  expect(() => fence.reserve({ ...job, continuityRelease: { owner: {} } })).toThrow(conflict);
  expect(() => actor.finish(job, 'pending')).toThrow(conflict);
  expect(() => actor.settle(job, lock)).toThrow(conflict);
  const renamed = `${file}.releasing-${job.id}-${process.pid}`;
  fs.renameSync(file, renamed);
  expect(() => actor.finish(job, 'pending')).toThrow(conflict);
  expect(fs.existsSync(renamed)).toBe(true);
});

test.each([true, false])('first-mount lock inspection retains descriptor custody on metadata failure: %s', unavailable => {
  const lock = acquireRestoreLock(file, job.id);
  const unavailableStat = (name, ...args) => {
    if (name === file) throw new Error('metadata unavailable');
    return fs.statSync(name, ...args);
  };
  const local = continuityFence({ ...fs, statSync: unavailableStat, lstatSync: unavailableStat,
    fstatSync(fd, opts) {
      if (unavailable) throw new Error('descriptor unavailable');
      return fs.fstatSync(fd, opts);
    } }, dir);
  const done = local.claim(job.id);
  if (unavailable) expect(() => local.begin(job, lock)).toThrow(conflict);
  else expect(() => local.begin(job, lock)).not.toThrow();
  expect(local.captures.incomplete()).toBe(unavailable);
  fence.captures.retry();
  expect(local.captures.incomplete()).toBe(false);
  expect(readRestoreLock(file)).toEqual(lock);
  done();
});

describe('recovery evidence at the HTTP boundary', () => {
  const fixture = createRoutesBackupFixtures('restore-recovery-routes');
  const base = '/api/backup/restore/jobs';
  beforeEach(fixture.resetFixtures);
  afterAll(fixture.cleanTestDir);

  function routes(overrides = {}) {
    const registered = new Map();
    const register = (url, ...handlers) => registered.set(url, handlers);
    const restoreJobs = new Map([[job.id, job]]);
    const restoreLockState = { activeJobId: null };
    const control = registerRestoreJobRoutes({ post: register, get: register }, {
      ...fixture.backupDeps(), ...require('../lib/restore-jobs'), fs, restoreJobPaths, restoreLockPath,
      restoreJobs, restoreLockState, restoreStagingDir: dir, releaseFence: fence, restoreApplyEngine: {},
      restoreLegacyPathRewritesFromRequest: () => [], ...overrides
    });
    const send = async (operation, body = {}) => {
      const [handle] = registered.get(`${base}/:id${operation}`);
      const response = { statusCode: 200, status(code) { this.statusCode = code; return this; }, json(value) { this.body = value; } };
      await handle({ params: { id: job.id }, body }, response);
      return response;
    };
    return { send, restoreJobs, restoreLockState, control, upload: registered.get(base) };
  }

  test('a reapproval projection is read-only, even when previewed and then cancelled', async () => {
    stage();
    const { send, control } = routes();
    const prior = read();
    Object.assign(job, { status: 'interrupted', mode: 'overwrite', reapprovalRequired: true });
    const body = { mode: job.mode, sha256: job.sha256 };
    const done = fence.claim(job.id);
    expect((await send('/preview')).statusCode).toBe(409);
    done();
    expect((await send('/preview')).body.cancel_required).toBe(true);
    expect((await send('/apply', body)).statusCode).toBe(409);
    expect((await send('/abort')).statusCode).toBe(409);
    await control.cleanupRestoreJobs(Number.MAX_SAFE_INTEGER);
    expect(read()).toEqual(prior);
    job.size++;
    expect((await send('')).statusCode).toBe(409);
    expect((await send('/preview')).statusCode).toBe(409);
    expect(read()).toEqual(prior);
  });

  test('cleanup-held GET and replay return both warnings only for the original receipt and confirmed mode', async () => {
    completeHeld();
    job.keyAccountingWarning = { code: 'BACKUP_KEY_ACCOUNTING_UNCERTAIN' };
    reviews.write(job, save);
    const { send } = routes();
    const body = { mode: job.mode, sha256: job.sha256 };
    const expected = { key_accounting_warning: job.keyAccountingWarning, cleanup_warning: { code: 'RESTORE_DATASET_UNSETTLED' } };
    expect(await send('')).toMatchObject({ statusCode: 200, body: expected });
    expect(await send('/apply', body)).toMatchObject({ statusCode: 200, body: { ...expected, idempotent_replay: true } });
    expect((await send('/apply', { ...body, mode: 'overwrite' })).statusCode).toBe(409);
    expect((await send('/apply', { ...body, sha256: 'b'.repeat(64) })).statusCode).toBe(409);
    save({ ...job, appliedAt: 999 });
    expect((await send('')).statusCode).toBe(409);
    expect((await send('/apply', body)).statusCode).toBe(409);
    expect(read().appliedAt).toBe(999);
    expect(fence.blocker()).toBe(job.id);
    expect(fs.existsSync(file)).toBe(false);
  });

  test.each(['unavailable', 'proof', 'receipt', 'lock', 'mutation'])('typed cancellation preserves the archive on %s', async reason => {
    job.selectivePlan = { manifest: { sensor_authority: {} } };
    if (reason === 'mutation') job.filesWritten.push('notes/primary/config.json');
    save();
    reviews.rehydrate(job);
    const api = { probe: () => reason === 'proof', readReceipt: () => reason === 'receipt', verifyTerminal: jest.fn(),
      verifyAuthority: jest.fn(), sealReceipt: jest.fn() };
    const { send } = routes({ registryRestoreRecovery: reason === 'unavailable' ? undefined : api,
      mutateRestoreRegistryDurably: jest.fn(), resumeRestoreRegistryPublication: jest.fn(),
      verifyCompletedRestoreRegistryPublication: jest.fn(), readRestoreLock: () => reason === 'lock' ? { jobId: job.id } : null });
    expect(await send('/abort')).toMatchObject({ statusCode: 409, body: { code: 'RESTORE_REGISTRY_PROOF_REQUIRED' } });
    expect(read()).toEqual(job);
    expect(fs.readFileSync(uploadPath, 'utf8')).toBe('zip');
  });

  test('typed expiry and replay refuse a missing terminal proof and preserve lock ownership', async () => {
    Object.assign(job, { status: 'applied', mode: 'additive', registryRestoreAuth: { mode: 'additive' }, result: { success: true } });
    save();
    const { send, control, restoreLockState, restoreJobs } = routes();
    restoreLockState.activeJobId = 'another-job';
    await control.cleanupRestoreJobs(Number.MAX_SAFE_INTEGER);
    expect(restoreJobs.has(job.id)).toBe(true);
    restoreLockState.activeJobId = null;
    await control.cleanupRestoreJobs(Number.MAX_SAFE_INTEGER);
    expect(restoreJobs.has(job.id)).toBe(true);
    const lock = acquireRestoreLock(file, job.id);
    expect((await send('/apply', { sha256: job.sha256 })).body.code).toBe('RESTORE_REGISTRY_PROOF_REQUIRED');
    job.registryRestoreAbort = {};
    expect((await send('/apply')).body.code).toBe('RESTORE_JOB_ABORT_CONFLICT');
    expect(readRestoreLock(file)).toEqual(lock);
  });

  test('an invalid upload fence closes before parsing and removes legacy event listeners', async () => {
    const close = jest.fn();
    const parse = jest.fn();
    const { upload: [begin, finish] } = routes({ parseRestoreJobUpload: parse,
      acquireRestoreFenceFn: async () => ({ assertPlacement() { throw new Error('moved'); }, close }) });
    const req = { removeListener: jest.fn() };
    const res = { removeListener: jest.fn(), status: jest.fn().mockReturnThis(), json: jest.fn() };
    await begin(req, res, jest.fn());
    expect(res.status).toHaveBeenCalledWith(503);
    expect(close).toHaveBeenCalledTimes(1);
    expect(parse).not.toHaveBeenCalled();
    expect(req.removeListener).toHaveBeenCalledTimes(1);
    expect(res.removeListener).toHaveBeenCalledTimes(2);
    finish(req, res);
    expect(res.status).toHaveBeenLastCalledWith(400);
    expect(close).toHaveBeenCalledTimes(1);
  });

  test.each([undefined, 503])('a preview availability failure preserves the typed status %s', async status => {
    const archive = await fixture.archiveFor({ files: [], terrariums: [] });
    const { client } = fixture.mountedBackup({ buildRestorePreview: async () => {
      throw Object.assign(new Error('retry later'), { code: 'KEEPER_CONTINUITY_SERVICE_UNAVAILABLE', status });
    } });
    const uploaded = await client.post(base).attach('archive', archive.buffer, 'fixture.zip').expect(201);
    const result = await client.post(`${base}/${uploaded.body.id}/preview`).send({}).expect(status ?? 500);
    expect(result.body.code).toBe('KEEPER_CONTINUITY_SERVICE_UNAVAILABLE');
  });
});
