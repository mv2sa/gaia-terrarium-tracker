'use strict';

const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { Readable } = require('node:stream');
const { createBackupDestinationService } = require('../lib/services/backup-destinations');
const { assessFutureAllocations } = require('../lib/backup-capacity-preflight');
const { identityFromStat } = require('../lib/backup-destination-publication');
const { receiptBytes } = require('../lib/backup-destination-contract');
const { createBackupDestinationSessionCloser } = require('../lib/backup-destination-runtime');
const {
  createMemoryBackupDestinationJournal, prepareService, waitForAttempt, journalAttempt, deliveryPath, removeFixtureRoot
} = require('./helpers/backup-destinations-backend-fixture');

const SOURCE_RELEASE_SUCCESS = Object.freeze({ sourceReleased: true, cleanupComplete: true, reconciliationRequired: false });

test('session closer is idempotent after a successful close and refuses a prior uncertain close', () => {
  const unsafe = new Set();
  let closeCalls = 0;
  const closeSession = createBackupDestinationSessionCloser(unsafe,
    () => Object.assign(new Error('fixed close uncertainty'), { code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' }));
  expect(closeSession({ closeAttempted: true, closeFailed: false }, 'closed')).toBe(true);
  expect(() => closeSession({ closeAttempted: true, closeFailed: true }, 'failed'))
    .toThrow(expect.objectContaining({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' }));
  expect(closeSession({ session: { close() { closeCalls++; } }, closeAttempted: false }, 'success')).toBe(true);
  expect(closeCalls).toBe(1);
  expect(unsafe.size).toBe(0);
});

function journalWithBarrier() {
  const memory = createMemoryBackupDestinationJournal();
  const barriers = new Set();
  return Object.freeze({ ...memory,
    listPending() {
      const rows = new Map(memory.listPending().map(record => [record.attemptId, record]));
      for (const id of barriers) {
        const record = memory.getAttempt(id);
        if (record) rows.set(id, record);
      }
      return [...rows.values()];
    },
    needsSourceReleaseReconciliation(id) { return barriers.has(id); },
    markBarrier(id) { barriers.add(id); },
    clearBarrier(id) { barriers.delete(id); }
  });
}

function createService(fixture, journal, artifactProvider, overrides = {}) {
  return createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider, journal, assessFutureAllocations, config: fixture.configured.config, ...overrides });
}

function seedVerified(fixture, journal, attemptId, idempotencyKey, bytes) {
  const archivePath = deliveryPath(fixture.destination, attemptId, 'zip');
  fs.writeFileSync(archivePath, bytes, { flag: 'wx', mode: 0o600 });
  const record = journalAttempt(fixture, { attemptId, idempotencyKey,
    status: 'verified', phase: 'complete', resumePhase: 'complete', sourceHold: false,
    verifiedAt: 1_800_000_000_000, copiedBytes: bytes.length,
    outputSha256: fixture.sourceProvider.metadata.sha256, outputBytes: bytes.length,
    publishedIdentity: identityFromStat(fs.lstatSync(archivePath)) });
  const receiptPath = deliveryPath(fixture.destination, attemptId, 'receipt.json');
  fs.writeFileSync(receiptPath, receiptBytes(record, '2027-01-15T08:00:00.000Z'), { flag: 'wx', mode: 0o600 });
  return { ...record, receiptIdentity: identityFromStat(fs.lstatSync(receiptPath)) };
}

test('same-attempt release is coalesced and service close waits for the owned provider operation', async () => {
  const bytes = Buffer.from('lifecycle-coalesced-release');
  const journal = journalWithBarrier();
  const fixture = prepareService('lifecycle-source-release', bytes, { journal });
  const attemptId = '00000000-0000-4000-8000-000000000701';
  const key = '00000000-0000-4000-8000-000000000702';
  const record = seedVerified(fixture, journal, attemptId, key, bytes);
  journal.seedAttempt(record); journal.markBarrier(attemptId);
  let releaseCalls = 0, releaseStartedResolve, releaseGateResolve;
  const releaseStarted = new Promise(resolve => { releaseStartedResolve = resolve; });
  const releaseGate = new Promise(resolve => { releaseGateResolve = resolve; });
  const provider = Object.freeze({ acquire: args => fixture.sourceProvider.provider.acquire(args),
    async reconcileSourceRelease(id) {
      releaseCalls++;
      expect(id).toBe(attemptId);
      releaseStartedResolve();
      await releaseGate;
      fs.unlinkSync(fixture.sourceProvider.sourcePath);
      journal.updateAttempt(id, { sourceHold: false });
      journal.clearBarrier(id);
      return SOURCE_RELEASE_SUCCESS;
    } });
  const service = createService(fixture, journal, provider);
  const body = fixture.request({ idempotency_key: key });
  try {
    const first = service.create(fixture.req, body);
    await releaseStarted;
    const second = service.create(fixture.req, body);
    let closeSettled = false;
    const closing = service.close().then(result => { closeSettled = true; return { result }; },
      error => { closeSettled = true; return { error }; });
    await new Promise(resolve => setImmediate(resolve));
    expect(closeSettled).toBe(false);
    expect(await service.status(fixture.req)).toMatchObject({ state: 'reconciliation-required',
      attempts: [{ attempt_id: attemptId, source_release_reconciliation_required: true }] });
    await expect(service.create(fixture.req, body))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN', status: 503 });
    releaseGateResolve();
    const [firstResult, secondResult, closeResult] = await Promise.all([first, second, closing]);
    expect(firstResult).toMatchObject({ status: 'verified', source_release_reconciliation_required: false });
    expect(secondResult).toMatchObject({ attempt_id: attemptId, status: 'verified',
      source_release_reconciliation_required: false });
    expect(closeResult).toEqual({ result: { closed: true, pending: 0 } });
    expect(releaseCalls).toBe(1);
    expect(fs.existsSync(fixture.sourceProvider.sourcePath)).toBe(false);
    expect(await service.status(fixture.req)).toMatchObject({ state: 'available', attempts: [] });
  } finally {
    releaseGateResolve();
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
    bytes.fill(0);
  }
});

test('invalid-handle source cleanup remains owned until delayed release actually settles', async () => {
  const fixture = prepareService('lifecycle-invalid-handle', Buffer.from('invalid handle cleanup gate'));
  const baseProvider = fixture.sourceProvider.provider;
  let releaseStartedResolve, releaseGateResolve, releasePromise;
  const releaseStarted = new Promise(resolve => { releaseStartedResolve = resolve; });
  const releaseGate = new Promise(resolve => { releaseGateResolve = resolve; });
  const provider = Object.freeze({ acquire(args) {
    const handle = baseProvider.acquire(args);
    return Object.freeze({ ...handle, metadata: { ...handle.metadata, sha256: 'c'.repeat(64) },
      release() {
        if (!releasePromise) {
          releasePromise = (async () => {
            await handle.release();
            releaseStartedResolve();
            await releaseGate;
            return { closed: true, released: true };
          })();
        }
        return releasePromise;
      }
    });
  } });
  const service = createService(fixture, fixture.journal, provider);
  try {
    await expect(service.create(fixture.req, fixture.request()))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE', status: 409 });
    await releaseStarted;
    let closeSettled = false;
    const closing = service.close().then(result => { closeSettled = true; return { result }; },
      error => { closeSettled = true; return { error }; });
    await new Promise(resolve => setImmediate(resolve));
    expect(closeSettled).toBe(false);
    expect(fixture.journal.status().attempts).toBe(0);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
    releaseGateResolve();
    await expect(closing).resolves.toEqual({ result: { closed: true, pending: 0 } });
    expect(fixture.sourceProvider.acquisitions).toBe(1);
    await expect(service.create(fixture.req, fixture.request({
      idempotency_key: '00000000-0000-4000-8000-000000000703'
    }))).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN', status: 503 });
  } finally {
    releaseGateResolve();
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('invalid-handle release rejection remains an unsafe drain instead of disappearing', async () => {
  const fixture = prepareService('lifecycle-invalid-handle-release-failure', Buffer.from('release failure gate'));
  const baseProvider = fixture.sourceProvider.provider;
  let releaseStartedResolve, releaseGateResolve;
  const releaseStarted = new Promise(resolve => { releaseStartedResolve = resolve; });
  const releaseGate = new Promise(resolve => { releaseGateResolve = resolve; });
  const provider = Object.freeze({ acquire(args) {
    const handle = baseProvider.acquire(args);
    return Object.freeze({ ...handle, metadata: { ...handle.metadata, sha256: 'd'.repeat(64) },
      async release() {
        await handle.release();
        releaseStartedResolve();
        await releaseGate;
        return { closed: false, released: false };
      }
    });
  } });
  const service = createService(fixture, fixture.journal, provider);
  try {
    await expect(service.create(fixture.req, fixture.request()))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE', status: 409 });
    await releaseStarted;
    let closeSettled = false;
    const closing = service.close().then(result => { closeSettled = true; return { result }; },
      error => { closeSettled = true; return { error }; });
    await new Promise(resolve => setImmediate(resolve));
    expect(closeSettled).toBe(false);
    releaseGateResolve();
    await expect(closing).resolves.toMatchObject({ error: { code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' } });
    expect(fixture.journal.status().attempts).toBe(0);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
    expect(fixture.sourceProvider.acquisitions).toBe(1);
  } finally {
    releaseGateResolve();
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('a null source handle is rejected and its cleanup failure remains owned through shutdown', async () => {
  const fixture = prepareService('lifecycle-null-source-handle', Buffer.from('null source handle'));
  let acquisitions = 0;
  const provider = Object.freeze({ acquire() { acquisitions++; return null; } });
  const service = createService(fixture, fixture.journal, provider);
  try {
    await expect(service.create(fixture.req, fixture.request()))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_SOURCE_UNAVAILABLE', status: 409 });
    await expect(service.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN', status: 503 });
    expect(acquisitions).toBe(1);
    expect(fixture.journal.status().attempts).toBe(0);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
  } finally {
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('active cancellation cleanup is coalesced and service close waits for the real source close', async () => {
  const fixture = prepareService('lifecycle-active-cancel-release', Buffer.from('cancel source release gate'), {
    streamFactory: () => new Readable({ read() {} })
  });
  const baseProvider = fixture.sourceProvider.provider;
  let releaseCalls = 0, releaseStartedResolve, releaseGateResolve, closedPromise;
  const releaseStarted = new Promise(resolve => { releaseStartedResolve = resolve; });
  const releaseGate = new Promise(resolve => { releaseGateResolve = resolve; });
  const provider = Object.freeze({ acquire(args) {
    const handle = baseProvider.acquire(args);
    closedPromise = handle.closed;
    let releasePromise;
    return Object.freeze({ ...handle, release() {
      releaseCalls++;
      if (!releasePromise) releasePromise = (async () => {
        const result = await handle.release();
        releaseStartedResolve();
        await releaseGate;
        return result;
      })();
      return releasePromise;
    } });
  } });
  const service = createService(fixture, fixture.journal, provider);
  try {
    const accepted = await service.create(fixture.req, fixture.request());
    await waitForAttempt(service, fixture.req, accepted.attempt_id, result => result.phase === 'copying');
    const cancelled = await service.cancel(fixture.req, accepted.attempt_id, {});
    expect(cancelled).toMatchObject({ attempt_id: accepted.attempt_id, status: 'cancel-requested' });
    await releaseStarted;
    expect(await service.cancel(fixture.req, accepted.attempt_id, {}))
      .toMatchObject({ attempt_id: accepted.attempt_id, status: 'cancel-requested' });
    expect(releaseCalls).toBe(1);
    let closeSettled = false;
    const closing = service.close().then(result => { closeSettled = true; return { result }; },
      error => { closeSettled = true; return { error }; });
    await new Promise(resolve => setImmediate(resolve));
    expect(closeSettled).toBe(false);
    expect(releaseCalls).toBe(1);
    await expect(closedPromise).resolves.toEqual({ closed: true });
    releaseGateResolve();
    await expect(closing).resolves.toEqual({ result: { closed: true, pending: 0 } });
    expect(await service.get(fixture.req, accepted.attempt_id))
      .toMatchObject({ status: 'cancelled', phase: 'cancelled', reconciliation_required: false });
    expect(fixture.journal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(false);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
    expect(releaseCalls).toBe(1);
  } finally {
    releaseGateResolve();
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('an active cancellation cleanup failure remains unsafe and cannot be reported as a drained close', async () => {
  const fixture = prepareService('lifecycle-active-cancel-release-failure', Buffer.from('cancel release failure'), {
    streamFactory: () => new Readable({ read() {} })
  });
  const baseProvider = fixture.sourceProvider.provider;
  let releaseCalls = 0, releaseStartedResolve, releaseGateResolve;
  const releaseStarted = new Promise(resolve => { releaseStartedResolve = resolve; });
  const releaseGate = new Promise(resolve => { releaseGateResolve = resolve; });
  const provider = Object.freeze({ acquire(args) {
    const handle = baseProvider.acquire(args);
    return Object.freeze({ ...handle, release() {
      releaseCalls++;
      return (async () => {
        await handle.release();
        releaseStartedResolve();
        await releaseGate;
        return { closed: false, released: false };
      })();
    } });
  } });
  const service = createService(fixture, fixture.journal, provider);
  try {
    const accepted = await service.create(fixture.req, fixture.request());
    await waitForAttempt(service, fixture.req, accepted.attempt_id, result => result.phase === 'copying');
    expect(await service.cancel(fixture.req, accepted.attempt_id, {}))
      .toMatchObject({ attempt_id: accepted.attempt_id, status: 'cancel-requested' });
    await releaseStarted;
    let closeSettled = false;
    const closing = service.close().then(result => { closeSettled = true; return { result }; },
      error => { closeSettled = true; return { error }; });
    await new Promise(resolve => setImmediate(resolve));
    expect(closeSettled).toBe(false);
    releaseGateResolve();
    await expect(closing).resolves.toMatchObject({ error: { code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' } });
    expect(releaseCalls).toBe(1);
    expect(await service.get(fixture.req, accepted.attempt_id)).toMatchObject({
      status: 'reconciliation-required', reconciliation_required: true,
      error: { code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' }
    });
    expect(fixture.journal.holdsSourceJob(fixture.sourceProvider.metadata.jobId)).toBe(true);
    expect(fixture.sourceProvider.acquisitions).toBe(1);
  } finally {
    releaseGateResolve();
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('constructor root-close uncertainty remains a failed drain with the actual root descriptor open', async () => {
  const fixture = prepareService('lifecycle-unbound-root-close', Buffer.from('root constructor closure'));
  const opened = [];
  let fstatCalls = 0, closeCalls = 0;
  const failingRootFs = new Proxy(fs, { get(target, key) {
    if (key === 'openSync') return (...args) => {
      const fd = fs.openSync(...args);
      opened.push(fd);
      return fd;
    };
    if (key === 'fstatSync') return (fd, ...args) => {
      if (++fstatCalls === 1) throw new Error('generated root constructor fstat failure');
      return fs.fstatSync(fd, ...args);
    };
    if (key === 'closeSync') return () => {
      closeCalls++;
      throw new Error('generated root constructor close failure');
    };
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const service = createBackupDestinationService({ fs: failingRootFs, path, crypto,
    now: () => 1_800_000_000_000, getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal: fixture.journal, assessFutureAllocations,
    config: { snapshot: () => fixture.configured.snapshot } });
  try {
    await expect(service.create(fixture.req, fixture.request()))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN', status: 503 });
    expect(closeCalls).toBe(1);
    expect(opened).toHaveLength(1);
    expect(fs.fstatSync(opened[0]).isDirectory()).toBe(true);
    expect(fixture.sourceProvider.acquisitions).toBe(0);
    expect(fixture.journal.status().attempts).toBe(0);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
    await expect(service.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN', status: 503 });
  } finally {
    for (const fd of opened) { try { fs.closeSync(fd); } catch (_) {} }
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('unpublished reconciliation consumes a failed root close once and keeps its durable hold', async () => {
  const journal = createMemoryBackupDestinationJournal();
  const fixture = prepareService('lifecycle-reconcile-root-close', Buffer.from('unpublished close evidence'), { journal });
  const record = journalAttempt(fixture, { attemptId: '00000000-0000-4000-8000-000000000713',
    status: 'completion-uncertain', phase: 'temp-create-intent', resumePhase: 'temp-create-intent' });
  journal.seedAttempt(record);
  const opened = [];
  let closeCalls = 0;
  const snapshot = fixture.configured.snapshot;
  const service = createBackupDestinationService({ fs, path, crypto, now: () => 1_800_000_000_000,
    getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal, assessFutureAllocations,
    config: { snapshot: () => snapshot, openDestination(destination) {
      const session = fixture.configured.config.openDestination(destination);
      opened.push(...session.nodes.map(node => node.fd));
      return { ...session, close() { closeCalls++; throw new Error('generated reconciliation root close'); } };
    } } });
  try {
    const result = await service.create(fixture.req, fixture.request());
    expect(result).toMatchObject({ attempt_id: record.attemptId, status: 'reconciliation-required',
      reconciliation_required: true, source: { job_id: record.sourceJobId } });
    expect(journal.getAttempt(record.attemptId).sourceHold).toBe(true);
    await expect(service.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
    expect(closeCalls).toBe(1);
    expect(opened.length).toBeGreaterThan(0);
    expect(opened.every(fd => fs.fstatSync(fd).isDirectory())).toBe(true);
    expect(fixture.sourceProvider.acquisitions).toBe(0);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
  } finally {
    for (const fd of opened) { try { fs.closeSync(fd); } catch (_) {} }
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('a close racing an admitted create joins the create gate before it acquires a source or destination', async () => {
  const fixture = prepareService('lifecycle-create-close-race', Buffer.from('create close race'));
  try {
    const creating = fixture.service.create(fixture.req, fixture.request());
    const closing = fixture.service.close();
    await expect(creating).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_COMPLETION_UNCERTAIN', status: 503 });
    await expect(closing).resolves.toEqual({ closed: true, pending: 0 });
    expect(fixture.journal.status().attempts).toBe(0);
    expect(fixture.sourceProvider.acquisitions).toBe(0);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
  } finally {
    try { await fixture.service.close(); } catch (_) {}
    fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('a failed attempt-root close is retried once only and leaves its actual descriptor unsafe', async () => {
  const journal = createMemoryBackupDestinationJournal();
  const fixture = prepareService('lifecycle-reconcile-root-close-error', Buffer.from('root close repeat'), { journal });
  const record = journalAttempt(fixture, { attemptId: '00000000-0000-4000-8000-000000000721',
    idempotencyKey: '00000000-0000-4000-8000-000000000722', status: 'completion-uncertain',
    phase: 'temp-create-intent', resumePhase: 'temp-create-intent' });
  journal.seedAttempt(record);
  const opened = [];
  let closeCalls = 0;
  const service = createBackupDestinationService({ fs, path, crypto,
    now: () => 1_800_000_000_000, getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal, assessFutureAllocations,
    config: { snapshot: () => fixture.configured.snapshot, openDestination(destination) {
      const session = fixture.configured.config.openDestination(destination);
      opened.push(...session.nodes.map(node => node.fd));
      return { ...session, close() { closeCalls++; throw new Error('generated owned-root close'); } };
    } } });
  try {
    const result = await service.create(fixture.req, fixture.request({ idempotency_key: record.idempotencyKey }));
    expect(result).toMatchObject({ attempt_id: record.attemptId, status: 'reconciliation-required',
      reconciliation_required: true, error: { code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' } });
    expect(closeCalls).toBe(1);
    expect(opened.length).toBeGreaterThan(0);
    expect(opened.every(fd => fs.fstatSync(fd).isDirectory())).toBe(true);
    expect(journal.getAttempt(record.attemptId).sourceHold).toBe(true);
    expect(fixture.sourceProvider.acquisitions).toBe(0);
    await expect(service.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
  } finally {
    for (const fd of opened) { try { fs.closeSync(fd); } catch (_) {} }
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('a journal-start failure plus an uncertain root close preserves the created attempt and hold', async () => {
  const baseJournal = createMemoryBackupDestinationJournal();
  const fixture = prepareService('lifecycle-create-journal-root-close', Buffer.from('journal and root close faults'), {
    journal: baseJournal
  });
  let firstUpdate = true, closeCalls = 0;
  const journal = { ...baseJournal, updateAttempt(id, patch) {
    if (firstUpdate && patch.phase === 'source-acquired') {
      firstUpdate = false;
      throw new Error('generated initial attempt update');
    }
    return baseJournal.updateAttempt(id, patch);
  } };
  const opened = [];
  const service = createBackupDestinationService({ fs, path, crypto,
    now: () => 1_800_000_000_000, getOwner: req => req?.actor || null, isOwnerLive: () => true,
    artifactProvider: fixture.sourceProvider.provider, journal, assessFutureAllocations,
    config: { snapshot: () => fixture.configured.snapshot, openDestination(destination) {
      const session = fixture.configured.config.openDestination(destination);
      opened.push(...session.nodes.map(node => node.fd));
      return { ...session, close() { closeCalls++; throw new Error('generated admission root close'); } };
    } } });
  try {
    const result = await service.create(fixture.req, fixture.request());
    expect(result).toMatchObject({ status: 'reconciliation-required', reconciliation_required: true,
      error: { code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' } });
    expect(journal.getAttempt(result.attempt_id)).toMatchObject({ status: 'reconciliation-required', sourceHold: true });
    expect(closeCalls).toBe(1);
    expect(opened.length).toBeGreaterThan(0);
    expect(opened.every(fd => fs.fstatSync(fd).isDirectory())).toBe(true);
    expect(fixture.sourceProvider.acquisitions).toBe(1);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
    await expect(service.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
  } finally {
    for (const fd of opened) { try { fs.closeSync(fd); } catch (_) {} }
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('an Owner loss before consumer admission keeps an unbound root-close failure in the drain state', async () => {
  const fixture = prepareService('lifecycle-owner-root-close', Buffer.from('owner root close gate'));
  const opened = [];
  let ownerChecks = 0, closeCalls = 0;
  const service = createBackupDestinationService({ fs, path, crypto,
    now: () => 1_800_000_000_000, getOwner: req => req?.actor || null,
    isOwnerLive: () => ++ownerChecks === 1,
    artifactProvider: fixture.sourceProvider.provider, journal: fixture.journal, assessFutureAllocations,
    config: { snapshot: () => fixture.configured.snapshot, openDestination(destination) {
      const session = fixture.configured.config.openDestination(destination);
      opened.push(...session.nodes.map(node => node.fd));
      return { ...session, close() { closeCalls++; throw new Error('generated unbound root close'); } };
    } } });
  try {
    await expect(service.create(fixture.req, fixture.request()))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN', status: 503 });
    expect(ownerChecks).toBe(2);
    expect(closeCalls).toBe(1);
    expect(opened.length).toBeGreaterThan(0);
    expect(opened.every(fd => fs.fstatSync(fd).isDirectory())).toBe(true);
    expect(fixture.sourceProvider.acquisitions).toBe(0);
    expect(fixture.journal.status().attempts).toBe(0);
    await expect(service.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
  } finally {
    for (const fd of opened) { try { fs.closeSync(fd); } catch (_) {} }
    try { await service.close(); } catch (_) {}
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('new same-key POST races coalesce before source admission into one attempt and one copy', async () => {
  const fixture = prepareService('lifecycle-create-idempotency-race', Buffer.from('one create under pressure'));
  try {
    const body = fixture.request();
    const first = fixture.service.create(fixture.req, body);
    const second = fixture.service.create(fixture.req, body);
    const [acceptedFirst, acceptedSecond] = await Promise.all([first, second]);
    expect(acceptedSecond.attempt_id).toBe(acceptedFirst.attempt_id);
    expect(await waitForAttempt(fixture.service, fixture.req, acceptedFirst.attempt_id))
      .toMatchObject({ status: 'verified', phase: 'complete' });
    expect(fixture.journal.status().attempts).toBe(1);
    expect(fixture.sourceProvider.acquisitions).toBe(1);
    expect(fs.readdirSync(fixture.destination).filter(name => name.endsWith('.zip')))
      .toEqual([`backup-delivery-${acceptedFirst.attempt_id}.zip`]);
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});

test('a cancel queued behind same-attempt reconciliation applies after its copy becomes active', async () => {
  const journal = createMemoryBackupDestinationJournal();
  const fixture = prepareService('lifecycle-cancel-queued-reconcile', Buffer.from('queued cancellation bytes'), {
    journal,
    streamFactory: () => {
      let sent = false;
      return new Readable({ read() { if (!sent) { sent = true; this.push(Buffer.from('queued')); } } });
    }
  });
  const record = journalAttempt(fixture, { attemptId: '00000000-0000-4000-8000-000000000711',
    idempotencyKey: '00000000-0000-4000-8000-000000000712', status: 'accepted',
    phase: 'source-acquired', resumePhase: 'source-acquired' });
  journal.seedAttempt(record);
  try {
    const replay = fixture.service.create(fixture.req, fixture.request({ idempotency_key: record.idempotencyKey }));
    const cancel = fixture.service.cancel(fixture.req, record.attemptId, {});
    const [accepted, requested] = await Promise.all([replay, cancel]);
    expect(accepted.attempt_id).toBe(record.attemptId);
    expect(requested).toMatchObject({ attempt_id: record.attemptId, status: 'cancel-requested' });
    expect(await waitForAttempt(fixture.service, fixture.req, record.attemptId))
      .toMatchObject({ status: 'cancelled', phase: 'cancelled' });
    expect(journal.status().attempts).toBe(1);
    expect(journal.holdsSourceJob(record.sourceJobId)).toBe(false);
    expect(fs.readdirSync(fixture.destination)).toEqual([]);
    expect(fixture.sourceProvider.acquisitions).toBe(1);
  } finally {
    await fixture.service.close(); fixture.sourceProvider.close(); removeFixtureRoot(fixture.root);
  }
});
