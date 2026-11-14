'use strict';

const { Transform, Readable } = require('node:stream');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { INDEX_FILE } = require('../lib/backup-destination-journal');
const {
  JOB_ID, OWNER, MANAGED_SELECTION, prepareDurableBackend, createDurableSource,
  createDurableService, durableRequest, waitForDurableAttempt, seedDurableVerifiedAttempt,
  seedDurableUnpublishedAttempt,
  restartDurableProvider, cleanupDurableFixture
} = require('./helpers/backup-destinations-durable-fixture');

jest.setTimeout(30_000);

const ATTEMPT_A = '00000000-0000-4000-8000-000000000901';
const ATTEMPT_B = '00000000-0000-4000-8000-000000000902';
const NONCE_A = '00000000-0000-4000-8000-000000000911';
const NONCE_B = '00000000-0000-4000-8000-000000000912';

function observeProvider(artifacts, wrapLease = lease => lease) {
  const observed = { acquireCalls: 0, releaseCalls: 0, sourceReleaseCalls: 0, leases: [] };
  const provider = Object.freeze({
    acquire(args) {
      observed.acquireCalls++;
      const lease = artifacts.acquire(args);
      const decorated = wrapLease(lease, observed);
      observed.leases.push(decorated);
      return decorated;
    },
    reconcileSourceRelease(attemptId) {
      observed.sourceReleaseCalls++;
      return artifacts.reconcileSourceRelease(attemptId);
    }
  });
  return { provider, observed };
}

function sourceDescriptorFs() {
  const sourcePaths = new Set(), open = new Set(), closed = [];
  let readCalls = 0;
  const fsImpl = new Proxy(fs, { get(target, key) {
    const value = target[key];
    if (key === 'readFileSync') return (filePath, ...args) => {
      try { if (sourcePaths.has(target.realpathSync(filePath))) readCalls++; } catch (_) {}
      return target.readFileSync(filePath, ...args);
    };
    if (key === 'readSync') return (fd, ...args) => {
      try { if (sourcePaths.has(target.realpathSync(`/proc/self/fd/${fd}`))) readCalls++; } catch (_) {}
      return target.readSync(fd, ...args);
    };
    if (key === 'openSync') return (...args) => {
      const fd = target.openSync(...args);
      try { if (sourcePaths.has(target.realpathSync(`/proc/self/fd/${fd}`))) open.add(fd); } catch (_) {}
      return fd;
    };
    if (key === 'closeSync') return fd => {
      const tracked = open.has(fd);
      const result = target.closeSync(fd);
      if (tracked) { open.delete(fd); closed.push(fd); }
      return result;
    };
    if (key === 'close') return (fd, callback) => target.close(fd, error => {
      if (!error && open.delete(fd)) closed.push(fd);
      if (callback) callback(error);
    });
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  return { fsImpl, sourcePaths, open, closed,
    get readCalls() { return readCalls; },
    track(sourcePath) { sourcePaths.add(fs.realpathSync(sourcePath)); },
    reset() { open.clear(); closed.length = 0; readCalls = 0; } };
}

function observeJournal(journal, beforePersist = () => {}) {
  const calls = { updateAttempt: [], reconcileAttempt: [] };
  return { calls, journal: Object.freeze({ ...journal,
    updateAttempt(id, patch) { calls.updateAttempt.push({ id, patch: { ...patch } }); beforePersist(id, patch); return journal.updateAttempt(id, patch); },
    reconcileAttempt(id, patch) { calls.reconcileAttempt.push({ id, patch: { ...patch } }); return journal.reconcileAttempt(id, patch); }
  }) };
}

function makeTransformLease(lease, observed) {
  const stream = new Transform({ transform(chunk, _encoding, callback) {
    const changed = Buffer.from(chunk);
    if (changed.length) changed[0] ^= 0x01;
    callback(null, changed);
  } });
  lease.stream.pipe(stream);
  return Object.freeze({ ...lease, stream,
    release() { observed.releaseCalls++; return lease.release(); } });
}

function makeStalledLease(lease, observed) {
  const stream = new Readable({ read() {} });
  return Object.freeze({ ...lease, stream,
    release() { observed.releaseCalls++; stream.destroy(); return lease.release(); } });
}

function newRequest(fixture, source, destination, idempotencyKey) {
  return durableRequest(fixture, source, destination, idempotencyKey);
}

function destinationFile(fixture, destination, attemptId, suffix) {
  return path.join(destination.root, `backup-delivery-${attemptId}.${suffix}`);
}

function cleanup(service, fixture, { consumersKnownClosed = false } = {}) {
  return (async () => {
    let drained = false;
    try { await service?.close(); drained = true; } catch (_) {}
    if (drained || consumersKnownClosed) cleanupDurableFixture(fixture);
  })();
}

function countingCrypto() {
  const counts = { createHash: 0 };
  const cryptoImpl = new Proxy(crypto, { get(target, key) {
    const value = target[key];
    if (key === 'createHash') return (...args) => { counts.createHash++; return value.apply(target, args); };
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  return { cryptoImpl, counts };
}

test('real plain source copies to independently verified archive and receipt, then same-nonce release preserves the destination', async () => {
  const tracker = sourceDescriptorFs();
  const fixture = prepareDurableBackend('plain-service-copy', { fsImpl: tracker.fsImpl });
  const source = await createDurableSource(fixture, { jobId: JOB_ID, kind: 'plain' });
  tracker.track(source.archive.path);
  const independentBytes = fs.readFileSync(source.archive.path);
  const expected = { bytes: independentBytes.length,
    sha256: crypto.createHash('sha256').update(independentBytes).digest('hex') };
  independentBytes.fill(0);
  tracker.reset();
  const { provider, observed } = observeProvider(fixture.artifacts, (lease, calls) =>
    Object.freeze({ ...lease, release() { calls.releaseCalls++; return lease.release(); } }));
  const service = createDurableService(fixture, { artifactProvider: provider });
  const req = { actor: OWNER }, destination = fixture.destinations[0];
  const body = newRequest(fixture, source, destination, NONCE_A);
  try {
    const accepted = await service.create(req, body);
    const complete = await waitForDurableAttempt(service, req, accepted.attempt_id);
    expect(complete).toMatchObject({ attempt_id: accepted.attempt_id, status: 'verified',
      phase: 'complete', source: { job_id: JOB_ID, bytes: expected.bytes },
      receipt: { attempt_id: accepted.attempt_id, bytes: expected.bytes, sha256: expected.sha256 } });
    const archivePath = destinationFile(fixture, destination, accepted.attempt_id, 'zip');
    const receiptPath = destinationFile(fixture, destination, accepted.attempt_id, 'receipt.json');
    const copied = fs.readFileSync(archivePath);
    expect({ bytes: copied.length, sha256: crypto.createHash('sha256').update(copied).digest('hex') }).toEqual(expected);
    copied.fill(0);
    const record = fixture.journal.getAttempt(accepted.attempt_id);
    const receipt = fs.readFileSync(receiptPath);
    expect(receipt.toString('utf8')).toContain('"outcome":"verified"');
    expect(receipt.toString('utf8')).not.toContain(fixture.stagingDir);
    expect(require('../lib/backup-destination-contract').validateReceiptBytes(receipt, record))
      .toMatchObject({ attempt_id: accepted.attempt_id, sha256: expected.sha256, bytes: expected.bytes });
    receipt.fill(0);
    expect(fs.existsSync(source.archive.path)).toBe(true);
    expect(await Promise.all(observed.leases.map(lease => lease.closed))).toEqual([
      expect.objectContaining({ closed: true })
    ]);
    expect(tracker.open.size).toBe(0);

    const released = await service.create(req, body);
    expect(released).toMatchObject({ attempt_id: accepted.attempt_id, status: 'verified',
      reconciliation_required: false, source_release_reconciliation_required: false });
    expect(observed.acquireCalls).toBe(1);
    expect(observed.sourceReleaseCalls).toBe(1);
    expect(fs.existsSync(source.archive.path)).toBe(false);
    expect(fs.existsSync(archivePath)).toBe(true);
    expect(fs.existsSync(receiptPath)).toBe(true);
    expect(await service.get(req, accepted.attempt_id)).toMatchObject({ status: 'verified',
      reconciliation_required: false, source_release_reconciliation_required: false });
  } finally { await cleanup(service, fixture, { consumersKnownClosed: tracker.open.size === 0 }); }
});

test('generated managed artifact copies through the real manager and preserves its archive and receipt after release', async () => {
  const fixture = prepareDurableBackend('real-managed-service-copy');
  const source = await createDurableSource(fixture, { jobId: JOB_ID, kind: 'managed',
    selection: MANAGED_SELECTION });
  const independentBytes = fs.readFileSync(source.archive.path);
  const expected = { bytes: independentBytes.length,
    sha256: crypto.createHash('sha256').update(independentBytes).digest('hex') };
  independentBytes.fill(0);
  const { provider, observed } = observeProvider(fixture.artifacts);
  const service = createDurableService(fixture, { artifactProvider: provider });
  const req = { actor: OWNER }, destination = fixture.destinations[0];
  const body = durableRequest(fixture, source, destination, NONCE_A);
  try {
    const accepted = await service.create(req, body);
    const verified = await waitForDurableAttempt(service, req, accepted.attempt_id);
    expect(verified).toMatchObject({ status: 'verified', phase: 'complete',
      source: { job_id: JOB_ID, bytes: expected.bytes } });
    const record = fixture.journal.getAttempt(accepted.attempt_id);
    expect(record).toMatchObject({ sourceKind: 'managed', sourceSelection: MANAGED_SELECTION,
      outputBytes: expected.bytes, outputSha256: expected.sha256 });
    const archivePath = destinationFile(fixture, destination, accepted.attempt_id, 'zip');
    const receiptPath = destinationFile(fixture, destination, accepted.attempt_id, 'receipt.json');
    const copied = fs.readFileSync(archivePath);
    expect({ bytes: copied.length, sha256: crypto.createHash('sha256').update(copied).digest('hex') }).toEqual(expected);
    copied.fill(0);
    expect(fs.existsSync(source.archive.path)).toBe(true);
    expect(await Promise.all(observed.leases.map(lease => lease.closed))).toEqual([
      expect.objectContaining({ closed: true })
    ]);

    const released = await service.create(req, body);
    expect(released).toMatchObject({ attempt_id: accepted.attempt_id, status: 'verified',
      reconciliation_required: false, source_release_reconciliation_required: false });
    expect(observed.acquireCalls).toBe(1);
    expect(observed.sourceReleaseCalls).toBe(1);
    expect(fs.existsSync(source.archive.path)).toBe(false);
    expect(fs.existsSync(archivePath)).toBe(true);
    expect(fs.existsSync(receiptPath)).toBe(true);
  } finally { await cleanup(service, fixture); }
});

test('real prepublication digest failure cleans only its owned destination temp after actual source closure', async () => {
  const tracker = sourceDescriptorFs();
  const fixture = prepareDurableBackend('plain-live-failure', { fsImpl: tracker.fsImpl });
  const source = await createDurableSource(fixture, { jobId: JOB_ID, kind: 'plain' });
  tracker.track(source.archive.path); tracker.reset();
  const { provider: observedProvider, observed } = observeProvider(fixture.artifacts, makeTransformLease);
  const observedJournal = observeJournal(fixture.journal);
  const service = createDurableService(fixture, { artifactProvider: observedProvider,
    journal: observedJournal.journal });
  const req = { actor: OWNER }, destination = fixture.destinations[0];
  try {
    const accepted = await service.create(req, newRequest(fixture, source, destination, NONCE_A));
    const failed = await waitForDurableAttempt(service, req, accepted.attempt_id);
    expect(failed).toMatchObject({ attempt_id: accepted.attempt_id, status: 'failed',
      error: { code: 'BACKUP_DELIVERY_SOURCE_MISMATCH' } });
    await expect(observed.leases[0].closed).resolves.toMatchObject({ closed: true });
    expect(tracker.open.size).toBe(0);
    expect(observed.acquireCalls).toBe(1);
    expect(observed.releaseCalls).toBe(1);
    expect(observedJournal.calls.updateAttempt.length).toBeGreaterThan(0);
    expect(observedJournal.calls.reconcileAttempt).toHaveLength(0);
    expect(fs.existsSync(source.archive.path)).toBe(true);
    expect(fs.readdirSync(destination.root)).toEqual([]);
    expect(fixture.journal.getAttempt(accepted.attempt_id)).toMatchObject({ status: 'failed',
      copiedBytes: source.archive.size });
  } finally { await cleanup(service, fixture, { consumersKnownClosed: tracker.open.size === 0 }); }
});

test('real live cancellation waits for the provider descriptor to close and uses updateAttempt, not reconciliation', async () => {
  const tracker = sourceDescriptorFs();
  const fixture = prepareDurableBackend('plain-live-cancel', { fsImpl: tracker.fsImpl });
  const source = await createDurableSource(fixture, { jobId: JOB_ID, kind: 'plain' });
  tracker.track(source.archive.path); tracker.reset();
  const { provider: observedProvider, observed } = observeProvider(fixture.artifacts, makeStalledLease);
  const observedJournal = observeJournal(fixture.journal);
  const service = createDurableService(fixture, { artifactProvider: observedProvider,
    journal: observedJournal.journal });
  const req = { actor: OWNER }, destination = fixture.destinations[0];
  try {
    const accepted = await service.create(req, newRequest(fixture, source, destination, NONCE_A));
    await waitForDurableAttempt(service, req, accepted.attempt_id, attempt => attempt.phase === 'copying');
    const requested = await service.cancel(req, accepted.attempt_id, {});
    expect(requested).toMatchObject({ attempt_id: accepted.attempt_id, status: 'cancel-requested' });
    const cancelled = await waitForDurableAttempt(service, req, accepted.attempt_id);
    expect(cancelled).toMatchObject({ attempt_id: accepted.attempt_id, status: 'cancelled', phase: 'cancelled' });
    await expect(observed.leases[0].closed).resolves.toMatchObject({ closed: true });
    expect(tracker.open.size).toBe(0);
    expect(observed.releaseCalls).toBe(1);
    expect(observedJournal.calls.updateAttempt.some(item => item.patch.status === 'cancel-requested')).toBe(true);
    expect(observedJournal.calls.updateAttempt.some(item => item.patch.status === 'cancelled')).toBe(true);
    expect(observedJournal.calls.reconcileAttempt).toHaveLength(0);
    expect(fixture.journal.getAttempt(accepted.attempt_id)).toMatchObject({
      status: 'cancelled', sourceHold: false, copiedBytes: expect.any(Number)
    });
    expect(fs.existsSync(source.archive.path)).toBe(true);
    expect(fs.readdirSync(destination.root)).toEqual([]);
  } finally { await cleanup(service, fixture); }
});

test.each([
  ['failed', 'create'],
  ['cancelled', 'cancel'],
  ['cancelled', 'create']
])('uncertain unpublished %s recovery via %s preserves the monotonic copied-byte checkpoint', async (outcome, operation) => {
  const tracker = sourceDescriptorFs();
  const fixture = prepareDurableBackend(`real-unpublished-${outcome}-recovery`, { fsImpl: tracker.fsImpl });
  const source = await createDurableSource(fixture, { jobId: JOB_ID, kind: 'plain' });
  tracker.track(source.archive.path); tracker.reset();
  const attempt = seedDurableUnpublishedAttempt(fixture, source, { attemptId: ATTEMPT_A, idempotencyKey: NONCE_A,
    status: 'completion-uncertain', phase: outcome === 'cancelled' ? 'cancel-requested' : 'copying',
    copiedBytes: Math.min(37, source.archive.size) });
  const { provider, observed } = observeProvider(fixture.artifacts);
  const service = createDurableService(fixture, { artifactProvider: provider });
  const req = { actor: OWNER }, body = newRequest(fixture, source, fixture.destinations[0], NONCE_A);
  try {
    if (operation === 'cancel') {
      const cancelled = await service.cancel(req, attempt.attemptId, {});
      expect(cancelled).toMatchObject({ attempt_id: attempt.attemptId, status: 'cancelled',
        copied_bytes: attempt.copiedBytes });
      expect(fixture.journal.getAttempt(attempt.attemptId).sourceHold).toBe(true);
      expect(fs.existsSync(source.archive.path)).toBe(true);
      expect(fixture.artifacts.canRetainSourceAtShutdown(source.job.id)).toBe(true);
    } else {
      const failed = await service.create(req, body);
      expect(failed).toMatchObject({ attempt_id: attempt.attemptId, status: outcome,
        copied_bytes: attempt.copiedBytes });
    }
    const terminal = await service.create(req, body);
    expect(terminal).toMatchObject({ attempt_id: attempt.attemptId, status: outcome,
      copied_bytes: attempt.copiedBytes, reconciliation_required: false,
      source_release_reconciliation_required: false });
    expect(fixture.journal.getAttempt(attempt.attemptId)).toMatchObject({ status: outcome,
      copiedBytes: attempt.copiedBytes, sourceHold: false });
    expect(await Promise.all(observed.leases.map(lease => lease.closed))).toEqual([]);
    expect(fs.readdirSync(fixture.destinations[0].root)).toEqual([]);
    expect(fs.existsSync(source.archive.path)).toBe(false);
    expect(tracker.open.size).toBe(0);
  } finally { await cleanup(service, fixture); }
});

test('a failed second verified HOLD write leaves the first verified source HOLD durable', async () => {
  let attemptId = null, stagingDir = null, injected = false;
  const terminalWrites = [], firstHoldAtFault = [];
  let resolveFaultObserved;
  const faultObserved = new Promise(resolve => { resolveFaultObserved = resolve; });
  const faultFs = new Proxy(fs, { get(target, key) {
    if (key === 'renameSync') return (from, to) => {
      if (path.basename(String(to)) === INDEX_FILE && attemptId) {
        const index = JSON.parse(fs.readFileSync(from, 'utf8'));
        const record = index.attempts.find(item => item.attemptId === attemptId);
        if (record?.status === 'verified' && record.phase === 'complete') {
          terminalWrites.push(record.sourceHold);
          if (record.sourceHold === false && !injected) {
            const persisted = JSON.parse(fs.readFileSync(path.join(stagingDir, INDEX_FILE), 'utf8'));
            const persistedRecord = persisted.attempts.find(item => item.attemptId === attemptId);
            firstHoldAtFault.push(persistedRecord);
            injected = true;
            resolveFaultObserved({ attemptedRecord: record, persistedRecord });
            throw Object.assign(new Error('generated second HOLD write failure'), { code: 'EIO' });
          }
        }
      }
      return target.renameSync(from, to);
    };
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const tracker = sourceDescriptorFs();
  const combinedFs = new Proxy(faultFs, { get(target, key) {
    if (key === 'openSync' || key === 'closeSync' || key === 'close') return Reflect.get(tracker.fsImpl, key);
    const value = target[key];
    return typeof value === 'function' ? value.bind(target) : value;
  } });
  const fixture = prepareDurableBackend('plain-two-write-hold-fault', { fsImpl: combinedFs });
  stagingDir = fixture.stagingDir;
  const source = await createDurableSource(fixture, { jobId: JOB_ID, kind: 'plain' });
  tracker.track(source.archive.path); tracker.reset();
  const leases = [];
  const provider = Object.freeze({ acquire(args) {
    attemptId = args.consumerId;
    const lease = fixture.artifacts.acquire(args);
    leases.push(lease);
    return lease;
  }, reconcileSourceRelease: id => fixture.artifacts.reconcileSourceRelease(id) });
  const service = createDurableService(fixture, { artifactProvider: provider, fsImpl: combinedFs });
  const req = { actor: OWNER };
  try {
    const accepted = await service.create(req, newRequest(fixture, source, fixture.destinations[0], NONCE_A));
    const observedFault = await faultObserved;
    expect(observedFault.attemptedRecord).toMatchObject({ attemptId: accepted.attempt_id,
      status: 'verified', phase: 'complete', sourceHold: false });
    expect(observedFault.persistedRecord).toMatchObject({ attemptId: accepted.attempt_id,
      status: 'verified', phase: 'complete', sourceHold: true });
    expect(terminalWrites.slice(0, 2)).toEqual([true, false]);
    expect(firstHoldAtFault[0]).toMatchObject({ status: 'verified', phase: 'complete', sourceHold: true });
    await expect(leases[0].closed).resolves.toMatchObject({ closed: true });
    expect(tracker.open.size).toBe(0);

    // The second index image failed only after verified/HOLD was the durable on-disk state.
    await expect(service.close()).rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CLOSE_UNCERTAIN' });
    expect(injected).toBe(true);
    expect(terminalWrites.slice(0, 2)).toEqual([true, false]);
    const index = JSON.parse(fs.readFileSync(path.join(fixture.stagingDir, INDEX_FILE), 'utf8'));
    const persisted = index.attempts.find(item => item.attemptId === attemptId);
    expect(persisted).toMatchObject({ sourceHold: true });
    expect(['verified', 'completion-uncertain', 'reconciliation-required']).toContain(persisted.status);
    expect(fs.existsSync(source.archive.path)).toBe(true);
    expect(fs.readdirSync(fixture.destinations[0].root)).toEqual(expect.arrayContaining([
      `backup-delivery-${attemptId}.zip`, `backup-delivery-${attemptId}.receipt.json`
    ]));
  } finally { await cleanup(service, fixture, { consumersKnownClosed: tracker.open.size === 0 }); }
});

test.each([['released-record restart barrier', false], ['verified durable HOLD', true]])(
  '%s is cleaned by exact same-nonce POST with an empty jobs Map', async (_label, sourceHold) => {
  const fixture = prepareDurableBackend(`plain-${_label.replace(/ /g, '-')}`);
  const source = await createDurableSource(fixture, { jobId: JOB_ID, kind: 'plain' });
  const tracker = sourceDescriptorFs();
  tracker.track(source.archive.path);
  const attempt = seedDurableVerifiedAttempt(fixture, source, { attemptId: ATTEMPT_A, idempotencyKey: NONCE_A,
    sourceHold });
  expect(fixture.journal.needsSourceReleaseReconciliation(attempt.attemptId)).toBe(true);
  const restarted = restartDurableProvider(fixture, { jobs: new Map(), fsImpl: tracker.fsImpl });
  tracker.reset();
  const counters = { release: 0, acquire: 0 };
  const { cryptoImpl, counts: hashCounts } = countingCrypto();
  const provider = Object.freeze({ acquire(args) { counters.acquire++; return restarted.artifacts.acquire(args); },
    reconcileSourceRelease(id) { counters.release++; return restarted.artifacts.reconcileSourceRelease(id); } });
  const service = createDurableService(fixture, { artifactProvider: provider, journal: restarted.journal, cryptoImpl,
    fsImpl: tracker.fsImpl,
    isOwnerLive: actor => actor.authorityRevision === OWNER.authorityRevision });
  const req = { actor: OWNER }, body = newRequest(fixture, source, fixture.destinations[0], NONCE_A);
  const staleReq = { actor: { ...OWNER, authorityRevision: OWNER.authorityRevision - 1 } };
  const readsBefore = counters.release;
  try {
    expect(restarted.jobs.size).toBe(0);
    const beforeGetHashes = { ...hashCounts };
    expect(await service.status(req)).toMatchObject({ state: 'reconciliation-required',
      attempts: [expect.objectContaining({ attempt_id: attempt.attemptId,
        source_release_reconciliation_required: true })] });
    expect(await service.get(req, attempt.attemptId)).toMatchObject({
      reconciliation_required: true, source_release_reconciliation_required: true
    });
    expect(counters.release).toBe(readsBefore);
    expect(hashCounts).toEqual(beforeGetHashes);
    expect(tracker.readCalls).toBe(0);
    expect(tracker.open.size).toBe(0);
    expect(tracker.closed).toHaveLength(0);
    expect(fs.existsSync(source.archive.path)).toBe(true);

    await expect(service.create({ actor: null }, body))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_AUTHORITY_REQUIRED' });
    await expect(service.create(staleReq, body))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_AUTHORITY_REQUIRED' });
    await expect(service.create(req, { ...body, sha256: 'f'.repeat(64) }))
      .rejects.toMatchObject({ code: 'BACKUP_DELIVERY_CONFLICT' });
    expect(counters.release).toBe(readsBefore);

    const cleaned = await service.create(req, body);
    expect(cleaned).toMatchObject({ attempt_id: attempt.attemptId, status: 'verified',
      reconciliation_required: false, source_release_reconciliation_required: false });
    expect(counters.acquire).toBe(0);
    expect(counters.release).toBeGreaterThan(0);
    expect(fs.existsSync(source.archive.path)).toBe(false);
    expect(fs.existsSync(destinationFile(fixture, fixture.destinations[0], attempt.attemptId, 'zip'))).toBe(true);
    expect(fs.existsSync(destinationFile(fixture, fixture.destinations[0], attempt.attemptId, 'receipt.json'))).toBe(true);
    expect(await service.get(req, attempt.attemptId)).toMatchObject({
      status: 'verified', reconciliation_required: false, source_release_reconciliation_required: false
    });
  } finally { await cleanup(service, fixture); }
});

test.each(['removed-config', 'unavailable-config', 'foreign-root-identity', 'persistent-destination-read-fault'])(
  '%s refuses source cleanup and retains the real released-record HOLD', async mode => {
    const fixture = prepareDurableBackend(`real-release-refusal-${mode}`);
    const source = await createDurableSource(fixture, { jobId: JOB_ID, kind: 'plain' });
    const attempt = seedDurableVerifiedAttempt(fixture, source, { attemptId: ATTEMPT_A,
      idempotencyKey: NONCE_A, sourceHold: false });
    let config = fixture.config;
    let fsImpl = fixture.fs;
    if (mode === 'removed-config') {
      const current = fixture.config.snapshot();
      config = { snapshot: () => ({ ...current, destinations: [] }) };
    } else if (mode === 'unavailable-config') {
      config = { snapshot() { throw new Error('generated unavailable destination registry'); } };
    } else if (mode === 'foreign-root-identity') {
      const current = fixture.config.snapshot();
      config = { snapshot: () => ({ ...current, destinations: current.destinations.map(destination => ({
        ...destination, identity: { ...destination.identity, ino: destination.identity.ino + 1 }
      })) }) };
    } else {
      fsImpl = new Proxy(fixture.fs, { get(target, key) {
        if (key === 'openSync') return (filePath, ...args) => {
          if (typeof filePath === 'string' && filePath.endsWith(`backup-delivery-${attempt.attemptId}.zip`)) {
            throw Object.assign(new Error('generated persistent destination read fault'), { code: 'EIO' });
          }
          return target.openSync(filePath, ...args);
        };
        const value = target[key];
        return typeof value === 'function' ? value.bind(target) : value;
      } });
    }
    const restarted = restartDurableProvider(fixture, { jobs: new Map(), fsImpl });
    let releaseCalls = 0;
    const provider = Object.freeze({ acquire(args) { return restarted.artifacts.acquire(args); },
      reconcileSourceRelease(id) { releaseCalls++; return restarted.artifacts.reconcileSourceRelease(id); } });
    const service = createDurableService(fixture, { artifactProvider: provider, journal: restarted.journal,
      config, fsImpl });
    const req = { actor: OWNER }, body = durableRequest(fixture, source, fixture.destinations[0], NONCE_A);
    try {
      const refused = await service.create(req, body);
      expect(refused).toMatchObject({ attempt_id: attempt.attemptId, status: 'verified',
        reconciliation_required: true, source_release_reconciliation_required: true });
      expect(releaseCalls).toEqual(mode === 'persistent-destination-read-fault' ? expect.any(Number) : 0);
      expect(restarted.journal.needsSourceReleaseReconciliation(attempt.attemptId)).toBe(true);
      expect(fs.existsSync(source.archive.path)).toBe(true);
      expect(fs.existsSync(destinationFile(fixture, fixture.destinations[0], attempt.attemptId, 'zip'))).toBe(true);
      expect(fs.existsSync(destinationFile(fixture, fixture.destinations[0], attempt.attemptId, 'receipt.json'))).toBe(true);
      const releaseCallsBeforeGet = releaseCalls;
      expect(await service.get(req, attempt.attemptId)).toMatchObject({
        reconciliation_required: true, source_release_reconciliation_required: true
      });
      expect(releaseCalls).toBe(releaseCallsBeforeGet);
    } finally { await cleanup(service, fixture); }
  });

test('plain absent A releases only its own namespace while managed B remains held for the same job ID', async () => {
  const fixture = prepareDurableBackend('real-plain-absent-managed-held', { destinationCount: 2 });
  const plain = await createDurableSource(fixture, { jobId: JOB_ID, kind: 'plain' });
  const managed = await createDurableSource(fixture, { jobId: JOB_ID, kind: 'managed',
    selection: MANAGED_SELECTION });
  seedDurableVerifiedAttempt(fixture, plain, { attemptId: ATTEMPT_A, idempotencyKey: NONCE_A,
    destination: fixture.destinations[0], sourceHold: false });
  seedDurableVerifiedAttempt(fixture, managed, { attemptId: ATTEMPT_B, idempotencyKey: NONCE_B,
    destination: fixture.destinations[1], sourceHold: false });
  const restarted = restartDurableProvider(fixture, { jobs: new Map() });
  expect(restarted.journal.needsSourceReleaseReconciliation(ATTEMPT_A)).toBe(true);
  expect(restarted.journal.needsSourceReleaseReconciliation(ATTEMPT_B)).toBe(true);
  fs.unlinkSync(plain.archive.path);
  const calls = { acquire: 0, release: 0 };
  const provider = Object.freeze({ acquire(args) { calls.acquire++; return restarted.artifacts.acquire(args); },
    reconcileSourceRelease(id) { calls.release++; return restarted.artifacts.reconcileSourceRelease(id); } });
  const service = createDurableService(fixture, { artifactProvider: provider, journal: restarted.journal });
  const req = { actor: OWNER }, bodyA = durableRequest(fixture, plain, fixture.destinations[0], NONCE_A);
  try {
    const releasedA = await service.create(req, bodyA);
    expect(releasedA).toMatchObject({ attempt_id: ATTEMPT_A, status: 'verified',
      reconciliation_required: false, source_release_reconciliation_required: false });
    expect(calls).toEqual({ acquire: 0, release: 1 });
    expect(restarted.journal.needsSourceReleaseReconciliation(ATTEMPT_A)).toBe(false);
    expect(restarted.journal.needsSourceReleaseReconciliation(ATTEMPT_B)).toBe(true);
    expect(restarted.journal.holdsSourceJob(JOB_ID)).toBe(true);
    expect(fs.existsSync(plain.archive.path)).toBe(false);
    expect(fs.existsSync(managed.archive.path)).toBe(true);
    expect(await service.get(req, ATTEMPT_A)).toMatchObject({
      reconciliation_required: false, source_release_reconciliation_required: false
    });
    expect(await service.get(req, ATTEMPT_B)).toMatchObject({ status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true });
    expect(await service.status(req)).toMatchObject({ state: 'reconciliation-required',
      attempts: [expect.objectContaining({ attempt_id: ATTEMPT_B, source_release_reconciliation_required: true })] });
    expect(calls.acquire).toBe(0);
  } finally { await cleanup(service, fixture); }
});

test('real shared-family cleanup waits for each destination proof and performs no additional copy', async () => {
  const fixture = prepareDurableBackend('real-shared-family-approval', { destinationCount: 2 });
  const source = await createDurableSource(fixture, { jobId: JOB_ID, kind: 'plain' });
  const expectedContent = fs.readFileSync(source.archive.path);
  const expected = { bytes: expectedContent.length,
    sha256: crypto.createHash('sha256').update(expectedContent).digest('hex') };
  expectedContent.fill(0);
  const firstProcess = observeProvider(fixture.artifacts);
  let state = firstProcess.observed;
  let service = createDurableService(fixture, { artifactProvider: firstProcess.provider });
  const req = { actor: OWNER }, destinationA = fixture.destinations[0], destinationB = fixture.destinations[1];
  const requestA = durableRequest(fixture, source, destinationA, NONCE_A);
  const requestB = durableRequest(fixture, source, destinationB, NONCE_B);
  let displacedReceipt, originalReceipt;
  try {
    const acceptedA = await service.create(req, requestA);
    const verifiedA = await waitForDurableAttempt(service, req, acceptedA.attempt_id);
    expect(verifiedA).toMatchObject({ status: 'verified', phase: 'complete' });
    const acceptedB = await service.create(req, requestB);
    const verifiedB = await waitForDurableAttempt(service, req, acceptedB.attempt_id);
    expect(verifiedB).toMatchObject({ status: 'verified', phase: 'complete' });
    expect(state.acquireCalls).toBe(2);
    expect(fs.existsSync(source.archive.path)).toBe(true);
    expect(await service.close()).toMatchObject({ closed: true, pending: 0 });

    const restarted = restartDurableProvider(fixture, { jobs: new Map() });
    expect(restarted.jobs.size).toBe(0);
    const resumedProcess = observeProvider(restarted.artifacts);
    state = resumedProcess.observed;
    service = createDurableService(fixture, { artifactProvider: resumedProcess.provider,
      journal: restarted.journal });

    const receiptB = destinationFile(fixture, destinationB, acceptedB.attempt_id, 'receipt.json');
    originalReceipt = receiptB;
    displacedReceipt = `${receiptB}.generated-held`;
    fs.renameSync(receiptB, displacedReceipt);
    const deferredA = await service.create(req, requestA);
    expect(deferredA).toMatchObject({ attempt_id: acceptedA.attempt_id, status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true });
    expect(state.sourceReleaseCalls).toBe(1);
    expect(fs.existsSync(source.archive.path)).toBe(true);

    const refusedB = await service.create(req, requestB);
    expect(refusedB).toMatchObject({ attempt_id: acceptedB.attempt_id, status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true });
    expect(state.sourceReleaseCalls).toBe(1);
    expect(fs.existsSync(source.archive.path)).toBe(true);
    expect(await service.get(req, acceptedA.attempt_id)).toMatchObject({
      reconciliation_required: true, source_release_reconciliation_required: true
    });
    expect(await service.get(req, acceptedB.attempt_id)).toMatchObject({
      reconciliation_required: true, source_release_reconciliation_required: true
    });
    expect(await service.status(req)).toMatchObject({ state: 'reconciliation-required',
      attempts: expect.arrayContaining([expect.objectContaining({ attempt_id: acceptedA.attempt_id }),
        expect.objectContaining({ attempt_id: acceptedB.attempt_id })]) });
    expect(fs.existsSync(destinationFile(fixture, destinationB, acceptedB.attempt_id, 'zip'))).toBe(true);
    fs.renameSync(displacedReceipt, receiptB);
    displacedReceipt = null;

    const approvedA = await service.create(req, requestA);
    expect(approvedA).toMatchObject({ attempt_id: acceptedA.attempt_id, status: 'verified',
      reconciliation_required: true, source_release_reconciliation_required: true });
    expect(state.sourceReleaseCalls).toBe(2);
    expect(fs.existsSync(source.archive.path)).toBe(true);
    const completedB = await service.create(req, requestB);
    expect(completedB).toMatchObject({ attempt_id: acceptedB.attempt_id, status: 'verified',
      reconciliation_required: false, source_release_reconciliation_required: false });
    expect(state.sourceReleaseCalls).toBe(3);
    expect(state.acquireCalls).toBe(0);
    expect(fs.existsSync(source.archive.path)).toBe(false);
    for (const [destination, attemptId] of [[destinationA, acceptedA.attempt_id], [destinationB, acceptedB.attempt_id]]) {
      const archive = fs.readFileSync(destinationFile(fixture, destination, attemptId, 'zip'));
      expect({ bytes: archive.length, sha256: crypto.createHash('sha256').update(archive).digest('hex') }).toEqual(expected);
      archive.fill(0);
      expect(fs.existsSync(destinationFile(fixture, destination, attemptId, 'receipt.json'))).toBe(true);
    }
    expect(await service.get(req, acceptedA.attempt_id)).toMatchObject({ status: 'verified',
      reconciliation_required: false, source_release_reconciliation_required: false });
    expect(await service.get(req, acceptedB.attempt_id)).toMatchObject({ status: 'verified',
      reconciliation_required: false, source_release_reconciliation_required: false });
    expect(await service.status(req)).toMatchObject({ state: 'available', attempts: [] });
  } finally {
    if (displacedReceipt && fs.existsSync(displacedReceipt)) {
      try { fs.renameSync(displacedReceipt, originalReceipt); } catch (_) {}
    }
    await cleanup(service, fixture);
  }
});
